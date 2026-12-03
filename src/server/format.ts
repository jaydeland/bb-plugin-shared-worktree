// Bounded plain-text formatting for the CLI and the agent tools.

export const MAX_OUTPUT_CHARS = 6000;
const MAX_PATHS_PER_ITEM = 6;

/** Cut text to `max` characters and say how much was dropped. */
export function boundText(text: string, max: number = MAX_OUTPUT_CHARS): string {
  if (text.length <= max) return text;
  const kept = text.slice(0, Math.max(0, max - 40));
  const lastBreak = kept.lastIndexOf("\n");
  const clean = lastBreak > max / 2 ? kept.slice(0, lastBreak) : kept;
  return `${clean}\n... (${text.length - clean.length} more characters not shown)`;
}

/** Show a time as "5s ago", "3m ago", "2h ago", or "4d ago". */
export function relativeTime(at: number | null, now: number): string {
  if (at === null) return "never";
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

export interface FormatPeer {
  actorName: string;
  lastKind: string | null;
  lastAt: number | null;
  isSelf: boolean;
}
export interface FormatFeedItem {
  actorName: string;
  kind: string;
  turn: string | null;
  at: number;
  isSelf: boolean;
  paths: { path: string; status: string; added: number; removed: number }[];
}
export interface FormatConflict {
  peerActorId: string;
  peerActorName: string;
  paths: string[];
}
export interface FormatCheckpoint {
  index: number;
  label: string;
  at: number;
  paths: number;
}

export function formatPeers(peers: readonly FormatPeer[], now: number): string {
  if (peers.length === 0) return "People: none yet";
  const lines = peers.map((peer) => {
    const last = peer.lastKind === null ? "no changes yet" : `last ${peer.lastKind} change ${relativeTime(peer.lastAt, now)}`;
    return `- ${peer.actorName}${peer.isSelf ? " (you)" : ""}: ${last}`;
  });
  return `People:\n${lines.join("\n")}`;
}

export function formatFeedItem(item: FormatFeedItem, now: number): string {
  const shown = item.paths.slice(0, MAX_PATHS_PER_ITEM).map((p) => `${p.status} ${p.path} +${p.added}/-${p.removed}`);
  const more = item.paths.length > shown.length ? `, +${item.paths.length - shown.length} more files` : "";
  const turn = item.turn === null ? "" : ` "${item.turn}"`;
  const files = shown.length === 0 ? "no files" : `${shown.join(", ")}${more}`;
  return `${relativeTime(item.at, now)} ${item.actorName}${item.isSelf ? " (you)" : ""} [${item.kind}]${turn}: ${files}`;
}

export function formatFeed(items: readonly FormatFeedItem[], now: number, max: number = MAX_OUTPUT_CHARS): string {
  if (items.length === 0) return "No changes yet.";
  return boundText(items.map((item) => formatFeedItem(item, now)).join("\n"), max);
}

export function formatConflicts(conflicts: readonly FormatConflict[]): string {
  if (conflicts.length === 0) return "Conflicts: none";
  const lines = conflicts.map((c) => {
    const shown = c.paths.slice(0, 8).join(", ");
    const more = c.paths.length > 8 ? `, +${c.paths.length - 8} more` : "";
    return `- ${c.peerActorName} (${c.peerActorId}): ${shown}${more}`;
  });
  return `Conflicts (the peer's changes stay out until you resolve them):\n${lines.join("\n")}`;
}

export function formatCheckpoints(checkpoints: readonly FormatCheckpoint[], now: number, max: number = MAX_OUTPUT_CHARS): string {
  if (checkpoints.length === 0) return "No checkpoints yet.";
  const lines = checkpoints.map((c) => `#${c.index} ${relativeTime(c.at, now)} ${c.label} (${c.paths} files)`);
  return boundText(lines.join("\n"), max);
}
