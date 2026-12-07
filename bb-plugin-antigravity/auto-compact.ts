// Compacts idle Antigravity threads when their context usage reaches a
// configurable token threshold.
//
// `agy acp` ignores `AGY_CLI_AUTO_COMPACT_OVERRIDE` (only the interactive CLI
// store reads it), so this handler watches `thread.idle` for `acp-antigravity`
// threads, reads live context usage from bb, and triggers bb's native
// `/compact` operation between turns.

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const DEFAULT_AUTO_COMPACT_TOKENS = 200_000;

export function registerAutoCompact(bb: BbPluginApi, providerId: string): void {
  const settings = bb.settings.define({
    autoCompactTokens: {
      type: "number",
      label: "Auto-compact at tokens",
      description:
        "Compact idle Antigravity threads when context usage reaches this many tokens. Set to 0 to disable.",
      experimental_schema: z.number().int().min(0),
      default: DEFAULT_AUTO_COMPACT_TOKENS,
    },
  });

  const inFlight = new Set<string>();
  const awaitingCompactionIdle = new Set<string>();

  const clearPending = ({ thread }: { thread: { id: string } }) => {
    awaitingCompactionIdle.delete(thread.id);
  };

  bb.events.on("thread.failed", clearPending);
  bb.events.on("thread.archived", clearPending);
  bb.events.on("thread.deleted", clearPending);

  bb.events.on("thread.idle", async ({ thread }) => {
    if (thread.providerId !== providerId) return;
    if (awaitingCompactionIdle.delete(thread.id)) return;
    if (inFlight.has(thread.id)) return;
    if (
      thread.archivedAt !== null ||
      thread.deletedAt !== null ||
      thread.queuedMessageCount > 0 ||
      thread.activeBackgroundAgentCount > 0
    ) {
      return;
    }

    inFlight.add(thread.id);
    try {
      const { autoCompactTokens } = await settings.get();
      if (autoCompactTokens <= 0) return;

      const { usage } = await bb.sdk.threads.context({ threadId: thread.id });
      if (usage === null || usage.usedTokens < autoCompactTokens) return;

      awaitingCompactionIdle.add(thread.id);
      try {
        await bb.sdk.threads.compact({ threadId: thread.id });
        bb.log.info(
          `Auto-compacting thread ${thread.id} at ${usage.usedTokens.toLocaleString("en-US")} tokens (threshold ${autoCompactTokens.toLocaleString("en-US")}).`,
        );
      } catch (error) {
        awaitingCompactionIdle.delete(thread.id);
        bb.log.warn(`Auto-compact skipped for thread ${thread.id}: ${String(error)}`);
      }
    } catch (error) {
      bb.log.warn(`Could not read context usage for thread ${thread.id}: ${String(error)}`);
    } finally {
      inFlight.delete(thread.id);
    }
  });
}
