import { type FSWatcher, watch } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { gitChangesRpc } from "../shared/git-contracts.ts";
import { runGitProcess } from "./git-process.ts";
import { acquireRepositoryIgnores, releaseRepositoryIgnores, type RepositoryIgnores } from "./ignore-checker.ts";

// Plugin RPCs time out at 30s (packages/server/src/server/plugins/runtime.ts REQUEST_TIMEOUT_MS)
const LONG_POLL_MS = 20_000;
// A burst of writes (a save, a checkout, a build) settles into one change
const SETTLE_MS = 250;
// shortcut: watchers live while polled and close after this idle time, raise if reopening is slow
const IDLE_CLOSE_MS = 120_000;
const SWEEP_INTERVAL_MS = 30_000;
// A worktree no watcher could cover is tried again this often; its clients poll slowly meanwhile
const RETRY_WATCH_MS = 60_000;

/** What a write in a git directory means for the worktree a watch serves */
export type GitDirectoryChange =
  /** Nothing the worktree's status, history, or branch lists show */
  | "ignore"
  /** The status may differ */
  | "files"
  /** The worktree's index (or a submodule's): the status may differ, and ignore checkers confirm "ignored" answers against it */
  | "index"
  /** info/exclude: the status may differ, and ignore checkers reread their rules */
  | "exclude"
  /** HEAD, a branch, or another ref moved */
  | "refs"
  /** config: refs as far as the panel knows (branches, upstreams), and it can name another excludes file */
  | "config";

// Written by commands that change nothing a status, history, or branch list shows
const IGNORED_FILES: ReadonlySet<string> = new Set(["FETCH_HEAD", "COMMIT_EDITMSG", "description", "gc.log", "gc.pid"]);
const IGNORED_FOLDERS: ReadonlySet<string> = new Set(["objects", "logs", "hooks", "lfs", "rr-cache"]);
// What each worktree keeps for itself besides HEAD: the main worktree's copies sit at the top of
// the common directory, a linked worktree's under worktrees/<name>
const WORKTREE_STATE: ReadonlySet<string> = new Set([
  "index",
  "ORIG_HEAD",
  "MERGE_HEAD",
  "MERGE_MSG",
  "MERGE_MODE",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "REBASE_HEAD",
  "AUTO_MERGE",
  "BISECT_LOG",
  "BISECT_START",
  "BISECT_TERMS",
  "BISECT_EXPECTED_REV",
  "rebase-merge",
  "rebase-apply",
  "sequencer",
]);

/** Inside a submodule's (or a nested repository's) git directory, only its HEAD, index, and refs count, as files */
function nestedGitDirectoryChange(segments: readonly string[]): GitDirectoryChange {
  const last = segments[segments.length - 1] ?? "";
  if (last.endsWith(".lock") || IGNORED_FILES.has(last) || segments.some((segment) => IGNORED_FOLDERS.has(segment))) {
    return "ignore";
  }
  if (last === "index") return "index";
  if (last === "exclude" && segments[segments.length - 2] === "info") return "exclude";
  return "files";
}

/** A write in the worktree's own git directory, or in the shared part of the common one */
function ownGitDirectoryChange(name: string): GitDirectoryChange {
  const segments = name.split("/");
  const top = segments[0]!;
  const last = segments[segments.length - 1]!;
  if (IGNORED_FOLDERS.has(top) || IGNORED_FILES.has(last)) return "ignore";
  if (name === "index") return "index";
  if (name === "info/exclude") return "exclude";
  if (name === "config" || name === "config.worktree") return "config";
  if (name === "HEAD" || name === "ORIG_HEAD" || name === "packed-refs" || top === "refs") return "refs";
  return "files";
}

/**
 * What an event at `name` (forward slashes, relative to the common git directory) means for the
 * worktree whose own git directory is `ownDirectory` within it: "" for the main worktree,
 * "worktrees/<name>" for a linked one. A `rename` event creates, deletes, or renames; a `change`
 * event rewrites. Writes git makes for every command (objects, reflogs, locks) count for nothing,
 * as do other worktrees' indexes; their HEADs and worktrees coming and going show in the
 * worktree list.
 */
