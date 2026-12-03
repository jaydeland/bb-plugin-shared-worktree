import { useState } from "react";
import { experimental_FileLink as FileLink } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Avatar, Badge, ConfirmDialog, Placeholder, Section } from "./bits";
import { clockTime, plural, relativeTime } from "./format";
import type {
  CheckpointRow,
  ConflictRow,
  FeedItem,
  Peer,
} from "./types";

const COLLAPSE_AFTER = 5;

function kindTone(kind: string | null) {
  return kind === "agent" ? "primary" : "muted";
}

/** A file path as a link into the worktree when the environment is known. */
function FilePath({
  path,
  environmentId,
}: {
  path: string;
  environmentId: string | null;
}) {
  if (environmentId === null) {
    return <span className="min-w-0 flex-1 truncate font-mono">{path}</span>;
  }
  return (
    <FileLink
      target={{ kind: "workspace", environmentId, path }}
      className="min-w-0 flex-1 truncate font-mono hover:underline"
      title={path}
    >
      {path}
    </FileLink>
  );
}

/** Everyone in the session with their last activity. */
export function PeopleSection({ peers, now }: { peers: Peer[]; now: number }) {
  return (
    <Section title="People" count={peers.length}>
      {peers.length === 0 ? (
        <Placeholder>No one else has joined yet.</Placeholder>
      ) : (
        <ul className="flex flex-col gap-2">
          {peers.map((peer) => (
            <li key={peer.actorId} className="flex items-center gap-2 text-sm">
              <Avatar name={peer.actorName} />
              <span className="min-w-0 flex-1 truncate">{peer.actorName}</span>
              {peer.isSelf ? <Badge>you</Badge> : null}
              {peer.lastKind === null ? null : (
                <Badge tone={kindTone(peer.lastKind)}>{peer.lastKind}</Badge>
              )}
              <span className="shrink-0 text-xs text-muted-foreground">
                {relativeTime(peer.lastAt, now)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

/** Peers whose edits clash with local edits, with a choice for each. */
export function ConflictsSection({
  conflicts,
  busy,
  onResolve,
}: {
  conflicts: ConflictRow[];
  busy: string | null;
  onResolve: (peerActorId: string, choice: "ours" | "theirs") => void;
}) {
  if (conflicts.length === 0) return null;
  return (
    <Section title="Conflicts" count={conflicts.length}>
      <ul className="flex flex-col gap-2">
        {conflicts.map((conflict) => (
          <li
            key={conflict.peerActorId}
            className="rounded-lg border border-border bg-card p-2 text-xs"
          >
            <p className="mb-1 text-sm">
              <span className="font-medium">{conflict.peerActorName}</span>{" "}
              edited the same {plural(conflict.paths.length, "file")}:
            </p>
            <ul className="mb-2 flex flex-col gap-0.5 font-mono text-muted-foreground">
              {conflict.paths.map((path) => (
                <li key={path} className="truncate" title={path}>
                  {path}
                </li>
              ))}
            </ul>
            <div className="flex gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy !== null}
                onClick={() => onResolve(conflict.peerActorId, "ours")}
              >
                Keep mine
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy !== null}
                onClick={() => onResolve(conflict.peerActorId, "theirs")}
              >
                Take theirs
              </Button>
            </div>
          </li>
        ))}
      </ul>
    </Section>
  );
}

function FeedEntry({
  item,
  environmentId,
}: {
  item: FeedItem;
  environmentId: string | null;
}) {
  const [expanded, setExpanded] = useState(false);
  const hidden = item.paths.length - COLLAPSE_AFTER;
  const shown =
    expanded || hidden <= 0 ? item.paths : item.paths.slice(0, COLLAPSE_AFTER);
  return (
    <li className="rounded-lg border border-border bg-card p-2 text-xs">
      <div className="flex items-center gap-2">
        <span className="shrink-0 text-muted-foreground">
          {clockTime(item.at)}
        </span>
        <span className="min-w-0 flex-1 truncate text-sm font-medium">
          {item.actorName}
          {item.isSelf ? " (you)" : ""}
        </span>
        <Badge tone={kindTone(item.kind)}>{item.kind}</Badge>
      </div>
      {item.turn === null || item.turn === "" ? null : (
        <p className="mt-1 line-clamp-2 text-muted-foreground">{item.turn}</p>
      )}
      {shown.length === 0 ? null : (
        <ul className="mt-1 flex flex-col gap-0.5">
          {shown.map((file) => (
            <li key={file.path} className="flex items-center gap-2">
              <FilePath path={file.path} environmentId={environmentId} />
              <span className="shrink-0 text-muted-foreground">
                {file.status}
              </span>
              <span className="shrink-0 font-mono">
                <span className="text-foreground">+{file.added}</span>{" "}
                <span className="text-muted-foreground">-{file.removed}</span>
              </span>
            </li>
          ))}
        </ul>
      )}
      {hidden > 0 ? (
        <button
          type="button"
          className="mt-1 rounded-sm text-muted-foreground hover:bg-state-hover hover:text-foreground"
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? "Show fewer files" : `Show ${hidden} more files`}
        </button>
      ) : null}
    </li>
  );
}

/** Newest batches of edits from every participant. */
export function FeedSection({
  items,
  environmentId,
  loading,
}: {
  items: FeedItem[];
  environmentId: string | null;
  loading: boolean;
}) {
  return (
    <Section title="Live changes">
      {loading ? (
        <Placeholder>Loading changes…</Placeholder>
      ) : items.length === 0 ? (
        <Placeholder>No changes yet. Edits show up here as they happen.</Placeholder>
      ) : (
        <ul className="flex flex-col gap-2">
          {items.map((item) => (
            <FeedEntry
              key={item.commit}
              item={item}
              environmentId={environmentId}
            />
          ))}
        </ul>
      )}
    </Section>
  );
}

/** Saved points the worktree can return to. */
export function CheckpointsSection({
  checkpoints,
  now,
  busy,
  onCheckpoint,
  onRewind,
}: {
  checkpoints: CheckpointRow[];
  now: number;
  busy: string | null;
  onCheckpoint: () => void;
  onRewind: (index: number) => Promise<unknown>;
}) {
  const [target, setTarget] = useState<CheckpointRow | null>(null);
  const rewinding = busy === "rewind";
  return (
    <Section
      title="Checkpoints"
      count={checkpoints.length}
      action={
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-6 px-2"
          disabled={busy !== null}
          onClick={onCheckpoint}
        >
          {busy === "checkpoint" ? "Saving…" : "Save now"}
        </Button>
      }
    >
      {checkpoints.length === 0 ? (
        <Placeholder>Checkpoints appear at the start and end of each turn.</Placeholder>
      ) : (
        <ul className="flex flex-col gap-1">
          {checkpoints.map((cp) => {
            const files = cp.paths;
            return (
              <li
                key={cp.index}
                className="flex items-center gap-2 text-xs"
              >
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm">{cp.label}</p>
                  <p className="text-muted-foreground">
                    {relativeTime(cp.at, now)} · {plural(files, "file")}
                  </p>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-6 px-2"
                  disabled={busy !== null}
                  onClick={() => setTarget(cp)}
                >
                  Rewind
                </Button>
              </li>
            );
          })}
        </ul>
      )}
      <ConfirmDialog
        open={target !== null}
        onOpenChange={(open) => {
          if (!open && !rewinding) setTarget(null);
        }}
        title="Rewind to this checkpoint?"
        description="Files in this worktree return to this point. A safety checkpoint is taken first."
        confirmLabel={rewinding ? "Rewinding…" : "Rewind"}
        busy={busy !== null}
        onConfirm={() => {
          if (target === null) return;
          void onRewind(target.index).then(() => setTarget(null));
        }}
      >
        {target === null ? null : (
          <p className="text-sm text-muted-foreground">{target.label}</p>
        )}
      </ConfirmDialog>
    </Section>
  );
}
