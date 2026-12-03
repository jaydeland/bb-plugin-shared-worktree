// Run with `node --test src/server/*.test.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ACTOR_ID_RE,
  FEED_KEEP,
  SESSION_ID_RE,
  actorDisplayName,
  computeActorId,
  formatJoinCode,
  generateSessionId,
  parseJoinCode,
  selectKind,
  trimFeed,
  turnExcerpt,
} from "./ids.ts";

test("generateSessionId makes 10 lowercase alphanumeric characters", () => {
  for (let i = 0; i < 50; i += 1) assert.match(generateSessionId(), SESSION_ID_RE);
  assert.equal(generateSessionId(() => 0), "aaaaaaaaaa");
  assert.equal(generateSessionId(() => 35), "9999999999");
});

test("join codes round trip and accept a bare id", () => {
  assert.equal(formatJoinCode("abc123def0"), "swt-abc123def0");
  assert.equal(parseJoinCode("swt-abc123def0"), "abc123def0");
  assert.equal(parseJoinCode("  SWT-ABC123DEF0 "), "abc123def0");
  assert.equal(parseJoinCode("abc123def0"), "abc123def0");
});

test("parseJoinCode rejects bad input", () => {
  for (const bad of ["", "swt-", "swt-short", "abc123def", "abc123def01", "swt-abc123def!", "../../etc/pa", "swt-swt-abc123def0"]) {
    assert.equal(parseJoinCode(bad), null, bad);
  }
});

test("computeActorId is 12 hex chars, stable, and depends on every input", () => {
  const id = computeActorId("a@b.c", "host1", "thr_1");
  assert.match(id, ACTOR_ID_RE);
  assert.equal(id, computeActorId("a@b.c", "host1", "thr_1"));
  assert.notEqual(id, computeActorId("a@b.c", "host2", "thr_1"));
  assert.notEqual(id, computeActorId("a@b.c", "host1", "thr_2"));
  assert.notEqual(id, computeActorId("x@b.c", "host1", "thr_1"));
});

test("actorDisplayName falls back to the email local part", () => {
  assert.equal(actorDisplayName("Jason", "j@x.io"), "Jason");
  assert.equal(actorDisplayName("  ", "jason@x.io"), "jason");
  assert.equal(actorDisplayName(null, null), "unknown");
});

test("selectKind maps an active thread to agent", () => {
  assert.equal(selectKind(true), "agent");
  assert.equal(selectKind(false), "human");
});

test("turnExcerpt collapses white space and cuts at 80 characters", () => {
  assert.equal(turnExcerpt("  Fix\n the   flaky test "), "Fix the flaky test");
  assert.equal(turnExcerpt(null), null);
  assert.equal(turnExcerpt("   "), null);
  const long = turnExcerpt("x".repeat(200));
  assert.ok(long !== null);
  assert.equal(Array.from(long).length, 80);
  assert.ok(long.endsWith("…"));
  assert.equal(turnExcerpt("y".repeat(80)), "y".repeat(80));
});

test("trimFeed keeps the newest items, newest first", () => {
  const items = Array.from({ length: FEED_KEEP + 5 }, (_, i) => ({ at: i, lamport: i }));
  const kept = trimFeed(items);
  assert.equal(kept.length, FEED_KEEP);
  assert.equal(kept[0]?.at, FEED_KEEP + 4);
  assert.equal(kept.at(-1)?.at, 5);
  assert.deepEqual(trimFeed([{ at: 1, lamport: 1 }, { at: 1, lamport: 2 }], 1), [{ at: 1, lamport: 2 }]);
});
