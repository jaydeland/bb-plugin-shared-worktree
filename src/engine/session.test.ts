import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { after, describe, it } from "node:test";
import { openRepo, type Repo } from "./repo.ts";
import {
  createSession,
  joinSession,
  leaveSession,
  probe,
  resolveConflict,
  snapshot,
  sync,
} from "./session.ts";

const cleanup: string[] = [];
after(() => {
  for (const d of cleanup) rmSync(d, { recursive: true, force: true });
});

const AID_A = "aaaaaaaaaaaa";
const AID_B = "bbbbbbbbbbbb";
const MAX_KB = 1024;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  }).trim();
}

function put(root: string, rel: string, content: string): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), content);
}

function read(root: string, rel: string): string {
  return readFileSync(join(root, rel), "utf8");
}

/** Map of relative path -> content for every file outside .git. */
function files(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === ".git") continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else out[relative(root, p)] = readFileSync(p, "utf8");
    }
  };
  walk(root);
  return out;
}

interface Peer {
  dir: string;
  repo: Repo;
  aid: string;
  name: string;
  /** Emulates the server's lastMerged bookkeeping. */
  lastMerged: Record<string, string>;
}

interface World {
  remote: string;
  sid: string;
  a: Peer;
  b: Peer;
}

let counter = 0;

async function makeWorld(): Promise<World> {
  const root = mkdtempSync(join(tmpdir(), "sw-sess-"));
  cleanup.push(root);
  const remote = join(root, "remote.git");
  git(root, "init", "-q", "--bare", "-b", "main", remote);

  const mk = async (dirName: string, name: string, aid: string): Promise<Peer> => {
    const dir = join(root, dirName);
    const tempDir = join(root, `tmp-${dirName}`);
    mkdirSync(tempDir, { recursive: true });
    return { dir, repo: { root: dir, ctx: { tempDir } }, aid, name, lastMerged: {} };
  };

  const dirA = join(root, "A");
  mkdirSync(dirA);
  git(dirA, "init", "-q", "-b", "main");
  const conf = (dir: string, name: string) => {
    git(dir, "config", "user.name", name);
    git(dir, "config", "user.email", `${name.toLowerCase()}@example.com`);
    git(dir, "config", "commit.gpgsign", "false");
  };
  conf(dirA, "Alice");
  put(dirA, ".gitignore", "ignored.log\n");
  put(dirA, "a.txt", "one\ntwo\nthree\n");
  put(dirA, "b.txt", "bee\n");
  put(dirA, "f.txt", "small\n");
  git(dirA, "add", "-A");
  git(dirA, "commit", "-q", "-m", "init");
  git(dirA, "remote", "add", "origin", remote);
  git(dirA, "push", "-q", "origin", "main");
  git(root, "clone", "-q", remote, "B");
  conf(join(root, "B"), "Bob");

  const a = await mk("A", "Alice", AID_A);
  const b = await mk("B", "Bob", AID_B);
  // Open through the engine so the root matches git's resolved path (symlinked tmp dirs).
  a.repo = await openRepo(a.dir, a.repo.ctx);
  b.repo = await openRepo(b.dir, b.repo.ctx);
  counter += 1;
  const sid = `swtest${String(counter).padStart(4, "0")}`;
  return { remote, sid, a, b };
}

const base = (w: World, p: Peer) => ({
  cwd: p.dir,
  remote: w.remote,
  sessionId: w.sid,
  actorId: p.aid,
  actorName: p.name,
  threadId: `thr_${p.name.toLowerCase()}`,
});

async function doSync(w: World, p: Peer, extra: { maxFileKb?: number } = {}) {
  const res = await sync(p.repo, {
    ...base(w, p),
    lamportFloor: 0,
    lastMerged: p.lastMerged,
    maxFileKb: extra.maxFileKb ?? MAX_KB,
  });
  const blocked = new Set([...res.conflicts.map((c) => c.peerActorId), ...res.skipped.map((s) => s.actorId)]);
  for (const peer of res.fetchedPeers) {
    if (!blocked.has(peer.actorId)) p.lastMerged[peer.actorId] = peer.commit;
  }
  return res;
}

