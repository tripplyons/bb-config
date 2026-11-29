// Timers that watch live work: the stall watchdog and reminders of open
// questions.

import { type BoardNode, oneLine } from "./board.js";
import { intentTimes, span } from "./format.js";
import { message } from "./shared.js";
import type { Runtime } from "./runtime.js";

// A running intent whose thread shows no activity is never heard from
// again: no idle event, no failure, and its slot stays taken. The watchdog
// ends such an intent as blocked, keeps its partial changes, and tells the
// planner. An intent that is active but runs far longer than the others is
// only reported, because the plugin cannot tell slow work from lost work.
export const WATCHDOG_INTERVAL_MS = 60_000;
const SLOW_FACTOR = 4;
const SLOW_MIN_SAMPLES = 3;

/** What the watchdog module adds to the runtime. */
export interface WatchdogApi {
  /** Records a sign of life from a thread. */
  touch(threadId: string): void;
  watchStalls(): Promise<void>;
  cancelQuestionReminder(questionId: number): void;
  scheduleQuestionReminder(question: BoardNode): void;
}

export function createWatchdog(rt: Runtime): WatchdogApi {
  const { bb, board } = rt;

  const bootAt = Date.now();
  /** When each thread last called a tool or changed state, as far as this process saw. */
  const activityAt = new Map<string, number>();
  let watching = false;

  function touch(threadId: string): void {
    activityAt.set(threadId, Date.now());
  }

  /** The newest sign of life from an intent's worker. */
  async function lastActivity(intent: BoardNode): Promise<number> {
    const at = (key: string) => (typeof intent.data[key] === "number" ? Number(intent.data[key]) : 0);
    // A retry or resume that is still to come counts as activity until it happens.
    const known = Math.max(at("startedAt"), at("syncedAt"), at("nextRetryAt"), at("interruptedResumedAt"), activityAt.get(intent.threadId ?? "") ?? 0);
    let newestEvent: number | null = null;
    try {
      const rows = await bb.sdk.threads.events.list({ threadId: intent.threadId!, order: "desc", limit: "1" });
      const created = (rows[0] as { createdAt?: unknown } | undefined)?.createdAt;
      if (typeof created === "number") newestEvent = created;
    } catch {
      // Without events, the plugin vouches only for the time since it loaded.
    }
    return Math.max(known, newestEvent ?? bootAt);
  }

  async function endStalled(runId: string, intentId: number, quietMs: number): Promise<void> {
    const run = board.getRun(runId);
    const intent = board.getNode(intentId);
    if (!run || run.status !== "running" || !intent || intent.status !== "running" || !intent.threadId) return;
    const threadId = intent.threadId;
    rt.cancelPendingRetry(intent.id);
    rt.cancelPendingResume(threadId);
    // Set inside settle, so TypeScript cannot narrow it from its first value.
    let partial = "none" as "saved" | "none" | "failed";
    await rt.stopThread(threadId, {
      ifActive: true,
      settle: async () => {
        partial = await rt.savePartial(run, intent);
        const blocked = board.finishIntent(intent.id, {
          status: "blocked",
          summary: "",
          origin: "blackboard",
          error: `the worker stalled: its thread showed no activity for ${span(quietMs)}`,
          extra: { stalledAt: Date.now() },
        });
        await rt.archiveChildThread(blocked);
      },
    });
    activityAt.delete(threadId);
    board.bumpStats(runId, { stalls: 1 });
    bb.log.info(`run ${runId}: intent #${intent.id} (${threadId}) stalled after ${span(quietMs)} without activity`);
    const latest = board.getRun(runId);
    if (latest?.status === "running") {
      await rt.notifyPlanner(
        latest,
        `[Blackboard] Worker for intent #${intent.id} (${oneLine(intent.summary, 120)}) stalled: its thread showed no activity for ${span(quietMs)}, so the intent ended as blocked and its slot is free. ${
          partial === "saved"
            ? `The changes it left in its worktree are saved: dispatch an intent with continues: [${intent.id}] to take them over, or drop the work.`
            : partial === "failed"
              ? "The changes it left in its worktree could not be read, so they are lost. Dispatch the work again, or drop it."
              : "It left no changes. Dispatch the work again, or drop it."
        }`,
        [intent.id],
      );
    }
    await rt.pump(runId);
  }

  async function watchStalls(): Promise<void> {
    const limitMs = Math.max(0, Number(rt.settings.stallMinutes) || 0) * 60_000;
    if (!limitMs || watching || rt.disposed) return;
    watching = true;
    try {
      for (const run of board.listRuns({ includeFinished: false })) {
        if (run.status !== "running") continue;
        const running = board.listNodes(run.id, "intent", { statuses: ["running"] });
        if (!running.length) continue;
        const worked = board
          .listNodes(run.id, "intent")
          .map((i) => intentTimes(i).worked)
          .filter((v): v is number => v !== null)
          .sort((a, b) => a - b);
        const typical = worked.length >= SLOW_MIN_SAMPLES ? worked[Math.floor(worked.length / 2)]! : null;
        for (const intent of running) {
          if (rt.disposed) return;
          if (!intent.threadId || rt.pendingRetries.has(intent.id) || rt.pendingResumes.has(intent.threadId) || rt.stoppingThreads.has(intent.threadId)) continue;
          const now = Date.now();
          const quiet = now - (await lastActivity(intent));
          if (rt.disposed) return;
          if (quiet >= limitMs) {
            await endStalled(run.id, intent.id, quiet);
            continue;
          }
          const startedAt = Number(intent.data.firstStartedAt ?? intent.data.startedAt ?? 0);
          const ran = startedAt ? now - startedAt : 0;
          if (typical !== null && !intent.data.slowNotifiedAt && ran >= Math.max(limitMs, SLOW_FACTOR * typical)) {
            board.updateNode(intent.id, { data: { slowNotifiedAt: now } });
            await rt.notifyPlanner(
              run,
              `[Blackboard] Intent #${intent.id} (${oneLine(intent.summary, 120)}) has run for ${span(ran)}. The median intent of this run took ${span(typical)}. Its worker is still active, so nothing was stopped. Read its progress with blackboard_worker_output, then leave it, steer it, or stop it.`,
            );
          }
        }
      }
    } catch (error) {
      bb.log.warn(`stall watchdog failed: ${message(error)}`);
    } finally {
      watching = false;
    }
  }

  function cancelQuestionReminder(questionId: number): void {
    const timer = rt.questionReminders.get(questionId);
    if (!timer) return;
    clearTimeout(timer);
    rt.questionReminders.delete(questionId);
  }

  /**
   * Reminds the planner once of a question that stays open, so a waiting
   * worker does not sit unnoticed. The clock runs from when the question was
   * asked, so a plugin restart does not reset it.
   */
  function scheduleQuestionReminder(question: BoardNode): void {
    const minutes = Number(rt.settings.questionReminderMinutes);
    if (!(minutes > 0) || question.status !== "open" || question.data.remindedAt) return;
    cancelQuestionReminder(question.id);
    const timer = setTimeout(
      () => {
        rt.questionReminders.delete(question.id);
        void remindOfQuestion(question.id).catch((error) => bb.log.warn(`could not remind of question #${question.id}: ${message(error)}`));
      },
      Math.max(0, question.createdAt + minutes * 60_000 - Date.now()),
    );
    timer.unref?.();
    rt.questionReminders.set(question.id, timer);
  }

  async function remindOfQuestion(questionId: number): Promise<void> {
    if (rt.disposed) return;
    const question = board.getNode(questionId);
    if (!question || question.status !== "open" || question.data.remindedAt) return;
    const run = board.getRun(question.runId);
    const intent = board.getNode(Number(question.data.intentId));
    if (!run || run.status !== "running" || !intent || intent.status !== "waiting") return;
    const now = Date.now();
    board.updateNode(question.id, { data: { remindedAt: now } });
    const minutes = Math.max(1, Math.round((now - question.createdAt) / 60_000));
    const next =
      question.data.audience === "planner"
        ? `To reply, call blackboard_answer({ questionId: ${question.id}, answer: "..." }).`
        : `If the user has answered, call blackboard_answer({ questionId: ${question.id}, answer: "...", fromUser: true }). If not, tell the user in one sentence that this question waits on them, and end your turn.`;
    await rt.notifyPlanner(
      run,
      `[Blackboard] Question #${question.id} from the worker of intent #${intent.id} has been open for ${minutes} min, and that worker is waiting:\n${oneLine(question.summary, 600)}\n\n${next} This is the only reminder.`,
    );
  }

  return { touch, watchStalls, cancelQuestionReminder, scheduleQuestionReminder };
}
