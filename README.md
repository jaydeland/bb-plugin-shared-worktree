# Shared Worktree [Experimental]

A DeltaDB-style shared worktree for bb. Share a thread's live worktree with teammates before anyone commits. Each person sees synced edits, human or agent attribution, and per-turn rewind.

## How it works

- Each participant writes snapshots of the worktree to hidden refs (`refs/shared-worktree/<session>/...`) on your git remote. The refs do not touch branches, `HEAD` or the index.
- Each participant fetches the refs of the other peers and merges them with a 3-way merge. Non-overlapping edits merge on their own.
- Each batch records who made it (human or agent), the agent turn, and the changed paths.
- Checkpoints save the worktree before and after each agent turn. Rewind restores a checkpoint and keeps a safety checkpoint first.
- The plugin host (`host.ts`) runs git and watches the worktree. The server (`server.ts`) keeps session state. The panel (`app.tsx`) shows it.

See `docs/DESIGN.md` for the full design.

## Sync modes

Set `syncMode` in the plugin settings.

![The plugin settings: Git remote, sync interval, file size limit, sync mode, and checkpoints](screenshots/settings.png)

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

### Before you start

- Each person needs a clone of the same git repo, and push access to its remote.
- Each person opens the thread in a BB project for that repo. A thread in a workspace that is not a git repo cannot share or join. Each person uses their own project, and the projects do not need to be linked.
- The `origin` remote of each clone must point to the same repo. To use a different remote name, change the `remote` plugin setting.
- Each person installs the plugin in their own BB.
- The person who joins must commit or stash their uncommitted changes first.

### 1. Share your worktree

Open a thread on the repo and open the **Shared** panel tab. Click **Share this worktree**, or run `bb shared-worktree share`.

![The Shared tab before a session: share, join, and checkpoints](screenshots/share-and-join.png)

### 2. Send the join code

The panel shows a join code such as `swt-q4br6ncdkx`. Click **Copy** and send the code to your teammate.

### 3. Your teammate joins

Your teammate opens a thread on their own clone, pastes the code into **Paste a join code**, and clicks **Join**. They can also run `bb shared-worktree join swt-q4br6ncdkx`.

### 4. Work together

Both of you work as usual, by hand or with your agents. The panel shows:

- **People:** each person in the session and the time of their last sync.
- **Live changes:** each batch of changes, with who made it, a `human`, `agent`, `rewind`, or `join` tag, the agent's prompt, and the changed files with line counts.
- **Checkpoints:** a snapshot before and after each agent turn. Click **Save now** to save one yourself.

![A shared session: people, live changes, and checkpoints](screenshots/session-panel.png)

Use **Sync now** to sync at once, **Pause** to stop syncing for a time, and **Leave** to end your part in the session.

### 5. Rewind if you need to

Click **Rewind** on a checkpoint to restore the worktree to it. The plugin saves a safety checkpoint first, so you can undo the rewind. A rewind is shared like any other edit, so it also changes the files of the other people.

### 6. Resolve conflicts

When two people change the same file, the panel shows a conflict. Keep your version or take theirs for each file. You can also run `bb shared-worktree resolve`.

### CLI

```sh
bb shared-worktree share             # start a session for this thread
bb shared-worktree join <code>       # join with a join code
bb shared-worktree status            # show people, head and conflicts
bb shared-worktree log               # show the latest changes
bb shared-worktree sync              # push and pull now
bb shared-worktree resolve           # keep your files or take theirs
bb shared-worktree checkpoints       # list checkpoints
bb shared-worktree checkpoint [label]  # save a checkpoint now
bb shared-worktree rewind <n> --yes  # restore checkpoint n
bb shared-worktree leave             # leave the session
```

## Limits

- Conflicts are file-level. When two people change the same file, you pick "ours" or "theirs" for that file.
- Only git checkouts work. The worktree must be a git work tree.
- The remote must accept custom refs under `refs/shared-worktree/`.
- Files larger than the size limit are skipped.

## Security

The git remote is the only access control. The plugin adds no auth, encryption, or access list of its own.

- Anyone with read access to the repo can read the shared changes. The snapshots are ordinary git objects under `refs/shared-worktree/`.
- Anyone with push access to the repo can write to a session.
- The join code is not a secret. It is the session id, and the ref names on the remote show it. Anyone with read access can list sessions with `git ls-remote`.
- Snapshots include tracked and untracked files, but skip files that `.gitignore` covers. Make sure that secrets such as `.env` files and keys are ignored before you share.
- Each person writes only their own ref, but git does not enforce this. A person with push access can overwrite another person's ref.
- The refs stay on the remote after a session ends. To remove them, delete them, for example `git push origin --delete refs/shared-worktree/<sid>/actors/<aid>`.

Use the plugin on private repos. In a public repo, your uncommitted work is public.

## Test

`scripts/live-github-test.ts` runs two peers against a real remote. Use an empty scratch repo:

```sh
SW_REMOTE=<empty scratch repo url> node scripts/live-github-test.ts
```

## Contributors

- [Jason Deland](https://github.com/jaydeland) (author)
- [Juan Carlos Corona Romero](https://github.com/jccr) came up with the idea, based on the DeltaDB project from the Zed editor team. He helped shape the design and tested the first two-person session.
