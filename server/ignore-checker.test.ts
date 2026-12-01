import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { CheckIgnoreOutput, parseGitmodulesPaths, RepositoryIgnores, stopIgnoreCheckers } from "./ignore-checker.ts";

const temporaryRoots: string[] = [];
const opened: RepositoryIgnores[] = [];
after(async () => {
  // Checkers keep the process alive and, on Windows, their working directories locked
  for (const ignores of opened) ignores.close();
  await stopIgnoreCheckers();
  for (const root of temporaryRoots) rmSync(root, { recursive: true, force: true, maxRetries: 10 });
});

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=Ignore Test", "-c", "user.email=ignore@example.invalid", ...args], { cwd });
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  }
}

/** A repository at `<parent>/<name>` with `files` committed */
function createRepository(parent: string, name: string, files: Record<string, string>): string {
  const root = path.join(parent, name);
  mkdirSync(root, { recursive: true });
  git(root, "init", "-q", "-b", "main");
  writeFiles(root, files);
  git(root, "add", "-A");
  git(root, "commit", "-qm", "initial");
  return root;
}

function createParent(): string {
  const parent = mkdtempSync(path.join(tmpdir(), "better-tree-ignore-"));
  temporaryRoots.push(parent);
  return parent;
}

function open(root: string): RepositoryIgnores {
  const ignores = new RepositoryIgnores(root);
  opened.push(ignores);
  return ignores;
}

async function answers(ignores: RepositoryIgnores, paths: readonly string[]): Promise<Record<string, boolean>> {
  const result: Record<string, boolean> = {};
  for (const relativePath of paths) result[relativePath] = await ignores.isIgnored(relativePath);
  return result;
}

test("CheckIgnoreOutput reads matches, negations, and misses wherever the chunks break", () => {
  const output = Buffer.from(
    ".gitignore\x001\x00build/\x00build/a.js\x00" +
      ".gitignore\x003\x00!keep.log\x00keep.log\x00" +
      "\x00\x00\x00src/main.ts\x00" +
      ".git/info/exclude\x002\x00*.tmp\x00naïve.tmp\x00",
    "utf8",
  );
  const expected = [true, false, false, true];
  for (let chunkSize = 1; chunkSize <= output.length; chunkSize++) {
    const answered: boolean[] = [];
    const queue = expected.map(() => ({ resolve: (ignored: boolean) => answered.push(ignored) }));
    const parser = new CheckIgnoreOutput(() => queue.shift());
    for (let offset = 0; offset < output.length; offset += chunkSize) parser.push(output.subarray(offset, offset + chunkSize));
    assert.deepEqual(answered, expected, `chunks of ${chunkSize} bytes`);
  }
  assert.throws(() => new CheckIgnoreOutput(() => undefined).push(Buffer.from("\x00\x00\x00a\x00")), /nobody asked for/);
});

test("parseGitmodulesPaths reads plain and quoted paths", () => {
  const content = '[submodule "a"]\n\tpath = libs/a\n\turl = ../a\n[submodule "b"]\r\n  path = "vendor/my lib/"\r\n';
  assert.deepEqual(parseGitmodulesPaths(content), ["libs/a", "vendor/my lib"]);
});

