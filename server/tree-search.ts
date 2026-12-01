import { type FSWatcher, watch } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { SearchEntry, searchTreeRpc } from "../shared/contracts";
// NOTE: Explicit extensions so `node --test` can load this module directly
import { matchesTreeFilter, parseTreeFilter } from "../shared/tree-filter.ts";
import { mapLimited } from "./file-work.ts";
import { fileIconId } from "./file-icons.ts";
import { runGitProcess } from "./git-process.ts";
import { acquireRepositoryIgnores, releaseRepositoryIgnores, type RepositoryIgnores } from "./ignore-checker.ts";
import { compareTreeEntries, findTopLevel, HIDDEN_NAMES, isRepositoryFolder, UNSEARCHED_FOLDERS } from "./tree.ts";

// Listing must not take index.lock away from the user's own git commands
const GIT_ENVIRONMENT = { ...process.env, GIT_OPTIONAL_LOCKS: "0" };
const GIT_MAX_BUFFER = 256 * 1024 * 1024;
const GIT_TIMEOUT_MS = 20_000;
const GIT_MODE_SUBMODULE = "160000";
const GIT_MODE_SYMLINK = "120000";

/** Matches a search lists at most, nearest the root first; the rest are only counted */
export const MAX_LISTED_MATCHES = 1000;
// shortcut: bounds one listing's entries and walking time, raise if large folders come back incomplete
const MAX_ENTRIES = 200_000;
const WALK_BUDGET_MS = 4000;
// A root's listing stays until a watcher on the root sees an entry come, go, or move that the
// listing could hold; searches then list it again. Idle roots stop being watched
// shortcut: raise if reopening a filtered tree after a pause lists it again too often
const SEARCH_IDLE_MS = 120_000;
const SWEEP_INTERVAL_MS = 30_000;
/** A listing of a root no watcher covers answers only the searches that follow it this soon, so typing lists it once */
const UNWATCHED_LISTING_TTL_MS = 2000;

/** "unknown" is a link, resolved with stat once it is listed */
type EntryKind = "file" | "directory" | "unknown";

/** Everything a search can match under one root */
interface Listing {
  /** Forward-slash paths relative to the root, each once */
  paths: string[];
  kinds: EntryKind[];
  /** The paths lowercased, made by the first search that reads the listing */
  lowerPaths: string[] | null;
  /** Listing stopped early: too many entries, or too slow */
  incomplete: boolean;
  /** Prefixes under the root of the folders git listed, each a repository's top level or the root */
  repositories: string[];
}

interface ListingBuild {
  listing: Listing;
  /** Folders added so far; many files share them */
  folders: Set<string>;
  deadline: number;
}

function joinRelative(prefix: string, relativePath: string): string {
  return prefix && relativePath ? `${prefix}/${relativePath}` : prefix || relativePath;
}

/** Adds one entry; false once the listing is full */
function addEntry(build: ListingBuild, relativePath: string, kind: EntryKind): boolean {
  const { listing } = build;
  if (listing.paths.length >= MAX_ENTRIES) {
    listing.incomplete = true;
    return false;
  }
  listing.paths.push(relativePath);
  listing.kinds.push(kind);
  return true;
}

function addFolder(build: ListingBuild, relativePath: string): boolean {
  if (build.folders.has(relativePath)) return true;
  build.folders.add(relativePath);
  return addEntry(build, relativePath, "directory");
}

/** Adds a path git listed, with the folders above it; a path inside an unsearched folder stops there */
function addListedPath(build: ListingBuild, relativePath: string, kind: EntryKind): boolean {
  for (let slash = relativePath.indexOf("/"); slash !== -1; slash = relativePath.indexOf("/", slash + 1)) {
    const folder = relativePath.slice(0, slash);
    if (!addFolder(build, folder)) return false;
    if (UNSEARCHED_FOLDERS.has(folder.slice(folder.lastIndexOf("/") + 1))) return true;
  }
  return kind === "directory" ? addFolder(build, relativePath) : addEntry(build, relativePath, kind);
}

function splitRecords(output: string): string[] {
  return output.split("\0").filter((record) => record !== "");
}

/** Git processes searches run at once; repositories with many submodules list in parallel */
const GIT_CONCURRENCY = 8;
let gitRunning = 0;
const gitWaiting: (() => void)[] = [];

