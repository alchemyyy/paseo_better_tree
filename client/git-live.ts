import { useRpc } from "@getpaseo/plugin/client";
import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { gitChangesRpc, gitStatusRpc, gitWorktreesRpc } from "../shared/git-contracts";
import { changeColorsByPath } from "./change-list";
import { publishGitStatus } from "./change-registry";
import { isSameOrInsideAbsolute } from "./tree-model";

export const GIT_QUERY_KEY = ["better-tree", "git"] as const;
// The daemon reports each watched worktree's changes; only a worktree it cannot watch is polled,
// this often and only while shown in a focused window
export const GIT_REFRESH_MS = 30_000;
/** Git data older than this refetches when a hidden panel shows again */
export const GIT_STALE_MS = 2000;
/** How often a diff of a file in no repository rereads it; a prefetched diff stays fresh this long */
export const DIFF_REFRESH_MS = 4000;
const CHANGE_RETRY_MS = 2000;

export type WaitForChanges = (input: {
  worktree: string;
  version: number;
}) => Promise<{ version: number; refsVersion: number; watching: boolean }>;

/** Told about a worktree's changes: its queries are invalidated, and `onChange` runs */
export interface GitChangeSubscriber {
  queryClient?: QueryClient;
  onChange?: (refsChanged: boolean) => void;
}

interface ChangeLoop {
  subscribers: Set<GitChangeSubscriber>;
  /** Null until the daemon first answers; false when it cannot watch the worktree or does not answer */
  watching: boolean | null;
  stop(): void;
}

// One long-poll per worktree however many views follow it, so a change refreshes the cache once
const changeLoops = new Map<string, ChangeLoop>();
const watchingListeners = new Set<() => void>();

function setWatching(loop: ChangeLoop, watching: boolean | null): void {
  if (loop.watching === watching) return;
  loop.watching = watching;
  for (const listener of watchingListeners) listener();
}

function invalidateWorktree(queryClient: QueryClient, worktree: string, refsChanged: boolean): Promise<void> {
  return queryClient.invalidateQueries({
    predicate: ({ queryKey }) => {
      if (queryKey[0] !== "better-tree") return false;
      if (queryKey[1] === "diff-sources") {
        return typeof queryKey[2] === "string" && isSameOrInsideAbsolute(queryKey[2], worktree);
      }
      if (queryKey[1] !== "git") return false;
      switch (queryKey[2]) {
        case "status":
        case "summary":
        case "diff":
          return queryKey[3] === worktree;
        // History and branch lists only move with refs, so plain file edits leave them alone
        case "log":
          return refsChanged && queryKey[3] === worktree;
        case "worktrees":
          return refsChanged;
        default:
          return false;
      }
    },
  });
}

function startChangeLoop(worktree: string, waitForChanges: WaitForChanges, loop: ChangeLoop): () => void {
  let stopped = false;
  void (async () => {
    let version = 0;
    while (!stopped) {
      try {
        const result = await waitForChanges({ worktree, version });
        if (stopped) return;
        setWatching(loop, result.watching);
        // The first answer only establishes the version; later ones mean something in this worktree changed
        if (version !== 0 && result.version !== version) {
          const refsChanged = result.refsVersion > version;
          const queryClients = new Set<QueryClient>();
          for (const subscriber of loop.subscribers) {
            if (subscriber.queryClient) queryClients.add(subscriber.queryClient);
            subscriber.onChange?.(refsChanged);
          }
          await Promise.all([...queryClients].map((queryClient) => invalidateWorktree(queryClient, worktree, refsChanged)));
        }
        version = result.version;
      } catch {
        if (stopped) return;
        // Changes go unreported while the daemon does not answer, so views poll meanwhile
        setWatching(loop, false);
        await new Promise((resolve) => setTimeout(resolve, CHANGE_RETRY_MS));
      }
    }
  })();
  return () => {
    stopped = true;
  };
}

/**
 * Event-driven refresh: the daemon watches the worktree and answers a long-poll as soon as a file
 * git does not ignore (or the index, HEAD, refs) changes. Every subscriber's query cache then
 * refetches that worktree's changes, totals, and diffs, and its history and every branch list
 * too when refs moved. Returns the unsubscribe function.
 */
export function subscribeGitChanges(
  worktree: string,
  waitForChanges: WaitForChanges,
  subscriber: GitChangeSubscriber,
): () => void {
  let loop = changeLoops.get(worktree);
  if (!loop) {
    const created: ChangeLoop = { subscribers: new Set(), watching: null, stop: () => {} };
    created.stop = startChangeLoop(worktree, waitForChanges, created);
    changeLoops.set(worktree, created);
    loop = created;
  }
  loop.subscribers.add(subscriber);
  const subscribed = loop;
  return () => {
    subscribed.subscribers.delete(subscriber);
    if (subscribed.subscribers.size > 0) return;
    subscribed.stop();
    changeLoops.delete(worktree);
    if (subscribed.watching !== null) for (const listener of watchingListeners) listener();
  };
}

