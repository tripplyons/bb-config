// bb-plugin-bots: a goal-driven bot thread dispatches worker threads,
// and every agent reads and writes one shared board of goals, constraints,
// intents, facts, hints, questions, messages, reviews, and fixes. Workers run in their
// own worktrees; the plugin moves their work into the bot's checkout as
// patches, and a fresh reviewer judges each cycle against the goals.
// Finished runs leave evidence-backed lessons that later runs in the same
// project see once the user adopts them.
//
// This file wires one plugin instance together. The runtime context in
// runtime.ts carries the board, the settings, and every module's functions.

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Board, MIGRATIONS } from "./board.js";
import { createBots } from "./bots.js";
import { registerCli } from "./cli.js";
import { createDispatch } from "./dispatch.js";
import { registerEvents } from "./events.js";
import { createMerge } from "./merge.js";
import { createNotices } from "./notices.js";
import { registerBotTools } from "./bot-tools.js";
import { STARTUP_RESUME_DELAY_MS, createRecovery } from "./recovery.js";
import { createRoles } from "./roles.js";
import { createRuns } from "./runs.js";
import type { Core, Runtime } from "./runtime.js";
import { defineSettings } from "./settings.js";
import { createTools } from "./tools.js";
import { registerView } from "./view.js";
import { WATCHDOG_INTERVAL_MS, createWatchdog } from "./watchdog.js";
import { registerWorkerTools } from "./worker-tools.js";
import { createWorkspace } from "./workspace.js";

export { BOT_TOOLS, REVIEWER_TOOLS, START_TOOLS, WORKER_TOOLS, type StartInput } from "./schemas.js";

export default async function plugin(bb: BbPluginApi) {
  const settingsHandle = defineSettings(bb);
  const db = bb.storage.database();
  db.pragma("foreign_keys = ON");
  bb.storage.migrate(db, MIGRATIONS);
  const board = new Board(db);

  const core: Core = { bb, board, settings: await settingsHandle.get(), disposed: false };
  settingsHandle.onChange((next) => {
    core.settings = next;
  });

  // Fill in the runtime. Each create function only defines functions and
  // registers handlers; none calls into another module until bb calls it.
  const rt = core as Runtime;
  Object.assign(
    rt,
    createBots(rt),
    createRoles(rt),
    createNotices(rt),
    createWorkspace(rt),
    createDispatch(rt),
    createMerge(rt),
    createRuns(rt),
    createTools(rt),
    createRecovery(rt),
    createWatchdog(rt),
  );
  registerView(rt);
  registerBotTools(rt);
  registerWorkerTools(rt);
  registerEvents(rt);
  registerCli(rt);

  // ------------------------------------------------------------ live board view

  // Board writes come from tools, events, the CLI, and background smoke
  // checks. Collect the runs they touch and refresh the app's reads once.
  const touched = new Set<string>();
  let flush: ReturnType<typeof setTimeout> | null = null;
  board.onChange = (runId) => {
    if (rt.disposed) return;
    touched.add(runId);
    flush ??= setTimeout(() => {
      flush = null;
      if (rt.disposed) return;
      const tags = [...touched].flatMap(id => {
        const run = board.getRun(id);
        return run ? [`run:${id}`, `bot:${run.botId}`] : [`run:${id}`];
      });
      touched.clear();
      bb.rpc.experimental_invalidate([...tags, "membership", "bots"]);
    }, 50);
  };

  // ------------------------------------------------------------ startup and disposal

  let startupTimer: ReturnType<typeof setTimeout> | null = null;
  let watchdogTimer: ReturnType<typeof setInterval> | null = null;

  bb.onDispose(() => {
    rt.disposed = true;
    if (flush) {
      clearTimeout(flush);
      flush = null;
    }
    if (startupTimer) {
      clearTimeout(startupTimer);
      startupTimer = null;
    }
    for (const pending of rt.pendingRetries.values()) clearTimeout(pending.timer);
    rt.pendingRetries.clear();
    for (const pending of rt.pendingResumes.values()) clearTimeout(pending.timer);
    rt.pendingResumes.clear();
    for (const timer of rt.questionReminders.values()) clearTimeout(timer);
    rt.questionReminders.clear();
    for (const timer of rt.digestTimers.values()) clearTimeout(timer);
    rt.digestTimers.clear();
    for (const timer of rt.backoffTimers.values()) clearTimeout(timer);
    rt.backoffTimers.clear();
    if (watchdogTimer) {
      clearInterval(watchdogTimer);
      watchdogTimer = null;
    }
  });

  const startupRunIds = board.listRuns({ includeFinished: false }).filter((r) => !board.isArchived(r.botId)).map((r) => r.id);
  for (const runId of startupRunIds) {
    for (const question of board.listNodes(runId, "question", { statuses: ["open"] })) rt.scheduleQuestionReminder(question);
  }
  if (startupRunIds.length) {
    startupTimer = setTimeout(() => {
      startupTimer = null;
      void rt.resumeInterruptedOnStartup(startupRunIds);
    }, STARTUP_RESUME_DELAY_MS);
    startupTimer.unref?.();
  }

  watchdogTimer = setInterval(() => void rt.watchStalls(), WATCHDOG_INTERVAL_MS);
  watchdogTimer.unref?.();

  bb.log.info("loaded");
}
