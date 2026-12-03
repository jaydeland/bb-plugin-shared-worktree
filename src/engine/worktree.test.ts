import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, symlinkSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { openRepo, type Repo } from "./repo.ts";
import { applyTreeDiff, isClean, isSafeRelPath, snapshotTree } from "./worktree.ts";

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

async function makeRepo(files: Record<string, string> = { "a.txt": "a\n", "b.txt": "b\n" }): Promise<Repo> {
  const dir = mkdtempSync(join(tmpdir(), "sw-wt-"));
  const tempDir = mkdtempSync(join(tmpdir(), "sw-wt-tmp-"));
  cleanup.push(dir, tempDir);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "commit.gpgsign", "false");
  put(dir, ".gitignore", "ignored.log\nbuild/\n");
  for (const [p, c] of Object.entries(files)) put(dir, p, c);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  return openRepo(dir, { tempDir });
}

const names = (repo: Repo, tree: string) => git(repo.root, "ls-tree", "-r", "--name-only", tree).split("\n").filter(Boolean);

describe("isSafeRelPath", () => {
  it("accepts plain relative paths", () => {
    assert.equal(isSafeRelPath("a.txt"), true);
    assert.equal(isSafeRelPath("dir/sub/file.ts"), true);
    assert.equal(isSafeRelPath("dir/.gitignore"), true);
  });
  it("rejects absolute, traversal and .git paths", () => {
    for (const p of ["", "/etc/passwd", "../x", "a/../b", "a//b", "./a", ".git/config", "a/.git/hooks/x", ".GIT/x", "a\0b"]) {
      assert.equal(isSafeRelPath(p), false, JSON.stringify(p));
    }
  });
});

describe("isClean", () => {
  it("is true for a clean tree and ignores ignored files", async () => {
    const repo = await makeRepo();
    assert.equal(await isClean(repo), true);
    put(repo.root, "ignored.log", "x");
    put(repo.root, "build/out.js", "x");
    assert.equal(await isClean(repo), true);
  });
  it("is false for untracked or modified files", async () => {
    const repo = await makeRepo();
    put(repo.root, "new.txt", "x");
    assert.equal(await isClean(repo), false);
    rmSync(join(repo.root, "new.txt"));
    assert.equal(await isClean(repo), true);
    put(repo.root, "a.txt", "changed\n");
    assert.equal(await isClean(repo), false);
  });
});

describe("snapshotTree", () => {
  it("captures tracked and untracked files and excludes ignored ones", async () => {
    const repo = await makeRepo();
    put(repo.root, "a.txt", "edited\n");
    put(repo.root, "untracked/n.txt", "n\n");
    put(repo.root, "ignored.log", "x");
    put(repo.root, "build/out.js", "x");
    rmSync(join(repo.root, "b.txt"));
    const head = git(repo.root, "rev-parse", "HEAD");
    const { tree, skippedLarge } = await snapshotTree(repo, { baseCommit: head, indexKey: "t1", maxFileKb: 1024 });
    assert.deepEqual(skippedLarge, []);
    assert.deepEqual(names(repo, tree), [".gitignore", "a.txt", "untracked/n.txt"]);
    assert.equal(git(repo.root, "show", `${tree}:a.txt`), "edited");
  });

  it("skips new and modified files above maxFileKb", async () => {
    const repo = await makeRepo();
    put(repo.root, "big-new.bin", "x".repeat(3 * 1024));
    put(repo.root, "a.txt", "y".repeat(3 * 1024)); // modified, becomes large
    put(repo.root, "small.txt", "ok\n");
    const head = git(repo.root, "rev-parse", "HEAD");
    const { tree, skippedLarge } = await snapshotTree(repo, { baseCommit: head, indexKey: "t2", maxFileKb: 1 });
    assert.deepEqual(skippedLarge, ["a.txt", "big-new.bin"]);
    assert.ok(!names(repo, tree).includes("big-new.bin"));
    assert.equal(git(repo.root, "show", `${tree}:a.txt`), "a"); // base version kept
    assert.equal(git(repo.root, "show", `${tree}:small.txt`), "ok");
  });

  it("does not change git status, HEAD or .git/index", async () => {
    const repo = await makeRepo();
    put(repo.root, "a.txt", "edited\n");
    put(repo.root, "new.txt", "n\n");
    const before = {
      status: git(repo.root, "status", "--porcelain=v1"),
      head: git(repo.root, "rev-parse", "HEAD"),
      index: readFileSync(join(repo.root, ".git", "index")),
      branches: git(repo.root, "for-each-ref"),
    };
    await snapshotTree(repo, { baseCommit: before.head, indexKey: "t3", maxFileKb: 1024 });
    await snapshotTree(repo, { baseCommit: before.head, indexKey: "t3", maxFileKb: 1024 }); // reuse private index
    assert.equal(git(repo.root, "status", "--porcelain=v1"), before.status);
    assert.equal(git(repo.root, "rev-parse", "HEAD"), before.head);
    assert.ok(readFileSync(join(repo.root, ".git", "index")).equals(before.index));
    assert.equal(git(repo.root, "for-each-ref"), before.branches);
  });

  it("tracks later edits and deletions when the private index is reused", async () => {
    const repo = await makeRepo();
    const head = git(repo.root, "rev-parse", "HEAD");
    const first = await snapshotTree(repo, { baseCommit: head, indexKey: "t4", maxFileKb: 1024 });
    put(repo.root, "c.txt", "c\n");
    rmSync(join(repo.root, "a.txt"));
    const second = await snapshotTree(repo, { baseCommit: head, indexKey: "t4", maxFileKb: 1024 });
    assert.notEqual(first.tree, second.tree);
    assert.deepEqual(names(repo, second.tree), [".gitignore", "b.txt", "c.txt"]);
  });
});

