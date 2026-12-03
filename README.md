# Shared Worktree [Experimental]

A DeltaDB-style shared worktree for bb. Share a thread's live worktree with teammates before anyone commits. Each person sees synced edits, human or agent attribution, and per-turn rewind.

## How it works

- Each participant writes snapshots of the worktree to hidden refs (`refs/shared-worktree/<session>/...`) on your git remote. The refs do not touch branches, `HEAD` or the index.
- Each participant fetches the refs of the other peers and merges them with a 3-way merge. Non-overlapping edits merge on their own.
- Each batch records who made it (human or agent), the agent turn, and the changed paths.
- Checkpoints save the worktree before and after each agent turn. Rewind restores a checkpoint and keeps a safety checkpoint first.
- The plugin host (`host.ts`) runs git and watches the worktree. The server (`server.ts`) keeps session state. The panel (`app.tsx`) shows it.

See `docs/DESIGN.md` for the full design.

## Install

```sh
bb plugin install ~/dev/bb-plugin-shared-worktree
```

## Usage

- Open the panel tab "Shared" in a thread. Start a session or paste a join code.
- Use the CLI:

```sh
bb shared-worktree share     # start a session for this thread
bb shared-worktree join      # join with a join code
bb shared-worktree status    # show peers, head and conflicts
bb shared-worktree log       # show the batch feed
bb shared-worktree rewind    # restore a checkpoint
```

## Limits

- Conflicts are file-level. When two people change the same file, you pick "ours" or "theirs" for that file.
- Only git checkouts work. The worktree must be a git work tree.
- The remote must accept custom refs under `refs/shared-worktree/`.
- Files larger than the size limit are skipped.
