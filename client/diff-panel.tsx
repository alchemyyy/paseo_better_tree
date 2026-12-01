import type { PluginTheme } from "@getpaseo/plugin";
import { type PluginWorkspacePanelProps, useRpc, useTabState } from "@getpaseo/plugin/client";
import { FlatList, Loading } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { Platform, Text, View } from "react-native";
import { z } from "zod";
import { diffSourcesRpc } from "../shared/diff-contracts";
import { gitDiffRpc } from "../shared/git-contracts";
import { codemirror } from "./codemirror";
import { DIFF_CONFIG } from "./diff-editor";
import { DiffTabStateSchema } from "./diff-tabs";
import { DiffLineView, lookFromTheme, ModeSelector, useMountedDiff } from "./diff-views";
import { DIFF_REFRESH_MS, gitRefetchInterval, useGitChangeRefresh } from "./git-live";
import { useOnScreen } from "./on-screen";
import { closeOriginalSide, openOriginalSide } from "./split-panes";
import { joinPath } from "./tree-model";
import { type DiffLine, parseUnifiedDiff } from "./git-model";

const NullableDiffStateSchema = DiffTabStateSchema.nullable();

function basename(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

const OriginalSideSchema = z.object({
  side: z.literal("original"),
  path: z.string(),
  pairKey: z.string(),
  openedAt: z.number(),
});
const DiffPanelStateSchema = z.union([OriginalSideSchema, DiffTabStateSchema]).nullable();
type RichMode = "unified" | "changes" | "split";
const RICH_MODES: readonly { mode: RichMode; label: string }[] = [
  { mode: "unified", label: "Unified" },
  { mode: "changes", label: "Changes only" },
  { mode: "split", label: "Split" },
];

/**
 * A file's diff against HEAD. A Git-panel tab shows unified, changes-only, or the current side of
 * a split (whose original side opens in a pane to its right); a split's original side is a tab too.
 */
export function DiffPanel(props: PluginWorkspacePanelProps) {
  const [state] = useTabState(props.tab, DiffPanelStateSchema, null);
  if (Platform.OS !== "web") return <LegacyDiffPanel {...props} />;
  if (state && "side" in state) return <OriginalSidePanel {...props} path={state.path} pairKey={state.pairKey} />;
  return <RichDiffPanel {...props} />;
}

/**
 * The file and HEAD's copy while the tab is on screen, refreshed by the change loop of the
 * repository holding the file: `worktree` when the tab names it, else the one the sources name.
 * A file in no repository polls instead. Showing the tab again refetches stale sources
 */
function useDiffSources(absolutePath: string | null, onScreen: boolean, worktree: string | null) {
  const loadSources = useRpc(diffSourcesRpc);
  // The repository may be known only once the sources load; the interval reads the latest render's
  const followRef = useRef<{ repository: string | null; watching: boolean | null }>({ repository: worktree, watching: null });
  const query = useQuery({
    queryKey: ["better-tree", "diff-sources", absolutePath],
    queryFn: () => loadSources({ path: absolutePath! }),
    enabled: absolutePath !== null && onScreen,
    refetchInterval: () =>
      followRef.current.repository === null ? DIFF_REFRESH_MS : gitRefetchInterval(followRef.current.watching),
    staleTime: DIFF_REFRESH_MS,
    retry: 1,
  });
  const repository = worktree ?? query.data?.topLevel ?? null;
  const watching = useGitChangeRefresh(onScreen ? repository : null);
  followRef.current = { repository, watching };
  return query;
}

function sourcesMessage(
  query: { isPending: boolean; isError: boolean; error: Error | null; data?: { original: string | null; current: string | null } },
): string | null {
  if (query.isPending) return null;
  if (query.isError) return query.error?.message ?? "Could not load the file";
  if (query.data?.current === null) return "This file cannot be shown as a diff (binary, deleted, or too large).";
  if (query.data?.original === null) return "This file is not in a Git repository, so there is nothing to compare.";
  return null;
}

function RichDiffPanel({ theme, tab }: PluginWorkspacePanelProps) {
  const [spec, setSpec] = useTabState(tab, NullableDiffStateSchema, null);
  const absolutePath = spec ? (spec.worktree ? joinPath(spec.worktree, spec.path) : spec.path) : null;
  const mode: RichMode = spec?.mode ?? "unified";
  // On the outer view: the host is hidden while the sources load
  const rootRef = useRef<View>(null);
  const query = useDiffSources(absolutePath, useOnScreen(rootRef), spec?.worktree || null);
  const look = useMemo(() => lookFromTheme(theme), [theme]);
  const hostRef = useRef<View>(null);
  const pairKey = absolutePath ? `diff|${absolutePath}` : null;
  useMountedDiff(
    hostRef,
    query.data,
    basename(query.data?.absolutePath ?? ""),
    mode === "split" ? "current" : mode,
    look,
    mode === "split" ? pairKey : null,
  );

  // Split opens the original side in a pane to the right; leaving split closes it
  useEffect(() => {
    if (mode !== "split" || !pairKey || !absolutePath || !query.data) return;
    openOriginalSide(hostRef.current, pairKey, absolutePath);
    return () => closeOriginalSide(hostRef.current, pairKey);
  }, [mode, pairKey, absolutePath, query.data !== undefined]);

  const totals = useMemo(() => {
    const original = query.data?.original;
    const current = query.data?.current;
    if (original == null || current == null) return null;
    return countChangedLines(original, current);
  }, [query.data?.original, query.data?.current]);

  const muted = theme.colors.foregroundMuted;
  const message = !spec ? "Pick a file in the Git panel." : sourcesMessage(query);
  return (
    <View ref={rootRef} style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      {spec ? (
        <View style={[headerStyle(theme), { gap: 8 }]}>
          <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontWeight: "600" }}>
            {basename(spec.path)}
          </Text>
          <Text numberOfLines={1} style={{ flex: 1, color: muted, fontSize: 12 }}>
            {spec.path}
            {spec.worktree ? ` · ${basename(spec.worktree)}` : ""}
          </Text>
          {totals ? (
            <>
              <Text style={{ color: theme.colors.statusSuccess, fontSize: 12 }}>+{totals.additions}</Text>
              <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>−{totals.deletions}</Text>
            </>
          ) : null}
          <ModeSelector options={RICH_MODES} value={mode} theme={theme} onChange={(next) => spec && setSpec({ ...spec, mode: next })} />
        </View>
      ) : null}
      {message ? (
        <Text style={{ padding: 12, color: query.isError ? theme.colors.statusDanger : muted }}>{message}</Text>
      ) : query.isPending && spec ? (
        <Loading />
      ) : null}
      <View ref={hostRef} style={{ flex: 1, minHeight: 0, display: message || query.isPending ? "none" : "flex" }} />
    </View>
  );
}

