// Host RPC contract + host signals + shared zod types for the Shared Worktree
// plugin. Imported by host.ts (implementation), the engine, and the server
// (typed client). Keep this file free of Node imports so UI code can import
// types from it too. Additive changes only: other modules import these names.
import {
  defineRpcContract,
  type ExperimentalHostSignals,
} from "@get-bb/plugin-sdk";
import { z } from "zod";

// ---------------------------------------------------------------------------
// Identifiers
// ---------------------------------------------------------------------------

export const SESSION_ID_RE = /^[a-z0-9]{10}$/;
export const ACTOR_ID_RE = /^[a-f0-9]{12}$/;
/** Thread ids end up in ref names, so keep them to a safe charset. */
export const THREAD_ID_RE = /^[A-Za-z0-9_-]{1,100}$/;

export const sessionIdSchema = z.string().regex(SESSION_ID_RE);
export const actorIdSchema = z.string().regex(ACTOR_ID_RE);
export const threadIdSchema = z.string().regex(THREAD_ID_RE);
/** Absolute worktree path (POSIX or Windows drive path). */
export const cwdSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine((p) => p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p), {
    message: "cwd must be an absolute path",
  });
/** Git remote name or URL. A leading dash would be read as an option. */
export const remoteSchema = z
  .string()
  .min(1)
  .max(2048)
  .refine((r) => !r.startsWith("-"), { message: "invalid remote" });

const lamportSchema = z.number().int().min(0);
const maxFileKbSchema = z.number().int().min(1).max(1_000_000);

// ---------------------------------------------------------------------------
// Shared types
// ---------------------------------------------------------------------------

export const BATCH_KINDS = ["human", "agent", "merge", "rewind", "join"] as const;
export const batchKindSchema = z.enum(BATCH_KINDS);
export type BatchKind = z.infer<typeof batchKindSchema>;

export const PathStatSchema = z.object({
  path: z.string(),
  status: z.enum(["A", "M", "D", "T"]),
  added: z.number().int().min(0),
  removed: z.number().int().min(0),
});
export type PathStat = z.infer<typeof PathStatSchema>;

export const PeerHeadSchema = z.object({
  actorId: actorIdSchema,
  actorName: z.string(),
  /** Commit the peer's ref points at. */
  commit: z.string(),
  lamport: lamportSchema,
  /** Kind of the last batch this actor authored. */
  kind: batchKindSchema,
  /** Epoch ms of that batch. */
  at: z.number(),
});
export type PeerHead = z.infer<typeof PeerHeadSchema>;

export const BatchMetaSchema = z.object({
  v: z.literal(1),
  sessionId: sessionIdSchema,
  actorId: actorIdSchema,
  actorName: z.string(),
  lamport: lamportSchema,
  kind: batchKindSchema,
  threadId: z.string(),
  turn: z.string().nullable(),
  paths: z.array(PathStatSchema),
  at: z.number(),
});
export type BatchMeta = z.infer<typeof BatchMetaSchema>;

export const MergedBatchSchema = z.object({
  actorId: actorIdSchema,
  actorName: z.string(),
  commit: z.string(),
  kind: batchKindSchema,
  turn: z.string().nullable(),
  lamport: lamportSchema,
  at: z.number(),
  paths: z.array(PathStatSchema),
});
export type MergedBatch = z.infer<typeof MergedBatchSchema>;

export const ConflictSchema = z.object({
  peerActorId: actorIdSchema,
  peerActorName: z.string(),
  /** Conflicted file paths (file-level conflicts only). */
  paths: z.array(z.string()),
  /** The peer commit that conflicts with the local head. */
  theirs: z.string(),
});
export type Conflict = z.infer<typeof ConflictSchema>;

export const SkippedPeerSchema = z.object({
  actorId: actorIdSchema,
  reason: z.string(),
});
export type SkippedPeer = z.infer<typeof SkippedPeerSchema>;

/** Output of `sync` and `resolveConflict`. */
export const SyncResultSchema = z.object({
  fetchedPeers: z.array(PeerHeadSchema),
  merged: z.array(MergedBatchSchema),
  conflicts: z.array(ConflictSchema),
  skipped: z.array(SkippedPeerSchema),
  head: z.string(),
  lamport: lamportSchema,
});
export type SyncResult = z.infer<typeof SyncResultSchema>;

export const CheckpointInfoSchema = z.object({
  index: z.number().int().min(1),
  commit: z.string(),
  label: z.string(),
  at: z.number(),
  /** Number of paths that differ from the previous checkpoint (or HEAD). */
  paths: z.number().int().min(0),
});
export type CheckpointInfo = z.infer<typeof CheckpointInfoSchema>;

// ---------------------------------------------------------------------------
// RPC contract
// ---------------------------------------------------------------------------

const sessionActorFields = {
  cwd: cwdSchema,
  remote: remoteSchema,
  sessionId: sessionIdSchema,
  actorId: actorIdSchema,
  actorName: z.string().min(1).max(200),
  threadId: threadIdSchema,
};

