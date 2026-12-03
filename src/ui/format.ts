/** Accept an ISO string or epoch milliseconds/seconds and return epoch ms, or null. */
export function toMs(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return value < 1e12 ? value * 1000 : value;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

/** Short relative time such as "12s ago" or "3h ago". */
export function relativeTime(
  value: string | number | null | undefined,
  now: number,
): string {
  const ms = toMs(value);
  if (ms === null) return "never";
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 5) return "just now";
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

/** Clock time such as "14:05" for the feed. */
export function clockTime(value: string | number | null | undefined): string {
  const ms = toMs(value);
  if (ms === null) return "";
  return new Date(ms).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** Message text of a thrown value. */
export function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** First letter of a name, upper case, for avatars. */
export function initial(name: string): string {
  const trimmed = name.trim();
  return trimmed === "" ? "?" : trimmed.slice(0, 1).toUpperCase();
}

/** Plural helper: `plural(2, "file")` gives "2 files". */
export function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}