export function gitDirectoryChange(name: string, ownDirectory: string, event: "rename" | "change"): GitDirectoryChange {
  if (name === "") return "ignore";
  const segments = name.split("/");
  const top = segments[0]!;
  if (segments[segments.length - 1]!.endsWith(".lock")) return "ignore";
  if (top === "modules") return nestedGitDirectoryChange(segments.slice(1));
  if (top === "worktrees") {
    // A worktree added or removed; a `change` on the folder only echoes a write inside it
    if (segments.length <= 2) return event === "rename" ? "refs" : "ignore";
    const rest = segments.slice(2).join("/");
    if (`worktrees/${segments[1]}` === ownDirectory) return ownGitDirectoryChange(rest);
    return rest === "HEAD" ? "refs" : "ignore";
  }
  // The main worktree's own state, seen from a linked worktree
  if (ownDirectory !== "") {
    if (name === "HEAD") return "refs";
    if (WORKTREE_STATE.has(top)) return "ignore";
  }
  return ownGitDirectoryChange(name);
}

interface WatchContext {
  topLevel: string;
  /** Forward-slash path of the common git directory inside the worktree (".git"), or null when it lies outside */
  gitPrefix: string | null;
  /** The worktree's own git directory relative to the common one: "" or "worktrees/<name>" */
  ownDirectory: string;
  ignores: RepositoryIgnores;
}

interface WorktreeWatch {
  version: number;
  /** The version at which HEAD, a branch, or another ref last changed */
  refsVersion: number;
  /** Whether the writes the settle timer waits on touched refs */
  settleTouchesRefs: boolean;
  /** Every watcher the worktree needs is running */
  watching: boolean;
  /** When to try again to watch a worktree that could not be */
  retryAt: number;
  retrying: Promise<void> | null;
  watchers: FSWatcher[];
  ignores: RepositoryIgnores | null;
  waiters: Set<() => void>;
  lastPolled: number;
  settleTimer: ReturnType<typeof setTimeout> | null;
  closed: boolean;
}

const watches = new Map<string, WorktreeWatch>();
const pending = new Map<string, Promise<WorktreeWatch>>();
let sweepTimer: ReturnType<typeof setInterval> | null = null;

interface GitLayout {
  topLevel: string;
  gitDirectory: string;
  commonDirectory: string;
}

