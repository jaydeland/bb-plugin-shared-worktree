// Two-peer turn-mode test against a real remote. Run: SW_REMOTE=<empty scratch repo url> node scripts/live-github-test.ts
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRepo } from "../src/engine/repo.ts";
import { createSession, joinSession, sync } from "../src/engine/session.ts";
const remote = process.env.SW_REMOTE!;
const g = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();
const root = mkdtempSync(join(tmpdir(), "sw-live-"));
const A = join(root, "A"); mkdirSync(A);
g(A, "init", "-q", "-b", "main"); g(A, "config", "user.name", "Alice"); g(A, "config", "user.email", "a@example.com");
writeFileSync(join(A, "a.txt"), "one\n"); writeFileSync(join(A, "b.txt"), "bee\n");
g(A, "add", "-A"); g(A, "commit", "-q", "-m", "init"); g(A, "remote", "add", "origin", remote); g(A, "push", "-qf", "-u", "origin", "main");
g(root, "clone", "-q", remote, "B"); const B = join(root, "B"); g(B, "config", "user.name", "Bob"); g(B, "config", "user.email", "b@example.com");
const mk = async (d: string) => { const t = join(root, "t" + d.slice(-1)); mkdirSync(t); return openRepo(d, { tempDir: t }); };
const ra = await mk(A), rb = await mk(B);
const sid = "sl" + String(Date.now() % 1e8).padStart(8, "0");
const base = (cwd: string, aid: string, n: string) => ({ cwd, remote, sessionId: sid, actorId: aid, actorName: n, threadId: "thr_" + n });
const pa = base(A, "aaaaaaaaaaaa", "alice"), pb = base(B, "bbbbbbbbbbbb", "bob");
const s = (r: any, p: any, push = true) => sync(r, { ...p, lamportFloor: 0, lastMerged: {}, maxFileKb: 1024, push });
await createSession(ra, { ...pa, title: "live" }); await joinSession(rb, pb);
writeFileSync(join(A, "a.txt"), "alice turn\n"); await s(ra, pa);           // A turn ends: push
writeFileSync(join(B, "b.txt"), "bob turn\n"); const r1 = await s(rb, pb);  // B turn ends: push + pull A
assert.equal(readFileSync(join(B, "a.txt"), "utf8"), "alice turn\n");
const r2 = await s(ra, pa, false);                                         // A idle: pull only
assert.equal(readFileSync(join(A, "b.txt"), "utf8"), "bob turn\n");
const refs = g(A, "ls-remote", remote, `refs/shared-worktree/${sid}/*`);
console.log(JSON.stringify({ sid, conflicts: [r1.conflicts.length, r2.conflicts.length], skipped: [...r1.skipped, ...r2.skipped], refs: refs.split("\n").map((l) => l.split("\t")[1]) }, null, 1));
console.log("LIVE OK");
