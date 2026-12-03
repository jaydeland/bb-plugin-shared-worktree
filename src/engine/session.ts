// Session sync engine: share a git work tree live between users through hidden refs on a
// shared remote. Each actor owns one ref (a chain of snapshot/merge commits). Sync fetches the
// peers' refs, merges their trees into the local work tree and pushes the own ref.
// Never touches the user's HEAD, branches or .git/index.
import { randomBytes } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  ACTOR_ID_RE,
  type BatchKind,
  type BatchMeta,
  type Conflict,
  type HostInput,
  type HostOutput,
  type MergedBatch,
  type PathStat,
  type PeerHead,
  type SkippedPeer,
} from "../../contract.ts";
import { NET_TIMEOUT_MS, git, type EngineContext } from "./exec.ts";
import {
  DEFAULT_MAX_FILE_KB,
  EMPTY_TREE,
  actorRef,
  assertActorId,
  assertRemote,
  assertSessionId,
  assertThreadId,
  fetchRefspec,
  metaRef,
  remoteActorPrefix,
  remoteActorRef,
  remoteMetaRef,
} from "./refs.ts";
import {
  batchCommit,
  commitTree,
  deleteRef,
  diffStats,
  g,
  gRaw,
  isAncestor,
  logBatches,
  openRepo,
  readConfig,
  readIdentity,
  readMeta,
  refValue,
  revParse,
  treeOf,
  updateRef,
  type Identity,
  type Repo,
} from "./repo.ts";
import { applyTreeDiff, isClean, snapshotTree } from "./worktree.ts";

const MAX_MERGED = 200;
const HEX_RE = /^[0-9a-f]{40,64}$/;
const MIN_GIT: [number, number] = [2, 38]; // `git merge-tree --write-tree`

type Resolutions = Record<string, "ours" | "theirs">;

interface ActorInput {
  cwd: string;
  remote: string;
  sessionId: string;
  actorId: string;
  actorName: string;
  threadId: string;
}

interface Env {
  repo: Repo;
  remote: string;
  sid: string;
  aid: string;
  actorName: string;
  threadId: string;
  id: Identity;
}

/** The own chain while an operation runs: current head, its tree and lamport. */
interface State {
  head: string;
  tree: string;
  lamport: number;
}

