// Recovery from failed and interrupted threads: error classification,
// retries after transient failures, and resumes after interrupted turns.

import { type BoardNode, LIVE_INTENT, oneLine, type Run } from "./board.js";
import { message } from "./shared.js";
import type { Runtime } from "./runtime.js";

export const RETRY_LIMIT = 3;
export const BG_RETRY_LIMIT = 10;
export const STARTUP_RESUME_DELAY_MS = 3_000;
const RAPID_TURN_MS = 10_000;
const RAPID_WINDOW_MS = 30_000;
const RAPID_REMINDER_THRESHOLD = 2;
export const TRANSIENT_RETRY_DELAYS_MS = [60_000] as const;
export const NETWORK_RETRY_DELAYS_MS = [60_000, 300_000, 600_000] as const;
const LIMIT_ERROR_PATTERN = /\b(overloaded|rate[\s_-]?limit(?:ed|s)?|too many requests|429|529)\b/i;
/** A thread that met a provider limit waits longer between tries than one that met another transient error. */
export const LIMIT_RETRY_DELAYS_MS = [60_000, 300_000, 600_000] as const;
const GENERIC_ERROR_PATTERN =
  /^(provider error|unknown error|turn failed|error|failed|request failed|api error|internal error|an error occurred|something went wrong)\.?$/i;
const NETWORK_ERROR_PATTERN =
  /\b(enotfound|eai_again|econnreset|econnrefused|etimedout|epipe|enetunreach|ehostunreach|socket hang up|connection reset|connection closed|connection failed|stream disconnected|fetch failed)\b|\bcan'?t reach the api server\b/i;
const TRANSIENT_ERROR_PATTERN =
  /\b(econnreset|econnrefused|etimedout|epipe|eai_again|enotfound|enetunreach|ehostunreach|socket hang up|connection reset|connection closed|connection failed|stream disconnected|fetch failed|overloaded|service unavailable|bad gateway|gateway timeout|internal server error|5xx|(?:http(?:\/[\d.]+)?|status(?:[_\s]?code)?|code|error|returned|with)\s*[:=]?\s*5\d{2}|50[234]|529)\b|^\s*5\d{2}\b|\bcan'?t reach the api server\b/i;

function isGenericError(text: string | null | undefined): boolean {
  const trimmed = text?.trim() ?? "";
  return !trimmed || GENERIC_ERROR_PATTERN.test(trimmed);
}

function isNetworkError(text: string): boolean {
  return NETWORK_ERROR_PATTERN.test(text);
}

function isTransientError(text: string): boolean {
  return TRANSIENT_ERROR_PATTERN.test(text);
}

function joinError(primary: string, detail: string): string {
  const a = primary.trim();
  const b = detail.trim();
  if (!a) return b;
  if (!b) return a;
  if (a.toLowerCase().includes(b.toLowerCase())) return a;
  if (b.toLowerCase().includes(a.toLowerCase())) return b;
  if (/^unknown error\.?$/i.test(a)) return b;
  return `${a}: ${b}`;
}