async function git(cwd: string, args: string[]): Promise<string> {
  if (gitRunning < GIT_CONCURRENCY) gitRunning++;
  // NOTE: executor form, since tsconfig's ES2023 lib has no Promise.withResolvers
  else await new Promise<void>((resolve) => gitWaiting.push(resolve));
  try {
    const result = await runGitProcess(cwd, args, {
      env: GIT_ENVIRONMENT,
      maxBuffer: GIT_MAX_BUFFER,
      timeout: GIT_TIMEOUT_MS,
    });
    if (result.error !== null) throw new Error(result.error);
    return result.stdout;
  } finally {
    // A waiting call takes over the slot
    const next = gitWaiting.shift();
    if (next) next();
    else gitRunning--;
  }
}

/**
 * Adds the files of the repository holding `directory` (at `prefix` under the root), its
 * .gitignore applied, then those of the repositories nested in it: submodules and repositories
 * git leaves untracked. False when git cannot list `directory`.
 */
async function addRepository(build: ListingBuild, directory: string, prefix: string): Promise<boolean> {
  let output: string[];
  try {
    output = await Promise.all([
      git(directory, ["ls-files", "-z", "--stage"]),
      // "? <path>" for an untracked file git does not ignore, "R <path>" for one deleted from disk
      git(directory, ["ls-files", "-z", "-t", "--others", "--deleted", "--exclude-standard"]),
    ]);
  } catch {
    return false;
  }
  build.listing.repositories.push(prefix);
  const [staged = "", changes = ""] = output;
  const untracked: string[] = [];
  const deleted = new Set<string>();
  for (const record of splitRecords(changes)) {
    if (record.startsWith("? ")) untracked.push(record.slice(2));
    else if (record.startsWith("R ")) deleted.add(record.slice(2));
  }
  const nested: string[] = [];
  let previous = "";
  for (const record of splitRecords(staged)) {
    // "<mode> <object> <stage>\t<path>"; a conflicted path repeats once per stage
    const tab = record.indexOf("\t");
    const file = record.slice(tab + 1);
    if (tab < 0 || file === previous || deleted.has(file)) continue;
    previous = file;
    const mode = record.slice(0, tab).split(" ")[0];
    if (mode === GIT_MODE_SUBMODULE) nested.push(file);
    const kind = mode === GIT_MODE_SUBMODULE ? "directory" : mode === GIT_MODE_SYMLINK ? "unknown" : "file";
    if (!addListedPath(build, joinRelative(prefix, file), kind)) return true;
  }
  for (const record of untracked) {
    // An untracked repository inside lists as its folder, with a trailing slash
    const isRepository = record.endsWith("/");
    const relativePath = isRepository ? record.slice(0, -1) : record;
    if (isRepository) nested.push(relativePath);
    if (!addListedPath(build, joinRelative(prefix, relativePath), isRepository ? "directory" : "file")) return true;
  }
  await Promise.all(
    nested.map(async (repository) => {
      if (build.listing.incomplete) return;
      if (Date.now() > build.deadline) {
        build.listing.incomplete = true;
        return;
      }
      const absolute = path.join(directory, repository);
      const nestedPrefix = joinRelative(prefix, repository);
      // An uninitialized submodule is an empty folder, where git would list the outer repository
      if (!(await isRepositoryFolder(absolute))) return;
      if (!(await addRepository(build, absolute, nestedPrefix))) await addWalk(build, absolute, nestedPrefix);
    }),
  );
  return true;
}

/** Adds everything under `directory` (at `prefix` under the root), breadth first, without following links */
async function addWalk(build: ListingBuild, directory: string, prefix: string): Promise<void> {
  const queue = [""];
  // Repositories met on the way list through git while the walk goes on
  const repositories: Promise<void>[] = [];
  walk: for (let next = 0; next < queue.length; next++) {
    if (build.listing.incomplete) break;
    if (Date.now() > build.deadline) {
      build.listing.incomplete = true;
      break;
    }
    const folder = queue[next]!;
    const absolute = folder ? path.join(directory, folder) : directory;
    const dirents = await readdir(absolute, { withFileTypes: true }).catch(() => null);
    if (!dirents) continue;
    // A repository inside applies its own .gitignore; one git cannot list is walked like any folder
    if (folder !== "" && dirents.some((dirent) => dirent.name === ".git")) {
      const folderPrefix = joinRelative(prefix, folder);
      repositories.push(
        addRepository(build, absolute, folderPrefix).then((listed) =>
          listed ? undefined : addWalk(build, absolute, folderPrefix),
        ),
      );
      continue;
    }
    for (const dirent of dirents) {
      if (HIDDEN_NAMES.has(dirent.name)) continue;
      const relativePath = joinRelative(folder, dirent.name);
      const listedPath = joinRelative(prefix, relativePath);
      if (dirent.isDirectory()) {
        if (!addFolder(build, listedPath)) break walk;
        if (!UNSEARCHED_FOLDERS.has(dirent.name)) queue.push(relativePath);
      } else if (!addEntry(build, listedPath, dirent.isSymbolicLink() ? "unknown" : "file")) {
        break walk;
      }
    }
  }
  await Promise.all(repositories);
}

