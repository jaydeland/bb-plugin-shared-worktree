import assert from "node:assert/strict";
import { test } from "node:test";
import { boundText, formatCheckpoints, formatConflicts, formatFeed, formatPeers, relativeTime } from "./format.ts";

test("boundText leaves short text alone and cuts long text with a note", () => {
  assert.equal(boundText("short", 100), "short");
  const cut = boundText("line\n".repeat(500), 200);
  assert.ok(cut.length <= 260);
  assert.match(cut, /more characters not shown/);
});

test("relativeTime picks a readable unit", () => {
  assert.equal(relativeTime(null, 1000), "never");
  assert.equal(relativeTime(0, 5000), "5s ago");
  assert.equal(relativeTime(0, 180_000), "3m ago");
  assert.equal(relativeTime(0, 7_200_000), "2h ago");
  assert.equal(relativeTime(0, 4 * 86_400_000), "4d ago");
});

test("formatFeed limits files per item and total size", () => {
  const paths = Array.from({ length: 9 }, (_, i) => ({ path: `f${i}.ts`, status: "M", added: 1, removed: 0 }));
  const item = { actorName: "Ann", kind: "agent", turn: "Fix it", at: 0, isSelf: false, paths };
  const text = formatFeed([item], 1000);
  assert.match(text, /\+3 more files/);
  assert.match(text, /Ann \[agent\] "Fix it"/);
  assert.equal(formatFeed([], 0), "No changes yet.");
  const many = Array.from({ length: 400 }, () => item);
  assert.ok(formatFeed(many, 1000, 1000).length <= 1100);
});

test("peers, conflicts, and checkpoints render", () => {
  assert.match(formatPeers([{ actorName: "Me", lastKind: "human", lastAt: 0, isSelf: true }], 2000), /Me \(you\): last human change 2s ago/);
  assert.equal(formatConflicts([]), "Conflicts: none");
  assert.match(formatConflicts([{ peerActorId: "0123456789ab", peerActorName: "Bo", paths: ["a.ts"] }]), /Bo \(0123456789ab\): a\.ts/);
  assert.match(formatCheckpoints([{ index: 3, label: "before: x", at: 0, paths: 2 }], 1000), /#3 1s ago before: x \(2 files\)/);
});