function OriginalSidePanel({ theme, path, pairKey }: PluginWorkspacePanelProps & { path: string; pairKey: string }) {
  const rootRef = useRef<View>(null);
  const query = useDiffSources(path, useOnScreen(rootRef), null);
  const look = useMemo(() => lookFromTheme(theme), [theme]);
  const hostRef = useRef<View>(null);
  useMountedDiff(hostRef, query.data, basename(path), "original", look, pairKey);
  const message = sourcesMessage(query);
  return (
    <View ref={rootRef} style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <View style={[headerStyle(theme), { gap: 8 }]}>
        <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontWeight: "600" }}>
          {basename(path)}
        </Text>
        <Text numberOfLines={1} style={{ flex: 1, color: theme.colors.foregroundMuted, fontSize: 12 }}>
          HEAD (original)
        </Text>
      </View>
      {message ? <Text style={{ padding: 12, color: theme.colors.foregroundMuted }}>{message}</Text> : null}
      {query.isPending ? <Loading /> : null}
      <View ref={hostRef} style={{ flex: 1, minHeight: 0, display: message || query.isPending ? "none" : "flex" }} />
    </View>
  );
}

function headerStyle(theme: PluginTheme) {
  return {
    flexDirection: "row" as const,
    alignItems: "center" as const,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderBottomWidth: 1,
    borderBottomColor: theme.colors.border,
  };
}