/**
 * Lists what a search under `root` can find. A folder in a repository lists through git, so its
 * .gitignore applies; anything else is walked, each repository met on the way listing through git
 */
async function listTree(root: string): Promise<Listing> {
  listingsBuilt++;
  const build: ListingBuild = {
    listing: { paths: [], kinds: [], lowerPaths: null, incomplete: false, repositories: [] },
    folders: new Set(),
    deadline: Date.now() + WALK_BUDGET_MS,
  };
  // Git lists nothing for an ignored folder or a repository without files; those are walked
  const listedByGit = await addRepository(build, root, "");
  if (!listedByGit || build.listing.paths.length === 0) {
    // The walk lists what git would not, so git's ignore rules no longer describe the root
    build.listing.repositories = [];
    await addWalk(build, root, "");
  }
  return build.listing;
}

let listingsBuilt = 0;

/** Listings built since the plugin started; tests read it to tell a cached answer from a new listing */
export function searchListingsBuilt(): number {
  return listingsBuilt;
}

/** A repository a listing used, with what git ignores in it */
interface ListedRepository {
  /** Its folder under the search root, forward slashes; "" for the root */
  prefix: string;
  /** The search root's folder under the repository's top level, when the root is inside it; "" otherwise */
  inner: string;
  ignores: RepositoryIgnores;
}

interface RootListing {
  listing: Promise<Listing>;
  /** Set once the listing is built, longest prefix first */
  repositories: ListedRepository[] | null;
  /** Entries that came, went, or moved while the listing was built, checked once it is */
  queued: string[];
}

interface SearchRoot {
  /** Null when the root could not be watched; its listing then expires on its own */
  watcher: FSWatcher | null;
  current: RootListing | null;
  lastSearched: number;
}

const searchRoots = new Map<string, SearchRoot>();
let sweepTimer: ReturnType<typeof setInterval> | null = null;

function dropListing(root: SearchRoot): void {
  const { current } = root;
  if (!current) return;
  root.current = null;
  for (const repository of current.repositories ?? []) releaseRepositoryIgnores(repository.ignores);
}

function closeSearchRoot(key: string, root: SearchRoot): void {
  root.watcher?.close();
  root.watcher = null;
  dropListing(root);
  if (searchRoots.get(key) === root) searchRoots.delete(key);
}

/** The repository holding `name` (forward slashes, under the root): the listed one with the longest prefix */
function owningRepository(repositories: readonly ListedRepository[], name: string): ListedRepository | null {
  return repositories.find(({ prefix }) => prefix === "" || name.startsWith(`${prefix}/`)) ?? null;
}

function pathInRepository(repository: ListedRepository, name: string): string {
  return joinRelative(repository.inner, repository.prefix ? name.slice(repository.prefix.length + 1) : name);
}

/** Drops the listing unless git ignores `name`, which no listing holds; outside listed repositories everything counts */
async function checkEntryChange(root: SearchRoot, current: RootListing, name: string): Promise<void> {
  const repository = owningRepository(current.repositories ?? [], name);
  const ignored = repository ? await repository.ignores.isIgnored(pathInRepository(repository, name)) : false;
  if (!ignored && root.current === current) dropListing(root);
}

/** A `.gitignore` changed, or a `.git` came or went: what git lists may differ */
async function checkRulesChange(root: SearchRoot, current: RootListing, name: string, gitignore: boolean): Promise<void> {
  const repository = owningRepository(current.repositories ?? [], name);
  if (repository) {
    const relativePath = pathInRepository(repository, name);
    if (gitignore) {
      if (!(await repository.ignores.gitignoreChanged(relativePath))) return;
    } else {
      // A repository being deleted loses its `.git` first; its checker must let go of the folder
      (await repository.ignores.locate(relativePath)).repository.reset();
    }
  }
  if (root.current === current) dropListing(root);
}