function doSnapshot(w: World, p: Peer, kind: "human" | "agent", turn: string | null) {
  return snapshot(p.repo, {
    ...base(w, p),
    kind,
    turn,
    lamportFloor: 0,
    push: true,
    maxFileKb: MAX_KB,
  });
}

async function startSession(w: World) {
  const created = await createSession(w.a.repo, { ...base(w, w.a), title: "test" });
  const joined = await joinSession(w.b.repo, base(w, w.b));
  for (const peer of joined.peers) w.b.lastMerged[peer.actorId] = peer.commit;
  return { created, joined };
}

const ownRefOf = (w: World, p: Peer) => `refs/shared-worktree/${w.sid}/actors/${p.aid}`;
const commitCount = (w: World, p: Peer) => Number(git(p.dir, "rev-list", "--count", ownRefOf(w, p)));

describe("session engine", () => {
  it("createSession then joinSession copies A's uncommitted and untracked files, not ignored ones", async () => {
    const w = await makeWorld();
    put(w.a.dir, "a.txt", "one\nTWO\nthree\n"); // uncommitted tracked change
    put(w.a.dir, "new/dir/untracked.txt", "fresh\n");
    put(w.a.dir, "ignored.log", "secret\n");
    const headA = git(w.a.dir, "rev-parse", "HEAD");
    const headB = git(w.b.dir, "rev-parse", "HEAD");

    const created = await createSession(w.a.repo, { ...base(w, w.a), title: "t" });
    assert.equal(created.baseCommit, headA);
    assert.equal(created.sessionId, w.sid);

    // Dirty B is refused.
    put(w.b.dir, "dirty.txt", "x\n");
    await assert.rejects(joinSession(w.b.repo, base(w, w.b)), /uncommitted changes/);
    rmSync(join(w.b.dir, "dirty.txt"));

    const joined = await joinSession(w.b.repo, base(w, w.b));
    assert.equal(joined.baseCommit, headA);
    assert.equal(joined.peers.length, 1);
    assert.equal(joined.peers[0]!.actorId, AID_A);
    assert.equal(joined.peers[0]!.kind, "join");

    const fa = files(w.a.dir);
    const fb = files(w.b.dir);
    delete fa["ignored.log"];
    assert.deepEqual(fb, fa);
    assert.equal(read(w.b.dir, "a.txt"), "one\nTWO\nthree\n");
    assert.equal(read(w.b.dir, "new/dir/untracked.txt"), "fresh\n");
    assert.ok(!existsSync(join(w.b.dir, "ignored.log")));

    // The user's HEAD and branch never move; the real index is untouched.
    assert.equal(git(w.a.dir, "rev-parse", "HEAD"), headA);
    assert.equal(git(w.b.dir, "rev-parse", "HEAD"), headB);
    assert.equal(git(w.a.dir, "symbolic-ref", "--short", "HEAD"), "main");
    assert.equal(git(w.b.dir, "symbolic-ref", "--short", "HEAD"), "main");
    assert.equal(git(w.a.dir, "diff", "--cached", "--name-only"), "");
    assert.equal(git(w.b.dir, "diff", "--cached", "--name-only"), "");
    assert.equal(git(w.b.dir, "branch", "--list").replace(/[* ]/g, ""), "main");
  });

  it("a snapshot on A reaches B through sync with kind and turn", async () => {
    const w = await makeWorld();
    await startSession(w);
    put(w.a.dir, "b.txt", "bee two\n");
    put(w.a.dir, "ignored.log", "nope\n");
    const snap = await doSnapshot(w, w.a, "agent", "Fix the bug");
    assert.equal(snap.changed, true);
    assert.deepEqual(snap.paths.map((p) => [p.path, p.status]), [["b.txt", "M"]]);

    const res = await doSync(w, w.b);
    assert.equal(read(w.b.dir, "b.txt"), "bee two\n");
    assert.ok(!existsSync(join(w.b.dir, "ignored.log")));
    assert.equal(res.conflicts.length, 0);
    assert.equal(res.skipped.length, 0);
    assert.equal(res.merged.length, 1);
    const m = res.merged[0]!;
    assert.equal(m.actorId, AID_A);
    assert.equal(m.kind, "agent");
    assert.equal(m.turn, "Fix the bug");
    assert.equal(m.commit, snap.head);
    assert.ok(res.lamport >= snap.lamport);
    assert.equal(res.fetchedPeers[0]!.kind, "agent");
    assert.equal(git(w.b.dir, "symbolic-ref", "--short", "HEAD"), "main");
  });

  it("concurrent edits to different files converge and later syncs are no-ops", async () => {
    const w = await makeWorld();
    await startSession(w);
    put(w.a.dir, "a.txt", "one\ntwo\nthree\nfour\n");
    put(w.b.dir, "b.txt", "bee changed\n");
    put(w.b.dir, "only-b.txt", "b\n");

    await doSync(w, w.a);
    await doSync(w, w.b);
    await doSync(w, w.a);
    await doSync(w, w.b);
    assert.deepEqual(files(w.a.dir), files(w.b.dir));
    assert.equal(read(w.a.dir, "b.txt"), "bee changed\n");
    assert.equal(read(w.b.dir, "a.txt"), "one\ntwo\nthree\nfour\n");

    const heads = [git(w.a.dir, "rev-parse", ownRefOf(w, w.a)), git(w.b.dir, "rev-parse", ownRefOf(w, w.b))];
    const counts = [commitCount(w, w.a), commitCount(w, w.b)];
    for (const p of [w.a, w.b]) {
      const r = await doSync(w, p);
      assert.deepEqual([r.merged, r.conflicts, r.skipped], [[], [], []]);
    }
    assert.deepEqual(
      [git(w.a.dir, "rev-parse", ownRefOf(w, w.a)), git(w.b.dir, "rev-parse", ownRefOf(w, w.b))],
      heads,
    );
    assert.deepEqual([commitCount(w, w.a), commitCount(w, w.b)], counts);
    assert.equal(git(w.a.dir, "status", "--porcelain").includes("a.txt"), true); // user's index is untouched
  });

  it("simultaneous merges do not create endless merge commits", async () => {
    const w = await makeWorld();
    await startSession(w);
    put(w.a.dir, "a.txt", "one\ntwo\nthree\nfour\n");
    put(w.b.dir, "b.txt", "bee changed\n");
    // Both publish their snapshot first, then both merge the other (the crossing case).
    await doSnapshot(w, w.a, "human", null);
    await doSnapshot(w, w.b, "human", null);
    await doSync(w, w.a);
    await doSync(w, w.b);
    for (let i = 0; i < 3; i++) {
      await doSync(w, w.a);
      await doSync(w, w.b);
    }
    assert.deepEqual(files(w.a.dir), files(w.b.dir));
    const before = [commitCount(w, w.a), commitCount(w, w.b)];
    await doSync(w, w.a);
    await doSync(w, w.b);
    assert.deepEqual([commitCount(w, w.a), commitCount(w, w.b)], before);
    assert.equal(
      git(w.a.dir, "rev-parse", `${ownRefOf(w, w.a)}^{tree}`),
      git(w.b.dir, "rev-parse", `${ownRefOf(w, w.b)}^{tree}`),
    );
  });

  async function conflictWorld() {
    const w = await makeWorld();
    await startSession(w);
    put(w.a.dir, "a.txt", "one\nALICE\nthree\n");
    put(w.b.dir, "a.txt", "one\nBOB\nthree\n");
    put(w.b.dir, "b.txt", "bee from bob\n"); // clean change next to the conflict
    const ra = await doSync(w, w.a);
    assert.equal(ra.conflicts.length, 0);
    const rb = await doSync(w, w.b);
    assert.equal(rb.conflicts.length, 1);
    assert.equal(rb.conflicts[0]!.peerActorId, AID_A);
    assert.deepEqual(rb.conflicts[0]!.paths, ["a.txt"]);
    assert.equal(read(w.b.dir, "a.txt"), "one\nBOB\nthree\n"); // no file write
    const ra2 = await doSync(w, w.a);
    assert.equal(ra2.conflicts.length, 1);
    assert.equal(ra2.conflicts[0]!.peerActorId, AID_B);
    assert.equal(read(w.a.dir, "a.txt"), "one\nALICE\nthree\n"); // no file write
    assert.equal(read(w.a.dir, "b.txt"), "bee\n");
    return w;
  }

  it("a same-line edit reports a conflict, and keep-mine on A converges both sides", async () => {
    const w = await conflictWorld();
    const res = await resolveConflict(w.a.repo, {
      ...base(w, w.a),
      peerActorId: AID_B,
      resolutions: { "a.txt": "ours" },
      lamportFloor: 0,
      maxFileKb: MAX_KB,
    });
    assert.equal(res.conflicts.length, 0);
    assert.equal(res.skipped.length, 0);
    assert.equal(read(w.a.dir, "a.txt"), "one\nALICE\nthree\n");
    assert.equal(read(w.a.dir, "b.txt"), "bee from bob\n"); // clean path merged

    const rb = await doSync(w, w.b);
    assert.deepEqual([rb.conflicts, rb.skipped], [[], []]);
    assert.deepEqual(files(w.a.dir), files(w.b.dir));
    assert.equal(read(w.b.dir, "a.txt"), "one\nALICE\nthree\n");
    const ra = await doSync(w, w.a);
    assert.deepEqual([ra.merged, ra.conflicts, ra.skipped], [[], [], []]);
  });

  it("take-theirs on B converges both sides", async () => {
    const w = await conflictWorld();
    const res = await resolveConflict(w.b.repo, {
      ...base(w, w.b),
      peerActorId: AID_A,
      resolutions: { "a.txt": "theirs" },
      lamportFloor: 0,
      maxFileKb: MAX_KB,
    });
    assert.equal(res.conflicts.length, 0);
    assert.equal(read(w.b.dir, "a.txt"), "one\nALICE\nthree\n");

    const ra = await doSync(w, w.a);
    assert.deepEqual([ra.conflicts, ra.skipped], [[], []]);
    assert.deepEqual(files(w.a.dir), files(w.b.dir));
    assert.equal(read(w.a.dir, "a.txt"), "one\nALICE\nthree\n");
    assert.equal(read(w.a.dir, "b.txt"), "bee from bob\n");
  });

  it("resolveConflict rejects a missing resolution", async () => {
    const w = await conflictWorld();
    await assert.rejects(
      resolveConflict(w.a.repo, {
        ...base(w, w.a),
        peerActorId: AID_B,
        resolutions: {},
        lamportFloor: 0,
        maxFileKb: MAX_KB,
      }),
      /Missing resolution/,
    );
  });

  it("race guard: a file that differs from the snapshot puts the peer in skipped and nothing is overwritten", async () => {
    const w = await makeWorld();
    await startSession(w);
    put(w.a.dir, "f.txt", "from alice\n");
    put(w.a.dir, "extra.txt", "extra\n");
    await doSnapshot(w, w.a, "human", null);

    // B's edit is larger than maxFileKb, so the snapshot keeps the old version of f.txt
    // while the disk holds the new one: the apply step must see the mismatch.
    const big = "B".repeat(3000) + "\n";
    put(w.b.dir, "f.txt", big);
    const res = await doSync(w, w.b, { maxFileKb: 1 });
    assert.equal(res.conflicts.length, 0);
    assert.deepEqual(res.skipped.map((s) => [s.actorId, s.reason]), [[AID_A, "local edits in progress"]]);
    assert.equal(read(w.b.dir, "f.txt"), big);
    assert.ok(!existsSync(join(w.b.dir, "extra.txt"))); // no partial apply
    assert.equal(res.merged.length, 0);
  });

  it("gitignored files never reach the peer", async () => {
    const w = await makeWorld();
    await startSession(w);
    put(w.a.dir, "ignored.log", "secret\n");
    put(w.a.dir, "kept.txt", "ok\n");
    await doSync(w, w.a);
    await doSync(w, w.b);
    assert.equal(read(w.b.dir, "kept.txt"), "ok\n");
    assert.ok(!existsSync(join(w.b.dir, "ignored.log")));
    const tree = git(w.a.dir, "ls-tree", "-r", "--name-only", ownRefOf(w, w.a));
    assert.ok(!tree.includes("ignored.log"));
  });

  it("deletions propagate", async () => {
    const w = await makeWorld();
    await startSession(w);
    rmSync(join(w.a.dir, "b.txt"));
    await doSync(w, w.a);
    await doSync(w, w.b);
    assert.ok(!existsSync(join(w.b.dir, "b.txt")));
  });

  it("leaveSession deletes the own local ref and the remote ref when asked", async () => {
    const w = await makeWorld();
    await startSession(w);
    const ref = ownRefOf(w, w.b);
    assert.ok(git(w.b.dir, "for-each-ref", ref));
    assert.ok(git(w.remote, "for-each-ref", ref));

    const local = await leaveSession(w.b.repo, {
      cwd: w.b.dir,
      remote: w.remote,
      sessionId: w.sid,
      actorId: AID_B,
      deleteRemoteRef: false,
    });
    assert.equal(local.ok, true);
    assert.equal(git(w.b.dir, "for-each-ref", ref), "");
    assert.ok(git(w.remote, "for-each-ref", ref)); // remote kept

    const remote = await leaveSession(w.b.repo, {
      cwd: w.b.dir,
      remote: w.remote,
      sessionId: w.sid,
      actorId: AID_B,
      deleteRemoteRef: true,
    });
    assert.equal(remote.ok, true);
    assert.equal(git(w.remote, "for-each-ref", ref), "");
    assert.ok(git(w.remote, "for-each-ref", ownRefOf(w, w.a))); // A's ref untouched
  });

  it("probe reports repo facts and never throws", async () => {
    const w = await makeWorld();
    const p = await probe(w.a.dir, w.a.repo.ctx);
    assert.equal(p.isGitRepo, true);
    assert.equal(p.ok, true);
    assert.equal(p.branch, "main");
    assert.equal(p.userName, "Alice");
    assert.deepEqual(p.remotes, ["origin"]);
    assert.equal(p.dirty, false);
    assert.equal(p.headCommit, git(w.a.dir, "rev-parse", "HEAD"));

    const missing = await probe(join(w.a.dir, "does-not-exist"), w.a.repo.ctx);
    assert.equal(missing.ok, false);
    assert.equal(missing.isGitRepo, false);
  });
});

describe("pull-only sync", () => {
  it("merges peers but does not publish the own ref", async () => {
    const w = await makeWorld();
    await createSession(w.a.repo, { ...base(w, w.a), title: "t" });
    await joinSession(w.b.repo, base(w, w.b));
    put(w.b.dir, "b.txt", "from bob\n");
    await doSync(w, w.b);
    put(w.a.dir, "a.txt", "alice local\n");
    const res = await sync(w.a.repo, { ...base(w, w.a), lamportFloor: 0, lastMerged: {}, maxFileKb: MAX_KB, push: false });
    assert.equal(res.conflicts.length, 0);
    assert.equal(read(w.a.dir, "b.txt"), "from bob\n");
    const remoteHead = git(w.remote, "rev-parse", `refs/shared-worktree/${w.sid}/actors/${AID_A}`);
    assert.notEqual(remoteHead, res.head, "own ref must stay unpublished");
  });
});