interface Collected {
  merged: MergedBatch[];
  conflicts: Conflict[];
  skipped: SkippedPeer[];
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

async function makeEnv(repo: Repo, input: Omit<ActorInput, "cwd">): Promise<Env> {
  assertRemote(input.remote);
  assertSessionId(input.sessionId);
  assertActorId(input.actorId);
  assertThreadId(input.threadId);
  const id = await readIdentity(repo, input.actorName, input.actorId);
  return {
    repo,
    remote: input.remote,
    sid: input.sessionId,
    aid: input.actorId,
    actorName: input.actorName,
    threadId: input.threadId,
    id,
  };
}

const ownRef = (env: Env) => actorRef(env.sid, env.aid);
const indexKey = (env: Env) => `s-${env.sid}-${env.aid}`;

function batchMeta(
  env: Env,
  kind: BatchKind,
  lamport: number,
  turn: string | null,
  paths: PathStat[],
): BatchMeta {
  return {
    v: 1,
    sessionId: env.sid,
    actorId: env.aid,
    actorName: env.actorName,
    lamport,
    kind,
    threadId: env.threadId,
    turn,
    paths,
    at: Date.now(),
  };
}

/** Set a ref without an old-value check. Safe because one writer owns each ref (under the host lock). */
function setRef(env: Env, ref: string, value: string): Promise<void> {
  return updateRef(env.repo, ref, value);
}

// ---------------------------------------------------------------------------
// Remote I/O
// ---------------------------------------------------------------------------

async function fetchSession(env: Env): Promise<void> {
  await g(
    env.repo,
    [
      "fetch",
      "--quiet",
      "--no-tags",
      "--no-write-fetch-head",
      "--no-recurse-submodules",
      "--prune",
      env.remote,
      fetchRefspec(env.sid),
    ],
    { timeoutMs: NET_TIMEOUT_MS },
  );
}

/** Push refspecs with force. Returns an error message, or null on success. */
async function pushSpecs(env: Env, specs: string[]): Promise<string | null> {
  try {
    const r = await gRaw(env.repo, ["push", "--no-verify", "--quiet", env.remote, ...specs], {
      okCodes: [0, 1, 128],
      timeoutMs: NET_TIMEOUT_MS,
    });
    if (r.code === 0) return null;
    return r.stderr.trim() || `git push exited with code ${r.code}`;
  } catch (e) {
    return errMsg(e);
  }
}

/** Push the own ref when it differs from the remote-tracking copy. */
async function pushOwn(env: Env, head: string): Promise<string | null> {
  const tracked = await refValue(env.repo, remoteActorRef(env.sid, env.aid));
  if (tracked === head) return null;
  const ref = ownRef(env);
  const err = await pushSpecs(env, [`+${ref}:${ref}`]);
  if (err) return err;
  await setRef(env, remoteActorRef(env.sid, env.aid), head);
  return null;
}

// ---------------------------------------------------------------------------
// Own chain
// ---------------------------------------------------------------------------

/** Own head from the local ref, or from the remote-tracking copy (adopted into the local ref). */
async function ownHeadOf(env: Env): Promise<string | null> {
  const local = await refValue(env.repo, ownRef(env));
  if (local) return local;
  const tracked = await refValue(env.repo, remoteActorRef(env.sid, env.aid));
  if (!tracked) return null;
  await setRef(env, ownRef(env), tracked);
  return tracked;
}

async function stateOf(env: Env, head: string): Promise<State> {
  const meta = await readMeta(env.repo, head);
  return { head, tree: await treeOf(env.repo, head), lamport: meta?.lamport ?? 0 };
}

/** Snapshot the work tree onto the own chain. No-op when the tree equals the own head's tree. */
async function takeSnapshot(
  env: Env,
  opts: { kind: BatchKind; turn: string | null; lamportFloor: number; maxFileKb: number },
): Promise<State & { changed: boolean; paths: PathStat[] }> {
  const own = await ownHeadOf(env);
  if (!own) throw new Error("Not part of this session: no local actor ref. Join the session first.");
  const st = await stateOf(env, own);
  const { tree } = await snapshotTree(env.repo, {
    baseCommit: own,
    indexKey: indexKey(env),
    maxFileKb: opts.maxFileKb,
  });
  if (tree === st.tree) return { ...st, changed: false, paths: [] };
  const lamport = Math.max(opts.lamportFloor, st.lamport) + 1;
  const paths = await diffStats(env.repo, st.tree, tree);
  const head = await batchCommit(
    env.repo,
    tree,
    [own],
    batchMeta(env, opts.kind, lamport, opts.turn, paths),
    env.id,
  );
  await setRef(env, ownRef(env), head);
  return { head, tree, lamport, changed: true, paths };
}

// ---------------------------------------------------------------------------
// Peers
// ---------------------------------------------------------------------------

async function readPeers(env: Env): Promise<{ peers: PeerHead[]; bad: SkippedPeer[] }> {
  const prefix = remoteActorPrefix(env.sid);
  const out = await g(env.repo, ["for-each-ref", "--format=%(objectname) %(refname)", prefix]);
  const peers: PeerHead[] = [];
  const bad: SkippedPeer[] = [];
  for (const line of out.split("\n")) {
    const sp = line.indexOf(" ");
    if (sp < 0) continue;
    const commit = line.slice(0, sp);
    const actorId = line.slice(sp + 1 + prefix.length);
    if (!ACTOR_ID_RE.test(actorId) || actorId === env.aid) continue;
    try {
      const log = await logBatches(env.repo, [commit], 50);
      const headMeta = log[0]?.meta ?? null;
      const authored = log.find((l) => l.meta?.actorId === actorId)?.meta ?? null;
      peers.push({
        actorId,
        actorName: authored?.actorName ?? headMeta?.actorName ?? actorId,
        commit,
        lamport: headMeta?.lamport ?? authored?.lamport ?? 0,
        kind: authored?.kind ?? headMeta?.kind ?? "human",
        at: authored?.at ?? headMeta?.at ?? 0,
      });
    } catch (e) {
      bad.push({ actorId, reason: `invalid peer ref: ${errMsg(e)}` });
    }
  }
  peers.sort((a, b) => (a.actorId < b.actorId ? -1 : a.actorId > b.actorId ? 1 : 0));
  return { peers, bad };
}

/** Batches in `theirs` that the own chain (`oursHead`) and the last merged commit do not contain. */
async function collectMerged(
  env: Env,
  theirs: string,
  oursHead: string,
  lastMerged: string | undefined,
): Promise<MergedBatch[]> {
  const rev = [theirs, `^${oursHead}`];
  if (lastMerged && HEX_RE.test(lastMerged) && (await revParse(env.repo, lastMerged))) {
    rev.push(`^${lastMerged}`);
  }
  const log = await logBatches(env.repo, rev, MAX_MERGED);
  const out: MergedBatch[] = [];
  for (const { commit, meta } of log) {
    if (!meta) continue;
    out.push({
      actorId: meta.actorId,
      actorName: meta.actorName,
      commit,
      kind: meta.kind,
      turn: meta.turn,
      lamport: meta.lamport,
      at: meta.at,
      paths: meta.paths,
    });
  }
  return out.reverse(); // oldest first
}

// ---------------------------------------------------------------------------
// Merge
// ---------------------------------------------------------------------------

interface MergeTreeResult {
  tree: string;
  conflicts: string[];
}

async function mergeTree(env: Env, ours: string, theirs: string): Promise<MergeTreeResult> {
  const r = await gRaw(
    env.repo,
    ["merge-tree", "-z", "--write-tree", "--name-only", "--no-messages", ours, theirs],
    { okCodes: [0, 1] },
  );
  const toks = r.stdout.toString("utf8").split("\0").filter((t) => t.length > 0);
  const tree = toks[0];
  if (!tree || !HEX_RE.test(tree)) throw new Error(`git merge-tree failed: ${r.stderr.trim() || "no tree"}`);
  return { tree, conflicts: r.code === 0 ? [] : [...new Set(toks.slice(1))] };
}

async function lsEntry(repo: Repo, commit: string, path: string): Promise<{ mode: string; sha: string } | null> {
  const r = await gRaw(repo, ["ls-tree", "-z", "--full-tree", commit, "--", path]);
  const rec = r.stdout.toString("utf8").split("\0")[0] ?? "";
  const m = /^(\d+) \w+ ([0-9a-f]+)\t([\s\S]*)$/.exec(rec);
  return m && m[3] === path ? { mode: m[1]!, sha: m[2]! } : null;
}

/**
 * Merge `theirs` into `ours`. Clean paths come from the 3-way merge; each conflicted path takes
 * the chosen side's entry (or is removed when that side has no such file).
 */
async function mergeWithResolution(
  env: Env,
  ours: string,
  theirs: string,
  merge: MergeTreeResult,
  resolutions: Resolutions,
): Promise<string> {
  const missing = merge.conflicts.filter((p) => resolutions[p] !== "ours" && resolutions[p] !== "theirs");
  if (missing.length > 0) throw new Error(`Missing resolution for: ${missing.join(", ")}`);
  const dir = join(env.repo.ctx.tempDir, "indexes");
  await mkdir(dir, { recursive: true });
  const indexFile = join(dir, `merge-${randomBytes(6).toString("hex")}`);
  const opts = { env: { GIT_INDEX_FILE: indexFile } };
  const zero = "0".repeat(merge.tree.length);
  try {
    await g(env.repo, ["read-tree", merge.tree], opts);
    const lines: string[] = [];
    for (const path of merge.conflicts) {
      const entry = await lsEntry(env.repo, resolutions[path] === "ours" ? ours : theirs, path);
      lines.push(entry ? `${entry.mode} ${entry.sha}\t${path}` : `0 ${zero}\t${path}`);
    }
    await g(env.repo, ["update-index", "-z", "--index-info"], { ...opts, input: lines.join("\0") + "\0" });
    return await g(env.repo, ["write-tree"], opts);
  } finally {
    await rm(indexFile, { force: true });
  }
}

type Outcome =
  | { status: "ok" }
  | { status: "conflict"; paths: string[] }
  | { status: "raced"; paths: string[] };

/** Incorporate one peer head into the own chain. Mutates `st` and the own ref on success. */
async function integratePeer(
  env: Env,
  st: State,
  peer: PeerHead,
  opts: { lamportFloor: number; resolutions: Resolutions | null },
): Promise<Outcome> {
  const { repo } = env;
  const theirs = peer.commit;
  if (theirs === st.head || (await isAncestor(repo, theirs, st.head))) return { status: "ok" };
  const theirsTree = await treeOf(repo, theirs);

  // Fast-forward: the peer already contains the own head.
  if (await isAncestor(repo, st.head, theirs)) {
    const r = await applyTreeDiff(repo, st.tree, theirsTree);
    if (r.raced.length > 0) return { status: "raced", paths: r.raced };
    await setRef(env, ownRef(env), theirs);
    st.head = theirs;
    st.tree = theirsTree;
    st.lamport = peer.lamport;
    return { status: "ok" };
  }

  const merge = await mergeTree(env, st.head, theirs);
  let resultTree = merge.tree;
  if (merge.conflicts.length > 0) {
    if (!opts.resolutions) return { status: "conflict", paths: merge.conflicts };
    resultTree = await mergeWithResolution(env, st.head, theirs, merge, opts.resolutions);
  }

  if (resultTree === st.tree && !opts.resolutions) {
    // The peer adds nothing to the local tree. When the trees are identical, exactly one side
    // (the smaller actor id) records the join so that the commits converge without ping-pong.
    // Otherwise the peer records the merge and the own chain fast-forwards later.
    if (theirsTree !== st.tree || !(env.aid < peer.actorId)) return { status: "ok" };
  }

  const r = await applyTreeDiff(repo, st.tree, resultTree);
  if (r.raced.length > 0) return { status: "raced", paths: r.raced };
  const lamport = Math.max(opts.lamportFloor, st.lamport, peer.lamport) + 1;
  const paths = await diffStats(repo, st.tree, resultTree);
  const head = await batchCommit(
    repo,
    resultTree,
    [st.head, theirs],
    batchMeta(env, "merge", lamport, null, paths),
    env.id,
  );
  await setRef(env, ownRef(env), head);
  st.head = head;
  st.tree = resultTree;
  st.lamport = lamport;
  return { status: "ok" };
}

/** Integrate peers in actor-id order, collecting merged batches, conflicts and skipped peers. */
async function integrate(
  env: Env,
  st: State,
  peers: readonly PeerHead[],
  opts: {
    lamportFloor: number;
    lastMerged: Record<string, string>;
    only?: string;
    resolutions?: Resolutions;
  },
): Promise<Collected> {
  const out: Collected = { merged: [], conflicts: [], skipped: [] };
  for (const peer of peers) {
    if (opts.only && peer.actorId !== opts.only) continue;
    const last = opts.lastMerged[peer.actorId];
    if (!opts.resolutions && last === peer.commit) continue;
    const before = st.head;
    try {
      const o = await integratePeer(env, st, peer, {
        lamportFloor: opts.lamportFloor,
        resolutions: opts.resolutions ?? null,
      });
      if (o.status === "conflict") {
        out.conflicts.push({
          peerActorId: peer.actorId,
          peerActorName: peer.actorName,
          paths: o.paths,
          theirs: peer.commit,
        });
      } else if (o.status === "raced") {
        out.skipped.push({ actorId: peer.actorId, reason: "local edits in progress" });
      } else {
        out.merged.push(...(await collectMerged(env, peer.commit, before, last)));
      }
    } catch (e) {
      if (opts.resolutions) throw e; // an explicit resolve call reports its error to the caller
      out.skipped.push({ actorId: peer.actorId, reason: errMsg(e) });
    }
  }
  if (out.merged.length > MAX_MERGED) out.merged = out.merged.slice(-MAX_MERGED);
  return out;
}

// ---------------------------------------------------------------------------
// RPC methods
// ---------------------------------------------------------------------------

/** Create a session: write the meta ref and the creator's first batch, then push both. */
export async function createSession(
  repo: Repo,
  input: HostInput<"createSession">,
): Promise<HostOutput<"createSession">> {
  const env = await makeEnv(repo, input);
  const base = await revParse(repo, "HEAD");
  if (!base) throw new Error("The repository has no commits yet. Make a commit before sharing the work tree.");
  if (await refValue(repo, metaRef(env.sid))) throw new Error(`Session ${env.sid} already exists locally.`);

  const metaMessage = JSON.stringify({
    v: 1,
    sessionId: env.sid,
    baseCommit: base,
    createdBy: env.aid,
    createdAt: Date.now(),
    title: input.title,
  });
  const metaCommit = await commitTree(repo, EMPTY_TREE, [base], metaMessage + "\n", env.id);
  const { tree } = await snapshotTree(repo, {
    baseCommit: base,
    indexKey: indexKey(env),
    maxFileKb: DEFAULT_MAX_FILE_KB,
  });
  const paths = await diffStats(repo, await treeOf(repo, base), tree);
  const head = await batchCommit(repo, tree, [base], batchMeta(env, "join", 1, null, paths), env.id);

  await setRef(env, metaRef(env.sid), metaCommit);
  await setRef(env, ownRef(env), head);
  const err = await pushSpecs(env, [
    `+${metaRef(env.sid)}:${metaRef(env.sid)}`,
    `+${ownRef(env)}:${ownRef(env)}`,
  ]);
  if (err) {
    await deleteRef(repo, ownRef(env));
    await deleteRef(repo, metaRef(env.sid));
    throw new Error(`Push to ${env.remote} failed: ${err}`);
  }
  await setRef(env, remoteMetaRef(env.sid), metaCommit);
  await setRef(env, remoteActorRef(env.sid, env.aid), head);
  return { sessionId: env.sid, baseCommit: base, head };
}

/** Join a session: the work tree must be clean. Merges every peer head, then records a join batch. */
export async function joinSession(
  repo: Repo,
  input: HostInput<"joinSession">,
): Promise<HostOutput<"joinSession">> {
  const env = await makeEnv(repo, input);
  await fetchSession(env);
  const metaCommit = await refValue(repo, remoteMetaRef(env.sid));
  if (!metaCommit) throw new Error(`Session ${env.sid} was not found on remote ${env.remote}.`);
  const baseCommit = await readBaseCommit(repo, metaCommit);
  await setRef(env, metaRef(env.sid), metaCommit);

  const existing = await ownHeadOf(env);
  if (existing) {
    const { peers } = await readPeers(env);
    return { baseCommit, head: existing, peers };
  }
  if (!(await isClean(repo))) {
    throw new Error("The work tree has uncommitted changes. Commit or stash them before joining a shared work tree.");
  }
  const head0 = await revParse(repo, "HEAD");
  if (!head0) throw new Error("The repository has no commits yet.");
  const st = await stateOf(env, head0);
  const { peers } = await readPeers(env);
  const res = await integrate(env, st, peers, { lamportFloor: 0, lastMerged: {} });
  if (res.conflicts.length > 0) {
    const c = res.conflicts[0]!;
    throw new Error(`Joining conflicts with the local HEAD in: ${c.paths.join(", ")}`);
  }
  if (res.skipped.length > 0) {
    const s = res.skipped[0]!;
    throw new Error(`Could not join: peer ${s.actorId} skipped (${s.reason}).`);
  }
  const lamport = st.lamport + 1;
  const head = await batchCommit(
    repo,
    st.tree,
    [st.head],
    batchMeta(env, "join", lamport, null, []),
    env.id,
  );
  await setRef(env, ownRef(env), head);
  await pushOwn(env, head); // a failed push is retried and reported by the next sync
  return { baseCommit, head, peers };
}

async function readBaseCommit(repo: Repo, metaCommit: string): Promise<string> {
  const msg = await g(repo, ["log", "-1", "--format=%B", metaCommit]);
  let base: string | null = null;
  try {
    const v = (JSON.parse(msg) as { baseCommit?: unknown }).baseCommit;
    if (typeof v === "string" && HEX_RE.test(v)) base = v;
  } catch {
    // fall through to the parent commit
  }
  base ??= await revParse(repo, `${metaCommit}^`);
  if (!base || !(await revParse(repo, base))) {
    throw new Error("The session base commit is not available locally. Fetch the repository and retry.");
  }
  return base;
}

/** Snapshot the work tree onto the own chain and optionally push the own ref. */
export async function snapshot(
  repo: Repo,
  input: HostInput<"snapshot">,
): Promise<HostOutput<"snapshot">> {
  const env = await makeEnv(repo, input);
  const s = await takeSnapshot(env, {
    kind: input.kind,
    turn: input.turn,
    lamportFloor: input.lamportFloor,
    maxFileKb: input.maxFileKb,
  });
  if (input.push) {
    const err = await pushOwn(env, s.head);
    if (err) throw new Error(`Push to ${env.remote} failed: ${err}`);
  }
  return { changed: s.changed, head: s.head, lamport: s.lamport, paths: s.paths };
}

/** Snapshot, fetch, merge every changed peer into the work tree and push the own ref. */
export async function sync(repo: Repo, input: HostInput<"sync">): Promise<HostOutput<"sync">> {
  const env = await makeEnv(repo, input);
  const st = await takeSnapshot(env, {
    kind: input.kind ?? "human",
    turn: input.turn ?? null,
    lamportFloor: input.lamportFloor,
    maxFileKb: input.maxFileKb,
  });
  const skipped: SkippedPeer[] = [];
  try {
    await fetchSession(env);
  } catch (e) {
    skipped.push({ actorId: env.aid, reason: `fetch failed: ${errMsg(e)}` });
  }
  const { peers, bad } = await readPeers(env);
  skipped.push(...bad);
  const res = await integrate(env, st, peers, {
    lamportFloor: input.lamportFloor,
    lastMerged: input.lastMerged,
  });
  skipped.push(...res.skipped);
  const pushErr = input.push === false ? null : await pushOwn(env, st.head);
  if (pushErr) skipped.push({ actorId: env.aid, reason: `push failed: ${pushErr}` });
  return {
    fetchedPeers: peers,
    merged: res.merged,
    conflicts: res.conflicts,
    skipped,
    head: st.head,
    lamport: Math.max(st.lamport, input.lamportFloor),
  };
}

/** Resolve the conflicts with one peer (keep ours or take theirs per path) and record the merge. */
export async function resolveConflict(
  repo: Repo,
  input: HostInput<"resolveConflict">,
): Promise<HostOutput<"resolveConflict">> {
  const env = await makeEnv(repo, input);
  const st = await takeSnapshot(env, {
    kind: "human",
    turn: null,
    lamportFloor: input.lamportFloor,
    maxFileKb: input.maxFileKb,
  });
  await fetchSession(env);
  const { peers, bad } = await readPeers(env);
  if (!peers.some((p) => p.actorId === input.peerActorId)) {
    throw new Error(`Peer ${input.peerActorId} has no head in session ${env.sid}.`);
  }
  const skipped: SkippedPeer[] = [...bad];
  const res = await integrate(env, st, peers, {
    lamportFloor: input.lamportFloor,
    lastMerged: {},
    only: input.peerActorId,
    resolutions: input.resolutions,
  });
  skipped.push(...res.skipped);
  const pushErr = await pushOwn(env, st.head);
  if (pushErr) skipped.push({ actorId: env.aid, reason: `push failed: ${pushErr}` });
  return {
    fetchedPeers: peers,
    merged: res.merged,
    conflicts: res.conflicts,
    skipped,
    head: st.head,
    lamport: Math.max(st.lamport, input.lamportFloor),
  };
}

/** Delete the own local ref (and the remote ref when asked). */
export async function leaveSession(
  repo: Repo,
  input: HostInput<"leaveSession">,
): Promise<HostOutput<"leaveSession">> {
  assertRemote(input.remote);
  assertSessionId(input.sessionId);
  assertActorId(input.actorId);
  const ref = actorRef(input.sessionId, input.actorId);
  await deleteRef(repo, ref);
  await deleteRef(repo, remoteActorRef(input.sessionId, input.actorId));
  if (!input.deleteRemoteRef) return { ok: true };
  const r = await gRaw(repo, ["push", "--no-verify", "--quiet", input.remote, `:${ref}`], {
    okCodes: [0, 1, 128],
    timeoutMs: NET_TIMEOUT_MS,
  });
  return { ok: r.code === 0 || /does not exist/i.test(r.stderr) };
}

/** Report whether `cwd` can host a shared work tree. Never throws. */
export async function probe(cwd: string, ctx: EngineContext): Promise<HostOutput<"probe">> {
  const out: HostOutput<"probe"> = {
    ok: false,
    isGitRepo: false,
    gitVersion: null,
    topLevel: null,
    headCommit: null,
    branch: null,
    remotes: [],
    userName: null,
    userEmail: null,
    dirty: false,
  };
  let versionOk = false;
  try {
    const v = await git(["--version"], { cwd: ctx.tempDir, signal: ctx.signal });
    const m = /git version ((\d+)\.(\d+)(?:\.\d+)?)/.exec(v);
    if (m) {
      out.gitVersion = m[1]!;
      const [maj, min] = [Number(m[2]), Number(m[3])];
      versionOk = maj > MIN_GIT[0] || (maj === MIN_GIT[0] && min >= MIN_GIT[1]);
    }
  } catch {
    return out;
  }
  let repo: Repo;
  try {
    repo = await openRepo(cwd, ctx);
  } catch {
    return out;
  }
  out.isGitRepo = true;
  out.topLevel = repo.root;
  out.headCommit = await revParse(repo, "HEAD");
  const branch = await gRaw(repo, ["symbolic-ref", "--short", "-q", "HEAD"], { okCodes: [0, 1] });
  out.branch = branch.code === 0 ? branch.stdout.toString("utf8").trim() || null : null;
  out.remotes = (await g(repo, ["remote"])).split("\n").filter(Boolean);
  out.userName = await readConfig(repo, "user.name");
  out.userEmail = await readConfig(repo, "user.email");
  out.dirty = !(await isClean(repo));
  out.ok = versionOk && out.headCommit !== null;
  return out;
}
