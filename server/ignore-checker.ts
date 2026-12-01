// Tells which working-tree paths git ignores, through one long-lived `git check-ignore --stdin` per
// repository, so file watchers can drop writes to build output, node_modules, and logs without
// starting git for each. Starting git costs two processes and a console host on Windows; a running
// checker answers within a millisecond. Modeled on object-reader.ts.
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";

const GIT_COMMAND = process.platform === "win32" ? "git.exe" : "git";
// GIT_FLUSH: answer each path as it arrives instead of when git's output buffer fills
const GIT_ENVIRONMENT = { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_FLUSH: "1" };
// shortcut: a checker lives while its repository sees writes, raise if restarts show in process traces
const IDLE_CLOSE_MS = 5 * 60_000;
// A path unanswered this long means git is wedged; failing the checker lets the next path start a new one
const CHECK_TIMEOUT_MS = 20_000;
// After a checker fails, paths count as not ignored this long without starting git again, so a
// repository git cannot check never starts a process per write
const FAILURE_COOLDOWN_MS = 30_000;
const STDERR_LIMIT = 2000;
const NUL = 0x00;
// `-z -v -n` answers each path with "<source> NUL <line> NUL <pattern> NUL <path> NUL"
const FIELDS_PER_ANSWER = 4;

export interface PendingCheck {
  resolve(ignored: boolean): void;
}

/**
 * Splits `git check-ignore --stdin -z -v -n` output, arriving in chunks of any size, into one
 * answer per path written, handing each to the check `nextCheck` returns. A path matching no
 * pattern has empty fields; a pattern starting with `!` re-includes it. Throws on an answer nothing
 * asked for.
 */
export class CheckIgnoreOutput {
  private readonly nextCheck: () => PendingCheck | undefined;
  private fields: string[] = [];
  private partial: Buffer[] = [];

  // NOTE: no parameter properties, so `node --test` can load this module by stripping types
  constructor(nextCheck: () => PendingCheck | undefined) {
    this.nextCheck = nextCheck;
  }

  push(chunk: Buffer): void {
    let offset = 0;
    while (offset < chunk.length) {
      const end = chunk.indexOf(NUL, offset);
      if (end === -1) {
        this.partial.push(chunk.subarray(offset));
        return;
      }
      this.partial.push(chunk.subarray(offset, end));
      offset = end + 1;
      this.fields.push(Buffer.concat(this.partial).toString("utf8"));
      this.partial = [];
      if (this.fields.length < FIELDS_PER_ANSWER) continue;
      const [source = "", , pattern = "", checkedPath] = this.fields;
      this.fields = [];
      const check = this.nextCheck();
      if (!check) throw new Error(`git check-ignore answered a path nobody asked for: ${checkedPath}`);
      check.resolve(source !== "" && !pattern.startsWith("!"));
    }
  }
}

interface QueuedCheck extends PendingCheck {
  reject(error: Error): void;
}

const runningCheckers = new Set<IgnoreChecker>();

class IgnoreChecker {
  private readonly child: ChildProcessWithoutNullStreams;
  /** `failed` is false for a stop asked for (idle, rules changed), true when git died or hung */
  private readonly onStopped: (failed: boolean) => void;
  /** Answers come back in the order paths were written */
  private readonly queue: QueuedCheck[] = [];
  private readonly output = new CheckIgnoreOutput(() => this.queue.shift());
  private stderr = "";
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;
  /** Settles once git has exited, so a shutdown can wait for its working directory to be released */
  readonly closed: Promise<void>;

  constructor(directory: string, onStopped: (failed: boolean) => void) {
    this.onStopped = onStopped;
    runningCheckers.add(this);
    this.child = spawn(GIT_COMMAND, ["check-ignore", "--stdin", "-z", "-v", "-n"], {
      cwd: directory,
      env: GIT_ENVIRONMENT,
      windowsHide: true,
    });
    this.child.stdout.on("data", (chunk: Buffer) => {
      try {
        this.output.push(chunk);
      } catch (error) {
        this.fail(error instanceof Error ? error : new Error(String(error)));
      }
    });
    this.child.stderr.on("data", (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString("utf8")).slice(-STDERR_LIMIT);
    });
    // A write racing the process's exit fails here; "close" says why
    this.child.stdin.on("error", () => undefined);
    // NOTE: executor form, since tsconfig's ES2023 lib has no Promise.withResolvers
    this.closed = new Promise((resolve) => {
      const exited = (error: Error) => {
        runningCheckers.delete(this);
        this.fail(error);
        resolve();
      };
      this.child.on("error", exited);
      this.child.on("close", () => exited(new Error(this.stderr.trim() || "git check-ignore stopped")));
    });
    this.scheduleIdleClose();
  }

  /** Whether git ignores `relativePath` (forward slashes; a trailing slash asks about a folder) */
  check(relativePath: string): Promise<boolean> {
    if (this.stopped) return Promise.reject(new Error("git check-ignore stopped"));
    // NOTE: executor form, since tsconfig's ES2023 lib has no Promise.withResolvers
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => this.fail(new Error(`git check-ignore did not answer within ${CHECK_TIMEOUT_MS} ms`)),
        CHECK_TIMEOUT_MS,
      );
      this.queue.push({
        resolve: (ignored) => {
          clearTimeout(timer);
          resolve(ignored);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.child.stdin.write(`${relativePath}\0`);
      this.scheduleIdleClose();
    });
  }

  /** Ends git's input, so it exits once it has answered what was asked */
  stop(): void {
    if (this.finish(false)) this.child.stdin.end();
  }

  /** Marks the checker stopped once; false when it already was */
  private finish(failed: boolean): boolean {
    if (this.stopped) return false;
    this.stopped = true;
    clearTimeout(this.idleTimer);
    this.onStopped(failed);
    return true;
  }

  private scheduleIdleClose(): void {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.queue.length > 0) this.scheduleIdleClose();
      else this.stop();
    }, IDLE_CLOSE_MS);
  }

  private fail(error: Error): void {
    this.finish(true);
    this.child.kill();
    for (const check of this.queue.splice(0)) check.reject(error);
  }
}

