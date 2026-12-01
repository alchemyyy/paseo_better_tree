import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { type GitDirectoryChange, gitDirectoryChange, stopGitWatches, waitForChanges } from "./git-watch.ts";
import { stopIgnoreCheckers } from "./ignore-checker.ts";

const temporaryRoots: string[] = [];
after(async () => {
  // Watchers and checkers keep the process alive and, on Windows, checkers lock their folders
  stopGitWatches();
  await stopIgnoreCheckers();
  for (const root of temporaryRoots) rmSync(root, { recursive: true, force: true, maxRetries: 10 });
});

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=Watch Test", "-c", "user.email=watch@example.invalid", ...args], { cwd });
}

/** A repository at `<temporary>/main` with `files` committed */
function createRepository(files: Record<string, string>): string {
  const parent = mkdtempSync(path.join(tmpdir(), "better-tree-watch-"));
  temporaryRoots.push(parent);
  const root = path.join(parent, "main");
  mkdirSync(root);
  git(root, "init", "-q", "-b", "main");
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  }
  git(root, "add", "-A");
  git(root, "commit", "-qm", "initial");
  return root;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function expectChanges(table: Record<string, GitDirectoryChange>, ownDirectory: string, event: "rename" | "change"): void {
  for (const [name, expected] of Object.entries(table)) {
    assert.equal(gitDirectoryChange(name, ownDirectory, event), expected, `${name} (${event}, own "${ownDirectory}")`);
  }
}

test("gitDirectoryChange classifies a main worktree's git directory", () => {
  const table: Record<string, GitDirectoryChange> = {
    "": "ignore",
    objects: "ignore",
    "objects/ab/cdef": "ignore",
    "objects/pack/pack-1.idx": "ignore",
    "index.lock": "ignore",
    "HEAD.lock": "ignore",
    "refs/heads/main.lock": "ignore",
    "logs/HEAD": "ignore",
    "logs/refs/heads/main": "ignore",
    FETCH_HEAD: "ignore",
    COMMIT_EDITMSG: "ignore",
    description: "ignore",
    "gc.log": "ignore",
    "hooks/pre-commit": "ignore",
    "lfs/objects/ab/cd/file": "ignore",
    "rr-cache/abc/preimage": "ignore",
    "modules/lib/objects/ab/cdef": "ignore",
    "modules/lib/logs/HEAD": "ignore",
    "modules/lib/index.lock": "ignore",
    "modules/lib/FETCH_HEAD": "ignore",
    index: "index",
    HEAD: "refs",
    ORIG_HEAD: "refs",
    "packed-refs": "refs",
    "refs/heads/main": "refs",
    "refs/tags/v1": "refs",
    config: "config",
    "info/exclude": "exclude",
    "modules/lib/HEAD": "files",
    "modules/lib/index": "index",
    "modules/lib/refs/heads/main": "files",
    "modules/lib/info/exclude": "exclude",
    "modules/nested/path/HEAD": "files",
    MERGE_HEAD: "files",
    "info/sparse-checkout": "files",
    "worktrees/feature/HEAD": "refs",
    "worktrees/feature/index": "ignore",
    "worktrees/feature/ORIG_HEAD": "ignore",
    "worktrees/feature/logs/HEAD": "ignore",
    "worktrees/feature/index.lock": "ignore",
  };
  expectChanges(table, "", "change");
  // Worktrees coming and going change the worktree list; a `change` on their folders only echoes a write inside
  expectChanges({ worktrees: "refs", "worktrees/feature": "refs" }, "", "rename");
  expectChanges({ worktrees: "ignore", "worktrees/feature": "ignore" }, "", "change");
});

test("gitDirectoryChange classifies the common git directory seen from a linked worktree", () => {
  const own = "worktrees/feature";
  expectChanges(
    {
      // Its own state
      "worktrees/feature/index": "index",
      "worktrees/feature/HEAD": "refs",
      "worktrees/feature/ORIG_HEAD": "refs",
      "worktrees/feature/refs/bisect/bad": "refs",
      "worktrees/feature/config.worktree": "config",
      "worktrees/feature/logs/HEAD": "ignore",
      "worktrees/feature/MERGE_HEAD": "files",
      // The main worktree's: only its branch shows
      HEAD: "refs",
      index: "ignore",
      ORIG_HEAD: "ignore",
      MERGE_HEAD: "ignore",
      "rebase-merge/done": "ignore",
      // Another linked worktree's
      "worktrees/other/HEAD": "refs",
      "worktrees/other/index": "ignore",
      // Shared by every worktree
      "refs/heads/feature": "refs",
      "packed-refs": "refs",
      config: "config",
      "info/exclude": "exclude",
      "objects/ab/cdef": "ignore",
      "logs/refs/heads/feature": "ignore",
      FETCH_HEAD: "ignore",
      "modules/lib/HEAD": "files",
    },
    own,
    "change",
  );
  expectChanges({ "worktrees/feature": "refs", "worktrees/other": "refs" }, own, "rename");
});

test("waitForChanges skips writes git ignores and reports edits to tracked files", async () => {
  const root = createRepository({ ".gitignore": "build/\n*.log\n", "app.ts": "one\n", "build/.keep": "" });
  const first = await waitForChanges({ worktree: root, version: 0 });
  assert.equal(first.watching, true);
  let answered = false;
  const next = waitForChanges({ worktree: root, version: first.version }).finally(() => {
    answered = true;
  });
  for (let index = 0; index < 5; index++) {
    mkdirSync(path.join(root, "build", `out${index}`), { recursive: true });
    writeFileSync(path.join(root, "build", `out${index}`, "bundle.js"), `${index}\n`);
  }
  writeFileSync(path.join(root, "debug.log"), "noise\n");
  // Real file events from the OS: proving none changed the version takes a wait past their delivery and the settle time
  await sleep(1500);
  assert.equal(answered, false, "writes git ignores changed the version");
  writeFileSync(path.join(root, "app.ts"), "two\n");
  const changed = await next;
  assert.ok(changed.version > first.version);
  assert.equal(changed.refsVersion, first.refsVersion, "a file edit moved no ref");
});

test("waitForChanges reports a commit in a linked worktree as a refs change", async () => {
  const main = createRepository({ "app.ts": "one\n" });
  const linked = path.join(path.dirname(main), "linked");
  git(main, "worktree", "add", "-q", "-b", "feature", linked);
  const first = await waitForChanges({ worktree: linked, version: 0 });
  assert.equal(first.watching, true);
  writeFileSync(path.join(linked, "app.ts"), "two\n");
  git(linked, "commit", "-qam", "change");
  let seen = first;
  const deadline = Date.now() + 15_000;
  while (seen.refsVersion <= first.version && Date.now() < deadline) {
    seen = await waitForChanges({ worktree: linked, version: seen.version });
  }
  assert.ok(seen.refsVersion > first.version, "the commit moved no ref the watch saw");
});
