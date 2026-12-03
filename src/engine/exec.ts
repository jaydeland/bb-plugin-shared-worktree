// Thin git runner: execFile with argument arrays (never a shell), timeouts,
// abort-signal support and a sanitized environment.
import { execFile } from "node:child_process";

export const GIT_TIMEOUT_MS = 20_000;
export const NET_TIMEOUT_MS = 30_000;
const MAX_BUFFER = 128 * 1024 * 1024;

/** Per-call context shared by all engine functions. */
export interface EngineContext {
  /** Directory for temp index files (the host tempDir). */
  tempDir: string;
  /** Aborts every git command started with this context. */
  signal?: AbortSignal;
}

export class GitError extends Error {
  // Plain fields, not parameter properties: Node's strip-only TypeScript mode
  // (used by `node --test`) does not support parameter properties.
  readonly args: readonly string[];
  readonly code: number | null;
  readonly stderr: string;
  constructor(message: string, args: readonly string[], code: number | null, stderr: string) {
    super(message);
    this.name = "GitError";
    this.args = args;
    this.code = code;
    this.stderr = stderr;
  }
}

export interface RunOptions {
  cwd: string;
  signal?: AbortSignal;
  /** Extra env vars (e.g. GIT_INDEX_FILE). */
  env?: Record<string, string | undefined>;
  input?: string | Buffer;
  timeoutMs?: number;
  /** Exit codes that do not throw. Default: [0]. */
  okCodes?: readonly number[];
}

export interface RunResult {
  code: number;
  stdout: Buffer;
  stderr: string;
}

function baseEnv(extra?: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  // Never inherit repo/index redirection from the parent process.
  for (const k of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_PREFIX",
  ]) {
    delete env[k];
  }
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_OPTIONAL_LOCKS = "0";
  env.GIT_EDITOR = "true";
  env.LC_ALL = "C";
  env.GCM_INTERACTIVE = "never";
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
  }
  return env;
}

/** Run git and return the raw result. Throws GitError for exit codes not in okCodes. */
export function runGit(args: readonly string[], opts: RunOptions): Promise<RunResult> {
  const okCodes = opts.okCodes ?? [0];
  const signals: AbortSignal[] = [AbortSignal.timeout(opts.timeoutMs ?? GIT_TIMEOUT_MS)];
  if (opts.signal) signals.push(opts.signal);
  const signal = AbortSignal.any(signals);
  return new Promise<RunResult>((resolve, reject) => {
    const child = execFile(
      "git",
      [...args],
      {
        cwd: opts.cwd,
        env: baseEnv(opts.env),
        encoding: "buffer",
        maxBuffer: MAX_BUFFER,
        signal,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        const stderrText = stderr.toString("utf8");
        if (error) {
          const code = typeof error.code === "number" ? error.code : null;
          if (code !== null && okCodes.includes(code)) {
            resolve({ code, stdout, stderr: stderrText });
            return;
          }
          const aborted = signal.aborted;
          const why = aborted
            ? opts.signal?.aborted
              ? "aborted"
              : "timed out"
            : stderrText.trim() || error.message;
          reject(
            new GitError(`git ${args[0] ?? ""} failed: ${why}`, args, code, stderrText),
          );
          return;
        }
        resolve({ code: 0, stdout, stderr: stderrText });
      },
    );
    if (opts.input !== undefined) child.stdin?.end(opts.input);
    else child.stdin?.end();
  });
}

/** Run git and return stdout as a trimmed-right utf8 string. */
export async function git(args: readonly string[], opts: RunOptions): Promise<string> {
  const r = await runGit(args, opts);
  return r.stdout.toString("utf8").replace(/\n+$/, "");
}

/** Split NUL-terminated output into non-empty fields. */
export function splitNul(buf: Buffer | string): string[] {
  const s = typeof buf === "string" ? buf : buf.toString("utf8");
  return s.split("\0").filter((x) => x.length > 0);
}

// Simple in-process async mutex keyed by string (serializes git index/ref work per worktree).
const locks = new Map<string, Promise<unknown>>();
export async function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  locks.set(key, next);
  try {
    return await next;
  } finally {
    if (locks.get(key) === next) locks.delete(key);
  }
}
