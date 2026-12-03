// The plugin's SQLite tables: sessions, peers, batches (the feed), and conflicts.
import { FEED_KEEP } from "./ids.ts";

/** The small part of better-sqlite3 that the store uses. */
export interface SqlStatement {
  get(...params: any[]): unknown;
  all(...params: any[]): unknown[];
  run(...params: any[]): unknown;
}
export interface SqlDb {
  prepare(sql: string): SqlStatement;
}

export const MIGRATIONS: string[] = [
  `CREATE TABLE IF NOT EXISTS sessions (
    thread_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    actor_name TEXT NOT NULL,
    host_id TEXT NOT NULL,
    cwd TEXT NOT NULL,
    remote TEXT NOT NULL,
    base_commit TEXT NOT NULL,
    head TEXT NOT NULL,
    lamport INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    role TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS peers (
    session_id TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    actor_name TEXT NOT NULL,
    last_commit TEXT,
    last_merged TEXT,
    lamport INTEGER NOT NULL DEFAULT 0,
    last_kind TEXT,
    last_at INTEGER,
    PRIMARY KEY (session_id, actor_id)
  )`,
  `CREATE TABLE IF NOT EXISTS batches (
    session_id TEXT NOT NULL,
    "commit" TEXT NOT NULL PRIMARY KEY,
    actor_id TEXT NOT NULL,
    actor_name TEXT NOT NULL,
    kind TEXT NOT NULL,
    turn TEXT,
    lamport INTEGER NOT NULL,
    at INTEGER NOT NULL,
    paths_json TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS batches_session_at ON batches (session_id, at DESC, lamport DESC)`,
  `CREATE TABLE IF NOT EXISTS conflicts (
    session_id TEXT NOT NULL,
    peer_actor_id TEXT NOT NULL,
    paths_json TEXT NOT NULL,
    theirs TEXT NOT NULL,
    detected_at INTEGER NOT NULL,
    PRIMARY KEY (session_id, peer_actor_id)
  )`,
];

export type SessionStatusValue = "active" | "paused" | "left";
export type SessionRole = "owner" | "member";

export interface SessionRow {
  threadId: string;
  sessionId: string;
  actorId: string;
  actorName: string;
  hostId: string;
  cwd: string;
  remote: string;
  baseCommit: string;
  head: string;
  lamport: number;
  status: SessionStatusValue;
  role: SessionRole;
  createdAt: number;
  updatedAt: number;
}

export interface PeerRow {
  sessionId: string;
  actorId: string;
  actorName: string;
  lastCommit: string | null;
  lastMerged: string | null;
  lamport: number;
  lastKind: string | null;
  lastAt: number | null;
}

export interface BatchPath {
  path: string;
  status: string;
  added: number;
  removed: number;
}

export interface BatchRow {
  sessionId: string;
  commit: string;
  actorId: string;
  actorName: string;
  kind: string;
  turn: string | null;
  lamport: number;
  at: number;
  paths: BatchPath[];
}

export interface ConflictStoreRow {
  sessionId: string;
  peerActorId: string;
  paths: string[];
  theirs: string;
  detectedAt: number;
}

function parseJson<T>(text: string, fallback: T): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

export type Store = ReturnType<typeof createStore>;

