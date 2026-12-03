// Host entry for Shared Worktree. It runs in the bb host worker, next to the
// git work tree, and implements `hostContract` by delegating to the engine.
import {
  experimental_defineHostEntry,
  type ExperimentalHostRpcContext,
  type ExperimentalHostWatchSubscription,
} from "@get-bb/plugin-sdk/host";
import { hostContract, hostSignals } from "./contract.ts";
import { createCheckpoint, listCheckpoints, rewindTo } from "./src/engine/checkpoints.ts";
import { withLock, type EngineContext } from "./src/engine/exec.ts";
import { DEFAULT_MAX_FILE_KB } from "./src/engine/refs.ts";
import { openRepo, type Repo } from "./src/engine/repo.ts";
import {
  createSession,
  joinSession,
  leaveSession,
  probe,
  resolveConflict,
  snapshot,
  sync,
} from "./src/engine/session.ts";
import {
  IGNORED_DIRS,
  collectPaths,
  filterGitIgnored,
  signalPaths,
} from "./src/engine/watch.ts";

type Context = ExperimentalHostRpcContext<typeof hostSignals>;

/** One live watcher per UI session key. */
const watchers = new Map<string, ExperimentalHostWatchSubscription>();

function engineContext(context: Context): EngineContext {
  return { tempDir: context.experimental_paths.tempDir, signal: context.signal };
}

/** Open the repo for `cwd` and run `fn` under the per-worktree lock. */
async function withRepo<T>(
  cwd: string,
  context: Context,
  fn: (repo: Repo) => Promise<T>,
): Promise<T> {
  const repo = await openRepo(cwd, engineContext(context));
  return withLock(repo.root, () => fn(repo));
}

async function stopWatching(sessionKey: string): Promise<void> {
  const existing = watchers.get(sessionKey);
  if (!existing) return;
  watchers.delete(sessionKey);
  await existing.dispose().catch(() => undefined);
}

export default experimental_defineHostEntry({
  contract: hostContract,
  experimental_signals: hostSignals,
  handlers: {
    probe: (input, context) => probe(input.cwd, engineContext(context)),

    createSession: (input, context) =>
      withRepo(input.cwd, context, (repo) => createSession(repo, input)),

    joinSession: (input, context) =>
      withRepo(input.cwd, context, (repo) => joinSession(repo, input)),

    snapshot: (input, context) =>
      withRepo(input.cwd, context, (repo) => snapshot(repo, input)),

    sync: (input, context) => withRepo(input.cwd, context, (repo) => sync(repo, input)),

    resolveConflict: (input, context) =>
      withRepo(input.cwd, context, (repo) => resolveConflict(repo, input)),

    checkpoint: (input, context) =>
      withRepo(input.cwd, context, (repo) =>
        createCheckpoint(repo, {
          threadId: input.threadId,
          label: input.label,
          maxFileKb: input.maxFileKb,
        }),
      ),

    listCheckpoints: (input, context) =>
      withRepo(input.cwd, context, async (repo) => ({
        checkpoints: await listCheckpoints(repo, input.threadId),
      })),

    rewind: (input, context) =>
      withRepo(input.cwd, context, (repo) =>
        rewindTo(repo, {
          threadId: input.threadId,
          index: input.index,
          maxFileKb: input.maxFileKb ?? DEFAULT_MAX_FILE_KB,
        }),
      ),

    leaveSession: (input, context) =>
      withRepo(input.cwd, context, (repo) => leaveSession(repo, input)),

    watch: async (input, context) => {
      const repo = await openRepo(input.cwd, engineContext(context));
      await stopWatching(input.sessionKey);
      // The request signal ends with this call, so the listener uses the
      // worker lifecycle signal for its own git calls.
      const listenerCtx: EngineContext = {
        tempDir: context.experimental_paths.tempDir,
        signal: context.lifecycle.signal,
      };
      const emit = (paths: string[]) =>
        context
          .experimental_emitSignal("changed", { sessionKey: input.sessionKey, paths })
          .catch(() => undefined);
      const subscription = await context.experimental_watch(
        { rootPath: repo.root, ignoredPaths: [...IGNORED_DIRS] },
        async (event) => {
          try {
            if (event.kind !== "changed") {
              // An empty list tells the UI to rescan.
              await emit([]);
              return;
            }
            const candidates = collectPaths(repo.root, event.changes);
            if (candidates.length === 0) return;
            const paths = await filterGitIgnored(repo.root, candidates, listenerCtx);
            if (paths.length > 0) await emit(signalPaths(paths));
          } catch {
            await emit([]);
          }
        },
      );
      watchers.set(input.sessionKey, subscription);
      return { watching: true as const };
    },

    unwatch: async (input) => {
      await stopWatching(input.sessionKey);
      return { watching: false as const };
    },
  },
  dispose: async () => {
    const keys = [...watchers.keys()];
    await Promise.all(keys.map((key) => stopWatching(key)));
  },
});
