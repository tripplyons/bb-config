// A bot owns one conversation. Only the work behind it needs a fresh
// checkout baseline and independent review when the user asks for more.
import { randomUUID } from "node:crypto";
import type { FollowUpRequest, NewThreadRequest } from "@get-bb/plugin-sdk";
import { BoardError, clip, defaultRunSettings, describeTarget, emptyTarget, LIVE_INTENT, oneLine, type Run, type RunSettings, type Target } from "./board.js";
import { defaultBotTitle } from "./titles.js";
import { PROBE } from "./merge.js";
import { botKickoff, renderOverview } from "./prompts.js";
import { hasTarget, mergeTarget, type Configure, type StartInput } from "./schemas.js";
import { message } from "./shared.js";
import { targetArgs } from "./workspace.js";
import type { Runtime } from "./runtime.js";

interface LaunchContext {
  projectId?: string;
  threadId?: string;
  environmentId?: string;
  composer?: NewThreadRequest;
}

interface LaunchResult { run: Run; botThreadId: string }
export interface BotsApi {
  startRun(input: StartInput, ctx: LaunchContext): Promise<LaunchResult>;
  origin(threadId: string, projectId: string): Promise<{ environmentId: string | null; permissionMode: RunSettings["permissionMode"]; target: Target } | null>;
  workForMessage(threadId: string): Promise<Run>;
  configureBot(runId: string, changes: Configure, caller?: string): Promise<Run>;
  archiveBot(botId: string, opts?: { expectedRunId?: string }): Promise<{ botId: string; archivedAt: number; changed: boolean }>;
  restoreBot(botId: string): Promise<{ botId: string; archivedAt: null; changed: boolean }>;
  transfers: Map<string, string>;
}

export function requestText(input: FollowUpRequest["input"]): string {
  return input.filter(item => item.visibility !== "agent-only").map(item =>
    item.type === "text" ? item.text : item.type === "localFile" ? `[${item.name || "File"}]` : "[Image]",
  ).join("\n").trim();
}

