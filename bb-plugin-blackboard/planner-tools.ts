// Tools only the planner may call.

import { z } from "zod";
import { BoardError, dispatchLimit, LIVE_INTENT, MAX_BUDGET, oneLine } from "./board.js";
import { span } from "./format.js";
import * as git from "./git.js";
import { reviewerBrief } from "./prompts.js";
import { intentSchema, lessonSchema, MAX_PARALLEL } from "./schemas.js";
import { pausedUntil } from "./dispatch.js";
import { message, REVIEW } from "./shared.js";
import { targetArgs } from "./workspace.js";
import { archiveReport } from "./runs.js";
import type { Runtime } from "./runtime.js";

export function registerPlannerTools(rt: Runtime): void {
  const { bb, board } = rt;

  rt.tool({
    name: "blackboard_set_goals",
    description:
      "Add goals (acceptance criteria: final deliverables or checkable results, not steps) or reopen a goal that was proved wrongly. A new goal reopens a finished run. Changing goals is the user's decision.",
    labels: ["Updating goals", "Updated goals"],
    parameters: z.object({
      add: z.array(z.string().trim().min(1).max(600)).max(10).optional(),
      reopen: z
        .array(z.object({ goalId: z.number().int().positive(), reason: z.string().trim().min(1) }))
        .max(10)
        .optional(),
      fromUser: z.boolean().optional().describe("True when the goals record what the user asked for."),
    }),
    async execute(params, ctx) {
      const run = await rt.requirePlanner(ctx.threadId);
      const origin = params.fromUser ? "user" : "planner";
      const added = board.addGoals(run.id, params.add ?? [], origin);
      const reopened = (params.reopen ?? []).map((r) => board.reopenGoal(run.id, r.goalId, r.reason, origin));
      if (!added.length && !reopened.length) return "No change: the goals already exist.";
      return [
        ...added.map((g) => `Goal #${g.id} added: ${oneLine(g.summary, 200)}`),
        ...reopened.map((g) => `Goal #${g.id} reopened.`),
      ].join("\n");
    },
  });

  rt.tool({
    name: "blackboard_set_constraints",
    description:
      "Add or remove the run's constraints: rules about what may (allow) or may not (deny) be done. Every worker sees them as its highest-priority rules. Write each so it stands alone, with concrete names.",
    labels: ["Updating constraints", "Updated constraints"],
    parameters: z.object({
      add: z.array(z.object({ type: z.enum(["allow", "deny"]), text: z.string().trim().min(1).max(600) })).max(20).optional(),
      remove: z.array(z.number().int().positive()).max(20).optional(),
    }),
    async execute(params, ctx) {
      const run = await rt.requirePlanner(ctx.threadId);
      const added = board.addConstraints(run.id, params.add ?? [], "planner");
      const removed = (params.remove ?? []).map((id) => board.removeConstraint(run.id, id));
      const lines = [
        ...added.map((c) => `Constraint #${c.id} (${String(c.data.type)}) added.`),
        ...removed.map((c) => `Constraint #${c.id} removed.`),
      ];
      if (added.length && board.countNodes(run.id, "intent", ["running", "waiting"])) {
        lines.push("Running workers started with the old constraints. Steer any whose work a new constraint affects.");
      }
      return lines.length ? lines.join("\n") : "No change.";
    },
  });

  rt.tool({
    name: "blackboard_set_context",
    description:
      "Replace the run's shared context: what every intent needs, such as conventions, helpers to reuse, run commands, or rules of method. New workers get it in their brief; running workers keep the brief they started with.",
    labels: ["Updating shared context", "Updated shared context"],
    parameters: z.object({ context: z.string().max(8000).describe("The full shared context. Empty clears it.") }),
    async execute(params, ctx) {
      const run = await rt.requirePlanner(ctx.threadId);
      board.updateRun(run.id, { context: params.context.trim() || null });
      return params.context.trim() ? "Shared context saved." : "Shared context cleared.";
    },
  });

  rt.tool({
    name: "blackboard_dispatch",
    description:
      "Queue new intents: as many per call as the run has worker slots, and at least 4. Each becomes a worker thread in its own worktree when its dependencies are done and a slot is free. Refuses an intent that repeats a live one, writes that overlap a concurrent intent, and check intents beyond the run's check mode.",
    labels: ["Dispatching intents", "Dispatched intents"],
    parameters: z.object({ intents: z.array(intentSchema).min(1).max(dispatchLimit(MAX_PARALLEL)) }),
    async execute(params, ctx) {
      const run = await rt.requirePlanner(ctx.threadId);
      const added = board.addIntents(run.id, params.intents, "planner");
      board.updateRun(run.id, { nudgeFingerprint: null });
      const started = await rt.pump(run.id);
      const byId = new Map(started.map((s) => [s.intent.id, s]));
      const paused = pausedUntil(board.requireRun(run.id));
      const lines = added.map((intent) => {
        const s = byId.get(intent.id);
        if (s?.threadId) return `#${intent.id} started: @thread:${s.threadId}`;
        if (s?.error) return `#${intent.id} could not start: ${s.error}`;
        return `#${intent.id} queued (waits for ${paused ? "the pause to end, " : ""}dependencies or a free slot)`;
      });
      if (paused) {
        lines.push(`Dispatch is paused for ${span(paused - Date.now())} more, because several threads hit a provider limit close together. Queued intents start by themselves when the pause ends.`);
      }
      return lines.join("\n");
    },
  });

  rt.tool({
    name: "blackboard_prove_goal",
    description:
      "Mark a goal met with the facts or user guidance hints (blackboard_hint with fromUser) that prove it. Accepts only observed facts whose source is tool_output or user_input, and active user hints; inferred facts, external content, and non-user hints cannot close a goal.",
    labels: ["Proving a goal", "Proved a goal"],
    parameters: z.object({
      goalId: z.number().int().positive(),
      evidence: z.array(z.number().int().positive()).min(1).max(10),
      reason: z.string().trim().min(1).max(2000).describe("Why the evidence satisfies the goal, with measured values."),
    }),
    async execute(params, ctx) {
      const run = await rt.requirePlanner(ctx.threadId);
      board.proveGoal(run.id, params.goalId, params.evidence, params.reason, "planner");
      const open = board.countNodes(run.id, "goal", ["open"]);
      if (open) return `Goal #${params.goalId} is met. ${open} goal${open === 1 ? "" : "s"} still open.`;
      return run.settings.review
        ? `Goal #${params.goalId} is met, and every goal is now met. Call blackboard_request_review once no worker is running.`
        : `Goal #${params.goalId} is met, and every goal is now met. Verify the key evidence yourself, then call blackboard_finish_run.`;
    },
  });

  rt.tool({
    name: "blackboard_todo",
    description:
      "Replace the planner's todo list, which persists across wakes. Use it to hold a serial chain: list every step, mark done steps completed, and dispatch only the step whose inputs exist.",
    labels: ["Updating the plan", "Updated the plan"],
    parameters: z.object({
      items: z
        .array(z.object({ text: z.string().trim().min(1).max(600), status: z.enum(["pending", "in_progress", "completed"]) }))
        .max(30),
    }),
    async execute(params, ctx) {
      const run = await rt.requirePlanner(ctx.threadId);
      board.updateRun(run.id, { todo: params.items });
      return `Todo list saved (${params.items.length} items).`;
    },
  });

  rt.tool({
    name: "blackboard_steer",
    description:
      "Send a course correction to a running worker without stopping it, such as 'stop X, focus on Y'. It arrives before the worker's next step.",
    labels: ["Steering a worker", "Steered a worker"],
    parameters: z.object({
      intentId: z.number().int().positive(),
      message: z.string().trim().min(1).max(2000).describe("What to stop and what to do instead."),
    }),
    async execute(params, ctx) {
      const run = await rt.requirePlanner(ctx.threadId);
      const intent = board.requireNode(params.intentId, run.id, "intent");
      if (intent.status !== "running" || !intent.threadId) throw new BoardError(`intent #${intent.id} is ${intent.status}, not running`);
      await rt.sendText(intent.threadId, `[Blackboard] Course correction from the planner:\n${params.message}`, "steer-if-active");
      const steers = (intent.data.steers as unknown[] | undefined) ?? [];
      const now = Date.now();
      board.updateNode(intent.id, {
        data: {
          steers: [...steers, { message: params.message, at: now }],
          ...(typeof intent.data.interruptedAt === "number"
            ? {
                interruptedResumedAt: Math.max(now, intent.data.interruptedAt),
                interruptedResumedKey: intent.data.interruptedKey ?? null,
              }
            : {}),
        },
      });
      return `Sent to the worker of intent #${intent.id}.`;
    },
  });

  rt.tool({
    name: "blackboard_stop_intent",
    description:
      "Stop a worker whose whole direction is wrong, or drop an unmerged intent's patch. The intent ends as stopped and its dependents are skipped. A running worker's partial changes are saved for a later resolves.",
    labels: ["Stopping an intent", "Stopped an intent"],
    parameters: z.object({ intentId: z.number().int().positive(), reason: z.string().trim().min(1).max(500) }),
    async execute(params, ctx) {
      const run = await rt.requirePlanner(ctx.threadId);
      const intent = board.requireNode(params.intentId, run.id, "intent");
      if (!([...LIVE_INTENT, "unmerged"] as string[]).includes(intent.status)) {
        throw new BoardError(`intent #${intent.id} already finished as ${intent.status}`);
      }
      rt.cancelPendingRetry(intent.id);
      if (intent.threadId) rt.cancelPendingResume(intent.threadId);
      const finish = async () => {
        const stopped = board.finishIntent(intent.id, {
          status: "stopped",
          summary: "",
          origin: "planner",
          error: `stopped by the planner: ${params.reason}`,
        });
        await rt.archiveChildThread(stopped);
      };
      if (intent.threadId && intent.status !== "unmerged") {
        // Keep its partial changes for a later intent that continues it.
        await rt.stopThread(intent.threadId, {
          settle: async () => {
            await rt.savePartial(run, intent);
            await finish();
          },
        });
      } else {
        await finish();
      }
      await rt.pump(run.id);
      return `Intent #${intent.id} stopped.`;
    },
  });

  rt.tool({
    name: "blackboard_answer",
    description: "Answer a worker's open question. The answer goes to the waiting worker, which resumes its intent.",
    labels: ["Answering a worker", "Answered a worker"],
    parameters: z.object({
      questionId: z.number().int().positive(),
      answer: z.string().trim().min(1).max(4000),
      fromUser: z.boolean().optional().describe("True when the answer is the user's own words or decision."),
    }),
    async execute(params, ctx) {
      const run = await rt.requirePlanner(ctx.threadId);
      board.requireNode(params.questionId, run.id, "question");
      const origin = params.fromUser ? "user" : "planner";
      const { question, intent } = board.answerQuestion(params.questionId, params.answer, origin);
      rt.cancelQuestionReminder(question.id);
      if (intent.threadId) {
        await rt.sendText(
          intent.threadId,
          `[Blackboard] The ${origin} answered your question #${params.questionId}.\nQ: ${question.summary}\nA: ${params.answer}\n\nContinue your intent and finish it.`,
          "steer-if-active",
        );
      }
      return `Answer sent to the worker of intent #${intent.id}.`;
    },
  });

  rt.tool({
    name: "blackboard_integrate",
    description:
      "Retry applying an unmerged intent's patch to your checkout, after the conflict is gone or once you accept its changes outside its writes (allowOutside).",
    labels: ["Integrating a patch", "Integrated a patch"],
    parameters: z.object({
      intentId: z.number().int().positive(),
      allowOutside: z.boolean().optional().describe("Accept changes outside the intent's writes."),
    }),
    async execute(params, ctx) {
      const run = await rt.requirePlanner(ctx.threadId);
      const intent = board.requireNode(params.intentId, run.id, "intent");
      if (intent.status !== "unmerged") throw new BoardError(`intent #${intent.id} is ${intent.status}, not unmerged`);
      const outside = (intent.data.outside as string[] | undefined) ?? [];
      if (outside.length && !params.allowOutside) {
        throw new BoardError(
          `the patch changes paths outside the intent's writes: ${outside.join(", ")}. Pass allowOutside: true if they belong to the intent, or stop it.`,
        );
      }
      const result = await rt.integrateIntent(run, intent.id);
      if (!result.ok) {
        throw new BoardError(
          `the patch still does not apply: ${oneLine(result.message, 600)}. Dispatch an intent with resolves: [${intent.id}], or stop it.`,
        );
      }
      await rt.pump(run.id);
      return `Intent #${intent.id} integrated: ${result.message}.`;
    },
  });

  rt.tool({
    name: "blackboard_record_fix",
    description:
      "Record a small fix you made yourself in your checkout, such as a wrong number, a typo, or a mismatch between two workers' files. The next reviewer judges it with the rest of the work.",
    labels: ["Recording a fix", "Recorded a fix"],
    parameters: z.object({
      text: z.string().trim().min(1).max(1000).describe("What you changed and why."),
      files: z.array(z.string().trim().min(1)).min(1).max(20).describe("Paths relative to the repository root."),
    }),
    async execute(params, ctx) {
      const run = await rt.requirePlanner(ctx.threadId);
      const fix = board.addFix(run.id, params.text, params.files, "planner");
      return `Fix #${fix.id} recorded. Report it to the user.${run.settings.review ? " The run needs a review after it before it can complete." : ""}`;
    },
  });

  rt.tool({
    name: "blackboard_request_review",
    description:
      "Start a fresh review of the current cycle. Each reviewer works in a clean worktree holding the whole result, and a run with several goals may split them among reviewers. Every goal gets one verdict. Needs no running, waiting, or merging worker and no unmerged patch; skips queued intents.",
    labels: ["Starting a review", "Started a review"],
    parameters: z.object({
      note: z.string().max(2000).optional().describe("What the reviewer should know, such as what changed since the last review."),
    }),
    async execute(params, ctx) {
      const run = await rt.ensureWorkspace(await rt.requirePlanner(ctx.threadId));
      const { reviews, skipped } = board.startReview(run.id, params.note?.trim() || null, "planner", run.settings.reviewParts);
      const started: string[] = [];
      try {
        if (run.settings.workspace === "worktree" && run.baselineCommit) {
          const root = await rt.checkoutRoot(run);
          if (!root) throw new BoardError("the planner's checkout could not be found");
          const baseline = run.baselineCommit;
          // Every part judges the same result.
          const result = await rt.withRunLock(run.id, () => git.snapshot(root, baseline));
          for (const review of reviews) board.savePatch(run.id, REVIEW(review.id), result);
        }
        const environment = await rt.childEnvironment(run);
        const provider = await rt.plannerProvider(run);
        for (const review of reviews) {
          const part = reviews.length > 1 ? `, part ${Number(review.data.part)} of ${reviews.length}` : "";
          const thread = await bb.sdk.threads.spawn({
            projectId: run.projectId,
            environment,
            prompt: reviewerBrief(board, run, review),
            title: oneLine(`Review ${run.id}: cycle ${run.cycle}${part}`, 80),
            ...(run.plannerThreadId ? { parentThreadId: run.plannerThreadId, parentNotifications: "stuck" as const } : {}),
            ...targetArgs(run.settings.reviewer, provider),
            visibility: run.settings.workerVisibility,
            pluginMetadata: { runId: run.id, role: "reviewer", reviewId: review.id },
          });
          board.updateNode(review.id, { threadId: thread.id, data: { startedAt: Date.now() } });
          started.push(thread.id);
        }
        const skippedLine = skipped.length ? ` Skipped queued intents ${skipped.map((i) => `#${i}`).join(", ")}.` : "";
        if (reviews.length === 1) {
          return `Review #${reviews[0]!.id} started: @thread:${started[0]}.${skippedLine} End your turn; its verdict wakes you.`;
        }
        return `Review started with ${reviews.length} reviewers, each with a share of the goals: ${reviews
          .map((r, i) => `#${r.id} @thread:${started[i]}`)
          .join(", ")}.${skippedLine} End your turn; one message wakes you when every part has ended.`;
      } catch (error) {
        // One reviewer that cannot start ends the whole review, so its parts do not disagree on coverage.
        for (const review of reviews) {
          const fresh = board.getNode(review.id);
          // The reviewer may not have started a turn yet.
          if (fresh?.threadId) await rt.stopThread(fresh.threadId, { quiet: true });
          const failed = board.failReview(review.id, `could not start the reviewer: ${message(error)}`, true);
          await rt.archiveChildThread(failed);
        }
        throw error;
      }
    },
  });

  rt.tool({
    name: "blackboard_finish_run",
    description:
      "End the run. complete requires every goal met, every patch integrated, and (when the run requires one) a complete review with nothing recorded after it. blocked means no direction is left or the budget ran out; canceled means the user stopped it. Admits lessons as candidates for the user.",
    labels: ["Finishing the run", "Finished the run"],
    parameters: z.object({
      status: z.enum(["complete", "blocked", "canceled"]),
      summary: z.string().trim().min(1).max(4000).describe("What the run achieved and what remains."),
      lessons: z.array(lessonSchema).max(3).optional(),
    }),
    async execute(params, ctx) {
      const run = await rt.requirePlanner(ctx.threadId);
      if (params.status === "complete") {
        const blocker = board.completeBlocker(run.id);
        if (blocker) throw new BoardError(blocker);
      }
      const lessons = params.lessons?.length ? board.admitLessons(run.id, params.lessons) : [];
      const stopped = await rt.stopLiveWork(run, `run finished as ${params.status}`);
      const finished = board.updateRun(run.id, { status: params.status, summary: params.summary, finishedAt: Date.now() });
      await rt.archiveChildren(finished);
      const lines = [`Run ${run.id} finished as ${params.status}.`];
      if (stopped) lines.push(`Stopped ${stopped} live thread${stopped === 1 ? "" : "s"}.`);
      if (lessons.length) {
        lines.push(
          `Lessons recorded: ${lessons.map((l) => `${l.id} (${l.status})`).join(", ")}. The user adopts lessons with \`bb blackboard lessons adopt <id>\`; later runs see only adopted lessons by default.`,
        );
      }
      lines.push(`Now give the user the final report. Child threads are archived automatically when they finish.`);
      return lines.join("\n");
    },
  });

  rt.tool({
    name: "blackboard_cleanup",
    description:
      "Archive any remaining unarchived worker and reviewer threads of a finished run, which retires their worktrees. Finished child threads are also archived automatically.",
    labels: ["Cleaning up the run", "Cleaned up the run"],
    parameters: z.object({}),
    async execute(_params, ctx) {
      const run = await rt.requirePlanner(ctx.threadId, { finished: true });
      return archiveReport(await rt.archiveChildren(run));
    },
  });

  rt.tool({
    name: "blackboard_set_budget",
    description:
      "Change the run's intent budget. The budget is the user's limit: call this only when the user asks for it in this conversation, and set fromUser; never change it on your own judgment. Pass maxIntents for a new total, or add for that many more intents.",
    labels: ["Changing the budget", "Changed the budget"],
    parameters: z.object({
      maxIntents: z.number().int().min(1).max(MAX_BUDGET).optional().describe("The new total budget. It cannot be less than the intents already used."),
      add: z.number().int().min(1).max(MAX_BUDGET).optional().describe("Intents to add to the current budget. Use this or maxIntents, not both."),
      fromUser: z.boolean().optional().describe("Must be true: the user asked for this change."),
    }),
    async execute(params, ctx) {
      const run = await rt.requirePlanner(ctx.threadId, { finished: true });
      if (params.fromUser !== true) throw new BoardError("only the user can change the budget. Tell them what is left to do and ask, and pass fromUser: true once they say so.");
      if ((params.maxIntents === undefined) === (params.add === undefined)) throw new BoardError("pass maxIntents for a new total or add for more intents, and not both");
      const changed = board.setBudget(run.id, params.add !== undefined ? { add: params.add } : { total: params.maxIntents! });
      const left = changed.total - changed.used;
      if (changed.total === changed.before) return `The budget is already ${changed.before} intents: ${changed.used} used, ${left} left.`;
      return `Budget changed from ${changed.before} to ${changed.total} intents: ${changed.used} used, ${left} left.${
        changed.run.status === "running" ? "" : changed.run.status === "canceled" ? " The user canceled this run, and only the user can reopen it." : " The run is finished; dispatching an intent reopens it."
      }`;
    },
  });

  rt.tool({
    name: "blackboard_lessons",
    description:
      "List this project's lessons, or adopt or retire one. Adopted lessons reach later runs. Adopt or retire only when the user asks in this conversation, and set fromUser; never adopt a lesson on your own judgment.",
    labels: ["Updating lessons", "Updated lessons"],
    parameters: z.object({
      action: z.enum(["list", "adopt", "retire"]),
      lessonId: z.number().int().positive().optional().describe("Required for adopt and retire."),
      fromUser: z.boolean().optional().describe("Must be true for adopt and retire: the user asked for this change."),
    }),
    async execute(params, ctx) {
      const run = await rt.requirePlanner(ctx.threadId, { finished: true });
      if (params.action === "list") {
        const lessons = board.listLessons({ projectId: run.projectId, statuses: ["candidate", "adopted"] });
        if (!lessons.length) return "No lessons in this project.";
        return lessons.map((l) => `${l.id} [${l.status}, ${l.kind}, ${l.support} run${l.support === 1 ? "" : "s"}] When ${l.cue}: ${l.action}`).join("\n");
      }
      if (params.fromUser !== true) throw new BoardError("only the user can adopt or retire a lesson. Ask them, and pass fromUser: true once they say so.");
      if (!params.lessonId) throw new BoardError("pass lessonId");
      const lesson = board.requireLesson(params.lessonId);
      if (lesson.projectId !== run.projectId) throw new BoardError(`lesson ${lesson.id} belongs to another project`);
      const status = params.action === "adopt" ? "adopted" : "retired";
      board.setLessonStatus(lesson.id, status);
      return `Lesson ${lesson.id} ${status}.`;
    },
  });}