/** Line additions and deletions between two texts, from the same chunks the view draws */
function countChangedLines(original: string, current: string): { additions: number; deletions: number } {
  const { Text: CodeText } = codemirror().state;
  const { Chunk } = codemirror().merge;
  const a = CodeText.of(original.split("\n"));
  const b = CodeText.of(current.split("\n"));
  let additions = 0;
  let deletions = 0;
  for (const chunk of Chunk.build(a, b, DIFF_CONFIG)) {
    if (chunk.toB > chunk.fromB) additions += b.lineAt(chunk.endB).number - b.lineAt(chunk.fromB).number + 1;
    if (chunk.toA > chunk.fromA) deletions += a.lineAt(chunk.endA).number - a.lineAt(chunk.fromA).number + 1;
  }
  return { additions, deletions };
}

/** Line-by-line unified diff for native, where the CodeMirror view cannot run; the worktree's change loop refreshes it */
function LegacyDiffPanel({ theme, tab }: PluginWorkspacePanelProps) {
  const [spec] = useTabState(tab, NullableDiffStateSchema, null);
  const loadDiff = useRpc(gitDiffRpc);
  const rootRef = useRef<View>(null);
  const onScreen = useOnScreen(rootRef);
  const watching = useGitChangeRefresh(onScreen ? spec?.worktree || null : null);
  const diff = useQuery({
    queryKey: ["better-tree", "git", "diff", spec?.worktree, spec?.path],
    queryFn: () => loadDiff({ worktree: spec!.worktree, path: spec!.path }),
    enabled: spec !== null && onScreen,
    refetchInterval: gitRefetchInterval(watching),
    refetchIntervalInBackground: false,
  });
  const lines = useMemo(() => parseUnifiedDiff(diff.data?.diff ?? ""), [diff.data?.diff]);
  const totals = useMemo(() => {
    let additions = 0;
    let deletions = 0;
    for (const line of lines) {
      if (line.kind === "add") additions++;
      else if (line.kind === "delete") deletions++;
    }
    return { additions, deletions };
  }, [lines]);
  const renderLine = useCallback(
    ({ item }: { item: DiffLine }) => <DiffLineView line={item} theme={theme} />,
    [theme],
  );

  const muted = theme.colors.foregroundMuted;
  let body;
  if (!spec) {
    body = <Text style={{ padding: 12, color: muted }}>Pick a file in the Git panel.</Text>;
  } else if (diff.isPending) {
    body = <Loading />;
  } else if (diff.isError) {
    body = <Text style={{ padding: 12, color: theme.colors.statusDanger }}>{diff.error.message}</Text>;
  } else if (lines.length === 0) {
    body = <Text style={{ padding: 12, color: muted }}>No changes.</Text>;
  } else {
    body = (
      <FlatList
        data={lines}
        keyExtractor={(_, index) => String(index)}
        renderItem={renderLine}
        contentContainerStyle={{ paddingVertical: 4 }}
      />
    );
  }

  return (
    <View ref={rootRef} style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      {spec ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            paddingHorizontal: 12,
            paddingVertical: 8,
            borderBottomWidth: 1,
            borderBottomColor: theme.colors.border,
          }}
        >
          <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontWeight: "600" }}>
            {basename(spec.path)}
          </Text>
          <Text numberOfLines={1} style={{ flex: 1, color: muted, fontSize: 12 }}>
            {spec.path} · {basename(spec.worktree)}
          </Text>
          <Text style={{ color: theme.colors.statusSuccess, fontSize: 12 }}>+{totals.additions}</Text>
          <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>−{totals.deletions}</Text>
        </View>
      ) : null}
      {body}
    </View>
  );
}