function onRootEvent(root: SearchRoot, event: "rename" | "change", filename: string | null): void {
  const { current } = root;
  if (!current) return;
  if (filename === null) {
    dropListing(root);
    return;
  }
  const name = filename.replace(/\\/g, "/");
  const segments = name.split("/");
  const last = segments[segments.length - 1];
  // Edits leave every listing alone, except to the rules deciding what git lists
  if (event !== "rename" && last !== ".gitignore") return;
  // Git's own files are never listed; a `.git` coming or going makes a folder a repository or not
  const gitSegment = segments.indexOf(".git");
  if (gitSegment !== -1 && gitSegment < segments.length - 1) return;
  // Nothing inside these folders is listed
  if (segments.slice(0, -1).some((segment) => UNSEARCHED_FOLDERS.has(segment))) return;
  if (!current.repositories) {
    current.queued.push(name);
    return;
  }
  const checking =
    last === ".gitignore" || gitSegment !== -1
      ? checkRulesChange(root, current, name, last === ".gitignore")
      : checkEntryChange(root, current, name);
  // Whatever went wrong, listing again is safer than keeping a stale listing
  checking.catch(() => {
    if (root.current === current) dropListing(root);
  });
}

function openSearchRoot(key: string, directory: string): SearchRoot {
  const root: SearchRoot = { watcher: null, current: null, lastSearched: Date.now() };
  try {
    const watcher = watch(directory, { recursive: true }, (event, filename) => onRootEvent(root, event, filename));
    // A watcher that dies (folder removed) ends the root; the next search opens it again
    watcher.on("error", () => closeSearchRoot(key, root));
    // Only searches keep the plugin busy; the sweep closes an idle root
    watcher.unref();
    root.watcher = watcher;
  } catch {
    // Unwatchable folder; its listings expire on their own
  }
  sweepTimer ??= setInterval(() => {
    const now = Date.now();
    for (const [rootKey, searchRoot] of searchRoots) {
      if (now - searchRoot.lastSearched > SEARCH_IDLE_MS) closeSearchRoot(rootKey, searchRoot);
    }
  }, SWEEP_INTERVAL_MS);
  sweepTimer.unref();
  return root;
}

/** The repositories a listing used, each with its ignore checker, longest prefix first */
async function listedRepositories(directory: string, listing: Listing): Promise<ListedRepository[]> {
  const repositories = await Promise.all(
    listing.repositories.map(async (prefix): Promise<ListedRepository> => {
      const folder = prefix ? path.join(directory, prefix) : directory;
      // Only the root can sit below its repository's top level; nested ones were found by their `.git`
      const topLevel = prefix ? folder : ((await findTopLevel(folder)) ?? folder);
      const inner = path.relative(topLevel, folder).split(path.sep).join("/");
      return { prefix, inner, ignores: acquireRepositoryIgnores(topLevel) };
    }),
  );
  return repositories.sort((left, right) => right.prefix.length - left.prefix.length);
}

/** The root's listing, kept until an entry it could hold comes, goes, or moves */
function cachedListing(directory: string): Promise<Listing> {
  const key = process.platform === "win32" ? directory.toLowerCase() : directory;
  let root = searchRoots.get(key);
  if (!root) {
    root = openSearchRoot(key, directory);
    searchRoots.set(key, root);
  }
  root.lastSearched = Date.now();
  if (root.current) return root.current.listing;
  // The watcher runs before the listing starts, so nothing changing during it goes unseen
  const current: RootListing = { listing: listTree(directory), repositories: null, queued: [] };
  root.current = current;
  const searchRoot = root;
  const forget = () => {
    if (searchRoot.current === current) dropListing(searchRoot);
  };
  current.listing
    .then(async (listing) => {
      if (searchRoot.current !== current) return;
      if (!searchRoot.watcher) {
        // Freshness counts from when the listing is done, so a slow walk still serves the next keystroke
        setTimeout(forget, UNWATCHED_LISTING_TTL_MS).unref();
        return;
      }
      const repositories = await listedRepositories(directory, listing);
      if (searchRoot.current !== current) {
        for (const repository of repositories) releaseRepositoryIgnores(repository.ignores);
        return;
      }
      current.repositories = repositories;
      for (const name of current.queued.splice(0)) onRootEvent(searchRoot, "rename", name);
    })
    .catch(forget);
  return current.listing;
}

