// Work tree access: snapshot the on-disk state as a git tree without touching
// the user's index/HEAD, and apply a tree diff back to disk with a race guard.
import { randomBytes } from "node:crypto";
import { lstat, mkdir, readlink, rename, rmdir, symlink, unlink, writeFile, chmod } from "node:fs/promises";
import { dirname, join } from "node:path";
import { existsSync } from "node:fs";
import type { PathStat } from "../../contract.ts";
import { g, gRaw, readBlobs, rawDiff, diffStats, shortHash, treeOf, type Repo, type RawEntry } from "./repo.ts";

const ZERO_SHA = /^0+$/;
const MODE_LINK = "120000";
const MODE_GITLINK = "160000";

/** Return true when a repo-relative path is safe to write: relative, no "." / ".." / empty / ".git" segment. */
export function isSafeRelPath(p: string): boolean {
  if (!p || p.includes("\0") || p.startsWith("/") || /^[A-Za-z]:/.test(p)) return false;
  for (const seg of p.split("/")) {
    if (seg === "" || seg === "." || seg === "..") return false;
    if (seg.toLowerCase() === ".git") return false;
  }
  return true;
}

/** Return true when `git status --porcelain` reports nothing (ignored files do not count). */
export async function isClean(repo: Repo): Promise<boolean> {
  const out = await g(repo, ["status", "--porcelain", "--untracked-files=normal"], { timeoutMs: 60_000 });
  return out.trim().length === 0;
}

function safeKey(key: string): string {
  return key.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 120);
}

/**
 * Snapshot the work tree (tracked + untracked, minus ignored) into a tree object using a
 * private index file. New or modified files larger than maxFileKb are left out (a modified
 * file keeps its base version). Never touches .git/index, HEAD or any branch.
 */
export async function snapshotTree(
  repo: Repo,
  opts: { baseCommit: string; indexKey: string; maxFileKb: number },
): Promise<{ tree: string; skippedLarge: string[] }> {
  const dir = join(repo.ctx.tempDir, "indexes");
  await mkdir(dir, { recursive: true });
  const indexFile = join(dir, `${shortHash(repo.root)}-${safeKey(opts.indexKey)}`);
  const env = { GIT_INDEX_FILE: indexFile };
  if (!existsSync(indexFile)) {
    await g(repo, ["read-tree", opts.baseCommit], { env });
  }
  await g(repo, ["add", "-A", "--", "."], { env, timeoutMs: 120_000 });
  let tree = await g(repo, ["write-tree"], { env });

  const baseTree = await treeOf(repo, opts.baseCommit);
  const limit = opts.maxFileKb * 1024;
  const changed = (await rawDiff(repo, baseTree, tree)).filter(
    (e) => e.newMode !== "" && !ZERO_SHA.test(e.newSha) && e.newMode !== MODE_GITLINK,
  );
  if (changed.length === 0) return { tree, skippedLarge: [] };

  const sizes = await blobSizes(repo, changed.map((e) => e.newSha));
  const large = changed.filter((e) => (sizes.get(e.newSha) ?? 0) > limit);
  if (large.length === 0) return { tree, skippedLarge: [] };

  // Fix the private index: restore the base entry, or drop the path when it is new.
  const lines: string[] = [];
  for (const e of large) {
    if (e.status === "A" || ZERO_SHA.test(e.oldSha)) lines.push(`0 ${"0".repeat(e.newSha.length)}\t${e.path}`);
    else lines.push(`${e.oldMode} ${e.oldSha}\t${e.path}`);
  }
  await g(repo, ["update-index", "-z", "--index-info"], {
    env,
    input: lines.join("\0") + "\0",
  });
  tree = await g(repo, ["write-tree"], { env });
  return { tree, skippedLarge: large.map((e) => e.path).sort() };
}

async function blobSizes(repo: Repo, shas: readonly string[]): Promise<Map<string, number>> {
  const unique = [...new Set(shas)];
  const r = await gRaw(repo, ["cat-file", "--batch-check=%(objectname) %(objectsize)"], {
    input: unique.join("\n") + "\n",
    timeoutMs: 60_000,
  });
  const out = new Map<string, number>();
  for (const line of r.stdout.toString("utf8").split("\n")) {
    const [sha, size] = line.split(" ");
    if (sha && size && /^\d+$/.test(size)) out.set(sha, Number(size));
  }
  return out;
}

type DiskKind = "missing" | "file" | "link" | "other";

async function diskKind(abs: string): Promise<DiskKind> {
  try {
    const st = await lstat(abs);
    if (st.isSymbolicLink()) return "link";
    if (st.isFile()) return "file";
    return "other";
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "ENOENT" ? "missing" : "other";
  }
}

function kindOfMode(mode: string): DiskKind {
  if (mode === "" || /^0+$/.test(mode)) return "missing";
  if (mode === MODE_LINK) return "link";
  return "file";
}