/** Whether the daemon watches the worktree: null while unknown or nothing follows it */
export function gitWatching(worktree: string): boolean | null {
  return changeLoops.get(worktree)?.watching ?? null;
}

/** Calls `listener` whenever any worktree's watching state changes; returns the unsubscribe function */
export function subscribeGitWatching(listener: () => void): () => void {
  watchingListeners.add(listener);
  return () => watchingListeners.delete(listener);
}

/** A query's polling: none while the daemon reports the worktree's changes, slow polling when it cannot */
export function gitRefetchInterval(watching: boolean | null): number | false {
  return watching === false ? GIT_REFRESH_MS : false;
}

/**
 * Follows the changes of every listed worktree while mounted (an empty list follows none), so
 * their queries refresh on change. Returns whether the daemon watches each, null while unknown.
 */
export function useGitChangeLoops(worktrees: readonly string[]): ReadonlyMap<string, boolean | null> {
  const waitForChanges = useRpc(gitChangesRpc);
  const queryClient = useQueryClient();
  // One string, so a re-render with an equal list keeps the subscriptions
  const joined = worktrees.join("\n");
  useEffect(() => {
    if (joined === "") return;
    const subscriber: GitChangeSubscriber = { queryClient };
    const unsubscribes = joined.split("\n").map((worktree) => subscribeGitChanges(worktree, waitForChanges, subscriber));
    return () => {
      for (const unsubscribe of unsubscribes) unsubscribe();
    };
  }, [joined, waitForChanges, queryClient]);
  // A string snapshot compares by value, so unrelated loops changing re-render nothing here
  const snapshot = useSyncExternalStore(subscribeGitWatching, () =>
    joined === "" ? "" : joined.split("\n").map((worktree) => String(gitWatching(worktree))).join("\n"),
  );
  return useMemo(() => {
    const states = snapshot === "" ? [] : snapshot.split("\n");
    const watching = new Map<string, boolean | null>();
    (joined === "" ? [] : joined.split("\n")).forEach((worktree, index) => {
      const state = states[index];
      watching.set(worktree, state === "true" ? true : state === "false" ? false : null);
    });
    return watching;
  }, [joined, snapshot]);
}

/** Follows one worktree's changes (none for null); returns whether the daemon watches it, null while unknown */
export function useGitChangeRefresh(worktree: string | null): boolean | null {
  const watching = useGitChangeLoops(worktree ? [worktree] : []);
  return worktree ? (watching.get(worktree) ?? null) : null;
}

/**
 * Change colors for the worktree holding `directory`, keyed by normalizeAbsolute path; empty
 * while `enabled` is off. Shares the Git panel's query cache
 */
export function useGitChangeColors(directory: string | null, enabled: boolean): ReadonlyMap<string, string> {
  const loadWorktrees = useRpc(gitWorktreesRpc);
  const loadStatus = useRpc(gitStatusRpc);
  // The worktree list belongs to the worktree it finds, known only after it loads; the interval
  // reads that worktree's watching state from the latest render
  const watchingRef = useRef<boolean | null>(null);
  const worktrees = useQuery({
    queryKey: [...GIT_QUERY_KEY, "worktrees", directory],
    queryFn: () => loadWorktrees({ root: directory ?? "" }),
    enabled: enabled && directory !== null,
    refetchInterval: () => gitRefetchInterval(watchingRef.current),
    refetchIntervalInBackground: false,
    staleTime: GIT_STALE_MS,
    retry: 1,
  });
  const worktree = enabled
    ? (worktrees.data?.worktrees.find((candidate) => candidate.current && !candidate.missing)?.path ?? null)
    : null;
  const watching = useGitChangeRefresh(worktree);
  watchingRef.current = watching;
  const status = useQuery({
    queryKey: [...GIT_QUERY_KEY, "status", worktree],
    queryFn: () => loadStatus({ worktree: worktree ?? "" }),
    enabled: worktree !== null,
    refetchInterval: gitRefetchInterval(watching),
    refetchIntervalInBackground: false,
    staleTime: GIT_STALE_MS,
    retry: 1,
  });
  const files = status.data?.files;
  useEffect(() => {
    if (worktree && files) publishGitStatus(worktree, files);
  }, [worktree, files]);
  return useMemo(
    () => (worktree && files ? changeColorsByPath(files, worktree) : new Map<string, string>()),
    [worktree, files],
  );
}
