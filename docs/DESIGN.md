# Shared Worktree — design spec

A bb plugin (`~/dev/bb-plugin-shared-worktree`, plugin id `shared-worktree`) that brings the
DeltaDB idea (https://delta.dev/deltadb) to bb: **share a thread's live worktree with
teammates before anyone commits.** Git keeps the commits; this plugin keeps everything in between.

## DeltaDB concept → bb mapping

| DeltaDB | This plugin |
|---|---|
| Delta (edit with author + version it builds on) | A **delta batch**: a snapshot commit on the actor's own hidden ref. Commit tree = full worktree snapshot (gitignore respected), parent(s) = previous batch (+ merged peer head). Commit message = JSON metadata (lamport, actor, kind human/agent, threadId, turn label, paths). |
| Conversation shares the history | Each batch records `kind: "agent"` + the thread turn (prompt excerpt) when the bb thread is `active`, else `kind: "human"`. The panel shows the feed next to the conversation. |
| Every copy stays in sync (replicas) | Each participant's bb worktree is a replica. Transport is the project's **existing git remote** (`origin` by default) under `refs/shared-worktree/<sessionId>/<actorId>`. Each actor writes only its own ref (single writer → no push races). Peers fetch the namespace every `pollSeconds`. |
| Concurrent edits converge | Per-peer 3-way merge with `git merge-tree --write-tree <ours> <theirs>` (git ≥ 2.38; machine has 2.50). Clean → apply result tree to the worktree, record a merge batch with parents [ours, theirs]. File-level conflict → do NOT merge that peer; record a conflict; the user picks **Keep mine** or **Take theirs** (honest deviation from CRDT char-level convergence). |
| Files appear where you need them (checkout) | `join` materializes the session's latest merged tree into the joiner's bb worktree (must be clean, same repo). |
| Rewind to any message | **Checkpoints**: snapshot at `thread.active` (turn start) and `thread.idle` (turn end), kept under local refs `refs/shared-worktree-local/checkpoints/<threadId>/<n>`. `rewind` writes that tree back into the worktree; in a session it syncs out as a normal delta with kind `rewind`. Works with or without a session. |
| Know where each change came from | `log` / panel feed: who (actor name), human vs agent, which turn, which files, +/- counts. `blame <path>`: last batches that touched a path. |
| Presence | Participants list from peer refs: display name, kind of last batch, last batch time. |

Out of scope for v1 (list as next steps): char-level CRDT, live cursors/follow, fork session, browser-only participants.

## Repo layout and file ownership

- `contract.ts` — host RPC contract + host signals + shared zod types. **Owner: engine agent. Written first.**
- `host.ts` — `bb.host` entry (`experimental_defineHostEntry`). All git and file I/O. **Owner: engine agent.**
- `src/engine/*.ts` — pure git helpers used by host.ts (execFile `git` with arg arrays, never a shell). **Owner: engine agent.**
- `src/engine/*.test.ts` — `node --test` tests with real temp repos: a bare remote + two clones = two users. **Owner: engine agent.**
- `server.ts`, `src/server/*.ts` — factory: settings, SQLite store, sync orchestration, events, RPC, CLI, agent tools/instructions. **Owner: app agent.**
- `app.tsx`, `src/ui/*.tsx` — thread side-panel tab. **Owner: app agent.**
- `skills/shared-worktree/SKILL.md` — agent-facing docs for the CLI/tools. **Owner: app agent.**
- `package.json` manifest edits (add `"host": "./host.ts"`, name/description/icon, scripts) — **Owner: engine agent.** App agent asks via its report if it needs a dependency.
- `docs/DESIGN.md` — copy of this file. **Owner: engine agent.**

## Identifiers

- `sessionId`: 10 chars `[a-z0-9]`. Validate with `/^[a-z0-9]{10}$/` everywhere it enters (CLI, RPC, refs).
- Join code shown to users: `swt-<sessionId>`. Accept either form on join.
- `actorId`: 12 hex chars = first 12 of sha256(`<git user.email>|<hostId>|<threadId>`). Validate `/^[a-f0-9]{12}$/`.
- Actor display name: git `user.name` (fallback: email local part).
- Ref names:
  - `refs/shared-worktree/<sessionId>/meta` — session manifest commit (written once by creator; message = JSON `{v:1, sessionId, baseCommit, createdBy, createdAt, title}`; tree = empty tree; parent = base commit).
  - `refs/shared-worktree/<sessionId>/actors/<actorId>` — the actor's batch chain.
  - `refs/shared-worktree-local/checkpoints/<threadId>/<n>` — local only, never pushed.
  - Remote-tracking copies after fetch: `refs/shared-worktree-remote/<sessionId>/...` (fetch refspec `+refs/shared-worktree/<sessionId>/*:refs/shared-worktree-remote/<sessionId>/*`).

## Batch commit metadata (commit message)

First line: `shared-worktree batch <lamport> <actorId>`; blank line; then one JSON object:

```json
{"v":1,"sessionId":"abc123def0","actorId":"0123456789ab","actorName":"Jason","lamport":42,
 "kind":"human|agent|merge|rewind|join","threadId":"thr_x","turn":"Fix the flaky test…|null",
 "paths":[{"path":"src/a.ts","status":"M","added":3,"removed":1}],"at":1764700000000}
```

Lamport: `max(own last, every merged peer lamport) + 1`. Snapshot commits use the git identity of the worktree (normal `user.name`/`user.email`).

## Snapshot algorithm (host)

1. `GIT_INDEX_FILE=<tempDir>/idx-<random>`; `git read-tree <ownHead or HEAD>`; `git add -A -- .` (respects .gitignore; skip files > `maxFileKb` by passing them via a computed pathspec exclude list); `git write-tree` → tree.
2. If tree == tree of own head → no-op (return `{changed:false}`).
3. `git commit-tree <tree> -p <ownHead or HEAD> -m <meta>` → new head; `git update-ref refs/shared-worktree/<sid>/actors/<actorId> <new> <old>`.
4. Push: `git push --no-verify <remote> +<localRef>:<sameRef>` (own ref only; force ok because single writer). Never push branches or tags.

Never touch the user's real index (`.git/index`) or HEAD/branches. In a linked worktree, use `git rev-parse --git-dir` to place temp index files under the plugin temp dir, not inside the repo.

## Merge/apply algorithm (host) — per peer, in actorId order

1. `git fetch --no-tags <remote> +refs/shared-worktree/<sid>/*:refs/shared-worktree-remote/<sid>/*` (one fetch per tick).
2. For peer P with remote head `theirs` ≠ last merged head for P: take a fresh snapshot → `ours` (step above, may be no-op = current own head).
3. If `theirs` is an ancestor of `ours` → nothing to do.
4. `git merge-tree --write-tree --name-only --no-messages <ours> <theirs>` → exit 0 clean (first line = result tree) / exit 1 conflicts (list conflicted paths).
5. Clean: compute `git diff --name-status --no-renames <oursTree> <resultTree>`; for each path write blob content (`git cat-file blob <resultTree>:<path>`, keep file mode incl. executable/symlink) or delete the file (and empty parent dirs). Only those paths are touched. Then `commit-tree <resultTree> -p ours -p theirs` with kind `merge`, update own ref, push.
6. Conflict: no file writes for that peer; return conflicts `[{path, peerActorId, ours, theirs}]`.
7. Resolve: `keep-mine` → merge with strategy where conflicted paths take ours (`git merge-tree` result for clean paths + ours blob for conflicted ones: build via temp index: read-tree resultTree-from `--write-tree` output's tree with conflict markers is NOT acceptable; instead: temp index `read-tree <ours>`, then for each non-conflicted path changed in theirs vs merge-base apply theirs entry with `update-index --cacheinfo`). `take-theirs` → same but conflicted paths take theirs' blob. Then apply/commit as in step 5. Implement a helper `mergeWithResolution(ours, theirs, resolutions: Record<path,'ours'|'theirs'>)`.

Race guard: before writing a path in step 5, re-hash the on-disk file (`git hash-object`) and compare with the blob in `ours`; if it changed since the snapshot (user/agent typing), skip this tick for that peer (retry next tick). Never clobber unsnapshotted edits.

## Host RPC contract (`contract.ts`)

All inputs `.strict()`. Every method takes `cwd` (absolute worktree path, from `bb.sdk` environment) and is validated to be a git work tree.

- `probe({cwd})` → `{ok, isGitRepo, gitVersion, topLevel, headCommit|null, branch|null, remotes: string[], userName|null, userEmail|null, dirty: boolean}` (retryable)
- `createSession({cwd, remote, sessionId, actorId, actorName, title, threadId})` → `{sessionId, baseCommit, head}` — writes meta ref + first batch (kind `join`), pushes both.
- `joinSession({cwd, remote, sessionId, actorId, actorName, threadId})` → `{baseCommit, head, peers: PeerHead[]}` — fetch; require meta; require clean worktree (`git status --porcelain` empty) else refuse with a clear error; merge every peer head into one tree and materialize it; write own first batch kind `join`; push.
- `snapshot({cwd, remote, sessionId, actorId, actorName, threadId, kind:"human"|"agent"|"rewind", turn:string|null, lamportFloor:number, push:boolean, maxFileKb})` → `{changed, head, lamport, paths: PathStat[]}`
- `sync({cwd, remote, sessionId, actorId, actorName, threadId, lamportFloor, lastMerged: Record<actorId, commit>, maxFileKb})` → `{fetchedPeers: PeerHead[], merged: MergedBatch[], conflicts: Conflict[], skipped: {actorId, reason}[], head, lamport}` where `MergedBatch` = `{actorId, actorName, commit, kind, turn, lamport, at, paths}` for every peer batch newly incorporated (walk `git log lastMerged..theirs` on that peer ref, parse metadata, cap 200).
- `resolveConflict({cwd, remote, sessionId, actorId, actorName, threadId, peerActorId, resolutions: Record<string,"ours"|"theirs">, lamportFloor, maxFileKb})` → same shape as a single clean merge.
- `checkpoint({cwd, threadId, label, maxFileKb})` → `{commit, tree, index}` — snapshot into `refs/shared-worktree-local/checkpoints/<threadId>/<n>` (n = next integer).
- `listCheckpoints({cwd, threadId})` → `{checkpoints: {index, commit, label, at, paths:number}[]}` (retryable)
- `rewind({cwd, threadId, index})` → `{paths: PathStat[]}` — first takes a safety checkpoint labelled `before rewind to #<index>`, then writes the checkpoint tree into the worktree (touch only differing paths; delete files absent from the checkpoint that git would track).
- `watch({cwd, sessionKey})` → `{watching:true}` — `context.experimental_watch` on cwd ignoring `.git/` and gitignored dirs (pass `node_modules`, `.git`, `dist`, `build` as ignore entries); debounced 750ms; emits signal `changed {sessionKey, paths: string[] (max 50)}`.
- `unwatch({sessionKey})` → `{watching:false}`
- `leaveSession({cwd, remote, sessionId, actorId, deleteRemoteRef:boolean})` → `{ok}` — stop nothing itself (server stops loops); optionally `git push <remote> :<ownRef>`.

Signals: `changed: {sessionKey: string, paths: string[]}`.

Shared zod types exported from contract.ts: `PathStat {path,status:"A"|"M"|"D"|"T",added,removed}`, `PeerHead {actorId, actorName, commit, lamport, kind, at}`, `MergedBatch`, `Conflict {peerActorId, peerActorName, paths: string[], theirs}`, `BatchMeta`.

Timeouts: git commands 20s each; fetch/push 30s. Respect `context.signal`.

## Server (`server.ts`)

Settings (`bb.settings.define`): `remote` (string, default `origin`), `pollSeconds` (number 2–60, default 5), `maxFileKb` (number, default 1024), `autoCheckpoints` (boolean, default true).

SQLite (`bb.storage.database()` + `migrate`):
- `sessions(thread_id PK, session_id, actor_id, actor_name, host_id, cwd, remote, base_commit, head, lamport, status 'active'|'paused'|'left', created_at, updated_at, role 'owner'|'member')`
- `peers(session_id, actor_id, actor_name, last_commit, last_merged, lamport, last_kind, last_at, PK(session_id, actor_id))`
- `batches(session_id, commit PK, actor_id, actor_name, kind, turn, lamport, at, paths_json)` — the feed (own + merged peer batches). Keep last 2000 per session.
- `conflicts(session_id, peer_actor_id, paths_json, theirs, detected_at, PK(session_id, peer_actor_id))`

Resolve cwd + hostId for a thread: `bb.sdk.threads.get` → environment → `bb.sdk.environments.get` (read the SDK `.d.ts` for exact field names). Only git checkouts are supported; refuse others with a clear message.

Orchestration:
- One background service `sync` loop: every `pollSeconds` for each active session → host `sync`; store merged batches/peers/conflicts; publish realtime `shared-worktree:<threadId>` `{reason}`; panel refetches.
- On host signal `changed` for a session → debounce 1.5s → host `snapshot` (kind `agent` if thread is active, else `human`; `turn` = current turn label) → store batch → publish.
- `thread.active`: record current turn label (latest user message excerpt from `bb.sdk.threads.timeline`, ≤ 80 chars) in memory; `autoCheckpoints` → host `checkpoint` label `before: <turn>`. `thread.idle`: snapshot immediately; checkpoint `after: <turn>`.
- `thread.archived`/`thread.deleted`: stop syncing that thread (status `paused` / delete row).
- On startup reconcile: re-`watch` every active session; `experimental_onWorkerExit` → re-watch.
- `bb.agents.configure`: for threads in an active session, add instructions: worktree is live-shared with <names>; their edits can land between your tool calls; re-read a file before editing it; call `shared_worktree_status` to see recent peer edits.
- Agent tools: `shared_worktree_status` (session, peers, last 20 batches, conflicts — bounded output), `shared_worktree_checkpoints` (list), maybe `shared_worktree_rewind` (needs user approval? keep CLI/UI only — do NOT expose rewind as an agent tool).

RPC contract (`rpcContract`, exported for app.tsx type import): `status({threadId})`, `share({threadId, title?})` → `{joinCode}`, `join({threadId, joinCode})`, `leave({threadId, deleteRemoteRef?})`, `pause({threadId})`, `resume({threadId})`, `syncNow({threadId})`, `feed({threadId, limit?})`, `resolve({threadId, peerActorId, choice:"ours"|"theirs", paths?})`, `checkpoints({threadId})`, `checkpointNow({threadId, label?})`, `rewind({threadId, index})`.

CLI (`bb shared-worktree …`, default thread = `$BB_THREAD_ID` / `--thread`): `share`, `join <code>`, `leave [--delete-remote]`, `status [--json]`, `log [-n N] [--json]`, `sync`, `resolve <peerActorId> --mine|--theirs`, `checkpoints`, `checkpoint [label]`, `rewind <index> --yes`. Bounded output.

## Panel (`app.tsx`)

`app.slots.experimental_tab({context:{kind:"thread"}, availability:"fixed", id:"shared-worktree", title:"Shared", icon:"Users", layout:"flush", component})`.

States:
- Not shared: short explainer (1–2 lines), **Share this worktree** (primary) → shows join code with Copy; **Join** input + button. Show probe errors (not a git repo, no remote).
- Shared: header with join code (copy), status dot (syncing/paused/conflict), Pause/Resume, Sync now, Leave. Sections: **People** (avatar initial, name, human/agent badge for last batch, "x s ago"), **Conflicts** (per peer: paths, Keep mine / Take theirs), **Live changes** feed (time, actor, kind badge, turn excerpt, files with +/-; file names open via `experimental_FileLink` if available), **Checkpoints** (label, time, Rewind with confirm dialog).
- Subscribe with `useRealtime("shared-worktree:<threadId>")` → refetch; also poll `status` every 10s as fallback.

Styling: use the scaffold's vendored components (`components/ui/*`) and bb theme classes; no raw hex; 4px grid spacing; radius 8px; teal only for the primary action if the bb theme exposes it, else the default primary.

## Testing

- Engine: `node --test` with real git: create bare remote + clone A + clone B in a temp dir; A creates session, B joins, A edits file → snapshot+push, B sync → file appears; concurrent edits to different files converge to identical trees on both sides; same-line edits → conflict reported, no file write; resolve keep-mine/take-theirs converges; checkpoint + rewind restores content; gitignored files never sync; race guard skips when on-disk file changed after snapshot.
- Server: unit-test pure helpers (join-code parsing, kind/turn selection, feed trimming).
- `npm run typecheck` and `bb plugin build` must pass.
