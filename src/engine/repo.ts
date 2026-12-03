// Repo handle + low-level helpers: identity, commits, ref reads, tree diffs.
import { createHash } from "node:crypto";
import type { BatchMeta, PathStat } from "../../contract.ts";
import { git, runGit, splitNul, type EngineContext, type RunOptions } from "./exec.ts";
import { EMPTY_TREE } from "./refs.ts";
import { formatBatchMessage, parseBatchMessage } from "./meta.ts";

export interface Repo {
  /** Work tree top level. */
  root: string;
  ctx: EngineContext;
}

export interface Identity {
  name: string;
  email: string;
}

/** Resolve the work tree root for a path. Throws if it is not a git work tree. */
export async function openRepo(cwd: string, ctx: EngineContext): Promise<Repo> {
  const r = await runGit(["rev-parse", "--show-toplevel"], {
    cwd,
    signal: ctx.signal,
    okCodes: [0, 128],
  });
  if (r.code !== 0) throw new Error(`Not a git work tree: ${cwd}`);
  const root = r.stdout.toString("utf8").trim();
  if (!root) throw new Error(`Not a git work tree: ${cwd}`);
  return { root, ctx };
}

export function g(repo: Repo, args: readonly string[], opts: Partial<RunOptions> = {}): Promise<string> {
  return git(args, { cwd: repo.root, signal: repo.ctx.signal, ...opts });
}

export function gRaw(repo: Repo, args: readonly string[], opts: Partial<RunOptions> = {}) {
  return runGit(args, { cwd: repo.root, signal: repo.ctx.signal, ...opts });
}

export async function readConfig(repo: Repo, key: string): Promise<string | null> {
  const r = await gRaw(repo, ["config", "--get", key], { okCodes: [0, 1] });
  const v = r.stdout.toString("utf8").trim();
  return r.code === 0 && v ? v : null;
}

/** Commit identity: the worktree's git identity, with fallbacks. */
export async function readIdentity(repo: Repo, actorName: string, actorId: string): Promise<Identity> {
  const name = (await readConfig(repo, "user.name")) ?? actorName;
  const email = (await readConfig(repo, "user.email")) ?? `${actorId}@shared-worktree.invalid`;
  return { name, email };
}

export function identityEnv(id: Identity): Record<string, string> {
  return {
    GIT_AUTHOR_NAME: id.name,
    GIT_AUTHOR_EMAIL: id.email,
    GIT_COMMITTER_NAME: id.name,
    GIT_COMMITTER_EMAIL: id.email,
  };
}