export const hostContract = defineRpcContract({
  probe: {
    experimental_retryable: true,
    input: z.object({ cwd: cwdSchema }).strict(),
    output: z.object({
      ok: z.boolean(),
      isGitRepo: z.boolean(),
      gitVersion: z.string().nullable(),
      topLevel: z.string().nullable(),
      headCommit: z.string().nullable(),
      branch: z.string().nullable(),
      remotes: z.array(z.string()),
      userName: z.string().nullable(),
      userEmail: z.string().nullable(),
      dirty: z.boolean(),
    }),
  },
  createSession: {
    input: z
      .object({ ...sessionActorFields, title: z.string().max(200) })
      .strict(),
    output: z.object({
      sessionId: sessionIdSchema,
      baseCommit: z.string(),
      head: z.string(),
    }),
  },
  joinSession: {
    input: z.object(sessionActorFields).strict(),
    output: z.object({
      baseCommit: z.string(),
      head: z.string(),
      peers: z.array(PeerHeadSchema),
    }),
  },
  snapshot: {
    input: z
      .object({
        ...sessionActorFields,
        kind: z.enum(["human", "agent", "rewind"]),
        turn: z.string().max(500).nullable(),
        lamportFloor: lamportSchema,
        push: z.boolean(),
        maxFileKb: maxFileKbSchema,
      })
      .strict(),
    output: z.object({
      changed: z.boolean(),
      head: z.string(),
      lamport: lamportSchema,
      paths: z.array(PathStatSchema),
    }),
  },
  sync: {
    input: z
      .object({
        ...sessionActorFields,
        lamportFloor: lamportSchema,
        /** Last merged commit per peer actor id. */
        lastMerged: z.record(z.string(), z.string()),
        maxFileKb: maxFileKbSchema,
        // Additive: attribution for the local snapshot that sync takes before
        // merging. Defaults to a human batch with no turn.
        kind: z.enum(["human", "agent"]).optional(),
        turn: z.string().max(500).nullable().optional(),
        // Additive: false merges peers but keeps the own ref unpublished.
        push: z.boolean().optional(),
      })
      .strict(),
    output: SyncResultSchema,
  },
  resolveConflict: {
    input: z
      .object({
        ...sessionActorFields,
        peerActorId: actorIdSchema,
        /** One entry per conflicted path: keep ours or take theirs. */
        resolutions: z.record(z.string(), z.enum(["ours", "theirs"])),
        lamportFloor: lamportSchema,
        maxFileKb: maxFileKbSchema,
      })
      .strict(),
    output: SyncResultSchema,
  },
  checkpoint: {
    input: z
      .object({
        cwd: cwdSchema,
        threadId: threadIdSchema,
        label: z.string().max(500),
        maxFileKb: maxFileKbSchema,
      })
      .strict(),
    output: z.object({
      commit: z.string(),
      tree: z.string(),
      index: z.number().int().min(1),
    }),
  },
  listCheckpoints: {
    experimental_retryable: true,
    input: z.object({ cwd: cwdSchema, threadId: threadIdSchema }).strict(),
    output: z.object({ checkpoints: z.array(CheckpointInfoSchema) }),
  },
  rewind: {
    input: z
      .object({
        cwd: cwdSchema,
        threadId: threadIdSchema,
        index: z.number().int().min(1),
        // Additive: size limit for the safety checkpoint. Defaults to 1024.
        maxFileKb: maxFileKbSchema.optional(),
      })
      .strict(),
    output: z.object({ paths: z.array(PathStatSchema) }),
  },
  watch: {
    input: z.object({ cwd: cwdSchema, sessionKey: z.string().min(1).max(200) }).strict(),
    output: z.object({ watching: z.literal(true) }),
  },
  unwatch: {
    input: z.object({ sessionKey: z.string().min(1).max(200) }).strict(),
    output: z.object({ watching: z.literal(false) }),
  },
  leaveSession: {
    input: z
      .object({
        cwd: cwdSchema,
        remote: remoteSchema,
        sessionId: sessionIdSchema,
        actorId: actorIdSchema,
        deleteRemoteRef: z.boolean(),
      })
      .strict(),
    output: z.object({ ok: z.boolean() }),
  },
});

export const hostSignals = {
  changed: {
    payload: z
      .object({
        sessionKey: z.string(),
        /** Root-relative changed paths, max 50. Empty means "rescan". */
        paths: z.array(z.string()).max(50),
      })
      .strict(),
  },
} satisfies ExperimentalHostSignals;

export type HostContract = typeof hostContract;
export type HostMethod = keyof HostContract;
/** Parsed input type of a host method. */
export type HostInput<M extends HostMethod> = z.output<HostContract[M]["input"]>;
/** Output type of a host method. */
export type HostOutput<M extends HostMethod> = z.input<HostContract[M]["output"]>;
export type HostChangedPayload = z.infer<typeof hostSignals.changed.payload>;