async function readGitLayout(worktree: string): Promise<GitLayout | null> {
  const result = await runGitProcess(
    worktree,
    ["rev-parse", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"],
    { background: true },
  );
  if (result.error) return null;
  const [topLevel, gitDirectory, commonDirectory] = result.stdout.split(/\r?\n/);
  if (!topLevel || !gitDirectory || !commonDirectory) return null;
  return {
    topLevel: path.resolve(topLevel),
    gitDirectory: path.resolve(gitDirectory),
    // Relative to where git ran when it is inside it
    commonDirectory: path.resolve(worktree, commonDirectory),
  };
}

/** Forward-slash path of `target` inside `base` ("" for `base` itself), or null when outside */
function pathInside(base: string, target: string): string | null {
  const relative = path.relative(base, target);
  if (relative === "") return "";
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
  return relative.split(path.sep).join("/");
}

/** A `change` event on a folder only echoes a write inside it, which has its own event */
async function isFolder(absolute: string): Promise<boolean> {
  return (await stat(absolute).catch(() => null))?.isDirectory() ?? false;
}

async function gitDirectoryEvent(
  context: WatchContext,
  event: "rename" | "change",
  absolute: string,
  name: string,
): Promise<"ignore" | "files" | "refs"> {
  const change = gitDirectoryChange(name, context.ownDirectory, event);
  if (change === "ignore" || (event === "change" && (await isFolder(absolute)))) return "ignore";
  switch (change) {
    case "index":
      if (name.startsWith("modules/")) context.ignores.submoduleIndexChanged();
      else context.ignores.indexChanged();
      return "files";
    case "exclude":
      if (name.startsWith("modules/")) context.ignores.resetSubmodules();
      else context.ignores.reset();
      return "files";
    case "config":
      context.ignores.reset();
      return "refs";
    default:
      return change;
  }
}

/** What an event at `name` (forward slashes, relative to the worktree's top level) means */
async function worktreeEvent(
  context: WatchContext,
  event: "rename" | "change",
  name: string,
): Promise<"ignore" | "files" | "refs"> {
  const { gitPrefix, ignores, topLevel } = context;
  const absolute = path.join(topLevel, name);
  if (gitPrefix !== null && (name === gitPrefix || name.startsWith(`${gitPrefix}/`))) {
    // The git directory going away: a worktree being deleted loses it first, and its checker must let go of the folder
    if (name === gitPrefix && event === "rename") ignores.reset();
    return gitDirectoryEvent(context, event, absolute, name.slice(gitPrefix.length + 1));
  }
  const segments = name.split("/");
  const gitSegment = segments.indexOf(".git");
  if (gitSegment !== -1) {
    // A nested repository's git directory (a submodule checked out the old way, or a repository
    // git leaves untracked), or a `.git` file or folder coming or going. A `change` on a `.git`
    // folder echoes a write inside it
    const rest = segments.slice(gitSegment + 1);
    if (rest.length === 0 ? event === "change" : nestedGitDirectoryChange(rest) === "ignore") return "ignore";
    if (gitSegment > 0 && (await ignores.isIgnored(segments.slice(0, gitSegment).join("/")))) return "ignore";
    if (rest.length === 0) {
      // A worktree being deleted loses its `.git` first; its checker must let go of the folder
      (await ignores.locate(name)).repository.reset();
    } else if (event === "change" && (await isFolder(absolute))) {
      return "ignore";
    }
    return "files";
  }
  const last = segments[segments.length - 1];
  if (last === ".gitignore") return (await ignores.gitignoreChanged(name)) ? "files" : "ignore";
  if (last === ".gitmodules") {
    if (await ignores.isInIgnoredFolder(name)) return "ignore";
    await ignores.gitmodulesChanged(name);
    return "files";
  }
  if (await ignores.isIgnored(name)) return "ignore";
  return event === "change" && (await isFolder(absolute)) ? "ignore" : "files";
}

function closeWatch(key: string, entry: WorktreeWatch): void {
  entry.closed = true;
  for (const watcher of entry.watchers) watcher.close();
  entry.watchers = [];
  if (entry.ignores) releaseRepositoryIgnores(entry.ignores);
  entry.ignores = null;
  if (entry.settleTimer) clearTimeout(entry.settleTimer);
  for (const wake of entry.waiters) wake();
  entry.waiters.clear();
  if (watches.get(key) === entry) watches.delete(key);
}

function changed(entry: WorktreeWatch, refs: boolean): void {
  if (entry.closed) return;
  entry.settleTouchesRefs ||= refs;
  if (entry.settleTimer) clearTimeout(entry.settleTimer);
  entry.settleTimer = setTimeout(() => {
    entry.settleTimer = null;
    entry.version++;
    if (entry.settleTouchesRefs) entry.refsVersion = entry.version;
    entry.settleTouchesRefs = false;
    for (const wake of entry.waiters) wake();
    entry.waiters.clear();
  }, SETTLE_MS);
}

function applyEvent(entry: WorktreeWatch, classify: Promise<"ignore" | "files" | "refs">): void {
  classify.then(
    (change) => {
      if (change !== "ignore") changed(entry, change === "refs");
    },
    // Whatever went wrong, refreshing is safer than missing a change
    () => changed(entry, false),
  );
}

/**
 * Watches the worktree's files and, when it lies outside them, the common git directory (index,
 * HEAD, refs, and every worktree's own directory), so staging, commits, and branch moves count too.
 * Writes git ignores and git's own bookkeeping do not count.
 */
async function establishWatch(key: string, entry: WorktreeWatch): Promise<void> {
  const layout = await readGitLayout(key);
  if (entry.closed) return;
  if (!layout) {
    entry.retryAt = Date.now() + RETRY_WATCH_MS;
    return;
  }
  const ignores = acquireRepositoryIgnores(layout.topLevel);
  const gitPrefix = pathInside(layout.topLevel, layout.commonDirectory);
  const context: WatchContext = {
    topLevel: layout.topLevel,
    gitPrefix: gitPrefix === "" ? null : gitPrefix,
    ownDirectory: pathInside(layout.commonDirectory, layout.gitDirectory) ?? "",
    ignores,
  };
  const watchers: FSWatcher[] = [];
  try {
    watchers.push(
      watch(layout.topLevel, { recursive: true }, (event, filename) => {
        if (filename === null) changed(entry, true);
        else applyEvent(entry, worktreeEvent(context, event, filename.replace(/\\/g, "/")));
      }),
    );
    if (context.gitPrefix === null) {
      watchers.push(
        watch(layout.commonDirectory, { recursive: true }, (event, filename) => {
          if (filename === null) changed(entry, true);
          else {
            const name = filename.replace(/\\/g, "/");
            applyEvent(entry, gitDirectoryEvent(context, event, path.join(layout.commonDirectory, name), name));
          }
        }),
      );
    }
  } catch {
    for (const watcher of watchers) watcher.close();
    releaseRepositoryIgnores(ignores);
    entry.retryAt = Date.now() + RETRY_WATCH_MS;
    return;
  }
  // A watcher that dies (directory removed) ends the watch; the next poll reopens it
  for (const watcher of watchers) watcher.on("error", () => closeWatch(key, entry));
  entry.watchers = watchers;
  entry.ignores = ignores;
  entry.watching = true;
}

async function openWatch(key: string): Promise<WorktreeWatch> {
  // Start from the clock so a restarted daemon never repeats a version a client holds
  const version = Date.now();
  const entry: WorktreeWatch = {
    version,
    refsVersion: version,
    settleTouchesRefs: false,
    watching: false,
    retryAt: 0,
    retrying: null,
    watchers: [],
    ignores: null,
    waiters: new Set(),
    lastPolled: Date.now(),
    settleTimer: null,
    closed: false,
  };
  await establishWatch(key, entry);
  watches.set(key, entry);
  sweepTimer ??= setInterval(() => {
    const now = Date.now();
    for (const [watchKey, watchEntry] of watches) {
      if (watchEntry.waiters.size === 0 && now - watchEntry.lastPolled > IDLE_CLOSE_MS) closeWatch(watchKey, watchEntry);
    }
  }, SWEEP_INTERVAL_MS);
  return entry;
}

async function ensureWatch(worktree: string): Promise<WorktreeWatch> {
  const key = path.resolve(worktree);
  const existing = watches.get(key);
  if (existing) {
    if (!existing.watching && Date.now() >= existing.retryAt) {
      existing.retrying ??= establishWatch(key, existing).finally(() => {
        existing.retrying = null;
      });
      await existing.retrying;
    }
    return existing;
  }
  let opening = pending.get(key);
  if (!opening) {
    opening = openWatch(key).finally(() => pending.delete(key));
    pending.set(key, opening);
  }
  return opening;
}

function answer(entry: WorktreeWatch): RpcOutput<typeof gitChangesRpc> {
  return { version: entry.version, refsVersion: entry.refsVersion, watching: entry.watching };
}

/**
 * Long-poll: returns as soon as the worktree's change version differs from `version`, or after
 * LONG_POLL_MS. Callers loop, refreshing whenever the returned version moves.
 */
export async function waitForChanges({
  worktree,
  version,
}: RpcInput<typeof gitChangesRpc>): Promise<RpcOutput<typeof gitChangesRpc>> {
  try {
    await stat(worktree);
  } catch {
    throw new Error(`Worktree does not exist: ${worktree}`);
  }
  const entry = await ensureWatch(worktree);
  entry.lastPolled = Date.now();
  if (version !== entry.version) return answer(entry);
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      entry.waiters.delete(wake);
      resolve();
    }, LONG_POLL_MS);
    const wake = () => {
      clearTimeout(timer);
      resolve();
    };
    entry.waiters.add(wake);
  });
  entry.lastPolled = Date.now();
  return answer(entry);
}

/** Closes every watcher; the plugin's cleanup calls this */
export function stopGitWatches(): void {
  for (const [key, entry] of watches) closeWatch(key, entry);
  if (sweepTimer) clearInterval(sweepTimer);
  sweepTimer = null;
}
