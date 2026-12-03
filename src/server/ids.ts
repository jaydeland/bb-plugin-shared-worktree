// Pure helpers for ids, join codes, kinds, and turn labels. No SDK imports.
import { createHash, randomInt } from "node:crypto";

export const SESSION_ID_RE = /^[a-z0-9]{10}$/;
export const ACTOR_ID_RE = /^[a-f0-9]{12}$/;
export const JOIN_CODE_PREFIX = "swt-";
export const TURN_MAX_CHARS = 80;
export const FEED_KEEP = 2000;

const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

/** Create a 10 character session id. Pass `pick` in tests to make it repeatable. */
export function generateSessionId(pick: (max: number) => number = (max) => randomInt(max)): string {
  let id = "";
  for (let i = 0; i < 10; i += 1) id += ALPHABET[pick(ALPHABET.length)];
  return id;
}

export function isSessionId(value: unknown): value is string {
  return typeof value === "string" && SESSION_ID_RE.test(value);
}

export function formatJoinCode(sessionId: string): string {
  return `${JOIN_CODE_PREFIX}${sessionId}`;
}

/** Return the session id from `swt-<id>` or a bare id. Return null for anything else. */
export function parseJoinCode(input: string): string | null {
  let text = input.trim().toLowerCase();
  if (text.startsWith(JOIN_CODE_PREFIX)) text = text.slice(JOIN_CODE_PREFIX.length);
  return SESSION_ID_RE.test(text) ? text : null;
}

/** First 12 hex chars of sha256(`email|hostId|threadId`). */
export function computeActorId(email: string, hostId: string, threadId: string): string {
  return createHash("sha256").update(`${email}|${hostId}|${threadId}`).digest("hex").slice(0, 12);
}

/** The display name: git user.name, else the local part of the email, else "unknown". */
export function actorDisplayName(userName: string | null, userEmail: string | null): string {
  const name = userName?.trim();
  if (name) return name;
  const local = userEmail?.split("@")[0]?.trim();
  return local ? local : "unknown";
}

export type BatchKind = "human" | "agent";

/** A change made while the thread runs a turn is an agent change. Otherwise it is a human change. */
export function selectKind(threadActive: boolean): BatchKind {
  return threadActive ? "agent" : "human";
}

/** Collapse white space and cut the text to at most `max` characters, ending with an ellipsis. */
export function turnExcerpt(text: string | null | undefined, max: number = TURN_MAX_CHARS): string | null {
  if (text === null || text === undefined) return null;
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat === "") return null;
  const chars = Array.from(flat);
  if (chars.length <= max) return flat;
  return `${chars.slice(0, Math.max(1, max - 1)).join("").trimEnd()}…`;
}

/** Keep the newest `keep` items (by `at`, then `lamport`). Return them newest first. */
export function trimFeed<T extends { at: number; lamport: number }>(items: readonly T[], keep: number = FEED_KEEP): T[] {
  return [...items].sort((a, b) => b.at - a.at || b.lamport - a.lamport).slice(0, keep);
}