/** Resolve a rev to a sha, or null when it does not exist. */
export async function revParse(repo: Repo, rev: string): Promise<string | null> {
  const r = await gRaw(repo, ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`], { okCodes: [0, 1, 128] });
  const v = r.stdout.toString("utf8").trim();
  return r.code === 0 && v ? v : null;
}

export async function refValue(repo: Repo, ref: string): Promise<string | null> {
  const r = await gRaw(repo, ["rev-parse", "--verify", "--quiet", ref], { okCodes: [0, 1, 128] });
  const v = r.stdout.toString("utf8").trim();
  return r.code === 0 && v ? v : null;
}

export async function treeOf(repo: Repo, commit: string): Promise<string> {
  return g(repo, ["rev-parse", "--verify", `${commit}^{tree}`]);
}

export async function isAncestor(repo: Repo, a: string, b: string): Promise<boolean> {
  const r = await gRaw(repo, ["merge-base", "--is-ancestor", a, b], { okCodes: [0, 1] });
  return r.code === 0;
}

const metaCache = new Map<string, BatchMeta | null>();

/** Read batch metadata from a commit (null for non-batch commits). Commits are immutable, so cache. */
export async function readMeta(repo: Repo, commit: string): Promise<BatchMeta | null> {
  if (metaCache.has(commit)) return metaCache.get(commit) ?? null;
  const msg = await g(repo, ["log", "-1", "--format=%B", commit]);
  const meta = parseBatchMessage(msg);
  if (metaCache.size > 5000) metaCache.clear();
  metaCache.set(commit, meta);
  return meta;
}

/** List commits in `range` args (newest first), parsing metadata. */
export async function logBatches(
  repo: Repo,
  revArgs: readonly string[],
  limit: number,
): Promise<{ commit: string; meta: BatchMeta | null }[]> {
  const out = await gRaw(repo, ["log", "-z", `-n${limit}`, "--format=%H%n%B", ...revArgs, "--"]);
  const res: { commit: string; meta: BatchMeta | null }[] = [];
  for (const rec of splitNul(out.stdout)) {
    const nl = rec.indexOf("\n");
    const commit = (nl < 0 ? rec : rec.slice(0, nl)).trim();
    const meta = parseBatchMessage(nl < 0 ? "" : rec.slice(nl + 1));
    if (!/^[0-9a-f]{40,64}$/.test(commit)) continue;
    metaCache.set(commit, meta);
    res.push({ commit, meta });
  }
  return res;
}

export async function commitTree(
  repo: Repo,
  tree: string,
  parents: readonly string[],
  message: string,
  id: Identity,
): Promise<string> {
  const args = ["commit-tree", tree];
  for (const p of parents) args.push("-p", p);
  return g(repo, args, { input: message, env: identityEnv(id) });
}

export function batchCommit(
  repo: Repo,
  tree: string,
  parents: readonly string[],
  meta: BatchMeta,
  id: Identity,
): Promise<string> {
  return commitTree(repo, tree, parents, formatBatchMessage(meta), id);
}

export async function updateRef(repo: Repo, ref: string, value: string, old?: string | null): Promise<void> {
  const args = ["update-ref", ref, value];
  if (old !== undefined) args.push(old ?? "0".repeat(value.length));
  await g(repo, args);
}

export async function deleteRef(repo: Repo, ref: string): Promise<void> {
  await gRaw(repo, ["update-ref", "-d", ref], { okCodes: [0, 1] });
}

/** Parsed raw diff entry between two trees. */
export interface RawEntry {
  oldMode: string;
  newMode: string;
  oldSha: string;
  newSha: string;
  status: string;
  path: string;
}

export async function rawDiff(repo: Repo, a: string, b: string): Promise<RawEntry[]> {
  const out = await gRaw(repo, ["diff-tree", "-r", "--no-renames", "-z", "--raw", a, b, "--"]);
  const toks = out.stdout.toString("utf8").split("\0");
  const res: RawEntry[] = [];
  for (let i = 0; i < toks.length; ) {
    const head = toks[i++];
    if (!head || !head.startsWith(":")) continue;
    const [oldMode, newMode, oldSha, newSha, status] = head.slice(1).split(" ");
    const path = toks[i++];
    if (path === undefined) break;
    res.push({
      oldMode: oldMode ?? "",
      newMode: newMode ?? "",
      oldSha: oldSha ?? "",
      newSha: newSha ?? "",
      status: (status ?? "M").charAt(0),
      path,
    });
  }
  return res;
}

/** Per-path stats (status, +/-) between two trees. */
export async function diffStats(repo: Repo, a: string | null, b: string): Promise<PathStat[]> {
  const from = a ?? EMPTY_TREE;
  const ns = await gRaw(repo, ["diff-tree", "-r", "--no-renames", "-z", "--name-status", from, b, "--"]);
  const nt = ns.stdout.toString("utf8").split("\0");
  const status = new Map<string, PathStat["status"]>();
  for (let i = 0; i + 1 < nt.length; i += 2) {
    const s = nt[i]!.charAt(0);
    const p = nt[i + 1]!;
    status.set(p, s === "A" || s === "D" || s === "T" ? s : "M");
  }
  const nm = await gRaw(repo, ["diff-tree", "-r", "--no-renames", "-z", "--numstat", from, b, "--"]);
  const counts = new Map<string, { added: number; removed: number }>();
  for (const rec of nm.stdout.toString("utf8").split("\0")) {
    if (!rec) continue;
    const m = /^(-|\d+)\t(-|\d+)\t([\s\S]+)$/.exec(rec);
    if (!m) continue;
    counts.set(m[3]!, { added: m[1] === "-" ? 0 : Number(m[1]), removed: m[2] === "-" ? 0 : Number(m[2]) });
  }
  const res: PathStat[] = [];
  for (const [path, st] of status) {
    const c = counts.get(path) ?? { added: 0, removed: 0 };
    res.push({ path, status: st, added: c.added, removed: c.removed });
  }
  return res.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
}

/** Read blob contents for many shas in one process. */
export async function readBlobs(repo: Repo, shas: readonly string[]): Promise<Map<string, Buffer>> {
  const unique = [...new Set(shas)];
  const out = new Map<string, Buffer>();
  if (unique.length === 0) return out;
  const r = await gRaw(repo, ["cat-file", "--batch"], {
    input: unique.join("\n") + "\n",
    timeoutMs: 60_000,
  });
  const buf = r.stdout;
  let pos = 0;
  while (pos < buf.length) {
    const nl = buf.indexOf(0x0a, pos);
    if (nl < 0) break;
    const header = buf.subarray(pos, nl).toString("utf8").split(" ");
    if (header[1] === "missing") throw new Error(`Missing object ${header[0]}`);
    const size = Number(header[2]);
    out.set(header[0]!, Buffer.from(buf.subarray(nl + 1, nl + 1 + size)));
    pos = nl + 1 + size + 1;
  }
  return out;
}

export function shortHash(s: string): string {
  return createHash("sha1").update(s).digest("hex").slice(0, 16);
}
