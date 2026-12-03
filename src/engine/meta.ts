// Batch commit metadata: format and parse.
import { BatchMetaSchema, type BatchMeta } from "../../contract.ts";

export const MAX_META_PATHS = 300;

export function formatBatchMessage(meta: BatchMeta): string {
  const trimmed: BatchMeta = { ...meta, paths: meta.paths.slice(0, MAX_META_PATHS) };
  return `shared-worktree batch ${meta.lamport} ${meta.actorId}\n\n${JSON.stringify(trimmed)}\n`;
}

/** Parse the commit message of a batch commit. Returns null for foreign commits. */
export function parseBatchMessage(message: string): BatchMeta | null {
  if (!message.startsWith("shared-worktree batch ")) return null;
  const idx = message.indexOf("\n\n");
  if (idx < 0) return null;
  try {
    const parsed = BatchMetaSchema.safeParse(JSON.parse(message.slice(idx + 2).trim()));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