describe("applyTreeDiff", () => {
  async function twoStates(repo: Repo) {
    const head = git(repo.root, "rev-parse", "HEAD");
    const a = await snapshotTree(repo, { baseCommit: head, indexKey: "ap", maxFileKb: 1024 });
    put(repo.root, "a.txt", "changed\n");
    rmSync(join(repo.root, "b.txt"));
    put(repo.root, "new.txt", "new\n");
    put(repo.root, "deep/er/f.txt", "deep\n");
    put(repo.root, "run.sh", "#!/bin/sh\n");
    chmodSync(join(repo.root, "run.sh"), 0o755);
    symlinkSync("a.txt", join(repo.root, "link"));
    const b = await snapshotTree(repo, { baseCommit: head, indexKey: "ap", maxFileKb: 1024 });
    return { a: a.tree, b: b.tree };
  }

  it("writes, deletes and keeps modes in both directions", async () => {
    const repo = await makeRepo();
    const { a, b } = await twoStates(repo);

    // Go back to state A.
    const back = await applyTreeDiff(repo, b, a);
    assert.deepEqual(back.raced, []);
    assert.equal(readFileSync(join(repo.root, "a.txt"), "utf8"), "a\n");
    assert.equal(readFileSync(join(repo.root, "b.txt"), "utf8"), "b\n");
    for (const p of ["new.txt", "run.sh", "link", "deep"]) assert.equal(existsSync(join(repo.root, p)), false, p);
    assert.equal(await isClean(repo), true);

    // Forward to state B.
    const fwd = await applyTreeDiff(repo, a, b);
    assert.deepEqual(fwd.raced, []);
    assert.deepEqual(
      fwd.applied.map((s) => [s.path, s.status]),
      [["a.txt", "M"], ["b.txt", "D"], ["deep/er/f.txt", "A"], ["link", "A"], ["new.txt", "A"], ["run.sh", "A"]],
    );
    assert.equal(readFileSync(join(repo.root, "a.txt"), "utf8"), "changed\n");
    assert.equal(existsSync(join(repo.root, "b.txt")), false);
    assert.equal(readFileSync(join(repo.root, "deep/er/f.txt"), "utf8"), "deep\n");
    assert.ok(lstatSync(join(repo.root, "run.sh")).mode & 0o100, "exec bit kept");
    assert.ok(!(lstatSync(join(repo.root, "new.txt")).mode & 0o111), "plain file not executable");
    assert.equal(readlinkSync(join(repo.root, "link")), "a.txt");
    assert.deepEqual(readdirNoTmp(repo.root), ["a.txt", "deep", "link", "new.txt", "run.sh"]);

    // Delete a whole directory and its empty parents.
    const head = git(repo.root, "rev-parse", "HEAD");
    const withDeep = (await snapshotTree(repo, { baseCommit: head, indexKey: "ap2", maxFileKb: 1024 })).tree;
    rmSync(join(repo.root, "deep"), { recursive: true });
    const withoutDeep = (await snapshotTree(repo, { baseCommit: head, indexKey: "ap2", maxFileKb: 1024 })).tree;
    put(repo.root, "deep/er/f.txt", "deep\n");
    const res = await applyTreeDiff(repo, withDeep, withoutDeep);
    assert.deepEqual(res.raced, []);
    assert.equal(existsSync(join(repo.root, "deep")), false);
  });

  it("returns raced with zero writes when a file changed on disk", async () => {
    const repo = await makeRepo();
    const { a, b } = await twoStates(repo);
    await applyTreeDiff(repo, b, a);
    put(repo.root, "a.txt", "user edit\n");
    const res = await applyTreeDiff(repo, a, b);
    assert.deepEqual(res.applied, []);
    assert.deepEqual(res.raced, ["a.txt"]);
    assert.equal(readFileSync(join(repo.root, "a.txt"), "utf8"), "user edit\n");
    assert.equal(existsSync(join(repo.root, "new.txt")), false);
    assert.equal(readFileSync(join(repo.root, "b.txt"), "utf8"), "b\n");
  });

  it("treats a file appearing where fromTree has none as a race", async () => {
    const repo = await makeRepo();
    const { a, b } = await twoStates(repo);
    await applyTreeDiff(repo, b, a);
    put(repo.root, "new.txt", "local new\n");
    const res = await applyTreeDiff(repo, a, b);
    assert.deepEqual(res.raced, ["new.txt"]);
    assert.deepEqual(res.applied, []);
    assert.equal(readFileSync(join(repo.root, "a.txt"), "utf8"), "a\n");
  });

  it("refuses unsafe paths before writing anything", async () => {
    const repo = await makeRepo();
    const head = git(repo.root, "rev-parse", "HEAD");
    const from = git(repo.root, "rev-parse", `${head}^{tree}`);
    const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: repo.root, input: "evil\n", encoding: "utf8" }).trim();
    for (const name of [".git", ".."]) {
      const evil = execFileSync("git", ["mktree"], { cwd: repo.root, input: `100644 blob ${blob}\t${name}\n`, encoding: "utf8" }).trim();
      await assert.rejects(applyTreeDiff(repo, from, evil), /unsafe path/i, name);
    }
    // Nested .git component.
    const sub = execFileSync("git", ["mktree"], { cwd: repo.root, input: `100644 blob ${blob}\thooks\n`, encoding: "utf8" }).trim();
    const nested = execFileSync("git", ["mktree"], { cwd: repo.root, input: `040000 tree ${sub}\t.git\n`, encoding: "utf8" }).trim();
    await assert.rejects(applyTreeDiff(repo, from, nested), /unsafe path/i);
    assert.equal(readFileSync(join(repo.root, "a.txt"), "utf8"), "a\n");
    assert.equal(await isClean(repo), true);
  });

  it("refuses to write through a symlinked parent directory", async () => {
    const repo = await makeRepo();
    const head = git(repo.root, "rev-parse", "HEAD");
    const a = (await snapshotTree(repo, { baseCommit: head, indexKey: "sym", maxFileKb: 1024 })).tree;
    put(repo.root, "d/f.txt", "f\n");
    const b = (await snapshotTree(repo, { baseCommit: head, indexKey: "sym", maxFileKb: 1024 })).tree;
    rmSync(join(repo.root, "d"), { recursive: true });
    const outside = mkdtempSync(join(tmpdir(), "sw-outside-"));
    cleanup.push(outside);
    symlinkSync(outside, join(repo.root, "d"));
    await assert.rejects(applyTreeDiff(repo, a, b), /symlink/i);
    assert.equal(existsSync(join(outside, "f.txt")), false);
  });
});

function readdirNoTmp(root: string): string[] {
  return execFileSync("ls", ["-A", root], { encoding: "utf8" })
    .split("\n")
    .filter((n) => n && n !== ".git" && n !== ".gitignore");
}