interface PendingRetry {
  runId: string;
  threadId: string;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingResume {
  runId: string;
  threadId: string;
  timer: ReturnType<typeof setTimeout>;
}

interface TurnInterruption {
  reason: string;
  key: string | null;
  at: number | null;
}

interface PlannerInterruption {
  interruptedAt: number;
  interruptedReason: string;
  interruptedKey: string | null;
  interruptedResumedAt?: number | null;
  interruptedResumedKey?: string | null;
}

interface RapidIdleState {
  lastReminderAt: number;
  windowStartAt: number;
  rapidCount: number;
  retriesBeforeBurst: number;
  backgroundRetriesBeforeBurst: number;
}

function plannerInterruptionKey(runId: string): string {
  return `planner-interrupted:${runId}`;
}

function eventIdentity(row: unknown): { key: string | null; at: number | null } {
  const r = row as { seq?: unknown; id?: unknown; createdAt?: unknown };
  const at = typeof r.createdAt === "number" ? r.createdAt : null;
  if (typeof r.seq === "number") return { key: `seq:${r.seq}`, at };
  if (typeof r.id === "string" && r.id) return { key: `id:${r.id}`, at };
  if (at !== null) return { key: `at:${at}`, at };
  return { key: null, at };
}

function isAlreadyResumed(
  state: {
    interruptedAt?: unknown;
    interruptedResumedAt?: unknown;
    interruptedResumedKey?: unknown;
  },
  key: string | null,
): boolean {
  const interruptedAt = typeof state.interruptedAt === "number" ? state.interruptedAt : 0;
  const resumedAt = typeof state.interruptedResumedAt === "number" ? state.interruptedResumedAt : 0;
  const resumedKey = typeof state.interruptedResumedKey === "string" ? state.interruptedResumedKey : null;
  if (key && resumedKey && key === resumedKey) return true;
  if (interruptedAt > 0 && resumedAt >= interruptedAt) return true;
  return false;
}

export function evaluateRapidIdle(
  node: BoardNode,
  now: number,
  retries: number,
  backgroundRetries: number,
): { triggered: true; restoreRetries: number; restoreBackgroundRetries: number } | { triggered: false; nextState: RapidIdleState } {
  const prev = node.data.rapidIdle as RapidIdleState | null | undefined;
  const endedAtOnce = prev != null && now - prev.lastReminderAt <= RAPID_TURN_MS;
  const withinWindow = prev != null && now - prev.windowStartAt <= RAPID_WINDOW_MS;
  if (endedAtOnce && withinWindow) {
    const nextCount = prev.rapidCount + 1;
    if (nextCount >= RAPID_REMINDER_THRESHOLD) {
      return {
        triggered: true,
        restoreRetries: prev.retriesBeforeBurst,
        restoreBackgroundRetries: prev.backgroundRetriesBeforeBurst,
      };
    }
    return {
      triggered: false,
      nextState: {
        lastReminderAt: now,
        windowStartAt: prev.windowStartAt,
        rapidCount: nextCount,
        retriesBeforeBurst: prev.retriesBeforeBurst,
        backgroundRetriesBeforeBurst: prev.backgroundRetriesBeforeBurst,
      },
    };
  }
  return {
    triggered: false,
    nextState: {
      lastReminderAt: now,
      windowStartAt: now,
      rapidCount: 0,
      retriesBeforeBurst: retries,
      backgroundRetriesBeforeBurst: backgroundRetries,
    },
  };
}

function isThreadReadyToResume(thread: {
  status?: string;
  archivedAt?: number | null;
  deletedAt?: number | null;
  runtime?: { displayStatus?: string };
}): boolean {
  if (thread.status !== "idle") return false;
  if (thread.archivedAt != null || thread.deletedAt != null) return false;
  const display = thread.runtime?.displayStatus;
  if (display && display !== "idle") return false;
  return true;
}

/** What the recovery module adds to the runtime. */
export interface RecoveryApi {
  pendingRetries: Map<number, PendingRetry>;
  pendingResumes: Map<string, PendingResume>;
  questionReminders: Map<number, ReturnType<typeof setTimeout>>;
  /** Threads the plugin is stopping on purpose, so their idle events are ignored. */
  stoppingThreads: Set<string>;
  cancelPendingRetry(nodeId: number): void;
  cancelPendingRetriesForRun(runId: string): void;
  cancelPendingResume(threadId: string): void;
  cancelPendingResumesForRun(runId: string): void;
  getPlannerInterruption(runId: string): Promise<PlannerInterruption | null>;
  setPlannerInterruption(runId: string, value: PlannerInterruption): Promise<void>;
  clearPlannerInterruption(runId: string): Promise<void>;
  readInterruption(threadId: string): Promise<TurnInterruption | null>;
  hasActiveBackgroundJob(thread: { id: string; activeBackgroundAgentCount?: number }): Promise<boolean>;
  readFailureCause(
    thread: { id: string; runtime?: { displayStatus?: string } },
    eventError: string | null | undefined,
  ): Promise<{ cause: string; transient: boolean; network: boolean; limited: boolean }>;
  failWorkerIntent(run: Run, intent: BoardNode, cause: string): Promise<void>;
  failReviewerNode(review: BoardNode, cause: string): Promise<void>;
  scheduleTransientRetry(spec: {
    role: "worker" | "reviewer";
    run: Run;
    node: BoardNode;
    threadId: string;
    cause: string;
    delayMs: number;
    attempt: number;
    maxAttempts: number;
    fallbackPrompt: string;
  }): void;
  schedulePlannerResume(runId: string, threadId: string, delayMs: number): void;
  resumeInterruptedOnStartup(runIds: string[]): Promise<void>;
  handleInterruptedNode(
    role: "worker" | "reviewer",
    node: BoardNode,
    run: Run | null,
    interruption: TurnInterruption,
    extraData?: Record<string, unknown>,
  ): Promise<void>;
}

export function createRecovery(rt: Runtime): RecoveryApi {
  const { bb, board } = rt;

  const INTERRUPTED_TURN_STATUSES = new Set(["interrupted", "canceled", "cancelled", "aborted"]);
  const TRANSIENT_ERROR_CATEGORIES = new Set(["overloaded", "connection-failed", "stream-disconnected", "internal"]);
  const NETWORK_ERROR_CATEGORIES = new Set(["connection-failed", "stream-disconnected"]);
  const LIMIT_ERROR_CATEGORIES = new Set(["overloaded", "rate-limit"]);

  const pendingRetries = new Map<number, PendingRetry>();
  const pendingResumes = new Map<string, PendingResume>();
  const questionReminders = new Map<number, ReturnType<typeof setTimeout>>();
  const stoppingThreads = new Set<string>();
  const resumingThreads = new Set<string>();

  function cancelPendingRetry(nodeId: number): void {
    const pending = pendingRetries.get(nodeId);
    if (!pending) return;
    clearTimeout(pending.timer);
    pendingRetries.delete(nodeId);
    const node = board.getNode(nodeId);
    if (node && node.data.nextRetryAt) {
      board.updateNode(nodeId, { data: { nextRetryAt: null } });
    }
  }

  function cancelPendingRetriesForRun(runId: string): void {
    for (const [nodeId, pending] of pendingRetries) {
      if (pending.runId === runId) cancelPendingRetry(nodeId);
    }
  }

  function cancelPendingResume(threadId: string): void {
    const pending = pendingResumes.get(threadId);
    if (!pending) return;
    clearTimeout(pending.timer);
    pendingResumes.delete(threadId);
  }

  function cancelPendingResumesForRun(runId: string): void {
    for (const [threadId, pending] of pendingResumes) {
      if (pending.runId === runId) cancelPendingResume(threadId);
    }
  }

  async function getPlannerInterruption(runId: string): Promise<PlannerInterruption | null> {
    if (rt.disposed) return null;
    try {
      return (await bb.storage.kv.get<PlannerInterruption>(plannerInterruptionKey(runId))) ?? null;
    } catch {
      return null;
    }
  }

  async function setPlannerInterruption(runId: string, value: PlannerInterruption): Promise<void> {
    if (rt.disposed) return;
    try {
      await bb.storage.kv.set(plannerInterruptionKey(runId), value);
    } catch {
      // Ignore storage errors during shutdown.
    }
  }

  async function clearPlannerInterruption(runId: string): Promise<void> {
    if (rt.disposed) return;
    try {
      await bb.storage.kv.delete(plannerInterruptionKey(runId));
    } catch {
      // Ignore storage errors during shutdown.
    }
  }

  async function readInterruption(threadId: string): Promise<TurnInterruption | null> {
    if (rt.disposed) return null;
    try {
      const rows = await bb.sdk.threads.events.list({
        threadId,
        types: ["turn/completed", "system/thread/interrupted", "turn/started", "client/turn/requested"],
        order: "desc",
        limit: "10",
      });
      let interruptedTurn: TurnInterruption | null = null;
      for (const row of rows) {
        if (row.type === "system/thread/interrupted") {
          const data = row.data as { reason?: unknown } | undefined;
          const reason = typeof data?.reason === "string" && data.reason ? data.reason : "manual-stop";
          const { key, at } = eventIdentity(row);
          return {
            reason,
            key: key ?? interruptedTurn?.key ?? null,
            at: at ?? interruptedTurn?.at ?? null,
          };
        }
        if (row.type === "turn/completed") {
          if (interruptedTurn) return interruptedTurn;
          const data = row.data as { status?: unknown } | undefined;
          const status = typeof data?.status === "string" ? data.status.toLowerCase() : "";
          if (INTERRUPTED_TURN_STATUSES.has(status)) {
            const { key, at } = eventIdentity(row);
            interruptedTurn = { reason: status, key, at };
            continue;
          }
          return null;
        }
        if (row.type === "turn/started" || row.type === "client/turn/requested") {
          return interruptedTurn;
        }
      }
      return interruptedTurn;
    } catch {
      return null;
    }
  }

  async function hasActiveBackgroundJob(thread: { id: string; activeBackgroundAgentCount?: number }): Promise<boolean> {
    if ((thread.activeBackgroundAgentCount ?? 0) > 0) return true;
    try {
      const rows = await bb.sdk.threads.events.list({
        threadId: thread.id,
        types: ["item/started", "item/completed", "item/backgroundTask/progress", "item/backgroundTask/completed"],
        order: "desc",
        limit: "50",
      });
      const seen = new Set<string>();
      for (const row of rows) {
        const item = (row.data as { item?: { id?: unknown; type?: unknown; taskStatus?: unknown } } | undefined)?.item;
        if (!item || item.type !== "backgroundTask" || typeof item.id !== "string") continue;
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        if (row.type === "item/backgroundTask/completed" || row.type === "item/completed") continue;
        if (item.taskStatus === "running" || item.taskStatus === "pending") return true;
      }
    } catch {
      // Fall back to standard idle retry counting when events cannot be read.
    }
    return false;
  }

  async function readFailureCause(
    thread: { id: string; runtime?: { displayStatus?: string } },
    eventError: string | null | undefined,
  ): Promise<{ cause: string; transient: boolean; network: boolean; limited: boolean }> {
    const texts: string[] = [];
    const addText = (value: unknown) => {
      if (typeof value === "string" && value.trim()) texts.push(value.trim());
    };
    const trimmedEventError = eventError?.trim() ?? "";
    addText(trimmedEventError);

    let terminalSpecific = "";
    let retrySpecific = "";
    let genericEventCause = "";
    let structuredTransient = false;
    let structuredNetwork = false;
    let structuredLimit = false;
    let explicitPermanent = false;
    let seenFailedTurn = false;

    const recordEventText = (msg: string, detail: string, isRetry: boolean) => {
      let picked = "";
      if (!isGenericError(msg) && !isGenericError(detail)) {
        picked = joinError(msg, detail);
      } else if (!isGenericError(detail)) {
        picked = msg && !/^unknown error\.?$/i.test(msg) ? joinError(msg, detail) : detail;
      } else if (!isGenericError(msg)) {
        picked = msg;
      } else {
        picked = msg || detail;
      }
      if (!picked) return;
      if (!isGenericError(picked)) {
        if (!isRetry && !terminalSpecific) terminalSpecific = picked;
        else if (isRetry && !retrySpecific) retrySpecific = picked;
      } else if (!genericEventCause) {
        genericEventCause = picked;
      }
    };

    try {
      const rows = await bb.sdk.threads.events.list({
        threadId: thread.id,
        types: ["provider/error", "system/error", "turn/completed"],
        order: "desc",
        limit: "10",
      });
      for (const row of rows) {
        if (row.type === "turn/completed") {
          const data = row.data as { status?: unknown; error?: unknown };
          if (data.status !== "failed") break;
          if (seenFailedTurn) break;
          seenFailedTurn = true;
          let errMsg = "";
          let errDetail = "";
          if (typeof data.error === "string") {
            errMsg = data.error.trim();
          } else if (data.error && typeof data.error === "object") {
            const errObj = data.error as { message?: unknown; detail?: unknown };
            errMsg = typeof errObj.message === "string" ? errObj.message.trim() : "";
            errDetail = typeof errObj.detail === "string" ? errObj.detail.trim() : "";
          }
          addText(errMsg);
          addText(errDetail);
          recordEventText(errMsg, errDetail, false);
        } else if (row.type === "provider/error") {
          const data = row.data as {
            message?: unknown;
            detail?: unknown;
            willRetry?: unknown;
            errorInfo?: { category?: unknown; httpStatusCode?: unknown };
          };
          const isRetry = data.willRetry === true;
          if (isRetry && explicitPermanent) continue;
          const msg = typeof data.message === "string" ? data.message.trim() : "";
          const detail = typeof data.detail === "string" ? data.detail.trim() : "";
          addText(msg);
          addText(detail);
          recordEventText(msg, detail, isRetry);
          const category = typeof data.errorInfo?.category === "string" ? data.errorInfo.category : "";
          const code = typeof data.errorInfo?.httpStatusCode === "number" ? data.errorInfo.httpStatusCode : null;
          if (NETWORK_ERROR_CATEGORIES.has(category)) structuredNetwork = true;
          if (LIMIT_ERROR_CATEGORIES.has(category) || code === 429 || code === 529) structuredLimit = true;
          if (TRANSIENT_ERROR_CATEGORIES.has(category) || LIMIT_ERROR_CATEGORIES.has(category) || (code !== null && code >= 500 && code < 600)) {
            structuredTransient = true;
          } else if (!isRetry && category && category !== "unknown") {
            explicitPermanent = true;
          }
        } else if (row.type === "system/error") {
          const data = row.data as { message?: unknown; detail?: unknown };
          const msg = typeof data.message === "string" ? data.message.trim() : "";
          const detail = typeof data.detail === "string" ? data.detail.trim() : "";
          addText(msg);
          addText(detail);
          recordEventText(msg, detail, false);
        }
      }
    } catch {
      // Ignore event-read errors and fall back to output/status.
    }

    let outputSpecific = "";
    if (isGenericError(trimmedEventError) && !terminalSpecific) {
      try {
        const output = await bb.sdk.threads.output({ threadId: thread.id });
        const trimmed = output.output?.trim() ? oneLine(output.output, 300) : "";
        if (trimmed) {
          addText(trimmed);
          if (!isGenericError(trimmed)) outputSpecific = trimmed;
        }
      } catch {
        // Ignore output-read errors.
      }
    }

    const eventSpecific = terminalSpecific || outputSpecific || retrySpecific;
    let cause = "";
    if (!isGenericError(trimmedEventError)) {
      cause = eventSpecific ? joinError(trimmedEventError, eventSpecific) : trimmedEventError;
    } else if (eventSpecific) {
      cause = trimmedEventError ? joinError(trimmedEventError, eventSpecific) : eventSpecific;
    } else {
      cause = trimmedEventError || genericEventCause;
    }

    if (!cause) {
      try {
        const current = await bb.sdk.threads.get({ threadId: thread.id });
        const display = current.runtime?.displayStatus;
        if (display && display !== "error") cause = `thread status: ${display}`;
      } catch {
        // Ignore thread-read errors.
      }
    }
    if (!cause && thread.runtime?.displayStatus && thread.runtime.displayStatus !== "error") {
      cause = `thread status: ${thread.runtime.displayStatus}`;
    }
    if (!cause) cause = "unknown error";

    const network = structuredNetwork || texts.some(isNetworkError);
    // The provider is refusing work for now: a retry helps, and so does starting no new threads.
    const limited = structuredLimit || texts.some((text) => LIMIT_ERROR_PATTERN.test(text));
    const transient = structuredTransient || network || limited || texts.some(isTransientError);
    return { cause, transient, network, limited };
  }

  async function retryFailedThread(threadId: string, cause: string, fallbackPrompt: string): Promise<boolean> {
    try {
      if (typeof bb.sdk.threads.retry === "function") {
        await bb.sdk.threads.retry({
          threadId,
          reason: oneLine(`Blackboard retry after transient error: ${cause}`, 200),
        });
        return true;
      }
    } catch (error) {
      const msg = message(error);
      if (/retry_already_queued/i.test(msg)) return true;
      bb.log.warn(`threads.retry failed for ${threadId}: ${msg}`);
    }
    try {
      await rt.sendText(threadId, fallbackPrompt, "steer-if-active");
      return true;
    } catch (error) {
      bb.log.warn(`could not retry failed thread ${threadId}: ${message(error)}`);
      return false;
    }
  }

  async function failWorkerIntent(run: Run, intent: BoardNode, cause: string): Promise<void> {
    cancelPendingRetry(intent.id);
    await rt.savePartial(run, intent);
    const blocked = board.finishIntent(intent.id, {
      status: "blocked",
      summary: "",
      origin: "blackboard",
      error: `the worker thread failed: ${cause}`,
    });
    await rt.archiveChildThread(blocked);
    const latestRun = board.getRun(run.id) ?? run;
    if (latestRun.status === "running") {
      await rt.notifyPlanner(
        latestRun,
        `[Blackboard] Worker for intent #${intent.id} (${oneLine(intent.summary, 120)}) failed: ${oneLine(cause, 300)}`,
        [intent.id],
      );
    }
    await rt.pump(intent.runId);
  }

  async function failReviewerNode(review: BoardNode, cause: string): Promise<void> {
    cancelPendingRetry(review.id);
    const failed = board.failReview(review.id, `the reviewer thread failed: ${cause}`);
    await rt.archiveChildThread(failed);
    // The planner hears once, when the last part of the review has ended.
    await rt.settleNotices(review.runId);
  }

  function scheduleTransientRetry(spec: {
    role: "worker" | "reviewer";
    run: Run;
    node: BoardNode;
    threadId: string;
    cause: string;
    delayMs: number;
    attempt: number;
    maxAttempts: number;
    fallbackPrompt: string;
  }): void {
    cancelPendingRetry(spec.node.id);
    board.updateNode(spec.node.id, {
      data: {
        errorRetries: spec.attempt,
        nextRetryAt: Date.now() + spec.delayMs,
        lastError: spec.cause,
      },
    });
    bb.log.info(
      `run ${spec.run.id}: ${spec.role} #${spec.node.id} (${spec.threadId}) failed with transient error; retrying in ${Math.round(spec.delayMs / 1000)}s (attempt ${spec.attempt}/${spec.maxAttempts}): ${oneLine(spec.cause, 200)}`,
    );
    const timer = setTimeout(() => {
      pendingRetries.delete(spec.node.id);
      if (rt.disposed) return;
      void (async () => {
        const freshRun = board.getRun(spec.run.id);
        const freshNode = board.getNode(spec.node.id);
        if (!freshRun || freshRun.status !== "running" || !freshNode || !freshNode.threadId) return;
        const stillLive =
          spec.role === "worker"
            ? (LIVE_INTENT as readonly string[]).includes(freshNode.status)
            : freshNode.status === "running";
        if (!stillLive) return;
        board.updateNode(freshNode.id, { data: { nextRetryAt: null } });
        const retried = await retryFailedThread(freshNode.threadId, spec.cause, spec.fallbackPrompt);
        if (retried) return;
        const afterRun = board.getRun(spec.run.id);
        const afterNode = board.getNode(spec.node.id);
        if (!afterRun || !afterNode) return;
        if (spec.role === "worker") {
          if ((LIVE_INTENT as readonly string[]).includes(afterNode.status)) {
            await failWorkerIntent(afterRun, afterNode, spec.cause);
          }
        } else if (afterNode.status === "running") {
          await failReviewerNode(afterNode, spec.cause);
        }
      })();
    }, spec.delayMs);
    timer.unref?.();
    pendingRetries.set(spec.node.id, { runId: spec.run.id, threadId: spec.threadId, timer });
  }

  async function resumeInterruptedNode(role: "worker" | "reviewer", runId: string, nodeId: number): Promise<void> {
    if (rt.disposed) return;
    const run = board.getRun(runId);
    const node = board.getNode(nodeId);
    if (!run || run.status !== "running" || !node || !node.threadId) return;
    if (node.status !== "running") return;
    const threadId = node.threadId;
    if (resumingThreads.has(threadId) || stoppingThreads.has(threadId)) return;

    const existingInterruptedAt = typeof node.data.interruptedAt === "number" ? node.data.interruptedAt : null;
    const existingKey = typeof node.data.interruptedKey === "string" ? node.data.interruptedKey : null;
    if (existingInterruptedAt !== null && isAlreadyResumed(node.data, existingKey)) return;

    let thread: Awaited<ReturnType<typeof bb.sdk.threads.get>>;
    try {
      thread = await bb.sdk.threads.get({ threadId });
    } catch {
      return;
    }
    if (rt.disposed || !isThreadReadyToResume(thread)) return;

    let interruptedAt = existingInterruptedAt;
    let interruptedKey = existingKey;
    let interruptedReason = typeof node.data.interruptedReason === "string" ? node.data.interruptedReason : null;

    if (interruptedAt === null) {
      const detected = await readInterruption(threadId);
      if (rt.disposed || !detected) return;
      if (isAlreadyResumed(node.data, detected.key)) return;
      interruptedAt = detected.at ?? Date.now();
      interruptedKey = detected.key;
      interruptedReason = detected.reason;
    }

    const freshRun = board.getRun(runId);
    const freshNode = board.getNode(nodeId);
    if (!freshRun || freshRun.status !== "running" || !freshNode || freshNode.status !== "running" || freshNode.threadId !== threadId) return;
    if (isAlreadyResumed(freshNode.data, interruptedKey)) return;

    resumingThreads.add(threadId);
    try {
      const prompt =
        role === "worker"
          ? "[Blackboard] Your turn was interrupted by a restart before you called blackboard_finish_intent, so your intent is still open. Continue from where you left off, record what you found, and call blackboard_finish_intent."
          : "[Blackboard] Your review turn was interrupted by a restart before you called blackboard_submit_review. Continue judging from where you left off and submit your verdict.";
      await rt.sendText(threadId, prompt, "steer-if-active");
      const now = Date.now();
      board.updateNode(nodeId, {
        data: {
          interruptedAt,
          ...(interruptedReason ? { interruptedReason } : {}),
          interruptedKey,
          interruptedResumedAt: Math.max(now, interruptedAt),
          interruptedResumedKey: interruptedKey,
        },
      });
      bb.log.info(`run ${runId}: resumed interrupted ${role} #${nodeId} (${threadId})`);
    } catch (error) {
      bb.log.warn(`could not resume interrupted ${role} #${nodeId} (${threadId}): ${message(error)}`);
    } finally {
      resumingThreads.delete(threadId);
    }
  }

  async function resumeInterruptedPlanner(runId: string): Promise<void> {
    if (rt.disposed) return;
    const run = board.getRun(runId);
    if (!run || run.status !== "running" || !run.plannerThreadId) return;
    const threadId = run.plannerThreadId;
    if (resumingThreads.has(threadId) || stoppingThreads.has(threadId)) return;

    const saved = await getPlannerInterruption(runId);
    if (rt.disposed) return;
    const hasRecorded = saved != null && saved.interruptedAt > 0;
    if (hasRecorded && isAlreadyResumed(saved, saved.interruptedKey)) return;

    let thread: Awaited<ReturnType<typeof bb.sdk.threads.get>>;
    try {
      thread = await bb.sdk.threads.get({ threadId });
    } catch {
      return;
    }
    if (rt.disposed || !isThreadReadyToResume(thread)) return;

    let interruptedAt = hasRecorded ? saved.interruptedAt : 0;
    let interruptedKey = hasRecorded ? saved.interruptedKey : null;
    let interruptedReason = hasRecorded ? saved.interruptedReason : "";
    if (!hasRecorded) {
      const detected = await readInterruption(threadId);
      if (rt.disposed || !detected) return;
      if (saved && isAlreadyResumed(saved, detected.key)) return;
      interruptedAt = detected.at ?? Date.now();
      interruptedKey = detected.key;
      interruptedReason = detected.reason;
    }

    const freshRun = board.getRun(runId);
    if (!freshRun || freshRun.status !== "running" || freshRun.plannerThreadId !== threadId) return;

    resumingThreads.add(threadId);
    try {
      await rt.sendText(
        threadId,
        `[Blackboard] Your turn was interrupted by a restart. Check blackboard_overview and continue managing run ${runId}.`,
        "steer-if-active",
      );
      const now = Date.now();
      await setPlannerInterruption(runId, {
        interruptedAt,
        interruptedReason,
        interruptedKey,
        interruptedResumedAt: Math.max(now, interruptedAt),
        interruptedResumedKey: interruptedKey,
      });
      bb.log.info(`run ${runId}: resumed interrupted planner (${threadId})`);
    } catch (error) {
      bb.log.warn(`could not resume interrupted planner of ${runId} (${threadId}): ${message(error)}`);
    } finally {
      resumingThreads.delete(threadId);
    }
  }

  function scheduleNodeResume(role: "worker" | "reviewer", runId: string, nodeId: number, threadId: string, delayMs: number): void {
    cancelPendingResume(threadId);
    const timer = setTimeout(() => {
      pendingResumes.delete(threadId);
      void resumeInterruptedNode(role, runId, nodeId);
    }, delayMs);
    timer.unref?.();
    pendingResumes.set(threadId, { runId, threadId, timer });
  }

  function schedulePlannerResume(runId: string, threadId: string, delayMs: number): void {
    cancelPendingResume(threadId);
    const timer = setTimeout(() => {
      pendingResumes.delete(threadId);
      void resumeInterruptedPlanner(runId);
    }, delayMs);
    timer.unref?.();
    pendingResumes.set(threadId, { runId, threadId, timer });
  }

  async function resumeInterruptedOnStartup(runIds: string[]): Promise<void> {
    if (rt.disposed) return;
    for (const runId of runIds) {
      if (rt.disposed) return;
      const run = board.getRun(runId);
      if (!run || run.status !== "running") continue;
      for (const intent of board.listNodes(run.id, "intent", { statuses: ["running"] })) {
        if (rt.disposed) return;
        await resumeInterruptedNode("worker", run.id, intent.id);
      }
      for (const review of board.liveReviews(run.id)) {
        if (rt.disposed) return;
        await resumeInterruptedNode("reviewer", run.id, review.id);
      }
      // A reload drops the merge queue and the digest timer; the board still holds what they need.
      for (const intent of board.listNodes(run.id, "intent", { statuses: ["merging"] })) rt.scheduleGate(run.id, intent.id);
      // A pause of dispatch is on the board; its timer is not.
      rt.armBackoff(run.id);
      await rt.settleNotices(run.id);
      if (rt.disposed) return;
      await resumeInterruptedPlanner(run.id);
    }
  }

  async function handleInterruptedNode(
    role: "worker" | "reviewer",
    node: BoardNode,
    run: Run | null,
    interruption: TurnInterruption,
    extraData: Record<string, unknown> = {},
  ): Promise<void> {
    const now = Date.now();
    const prevInterruptedAt = typeof node.data.interruptedAt === "number" ? node.data.interruptedAt : null;
    const prevKey = typeof node.data.interruptedKey === "string" ? node.data.interruptedKey : null;
    const isSameInterruption =
      prevInterruptedAt !== null &&
      (interruption.key !== null && prevKey !== null ? prevKey === interruption.key : true);
    const alreadyNotified = typeof node.data.interruptedNotifiedAt === "number" && isSameInterruption;
    const interruptedAt = isSameInterruption ? prevInterruptedAt : (interruption.at ?? now);

    board.updateNode(node.id, {
      data: {
        ...extraData,
        rapidIdle: null,
        interruptedAt,
        interruptedReason: interruption.reason,
        interruptedKey: interruption.key,
        ...(alreadyNotified ? {} : { interruptedNotifiedAt: now }),
        ...(isSameInterruption ? {} : { interruptedResumedAt: null }),
      },
    });

    if (run?.status === "running" && !alreadyNotified) {
      const notice =
        role === "worker"
          ? interruption.reason === "rapid-idle"
            ? `[Blackboard] The worker of intent #${node.id} was interrupted mid-turn (repeated reminders ended immediately). Steer it with blackboard_steer to continue, or stop it with blackboard_stop_intent.`
            : interruption.reason === "host-daemon-restarted"
              ? `[Blackboard] The worker of intent #${node.id} was interrupted mid-turn (host daemon restarted). Blackboard will resume it shortly, or you can steer or stop it.`
              : `[Blackboard] The worker of intent #${node.id} was stopped manually mid-turn. Steer it with blackboard_steer to continue, or stop it with blackboard_stop_intent.`
          : interruption.reason === "rapid-idle"
            ? `[Blackboard] The reviewer of review #${node.id} was interrupted mid-turn (repeated reminders ended immediately). Tell ${node.threadId ? `@thread:${node.threadId}` : "it"} to continue, or wait for it to resume.`
            : interruption.reason === "host-daemon-restarted"
              ? `[Blackboard] The reviewer of review #${node.id} was interrupted mid-turn (host daemon restarted). Blackboard will resume it shortly.`
              : `[Blackboard] The reviewer of review #${node.id} was stopped manually mid-turn. Tell ${node.threadId ? `@thread:${node.threadId}` : "it"} to continue, or wait for it to resume.`;
      await rt.notifyPlanner(run, notice);
    }

    if (run?.status === "running" && interruption.reason === "host-daemon-restarted" && node.threadId) {
      scheduleNodeResume(role, run.id, node.id, node.threadId, STARTUP_RESUME_DELAY_MS);
    }
  }

  return { pendingRetries, pendingResumes, questionReminders, stoppingThreads, cancelPendingRetry, cancelPendingRetriesForRun, cancelPendingResume, cancelPendingResumesForRun, getPlannerInterruption, setPlannerInterruption, clearPlannerInterruption, readInterruption, hasActiveBackgroundJob, readFailureCause, failWorkerIntent, failReviewerNode, scheduleTransientRetry, schedulePlannerResume, resumeInterruptedOnStartup, handleInterruptedNode };
}