/** The submodule paths a `.gitmodules` file lists, forward slashes */
export function parseGitmodulesPaths(content: string): string[] {
  const paths: string[] = [];
  for (const line of content.split(/\r?\n/)) {
    const match = /^\s*path\s*=\s*(.*?)\s*$/.exec(line);
    if (!match) continue;
    let value = match[1]!;
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1).replace(/\\(.)/g, "$1");
    }
    value = value.replace(/\\/g, "/").replace(/\/+$/, "");
    if (value) paths.push(value);
  }
  return paths;
}

/** Where a path lands: the repository whose checker answers for it, and its path there */
export interface LocatedPath {
  repository: RepositoryIgnores;
  path: string;
  /** The path is a submodule's own folder, answered by the repository holding the submodule */
  submoduleRoot: boolean;
}

/**
 * What git ignores in one repository's working tree, with a cache per folder: walking a path's
 * folders from the top, an ignored folder answers for everything below it. Paths inside a
 * submodule go to a checker of that submodule's own, since `check-ignore` exits on them.
 *
 * NOTE: `check-ignore` is index-aware: a folder holding a tracked file is never reported ignored
 * (its pathspec matches index entries), so an ignored folder holds no tracked file and short-
 * circuits exactly. A running checker reads the index and ignore rules once: new rules restart it
 * (`reset`); after an index change, an "ignored" answer from the old checker (all a newly tracked
 * file could get wrong) is asked again of a restarted one, so edits alone never restart it.
 */
export class RepositoryIgnores {
  readonly root: string;
  private checker: IgnoreChecker | null = null;
  private failedUntil = 0;
  /** Folders asked about (forward slashes, no trailing slash): whether git ignores each */
  private folders = new Map<string, Promise<boolean>>();
  /** Bumped whenever the checker restarts and folders are asked again */
  private generation = 0;
  /** Answers from this generation or older may predate the index; -1 while none do */
  private staleThrough = -1;
  private submodules: Promise<readonly string[]> | null = null;
  private readonly children = new Map<string, RepositoryIgnores>();

  constructor(root: string) {
    this.root = root;
  }

  /** Routes a forward-slash path relative to this repository's top level to the repository holding it */
  async locate(relativePath: string): Promise<LocatedPath> {
    this.submodules ??= readFile(path.join(this.root, ".gitmodules"), "utf8").then(parseGitmodulesPaths, () => []);
    for (const submodule of await this.submodules) {
      if (relativePath === submodule) return { repository: this, path: relativePath, submoduleRoot: true };
      if (!relativePath.startsWith(`${submodule}/`)) continue;
      let child = this.children.get(submodule);
      if (!child) {
        child = new RepositoryIgnores(path.join(this.root, submodule));
        this.children.set(submodule, child);
      }
      return child.locate(relativePath.slice(submodule.length + 1));
    }
    return { repository: this, path: relativePath, submoduleRoot: false };
  }

  /** Whether git ignores the path (or the folders holding it); false when git could not tell */
  async isIgnored(relativePath: string): Promise<boolean> {
    const located = await this.locate(relativePath);
    return located.repository.answer(located.path, true);
  }

  /** Whether a folder holding the path is ignored, so nothing at the path can matter to git */
  async isInIgnoredFolder(relativePath: string): Promise<boolean> {
    const located = await this.locate(relativePath);
    return located.repository.answer(located.path, false);
  }

  /**
   * A `.gitignore` changed at the path: false when it sits in an ignored folder, where git never
   * reads it; otherwise its repository's checker restarts to read the new rules
   */
  async gitignoreChanged(relativePath: string): Promise<boolean> {
    const located = await this.locate(relativePath);
    if (await located.repository.answer(located.path, false)) return false;
    located.repository.reset();
    return true;
  }

