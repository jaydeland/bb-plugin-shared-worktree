---
name: shared-worktree
description: Work safely in a git worktree that other people share, and use the `bb shared-worktree` CLI to share, join, sync, resolve conflicts, and manage checkpoints. Use when the user asks to share a worktree, join a session with a join code, check who changed what, resolve a conflict, or rewind to a checkpoint.
---

# Shared Worktree

The Shared Worktree plugin lets several people (and their agents) edit one git worktree. Each person has a thread. The plugin snapshots local changes, pushes them to a git remote, and merges the changes of the other people into your files.

## When changes are shared

The `syncMode` setting controls this. The default is `turn` ("At turn boundaries").

- In turn mode, the peers' edits arrive between turns, not during a turn. When your turn starts, the plugin pulls their finished work. When your turn ends, the plugin pushes your turn as one batch.
- In turn mode, your file saves during a turn are not shared until the turn ends. Do not wait for the peers' edits mid-turn.
- In live mode, every file save is pushed, and the peers' edits can arrive at any time.
- Run `bb shared-worktree sync` to push and pull on demand.

## Rules for agents

- Other people can change files while you work (in live mode) or between your turns (in turn mode). Re-read a file before you edit it.
- Do not run `resolve` or `rewind` on your own. Ask the user first.
- Do not edit the plugin's git refs (`refs/shared-worktree/*`).
- Keep each change small and focused. Small changes merge more easily.

## Commands

Run all commands from the thread. Add `--thread <id>` to target another thread. Add `--json` for JSON output.

- `bb shared-worktree status` shows the session, the people, and any conflicts.
- `bb shared-worktree log -n 20` shows the latest changes from everyone.
- `bb shared-worktree sync` syncs (push and pull) with the other people now.
- `bb shared-worktree checkpoints` lists the saved checkpoints.

User-driven commands (run them only when the user asks):

- `bb shared-worktree share` starts a session and prints a join code (`swt-...`).
- `bb shared-worktree join <code>` joins a session.
- `bb shared-worktree leave [--delete-remote]` leaves the session.
- `bb shared-worktree resolve <peerActorId> --mine|--theirs` settles a conflict with one person.
- `bb shared-worktree checkpoint [label]` saves a checkpoint now.
- `bb shared-worktree rewind <index> --yes` restores a checkpoint. The plugin saves a safety checkpoint first.

## Conflicts

A conflict means you and another person changed the same file. The plugin keeps their changes out of your files until you resolve the conflict. Run `status` to see the conflicted files and the actor id of the other person. Then ask the user to choose `--mine` (keep your files) or `--theirs` (take their files).

## Agent tools

When the thread is in a session, two read-only tools are available: `shared_worktree_status` and `shared_worktree_checkpoints`.
