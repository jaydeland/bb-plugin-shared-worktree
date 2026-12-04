# Shared Worktree [Experimental]

A DeltaDB-style shared worktree for bb. Share a thread's live worktree with teammates before anyone commits. Each person sees synced edits, human or agent attribution, and per-turn rewind.

## How it works

- Each participant writes snapshots of the worktree to hidden refs (`refs/shared-worktree/<session>/...`) on your git remote. The refs do not touch branches, `HEAD` or the index.
- Each participant fetches the refs of the other peers and merges them with a 3-way merge. Non-overlapping edits merge on their own.
- Each batch records who made it (human or agent), the agent turn, and the changed paths.
- Checkpoints save the worktree before and after each agent turn. Rewind restores a checkpoint and keeps a safety checkpoint first.
- The plugin host (`host.ts`) runs git and watches the worktree. The server (`server.ts`) keeps session state. The panel (`app.tsx`) shows it.

See `docs/DESIGN.md` for the full design.

![A shared session: people, live changes, and checkpoints](screenshots/session-panel.png)

## Sync modes

Set `syncMode` in the plugin settings.

- **At turn boundaries** (`turn`, the default):
  - When a turn starts, the plugin pulls the finished work of the peers. This sync also pushes human edits made between turns.
  - When a turn ends, the plugin saves the turn as one agent batch, pushes your ref, and pulls the peers.
  - While a thread is idle, a background loop pulls the peers every `pollSeconds`. It merges the peers but does not push your ref. The plugin saves your edits locally and pushes them at the next turn boundary or manual sync.
  - The idle pull skips threads that run a turn. File saves during a turn are not shared.
- **Live (every save)** (`live`):
  - The plugin saves and pushes every file save (debounced).
  - The background loop syncs and pushes every active session each poll.

`bb shared-worktree sync` always syncs (push and pull) on demand.

## Install

Install it from the BB marketplace, or from a local clone:

```sh
bb plugin install ./bb-plugin-shared-worktree
```

## Usage

- Open the panel tab "Shared" in a thread. Start a session or paste a join code.
- Use the CLI:

```sh
bb shared-worktree share     # start a session for this thread
bb shared-worktree join      # join with a join code
bb shared-worktree sync      # push and pull now
bb shared-worktree status    # show peers, head and conflicts
bb shared-worktree log       # show the batch feed
bb shared-worktree rewind    # restore a checkpoint
```

## Limits

- Conflicts are file-level. When two people change the same file, you pick "ours" or "theirs" for that file.
- Only git checkouts work. The worktree must be a git work tree.
- The remote must accept custom refs under `refs/shared-worktree/`.
- Files larger than the size limit are skipped.

## Test

`scripts/live-github-test.ts` runs two peers against a real remote. Use an empty scratch repo:

```sh
SW_REMOTE=<empty scratch repo url> node scripts/live-github-test.ts
```

## Contributors

- [Jason Deland](https://github.com/jaydeland) (author)
- [Juan Carlos Corona Romero](https://github.com/jccr), who tested the first two-person session
