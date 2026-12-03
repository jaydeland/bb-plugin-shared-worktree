// bb-plugin-shared-worktree — thread side panel.
//
// Compiled by `bb plugin build` into dist/app.js + dist/app.css. React and
// @get-bb/plugin-sdk/app are provided by the BB app at load time (never bundled).
// The panel talks to server.ts through the typed RPC contract in
// src/server/rpc-contract.ts; the UI lives in src/ui/.
import { definePluginApp } from "@get-bb/plugin-sdk/app";
import type { ExperimentalThreadTabProps } from "@get-bb/plugin-sdk/app";
import { SharedWorktreePanel } from "./src/ui/panel";

function SharedWorktreeTab({ threadId, environment }: ExperimentalThreadTabProps) {
  return (
    <SharedWorktreePanel
      threadId={threadId}
      environmentId={environment?.id ?? null}
    />
  );
}

export default definePluginApp((app) => {
  app.slots.experimental_tab({
    context: { kind: "thread" },
    availability: "fixed",
    id: "shared-worktree",
    title: "Shared",
    icon: "Users",
    tooltip: "Share this worktree live with teammates",
    layout: "flush",
    component: SharedWorktreeTab,
  });
});
