// Ref names and identifier validation.
import { ACTOR_ID_RE, SESSION_ID_RE, THREAD_ID_RE } from "../../contract.ts";

export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
export const DEFAULT_MAX_FILE_KB = 1024;

export function assertSessionId(id: string): void {
  if (!SESSION_ID_RE.test(id)) throw new Error(`Invalid session id: ${id}`);
}
export function assertActorId(id: string): void {
  if (!ACTOR_ID_RE.test(id)) throw new Error(`Invalid actor id: ${id}`);
}
export function assertThreadId(id: string): void {
  if (!THREAD_ID_RE.test(id)) throw new Error(`Invalid thread id: ${id}`);
}
export function assertRemote(remote: string): void {
  if (!remote || remote.startsWith("-") || remote.includes("\0")) {
    throw new Error(`Invalid remote: ${remote}`);
  }
}

export const metaRef = (sid: string) => `refs/shared-worktree/${sid}/meta`;
export const actorRef = (sid: string, aid: string) => `refs/shared-worktree/${sid}/actors/${aid}`;
export const remoteMetaRef = (sid: string) => `refs/shared-worktree-remote/${sid}/meta`;
export const remoteActorPrefix = (sid: string) => `refs/shared-worktree-remote/${sid}/actors/`;
export const remoteActorRef = (sid: string, aid: string) => `${remoteActorPrefix(sid)}${aid}`;
export const fetchRefspec = (sid: string) =>
  `+refs/shared-worktree/${sid}/*:refs/shared-worktree-remote/${sid}/*`;
export const checkpointPrefix = (threadId: string) =>
  `refs/shared-worktree-local/checkpoints/${threadId}/`;
export const checkpointRef = (threadId: string, n: number) => `${checkpointPrefix(threadId)}${n}`;
