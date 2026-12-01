import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { diffSourcesRpc } from "../shared/diff-contracts.ts";
import { readGitObjects } from "./object-reader.ts";
import { findTopLevel } from "./tree.ts";

/** Files and blobs larger than this show no diff */
export const MAX_TEXT_BYTES = 4 * 1024 * 1024;

export function isText(content: string): boolean {
  return !content.includes("\0");
}

/**
 * Git compares with line endings normalized (core.autocrlf, .gitattributes), so a CRLF working
 * copy matches its LF blob; without this every line differs by a trailing \r
 */
export function normalizeLineEndings(content: string): string {
  return content.replace(/\r\n/g, "\n");
}

async function readCurrent(filePath: string): Promise<string | null> {
  try {
    const stats = await stat(filePath);
    if (!stats.isFile() || stats.size > MAX_TEXT_BYTES) return null;
    const content = await readFile(filePath, "utf8");
    return isText(content) ? content : null;
  } catch {
    return null;
  }
}

/** HEAD's text for the file at `relative` (forward slashes) in `topLevel`: "" when the repository does not track it yet */
async function readOriginal(topLevel: string, relative: string): Promise<string | null> {
  try {
    // cat-file reads `HEAD:<path>` relative to the top level
    const [object] = await readGitObjects(topLevel, [`HEAD:${relative}`], MAX_TEXT_BYTES);
    // Not in HEAD: a new or untracked file, or a repository without commits
    if (!object.found || object.type !== "blob") return "";
    if (!object.content) return null;
    const original = object.content.toString("utf8");
    return isText(original) ? original : null;
  } catch {
    return "";
  }
}

/** Both sides of a file's diff against HEAD */
export async function readDiffSources(absolutePath: string): Promise<RpcOutput<typeof diffSourcesRpc>> {
  const [current, topLevel] = await Promise.all([readCurrent(absolutePath), findTopLevel(path.dirname(absolutePath))]);
  const original = topLevel
    ? await readOriginal(topLevel, path.relative(topLevel, absolutePath).split(path.sep).join("/"))
    : null;
  return {
    absolutePath,
    topLevel,
    current: current === null ? null : normalizeLineEndings(current),
    original: original === null ? null : normalizeLineEndings(original),
  };
}

export async function diffSources(
  { path: requestedPath, workspaceId }: RpcInput<typeof diffSourcesRpc>,
  { paseo }: PluginHandlerContext,
): Promise<RpcOutput<typeof diffSourcesRpc>> {
  let absolutePath = requestedPath;
  if (!path.isAbsolute(requestedPath)) {
    if (!workspaceId) throw new Error("A relative path needs its workspace");
    const workspace = paseo.workspaces.ref(workspaceId);
    if (!workspace.directory) await workspace.refresh();
    if (!workspace.directory) throw new Error("The workspace has no directory");
    absolutePath = path.join(workspace.directory, requestedPath);
  }
  return readDiffSources(path.resolve(absolutePath));
}