/** Drops cached listings; the tree's own changes call this, so the next search sees them */
export function forgetSearchListings(): void {
  for (const root of searchRoots.values()) dropListing(root);
}

/** Closes every search watcher and drops every listing; the plugin's cleanup calls this */
export function stopSearchWatches(): void {
  for (const [key, root] of searchRoots) closeSearchRoot(key, root);
  if (sweepTimer) clearInterval(sweepTimer);
  sweepTimer = null;
}

function toEntry(relativePath: string, kind: "file" | "directory", matched: boolean): SearchEntry {
  const name = relativePath.slice(relativePath.lastIndexOf("/") + 1);
  return { name, path: relativePath, kind, icon: kind === "file" ? fileIconId(name) : undefined, matched };
}

function depthOf(relativePath: string): number {
  let depth = 0;
  for (let slash = relativePath.indexOf("/"); slash !== -1; slash = relativePath.indexOf("/", slash + 1)) depth++;
  return depth;
}

/**
 * Entries under `root` matching the filter text, with the folders that lead to them, in tree
 * order. The first MAX_LISTED_MATCHES matches nearest the root are listed; all are counted.
 */
export async function searchTree({
  root,
  query,
}: RpcInput<typeof searchTreeRpc>): Promise<RpcOutput<typeof searchTreeRpc>> {
  const filter = parseTreeFilter(query);
  if (!filter) return { entries: [], matchCount: 0, incomplete: false };
  const directory = path.resolve(root);
  if (!(await stat(directory).catch(() => null))?.isDirectory()) throw new Error(`Folder does not exist: ${root}`);
  const listing = await cachedListing(directory);
  const { paths, kinds } = listing;
  const lowerPaths = (listing.lowerPaths ??= paths.map((relativePath) => relativePath.toLowerCase()));
  const matches: { index: number; depth: number }[] = [];
  lowerPaths.forEach((lowerPath, index) => {
    if (matchesTreeFilter(filter, lowerPath)) matches.push({ index, depth: depthOf(lowerPath) });
  });
  matches.sort((left, right) => left.depth - right.depth || (paths[left.index]! < paths[right.index]! ? -1 : 1));
  const listed = matches.slice(0, MAX_LISTED_MATCHES).map((match) => match.index);
  await Promise.all(
    listed
      .filter((index) => kinds[index] === "unknown")
      .map(async (index) => {
        const target = await stat(path.join(directory, paths[index]!)).catch(() => null);
        // A broken link lists as a file, as in the tree
        kinds[index] = target?.isDirectory() ? "directory" : "file";
      }),
  );

  const shown = new Map<string, SearchEntry>();
  for (const index of listed) {
    shown.set(paths[index]!, toEntry(paths[index]!, kinds[index] === "directory" ? "directory" : "file", true));
  }
  for (const matchPath of [...shown.keys()]) {
    for (let slash = matchPath.lastIndexOf("/"); slash > 0; slash = matchPath.lastIndexOf("/", slash - 1)) {
      const folder = matchPath.slice(0, slash);
      // A folder already shown brings its own ancestors
      if (shown.has(folder)) break;
      shown.set(folder, toEntry(folder, "directory", matchesTreeFilter(filter, folder.toLowerCase())));
    }
  }
  // Shown folders are marked as the tree's listings mark them
  await mapLimited([...shown.values()], async (entry) => {
    if (entry.kind === "directory") entry.repository = await isRepositoryFolder(path.join(directory, entry.path));
  });
  const children = new Map<string, SearchEntry[]>();
  for (const entry of shown.values()) {
    const parent = entry.path.slice(0, Math.max(0, entry.path.lastIndexOf("/")));
    const siblings = children.get(parent);
    if (siblings) siblings.push(entry);
    else children.set(parent, [entry]);
  }
  for (const siblings of children.values()) siblings.sort(compareTreeEntries);
  const entries: SearchEntry[] = [];
  const pending = [...(children.get("") ?? [])].reverse();
  while (pending.length > 0) {
    const entry = pending.pop()!;
    entries.push(entry);
    const below = children.get(entry.path);
    if (below) for (let index = below.length - 1; index >= 0; index--) pending.push(below[index]!);
  }
  return { entries, matchCount: matches.length, incomplete: listing.incomplete };
}