  /** A `.gitmodules` changed at the path: its repository reads it again when next asked */
  async gitmodulesChanged(relativePath: string): Promise<void> {
    const located = await this.locate(relativePath);
    located.repository.closeChildren();
    located.repository.submodules = null;
  }

  /** Ignore rules changed (info/exclude, config), or the repository is going away: the checker restarts and folders are asked again */
  reset(): void {
    this.checker?.stop();
    this.checker = null;
    this.failedUntil = 0;
    this.folders = new Map();
    this.generation++;
  }

  /** The index changed: "ignored" answers from before are confirmed by a restarted checker */
  indexChanged(): void {
    this.staleThrough = this.generation;
  }

  /** A submodule's index changed */
  submoduleIndexChanged(): void {
    for (const child of this.children.values()) {
      child.indexChanged();
      child.submoduleIndexChanged();
    }
  }

  /** A submodule's ignore rules changed (info/exclude in its git directory): every submodule resets */
  resetSubmodules(): void {
    for (const child of this.children.values()) {
      child.reset();
      child.resetSubmodules();
    }
  }

  /** Stops the checkers of this repository and its submodules */
  close(): void {
    this.reset();
    this.closeChildren();
  }

  private closeChildren(): void {
    for (const child of this.children.values()) child.close();
    this.children.clear();
  }

  /** Whether git ignores a path in this repository: its folders, and with `withPath` the path itself */
  private async answer(relativePath: string, withPath: boolean): Promise<boolean> {
    for (;;) {
      const { generation } = this;
      const ignored =
        (await this.folderIgnored(relativePath)) || (withPath && (await this.check(relativePath)) === true);
      if (!ignored || generation > this.staleThrough) return ignored;
      // The checker read the index before it last changed and may not know a newly tracked file
      if (this.generation === generation) this.reset();
    }
  }

  /** Whether one of the folders above the path is ignored */
  private async folderIgnored(relativePath: string): Promise<boolean> {
    for (let slash = relativePath.indexOf("/"); slash !== -1; slash = relativePath.indexOf("/", slash + 1)) {
      const folder = relativePath.slice(0, slash);
      let known = this.folders.get(folder);
      if (!known) {
        const folders = this.folders;
        const asked: Promise<boolean> = this.check(`${folder}/`).then((ignored) => {
          // An unanswered folder is asked again next time rather than remembered as not ignored
          if (ignored === null && folders.get(folder) === asked) folders.delete(folder);
          return ignored === true;
        });
        known = asked;
        folders.set(folder, known);
      }
      if (await known) return true;
    }
    return false;
  }

  /** Asks git about one path; null when it could not answer */
  private check(relativePath: string): Promise<boolean | null> {
    // Pathspec magic (`:(...)`) would make git refuse the path and exit
    if (relativePath.startsWith(":")) return Promise.resolve(null);
    if (Date.now() < this.failedUntil) return Promise.resolve(null);
    if (!this.checker) {
      // A worktree being deleted loses its `.git` first; a checker started in it would hold its
      // folder open on Windows and fail the deletion
      if (!existsSync(path.join(this.root, ".git"))) return Promise.resolve(null);
      const checker: IgnoreChecker = new IgnoreChecker(this.root, (failed) => {
        if (this.checker === checker) this.checker = null;
        if (failed) this.failedUntil = Date.now() + FAILURE_COOLDOWN_MS;
      });
      this.checker = checker;
    }
    return this.checker.check(relativePath).catch(() => null);
  }
}

const shared = new Map<string, { ignores: RepositoryIgnores; users: number }>();

function sharedKey(root: string): string {
  const resolved = path.resolve(root);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** The repository's ignores, shared by every watcher of it until each releases it */
export function acquireRepositoryIgnores(root: string): RepositoryIgnores {
  const key = sharedKey(root);
  let entry = shared.get(key);
  if (!entry) {
    entry = { ignores: new RepositoryIgnores(path.resolve(root)), users: 0 };
    shared.set(key, entry);
  }
  entry.users++;
  return entry.ignores;
}

export function releaseRepositoryIgnores(ignores: RepositoryIgnores): void {
  const key = sharedKey(ignores.root);
  const entry = shared.get(key);
  if (!entry || entry.ignores !== ignores) return;
  entry.users--;
  if (entry.users > 0) return;
  shared.delete(key);
  ignores.close();
}

/** Stops every checker and settles once their git processes have exited; the plugin's cleanup calls this */
export async function stopIgnoreCheckers(): Promise<void> {
  for (const { ignores } of shared.values()) ignores.close();
  shared.clear();
  const stopping = [...runningCheckers];
  for (const checker of stopping) checker.stop();
  await Promise.all(stopping.map((checker) => checker.closed));
}
