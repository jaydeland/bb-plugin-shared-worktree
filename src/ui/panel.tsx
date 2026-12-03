import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { Badge, CopyButton, ConfirmDialog, ErrorBanner, Placeholder } from "./bits";
import { relativeTime } from "./format";
import {
  CheckpointsSection,
  ConflictsSection,
  FeedSection,
  PeopleSection,
} from "./sections";
import type { SessionStatus } from "./types";
import { useSession } from "./use-session";

type Session = ReturnType<typeof useSession>;

/** Re-render every few seconds so relative times stay fresh. */
function useNow(intervalMs = 5000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

/** Work out the dot and label that summarize a live session. */
function summarize(status: SessionStatus): {
  label: string;
  tone: "ok" | "idle" | "bad";
} {
  if (status.lastError !== null) return { label: "Error", tone: "bad" };
  if (status.conflicts.length > 0) return { label: "Conflict", tone: "bad" };
  if (status.status === "paused") return { label: "Paused", tone: "idle" };
  return { label: "Active", tone: "ok" };
}

function StatusDot({ tone }: { tone: "ok" | "idle" | "bad" }) {
  return (
    <span
      aria-hidden
      className={cn(
        "size-2 shrink-0 rounded-full",
        tone === "ok" && "bg-primary",
        tone === "idle" && "bg-muted-foreground",
        tone === "bad" && "bg-destructive",
      )}
    />
  );
}

/** What the panel shows before the worktree is shared. */
function NotShared({ session, status }: { session: Session; status: SessionStatus }) {
  const { actions, busy } = session;
  const [code, setCode] = useState("");
  const [created, setCreated] = useState<string | null>(null);
  const probe = status.probe;
  const problems: string[] = [];
  if (probe !== null) {
    if (!probe.isGitRepo) problems.push("This folder is not a git repository.");
    else if (probe.remotes.length === 0)
      problems.push("The repository has no remote. Add one to share.");
    if (probe.error !== null) problems.push(probe.error);
  }
  const blocked = probe !== null && (!probe.isGitRepo || probe.remotes.length === 0);

  const share = async () => {
    const joinCode = await actions.share();
    if (joinCode !== undefined) setCreated(joinCode);
  };
  const join = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = code.trim();
    if (trimmed === "" || busy !== null) return;
    void actions.join(trimmed);
  };

  return (
    <div className="flex flex-col gap-3 p-3">
      <p className="text-sm text-muted-foreground">
        Teammates see your edits and the agent&apos;s edits as they happen, before anyone commits.
      </p>
      {problems.map((problem) => (
        <ErrorBanner key={problem} message={problem} />
      ))}
      <Button
        type="button"
        className="bg-primary text-primary-foreground hover:bg-primary/90"
        disabled={busy !== null || blocked}
        onClick={() => void share()}
      >
        <Icon name="Users" className="size-4" />
        {busy === "share" ? "Sharing…" : "Share this worktree"}
      </Button>
      {created === null ? null : (
        <div className="flex items-center gap-2 rounded-lg border border-border bg-card px-3 py-2">
          <div className="min-w-0 flex-1">
            <p className="text-xs text-muted-foreground">Join code</p>
            <p className="truncate font-mono text-sm" title={created}>
              {created}
            </p>
          </div>
          <CopyButton text={created} />
        </div>
      )}
      <form onSubmit={join} className="flex flex-col gap-2 border-t border-border pt-3">
        <label htmlFor="shared-worktree-join" className="text-xs font-medium text-muted-foreground">
          Join a shared worktree
        </label>
        {probe?.dirty === true ? (
          <p className="text-xs text-destructive">
            This worktree has uncommitted changes. Commit or stash them before you join.
          </p>
        ) : null}
        <div className="flex gap-2">
          <Input
            id="shared-worktree-join"
            value={code}
            onChange={(event) => setCode(event.target.value)}
            placeholder="Paste a join code"
            className="h-8 text-xs"
            disabled={busy !== null}
          />
          <Button
            type="submit"
            variant="outline"
            size="sm"
            disabled={busy !== null || code.trim() === "" || blocked}
          >
            {busy === "join" ? "Joining…" : "Join"}
          </Button>
        </div>
      </form>
    </div>
  );
}

