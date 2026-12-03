import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { FEED_KEEP } from "./ids.ts";
import { MIGRATIONS, createStore, type SessionRow } from "./store.ts";

function open() {
  const db = new Database(":memory:");
  for (const sql of MIGRATIONS) db.exec(sql);
  return createStore(db);
}

const session: SessionRow = {
  threadId: "thr_1",
  sessionId: "abc123def0",
  actorId: "0123456789ab",
  actorName: "Ann",
  hostId: "host",
  cwd: "/w",
  remote: "origin",
  baseCommit: "b",
  head: "h",
  lamport: 1,
  status: "active",
  role: "owner",
  createdAt: 1,
  updatedAt: 1,
};

test("sessions save, update, and delete with their related rows", () => {
  const store = open();
  assert.equal(store.session("thr_1"), null);
  store.saveSession(session);
  assert.deepEqual(store.session("thr_1"), session);
  const next = store.updateSession("thr_1", { status: "paused", head: "h2" }, 5);
  assert.equal(next?.status, "paused");
  assert.equal(next?.updatedAt, 5);
  assert.equal(store.updateSession("nope", { head: "x" }, 1), null);
  store.savePeer({ sessionId: "abc123def0", actorId: "aaaaaaaaaaaa", actorName: "Bo", lastCommit: "c", lastMerged: null, lamport: 2, lastKind: "human", lastAt: 3 });
  store.addBatches("abc123def0", [{ commit: "c1", actorId: "aaaaaaaaaaaa", actorName: "Bo", kind: "human", turn: null, lamport: 2, at: 3, paths: [] }]);
  store.replaceConflicts("abc123def0", [{ peerActorId: "aaaaaaaaaaaa", paths: ["a.ts"], theirs: "c" }], 9);
  store.deleteSession("thr_1");
  assert.equal(store.session("thr_1"), null);
  assert.deepEqual(store.peers("abc123def0"), []);
  assert.deepEqual(store.feed("abc123def0", 10), []);
  assert.deepEqual(store.conflicts("abc123def0"), []);
});

test("addBatches ignores a known commit and keeps the newest 2000", () => {
  const store = open();
  const make = (i: number) => ({ commit: `c${i}`, actorId: "aaaaaaaaaaaa", actorName: "Bo", kind: "agent", turn: `t${i}`, lamport: i, at: i, paths: [{ path: "a", status: "M", added: 1, removed: 0 }] });
  store.addBatches("s", Array.from({ length: FEED_KEEP + 10 }, (_, i) => make(i)));
  store.addBatches("s", [make(FEED_KEEP + 9)]);
  const feed = store.feed("s", 5000);
  assert.equal(feed.length, FEED_KEEP);
  assert.equal(feed[0]?.commit, `c${FEED_KEEP + 9}`);
  assert.equal(feed.at(-1)?.commit, "c10");
  assert.equal(store.lastBatchBy("s", "aaaaaaaaaaaa")?.commit, `c${FEED_KEEP + 9}`);
  assert.equal(store.feed("s", 3).length, 3);
});

test("replaceConflicts keeps the first detection time and drops resolved peers", () => {
  const store = open();
  store.replaceConflicts("s", [{ peerActorId: "aaaaaaaaaaaa", paths: ["a"], theirs: "t1" }, { peerActorId: "bbbbbbbbbbbb", paths: ["b"], theirs: "t2" }], 10);
  store.replaceConflicts("s", [{ peerActorId: "aaaaaaaaaaaa", paths: ["a", "c"], theirs: "t3" }], 20);
  const rows = store.conflicts("s");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.detectedAt, 10);
  assert.deepEqual(rows[0]?.paths, ["a", "c"]);
});