/** Throw when any existing parent directory of `rel` is a symlink or not a directory. */
async function assertNoSymlinkParent(root: string, rel: string): Promise<void> {
  const segs = rel.split("/");
  let cur = root;
  for (let i = 0; i < segs.length - 1; i++) {
    cur = join(cur, segs[i]!);
    try {
      const st = await lstat(cur);
      if (st.isSymbolicLink()) throw new Error(`Refusing to write through symlinked directory: ${segs.slice(0, i + 1).join("/")}`);
      if (!st.isDirectory()) return; // a file in the way surfaces later as a write error or a race
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
  }
}

/** Hash on-disk files the way `git add` would. Missing entries are not allowed here. */
async function hashFiles(repo: Repo, rels: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const batch = rels.filter((p) => !p.includes("\n"));
  if (batch.length > 0) {
    const r = await gRaw(repo, ["hash-object", "--stdin-paths"], { input: batch.join("\n") + "\n", timeoutMs: 60_000 });
    const shas = r.stdout.toString("utf8").split("\n").filter(Boolean);
    batch.forEach((p, i) => out.set(p, shas[i] ?? ""));
  }
  for (const p of rels) {
    if (!p.includes("\n")) continue;
    out.set(p, await g(repo, ["hash-object", "--", p]));
  }
  return out;
}

async function hashLink(repo: Repo, abs: string): Promise<string> {
  const target = await readlink(abs);
  return g(repo, ["hash-object", "--stdin"], { input: target });
}

/**
 * Apply the changes fromTree -> toTree to the work tree. Race guard: when any affected file no
 * longer matches fromTree on disk, nothing is written and the differing paths come back in `raced`.
 * Throws (before any write) for unsafe paths or a symlinked parent directory.
 */
export async function applyTreeDiff(
  repo: Repo,
  fromTree: string,
  toTree: string,
): Promise<{ applied: PathStat[]; raced: string[] }> {
  const entries = (await rawDiff(repo, fromTree, toTree)).filter(
    (e) => e.oldMode !== MODE_GITLINK && e.newMode !== MODE_GITLINK,
  );
  if (entries.length === 0) return { applied: [], raced: [] };

  for (const e of entries) {
    if (!isSafeRelPath(e.path)) throw new Error(`Refusing unsafe path: ${JSON.stringify(e.path)}`);
  }
  for (const e of entries) await assertNoSymlinkParent(repo.root, e.path);

  // Race guard: on-disk state must equal fromTree for every affected path.
  const raced: string[] = [];
  const toHash: RawEntry[] = [];
  const linkChecks: RawEntry[] = [];
  for (const e of entries) {
    const want = kindOfMode(e.oldMode);
    const have = await diskKind(join(repo.root, e.path));
    if (want !== have) raced.push(e.path);
    else if (want === "file") toHash.push(e);
    else if (want === "link") linkChecks.push(e);
  }
  if (toHash.length > 0) {
    const hashes = await hashFiles(repo, toHash.map((e) => e.path));
    for (const e of toHash) if (hashes.get(e.path) !== e.oldSha) raced.push(e.path);
  }
  for (const e of linkChecks) {
    if ((await hashLink(repo, join(repo.root, e.path))) !== e.oldSha) raced.push(e.path);
  }
  if (raced.length > 0) return { applied: [], raced: raced.sort() };

  // Deletions first (this also clears file/dir transitions), then writes.
  const writes = entries.filter((e) => e.status !== "D");
  for (const e of entries) if (e.status === "D") await removePath(repo.root, e.path);
  const blobs = await readBlobs(repo, writes.map((e) => e.newSha));
  for (const e of writes) {
    const content = blobs.get(e.newSha);
    if (!content) throw new Error(`Missing blob ${e.newSha} for ${e.path}`);
    await writeEntry(repo.root, e, content);
  }

  const touched = new Set(entries.map((e) => e.path));
  const stats = (await diffStats(repo, fromTree, toTree)).filter((s) => touched.has(s.path));
  return { applied: stats, raced: [] };
}

async function removePath(root: string, rel: string): Promise<void> {
  const abs = join(root, rel);
  try {
    await unlink(abs);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  // Remove now-empty parent directories, never the root.
  let dir = dirname(rel);
  while (dir && dir !== ".") {
    try {
      await rmdir(join(root, dir));
    } catch {
      break;
    }
    dir = dirname(dir);
  }
}

async function writeEntry(root: string, e: RawEntry, content: Buffer): Promise<void> {
  const abs = join(root, e.path);
  await mkdir(dirname(abs), { recursive: true });
  const tmp = join(dirname(abs), `.sw-tmp-${randomBytes(6).toString("hex")}`);
  try {
    if (e.newMode === MODE_LINK) {
      await symlink(content.toString("utf8"), tmp);
    } else {
      await writeFile(tmp, content, { mode: 0o666 });
      if (e.newMode === "100755") await chmod(tmp, 0o755);
    }
    await rename(tmp, abs);
  } catch (err) {
    await unlink(tmp).catch(() => undefined);
    throw err;
  }
}
