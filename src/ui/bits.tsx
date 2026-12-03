import { useState } from "react";
import type { ReactNode } from "react";
import { experimental_copyToClipboard } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { initial } from "./format";

/** Small pill for kinds and tags. */
export function Badge({
  children,
  tone = "muted",
}: {
  children: ReactNode;
  tone?: "muted" | "primary" | "destructive";
}) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center rounded-sm px-1 text-xs",
        tone === "muted" && "bg-muted text-muted-foreground",
        tone === "primary" && "bg-primary text-primary-foreground",
        tone === "destructive" && "text-destructive",
      )}
    >
      {children}
    </span>
  );
}

/** Round initial for a person. */
export function Avatar({ name }: { name: string }) {
  return (
    <span
      aria-hidden
      className="flex size-6 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-medium text-foreground"
    >
      {initial(name)}
    </span>
  );
}

/** Titled block with a compact heading row and an optional action. */
export function Section({
  title,
  count,
  action,
  children,
}: {
  title: string;
  count?: number;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="border-t border-border px-3 py-3">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="text-xs font-medium uppercase text-muted-foreground">
          {title}
          {count === undefined ? "" : ` (${count})`}
        </h3>
        {action}
      </div>
      {children}
    </section>
  );
}

/** Dashed placeholder for loading and empty states. */
export function Placeholder({ children }: { children: ReactNode }) {
  return (
    <div
      role="status"
      className="rounded-lg border border-dashed border-border px-3 py-4 text-center text-xs text-muted-foreground"
    >
      {children}
    </div>
  );
}

/** Inline error banner with a dismiss button. */
export function ErrorBanner({
  message,
  onDismiss,
}: {
  message: string;
  onDismiss?: () => void;
}) {
  return (
    <div
      role="alert"
      className="flex items-start gap-2 rounded-lg border border-border bg-card px-3 py-2 text-xs text-destructive"
    >
      <Icon name="TriangleAlert" className="mt-0.5 size-4 shrink-0" />
      <span className="min-w-0 flex-1 break-words">{message}</span>
      {onDismiss === undefined ? null : (
        <button
          type="button"
          aria-label="Dismiss"
          className="shrink-0 rounded-sm text-muted-foreground hover:bg-state-hover hover:text-foreground"
          onClick={onDismiss}
        >
          <Icon name="X" className="size-4" />
        </button>
      )}
    </div>
  );
}

/** Copy text to the clipboard and show a short "Copied" state. */
export function CopyButton({
  text,
  label = "Copy",
}: {
  text: string;
  label?: string;
}) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    const ok = await experimental_copyToClipboard({ text });
    if (!ok) return;
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="h-6 gap-1 px-2"
      onClick={() => void copy()}
    >
      <Icon name={copied ? "Check" : "Copy"} className="size-3" />
      {copied ? "Copied" : label}
    </Button>
  );
}

/** Confirm dialog with a message, optional extra content, and a busy lock. */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  destructive = false,
  busy,
  onConfirm,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  confirmLabel: string;
  destructive?: boolean;
  busy: boolean;
  onConfirm: () => void;
  children?: ReactNode;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        {children}
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <Button
            type="button"
            variant={destructive ? "destructive" : "default"}
            size="sm"
            disabled={busy}
            onClick={onConfirm}
          >
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
