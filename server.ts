// Shared Worktree: several people (and their agents) work in one git worktree.
// The engine (host.ts) runs git on the host. This server owns the session
// state, the feed, the poll loop, the CLI, the agent tools, and the panel RPC.
import {
  PluginCliError,
  cliCommand,
  defineCli,
  experimental_PluginRpcRefusal,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import { hostContract, hostSignals, type SyncResult } from "./contract.ts";
import {
  actorDisplayName,
  computeActorId,
  formatJoinCode,
  generateSessionId,
  parseJoinCode,
  selectKind,
  turnExcerpt,
} from "./src/server/ids.ts";
import {
  boundText,
  formatCheckpoints,
  formatConflicts,
  formatFeed,
  formatPeers,
} from "./src/server/format.ts";
import { channelFor, rpcContract, threadIdSchema, type SessionStatus } from "./src/server/rpc-contract.ts";
import { MIGRATIONS, createStore, type SessionRow } from "./src/server/store.ts";

const DEBOUNCE_MS = 1500;
const MAX_PEER_NAME = 40;

function refuse(code: "invalid" | "not_found" | "conflict" | "forbidden", message: string): never {
  throw new experimental_PluginRpcRefusal({ code, message });
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Strip control characters and cap the length of a name that comes from a peer. */
function safeName(name: string): string {
  return name.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim().slice(0, MAX_PEER_NAME) || "unknown";
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    remote: { type: "string", label: "Git remote used to exchange changes", default: "origin" },
    pollSeconds: {
      type: "number",
      label: "Seconds between syncs with other people (2 to 60)",
      experimental_schema: z.number().int().min(2).max(60),
      default: 5,
    },
    maxFileKb: {
      type: "number",
      label: "Largest file to share, in KB",
      experimental_schema: z.number().int().min(1).max(1_000_000),
      default: 1024,
    },
    syncMode: {
      type: "select",
      label: "When to share changes",
      description: "turn: push and pull only when an agent turn starts or ends. live: also share every file save and poll peers.",
      options: ["turn", "live"],
      experimental_optionLabels: { turn: "At turn boundaries", live: "Live (every save)" },
      default: "turn",
    },
    autoCheckpoints: {
      type: "boolean",
      label: "Save a checkpoint before and after each agent turn",
      default: true,
    },
  });

  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  const store = createStore(db as never);
  const host = bb.hosts.experimental_client({ contract: hostContract, experimental_signals: hostSignals });

  // --- In-memory state ---------------------------------------------------

  const locks = new Map<string, Promise<unknown>>();
  const lastErrors = new Map<string, string>();
  const lastSyncAt = new Map<string, number>();
  const turnLabels = new Map<string, string | null>();
  const debounce = new Map<string, ReturnType<typeof setTimeout>>();
  const notGitEnvironments = new Set<string>();
  /** Threads in an active session, with the safe names of the other people. Read by the sync configure hook. */
  const activeSessions = new Map<string, string[]>();
  let disposed = false;

  /** Run `work` after every earlier job of the same thread. One failure does not block the next job. */
  function withLock<T>(threadId: string, work: () => Promise<T>): Promise<T> {
    const previous = locks.get(threadId) ?? Promise.resolve();
    const next = previous.then(work, work);
    const tail = next.catch(() => undefined);
    locks.set(threadId, tail);
    void tail.then(() => {
      if (locks.get(threadId) === tail) locks.delete(threadId);
    });
    return next;
  }

  function guard(label: string, work: () => Promise<void> | void) {
    Promise.resolve()
      .then(work)
      .catch((error) => bb.log.warn(`${label}: ${errorText(error)}`));
  }

  function refreshActive(threadId: string) {
    const session = store.session(threadId);
    if (session === null || session.status !== "active") {
      activeSessions.delete(threadId);
      return;
    }
    const names = store
      .peers(session.sessionId)
      .filter((peer) => peer.actorId !== session.actorId)
      .map((peer) => safeName(peer.actorName));
    activeSessions.set(threadId, names);
  }
  for (const session of store.sessions()) refreshActive(session.threadId);

  function publish(threadId: string) {
    try {
      bb.realtime.publish(channelFor(threadId), { at: Date.now() });
    } catch (error) {
      bb.log.warn(`publish: ${errorText(error)}`);
    }
  }

  // --- Thread and environment lookups ------------------------------------

  type EnvLookup =
    | { ok: true; hostId: string; cwd: string; environmentId: string; threadStatus: string; title: string | null }
    | { ok: false; reason: string; environmentId: string | null };

  async function lookupEnv(threadId: string): Promise<EnvLookup> {
    const thread = await bb.sdk.threads.get({ threadId });
    const environmentId = thread.environmentId;
    if (environmentId === null || environmentId === undefined) {
      return { ok: false, reason: "The thread has no environment.", environmentId: null };
    }
    const env = await bb.sdk.environments.get({ environmentId });
    if (env.path === null || env.path === undefined || env.path === "") {
      return { ok: false, reason: "The environment has no working folder.", environmentId };
    }
    if (env.isGitRepo === false) return { ok: false, reason: "The working folder is not a git repository.", environmentId };
    if (env.status !== "ready") return { ok: false, reason: `The environment is not ready (${String(env.status)}).`, environmentId };
    return {
      ok: true,
      hostId: env.hostId,
      cwd: env.path,
      environmentId,
      threadStatus: String(thread.status),
      title: thread.title ?? null,
    };
  }

  async function requireEnv(threadId: string) {
    const found = await lookupEnv(threadId);
    if (!found.ok) refuse("invalid", found.reason);
    return found;
  }

  /** Cut the label of the last user message in the thread to one short line. */
  async function refreshTurn(threadId: string): Promise<string | null> {
    try {
      const { items } = await bb.sdk.threads.conversationOutline({ threadId });
      let label: string | null = null;
      for (const item of items) {
        if (item.role === "user") label = turnExcerpt(item.preview);
      }
      turnLabels.set(threadId, label);
      return label;
    } catch (error) {
      bb.log.warn(`conversationOutline ${threadId}: ${errorText(error)}`);
      return turnLabels.get(threadId) ?? null;
    }
  }

  async function currentTurn(threadId: string): Promise<string | null> {
    return turnLabels.has(threadId) ? (turnLabels.get(threadId) ?? null) : refreshTurn(threadId);
  }

  function fields(session: SessionRow) {
    return {
      cwd: session.cwd,
      remote: session.remote,
      sessionId: session.sessionId,
      actorId: session.actorId,
      actorName: session.actorName,
      threadId: session.threadId,
    };
  }

  function activeSession(threadId: string): SessionRow | null {
    const session = store.session(threadId);
    return session !== null && session.status === "active" ? session : null;
  }

  function requireSession(threadId: string): SessionRow {
    const session = store.session(threadId);
    if (session === null || session.status === "left") refuse("not_found", "This thread is not in a shared session.");
    return session;
  }

  async function watch(session: SessionRow) {
    await host.call("watch", { cwd: session.cwd, sessionKey: session.threadId }, { hostId: session.hostId });
  }

  async function unwatch(session: SessionRow) {
    await host.call("unwatch", { sessionKey: session.threadId }, { hostId: session.hostId }).catch((error) => {
      bb.log.warn(`unwatch ${session.threadId}: ${errorText(error)}`);
    });
  }

  // --- Session operations (call inside withLock) -------------------------

  async function applySync(session: SessionRow, result: SyncResult): Promise<boolean> {
    const now = Date.now();
    const before = JSON.stringify(store.conflicts(session.sessionId).map((c) => [c.peerActorId, c.paths]));
    const conflicted = new Set(result.conflicts.map((c) => c.peerActorId));
    const skipped = new Set(result.skipped.map((s) => s.actorId));
    const known = new Map(store.peers(session.sessionId).map((p) => [p.actorId, p]));

    for (const peer of result.fetchedPeers) {
      if (peer.actorId === session.actorId) continue;
      const merged = !conflicted.has(peer.actorId) && !skipped.has(peer.actorId);
      store.savePeer({
        sessionId: session.sessionId,
        actorId: peer.actorId,
        actorName: peer.actorName,
        lastCommit: peer.commit,
        lastMerged: merged ? peer.commit : (known.get(peer.actorId)?.lastMerged ?? null),
        lamport: peer.lamport,
        lastKind: peer.kind,
        lastAt: peer.at,
      });
    }
    if (result.merged.length > 0) {
      store.addBatches(
        session.sessionId,
        result.merged.map((batch) => ({
          commit: batch.commit,
          actorId: batch.actorId,
          actorName: batch.actorName,
          kind: batch.kind,
          turn: batch.turn,
          lamport: batch.lamport,
          at: batch.at,
          paths: batch.paths,
        })),
      );
    }
    store.replaceConflicts(
      session.sessionId,
      result.conflicts.map((c) => ({ peerActorId: c.peerActorId, paths: c.paths, theirs: c.theirs })),
      now,
    );
    const after = JSON.stringify(store.conflicts(session.sessionId).map((c) => [c.peerActorId, c.paths]));
    const headChanged = result.head !== session.head;
    store.updateSession(
      session.threadId,
      { head: result.head, lamport: Math.max(session.lamport, result.lamport) },
      now,
    );
    lastSyncAt.set(session.threadId, now);
    refreshActive(session.threadId);
    return headChanged || result.merged.length > 0 || result.fetchedPeers.length > 0 || before !== after;
  }

  /** Take a snapshot of local changes and push it. Return true when something changed. */
  async function snapshotLocked(threadId: string, forceKind?: "human" | "agent" | "rewind", turnOverride?: string | null) {
    const session = activeSession(threadId);
    if (session === null) return false;
    const env = await requireEnv(threadId);
    const kind = forceKind ?? selectKind(env.threadStatus === "active");
    const turn = turnOverride !== undefined ? turnOverride : await currentTurn(threadId);
    const { maxFileKb } = await settings.get();
    const result = await host.call(
      "snapshot",
      { ...fields(session), kind, turn, lamportFloor: session.lamport, push: true, maxFileKb },
      { hostId: session.hostId },
    );
    if (!result.changed) return false;
    store.addBatches(session.sessionId, [
      {
        commit: result.head,
        actorId: session.actorId,
        actorName: session.actorName,
        kind,
        turn,
        lamport: result.lamport,
        at: Date.now(),
        paths: result.paths,
      },
    ]);
    store.updateSession(threadId, { head: result.head, lamport: Math.max(session.lamport, result.lamport) }, Date.now());
    return true;
  }

  async function syncLocked(threadId: string, push = true, forceKind?: "human" | "agent"): Promise<boolean> {
    const session = activeSession(threadId);
    if (session === null) return false;
    const env = await requireEnv(threadId);
    const peers = store.peers(session.sessionId);
    const lastMerged: Record<string, string> = {};
    for (const peer of peers) if (peer.lastMerged !== null) lastMerged[peer.actorId] = peer.lastMerged;
    const { maxFileKb } = await settings.get();
    const result = await host.call(
      "sync",
      {
        ...fields(session),
        lamportFloor: session.lamport,
        lastMerged,
        maxFileKb,
        kind: forceKind ?? selectKind(env.threadStatus === "active"),
        turn: forceKind === "human" ? null : await currentTurn(threadId),
        push,
      },
      { hostId: session.hostId },
    );
    return applySync(session, result);
  }

  /** Run a sync, track its error, and publish when something changed. */
  async function syncAndReport(threadId: string, push = true, forceKind?: "human" | "agent"): Promise<void> {
    const errorBefore = lastErrors.get(threadId);
    let changed = false;
    try {
      changed = await withLock(threadId, () => syncLocked(threadId, push, forceKind));
      lastErrors.delete(threadId);
    } catch (error) {
      lastErrors.set(threadId, errorText(error));
    }
    if (changed || lastErrors.get(threadId) !== errorBefore) publish(threadId);
  }

  // --- Checkpoints -------------------------------------------------------

  async function checkpointLocked(threadId: string, label: string) {
    const env = await requireEnv(threadId);
    const { maxFileKb } = await settings.get();
    return host.call("checkpoint", { cwd: env.cwd, threadId, label: label.slice(0, 500), maxFileKb }, { hostId: env.hostId });
  }

  /** Save an automatic checkpoint. Skip quietly when the environment is not a git repository. */
  async function autoCheckpoint(threadId: string, prefix: string) {
    const { autoCheckpoints } = await settings.get();
    if (!autoCheckpoints) return;
    const found = await lookupEnv(threadId);
    if (!found.ok) {
      if (found.environmentId !== null) notGitEnvironments.add(found.environmentId);
      return;
    }
    if (notGitEnvironments.has(found.environmentId)) return;
    const turn = await currentTurn(threadId);
    try {
      await withLock(threadId, () => checkpointLocked(threadId, `${prefix}: ${turn ?? "no prompt"}`));
      publish(threadId);
    } catch (error) {
      if (/not a git|git repo/i.test(errorText(error))) notGitEnvironments.add(found.environmentId);
      else bb.log.warn(`checkpoint ${threadId}: ${errorText(error)}`);
    }
  }

  // --- Status for the panel and the CLI ----------------------------------

  async function buildStatus(threadId: string): Promise<SessionStatus> {
    const { remote } = await settings.get();
    const session = store.session(threadId);
    if (session === null) {
      let probe: SessionStatus["probe"] = null;
      let cwd: string | null = null;
      try {
        const found = await lookupEnv(threadId);
        if (!found.ok) {
          probe = { ok: false, isGitRepo: false, branch: null, remotes: [], dirty: false, error: found.reason };
        } else {
          cwd = found.cwd;
          const result = await host.call("probe", { cwd: found.cwd }, { hostId: found.hostId });
          probe = {
            ok: result.ok,
            isGitRepo: result.isGitRepo,
            branch: result.branch,
            remotes: result.remotes,
            dirty: result.dirty,
            error: result.ok ? null : "The probe failed.",
          };
        }
      } catch (error) {
        probe = { ok: false, isGitRepo: false, branch: null, remotes: [], dirty: false, error: errorText(error) };
      }
      return {
        shared: false,
        joinCode: null,
        sessionId: null,
        status: null,
        role: null,
        actor: null,
        remote,
        cwd,
        head: null,
        lastSyncAt: null,
        lastError: null,
        peers: [],
        conflicts: [],
        probe,
      };
    }
    const own = store.lastBatchBy(session.sessionId, session.actorId);
    const storedPeers = store.peers(session.sessionId);
    const peers = [
      {
        actorId: session.actorId,
        actorName: session.actorName,
        lastKind: own?.kind ?? null,
        lastAt: own?.at ?? null,
        lamport: session.lamport,
        isSelf: true,
      },
      ...storedPeers
        .filter((peer) => peer.actorId !== session.actorId)
        .map((peer) => ({
          actorId: peer.actorId,
          actorName: peer.actorName,
          lastKind: peer.lastKind,
          lastAt: peer.lastAt,
          lamport: peer.lamport,
          isSelf: false,
        })),
    ];
    return {
      shared: session.status !== "left",
      joinCode: formatJoinCode(session.sessionId),
      sessionId: session.sessionId,
      status: session.status,
      role: session.role,
      actor: { actorId: session.actorId, actorName: session.actorName },
      remote: session.remote,
      cwd: session.cwd,
      head: session.head,
      lastSyncAt: lastSyncAt.get(threadId) ?? null,
      lastError: lastErrors.get(threadId) ?? null,
      peers,
      conflicts: store.conflicts(session.sessionId).map((c) => ({
        peerActorId: c.peerActorId,
        peerActorName: storedPeers.find((p) => p.actorId === c.peerActorId)?.actorName ?? c.peerActorId,
        paths: c.paths,
        detectedAt: c.detectedAt,
      })),
      probe: null,
    };
  }

  function feedItems(session: SessionRow, limit: number) {
    return store.feed(session.sessionId, limit).map((batch) => ({
      commit: batch.commit,
      actorId: batch.actorId,
      actorName: batch.actorName,
      kind: batch.kind as "human" | "agent" | "merge" | "rewind" | "join",
      turn: batch.turn,
      lamport: batch.lamport,
      at: batch.at,
      isSelf: batch.actorId === session.actorId,
      paths: batch.paths,
    }));
  }

  // --- Actions (shared by RPC and CLI) -----------------------------------

  async function identify(threadId: string) {
    const existing = store.session(threadId);
    if (existing !== null && existing.status !== "left") refuse("conflict", "This thread is already in a shared session.");
    const env = await requireEnv(threadId);
    const probe = await host.call("probe", { cwd: env.cwd }, { hostId: env.hostId });
    if (!probe.ok || !probe.isGitRepo) refuse("invalid", "The working folder is not a usable git repository.");
    const { remote } = await settings.get();
    if (!/[:/]/.test(remote) && !probe.remotes.includes(remote)) {
      refuse("invalid", `The git remote "${remote}" does not exist. Add it, or change the remote in the plugin settings.`);
    }
    const email = probe.userEmail ?? "unknown";
    return {
      env,
      remote,
      actorId: computeActorId(email, env.hostId, threadId),
      actorName: actorDisplayName(probe.userName, probe.userEmail),
    };
  }

  function shareThread(threadId: string, title?: string): Promise<{ joinCode: string }> {
    return withLock(threadId, async () => {
      const id = await identify(threadId);
      const sessionId = generateSessionId();
      const created = await host.call(
        "createSession",
        {
          cwd: id.env.cwd,
          remote: id.remote,
          sessionId,
          actorId: id.actorId,
          actorName: id.actorName,
          threadId,
          title: (title ?? id.env.title ?? "Shared worktree").slice(0, 200),
        },
        { hostId: id.env.hostId },
      );
      store.deleteSession(threadId);
      const now = Date.now();
      const session: SessionRow = {
        threadId,
        sessionId,
        actorId: id.actorId,
        actorName: id.actorName,
        hostId: id.env.hostId,
        cwd: id.env.cwd,
        remote: id.remote,
        baseCommit: created.baseCommit,
        head: created.head,
        lamport: 0,
        status: "active",
        role: "owner",
        createdAt: now,
        updatedAt: now,
      };
      store.saveSession(session);
      lastErrors.delete(threadId);
      refreshActive(threadId);
      await watch(session);
      publish(threadId);
      return { joinCode: formatJoinCode(sessionId) };
    });
  }

  function joinThread(threadId: string, code: string): Promise<SessionStatus> {
    return withLock(threadId, async () => {
      const sessionId = parseJoinCode(code);
      if (sessionId === null) refuse("invalid", "That is not a join code. A join code looks like swt-abcde12345.");
      const id = await identify(threadId);
      const joined = await host.call(
        "joinSession",
        {
          cwd: id.env.cwd,
          remote: id.remote,
          sessionId,
          actorId: id.actorId,
          actorName: id.actorName,
          threadId,
        },
        { hostId: id.env.hostId },
      );
      store.deleteSession(threadId);
      const now = Date.now();
      const others = joined.peers.filter((peer) => peer.actorId !== id.actorId);
      const lamport = others.reduce((max, peer) => Math.max(max, peer.lamport), 0) + 1;
      const session: SessionRow = {
        threadId,
        sessionId,
        actorId: id.actorId,
        actorName: id.actorName,
        hostId: id.env.hostId,
        cwd: id.env.cwd,
        remote: id.remote,
        baseCommit: joined.baseCommit,
        head: joined.head,
        lamport,
        status: "active",
        role: "member",
        createdAt: now,
        updatedAt: now,
      };
      store.saveSession(session);
      for (const peer of others) {
        store.savePeer({
          sessionId,
          actorId: peer.actorId,
          actorName: peer.actorName,
          lastCommit: peer.commit,
          lastMerged: peer.commit,
          lamport: peer.lamport,
          lastKind: peer.kind,
          lastAt: peer.at,
        });
      }
      store.addBatches(sessionId, [
        {
          commit: joined.head,
          actorId: id.actorId,
          actorName: id.actorName,
          kind: "join",
          turn: null,
          lamport,
          at: now,
          paths: [],
        },
      ]);
      lastErrors.delete(threadId);
      refreshActive(threadId);
      await watch(session);
      publish(threadId);
      return buildStatus(threadId);
    });
  }

  function leaveThread(threadId: string, deleteRemoteRef: boolean): Promise<{ ok: true }> {
    return withLock(threadId, async () => {
      const session = requireSession(threadId);
      try {
        await host.call(
          "leaveSession",
          {
            cwd: session.cwd,
            remote: session.remote,
            sessionId: session.sessionId,
            actorId: session.actorId,
            deleteRemoteRef,
          },
          { hostId: session.hostId },
        );
      } catch (error) {
        if (deleteRemoteRef) throw error;
        bb.log.warn(`leaveSession ${threadId}: ${errorText(error)}`);
      }
      await unwatch(session);
      store.replaceConflicts(session.sessionId, [], Date.now());
      store.updateSession(threadId, { status: "left" }, Date.now());
      lastErrors.delete(threadId);
      refreshActive(threadId);
      publish(threadId);
      return { ok: true as const };
    });
  }

  function pauseThread(threadId: string): Promise<SessionStatus> {
    return withLock(threadId, async () => {
      const session = requireSession(threadId);
      await unwatch(session);
      store.updateSession(threadId, { status: "paused" }, Date.now());
      refreshActive(threadId);
      publish(threadId);
      return buildStatus(threadId);
    });
  }

  function resumeThread(threadId: string): Promise<SessionStatus> {
    return withLock(threadId, async () => {
      const session = requireSession(threadId);
      store.updateSession(threadId, { status: "active" }, Date.now());
      await watch({ ...session, status: "active" });
      refreshActive(threadId);
      await syncLocked(threadId).catch((error) => lastErrors.set(threadId, errorText(error)));
      publish(threadId);
      return buildStatus(threadId);
    });
  }

  async function syncNow(threadId: string): Promise<SessionStatus> {
    const session = requireSession(threadId);
    if (session.status !== "active") refuse("conflict", "The session is paused. Resume it first.");
    await withLock(threadId, async () => {
      const changed = await syncLocked(threadId);
      lastErrors.delete(threadId);
      if (changed) publish(threadId);
    }).catch((error) => {
      lastErrors.set(threadId, errorText(error));
      publish(threadId);
      throw error;
    });
    return buildStatus(threadId);
  }

  function resolveThread(threadId: string, peerActorId: string, choice: "ours" | "theirs"): Promise<SessionStatus> {
    return withLock(threadId, async () => {
      const session = requireSession(threadId);
      const conflict = store.conflicts(session.sessionId).find((c) => c.peerActorId === peerActorId);
      if (conflict === undefined) refuse("not_found", "There is no conflict with that person.");
      const resolutions: Record<string, "ours" | "theirs"> = {};
      for (const path of conflict.paths) resolutions[path] = choice;
      const { maxFileKb } = await settings.get();
      const result = await host.call(
        "resolveConflict",
        { ...fields(session), peerActorId, resolutions, lamportFloor: session.lamport, maxFileKb },
        { hostId: session.hostId },
      );
      await applySync(session, result);
      lastErrors.delete(threadId);
      publish(threadId);
      return buildStatus(threadId);
    });
  }

  function listCheckpoints(threadId: string) {
    return withLock(threadId, async () => {
      const env = await requireEnv(threadId);
      const result = await host.call("listCheckpoints", { cwd: env.cwd, threadId }, { hostId: env.hostId });
      return result.checkpoints;
    });
  }

  function checkpointNow(threadId: string, label: string) {
    return withLock(threadId, async () => {
      const env = await requireEnv(threadId);
      const made = await checkpointLocked(threadId, label);
      const list = await host.call("listCheckpoints", { cwd: env.cwd, threadId }, { hostId: env.hostId });
      const row = list.checkpoints.find((c) => c.index === made.index) ?? {
        index: made.index,
        commit: made.commit,
        label,
        at: Date.now(),
        paths: 0,
      };
      publish(threadId);
      return row;
    });
  }

  function rewindThread(threadId: string, index: number) {
    return withLock(threadId, async () => {
      const env = await requireEnv(threadId);
      const { maxFileKb } = await settings.get();
      const result = await host.call("rewind", { cwd: env.cwd, threadId, index, maxFileKb }, { hostId: env.hostId });
      if (activeSession(threadId) !== null) await snapshotLocked(threadId, "rewind", `rewind to #${index}`);
      publish(threadId);
      return { paths: result.paths.length };
    });
  }

  // --- Host signals and thread events ------------------------------------

  const offChanged = host.experimental_onSignal("changed", ({ payload }) => {
    const threadId = payload.sessionKey;
    if (activeSession(threadId) === null) return;
    const existing = debounce.get(threadId);
    if (existing !== undefined) clearTimeout(existing);
    debounce.set(
      threadId,
      setTimeout(() => {
        debounce.delete(threadId);
        if (disposed) return;
        guard("snapshot", async () => {
          if ((await settings.get()).syncMode !== "live") return;
          const changed = await withLock(threadId, () => snapshotLocked(threadId));
          if (changed) publish(threadId);
        });
      }, DEBOUNCE_MS),
    );
  });

  async function watchSessions(hostId?: string) {
    for (const session of store.sessions()) {
      if (session.status !== "active") continue;
      if (hostId !== undefined && session.hostId !== hostId) continue;
      await watch(session).catch((error) => bb.log.warn(`watch ${session.threadId}: ${errorText(error)}`));
    }
  }
  const offExit = host.experimental_onWorkerExit(({ hostId }) => {
    guard("worker exit", () => watchSessions(hostId));
  });

  bb.events.on("thread.active", ({ thread }) =>
    guard("thread.active", async () => {
      await refreshTurn(thread.id);
      // Pull peers' finished turns so the agent starts on the latest tree.
      // Edits made before this turn started are human work, not the agent's.
      if (activeSession(thread.id) !== null) await syncAndReport(thread.id, true, "human");
      await autoCheckpoint(thread.id, "before");
    }),
  );
  bb.events.on("thread.idle", ({ thread }) =>
    guard("thread.idle", async () => {
      if (activeSession(thread.id) !== null) {
        const changed = await withLock(thread.id, () => snapshotLocked(thread.id, "agent"));
        if (changed) publish(thread.id);
        // Push this turn and pull what peers finished meanwhile.
        await syncAndReport(thread.id);
      }
      await autoCheckpoint(thread.id, "after");
    }),
  );
  bb.events.on("thread.archived", ({ thread }) =>
    guard("thread.archived", async () => {
      const session = store.session(thread.id);
      if (session === null || session.status !== "active") return;
      await unwatch(session);
      store.updateSession(thread.id, { status: "paused" }, Date.now());
      refreshActive(thread.id);
      publish(thread.id);
    }),
  );
  bb.events.on("thread.deleted", ({ thread }) =>
    guard("thread.deleted", async () => {
      const session = store.session(thread.id);
      if (session !== null) await unwatch(session);
      store.deleteSession(thread.id);
      activeSessions.delete(thread.id);
      lastErrors.delete(thread.id);
      lastSyncAt.delete(thread.id);
      turnLabels.delete(thread.id);
    }),
  );

  // --- Background services -----------------------------------------------

  function sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal.aborted) return resolve();
      const timer = setTimeout(done, ms);
      function done() {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      }
      signal.addEventListener("abort", done, { once: true });
    });
  }

  bb.background.service("reconcile", {
    async start(signal) {
      await watchSessions().catch((error) => bb.log.warn(`reconcile: ${errorText(error)}`));
      await sleep(2 ** 30, signal);
    },
  });

  bb.background.service("sync", {
    async start(signal) {
      while (!signal.aborted) {
        const live = (await settings.get()).syncMode === "live";
        for (const session of store.sessions()) {
          if (signal.aborted) break;
          if (session.status !== "active") continue;
          // Turn mode: pull peers into idle threads only, and publish nothing.
          if (!live && (await requireEnv(session.threadId).catch(() => null))?.threadStatus === "active") continue;
          await syncAndReport(session.threadId, live).catch((error) => bb.log.warn(`sync ${session.threadId}: ${errorText(error)}`));
        }
        const { pollSeconds } = await settings.get();
        await sleep(Math.min(60, Math.max(2, pollSeconds)) * 1000, signal);
      }
    },
  });

  // --- Agent tools -------------------------------------------------------

  bb.agents.registerTool({
    name: "shared_worktree_status",
    description:
      "Show who shares this worktree, the latest changes from other people, and any conflicts. Read-only.",
    presentation: { label: { pending: "Checking the shared worktree", completed: "Checked the shared worktree" } },
    parameters: z.object({}).strict(),
    async execute(_params, { threadId }) {
      const session = store.session(threadId);
      if (session === null || session.status === "left") return "This thread is not in a shared session.";
      const status = await buildStatus(threadId);
      const now = Date.now();
      const recent = feedItems(session, 10).map((item) => ({ ...item, actorName: safeName(item.actorName) }));
      const text = [
        `Session ${formatJoinCode(session.sessionId)} (${session.status})`,
        formatPeers(status.peers.map((p) => ({ ...p, actorName: safeName(p.actorName) })), now),
        formatConflicts(status.conflicts.map((c) => ({ ...c, peerActorName: safeName(c.peerActorName) }))),
        status.lastError === null ? "" : `Last sync error: ${status.lastError}`,
        "Recent changes:",
        formatFeed(recent, now, 3000),
      ]
        .filter((line) => line !== "")
        .join("\n");
      return boundText(text);
    },
  });

  bb.agents.registerTool({
    name: "shared_worktree_checkpoints",
    description: "List the saved checkpoints of this worktree. Read-only. The user rewinds with the CLI or the panel.",
    presentation: { label: { pending: "Listing checkpoints", completed: "Listed checkpoints" } },
    parameters: z.object({}).strict(),
    async execute(_params, { threadId }) {
      const list = await listCheckpoints(threadId);
      return formatCheckpoints(list, Date.now());
    },
  });

  bb.agents.configure((context) => {
    const peers = activeSessions.get(context.thread.id);
    if (peers === undefined) return { tools: [], skills: ["shared-worktree"] };
    const others = peers.length === 0 ? "no one else yet" : peers.map((name) => JSON.stringify(name)).join(", ");
    return {
      tools: ["shared_worktree_status", "shared_worktree_checkpoints"],
      skills: ["shared-worktree"],
      instructions: [
        "This thread works in a shared worktree. Other people edit the same files at the same time.",
        `Other people in the session: ${others}.`,
        "Their changes arrive in your files while you work. Re-read a file before you edit it.",
        "Call shared_worktree_status to see recent changes and conflicts. Do not resolve conflicts or rewind yourself. Ask the user.",
      ].join("\n"),
    };
  });

  // --- RPC for the panel -------------------------------------------------

  bb.rpc.register(rpcContract, {
    status: ({ threadId }) => buildStatus(threadId),
    share: ({ threadId, title }) => shareThread(threadId, title),
    join: ({ threadId, joinCode }) => joinThread(threadId, joinCode),
    leave: ({ threadId, deleteRemoteRef }) => leaveThread(threadId, deleteRemoteRef === true),
    pause: ({ threadId }) => pauseThread(threadId),
    resume: ({ threadId }) => resumeThread(threadId),
    syncNow: ({ threadId }) => syncNow(threadId),
    feed: ({ threadId, limit }) => {
      const session = store.session(threadId);
      return { items: session === null ? [] : feedItems(session, limit ?? 50) };
    },
    resolve: ({ threadId, peerActorId, choice }) => resolveThread(threadId, peerActorId, choice),
    checkpoints: async ({ threadId }) => ({ checkpoints: await listCheckpoints(threadId) }),
    checkpointNow: async ({ threadId, label }) => ({
      checkpoint: await checkpointNow(threadId, label ?? "manual checkpoint"),
    }),
    rewind: ({ threadId, index }) => rewindThread(threadId, index),
  });

  // --- CLI ---------------------------------------------------------------

  const threadOption = {
    thread: { type: "string", description: "Thread id (default: the calling thread)" },
    json: { type: "boolean", description: "Print JSON" },
  } as const;

  function pickThread(option: string | undefined, contextThreadId: string | undefined): string {
    const threadId = option ?? contextThreadId;
    if (threadId === undefined) {
      throw new PluginCliError("no thread: run this from a bb thread or pass --thread", {
        code: "thread_required",
        hint: "Add --thread <thread id>.",
      });
    }
    const parsed = threadIdSchema.safeParse(threadId);
    if (!parsed.success) throw new PluginCliError(`not a thread id: ${threadId}`, { code: "invalid_thread" });
    return parsed.data;
  }

  /** Run CLI work and turn plugin refusals and host errors into CLI errors. */
  async function cli<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof PluginCliError) throw error;
      throw new PluginCliError(errorText(error), { code: error instanceof experimental_PluginRpcRefusal ? error.code : "failed" });
    }
  }

  const out = (json: boolean | undefined, value: unknown, text: string) => ({
    exitCode: 0,
    stdout: json === true ? JSON.stringify(value) : text,
  });

  function statusText(status: SessionStatus): string {
    if (!status.shared) {
      if (status.status === "left") return "You left the shared session.";
      const probe = status.probe;
      const why =
        probe === null
          ? ""
          : probe.ok && probe.isGitRepo
            ? " Run `bb shared-worktree share` to start one."
            : ` Not ready: ${probe.error ?? "not a git repository"}.`;
      return `Not shared.${why}`;
    }
    const now = Date.now();
    return boundText(
      [
        `Session ${status.joinCode} (${status.status}, ${status.role}) on remote ${status.remote}`,
        `Head: ${status.head?.slice(0, 10) ?? "none"}`,
        status.lastError === null ? "" : `Last sync error: ${status.lastError}`,
        formatPeers(status.peers, now),
        formatConflicts(status.conflicts),
      ]
        .filter((line) => line !== "")
        .join("\n"),
    );
  }

  bb.cli.register(
    defineCli({
      name: "shared-worktree",
      summary: "Share one git worktree between several people and their agents",
      commands: {
        share: cliCommand({
          summary: "Start a shared session for this thread and print the join code",
          options: threadOption,
          run: (input, ctx) =>
            cli(async () => {
              const threadId = pickThread(input.options.thread, ctx.threadId);
              const { joinCode } = await shareThread(threadId);
              return out(input.options.json, { joinCode }, `Shared. Join code: ${joinCode}`);
            }),
        }),
        join: cliCommand({
          summary: "Join a shared session with a join code",
          options: threadOption,
          positionals: [{ name: "code", description: "Join code, for example swt-abcde12345", required: true }],
          run: (input, ctx) =>
            cli(async () => {
              const threadId = pickThread(input.options.thread, ctx.threadId);
              const status = await joinThread(threadId, input.positionals.code);
              return out(input.options.json, status, statusText(status));
            }),
        }),
        leave: cliCommand({
          summary: "Leave the shared session",
          options: {
            ...threadOption,
            "delete-remote": { type: "boolean", description: "Also delete your session ref on the git remote" },
          },
          run: (input, ctx) =>
            cli(async () => {
              const threadId = pickThread(input.options.thread, ctx.threadId);
              await leaveThread(threadId, input.options["delete-remote"] === true);
              return out(input.options.json, { ok: true }, "Left the shared session.");
            }),
        }),
        status: cliCommand({
          summary: "Show the session, the people, and the conflicts",
          options: threadOption,
          run: (input, ctx) =>
            cli(async () => {
              const status = await buildStatus(pickThread(input.options.thread, ctx.threadId));
              return out(input.options.json, status, statusText(status));
            }),
        }),
        log: cliCommand({
          summary: "Show the latest changes from everyone",
          options: {
            ...threadOption,
            n: { type: "integer", min: 1, max: 200, default: 20, short: "n", description: "Number of changes to show" },
          },
          run: (input, ctx) =>
            cli(async () => {
              const session = requireSession(pickThread(input.options.thread, ctx.threadId));
              const items = feedItems(session, input.options.n ?? 20);
              return out(input.options.json, items, formatFeed(items, Date.now()));
            }),
        }),
        sync: cliCommand({
          summary: "Sync with the other people now",
          options: threadOption,
          run: (input, ctx) =>
            cli(async () => {
              const status = await syncNow(pickThread(input.options.thread, ctx.threadId));
              return out(input.options.json, status, statusText(status));
            }),
        }),
        resolve: cliCommand({
          summary: "Resolve the conflicts with one person: keep your files or take theirs",
          options: {
            ...threadOption,
            mine: { type: "boolean", description: "Keep your version of every conflicted file" },
            theirs: { type: "boolean", description: "Take their version of every conflicted file" },
          },
          positionals: [{ name: "peerActorId", description: "Actor id of the other person (12 hex characters)", required: true }],
          run: (input, ctx) =>
            cli(async () => {
              const mine = input.options.mine === true;
              const theirs = input.options.theirs === true;
              if (mine === theirs) throw new PluginCliError("pass exactly one of --mine or --theirs", { code: "choice_required" });
              const status = await resolveThread(
                pickThread(input.options.thread, ctx.threadId),
                input.positionals.peerActorId,
                mine ? "ours" : "theirs",
              );
              return out(input.options.json, status, statusText(status));
            }),
        }),
        checkpoints: cliCommand({
          summary: "List the saved checkpoints",
          options: threadOption,
          run: (input, ctx) =>
            cli(async () => {
              const list = await listCheckpoints(pickThread(input.options.thread, ctx.threadId));
              return out(input.options.json, list, formatCheckpoints(list, Date.now()));
            }),
        }),
        checkpoint: cliCommand({
          summary: "Save a checkpoint of the worktree now",
          options: threadOption,
          positionals: [{ name: "label", description: "Short label for the checkpoint" }],
          run: (input, ctx) =>
            cli(async () => {
              const row = await checkpointNow(pickThread(input.options.thread, ctx.threadId), input.positionals.label ?? "manual checkpoint");
              return out(input.options.json, row, `Saved checkpoint #${row.index}: ${row.label}`);
            }),
        }),
        rewind: cliCommand({
          summary: "Restore the worktree to a checkpoint. A safety checkpoint is saved first.",
          options: {
            ...threadOption,
            yes: { type: "boolean", description: "Confirm the rewind" },
          },
          positionals: [{ name: "index", description: "Checkpoint number from `checkpoints`", required: true }],
          run: (input, ctx) =>
            cli(async () => {
              const index = Number(input.positionals.index);
              if (!Number.isInteger(index) || index < 1) throw new PluginCliError("index must be a whole number, 1 or more", { code: "invalid_index" });
              if (input.options.yes !== true) {
                throw new PluginCliError("rewind changes your files", { code: "confirm_required", hint: "Run again with --yes." });
              }
              const result = await rewindThread(pickThread(input.options.thread, ctx.threadId), index);
              return out(input.options.json, result, `Rewound to checkpoint #${index}. ${result.paths} files changed.`);
            }),
        }),
      },
    }),
  );

  bb.onDispose(() => {
    disposed = true;
    offChanged();
    offExit();
    for (const timer of debounce.values()) clearTimeout(timer);
    debounce.clear();
  });
}
