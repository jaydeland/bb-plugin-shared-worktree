// Pure helpers for the host file watcher: turn raw watcher events into a short
// list of root-relative, non-ignored paths. Only filterGitIgnored touches git.
import { runGit, splitNul, type EngineContext } from "./exec.ts";

/** Directory names the watcher never reports, at any depth. */
export const IGNORED_DIRS: readonly string[] = [".git", "node_modules", "dist", "build"];
/** Maximum number of paths in one `changed` signal. */
export const MAX_SIGNAL_PATHS = 50;

export interface RawChange {
  readonly path: string;
}

/**
 * Convert a watcher path to a root-relative POSIX path.
 * Return null for the root itself or for a path outside the root.
 */
export function normalizeEventPath(root: string, p: string): string | null {
  const rootPosix = trimTrailingSlash(toPosix(root));
  const pathPosix = toPosix(p);
  let rel: string;
  if (isAbsolute(pathPosix)) {
    const prefix = `${rootPosix}/`;
    // Windows drive paths compare without case.
    const same = /^[A-Za-z]:/.test(rootPosix)
      ? pathPosix.toLowerCase().startsWith(prefix.toLowerCase())
      : pathPosix.startsWith(prefix);
    if (!same) return null;
    rel = pathPosix.slice(prefix.length);
  } else {
    rel = pathPosix;
  }
  const parts: string[] = [];
  for (const seg of rel.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") return null;
    parts.push(seg);
  }
  return parts.length === 0 ? null : parts.join("/");
}

/** True when any segment of a root-relative path is an ignored directory name. */
export function isIgnoredPath(rel: string): boolean {
  return rel.split("/").some((seg) => IGNORED_DIRS.includes(seg));
}

/** Normalize, drop ignored directories, de-duplicate and sort. */
export function collectPaths(root: string, changes: readonly RawChange[]): string[] {
  const out = new Set<string>();
  for (const change of changes) {
    const rel = normalizeEventPath(root, change.path);
    if (rel !== null && !isIgnoredPath(rel)) out.add(rel);
  }
  return [...out].sort();
}

/** Parse `git check-ignore -z` output (NUL-separated ignored paths). */
export function parseCheckIgnore(stdout: Buffer | string): Set<string> {
  return new Set(splitNul(stdout));
}

/** Remove the ignored paths from a list. */
export function dropIgnored(paths: readonly string[], ignored: ReadonlySet<string>): string[] {
  return paths.filter((p) => !ignored.has(p));
}

/**
 * Payload paths for a signal. More than MAX_SIGNAL_PATHS means the UI must
 * rescan, so return an empty list instead of a truncated one.
 */
export function signalPaths(paths: readonly string[]): string[] {
  return paths.length > MAX_SIGNAL_PATHS ? [] : [...paths];
}

/** Drop gitignored paths with one `git check-ignore` call. Fail open on errors. */
export async function filterGitIgnored(
  root: string,
  paths: readonly string[],
  ctx: EngineContext,
): Promise<string[]> {
  if (paths.length === 0) return [];
  try {
    // Exit 1 means no path is ignored.
    const r = await runGit(["check-ignore", "-z", "--stdin"], {
      cwd: root,
      signal: ctx.signal,
      input: `${paths.join("\0")}\0`,
      okCodes: [0, 1],
    });
    return dropIgnored(paths, parseCheckIgnore(r.stdout));
  } catch {
    return [...paths];
  }
}

function toPosix(p: string): string {
  return p.replace(/\\/g, "/");
}

function trimTrailingSlash(p: string): string {
  return p.length > 1 ? p.replace(/\/+$/, "") : p;
}

function isAbsolute(p: string): boolean {
  return p.startsWith("/") || /^[A-Za-z]:\//.test(p);
}
