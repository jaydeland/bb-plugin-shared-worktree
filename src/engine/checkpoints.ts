// Local checkpoints: snapshots of the work tree stored under refs/shared-worktree-local/checkpoints/<thread>/<n>.
import type { PathStat } from "../../contract.ts";
import { checkpointPrefix, checkpointRef, assertThreadId } from "./refs.ts";
import { commitTree, g, rawDiff, readIdentity, revParse, treeOf, updateRef, refValue, type Repo } from "./repo.ts";
import { applyTreeDiff, snapshotTree } from "./worktree.ts";

const LIST_CAP = 100;
const FIELD_SEP = "\u001f";

interface CheckpointRow {
  index: number;
  commit: string;
  tree: string;
  parent: string;
  label: string;
  at: number;
}

async function readRows(repo: Repo, threadId: string): Promise<CheckpointRow[]> {
  const prefix = checkpointPrefix(threadId);
  const fmt = ["%(refname)", "%(objectname)", "%(tree)", "%(parent)", "%(contents:subject)"].join(FIELD_SEP);
  const out = await g(repo, ["for-each-ref", `--format=${fmt}`, prefix]);
  const rows: CheckpointRow[] = [];
  for (const line of out.split("\n")) {
    if (!line) continue;
    const [ref = "", commit = "", tree = "", parent = "", subject = ""] = line.split(FIELD_SEP);
    const tail = ref.slice(prefix.length);
    if (!/^[1-9]\d*$/.test(tail)) continue;
    let label = "";
    let at = 0;
    try {
      const meta = JSON.parse(subject) as { label?: unknown; at?: unknown };
      if (typeof meta.label === "string") label = meta.label;
      if (typeof meta.at === "number") at = meta.at;
    } catch {
      // Not a checkpoint message; keep defaults.
    }
    rows.push({ index: Number(tail), commit, tree, parent: parent.split(" ")[0] ?? "", label, at });
  }
  return rows.sort((a, b) => a.index - b.index);
}

/** Snapshot the work tree against HEAD and store it as the next numbered checkpoint (from 1). */
export async function createCheckpoint(
  repo: Repo,
  opts: { threadId: string; label: string; maxFileKb: number },
): Promise<{ commit: string; tree: string; index: number }> {
  assertThreadId(opts.threadId);
  const head = await revParse(repo, "HEAD");
  if (!head) throw new Error("Cannot checkpoint a repository without commits");
  const { tree } = await snapshotTree(repo, {
    baseCommit: head,
    indexKey: `cp-${opts.threadId}`,
    maxFileKb: opts.maxFileKb,
  });
  const id = await readIdentity(repo, "Shared Worktree", "checkpoint");
  const message = JSON.stringify({ v: 1, label: opts.label, at: Date.now(), threadId: opts.threadId });
  const commit = await commitTree(repo, tree, [head], message, id);

  // Create-only update-ref; retry with the next number if another writer took ours.
  for (let attempt = 0; attempt < 5; attempt++) {
    const rows = await readRows(repo, opts.threadId);
    const index = (rows.length ? rows[rows.length - 1]!.index : 0) + 1;
    try {
      await updateRef(repo, checkpointRef(opts.threadId, index), commit, null);
      return { commit, tree, index };
    } catch (err) {
      if (attempt === 4) throw err;
    }
  }
  throw new Error("Unreachable");
}

/**
 * List checkpoints, newest first (cap 100). `paths` counts the paths that differ from the previous
 * checkpoint, or from the HEAD commit the first checkpoint was taken on.
 */
export async function listCheckpoints(
  repo: Repo,
  threadId: string,
): Promise<{ index: number; commit: string; label: string; at: number; paths: number }[]> {
  assertThreadId(threadId);
  const rows = await readRows(repo, threadId);
  const result: { index: number; commit: string; label: string; at: number; paths: number }[] = [];
  for (let i = rows.length - 1; i >= 0 && result.length < LIST_CAP; i--) {
    const row = rows[i]!;
    const prevTree = i > 0 ? rows[i - 1]!.tree : row.parent ? await treeOf(repo, row.parent) : null;
    const paths = prevTree ? (await rawDiff(repo, prevTree, row.tree)).length : 0;
    result.push({ index: row.index, commit: row.commit, label: row.label, at: row.at, paths });
  }
  return result;
}

/** Restore the work tree to a checkpoint. A safety checkpoint of the current state comes first. */
export async function rewindTo(
  repo: Repo,
  opts: { threadId: string; index: number; maxFileKb: number },
): Promise<{ paths: PathStat[] }> {
  assertThreadId(opts.threadId);
  if (!Number.isInteger(opts.index) || opts.index < 1) throw new Error(`Invalid checkpoint index: ${opts.index}`);
  const target = await refValue(repo, checkpointRef(opts.threadId, opts.index));
  if (!target) throw new Error(`Checkpoint #${opts.index} not found`);
  const targetTree = await treeOf(repo, target);
  const safety = await createCheckpoint(repo, {
    threadId: opts.threadId,
    label: `before rewind to #${opts.index}`,
    maxFileKb: opts.maxFileKb,
  });
  const { applied, raced } = await applyTreeDiff(repo, safety.tree, targetTree);
  if (raced.length > 0) throw new Error(`Files changed during rewind: ${raced.join(", ")}`);
  return { paths: applied };
}
