// The `bb bots` CLI.

import { BoardError, COUNTED_INTENT, describeTarget, FINISHED_RUN, type LessonStatus, LIVE_INTENT, oneLine, reviewGroup, type Run } from "./board.js";
import { cliCommand, defineCli, PluginCliError } from "@get-bb/plugin-sdk";
import * as git from "./git.js";
import { span, table, tokenCount } from "./format.js";
import { renderNode, renderOverview } from "./prompts.js";
import { MAX_PARALLEL, modelsSchema, nameSchema, startSchema } from "./schemas.js";
import { answerOne } from "./decisions.js";
import { archiveReport } from "./runs.js";
import type { Runtime } from "./runtime.js";

function out(stdout: string) {
  return { exitCode: 0, stdout: stdout.endsWith("\n") ? stdout : `${stdout}\n` };
}

function wrap<T>(fn: () => Promise<T> | T): Promise<T> {
  return Promise.resolve()
    .then(fn)
    .catch((error) => {
      if (error instanceof BoardError || error instanceof git.GitError) throw new PluginCliError(error.message, { code: "board_refused" });
      throw error;
    });
}

const json = { type: "boolean", description: "Print JSON." } as const;

export function registerCli(rt: Runtime): void {
  const { bb, board } = rt;

  function cliRun(id: string): Run {
    const run = board.getRun(id);
    if (!run) throw new PluginCliError(`run ${id} does not exist`, { code: "run_not_found", hint: "Run `bb bots runs --all` to list runs." });
    return run;
  }

  function cliBot(id: string): { botId: string; run: Run } {
    const key = id.trim().toLowerCase();
    const byBot = board.currentRun(key);
    if (byBot) return { botId: byBot.botId, run: byBot };
    const byRun = board.getRun(key);
    if (byRun) {
      const current = board.currentRun(byRun.botId) ?? byRun;
      return { botId: current.botId, run: current };
    }
    throw new PluginCliError(`bot or run ${id} does not exist`, { code: "bot_not_found", hint: "Run `bb bots list --all` to list bots." });
  }

  function requireUnarchived(run: Run): void {
    if (board.isArchived(run.botId)) {
      throw new BoardError(`Bot ${run.botId} is archived. Restore it first with \`bb bots restore ${run.botId}\`.`);
    }
  }

  bb.cli.register(
    defineCli({
      name: "bots",
      summary: "Work with bots and their crews",
      description:
        "Start Bots runs, read their boards, steer them as the user (hints, goals, constraints, answers), retire their threads and worktrees, and review lessons and capability gaps.",
      commands: {
        start: cliCommand({
          summary: "Preview setup for a new bot. Add --launch to confirm it",
          positionals: [{ name: "request", description: "The full request for the bot", required: true, variadic: true }],
          options: {
            launch: { type: "boolean", description: "Confirm this setup and launch the crew" },
            title: { type: "string", description: "Short run title" },
            goal: { type: "string", repeatable: true, description: "An acceptance criterion; repeat for several" },
            deny: { type: "string", repeatable: true, description: "A rule: something that must not be done" },
            allow: { type: "string", repeatable: true, description: "A rule: something explicitly allowed" },
            context: { type: "string", description: "Shared context for every intent" },
            source: { type: "string", repeatable: true, description: "Absolute path of a file the work must use" },
            input: { type: "string", repeatable: true, description: "Absolute path of a git-ignored file the work needs" },
            setup: { type: "string", description: "Command a fresh worktree runs first" },
            smoke: { type: "string", description: "Fast check run in the checkout after each integration" },
            checks: { type: "enum", values: ["review", "once", "thorough"], description: "Check intents allowed" },
            name: { type: "string", description: "Job title for the bot, such as Release Engineer" },
            "allow-commit": { type: "boolean", description: "Allow reviewed commits (one by default, multiple on request) on the current branch" },
            parallel: { type: "integer", min: 1, max: MAX_PARALLEL, description: `Most workers at once (1-${MAX_PARALLEL})` },
            reviewers: { type: "integer", min: 1, max: 10, description: "Most reviewers per review (1-10)" },
            "no-merge-gate": { type: "boolean", description: "Apply patches without the smoke check in the worker's worktree first" },
            deadline: { type: "duration", defaultUnit: "m", description: "Time until wrap-up, such as 90m or 2h" },
            "worker-provider": { type: "string", description: "Provider id for workers" },
            "worker-model": { type: "string", description: "Model id for workers" },
            "worker-reasoning": { type: "string", description: "Reasoning level for workers" },
            "reviewer-provider": { type: "string", description: "Provider id for the reviewer" },
            "reviewer-model": { type: "string", description: "Model id for the reviewer" },
            "reviewer-reasoning": { type: "string", description: "Reasoning level for the reviewer" },
            "bot-provider": { type: "string", description: "Provider id for the bot" },
            "bot-model": { type: "string", description: "Model id for the bot" },
            "bot-reasoning": { type: "string", description: "Reasoning level for the bot" },
            project: { type: "string", description: "Project id; defaults to the calling thread's project" },
            json,
          },
          async run(input, ctx) {
            return wrap(async () => {
              const o = input.options;
              const projectId = o.project ?? ctx.projectId;
              if (!projectId) {
                throw new PluginCliError("no project", { code: "missing_project", hint: "Pass --project <proj_id>." });
              }
              const target = (provider?: string, model?: string, reasoningLevel?: string) =>
                provider || model || reasoningLevel ? { provider, model, reasoningLevel } : undefined;
              const worker = target(o["worker-provider"], o["worker-model"], o["worker-reasoning"]);
              const parsed = startSchema.safeParse({
                request: input.positionals.request.join(" "),
                title: o.title,
                goals: o.goal,
                constraints: [...o.deny.map((text) => ({ type: "deny", text })), ...o.allow.map((text) => ({ type: "allow", text }))],
                context: o.context,
                sources: o.source,
                inputs: o.input,
                setup: o.setup,
                smokeCheck: o.smoke,
                checks: o.checks,
                name: o.name,
                allowCommit: o["allow-commit"],
                reviewers: o.reviewers,
                mergeGate: o["no-merge-gate"] ? false : undefined,
                parallel: o.parallel,
                deadlineMinutes: o.deadline ? Math.max(1, Math.round(o.deadline / 60_000)) : undefined,
                workers: worker ? [worker] : undefined,
                reviewer: target(o["reviewer-provider"], o["reviewer-model"], o["reviewer-reasoning"]),
                bot: target(o["bot-provider"], o["bot-model"], o["bot-reasoning"]),
              });
              if (!parsed.success) {
                throw new PluginCliError(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "), { code: "invalid_input" });
              }
              if (!o.launch) {
                const caller = ctx.threadId ? await rt.origin(ctx.threadId, projectId) : null;
                const checkout = await rt.resolveCheckout(projectId, caller?.environmentId);
                const preview = { ...parsed.data, projectId, checkout: checkout.root, bot: parsed.data.bot ?? caller?.target ?? "Project default",
                  workers: parsed.data.workers ?? "Same as bot", reviewer: parsed.data.reviewer ?? "Same as bot",
                  parallel: parsed.data.parallel ?? rt.settings.parallel, reviewers: parsed.data.reviewers ?? rt.settings.reviewParts,
                  allowCommit: parsed.data.allowCommit === true };
                return out(JSON.stringify(preview, null, 2) + (o.json ? "" : "\nReview these settings. Repeat with --launch to start."));
              }
              const { run, botThreadId } = await rt.startRun(parsed.data, { threadId: ctx.threadId, projectId });
              if (o.json) return out(JSON.stringify({ runId: run.id, botThreadId }));
              return out(`Started run ${run.id}. Bot thread: @thread:${botThreadId}`);
            });
          },
        }),
        list: cliCommand({
          summary: "List bots",
          options: {
            archived: { type: "boolean", description: "Only archived bots" },
            all: { type: "boolean", description: "Include archived bots" },
            project: { type: "string", description: "Only this project's bots" },
            json,
          },
          async run(input) {
            const archived = board.archivedBots();
            const bots = board.bots()
              .filter((r) => !input.options.project || r.projectId === input.options.project)
              .map((r) => ({
                botId: r.botId,
                runId: r.id,
                name: r.settings.name,
                status: archived.has(r.botId) ? "archived" : "active",
                archivedAt: archived.get(r.botId) ?? null,
                checkout: r.settings.checkout,
                threadId: r.botThreadId,
                updatedAt: r.updatedAt,
              }))
              .filter((b) => input.options.all ? true : input.options.archived ? b.archivedAt !== null : b.archivedAt === null);
            if (input.options.json) return out(JSON.stringify(bots, null, 2));
            if (!bots.length) {
              if (input.options.archived) return out("No archived bots.");
              return out(input.options.all ? "No bots." : "No active bots. Pass --all or --archived to include archived bots.");
            }
            return out(
              bots
                .map((b) => `${b.botId}  [${b.status}]  ${b.name}  (run ${b.runId}, ${b.checkout})`)
                .join("\n"),
            );
          },
        }),
        archive: cliCommand({
          summary: "Archive an idle bot and its current thread, preserving history",
          positionals: [{ name: "bot", description: "Bot id (c1) or run id (r1)", required: true }],
          options: { json },
          async run(input) {
            return wrap(async () => {
              const { botId } = cliBot(input.positionals.bot);
              const res = await rt.archiveBot(botId);
              if (input.options.json) return out(JSON.stringify(res));
              if (!res.changed) return out(`Bot ${res.botId} is already archived.`);
              return out(`Archived bot ${res.botId}. Conversations, threads, and history remain intact.`);
            });
          },
        }),
        restore: cliCommand({
          summary: "Restore an archived bot and its current thread",
          positionals: [{ name: "bot", description: "Bot id (c1) or run id (r1)", required: true }],
          options: { json },
          async run(input) {
            return wrap(async () => {
              const { botId } = cliBot(input.positionals.bot);
              const res = await rt.restoreBot(botId);
              if (input.options.json) return out(JSON.stringify(res));
              if (!res.changed) return out(`Bot ${res.botId} is already active.`);
              return out(`Restored bot ${res.botId}.`);
            });
          },
        }),
        runs: cliCommand({
          summary: "List runs",
          options: {
            all: { type: "boolean", description: "Include finished runs" },
            project: { type: "string", description: "Only this project's runs" },
            json,
          },
          async run(input) {
            const runs = board.listRuns({ projectId: input.options.project, includeFinished: input.options.all });
            if (input.options.json) return out(JSON.stringify(runs, null, 2));
            if (!runs.length) return out(input.options.all ? "No runs." : "No active runs. Pass --all to include finished runs.");
            return out(
              runs
                .map((r) => {
                  const goals = board.listNodes(r.id, "goal");
                  const met = goals.filter((g) => g.status === "met").length;
                  const live = board.countNodes(r.id, "intent", LIVE_INTENT);
                  return `${r.id}  [${r.status}]  ${r.title}  (cycle ${r.cycle}, goals ${met}/${goals.length} met, ${live} live intents, bot ${r.botThreadId ?? "none"})`;
                })
                .join("\n"),
            );
          },
        }),
        stats: cliCommand({
          summary: "Compare what runs cost: one row per run",
          options: {
            project: { type: "string", description: "Only this project's runs" },
            limit: { type: "string", description: "Most runs to list, newest first (default 20)" },
            json,
          },
          async run(input) {
            const limit = Math.min(200, Math.max(1, Number(input.options.limit) || 20));
            const now = Date.now();
            const rows = board.listRuns({ projectId: input.options.project, includeFinished: true, limit }).map((run) => {
              const intents = board.listNodes(run.id, "intent");
              return {
                run: run.id,
                status: run.status,
                title: run.title,
                parallel: run.settings.parallel,
                wallMs: (run.finishedAt ?? now) - run.createdAt,
                intents: board.countNodes(run.id, "intent", COUNTED_INTENT),
                done: intents.filter((i) => i.status === "done").length,
                reviews: new Set(board.listNodes(run.id, "review").map(reviewGroup)).size,
                ...board.measure(run.id),
              };
            });
            if (input.options.json) return out(JSON.stringify(rows, null, 2));
            if (!rows.length) return out("No runs.");
            const time = (ms: number | null) => (ms === null ? "-" : span(ms));
            const count = (n: number | null) => (n === null ? "-" : tokenCount(n));
            const header = ["run", "status", "par", "wall", "intents", "done", "bot turns", "tokens p/w/r", "median q/w/m", "checks", "gate fails", "bisects", "syncs", "reviews", "stalls", "pauses", "contended"];
            return out(
              `${table(
                header,
                rows.map((r) => [
                  r.run,
                  r.status,
                  String(r.parallel),
                  span(r.wallMs),
                  String(r.intents),
                  String(r.done),
                  String(r.botTurns),
                  `${count(r.botTokens)} / ${count(r.workerTokens)} / ${count(r.reviewerTokens)}`,
                  `${time(r.medianQueued)} / ${time(r.medianWorked)} / ${time(r.medianMerge)}`,
                  String(r.gateChecks),
                  String(r.gateFailures),
                  String(r.gateBisects),
                  String(r.syncs),
                  String(r.reviews),
                  String(r.stalls),
                  String(r.backoffs),
                  String(r.contended.length),
                ]),
                [2, 4, 5, 6, 9, 10, 11, 12, 13, 14, 15, 16],
              )}\n\nTokens: bot / workers / reviewers, counted only for threads whose provider reports them. Median intent: queued / worked / merge. Checks: smoke checks the merge queue ran.`,
            );
          },
        }),
        show: cliCommand({
          summary: "Print a run's board",
          positionals: [{ name: "run", description: "Run id, such as r3", required: true }],
          options: { json },
          async run(input) {
            const run = cliRun(input.positionals.run);
            if (input.options.json) {
              const kinds = ["goal", "constraint", "intent", "fact", "hint", "question", "review", "fix"] as const;
              return out(JSON.stringify({ run, nodes: kinds.flatMap((k) => board.listNodes(run.id, k)) }, null, 2));
            }
            return out(renderOverview(board, run, Date.now(), { role: "user" }));
          },
        }),
        facts: cliCommand({
          summary: "List a run's facts, newest first",
          positionals: [{ name: "run", description: "Run id", required: true }],
          options: {
            query: { type: "string", aliases: ["q"], description: "Text to match" },
            limit: { type: "integer", min: 1, max: 500, default: 50, description: "Most facts to print (1-500)" },
            json,
          },
          async run(input) {
            const run = cliRun(input.positionals.run);
            const facts = (
              input.options.query
                ? board.search(run.id, input.options.query, 500).filter((n) => n.kind === "fact")
                : board.listNodes(run.id, "fact", { order: "desc", limit: input.options.limit })
            ).slice(0, input.options.limit);
            if (input.options.json) return out(JSON.stringify(facts, null, 2));
            if (!facts.length) return out("No facts.");
            return out(
              facts
                .map((f) => `#${f.id} [${String(f.data.confidence)}, ${String(f.data.source)}${f.data.negative ? ", negative" : ""}] ${oneLine(f.summary, 300)}`)
                .join("\n"),
            );
          },
        }),
        node: cliCommand({
          summary: "Print one board node in full",
          positionals: [{ name: "id", description: "Node id", required: true }],
          options: { json },
          async run(input) {
            const id = Number(input.positionals.id.replace(/^#/, ""));
            const node = Number.isInteger(id) ? board.getNode(id) : null;
            if (!node) throw new PluginCliError(`node ${input.positionals.id} does not exist`, { code: "node_not_found" });
            if (input.options.json) return out(JSON.stringify({ node, upstream: board.parents(id), downstream: board.children(id) }, null, 2));
            return out(renderNode(board, node));
          },
        }),
        rename: cliCommand({
          summary: "Give a bot or a crew member a job title",
          positionals: [
            { name: "run", description: "Run id", required: true },
            { name: "title", description: "Job title", required: true, variadic: true },
          ],
          options: { member: { type: "integer", min: 1, max: Number.MAX_SAFE_INTEGER, description: "Worker assignment or review id" } },
          async run(input) {
            return wrap(async () => {
              const run = cliRun(input.positionals.run);
              const parsed = nameSchema.safeParse(input.positionals.title.join(" "));
              if (!parsed.success) throw new BoardError("Use a job title between 1 and 48 characters.");
              const name = parsed.data;
              const member = input.options.member;
              if (!member) {
                await rt.configureBot(run.id, { name });
                return out(`Bot title saved as ${name}.`);
              }
              return rt.withRunLock(run.id, async () => {
                requireUnarchived(run);
                const node = board.requireNode(member, run.id);
                if (node.kind !== "intent" && node.kind !== "review") throw new BoardError("Choose a worker assignment or review id.");
                if (node.threadId) {
                  await bb.sdk.threads.update({ threadId: node.threadId, title: oneLine(`${name} · ${run.id} #${node.id}`, 80) });
                }
                board.updateNode(node.id, { data: { name } });
                return out(`Crew member #${node.id} is now ${name}.`);
              });
            });
          },
        }),
        hint: cliCommand({
          summary: "Add guidance from the user and tell the bot",
          positionals: [
            { name: "run", description: "Run id", required: true },
            { name: "text", description: "The guidance", required: true, variadic: true },
          ],
          async run(input) {
            return wrap(async () => {
              const found = cliRun(input.positionals.run);
              return rt.withRunLock(found.id, async () => {
                const run = board.requireRun(found.id);
                requireUnarchived(run);
                const node = board.addHint(run.id, input.positionals.text.join(" "), "user", null);
                await rt.notifyBot(run, `[Bots] The user added guidance #${node.id}: ${node.summary}`);
                return out(`Guidance #${node.id} added; the bot was told.`);
              });
            });
          },
        }),
        goal: cliCommand({
          summary: "Add a goal from the user and tell the bot",
          positionals: [
            { name: "run", description: "Run id", required: true },
            { name: "text", description: "The goal", required: true, variadic: true },
          ],
          async run(input) {
            return wrap(async () => {
              const found = cliRun(input.positionals.run);
              return rt.withRunLock(found.id, async () => {
                const run = board.requireRun(found.id);
                requireUnarchived(run);
                const [goal] = board.addGoals(run.id, [input.positionals.text.join(" ")], "user");
                if (!goal) return out("That goal already exists.");
                await rt.notifyBot(board.requireRun(run.id), `[Bots] The user added goal #${goal.id}: ${goal.summary}`);
                return out(`Goal #${goal.id} added; the bot was told.`);
              });
            });
          },
        }),
        constraint: cliCommand({
          summary: "Add a constraint from the user and tell the bot",
          positionals: [
            { name: "run", description: "Run id", required: true },
            { name: "text", description: "The rule, with concrete names", required: true, variadic: true },
          ],
          options: { type: { type: "enum", values: ["deny", "allow"], default: "deny", description: "deny or allow" } },
          async run(input) {
            return wrap(async () => {
              const found = cliRun(input.positionals.run);
              return rt.withRunLock(found.id, async () => {
                const run = board.requireRun(found.id);
                requireUnarchived(run);
                const type = input.options.type as "deny" | "allow";
                const [c] = board.addConstraints(run.id, [{ type, text: input.positionals.text.join(" ") }], "user");
                if (!c) return out("That constraint already exists.");
                await rt.notifyBot(run, `[Bots] The user added constraint #${c.id} (${type}): ${c.summary}. Steer any running worker it affects.`);
                return out(`Constraint #${c.id} added; the bot was told.`);
              });
            });
          },
        }),
        models: cliCommand({
          summary: "Print a run's worker and reviewer models, or change them for threads that start later",
          positionals: [{ name: "run", description: "Run id", required: true }],
          options: {
            "worker-provider": { type: "string", description: "Provider id for workers" },
            "worker-model": { type: "string", description: "Model id for workers" },
            "worker-reasoning": { type: "string", description: "Reasoning level for workers" },
            "reviewer-provider": { type: "string", description: "Provider id for the reviewer" },
            "reviewer-model": { type: "string", description: "Model id for the reviewer" },
            "reviewer-reasoning": { type: "string", description: "Reasoning level for the reviewer" },
          },
          async run(input) {
            return wrap(async () => {
              const run = cliRun(input.positionals.run);
              const o = input.options;
              const target = (provider?: string, model?: string, reasoningLevel?: string) =>
                provider || model || reasoningLevel ? { provider, model, reasoningLevel } : undefined;
              const worker = target(o["worker-provider"], o["worker-model"], o["worker-reasoning"]);
              const reviewer = target(o["reviewer-provider"], o["reviewer-model"], o["reviewer-reasoning"]);
              if (!worker && !reviewer) {
                return out(`Workers: ${run.settings.workers.map(describeTarget).join("; ")}\nReviewer: ${describeTarget(run.settings.reviewer)}`);
              }
              return rt.withRunLock(run.id, async () => {
                requireUnarchived(board.requireRun(run.id));
                const change = modelsSchema.parse({ ...(worker ? { workers: [worker] } : {}), ...(reviewer ? { reviewer } : {}) });
                const { run: next, lines } = rt.setModels(run.id, change);
                const cliLines = lines.filter((line) => !line.includes("bots_stop_intent"));
                await rt.notifyBot(next, `[Bots] The user changed the run's models.\n${lines.join("\n")}`);
                return out([...cliLines, "The bot was told."].join("\n"));
              });
            });
          },
        }),
        answer: cliCommand({
          summary: "Answer a worker's open question",
          positionals: [
            { name: "question", description: "Question node id", required: true },
            { name: "text", description: "The answer", required: true, variadic: true },
          ],
          async run(input) {
            return wrap(async () => {
              const id = Number(input.positionals.question.replace(/^#/, ""));
              const answer = input.positionals.text.join(" ");
              return out(await answerOne(rt, board.requireNode(id, undefined, "question"), answer, "user"));
            });
          },
        }),
        cancel: cliCommand({
          summary: "Cancel a run and stop its workers, reviewer, and bot",
          positionals: [{ name: "run", description: "Run id", required: true }],
          async run(input, ctx) {
            return wrap(async () => {
              const found = cliRun(input.positionals.run);
              if (FINISHED_RUN.includes(found.status)) return out(`Run ${found.id} already finished as ${found.status}.`);
              const stopped = await rt.cancelRun(found, ctx?.threadId);
              return out(`Run ${found.id} canceled; stopped ${stopped} thread${stopped === 1 ? "" : "s"}.`);
            });
          },
        }),
        worktrees: cliCommand({
          summary: "List a run's child threads and their worktrees",
          positionals: [{ name: "run", description: "Run id", required: true }],
          options: { json },
          async run(input) {
            const run = cliRun(input.positionals.run);
            const rows = rt.childThreads(run).map(({ node, threadId }) => ({
              node: node.id,
              kind: node.kind,
              status: node.status,
              threadId,
              environmentId: (node.data.environmentId as string | undefined) ?? null,
              worktreePath: (node.data.worktreePath as string | undefined) ?? null,
            }));
            if (input.options.json) return out(JSON.stringify(rows, null, 2));
            if (!rows.length) return out("No child threads.");
            return out(rows.map((r) => `#${r.node} ${r.kind} [${r.status}]  ${r.threadId}  ${r.worktreePath ?? "(worktree unknown)"}`).join("\n"));
          },
        }),
        cleanup: cliCommand({
          summary: "Archive a finished run's child threads, which retires their managed worktrees",
          positionals: [{ name: "run", description: "Run id", required: true }],
          async run(input) {
            return wrap(async () => {
              const run = cliRun(input.positionals.run);
              if (!FINISHED_RUN.includes(run.status)) {
                throw new PluginCliError(`run ${run.id} is still running`, {
                  code: "run_running",
                  hint: `Finish or cancel it first: bb bots cancel ${run.id}`,
                });
              }
              return out(archiveReport(await rt.archiveChildren(run)));
            });
          },
        }),
        lessons: cliCommand({
          summary: "List lessons from finished runs",
          options: {
            project: { type: "string", description: "Only this project's lessons" },
            all: { type: "boolean", description: "Include retired lessons" },
            json,
          },
          async run(input, ctx) {
            const projectId = input.options.project ?? ctx.projectId;
            const statuses: LessonStatus[] = input.options.all ? ["candidate", "adopted", "retired"] : ["candidate", "adopted"];
            const lessons = board.listLessons({ projectId, statuses });
            if (input.options.json) return out(JSON.stringify(lessons, null, 2));
            if (!lessons.length) return out("No lessons.");
            return out(
              lessons
                .map(
                  (l) =>
                    `${l.id}  [${l.status}, ${l.kind}, ${l.support} run${l.support === 1 ? "" : "s"}, shown ${board.lessonUsageCount(l.id)}x]  When ${l.cue}: ${l.action}`,
                )
                .join("\n"),
            );
          },
        }),
        "lessons show": cliCommand({
          summary: "Show a lesson and its evidence",
          positionals: [{ name: "id", description: "Lesson id", required: true }],
          async run(input) {
            return wrap(() => {
              const lesson = board.requireLesson(Number(input.positionals.id));
              const evidence = board.lessonEvidence(lesson.id).map((e) => {
                const node = board.getNode(e.nodeId);
                return `- ${e.runId} #${e.nodeId}${node ? ` ${node.kind}: ${oneLine(node.summary, 200)}` : " (deleted)"}`;
              });
              return out(
                `Lesson ${lesson.id} [${lesson.status}, ${lesson.kind}] in ${lesson.projectId}\nWhen ${lesson.cue}: ${lesson.action}\nEvidence:\n${evidence.join("\n")}`,
              );
            });
          },
        }),
        "lessons adopt": cliCommand({
          summary: "Adopt a lesson so later runs see it",
          positionals: [{ name: "id", description: "Lesson id", required: true }],
          async run(input) {
            return wrap(() => out(`Lesson ${board.setLessonStatus(Number(input.positionals.id), "adopted").id} adopted.`));
          },
        }),
        "lessons retire": cliCommand({
          summary: "Retire a lesson so no run sees it",
          positionals: [{ name: "id", description: "Lesson id", required: true }],
          async run(input) {
            return wrap(() => out(`Lesson ${board.setLessonStatus(Number(input.positionals.id), "retired").id} retired.`));
          },
        }),
        gaps: cliCommand({
          summary: "List capabilities workers needed and did not have",
          options: { project: { type: "string", description: "Only this project's gaps" }, json },
          async run(input, ctx) {
            const gaps = board.listGaps(input.options.project ?? ctx.projectId);
            if (input.options.json) return out(JSON.stringify(gaps, null, 2));
            if (!gaps.length) return out("No capability gaps reported.");
            return out(gaps.map((g) => `${g.count}x in ${g.runs} run${g.runs === 1 ? "" : "s"}  ${g.capability}${g.detail ? `: ${g.detail}` : ""}`).join("\n"));
          },
        }),
      },
    }),
  );}