export function createStore(db: SqlDb) {
  const selectSession = db.prepare("SELECT * FROM sessions WHERE thread_id = ?");
  const selectSessions = db.prepare("SELECT * FROM sessions ORDER BY created_at");
  const upsertSession = db.prepare(`INSERT INTO sessions (
      thread_id, session_id, actor_id, actor_name, host_id, cwd, remote, base_commit, head,
      lamport, status, created_at, updated_at, role
    ) VALUES (
      @thread_id, @session_id, @actor_id, @actor_name, @host_id, @cwd, @remote, @base_commit, @head,
      @lamport, @status, @created_at, @updated_at, @role
    ) ON CONFLICT (thread_id) DO UPDATE SET
      session_id = excluded.session_id, actor_id = excluded.actor_id, actor_name = excluded.actor_name,
      host_id = excluded.host_id, cwd = excluded.cwd, remote = excluded.remote,
      base_commit = excluded.base_commit, head = excluded.head, lamport = excluded.lamport,
      status = excluded.status, updated_at = excluded.updated_at, role = excluded.role`);
  const deleteSession = db.prepare("DELETE FROM sessions WHERE thread_id = ?");

  const selectPeers = db.prepare("SELECT * FROM peers WHERE session_id = ? ORDER BY actor_id");
  const upsertPeer = db.prepare(`INSERT INTO peers (
      session_id, actor_id, actor_name, last_commit, last_merged, lamport, last_kind, last_at
    ) VALUES (
      @session_id, @actor_id, @actor_name, @last_commit, @last_merged, @lamport, @last_kind, @last_at
    ) ON CONFLICT (session_id, actor_id) DO UPDATE SET
      actor_name = excluded.actor_name, last_commit = excluded.last_commit,
      last_merged = excluded.last_merged, lamport = excluded.lamport,
      last_kind = excluded.last_kind, last_at = excluded.last_at`);
  const deletePeers = db.prepare("DELETE FROM peers WHERE session_id = ?");

  const insertBatch = db.prepare(`INSERT OR IGNORE INTO batches (
      session_id, "commit", actor_id, actor_name, kind, turn, lamport, at, paths_json
    ) VALUES (
      @session_id, @commit, @actor_id, @actor_name, @kind, @turn, @lamport, @at, @paths_json
    )`);
  const trimBatches = db.prepare(`DELETE FROM batches WHERE session_id = @session_id AND "commit" NOT IN (
      SELECT "commit" FROM batches WHERE session_id = @session_id
      ORDER BY at DESC, lamport DESC LIMIT @keep
    )`);
  const selectFeed = db.prepare("SELECT * FROM batches WHERE session_id = ? ORDER BY at DESC, lamport DESC LIMIT ?");
  const selectLastOwn = db.prepare(
    "SELECT * FROM batches WHERE session_id = ? AND actor_id = ? ORDER BY at DESC, lamport DESC LIMIT 1",
  );
  const deleteBatches = db.prepare("DELETE FROM batches WHERE session_id = ?");

  const selectConflicts = db.prepare("SELECT * FROM conflicts WHERE session_id = ? ORDER BY peer_actor_id");
  const insertConflict = db.prepare(`INSERT OR REPLACE INTO conflicts (
      session_id, peer_actor_id, paths_json, theirs, detected_at
    ) VALUES (@session_id, @peer_actor_id, @paths_json, @theirs, @detected_at)`);
  const deleteConflicts = db.prepare("DELETE FROM conflicts WHERE session_id = ?");

  function toSession(raw: any): SessionRow {
    return {
      threadId: raw.thread_id,
      sessionId: raw.session_id,
      actorId: raw.actor_id,
      actorName: raw.actor_name,
      hostId: raw.host_id,
      cwd: raw.cwd,
      remote: raw.remote,
      baseCommit: raw.base_commit,
      head: raw.head,
      lamport: raw.lamport,
      status: raw.status === "paused" || raw.status === "left" ? raw.status : "active",
      role: raw.role === "member" ? "member" : "owner",
      createdAt: raw.created_at,
      updatedAt: raw.updated_at,
    };
  }
  function toPeer(raw: any): PeerRow {
    return {
      sessionId: raw.session_id,
      actorId: raw.actor_id,
      actorName: raw.actor_name,
      lastCommit: raw.last_commit,
      lastMerged: raw.last_merged,
      lamport: raw.lamport,
      lastKind: raw.last_kind,
      lastAt: raw.last_at,
    };
  }
  function toBatch(raw: any): BatchRow {
    return {
      sessionId: raw.session_id,
      commit: raw.commit,
      actorId: raw.actor_id,
      actorName: raw.actor_name,
      kind: raw.kind,
      turn: raw.turn,
      lamport: raw.lamport,
      at: raw.at,
      paths: parseJson<BatchPath[]>(raw.paths_json, []),
    };
  }

  return {
    session(threadId: string): SessionRow | null {
      const raw = selectSession.get(threadId);
      return raw === undefined ? null : toSession(raw);
    },
    sessions(): SessionRow[] {
      return selectSessions.all().map(toSession);
    },
    saveSession(row: SessionRow): void {
      upsertSession.run({
        thread_id: row.threadId,
        session_id: row.sessionId,
        actor_id: row.actorId,
        actor_name: row.actorName,
        host_id: row.hostId,
        cwd: row.cwd,
        remote: row.remote,
        base_commit: row.baseCommit,
        head: row.head,
        lamport: row.lamport,
        status: row.status,
        created_at: row.createdAt,
        updated_at: row.updatedAt,
        role: row.role,
      });
    },
    /** Change some fields of a session. Return the new row, or null when none exists. */
    updateSession(threadId: string, patch: Partial<Omit<SessionRow, "threadId" | "createdAt">>, now: number): SessionRow | null {
      const current = this.session(threadId);
      if (current === null) return null;
      const next: SessionRow = { ...current, ...patch, updatedAt: now };
      this.saveSession(next);
      return next;
    },
    /** Remove a session and all of its peers, batches, and conflicts. */
    deleteSession(threadId: string): void {
      const row = this.session(threadId);
      if (row === null) return;
      deletePeers.run(row.sessionId);
      deleteBatches.run(row.sessionId);
      deleteConflicts.run(row.sessionId);
      deleteSession.run(threadId);
    },

    peers(sessionId: string): PeerRow[] {
      return selectPeers.all(sessionId).map(toPeer);
    },
    savePeer(row: PeerRow): void {
      upsertPeer.run({
        session_id: row.sessionId,
        actor_id: row.actorId,
        actor_name: row.actorName,
        last_commit: row.lastCommit,
        last_merged: row.lastMerged,
        lamport: row.lamport,
        last_kind: row.lastKind,
        last_at: row.lastAt,
      });
    },

    /** Add batches to the feed (a known commit is ignored), then keep only the newest FEED_KEEP. */
    addBatches(sessionId: string, batches: readonly Omit<BatchRow, "sessionId">[]): void {
      for (const batch of batches) {
        insertBatch.run({
          session_id: sessionId,
          commit: batch.commit,
          actor_id: batch.actorId,
          actor_name: batch.actorName,
          kind: batch.kind,
          turn: batch.turn,
          lamport: batch.lamport,
          at: batch.at,
          paths_json: JSON.stringify(batch.paths),
        });
      }
      trimBatches.run({ session_id: sessionId, keep: FEED_KEEP });
    },
    /** The newest batches first. */
    feed(sessionId: string, limit: number): BatchRow[] {
      return selectFeed.all(sessionId, limit).map(toBatch);
    },
    lastBatchBy(sessionId: string, actorId: string): BatchRow | null {
      const raw = selectLastOwn.get(sessionId, actorId);
      return raw === undefined ? null : toBatch(raw);
    },

    conflicts(sessionId: string): ConflictStoreRow[] {
      return selectConflicts.all(sessionId).map((raw: any) => ({
        sessionId: raw.session_id,
        peerActorId: raw.peer_actor_id,
        paths: parseJson<string[]>(raw.paths_json, []),
        theirs: raw.theirs,
        detectedAt: raw.detected_at,
      }));
    },
    /** Replace the conflicts of a session. A row that stays keeps its first detection time. */
    replaceConflicts(sessionId: string, rows: readonly { peerActorId: string; paths: string[]; theirs: string }[], now: number): void {
      const before = new Map(this.conflicts(sessionId).map((c) => [c.peerActorId, c.detectedAt]));
      deleteConflicts.run(sessionId);
      for (const row of rows) {
        insertConflict.run({
          session_id: sessionId,
          peer_actor_id: row.peerActorId,
          paths_json: JSON.stringify(row.paths),
          theirs: row.theirs,
          detected_at: before.get(row.peerActorId) ?? now,
        });
      }
    },
  };
}
