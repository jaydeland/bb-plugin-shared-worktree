// RPC contract between the panel (app.tsx) and the plugin server (server.ts).
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

/** Realtime channel for one thread. The panel refetches when it gets a message. */
export function channelFor(threadId: string): string {
  return `shared-worktree:${threadId}`;
}

export const threadIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/, "not a thread id");

const actorSchema = z.object({ actorId: z.string(), actorName: z.string() });

const peerSchema = z.object({
  actorId: z.string(),
  actorName: z.string(),
  lastKind: z.string().nullable(),
  lastAt: z.number().nullable(),
  lamport: z.number(),
  isSelf: z.boolean(),
});

const pathStatSchema = z.object({
  path: z.string(),
  status: z.string(),
  added: z.number(),
  removed: z.number(),
});

const feedItemSchema = z.object({
  commit: z.string(),
  actorId: z.string(),
  actorName: z.string(),
  kind: z.enum(["human", "agent", "merge", "rewind", "join"]),
  turn: z.string().nullable(),
  lamport: z.number(),
  at: z.number(),
  isSelf: z.boolean(),
  paths: z.array(pathStatSchema),
});

const conflictRowSchema = z.object({
  peerActorId: z.string(),
  peerActorName: z.string(),
  paths: z.array(z.string()),
  detectedAt: z.number(),
});

const checkpointRowSchema = z.object({
  index: z.number(),
  commit: z.string(),
  label: z.string(),
  at: z.number(),
  paths: z.number(),
});

const probeSchema = z.object({
  ok: z.boolean(),
  isGitRepo: z.boolean(),
  branch: z.string().nullable(),
  remotes: z.array(z.string()),
  dirty: z.boolean(),
  error: z.string().nullable(),
});

const sessionStatusSchema = z.object({
  shared: z.boolean(),
  joinCode: z.string().nullable(),
  sessionId: z.string().nullable(),
  status: z.enum(["active", "paused", "left"]).nullable(),
  role: z.enum(["owner", "member"]).nullable(),
  actor: actorSchema.nullable(),
  remote: z.string(),
  cwd: z.string().nullable(),
  head: z.string().nullable(),
  lastSyncAt: z.number().nullable(),
  lastError: z.string().nullable(),
  peers: z.array(peerSchema),
  conflicts: z.array(conflictRowSchema),
  probe: probeSchema.nullable(),
});

const threadInput = z.object({ threadId: threadIdSchema }).strict();

export const rpcContract = defineRpcContract({
  status: { input: threadInput, output: sessionStatusSchema },
  share: {
    input: z.object({ threadId: threadIdSchema, title: z.string().max(200).optional() }).strict(),
    output: z.object({ joinCode: z.string() }),
  },
  join: {
    input: z.object({ threadId: threadIdSchema, joinCode: z.string().min(1).max(64) }).strict(),
    output: sessionStatusSchema,
  },
  leave: {
    input: z.object({ threadId: threadIdSchema, deleteRemoteRef: z.boolean().optional() }).strict(),
    output: z.object({ ok: z.literal(true) }),
  },
  pause: { input: threadInput, output: sessionStatusSchema },
  resume: { input: threadInput, output: sessionStatusSchema },
  syncNow: { input: threadInput, output: sessionStatusSchema },
  feed: {
    input: z
      .object({ threadId: threadIdSchema, limit: z.number().int().min(1).max(500).optional() })
      .strict(),
    output: z.object({ items: z.array(feedItemSchema) }),
  },
  resolve: {
    input: z
      .object({
        threadId: threadIdSchema,
        peerActorId: z.string().regex(/^[a-f0-9]{12}$/, "not an actor id"),
        choice: z.enum(["ours", "theirs"]),
      })
      .strict(),
    output: sessionStatusSchema,
  },
  checkpoints: { input: threadInput, output: z.object({ checkpoints: z.array(checkpointRowSchema) }) },
  checkpointNow: {
    input: z.object({ threadId: threadIdSchema, label: z.string().max(200).optional() }).strict(),
    output: z.object({ checkpoint: checkpointRowSchema }),
  },
  rewind: {
    input: z.object({ threadId: threadIdSchema, index: z.number().int().min(1) }).strict(),
    output: z.object({ paths: z.number() }),
  },
});

export type SessionStatus = z.infer<typeof sessionStatusSchema>;
export type Peer = z.infer<typeof peerSchema>;
export type FeedItem = z.infer<typeof feedItemSchema>;
export type ConflictRow = z.infer<typeof conflictRowSchema>;
export type CheckpointRow = z.infer<typeof checkpointRowSchema>;
