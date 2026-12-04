Work in one git worktree with a teammate and both of your agents, before anyone commits. Each person keeps their own clone and their own thread. The plugin syncs the uncommitted files between you through hidden refs on your shared git remote.

## What you get

- A **Shared** panel tab in each thread. Start a session, copy the join code, or paste a code to join.
- A list of the people in the session, with the time of their last sync.
- A live feed of changes. Each entry shows who made it, whether a human or an agent made it, the agent's prompt, and the changed files with line counts.
- Checkpoints before and after each agent turn. Rewind restores any checkpoint and saves a safety checkpoint first.
- File-level conflict resolution: keep your version or take theirs.
- A `bb shared-worktree` command for share, join, sync, status, log, checkpoints, and rewind, and a skill that tells agents how to work in a shared worktree.

## How it works

Each person writes snapshots of the worktree to their own ref under `refs/shared-worktree/` on the remote. The plugin fetches the other people's refs and merges them with a 3-way merge, so edits to different parts of the code merge on their own. Branches, `HEAD`, and the git index do not change.

By default the plugin syncs at turn boundaries: your edits go out when a turn starts, the agent's work goes out when the turn ends, and an idle thread pulls changes every few seconds. A live mode syncs on every file save.

## Requirements

- A git repository with a remote that every person can push to, and that accepts custom refs (GitHub does).
- Each person installs the plugin in their own BB.

## Security

Access to the git remote is the only access control. Anyone who can read the repo can read the shared, uncommitted changes, and anyone who can push can write to a session. The join code is not a secret. Files that `.gitignore` covers are not shared, so make sure that secrets such as `.env` files are ignored. The refs stay on the remote until you delete them. Use the plugin on private repos.

This plugin is experimental. Conflicts are file-level, and files above the size limit are not synced.

## Contributors

- [Jason Deland](https://github.com/jaydeland), author
- [Juan Carlos Corona Romero](https://github.com/jccr) came up with the idea, based on the DeltaDB project from the Zed editor team. He helped shape the design and tested the first two-person session.
