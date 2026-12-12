// The dispatcher starts queued intents up to the run's parallel limit, and
// pauses when several threads meet a provider limit within a minute.

import { type BoardNode, emptyTarget, oneLine, type Run, type TargetInput } from "./board.js";
import { jobTitle } from "./titles.js";
import { workerBrief } from "./prompts.js";
import { span } from "./format.js";
import { PROBE } from "./merge.js";
import { hasTarget, mergeTarget } from "./schemas.js";
import { targetArgs } from "./workspace.js";
import { message } from "./shared.js";
import type { Runtime } from "./runtime.js";

type Started = { intent: BoardNode; threadId?: string; error?: string };

// ------------------------------------------------------------ provider limits

// A thread that meets a provider limit retries by itself. When several
// threads of one run meet it within a minute, starting more workers only
// adds failures, so the run starts none for a while. Running workers go on.
const BACKOFF_WINDOW_MS = 60_000;
/** How long dispatch pauses: longer each time the limit comes back soon after a pause. */
const BACKOFF_STEPS_MS = [120_000, 300_000, 600_000, 1_200_000] as const;
const BACKOFF_MEMORY_MS = 600_000;

/** When the run's pause of dispatch ends, or null when dispatch is open. */
export function pausedUntil(run: Run): number | null {
  const until = run.stats.backoff?.until ?? 0;
  return until > Date.now() ? until : null;
}

/** What the dispatch module adds to the runtime. */
export interface DispatchApi {
  /** Starts ready intents up to the run's parallel limit. */
  pump(runId: string): Promise<Started[]>;
  backoffTimers: Map<string, ReturnType<typeof setTimeout>>;
  /** Starts queued intents when the pause ends. */
  armBackoff(runId: string): void;
  noteLimitHit(run: Run, threadId: string, cause: string): void;
}

export function createDispatch(rt: Runtime): DispatchApi {
  const { bb, board } = rt;

  /** Starts ready intents up to the run's parallel limit. */
  async function pump(runId: string): Promise<Started[]> {
    const started = await rt.withRunLock(runId, () => pumpOnce(runId));
    // After dispatch, so a result that leaves nothing running goes out at once.
    await rt.settleNotices(runId);
    return started;
  }

  async function pumpOnce(runId: string): Promise<Started[]> {
    let run = board.getRun(runId);
    if (!run || run.status !== "running") return [];
    const { ready } = board.readyIntents(runId);
    if (!ready.length) return [];
    // New workers would meet the same provider limit that paused the run.
    if (pausedUntil(run)) {
      armBackoff(runId);
      return [];
    }
    run = await rt.ensureWorkspace(run);
    // The merge queue needs to know whether the checkout passes the smoke check before any work lands.
    if (run.settings.mergeGate && run.settings.smokeCheck && !run.stats.checkoutSmoke) {
      rt.scheduleSmoke(run.id, PROBE);
    }
    const fallbackProvider = await rt.botProvider(run);
    const environment = await rt.childEnvironment(run);
    const workers = run.settings.workers.length ? run.settings.workers : [emptyTarget()];
    const started: Started[] = [];
    for (const intent of ready) {
      // The user may cancel while earlier spawns are in flight.
      if (board.getRun(runId)?.status !== "running") break;
      const baseTarget = workers[Number(intent.data.target ?? 0) % workers.length]!;
      const override = intent.data.workerTarget as TargetInput | undefined;
      const target = hasTarget(override) ? mergeTarget(baseTarget, override) : baseTarget;
      try {
        const thread = await bb.sdk.threads.spawn({
          projectId: run.projectId,
          environment,
          prompt: workerBrief(board, run, intent),
          title: oneLine(`${jobTitle(intent)} · #${intent.id} ${intent.summary}`, 80),
          ...(run.botThreadId ? { parentThreadId: run.botThreadId, lifecycleOwnerThreadId: run.botThreadId, parentNotifications: "stuck" as const } : {}),
          ...targetArgs(target, fallbackProvider),
          ...(run.settings.permissionMode ? { permissionMode: run.settings.permissionMode } : {}),
          visibility: run.settings.workerVisibility,
          pluginMetadata: { runId: run.id, role: "worker", intentId: intent.id },
        });
        board.markIntentStarted(intent.id, thread.id);
        started.push({ intent, threadId: thread.id });
        if (board.getRun(runId)?.status !== "running") {
          // The run finished while this worker spawned; stopLiveWork missed it.
          await rt.stopLiveWork(board.requireRun(runId), "the run finished while the worker started");
          break;
        }
      } catch (error) {
        board.finishIntent(intent.id, { status: "blocked", summary: "", origin: "bots", error: `could not start a worker: ${message(error)}` });
        started.push({ intent, error: message(error) });
        bb.log.warn(`run ${run.id}: could not start intent #${intent.id}: ${message(error)}`);
      }
    }
    return started;
  }
  const limitHits = new Map<string, Array<{ threadId: string; at: number }>>();
  const backoffTimers = new Map<string, ReturnType<typeof setTimeout>>();

  /** Starts queued intents when the pause ends. */
  function armBackoff(runId: string): void {
    if (rt.disposed || backoffTimers.has(runId)) return;
    const run = board.getRun(runId);
    const until = run?.status === "running" ? pausedUntil(run) : null;
    if (!until) return;
    const timer = setTimeout(() => {
      backoffTimers.delete(runId);
      if (rt.disposed) return;
      // A pause that was made longer meanwhile arms the timer again inside pump.
      void pump(runId).catch((error) => bb.log.warn(`could not resume dispatch of ${runId}: ${message(error)}`));
    }, until - Date.now() + 50);
    timer.unref?.();
    backoffTimers.set(runId, timer);
  }

  /** Counts a thread that met a provider limit, and pauses dispatch when several did within a minute. */
  function noteLimitHit(run: Run, threadId: string, cause: string): void {
    const now = Date.now();
    const hits = (limitHits.get(run.id) ?? []).filter((hit) => now - hit.at < BACKOFF_WINDOW_MS && hit.threadId !== threadId);
    hits.push({ threadId, at: now });
    limitHits.set(run.id, hits);
    if (hits.length < (run.settings.parallel >= 6 ? 3 : 2)) return;
    limitHits.delete(run.id);
    const last = run.stats.backoff ?? null;
    const reason = oneLine(cause, 160);
    if (last && last.until > now) {
      // The limit holds during the pause: keep dispatch closed for a full step from now.
      board.bumpStats(run.id, { backoff: { ...last, until: Math.max(last.until, now + BACKOFF_STEPS_MS[last.level]!), reason } });
      return;
    }
    const level = last && now - last.until < BACKOFF_MEMORY_MS ? Math.min(last.level + 1, BACKOFF_STEPS_MS.length - 1) : 0;
    const length = BACKOFF_STEPS_MS[level]!;
    board.bumpStats(run.id, { backoff: { until: now + length, level, reason }, backoffs: 1 });
    bb.log.info(`run ${run.id}: ${hits.length} threads met a provider limit within a minute; dispatch is paused for ${span(length)}: ${reason}`);
    armBackoff(run.id);
  }

  return { pump, backoffTimers, armBackoff, noteLimitHit };
}
