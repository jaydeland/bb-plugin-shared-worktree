import { useCallback, useEffect, useRef, useState } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../server/rpc-contract";
import { errorMessage } from "./format";
import type { CheckpointRow, FeedItem, SessionStatus } from "./types";

const POLL_MS = 10_000;
const FEED_LIMIT = 50;

/**
 * Own the session state of one thread: status, feed, and checkpoints.
 * Refetch on the realtime signal and poll every 10s as a fallback.
 * `act` runs one mutating call, tracks the busy key, and reports errors inline.
 */
export function useSession(threadId: string) {
  const rpc = useRpc<typeof rpcContract>();
  const [status, setStatus] = useState<SessionStatus | null>(null);
  const [feed, setFeed] = useState<FeedItem[]>([]);
  const [checkpoints, setCheckpoints] = useState<CheckpointRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const seq = useRef(0);

  const refresh = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const next = await rpc.call("status", { threadId });
      const [feedResult, cpResult] = await Promise.all([
        next.shared
          ? rpc.call("feed", { threadId, limit: FEED_LIMIT })
          : Promise.resolve({ items: [] as FeedItem[] }),
        rpc.call("checkpoints", { threadId }),
      ]);
      if (mine !== seq.current) return;
      setStatus(next);
      setFeed(feedResult.items);
      setCheckpoints(cpResult.checkpoints);
      setError(null);
    } catch (cause) {
      if (mine === seq.current) setError(errorMessage(cause));
    }
  }, [rpc, threadId]);

  useEffect(() => {
    setStatus(null);
    setFeed([]);
    setCheckpoints([]);
    void refresh();
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [refresh]);

  useRealtime(
    `shared-worktree:${threadId}`,
    useCallback(() => void refresh(), [refresh]),
  );

  const act = useCallback(
    async <T,>(key: string, run: () => Promise<T>): Promise<T | undefined> => {
      setBusy(key);
      setError(null);
      try {
        const result = await run();
        await refresh();
        return result;
      } catch (cause) {
        setError(errorMessage(cause));
        return undefined;
      } finally {
        setBusy(null);
      }
    },
    [refresh],
  );

  const actions = {
    share: () =>
      act("share", async () => {
        const { joinCode } = await rpc.call("share", { threadId });
        return joinCode;
      }),
    join: (joinCode: string) =>
      act("join", () => rpc.call("join", { threadId, joinCode })),
    leave: (deleteRemoteRef: boolean) =>
      act("leave", () => rpc.call("leave", { threadId, deleteRemoteRef })),
    pause: () => act("pause", () => rpc.call("pause", { threadId })),
    resume: () => act("resume", () => rpc.call("resume", { threadId })),
    syncNow: () => act("sync", () => rpc.call("syncNow", { threadId })),
    resolve: (peerActorId: string, choice: "ours" | "theirs") =>
      act(`resolve:${peerActorId}`, () =>
        rpc.call("resolve", { threadId, peerActorId, choice }),
      ),
    checkpointNow: () =>
      act("checkpoint", () => rpc.call("checkpointNow", { threadId })),
    rewind: (index: number) =>
      act("rewind", () => rpc.call("rewind", { threadId, index })),
  };

  return {
    status,
    feed,
    checkpoints,
    error,
    dismissError: () => setError(null),
    busy,
    actions,
  };
}