export function createBots(rt: Runtime): BotsApi {
  const { bb, board } = rt;
  const transfers = new Map<string, string>();

  async function origin(threadId: string, projectId: string) {
    const thread = await bb.sdk.threads.get({ threadId });
    if (thread.projectId !== projectId) return null;
    if (thread.parentThreadId || board.botForThread(threadId)) {
      throw new BoardError("Open Bots from a root thread. A crew cannot start another crew.");
    }
    const [last] = await bb.sdk.threads.events.list({ threadId, types: ["client/turn/requested"], order: "desc", limit: "1" });
    const execution = (last?.data as { execution?: Record<string, unknown> } | undefined)?.execution;
    const field = (k: string) => typeof execution?.[k] === "string" ? execution[k] : null;
    const permission = field("permissionMode");
    const permissionMode: RunSettings["permissionMode"] =
      permission === "full" || permission === "auto" || permission === "accept-edits" ? permission : null;
    return {
      environmentId: thread.environmentId, permissionMode,
      target: { ...emptyTarget(), provider: thread.providerId, model: field("model"),
        reasoningLevel: field("reasoningLevel"), serviceTier: field("serviceTier") },
    };
  }

  async function startRun(input: StartInput, ctx: LaunchContext) {
    if (!ctx.projectId) throw new BoardError("Select a project with a Git checkout.");
    const projectId = ctx.projectId;
    const caller = ctx.threadId ? await origin(ctx.threadId, projectId) : null;
    const checkout = await rt.resolveCheckout(projectId, ctx.environmentId ?? caller?.environmentId);
    const bot = mergeTarget(caller?.target ?? emptyTarget(), input.bot ?? {});
    const settings: RunSettings = {
      ...defaultRunSettings(),
      name: input.name ?? defaultBotTitle,
      instructions: input.instructions ?? "",
      allowCommit: input.allowCommit === true,
      permissionMode: input.permissionMode ?? caller?.permissionMode ?? null,
      bot, checkout: checkout.root, hostId: checkout.hostId,
      parallel: input.parallel ?? rt.settings.parallel,
      checks: input.checks ?? rt.settings.checks as RunSettings["checks"],
      setup: input.setup?.trim() || null,
      smokeCheck: input.smokeCheck?.trim() || null,
      sources: input.sources ?? [], inputs: input.inputs ?? [],
      workersFollow: input.workers?.length ? !input.workers.some(hasTarget) : true,
      reviewerFollows: input.reviewer ? !hasTarget(input.reviewer) : true,
      workers: input.workers?.length ? input.workers.map(w => mergeTarget(bot, w)) : [bot],
      reviewer: input.reviewer ? mergeTarget(bot, input.reviewer) : bot,
      workerVisibility: rt.settings.workerVisibility as RunSettings["workerVisibility"],
      reviewParts: input.reviewers ?? rt.settings.reviewParts,
      mergeGate: input.mergeGate ?? rt.settings.mergeGate,
    };
    let run = board.createRun({
      projectId,
      originThreadId: caller ? ctx.threadId! : null,
      environmentId: checkout.environment.type === "reuse" ? checkout.environment.environmentId : null,
      title: input.title?.trim() || oneLine(input.request, 64), request: input.request, settings,
      deadlineAt: input.deadlineMinutes ? Date.now() + input.deadlineMinutes * 60_000 : null,
      context: input.context?.trim() || null,
    });
    try {
      run = board.updateRun(run.id, { baselineCommit: checkout.baseline });
      if (input.goals?.length) board.addGoals(run.id, input.goals, "user");
      if (input.constraints?.length) board.addConstraints(run.id, input.constraints, "user");
      const prompt = botKickoff(board, run, !!ctx.composer);
      const request = ctx.composer;
      const inputParts = request && [
        ...request.input,
        { type: "text" as const, text: prompt, mentions: [], visibility: "agent-only" as const },
      ];
      const thread = await bb.sdk.threads.spawn({
        projectId, environment: checkout.environment, title: oneLine(`Bots · ${settings.name}`, 80),
        ...targetArgs(bot, null),
        ...(settings.permissionMode ? { permissionMode: settings.permissionMode } : {}),
        ...(request ? { executionInputSources: request.executionInputSources } : {}),
        ...(inputParts ? { input: inputParts } : { prompt }),
        pluginMetadata: { runId: run.id, role: "bot" },
      });
      run = board.updateRun(run.id, { botThreadId: thread.id, environmentId: thread.environmentId ?? run.environmentId });
      return { run, botThreadId: run.botThreadId! };
    } catch (error) {
      board.discardLaunch(run.id);
      throw new BoardError(`Could not start the bot. ${message(error)}`);
    }
  }

  // A normal message may be a question or a settings change. Only the
  // bot recording new goals in response to a real user message starts work.
  // No replay of the message, second turn or second bot thread is needed.
  async function workForMessage(threadId: string) {
    const previous = await rt.requireBot(threadId, { finished: true });
    if (previous.status === "running") return previous;
    return rt.withRunLock(previous.id, async () => {
      const current = await rt.requireBot(threadId, { finished: true });
      if (current.status === "running") return current;
      const messages = board.pendingMessages(current.id);
      if (messages.at(-1)?.data.outlineOnly) {
        throw new BoardError("This request is for the Bots Outline. Use bots_outline and bots_edit_outline directly. Do not start a job.");
      }
      const pending = messages.filter(m => !m.data.outlineOnly);
      const last = pending.at(-1);
      if (!last) {
        if (current.status === "canceled") throw new BoardError("Work was canceled by the user. Wait for a new message.");
        throw new BoardError("There is no new user message to act on. Wait for the user.");
      }
      const checkout = await rt.resolveCheckout(current.projectId, current.environmentId);
      if (current.settings.checkout !== checkout.root || current.settings.hostId !== checkout.hostId) {
        throw new BoardError("The checkout changed. Restore the original local checkout before continuing.");
      }
      if (board.runForBot(threadId)?.id !== current.id || board.pendingMessages(current.id).at(-1)?.id !== last.id) {
        throw new BoardError("The conversation changed. Read bots_overview and check the latest message.");
      }
      const request = pending.map(n => n.data.decisionQuestion
        ? `Q: ${n.data.decisionQuestion}\nA: ${n.summary}`
        : n.summary).join("\n\n");
      const run = board.createRun({
        botId: current.botId, projectId: current.projectId, environmentId: current.environmentId,
        originThreadId: current.originThreadId, title: oneLine(request, 64), request,
        settings: { ...current.settings, sources: [], inputs: [] }, deadlineAt: null,
      });
      return board.updateRun(run.id, { botThreadId: threadId, baselineCommit: checkout.baseline });
    });
  }

  // The previous thread remains authoritative if the replacement fails to
  // launch. Bind only a successful replacement. Workers keep their scopes.
  async function move(run: Run, settings: RunSettings, caller?: string) {
    const old = run.botThreadId;
    if (!old || !run.environmentId) throw new BoardError("The bot has no active checkout.");
    const checkout = await rt.resolveCheckout(run.projectId, run.environmentId);
    if (checkout.root !== run.settings.checkout) throw new BoardError("Restore the original checkout before switching threads.");
    const transfer = randomUUID();
    transfers.set(run.id, transfer);
    try {
      const recent = board.chatPage(run.botId, undefined, 60).items.filter(n => n.kind === "post").slice(-12)
        .map(n => `${n.origin}: ${oneLine(n.summary, 600)}`).join("\n");
      const thread = await bb.sdk.threads.spawn({
        projectId: run.projectId, environment: checkout.environment, title: oneLine(`Bots · ${settings.name}`, 80),
        ...targetArgs(settings.bot, null),
        ...(settings.permissionMode ? { permissionMode: settings.permissionMode } : {}),
        pluginMetadata: { role: "bot", runId: run.id, transfer },
        prompt: [
          `[Bots] You are ${settings.name}. Take over from @thread:${old}. Read bots_overview and bots_outline for the latest state.`,
          run.status === "running" ? "Continue the current work. Keep running workers and existing decisions." : "Continue this conversation. Do not restart earlier work.",
          settings.instructions, recent, clip(renderOverview(board, { ...run, settings }, Date.now(), { role: "bot" }), 18000),
        ].join("\n\n"),
      });
      const current = board.requireRun(run.id);
      if (current.botThreadId !== old || current.status !== run.status || board.currentRun(run.botId)?.id !== run.id) {
        await rt.stopThread(thread.id);
        throw new BoardError("The conversation changed during the switch. Open its current settings and try again.");
      }
      rt.cancelPendingResume(old);
      const next = board.updateRun(run.id, { botThreadId: thread.id, settings });
      board.post(run.id, "system", `Switched to ${describeTarget(settings.bot)} in a new thread.`, { previousThread: old }, thread.id);
      if (old !== caller) await rt.stopThread(old, { ifActive: true });
      return next;
    } finally {
      transfers.delete(run.id);
    }
  }

  async function configureBot(runId: string, changes: Configure, caller?: string) {
    return rt.withRunLock(runId, async () => {
      const run = board.requireRun(runId);
      if (board.currentRun(run.botId)?.id !== run.id || (caller && caller !== run.botThreadId)) {
        throw new BoardError("The conversation changed. Open the bot settings again.");
      }
      if (board.isArchived(run.botId)) {
        throw new BoardError("This bot is archived. Restore it before changing settings.");
      }
      const current = run.settings;
      const bot = changes.bot ? mergeTarget(current.bot, changes.bot) : current.bot;
      const workersFollow = changes.workers ? !changes.workers.some(hasTarget) : current.workersFollow;
      const reviewerFollows = changes.reviewer ? !hasTarget(changes.reviewer) : current.reviewerFollows;
      const settings: RunSettings = {
        ...current,
        name: changes.name ?? current.name,
        permissionMode: caller ? current.permissionMode : changes.permissionMode ?? current.permissionMode,
        instructions: changes.instructions ?? current.instructions,
        parallel: changes.parallel ?? current.parallel,
        reviewParts: changes.reviewers ?? current.reviewParts,
        workersFollow, reviewerFollows, bot,
        workers: workersFollow ? [bot] : changes.workers?.map((w, i) => mergeTarget(current.workers[i] ?? current.workers[0]!, w)) ?? current.workers,
        reviewer: reviewerFollows ? bot : changes.reviewer ? mergeTarget(current.reviewer, changes.reviewer) : current.reviewer,
        allowCommit: changes.allowCommit ?? current.allowCommit,
        setup: changes.setup === undefined ? current.setup : changes.setup || null,
        smokeCheck: changes.smokeCheck === undefined ? current.smokeCheck : changes.smokeCheck || null,
      };
      if (settings.smokeCheck !== current.smokeCheck && board.countNodes(run.id, "intent", ["merging"])) {
        throw new BoardError("Wait for the current patch check to finish before changing the command.");
      }
      const rotate = changes.freshThread || settings.permissionMode !== current.permissionMode ||
        JSON.stringify(settings.bot) !== JSON.stringify(current.bot);
      const renamed = settings.name !== current.name;
      if (renamed && !rotate && run.botThreadId) {
        await bb.sdk.threads.update({ threadId: run.botThreadId, title: `Bots · ${settings.name}` });
      }
      let next = rotate ? await move(run, settings, caller) : board.updateRun(run.id, { settings });
      if (settings.smokeCheck !== current.smokeCheck) {
        next = board.bumpStats(run.id, { checkoutSmoke: null });
        if (next.status === "running" && settings.mergeGate && settings.smokeCheck &&
            board.countNodes(run.id, "intent", ["running", "waiting"])) rt.scheduleSmoke(next.id, PROBE);
      }
      if (!rotate && !caller && run.status === "running" && (board.countNodes(run.id, "goal") || board.countNodes(run.id, "intent"))) {
        await rt.notifyBot(next, "[Bots] The user updated settings. Read bots_overview before continuing.");
      }
      return next;
    }).then(async next => {
      if (next.status === "running") await rt.pump(next.id);
      return next;
    });
  }

  async function archiveBot(botId: string, opts?: { expectedRunId?: string }) {
    const key = botId.trim().toLowerCase();
    const initial = board.currentRun(key);
    if (!initial) throw new BoardError(`bot ${botId} does not exist`);
    return rt.withRunLock(initial.id, async () => {
      const run = board.currentRun(key);
      if (!run || run.id !== initial.id || (opts?.expectedRunId && run.id !== opts.expectedRunId)) {
        throw new BoardError("The conversation changed. Refresh and try again.");
      }
      const already = board.archivedAt(key);
      if (already !== null) {
        return { botId: key, archivedAt: already, changed: false };
      }
      if (rt.transfers.has(run.id)) {
        throw new BoardError("Wait for the thread switch to finish before archiving this bot.");
      }
      const openUserQuestions = run.status === "running"
        ? board.listNodes(run.id, "question", { statuses: ["open"] }).filter(q => q.data.audience === "user").length
        : 0;
      const activeBoardWork = run.status === "running" && (
        board.countNodes(run.id, "goal") > 0 ||
        board.countNodes(run.id, "intent") > 0 ||
        board.countNodes(run.id, "review", ["running"]) > 0
      );

      const crewThreadIds = board.listNodes(run.id, "intent", { statuses: LIVE_INTENT }).map(n => n.threadId)
        .concat(board.listNodes(run.id, "review", { statuses: ["running"] }).map(n => n.threadId))
        .filter((id): id is string => Boolean(id));
      const threadIds = [...new Set([run.botThreadId, ...crewThreadIds].filter((id): id is string => Boolean(id)))];
      const rows = threadIds.length
        ? await bb.sdk.threads.list({ threadIds, includeHidden: true, limit: threadIds.length })
        : [];
      const pendingInteraction = rows.some(t => t.hasPendingInteraction);
      const threadBusy = rows.some(t =>
        ["active", "pending", "starting", "stopping"].includes(t.status) ||
        ["active", "pending", "provisioning", "starting", "stopping", "waiting-for-host"].includes(t.runtime?.displayStatus ?? "") ||
        t.queuedWork === "waiting" ||
        (t.activity?.activeBackgroundAgentCount ?? 0) > 0 ||
        (t.activity?.activeBackgroundCommandCount ?? 0) > 0 ||
        (t.activity?.activeWorkflowCount ?? 0) > 0
      );

      if (openUserQuestions > 0 || pendingInteraction) {
        throw new BoardError("Answer or clear pending requests before archiving this bot.");
      }
      if (threadBusy || activeBoardWork) {
        throw new BoardError("Stop active work before archiving this bot.");
      }
      if (board.currentRun(key)?.id !== run.id || rt.transfers.has(run.id)) {
        throw new BoardError("The conversation changed. Refresh and try again.");
      }
      // Keep the bot visible and retries intact if BB rejects the archive.
      if (run.botThreadId) {
        await bb.sdk.threads.archive({ threadId: run.botThreadId });
      }
      rt.cancelPendingRetriesForRun(run.id);
      rt.cancelPendingResumesForRun(run.id);
      const res = board.archiveBot(key);
      return { botId: key, archivedAt: res.archivedAt, changed: res.changed };
    });
  }

  async function restoreBot(botId: string) {
    const key = botId.trim().toLowerCase();
    const initial = board.currentRun(key);
    if (!initial) throw new BoardError(`bot ${botId} does not exist`);
    return rt.withRunLock(initial.id, async () => {
      const run = board.currentRun(key);
      if (!run || run.id !== initial.id) {
        throw new BoardError("The conversation changed. Refresh and try again.");
      }
      if (board.isArchived(key) && run.botThreadId) {
        await bb.sdk.threads.unarchive({ threadId: run.botThreadId });
      }
      const res = board.restoreBot(key);
      return { botId: key, archivedAt: null as null, changed: res.changed };
    });
  }

  return { startRun, origin, workForMessage, configureBot, archiveBot, restoreBot, transfers };
}