/** Header row of a live session: code, state, and the main controls. */
function SessionHeader({
  session,
  status,
  now,
}: {
  session: Session;
  status: SessionStatus;
  now: number;
}) {
  const { actions, busy } = session;
  const [leaving, setLeaving] = useState(false);
  const [deleteRef, setDeleteRef] = useState(false);
  const summary = summarize(status);
  const paused = status.status === "paused";
  return (
    <div className="flex flex-col gap-2 p-3">
      <div className="flex items-center gap-2">
        <StatusDot tone={summary.tone} />
        <span className="text-sm font-medium">{summary.label}</span>
        {status.role === null ? null : <Badge>{status.role}</Badge>}
        <span className="ml-auto text-xs text-muted-foreground">
          Synced {relativeTime(status.lastSyncAt, now)}
        </span>
      </div>
      {status.joinCode === null ? null : (
        <div className="flex items-center gap-2">
          <span className="min-w-0 flex-1 truncate font-mono text-xs" title={status.joinCode}>
            {status.joinCode}
          </span>
          <CopyButton text={status.joinCode} />
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy !== null}
          onClick={() => void (paused ? actions.resume() : actions.pause())}
        >
          <Icon name={paused ? "Play" : "Pause"} className="size-3" />
          {paused ? "Resume" : "Pause"}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy !== null || paused}
          onClick={() => void actions.syncNow()}
        >
          <Icon name="RefreshCw" className="size-3" />
          {busy === "sync" ? "Syncing…" : "Sync now"}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="text-destructive"
          disabled={busy !== null}
          onClick={() => setLeaving(true)}
        >
          Leave
        </Button>
      </div>
      <ConfirmDialog
        open={leaving}
        onOpenChange={(open) => {
          if (!open && busy !== "leave") setLeaving(false);
        }}
        title="Leave this shared worktree?"
        description="Your files stay as they are. Syncing with teammates stops."
        confirmLabel={busy === "leave" ? "Leaving…" : "Leave"}
        destructive
        busy={busy !== null}
        onConfirm={() => {
          void session.actions.leave(deleteRef).then(() => {
            setLeaving(false);
            setDeleteRef(false);
          });
        }}
      >
        <label className="flex items-center gap-2 text-sm">
          <Checkbox
            checked={deleteRef}
            onCheckedChange={(checked) => setDeleteRef(checked === true)}
            disabled={busy !== null}
          />
          Also delete my remote ref
        </label>
      </ConfirmDialog>
    </div>
  );
}

/** The thread side panel: share, join, and watch a live worktree. */
export function SharedWorktreePanel({
  threadId,
  environmentId,
}: {
  threadId: string;
  environmentId: string | null;
}) {
  const session = useSession(threadId);
  const now = useNow();
  const { status, feed, checkpoints, error, busy, actions, dismissError } = session;

  return (
    <div className="h-full min-h-0 flex-1 overflow-y-auto bg-background text-foreground">
      {error === null ? null : (
        <div className="p-3 pb-0">
          <ErrorBanner message={error} onDismiss={dismissError} />
        </div>
      )}
      {status === null ? (
        <div className="p-3">
          <Placeholder>{error === null ? "Loading…" : "Could not load the status."}</Placeholder>
        </div>
      ) : status.shared && status.status !== "left" ? (
        <>
          <SessionHeader session={session} status={status} now={now} />
          {status.lastError === null ? null : (
            <div className="px-3 pb-3">
              <ErrorBanner message={status.lastError} />
            </div>
          )}
          <PeopleSection peers={status.peers} now={now} />
          <ConflictsSection
            conflicts={status.conflicts}
            busy={busy}
            onResolve={(peer, choice) => void actions.resolve(peer, choice)}
          />
          <FeedSection items={feed} environmentId={environmentId} loading={false} />
          <CheckpointsSection
            checkpoints={checkpoints}
            now={now}
            busy={busy}
            onCheckpoint={() => void actions.checkpointNow()}
            onRewind={actions.rewind}
          />
        </>
      ) : (
        <>
          <NotShared session={session} status={status} />
          {checkpoints.length === 0 ? null : (
            <CheckpointsSection
              checkpoints={checkpoints}
              now={now}
              busy={busy}
              onCheckpoint={() => void actions.checkpointNow()}
              onRewind={actions.rewind}
            />
          )}
        </>
      )}
    </div>
  );
}
