import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_AUTO_COMPACT_TOKENS, registerAutoCompact } from "./auto-compact.js";
import { PROVIDER_ID } from "./constants.js";

type Thread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["get"]>>;
type EventHandler = (event: { thread: Thread }) => unknown;

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    activeBackgroundAgentCount: 0,
    archivedAt: null,
    canEditMessages: true,
    canRestoreEnvironment: false,
    canSpawnChild: true,
    createdAt: 1,
    deletedAt: null,
    environmentId: "env_1",
    id: "thr_1",
    lastReadAt: null,
    latestAttentionAt: 1,
    lifecycleOwnerThreadId: null,
    originKind: null,
    originPluginId: null,
    parentNotifications: "auto",
    parentThreadId: null,
    pinnedAt: null,
    projectId: "proj_1",
    providerId: PROVIDER_ID,
    queuedMessageCount: 0,
    runtime: { displayStatus: "idle", failure: null },
    sectionId: null,
    sourceThreadId: null,
    status: "idle",
    title: "Test",
    titleFallback: null,
    updatedAt: 1,
    visibility: "visible",
    ...overrides,
  };
}

function createHarness(initialTokens = DEFAULT_AUTO_COMPACT_TOKENS) {
  let threshold = initialTokens;
  const listeners = new Map<string, EventHandler[]>();
  const context = vi.fn(async (_args: { threadId: string }) => ({
    usage: {
      estimated: false,
      modelContextWindow: 1_048_576,
      usedTokens: 0,
    } as { estimated: boolean; modelContextWindow: number; usedTokens: number } | null,
  }));
  const compact = vi.fn(async (_args: { threadId: string }) => ({ status: "in_progress" as const }));
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

  const bb = {
    settings: {
      define: vi.fn(() => ({
        get: vi.fn(async () => ({ autoCompactTokens: threshold })),
      })),
    },
    events: {
      on: vi.fn((name: string, handler: EventHandler) => {
        const list = listeners.get(name) ?? [];
        list.push(handler);
        listeners.set(name, list);
      }),
    },
    sdk: {
      threads: { context, compact },
    },
    log,
  } as unknown as BbPluginApi;

  registerAutoCompact(bb, PROVIDER_ID);

  const emit = async (name: string, thread: Thread) => {
    for (const handler of listeners.get(name) ?? []) {
      await handler({ thread });
    }
  };

  return {
    context,
    compact,
    log,
    emit,
    setThreshold(next: number) {
      threshold = next;
    },
    setUsedTokens(tokens: number | null) {
      context.mockResolvedValue({
        usage:
          tokens === null
            ? null
            : { estimated: false, modelContextWindow: 1_048_576, usedTokens: tokens },
      });
    },
  };
}

describe("registerAutoCompact", () => {
  it("compacts an idle acp-antigravity thread at or above 200,000 tokens", async () => {
    const h = createHarness();
    h.setUsedTokens(200_000);

    await h.emit("thread.idle", makeThread());

    expect(h.compact).toHaveBeenCalledTimes(1);
    expect(h.compact).toHaveBeenCalledWith({ threadId: "thr_1" });
  });

  it("skips threads below the threshold or without usage data", async () => {
    const h = createHarness();
    h.setUsedTokens(199_999);
    await h.emit("thread.idle", makeThread());

    h.setUsedTokens(null);
    await h.emit("thread.idle", makeThread());

    expect(h.compact).not.toHaveBeenCalled();
  });

  it("ignores other providers, archived/deleted threads, queued messages, and active background agents", async () => {
    const h = createHarness();
    h.setUsedTokens(250_000);

    await h.emit("thread.idle", makeThread({ providerId: "codex" }));
    await h.emit("thread.idle", makeThread({ archivedAt: 10 }));
    await h.emit("thread.idle", makeThread({ deletedAt: 10 }));
    await h.emit("thread.idle", makeThread({ queuedMessageCount: 1 }));
    await h.emit("thread.idle", makeThread({ activeBackgroundAgentCount: 1 }));

    expect(h.context).not.toHaveBeenCalled();
    expect(h.compact).not.toHaveBeenCalled();
  });

  it("does not loop on the thread.idle emitted when compaction finishes", async () => {
    const h = createHarness();
    h.setUsedTokens(220_000);

    // First idle triggers compaction.
    await h.emit("thread.idle", makeThread());
    expect(h.compact).toHaveBeenCalledTimes(1);

    // Compaction finishes and emits thread.idle even if usage stays >= threshold.
    await h.emit("thread.idle", makeThread());
    expect(h.compact).toHaveBeenCalledTimes(1);

    // A subsequent user turn completing above threshold can compact again.
    await h.emit("thread.idle", makeThread());
    expect(h.compact).toHaveBeenCalledTimes(2);
  });

  it("clears the post-compaction guard on compact error or thread.failed", async () => {
    const h = createHarness();
    h.setUsedTokens(210_000);
    h.compact.mockRejectedValueOnce(new Error("thread busy"));

    await h.emit("thread.idle", makeThread());
    expect(h.log.warn).toHaveBeenCalledTimes(1);

    // Next idle retries because the failed call did not start a compaction turn.
    await h.emit("thread.idle", makeThread());
    expect(h.compact).toHaveBeenCalledTimes(2);

    // If the compaction turn fails, the guard clears so the next idle is not skipped.
    await h.emit("thread.failed", makeThread());
    await h.emit("thread.idle", makeThread());
    expect(h.compact).toHaveBeenCalledTimes(3);
  });

  it("disables auto-compaction when autoCompactTokens is 0", async () => {
    const h = createHarness(0);
    h.setUsedTokens(500_000);

    await h.emit("thread.idle", makeThread());

    expect(h.context).not.toHaveBeenCalled();
    expect(h.compact).not.toHaveBeenCalled();
  });
});
