import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { createCheckpoint, listCheckpoints, rewindTo } from "./checkpoints.ts";
import { openRepo, type Repo } from "./repo.ts";

const cleanup: string[] = [];
after(() => {
  for (const d of cleanup) rmSync(d, { recursive: true, force: true });
});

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

async function makeRepo(): Promise<Repo> {
  const dir = mkdtempSync(join(tmpdir(), "sw-cp-"));
  const tempDir = mkdtempSync(join(tmpdir(), "sw-cp-tmp-"));
  cleanup.push(dir, tempDir);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "commit.gpgsign", "false");
  put(dir, "a.txt", "a\n");
  put(dir, "b.txt", "b\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  return openRepo(dir, { tempDir });
}

const opts = (label: string) => ({ threadId: "thr_test1", label, maxFileKb: 1024 });

describe("checkpoints", () => {
  it("numbers checkpoints from 1 and lists them newest first", async () => {
    const repo = await makeRepo();
    const c1 = await createCheckpoint(repo, opts("first"));
    put(repo.root, "a.txt", "two\n");
    put(repo.root, "c.txt", "c\n");
    const c2 = await createCheckpoint(repo, opts("second"));
    assert.equal(c1.index, 1);
    assert.equal(c2.index, 2);
    assert.notEqual(c1.tree, c2.tree);

    const list = await listCheckpoints(repo, "thr_test1");
    assert.deepEqual(
      list.map((c) => [c.index, c.label, c.paths]),
      [[2, "second", 2], [1, "first", 0]],
    );
    assert.equal(list[0]!.commit, c2.commit);
    assert.ok(list[0]!.at > 0);
    assert.deepEqual(await listCheckpoints(repo, "thr_other"), []);
  });

  it("records HEAD as parent and does not touch HEAD, branches or the index", async () => {
    const repo = await makeRepo();
    put(repo.root, "a.txt", "dirty\n");
    const head = git(repo.root, "rev-parse", "HEAD");
    const status = git(repo.root, "status", "--porcelain=v1");
    const cp = await createCheckpoint(repo, opts("x"));
    assert.equal(git(repo.root, "rev-parse", `${cp.commit}^`), head);
    assert.equal(git(repo.root, "rev-parse", "HEAD"), head);
    assert.equal(git(repo.root, "status", "--porcelain=v1"), status);
    const meta = JSON.parse(git(repo.root, "log", "-1", "--format=%B", cp.commit));
    assert.equal(meta.v, 1);
    assert.equal(meta.label, "x");
    assert.equal(meta.threadId, "thr_test1");
    assert.equal(typeof meta.at, "number");
  });

  it("counts the first checkpoint's paths against HEAD", async () => {
    const repo = await makeRepo();
    put(repo.root, "a.txt", "changed\n");
    put(repo.root, "n.txt", "n\n");
    await createCheckpoint(repo, opts("one"));
    const [c1] = await listCheckpoints(repo, "thr_test1");
    assert.equal(c1!.paths, 2);
  });

  it("rewindTo restores content, deletes added files and takes a safety checkpoint", async () => {
    const repo = await makeRepo();
    const cp1 = await createCheckpoint(repo, opts("clean"));
    assert.equal(cp1.index, 1);

    put(repo.root, "a.txt", "edited\n");
    put(repo.root, "added.txt", "added\n");
    rmSync(join(repo.root, "b.txt"));
    const result = await rewindTo(repo, { threadId: "thr_test1", index: 1, maxFileKb: 1024 });

    assert.deepEqual(
      result.paths.map((p) => [p.path, p.status]),
      [["a.txt", "M"], ["added.txt", "D"], ["b.txt", "A"]],
    );
    assert.equal(readFileSync(join(repo.root, "a.txt"), "utf8"), "a\n");
    assert.equal(readFileSync(join(repo.root, "b.txt"), "utf8"), "b\n");
    assert.equal(existsSync(join(repo.root, "added.txt")), false);

    const list = await listCheckpoints(repo, "thr_test1");
    assert.equal(list.length, 2);
    assert.equal(list[0]!.index, 2);
    assert.equal(list[0]!.label, "before rewind to #1");

    // The safety checkpoint holds the pre-rewind state, so rewinding to it brings the edits back.
    await rewindTo(repo, { threadId: "thr_test1", index: 2, maxFileKb: 1024 });
    assert.equal(readFileSync(join(repo.root, "a.txt"), "utf8"), "edited\n");
    assert.equal(readFileSync(join(repo.root, "added.txt"), "utf8"), "added\n");
    assert.equal(existsSync(join(repo.root, "b.txt")), false);
  });

  it("rewindTo rejects a missing checkpoint without creating a safety checkpoint", async () => {
    const repo = await makeRepo();
    await assert.rejects(rewindTo(repo, { threadId: "thr_test1", index: 7, maxFileKb: 1024 }), /not found/);
    assert.deepEqual(await listCheckpoints(repo, "thr_test1"), []);
  });

  it("rejects invalid thread ids", async () => {
    const repo = await makeRepo();
    await assert.rejects(createCheckpoint(repo, { threadId: "../bad", label: "x", maxFileKb: 1 }), /Invalid thread id/);
  });
});