test("RepositoryIgnores answers ignored folders, negations, missing paths, and tracked files in ignored folders", async () => {
  const root = createRepository(createParent(), "repo", {
    ".gitignore": "build/\ndist/\n*.log\n!keep.log\n",
    "src/main.ts": "",
    "build/out/bundle.js": "",
  });
  writeFiles(root, { "build/tracked.txt": "" });
  git(root, "add", "-f", "build/tracked.txt");
  const ignores = open(root);
  assert.deepEqual(
    await answers(ignores, [
      "src/main.ts",
      "src/new.ts",
      "build/out/bundle.js",
      "build/out/missing/deep.js",
      "dist/never/created.js",
      "debug.log",
      "logs/debug.log",
      "keep.log",
      "build/tracked.txt",
      "build/untracked.txt",
    ]),
    {
      "src/main.ts": false,
      "src/new.ts": false,
      "build/out/bundle.js": true,
      "build/out/missing/deep.js": true,
      "dist/never/created.js": true,
      "debug.log": true,
      "logs/debug.log": true,
      // Re-included by a negation
      "keep.log": false,
      // Tracked, so changes to it show although its folder is ignored
      "build/tracked.txt": false,
      "build/untracked.txt": true,
    },
  );
  // Staging a file in an ignored folder makes it count once told the index changed
  writeFiles(root, { "build/out/staged.js": "" });
  assert.equal(await ignores.isIgnored("build/out/staged.js"), true);
  git(root, "add", "-f", "build/out/staged.js");
  ignores.indexChanged();
  assert.equal(await ignores.isIgnored("build/out/staged.js"), false);
  assert.equal(await ignores.isIgnored("build/out/bundle.js"), true);
});

test("RepositoryIgnores reads new rules once told a .gitignore changed", async () => {
  const root = createRepository(createParent(), "repo", { ".gitignore": "build/\n", "app.ts": "" });
  const ignores = open(root);
  assert.equal(await ignores.isIgnored("build/a.js"), true);
  assert.equal(await ignores.isIgnored("cache/a.bin"), false);
  writeFileSync(path.join(root, ".gitignore"), "cache/\n");
  assert.equal(await ignores.gitignoreChanged(".gitignore"), true);
  assert.equal(await ignores.isIgnored("build/a.js"), false);
  assert.equal(await ignores.isIgnored("cache/a.bin"), true);
  // A .gitignore in an ignored folder is never read
  assert.equal(await ignores.gitignoreChanged("cache/.gitignore"), false);
});

test("RepositoryIgnores asks a submodule's own checker about paths inside it", async () => {
  const parent = createParent();
  const library = createRepository(parent, "library", { ".gitignore": "generated/\n", "lib.ts": "" });
  const root = createRepository(parent, "repo", { ".gitignore": "build/\n", "app.ts": "" });
  git(root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", library, "libs/library");
  git(root, "commit", "-qm", "add library");
  const ignores = open(root);
  assert.equal(await ignores.isIgnored("build/a.js"), true);
  assert.deepEqual(await answers(ignores, ["libs/library/generated/x.js", "libs/library/lib.ts", "libs/library/build/a.js"]), {
    "libs/library/generated/x.js": true,
    "libs/library/lib.ts": false,
    // The superproject's rules stop at the submodule
    "libs/library/build/a.js": false,
  });
  const located = await ignores.locate("libs/library/lib.ts");
  assert.equal(located.repository.root, path.join(root, "libs", "library"));
  assert.equal(located.path, "lib.ts");
  assert.equal((await ignores.locate("libs/library")).submoduleRoot, true);
  // The superproject's checker still answers: a path inside the submodule would have ended it
  assert.equal(await ignores.isIgnored("build/b.js"), true);
  assert.equal(await ignores.isIgnored("app.ts"), false);
});

test("RepositoryIgnores answers below a folder found ignored even while git cannot answer", async () => {
  const parent = createParent();
  const library = createRepository(parent, "library", { "lib.ts": "" });
  const root = createRepository(parent, "repo", { ".gitignore": "build/\n*.log\n", "app.ts": "" });
  git(root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", library, "libs/library");
  git(root, "commit", "-qm", "add library");
  // .gitmodules no longer names the submodule, so a path inside it reaches the superproject's checker, which exits
  writeFileSync(path.join(root, ".gitmodules"), "");
  const ignores = open(root);
  assert.equal(await ignores.isIgnored("build/a.js"), true);
  assert.equal(await ignores.isIgnored("libs/library/lib.ts"), false, "a checker that failed counts the path");
  // Git is not asked again for a while; the ignored folder still answers, other paths count
  assert.equal(await ignores.isIgnored("build/b.js"), true);
  assert.equal(await ignores.isIgnored("debug.log"), false);
});
