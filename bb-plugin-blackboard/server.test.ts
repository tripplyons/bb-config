import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { smoke } from "./git.js";
import type { BoardView } from "./rpc.js";
import plugin, { PLANNER_TOOLS, REVIEWER_TOOLS, START_TOOLS, WORKER_TOOLS } from "./server.js";

type Spawn = {
  prompt: string;
  title: string;
  parentThreadId?: string;
  parentNotifications?: string;
  pluginMetadata: Record<string, unknown>;
  environment: { type: string; workspace?: { type?: string; baseBranch?: { name?: string } } };
  model?: string;
  providerId?: string;
};
type Send = { threadId: string; mode: string; input: Array<{ text: string }> };
type Retry = { threadId: string; reason?: string };
type ThreadEventStub = { type: string; data: Record<string, unknown>; seq?: number; id?: string; createdAt?: number };

function text(result: unknown): string {
  if (typeof result === "string") return result;
  const r = result as { content: Array<{ text: string }> };
  return r.content.map((c) => c.text).join("\n");
}

function isError(result: unknown): boolean {
  return typeof result === "object" && result !== null && (result as { isError?: boolean }).isError === true;
}

function sh(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function write(root: string, path: string, content: string): void {
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), content);
}

/** A git repository with two committed files, standing in for the project checkout. */
function makeRepo(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "bb-repo-")));
  sh(root, "init", "-q", "-b", "main");
  sh(root, "config", "user.email", "test@example.com");
  sh(root, "config", "user.name", "Test");
  write(root, "notes.txt", "one\ntwo\nthree\n");
  write(root, "src/main.ts", "export const main = 1;\n");
  sh(root, "add", "-A");
  sh(root, "commit", "-q", "-m", "init");
  return root;
}

/**
 * A fake bb host. The planner's checkout is `checkout`. A thread spawned
 * with a managed worktree gets a real `git worktree` at the requested base
 * commit, the way bb provisions one.
 */
async function setup(opts: { settings?: Record<string, string | number | boolean>; checkout?: string } = {}) {
  const checkout = opts.checkout ?? realpathSync(mkdtempSync(join(tmpdir(), "bb-plain-")));
  let next = 0;
  const spawns: Spawn[] = [];
  const sends: Send[] = [];
  const retries: Retry[] = [];
  const stops: string[] = [];
  const archived: string[] = [];
  const metadata = new Map<string, unknown>();
  const envOf = new Map<string, string>();
  const paths = new Map<string, string>([["env_1", checkout]]);
  const threadEvents = new Map<string, ThreadEventStub[]>();
  const threadOutputs = new Map<string, string | null>();
  const threadStates = new Map<string, Record<string, unknown>>();
  const initialHost = createFakePluginHost({
    pluginId: "blackboard",
    agentSkillIds: ["blackboard"],
    settings: opts.settings ?? {},
    sdk: {
      threads: {
        get: async ({ threadId }: { threadId: string }) =>
          threadId.startsWith("thr_elsewhere")
            ? makeThreadResponse({ id: threadId, projectId: "proj_other", environmentId: "env_other", providerId: "codex", ...(threadStates.get(threadId) ?? {}) })
            : makeThreadResponse({
                id: threadId,
                projectId: "proj_1",
                environmentId: envOf.get(threadId) ?? "env_1",
                providerId: "claude-code",
                ...(threadStates.get(threadId) ?? {}),
              }),
        spawn: async (input: Spawn) => {
          next += 1;
          const id = `thr_${next}`;
          spawns.push(input);
          metadata.set(id, input.pluginMetadata);
          let environmentId = "env_1";
          if (input.environment.type === "host" && input.environment.workspace?.type === "managed-worktree") {
            const base = input.environment.workspace!.baseBranch!.name!;
            const path = join(realpathSync(tmpdir()), `bb-wt-${process.pid}-${Date.now()}-${id}`);
            sh(checkout, "worktree", "add", "-q", "--detach", path, base);
            environmentId = `env_${id}`;
            paths.set(environmentId, path);
          }
          envOf.set(id, environmentId);
          return makeThreadResponse({ id, projectId: "proj_1", environmentId, providerId: "claude-code" });
        },
        send: async (input: Send) => {
          sends.push(input);
          return {};
        },
        retry: async (input: Retry) => {
          retries.push(input);
          return {};
        },
        stop: async ({ threadId }: { threadId: string }) => {
          stops.push(threadId);
          return {};
        },
        archive: async ({ threadId }: { threadId: string }) => {
          archived.push(threadId);
          return {};
        },
        output: async ({ threadId }: { threadId: string }) => ({
          output: threadOutputs.has(threadId) ? threadOutputs.get(threadId)! : "final worker message",
        }),
        getPluginMetadata: async ({ threadId }: { threadId: string }) => metadata.get(threadId) ?? null,
        events: {
          // The calling thread's latest turn ran on this model.
          list: async ({ threadId, types }: { threadId: string; types?: string[] }) => {
            const custom = threadEvents.get(threadId);
            if (custom) return types?.length ? custom.filter((e) => types.includes(e.type)) : custom;
            return threadId === "thr_origin" && (!types || types.includes("client/turn/requested"))
              ? [{ type: "client/turn/requested", data: { execution: { model: "claude-opus-5-5", reasoningLevel: "high" } } }]
              : [];
          },
        },
      },
      projects: {
        get: async ({ projectId }: { projectId: string }) => ({
          id: projectId,
          sources: [{ id: "src_1", type: "local_path", hostId: "host_local", path: checkout, isDefault: true }],
        }),
      },
      environments: {
        get: async ({ environmentId }: { environmentId: string }) => ({
          id: environmentId,
          path: paths.get(environmentId) ?? null,
          hostId: "host_local",
        }),
      },
    } as never,
  });
  let current = initialHost;
  await plugin(current.bb);
  const call = (name: string, input: unknown, threadId: string) =>
    current.harness.behavior.callAgentTool(name, input, { threadId, projectId: "proj_1" });
  const configure = (threadId: string) =>
    current.harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: { id: threadId },
        pluginMetadata: (metadata.get(threadId) as never) ?? null,
      }),
    );
  const worktree = (threadId: string) => paths.get(envOf.get(threadId) ?? "")!;
  const active = (threadId: string, threadPatch: Record<string, unknown> = {}) =>
    current.harness.behavior.emitThreadEvent("thread.active", {
      thread: makeThreadResponse({ id: threadId, status: "active", ...threadPatch }),
    } as never);
  const idle = (threadId: string, lastAssistantText = "", threadPatch: Record<string, unknown> = {}) =>
    current.harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: threadId, ...threadPatch }),
      lastAssistantText,
    } as never);
  const fail = (threadId: string, error?: string | null) =>
    current.harness.behavior.emitThreadEvent("thread.failed", {
      thread: makeThreadResponse({ id: threadId }),
      error,
    } as never);
  const reload = async () => {
    current = await current.harness.lifecycle.reload(plugin);
  };
  return {
    get bb() {
      return current.bb;
    },
    get harness() {
      return current.harness;
    },
    call,
    configure,
    spawns,
    sends,
    retries,
    stops,
    archived,
    worktree,
    active,
    idle,
    fail,
    reload,
    threadEvents,
    threadOutputs,
    threadStates,
    checkout,
  };
}

type T = Awaited<ReturnType<typeof setup>>;

/** Starts a run from thr_origin and returns the planner thread id. */
async function startRun(t: T, extra: Record<string, unknown> = {}) {
  const result = await t.call("blackboard_start", { request: "Make the build faster", ...extra }, "thr_origin");
  expect(isError(result), text(result)).toBe(false);
  return `thr_${t.spawns.length}`;
}

const observed = (summary: string) => ({
  summary,
  evidence: "$ npm run build\nreal 12.1s",
  confidence: "observed",
  source: "tool_output",
});

function goalIds(overview: string): number[] {
  return [...overview.matchAll(/^\s*\d+\. #(\d+)/gm)].map((m) => Number(m[1]));
}

function intentId(overview: string, summary: string): number {
  return Number(new RegExp(`#(\\d+)[^\\n]*${summary}`).exec(overview)![1]);
}

describe("blackboard in a shared checkout", () => {
  it("offers only the start tool to an ordinary thread", async () => {
    const t = await setup();
    const config = await t.configure("thr_origin");
    expect(config.tools.map((x) => x.name)).toEqual([...START_TOOLS]);
    expect(config.skills).toEqual(["blackboard"]);
  });

  it("spawns a planner in the caller's environment with planner tools", async () => {
    const t = await setup();
    const planner = await startRun(t, {
      goals: ["Build under 10s"],
      constraints: [{ type: "deny", text: "Do not delete tests" }],
      context: "Use pnpm, not npm.",
    });
    expect(t.spawns[0]!.environment).toEqual({ type: "reuse", environmentId: "env_1" });
    expect(t.spawns[0]!.pluginMetadata).toEqual({ runId: "r1", role: "planner" });
    expect(t.spawns[0]!.prompt).toContain("Make the build faster");
    const config = await t.configure(planner);
    expect(config.tools.map((x) => x.name).sort()).toEqual([...PLANNER_TOOLS].sort());
    expect(config.instructions).toContain("Build under 10s");
    expect(config.instructions).toContain("Do not delete tests");
    // A checkout outside git falls back to the shared mode.
    expect(text(await t.call("blackboard_overview", {}, planner))).toMatch(/share the planner's checkout/);
  });

  it("runs dependent intents in order and gates finishing on recorded facts", async () => {
    const t = await setup();
    const planner = await startRun(t, { context: "Use pnpm, not npm." });
    await t.call("blackboard_set_goals", { add: ["Build under 10s"], fromUser: true }, planner);
    const dispatched = text(
      await t.call(
        "blackboard_dispatch",
        {
          intents: [
            { key: "measure", summary: "Measure where build time goes" },
            { summary: "Cache the slowest step", dependsOn: ["measure"] },
          ],
        },
        planner,
      ),
    );
    expect(dispatched).toMatch(/#\d+ started: @thread:thr_2/);
    expect(dispatched).toMatch(/queued/);
    expect(t.spawns).toHaveLength(2);
    expect(t.spawns[1]!.parentThreadId).toBe(planner);
    expect(t.spawns[1]!.environment).toEqual({ type: "reuse", environmentId: "env_1" });
    expect(t.spawns[1]!.prompt).toContain("Use pnpm, not npm.");

    const worker = "thr_2";
    const wconfig = await t.configure(worker);
    expect(wconfig.tools.map((x) => x.name).sort()).toEqual([...WORKER_TOOLS].sort());
    expect(wconfig.skills).toEqual([]);

    expect(isError(await t.call("blackboard_dispatch", { intents: [{ summary: "x" }] }, worker))).toBe(true);
    expect(isError(await t.call("blackboard_finish_intent", { status: "done", summary: "measured" }, worker))).toBe(true);
    expect(isError(await t.call("blackboard_record_fact", { facts: [{ ...observed("x"), source: "inference" }] }, worker))).toBe(true);

    expect(text(await t.call("blackboard_record_fact", { facts: [observed("Type checking takes 9s of 12s")] }, worker))).toMatch(/Fact #\d+ recorded/);
    expect(text(await t.call("blackboard_record_fact", { facts: [observed("Type checking takes 9s of 12s")] }, worker))).toMatch(/corroboration/);

    await t.call("blackboard_finish_intent", { status: "done", summary: "Type checking dominates.", output: "Full trace of the measurement." }, worker);
    expect(t.spawns).toHaveLength(3);
    expect(t.spawns[2]!.prompt).toContain("Type checking dominates.");

    const overview = text(await t.call("blackboard_overview", {}, planner));
    const out = text(await t.call("blackboard_worker_output", { intentId: intentId(overview, "Measure") }, planner));
    expect(out).toContain("Full trace of the measurement.");

    expect(isError(await t.call("blackboard_record_fact", { facts: [observed("late")] }, worker))).toBe(true);
  });

  it("refuses duplicates, the budget, overlapping writes, and extra check intents", async () => {
    const t = await setup();
    const planner = await startRun(t, { maxIntents: 5 });
    await t.call("blackboard_set_goals", { add: ["Goal"] }, planner);
    await t.call("blackboard_dispatch", { intents: [{ key: "a", summary: "Profile the build", writes: ["src/build"] }] }, planner);
    expect(isError(await t.call("blackboard_dispatch", { intents: [{ summary: "profile the build" }] }, planner))).toBe(true);
    // Overlapping writes need a dependency.
    const overlap = await t.call("blackboard_dispatch", { intents: [{ summary: "Rewrite the bundler", writes: ["src/build/bundle.ts"] }] }, planner);
    expect(isError(overlap)).toBe(true);
    expect(text(overlap)).toMatch(/same paths as #\d+/);
    expect(isError(await t.call("blackboard_dispatch", { intents: [{ summary: "Rewrite the bundler", writes: ["src/build/bundle.ts"], dependsOn: [Number(/same paths as #(\d+)/.exec(text(overlap))![1])] }] }, planner))).toBe(
      false,
    );
    // The default mode allows one check intent per cycle; the title counts.
    expect(isError(await t.call("blackboard_dispatch", { intents: [{ summary: "Verify the profile numbers" }] }, planner))).toBe(false);
    expect(isError(await t.call("blackboard_dispatch", { intents: [{ summary: "Audit the cache keys" }] }, planner))).toBe(true);
    await t.call("blackboard_dispatch", { intents: [{ summary: "Fourth" }] }, planner);
    await t.call("blackboard_dispatch", { intents: [{ summary: "Fifth" }] }, planner);
    expect(isError(await t.call("blackboard_dispatch", { intents: [{ summary: "Sixth" }] }, planner))).toBe(true);
  });

  it("lets the user change a run's intent budget with bb blackboard budget", async () => {
    const t = await setup();
    const planner = await startRun(t, { goals: ["Goal"], maxIntents: 2 });
    await t.call("blackboard_dispatch", { intents: [{ summary: "First" }, { summary: "Second" }] }, planner);
    const refused = await t.call("blackboard_dispatch", { intents: [{ summary: "Third" }] }, planner);
    expect(isError(refused)).toBe(true);
    expect(text(refused)).toContain("call blackboard_set_budget with fromUser: true. The user can also run `bb blackboard budget r1 +10`.");
    const cli = (...args: string[]) => t.harness.behavior.runCli(["budget", ...args], {});
    // The budget cannot go below what is used, and it has an upper limit.
    for (const bad of ["1", "201", "+199", "many", "2.5", "-3"]) expect((await cli("r1", bad)).exitCode, bad).not.toBe(0);
    const before = t.sends.filter((s) => s.threadId === planner).length;
    expect((await cli("r1", "4")).stdout.trim()).toBe("Budget of r1: 2 -> 4 intents (2 used, 2 left); the planner was told.");
    const told = () => t.sends.filter((s) => s.threadId === planner).map((s) => s.input[0]!.text);
    expect(told()).toHaveLength(before + 1);
    expect(told().at(-1)).toBe("[Blackboard] The user changed the intent budget from 2 to 4. 2 are used, so 2 are left.");
    expect(text(await t.call("blackboard_overview", {}, planner))).toContain("2 of 4 intents used");
    expect(isError(await t.call("blackboard_dispatch", { intents: [{ summary: "Third" }] }, planner))).toBe(false);
    expect((await cli("r1", "4")).stdout.trim()).toBe("The budget of r1 is already 4 intents.");
    expect(told()).toHaveLength(before + 1);
    // A leading plus adds to the budget.
    expect((await cli("r1", "+3")).stdout.trim()).toBe("Budget of r1: 4 -> 7 intents (3 used, 4 left); the planner was told.");
    expect((await cli("r9", "+3")).exitCode).not.toBe(0);
  });

  it("lets the planner change the budget only on the user's word", async () => {
    const t = await setup();
    const planner = await startRun(t, { goals: ["Goal"], maxIntents: 2, parallel: 2 });
    await t.call("blackboard_dispatch", { intents: [{ summary: "First" }, { summary: "Second" }] }, planner);
    const set = (params: Record<string, unknown>, threadId = planner) => t.call("blackboard_set_budget", params, threadId);
    const own = await set({ add: 5 });
    expect(isError(own)).toBe(true);
    expect(text(own)).toContain("only the user can change the budget");
    expect(isError(await set({ fromUser: true }))).toBe(true);
    expect(isError(await set({ add: 1, maxIntents: 9, fromUser: true }))).toBe(true);
    expect(isError(await set({ maxIntents: 1, fromUser: true }))).toBe(true);
    expect(isError(await set({ add: 199, fromUser: true }))).toBe(true);
    // A worker cannot change it.
    expect(isError(await set({ add: 5, fromUser: true }, "thr_2"))).toBe(true);
    expect(text(await t.call("blackboard_overview", {}, planner))).toContain("2 of 2 intents used");
    expect(text(await set({ add: 3, fromUser: true }))).toBe("Budget changed from 2 to 5 intents: 2 used, 3 left.");
    expect(text(await set({ maxIntents: 5, fromUser: true }))).toBe("The budget is already 5 intents: 2 used, 3 left.");
    expect(text(await set({ maxIntents: 6, fromUser: true }))).toBe("Budget changed from 5 to 6 intents: 2 used, 4 left.");
    expect(isError(await t.call("blackboard_dispatch", { intents: [{ summary: "Third" }] }, planner))).toBe(false);
    // A run that ended for lack of budget takes a new budget, and new work reopens it.
    const finish = async (thread: string, summary: string) => {
      await t.call("blackboard_begin", {}, thread);
      await t.call("blackboard_record_fact", { facts: [observed(`${summary} was measured`)] }, thread);
      const result = await t.call("blackboard_finish_intent", { status: "done", summary }, thread);
      expect(isError(result), text(result)).toBe(false);
    };
    await finish("thr_2", "first done");
    await finish("thr_3", "second done");
    await finish("thr_4", "third done");
    const ended = await t.call("blackboard_finish_run", { status: "blocked", summary: "out of budget" }, planner);
    expect(isError(ended), text(ended)).toBe(false);
    expect(text(await set({ add: 2, fromUser: true }))).toBe("Budget changed from 6 to 8 intents: 3 used, 5 left. The run is finished; dispatching an intent reopens it.");
    expect(isError(await t.call("blackboard_dispatch", { intents: [{ summary: "Fourth" }] }, planner))).toBe(false);
    expect(text(await t.call("blackboard_overview", {}, planner))).toMatch(/\[running\]/);
  });

  it("requires a complete review before completion when the run asks for one", async () => {
    const t = await setup();
    const planner = await startRun(t);
    await t.call("blackboard_set_goals", { add: ["Build under 10s"] }, planner);
    await t.call("blackboard_dispatch", { intents: [{ summary: "Enable incremental builds" }] }, planner);
    const worker = "thr_2";
    const out = text(
      await t.call(
        "blackboard_record_fact",
        {
          facts: [
            observed("Build takes 6.2s with incremental builds"),
            { summary: "It will stay fast on CI", evidence: "same config", confidence: "inferred", source: "inference" },
          ],
        },
        worker,
      ),
    );
    const [observedId, inferredId] = [...out.matchAll(/Fact #(\d+)/g)].map((m) => Number(m[1]));
    await t.call("blackboard_finish_intent", { status: "done", summary: "6.2s" }, worker);

    const [goal] = goalIds(text(await t.call("blackboard_overview", {}, planner)));
    expect(isError(await t.call("blackboard_prove_goal", { goalId: goal, evidence: [inferredId], reason: "x" }, planner))).toBe(true);
    expect(text(await t.call("blackboard_prove_goal", { goalId: goal, evidence: [observedId], reason: "6.2s < 10s" }, planner))).toMatch(
      /request_review/,
    );
    expect(text(await t.call("blackboard_finish_run", { status: "complete", summary: "done" }, planner))).toMatch(/complete review/);

    const started = text(await t.call("blackboard_request_review", { note: "First review." }, planner));
    expect(started).toMatch(/Review #\d+ started: @thread:thr_3/);
    const reviewer = "thr_3";
    expect(t.spawns[2]!.pluginMetadata).toMatchObject({ role: "reviewer" });
    expect((await t.configure(reviewer)).tools.map((x) => x.name).sort()).toEqual([...REVIEWER_TOOLS].sort());
    // No dispatch while a review is live.
    expect(isError(await t.call("blackboard_dispatch", { intents: [{ summary: "More" }] }, planner))).toBe(true);
    await t.call("blackboard_begin", {}, reviewer);
    const reviewView = (await t.harness.behavior.callRpc("board", { threadId: reviewer })) as BoardView;
    expect(reviewView.role).toBe("reviewer");
    expect(reviewView.nodes.find((n) => n.id === reviewView.nodeId)!.kind).toBe("review");

    const intent = intentId(text(await t.call("blackboard_overview", {}, planner)), "Enable incremental");
    // A behavior pass needs a command that exited 0.
    const noCommand = await t.call(
      "blackboard_submit_review",
      { status: "complete", feedback: "Fast.", checks: [{ verdict: "pass", kind: "behavior", evidence: "It looks fast.", sources: [intent] }] },
      reviewer,
    );
    expect(isError(noCommand)).toBe(true);
    const submitted = await t.call(
      "blackboard_submit_review",
      {
        status: "complete",
        feedback: "Fast.",
        checks: [{ verdict: "pass", kind: "behavior", evidence: "real 6.1s", commands: [{ command: "time pnpm build", exitCode: 0 }], sources: [intent] }],
      },
      reviewer,
    );
    expect(isError(submitted), text(submitted)).toBe(false);

    const finished = text(
      await t.call(
        "blackboard_finish_run",
        {
          status: "complete",
          summary: "Build now takes 6.2s.",
          lessons: [{ kind: "positive", cue: "a TypeScript build is slow", action: "measure type checking first", evidence: [observedId] }],
        },
        planner,
      ),
    );
    expect(finished).toMatch(/finished as complete/);
    expect(finished).toMatch(/candidate/);

    // Child threads are archived when the run finishes (and cleanup is a no-op once already archived).
    expect(t.archived.sort()).toEqual(["thr_2", "thr_3"]);
    expect(text(await t.call("blackboard_cleanup", {}, planner))).toMatch(/already archived/i);
    expect(t.archived.sort()).toEqual(["thr_2", "thr_3"]);

    // Candidate lessons stay hidden until the user adopts them.
    const second = await startRun(t);
    expect((await t.configure(second)).instructions).not.toContain("measure type checking first");
    expect(isError(await t.call("blackboard_cleanup", {}, second))).toBe(true);
    const listed = text(await t.call("blackboard_lessons", { action: "list" }, second));
    expect(listed).toContain("measure type checking first");
    const lessonId = Number(/^(\d+) \[candidate/m.exec(listed)![1]);
    expect(isError(await t.call("blackboard_lessons", { action: "adopt", lessonId }, second))).toBe(true);
    const lessons = await t.harness.behavior.runCli(["lessons", "--project", "proj_1"], {});
    expect(lessons.stdout).toMatch(new RegExp(`^${lessonId}\\b`, "m"));
    expect(text(await t.call("blackboard_lessons", { action: "adopt", lessonId, fromUser: true }, second))).toMatch(/adopted/);
    const third = await startRun(t);
    expect((await t.configure(third)).instructions).toContain("measure type checking first");
    await t.harness.behavior.runCli(["lessons", "retire", String(lessonId)], {});
    const fourth = await startRun(t);
    expect((await t.configure(fourth)).instructions).not.toContain("measure type checking first");
  });

  it("serves each run thread's board over RPC and refreshes it on writes", async () => {
    const t = await setup();
    const planner = await startRun(t);
    expect(await t.harness.behavior.callRpc("board", { threadId: "thr_origin" })).toBeNull();
    expect(await t.harness.behavior.callRpc("board", { threadId: "thr_unknown" })).toBeNull();

    await new Promise((r) => setTimeout(r, 80));
    const before = t.harness.inspection.experimental_rpcInvalidations.length;
    await t.call("blackboard_set_goals", { add: ["Build under 10s"] }, planner);
    await t.call("blackboard_dispatch", { intents: [{ summary: "Enable incremental builds", writes: ["src"] }] }, planner);
    await new Promise((r) => setTimeout(r, 80));
    const batches = t.harness.inspection.experimental_rpcInvalidations.slice(before);
    // Writes close together collapse into one refresh.
    expect(batches).toEqual([["run:r1", "membership"]]);

    const view = (await t.harness.behavior.callRpc("board", { threadId: planner })) as BoardView;
    expect(view.role).toBe("planner");
    expect(view.nodeId).toBeNull();
    expect(view.run).toMatchObject({ id: "r1", status: "running", plannerThreadId: planner });
    expect(view.nodes.map((n) => n.kind)).toEqual(["goal", "intent"]);

    const worker = "thr_2";
    const workerView = (await t.harness.behavior.callRpc("board", { threadId: worker })) as BoardView;
    expect(workerView.role).toBe("worker");
    expect(workerView.nodeId).toBe(view.nodes[1]!.id);

    await t.call("blackboard_record_fact", { facts: [observed("Build takes 6.2s")] }, worker);
    await t.call("blackboard_finish_intent", { status: "done", summary: "6.2s", output: "A long trace." }, worker);
    const after = (await t.harness.behavior.callRpc("board", { threadId: planner })) as BoardView;
    expect(after.factCount).toBe(1);
    expect(after.facts[0]!.summary).toBe("Build takes 6.2s");
    const done = after.nodes.find((n) => n.kind === "intent")!;
    expect(done.status).toBe("done");
    expect(done.data.output).toBeUndefined();
    expect(JSON.stringify(after)).not.toContain("A long trace.");
  });

  it("reopens failed goals on revise and flags goals that fail twice", async () => {
    const t = await setup();
    const planner = await startRun(t, { goals: ["A works", "B works"], checks: "review", reviewers: 1 });
    await t.call("blackboard_dispatch", { intents: [{ summary: "Build A and B" }] }, planner);
    await t.call("blackboard_record_fact", { facts: [observed("A and B built")] }, "thr_2");
    await t.call("blackboard_finish_intent", { status: "done", summary: "built" }, "thr_2");
    const intent = intentId(text(await t.call("blackboard_overview", {}, planner)), "Build A and B");
    const checks = (bVerdict: string, sources: number[]) => [
      { verdict: "pass", kind: "content", evidence: "A is there", sources },
      { verdict: bVerdict, kind: "content", evidence: "B is missing", sources },
    ];

    await t.call("blackboard_request_review", {}, planner);
    await t.call("blackboard_begin", {}, "thr_3");
    expect(isError(await t.call("blackboard_submit_review", { status: "complete", feedback: "B missing", checks: checks("fail", [intent]) }, "thr_3"))).toBe(true);
    await t.call("blackboard_submit_review", { status: "revise", feedback: "B missing", checks: checks("fail", [intent]) }, "thr_3");
    let overview = text(await t.call("blackboard_overview", {}, planner));
    expect(overview).toMatch(/cycle 2/i);

    await t.call("blackboard_dispatch", { intents: [{ summary: "Fix B" }] }, planner);
    await t.call("blackboard_record_fact", { facts: [observed("B fixed")] }, "thr_4");
    await t.call("blackboard_finish_intent", { status: "done", summary: "fixed" }, "thr_4");
    overview = text(await t.call("blackboard_overview", {}, planner));
    const fix = intentId(overview, "Fix B");
    await t.call("blackboard_request_review", {}, planner);
    await t.call("blackboard_begin", {}, "thr_5");
    // Earlier cycles' intents are not sources.
    expect(isError(await t.call("blackboard_submit_review", { status: "revise", feedback: "still", checks: checks("unknown", [intent]) }, "thr_5"))).toBe(true);
    const second = text(await t.call("blackboard_submit_review", { status: "revise", feedback: "still", checks: checks("unknown", [fix]) }, "thr_5"));
    expect(second).toMatch(/failed two reviews in a row/);
  });

  it("reminds an idle worker up to 3 times before exhausting; a failed thread is blocked and notifies the planner", async () => {
    vi.useFakeTimers();
    try {
      const t = await setup();
      const planner = await startRun(t, { parallel: 1 });
      await t.call("blackboard_set_goals", { add: ["Goal"] }, planner);
      await t.call("blackboard_dispatch", { intents: [{ summary: "First" }, { summary: "Second" }] }, planner);
      expect(t.spawns).toHaveLength(2);

      for (let i = 0; i < 3; i += 1) {
        await t.idle("thr_2", "I got halfway.");
        expect(t.spawns).toHaveLength(2);
        expect(t.sends.at(-1)!.threadId).toBe("thr_2");
        expect(t.sends.at(-1)!.mode).toBe("steer-if-active");
        expect(t.sends.at(-1)!.input[0]!.text).toMatch(/blackboard_finish_intent/);
        await vi.advanceTimersByTimeAsync(15_000);
      }

      await t.idle("thr_2", "I got halfway.");
      expect(t.spawns).toHaveLength(3);
      const output = text(await t.call("blackboard_worker_output", { intentId: intentId(text(await t.call("blackboard_overview", {}, planner)), "First") }, planner));
      expect(output).toContain("[exhausted]");
      expect(output).toContain("I got halfway.");

      await t.fail("thr_3", "boom");
      expect(text(await t.call("blackboard_overview", {}, planner))).toMatch(/blocked/);
      const plannerNotice = t.sends.filter((s) => s.threadId === planner).at(-1);
      expect(plannerNotice?.mode).toBe("steer-if-active");
      expect(plannerNotice?.input[0]!.text).toMatch(/failed.*boom/i);
    } finally {
      vi.useRealTimers();
    }
  });

  it("always sends steer-if-active messages for notifications, answers, steers, and reminders", async () => {
    const t = await setup();
    const planner = await startRun(t);
    await t.call("blackboard_set_goals", { add: ["Goal"] }, planner);
    await t.call("blackboard_dispatch", { intents: [{ summary: "Work" }] }, planner);

    // Planner steer to worker.
    await t.call("blackboard_steer", { intentId: intentId(text(await t.call("blackboard_overview", {}, planner)), "Work"), message: "focus" }, planner);
    // Worker idle reminder.
    await t.idle("thr_2");
    // Worker asks question; planner answers via tool.
    const asked1 = text(await t.call("blackboard_ask_user", { question: "Q1?" }, "thr_2"));
    await t.call("blackboard_answer", { questionId: Number(/#(\d+)/.exec(asked1)![1]), answer: "A1" }, planner);
    // Worker asks another question; user answers via CLI.
    const asked2 = text(await t.call("blackboard_ask_user", { question: "Q2?" }, "thr_2"));
    await t.harness.behavior.runCli(["answer", /#(\d+)/.exec(asked2)![1]!, "A2"], {});
    // CLI hint notifies planner.
    await t.harness.behavior.runCli(["hint", "r1", "steer", "planner"], {});

    // Finish worker, start reviewer, trigger reviewer idle reminder.
    await t.call("blackboard_record_fact", { facts: [observed("done")] }, "thr_2");
    await t.call("blackboard_finish_intent", { status: "done", summary: "done" }, "thr_2");
    await t.call("blackboard_request_review", {}, planner);
    await t.idle("thr_3");

    expect(t.sends.length).toBeGreaterThanOrEqual(6);
    for (const send of t.sends) {
      expect(send.mode).toBe("steer-if-active");
    }
  });

  it("reads real failure causes, retries transient errors with backoff, and notifies the planner on worker and reviewer failures", async () => {
    vi.useFakeTimers();
    try {
      const t = await setup();
      const planner = await startRun(t);
      await t.call("blackboard_set_goals", { add: ["Goal"] }, planner);
      await t.call("blackboard_dispatch", { intents: [{ summary: "Worker A" }] }, planner);

      // Worker fails with undefined error, real cause is transient network ECONNRESET in provider/error.
      t.threadEvents.set("thr_2", [
        { type: "provider/error", data: { message: "read ECONNRESET", errorInfo: { category: "connection-failed", httpStatusCode: null } } },
      ]);
      // 3 delayed retries for network errors: 60s, 5m, 10m.
      const networkDelays = [60_000, 300_000, 600_000];
      for (let i = 0; i < networkDelays.length; i += 1) {
        await t.fail("thr_2", undefined);
        expect(t.retries).toHaveLength(i);
        expect(text(await t.call("blackboard_overview", {}, planner))).toMatch(/\[running/);
        expect(t.sends.filter((s) => s.threadId === planner)).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(networkDelays[i]! - 1);
        expect(t.retries).toHaveLength(i);
        await vi.advanceTimersByTimeAsync(1);
        expect(t.retries).toHaveLength(i + 1);
        expect(t.retries[i]).toMatchObject({ threadId: "thr_2" });
        expect(t.retries[i]!.reason).toContain("read ECONNRESET");
      }

      // Fourth failure exhausts network retries: marks blocked with real cause and notifies planner.
      await t.fail("thr_2", undefined);
      expect(t.retries).toHaveLength(3);
      const overviewAfterWorker = text(await t.call("blackboard_overview", {}, planner));
      expect(overviewAfterWorker).toMatch(/\[blocked/);
      expect(overviewAfterWorker).toContain("read ECONNRESET");
      expect(overviewAfterWorker).not.toContain("unknown error");
      const workerNotice = t.sends.filter((s) => s.threadId === planner).at(-1);
      expect(workerNotice?.mode).toBe("steer-if-active");
      expect(workerNotice?.input[0]!.text).toContain("read ECONNRESET");

      // Non-transient failure with undefined error falls back to thread output and is not retried.
      await t.call("blackboard_dispatch", { intents: [{ summary: "Worker B" }] }, planner);
      t.threadOutputs.set("thr_3", "Fatal syntax error in config");
      await t.fail("thr_3", null);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(t.retries).toHaveLength(3);
      const overviewAfterB = text(await t.call("blackboard_overview", {}, planner));
      expect(overviewAfterB).toContain("Fatal syntax error in config");

      // Reviewer dies on transient non-network 503 with undefined error: retries once after 60s, fails + notifies planner on second.
      await t.call("blackboard_request_review", {}, planner);
      const reviewer = "thr_4";
      t.threadEvents.set(reviewer, [
        { type: "provider/error", data: { message: "HTTP 503 Service Unavailable", errorInfo: { category: "internal", httpStatusCode: 503 } } },
      ]);
      await t.fail(reviewer, undefined);
      expect(t.retries).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(t.retries).toHaveLength(4);
      expect(t.retries[3]).toMatchObject({ threadId: reviewer });
      expect(text(await t.call("blackboard_overview", {}, planner))).toMatch(/Review of cycle 1/);

      await t.fail(reviewer, undefined);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(t.retries).toHaveLength(4);
      const overviewAfterReview = text(await t.call("blackboard_overview", {}, planner));
      expect(overviewAfterReview).toMatch(/\[failed\].*Review of cycle 1/);
      expect(overviewAfterReview).toContain("HTTP 503 Service Unavailable");
      const reviewNotice = t.sends.filter((s) => s.threadId === planner).at(-1);
      expect(reviewNotice?.mode).toBe("steer-if-active");
      expect(reviewNotice?.input[0]!.text).toContain("HTTP 503 Service Unavailable");
    } finally {
      vi.useRealTimers();
    }
  });

  it("extracts ENOTFOUND behind generic Provider error, schedules delayed network retries, and does not retry permanent auth errors", async () => {
    vi.useFakeTimers();
    try {
      const t = await setup();
      const planner = await startRun(t);
      await t.call("blackboard_set_goals", { add: ["Goal"] }, planner);
      await t.call("blackboard_dispatch", { intents: [{ summary: "Network worker" }] }, planner);

      const enotfound = "API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)";
      // Exact event sequence observed on run r7 intent #133:
      // turn/completed (no error), terminal provider/error with generic message + ENOTFOUND detail,
      // and earlier willRetry provider/error with category "unknown".
      t.threadEvents.set("thr_2", [
        { type: "turn/completed", data: { status: "failed" } },
        { type: "provider/error", data: { message: "Provider error", detail: enotfound } },
        {
          type: "provider/error",
          data: {
            message: "Provider error",
            detail: "Claude Code API retry 10/10 after 36795ms: unknown",
            willRetry: true,
            errorInfo: { category: "unknown", providerCode: "unknown", httpStatusCode: null },
          },
        },
      ]);

      await t.fail("thr_2", "Provider error");
      // Scheduled with delay, not immediate.
      expect(t.retries).toHaveLength(0);
      expect(t.archived).toEqual([]);
      expect(t.sends.filter((s) => s.threadId === planner)).toHaveLength(0);

      // Fires at 60s with ENOTFOUND in the retry reason.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(t.retries).toHaveLength(1);
      expect(t.retries[0]).toMatchObject({ threadId: "thr_2" });
      expect(t.retries[0]!.reason).toContain("ENOTFOUND");

      // Second failure waits 5 minutes; third waits 10 minutes.
      await t.fail("thr_2", "Provider error");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(t.retries).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(240_000);
      expect(t.retries).toHaveLength(2);

      await t.fail("thr_2", "Provider error");
      await vi.advanceTimersByTimeAsync(600_000);
      expect(t.retries).toHaveLength(3);

      // Fourth failure gives up, records ENOTFOUND in the intent error and planner notification.
      await t.fail("thr_2", "Provider error");
      const overview = text(await t.call("blackboard_overview", {}, planner));
      expect(overview).toMatch(/\[blocked/);
      expect(overview).toContain("ENOTFOUND");
      const workerId = intentId(overview, "Network worker");
      const workerNode = text(await t.call("blackboard_node", { id: workerId }, planner));
      expect(workerNode).toContain("ENOTFOUND");
      const plannerNotice = t.sends.filter((s) => s.threadId === planner).at(-1);
      expect(plannerNotice?.input[0]!.text).toContain("ENOTFOUND");

      // Permanent auth error behind generic "Provider error" must NOT be retried even if an earlier willRetry event existed.
      await t.call("blackboard_dispatch", { intents: [{ summary: "Auth worker" }] }, planner);
      t.threadEvents.set("thr_3", [
        {
          type: "provider/error",
          data: {
            message: "Provider error",
            detail: "401 Unauthorized: invalid x-api-key",
            errorInfo: { category: "unauthorized", providerCode: "authentication_error", httpStatusCode: 401 },
          },
        },
        {
          type: "provider/error",
          data: {
            message: "Provider error",
            detail: "Claude Code API retry 1/10: overloaded",
            willRetry: true,
            errorInfo: { category: "overloaded", httpStatusCode: 529 },
          },
        },
      ]);
      await t.fail("thr_3", "Provider error");
      await vi.advanceTimersByTimeAsync(1_000_000);
      expect(t.retries).toHaveLength(3);
      const authOverview = text(await t.call("blackboard_overview", {}, planner));
      expect(authOverview).toContain("401 Unauthorized: invalid x-api-key");
      expect(t.archived).toContain("thr_3");
      const authNotice = t.sends.filter((s) => s.threadId === planner).at(-1);
      expect(authNotice?.input[0]!.text).toContain("401 Unauthorized: invalid x-api-key");

      // Reviewer path: turn/completed holding ENOTFOUND behind generic "Provider error" retries with delay and reports ENOTFOUND if exhausted.
      await t.call("blackboard_request_review", {}, planner);
      const reviewer = "thr_4";
      t.threadEvents.set(reviewer, [
        { type: "turn/completed", data: { status: "failed", error: { message: enotfound } } },
      ]);
      for (const delay of [60_000, 300_000, 600_000]) {
        await t.fail(reviewer, "Provider error");
        await vi.advanceTimersByTimeAsync(delay);
      }
      expect(t.retries).toHaveLength(6);
      expect(t.retries[3]!.reason).toContain("ENOTFOUND");
      await t.fail(reviewer, "Provider error");
      const reviewOverview = text(await t.call("blackboard_overview", {}, planner));
      expect(reviewOverview).toMatch(/\[failed\].*Review of cycle 1/);
      expect(reviewOverview).toContain("ENOTFOUND");
      const reviewNotice = t.sends.filter((s) => s.threadId === planner).at(-1);
      expect(reviewNotice?.input[0]!.text).toContain("ENOTFOUND");
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads ENOTFOUND from thread output when events are generic, and cancels pending retries when the run stops", async () => {
    vi.useFakeTimers();
    try {
      const t = await setup();
      const planner = await startRun(t);
      await t.call("blackboard_set_goals", { add: ["Goal"] }, planner);
      await t.call("blackboard_dispatch", { intents: [{ summary: "Output fallback worker" }] }, planner);

      t.threadEvents.set("thr_2", [
        { type: "provider/error", data: { message: "Provider error", errorInfo: { category: "unknown", httpStatusCode: null } } },
      ]);
      t.threadOutputs.set("thr_2", "API Error: Can't reach the API server (ENOTFOUND)");

      await t.fail("thr_2", "Provider error");
      expect(t.retries).toHaveLength(0);
      expect(text(await t.call("blackboard_overview", {}, planner))).toMatch(/\[running/);

      // Cancel the run before the 60s retry timer fires; the pending retry must be canceled.
      await t.harness.behavior.runCli(["cancel", "r1"], {});
      await vi.advanceTimersByTimeAsync(1_000_000);
      expect(t.retries).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not count idle reminders while a background job is still running", async () => {
    vi.useFakeTimers();
    try {
      const t = await setup();
      const planner = await startRun(t);
      await t.call("blackboard_set_goals", { add: ["Goal"] }, planner);
      await t.call("blackboard_dispatch", { intents: [{ summary: "Long suite" }] }, planner);

      // Background task is running on the worker thread.
      t.threadEvents.set("thr_2", [
        { type: "item/started", data: { item: { id: "bg_1", type: "backgroundTask", taskStatus: "running" } } },
      ]);
      for (let i = 0; i < 4; i += 1) {
        await t.idle("thr_2", "Waiting for tests...");
        await vi.advanceTimersByTimeAsync(15_000);
      }
      // Still running (not exhausted) because background reminders did not consume RETRY_LIMIT.
      expect(text(await t.call("blackboard_overview", {}, planner))).toMatch(/\[running/);
      expect(t.sends.at(-1)!.mode).toBe("steer-if-active");
      expect(t.sends.at(-1)!.input[0]!.text).toMatch(/background job is still running/i);

      // Once the background task completes, normal idle retries (3) apply before exhaustion.
      t.threadEvents.set("thr_2", [
        { type: "item/backgroundTask/completed", data: { item: { id: "bg_1", type: "backgroundTask", taskStatus: "completed" } } },
        { type: "item/started", data: { item: { id: "bg_1", type: "backgroundTask", taskStatus: "running" } } },
      ]);
      for (let i = 0; i < 3; i += 1) {
        await t.idle("thr_2", "Done waiting.");
        expect(text(await t.call("blackboard_overview", {}, planner))).toMatch(/\[running/);
        await vi.advanceTimersByTimeAsync(15_000);
      }
      await t.idle("thr_2", "Still forgot.");
      expect(text(await t.call("blackboard_overview", {}, planner))).toMatch(/\[exhausted/);

      // Same for a reviewer with an active background agent/command.
      await t.call("blackboard_request_review", {}, planner);
      for (let i = 0; i < 4; i += 1) {
        await t.idle("thr_3", "Waiting for suite...", { activeBackgroundAgentCount: 1 });
        await vi.advanceTimersByTimeAsync(15_000);
      }
      expect(text(await t.call("blackboard_overview", {}, planner))).toMatch(/\[running\] Review of cycle 1/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not remind, exhaust, or archive a manually stopped worker, reviewer, or planner", async () => {
    vi.useFakeTimers();
    try {
      const t = await setup();
      const planner = await startRun(t);
      await t.call("blackboard_set_goals", { add: ["Goal"] }, planner);
      await t.call("blackboard_dispatch", { intents: [{ summary: "Long test run" }] }, planner);
      const worker = "thr_2";
      const workerId = intentId(text(await t.call("blackboard_overview", {}, planner)), "Long test run");

      // Exact event sequence observed on run r7 threads thr_ds7t35hc97 and thr_4hk7xcgb87.
      t.threadEvents.set(worker, [
        { seq: 63, createdAt: 1795890614900, type: "turn/completed", data: { status: "interrupted" } },
        { seq: 62, createdAt: 1795890614889, type: "system/thread/interrupted", data: { reason: "manual-stop" } },
        { seq: 57, createdAt: 1795890611995, type: "turn/started", data: {} },
      ]);

      // Repeated idle events for the same manual stop must not remind, consume retries, exhaust, or archive.
      for (let i = 0; i < 4; i += 1) {
        await t.idle(worker, "Mid-task output");
      }
      expect(t.sends.filter((s) => s.threadId === worker)).toHaveLength(0);
      expect(t.archived).toEqual([]);
      const plannerNotices = t.sends.filter((s) => s.threadId === planner);
      expect(plannerNotices).toHaveLength(1);
      expect(plannerNotices[0]!.input[0]!.text).toContain(`[Blackboard] The worker of intent #${workerId} was stopped manually mid-turn`);

      const workerNodeText = text(await t.call("blackboard_node", { id: workerId }, planner));
      expect(workerNodeText).toContain("[running]");
      expect(workerNodeText).toContain('"interruptedAt": 1795890614889');
      expect(workerNodeText).not.toContain('"retries"');

      // After the worker resumes and later finishes a turn normally without blackboard_finish_intent,
      // the full RETRY_LIMIT (3) reminders still apply before exhaustion and archiving.
      await t.active(worker);
      t.threadEvents.set(worker, [
        { seq: 75, createdAt: 1795890700000, type: "turn/completed", data: { status: "completed" } },
        { seq: 70, createdAt: 1795890650000, type: "turn/started", data: {} },
        { seq: 63, createdAt: 1795890614900, type: "turn/completed", data: { status: "interrupted" } },
        { seq: 62, createdAt: 1795890614889, type: "system/thread/interrupted", data: { reason: "manual-stop" } },
      ]);
      for (let i = 0; i < 3; i += 1) {
        await t.idle(worker, "Forgot to finish.");
        expect(t.sends.filter((s) => s.threadId === worker)).toHaveLength(i + 1);
        expect(t.archived).toEqual([]);
        await vi.advanceTimersByTimeAsync(15_000);
      }
      await t.idle(worker, "Still forgot.");
      expect(text(await t.call("blackboard_overview", {}, planner))).toMatch(/\[exhausted/);
      expect(t.archived).toEqual([worker]);

      // Manually stopped planner does not receive a stall nudge.
      const plannerSendsBefore = t.sends.filter((s) => s.threadId === planner).length;
      t.threadEvents.set(planner, [
        { seq: 21, createdAt: 1795890800000, type: "turn/completed", data: { status: "interrupted" } },
        { seq: 20, createdAt: 1795890799990, type: "system/thread/interrupted", data: { reason: "manual-stop" } },
      ]);
      await t.idle(planner);
      expect(t.sends.filter((s) => s.threadId === planner)).toHaveLength(plannerSendsBefore);

      // Once the planner runs again and ends normally, the stall nudge works as expected.
      await t.active(planner);
      t.threadEvents.set(planner, [
        { seq: 31, createdAt: 1795890850000, type: "turn/completed", data: { status: "completed" } },
        { seq: 30, createdAt: 1795890820000, type: "turn/started", data: {} },
      ]);
      await t.idle(planner);
      expect(t.sends.filter((s) => s.threadId === planner)).toHaveLength(plannerSendsBefore + 1);

      // Manually stopped reviewer stays running, is not archived, gets no reminder, and notifies the planner once.
      await t.call("blackboard_request_review", {}, planner);
      const reviewer = "thr_3";
      t.threadEvents.set(reviewer, [
        { seq: 11, createdAt: 1795890900000, type: "turn/completed", data: { status: "interrupted" } },
        { seq: 10, createdAt: 1795890899990, type: "system/thread/interrupted", data: { reason: "manual-stop" } },
      ]);
      const plannerSendsBeforeReview = t.sends.filter((s) => s.threadId === planner).length;
      await t.idle(reviewer);
      await t.idle(reviewer);
      expect(t.sends.filter((s) => s.threadId === reviewer)).toHaveLength(0);
      expect(t.archived).toEqual([worker]);
      expect(text(await t.call("blackboard_overview", {}, planner))).toMatch(/\[running\] Review of cycle 1/);
      const reviewNotices = t.sends.filter((s) => s.threadId === planner).slice(plannerSendsBeforeReview);
      expect(reviewNotices).toHaveLength(1);
      expect(reviewNotices[0]!.input[0]!.text).toMatch(/The reviewer of review #\d+ .*was stopped manually mid-turn/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("treats rapid back-to-back reminder idles as interrupted instead of exhausting", async () => {
    vi.useFakeTimers();
    try {
      const t = await setup();
      const planner = await startRun(t);
      await t.call("blackboard_set_goals", { add: ["Goal"] }, planner);
      await t.call("blackboard_dispatch", { intents: [{ summary: "Rapidly stopped worker" }] }, planner);
      const worker = "thr_2";
      const workerId = intentId(text(await t.call("blackboard_overview", {}, planner)), "Rapidly stopped worker");

      // Even without explicit system/thread/interrupted events, turns ending immediately after reminders
      // in a short window must trip the rapid-idle guard instead of exhausting the intent.
      await t.idle(worker);
      await vi.advanceTimersByTimeAsync(3_000);
      await t.idle(worker);
      await vi.advanceTimersByTimeAsync(2_000);
      await t.idle(worker);

      expect(t.archived).toEqual([]);
      const nodeText = text(await t.call("blackboard_node", { id: workerId }, planner));
      expect(nodeText).toContain("[running]");
      expect(nodeText).toContain('"interruptedReason": "rapid-idle"');
      expect(nodeText).toContain('"retries": 0');
      expect(t.sends.filter((s) => s.threadId === worker)).toHaveLength(2);
      expect(t.sends.filter((s) => s.threadId === planner)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("resumes interrupted live intents and reviews once after a restart, and never resumes canceled runs", async () => {
    vi.useFakeTimers();
    try {
      const t = await setup();
      const planner = await startRun(t);
      await t.call("blackboard_set_goals", { add: ["Goal"] }, planner);
      await t.call("blackboard_dispatch", { intents: [{ summary: "Worker interrupted before reload" }, { summary: "Worker still active" }] }, planner);
      const interruptedWorker = "thr_2";
      const activeWorker = "thr_3";

      // Worker 1 was stopped before reload; worker 2 is still actively running.
      t.threadEvents.set(interruptedWorker, [
        { seq: 41, createdAt: 1795890600010, type: "turn/completed", data: { status: "interrupted" } },
        { seq: 40, createdAt: 1795890600000, type: "system/thread/interrupted", data: { reason: "manual-stop" } },
      ]);
      t.threadStates.set(activeWorker, { status: "active", runtime: { displayStatus: "active" } });

      await t.idle(interruptedWorker);
      expect(t.sends.filter((s) => s.threadId === interruptedWorker)).toHaveLength(0);

      // Simulate plugin reload / bb restart.
      await t.reload();
      // Must wait a short delay before resuming.
      expect(t.sends.filter((s) => s.threadId === interruptedWorker)).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(2_999);
      expect(t.sends.filter((s) => s.threadId === interruptedWorker)).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(1);
      const workerResumes = t.sends.filter((s) => s.threadId === interruptedWorker);
      expect(workerResumes).toHaveLength(1);
      expect(workerResumes[0]!.mode).toBe("steer-if-active");
      expect(workerResumes[0]!.input[0]!.text).toMatch(/interrupted by a restart/i);
      expect(t.sends.filter((s) => s.threadId === activeWorker)).toHaveLength(0);

      // Reloading a second time before the worker starts a new turn must NOT resume the same interruption again.
      await t.reload();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(t.sends.filter((s) => s.threadId === interruptedWorker)).toHaveLength(1);

      // Also handle a crash/restart where thread.idle never fired before reload,
      // and the interruption is discovered from the thread's event log on startup.
      await t.active(interruptedWorker);
      t.threadEvents.set(interruptedWorker, [
        { seq: 81, createdAt: 1795890700010, type: "turn/completed", data: { status: "interrupted" } },
        { seq: 80, createdAt: 1795890700000, type: "system/thread/interrupted", data: { reason: "host-daemon-restarted" } },
      ]);
      await t.reload();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(t.sends.filter((s) => s.threadId === interruptedWorker)).toHaveLength(2);

      // Also resume an interrupted live review once on restart.
      await t.call("blackboard_record_fact", { facts: [observed("Work done")] }, interruptedWorker);
      await t.call("blackboard_finish_intent", { status: "done", summary: "Done" }, interruptedWorker);
      await t.call("blackboard_record_fact", { facts: [observed("Second done")] }, activeWorker);
      await t.call("blackboard_finish_intent", { status: "done", summary: "Second done" }, activeWorker);
      await t.call("blackboard_request_review", {}, planner);
      const reviewer = "thr_4";
      t.threadEvents.set(reviewer, [
        { seq: 11, createdAt: 1795890750010, type: "turn/completed", data: { status: "interrupted" } },
        { seq: 10, createdAt: 1795890750000, type: "system/thread/interrupted", data: { reason: "manual-stop" } },
      ]);
      await t.idle(reviewer);
      await t.reload();
      await vi.advanceTimersByTimeAsync(3_000);
      const reviewResumes = t.sends.filter((s) => s.threadId === reviewer);
      expect(reviewResumes).toHaveLength(1);
      expect(reviewResumes[0]!.input[0]!.text).toMatch(/interrupted by a restart/i);
      // Reloading again does not resume the same review interruption a second time.
      await t.reload();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(t.sends.filter((s) => s.threadId === reviewer)).toHaveLength(1);

      // A canceled run must never be resumed on restart.
      await t.active(reviewer);
      t.threadEvents.set(reviewer, [
        { seq: 21, createdAt: 1795890800010, type: "turn/completed", data: { status: "interrupted" } },
        { seq: 20, createdAt: 1795890800000, type: "system/thread/interrupted", data: { reason: "manual-stop" } },
      ]);
      await t.idle(reviewer);
      await t.harness.behavior.runCli(["cancel", "r1"], {});
      const sendsBeforeCancelReload = t.sends.length;
      await t.reload();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(t.sends).toHaveLength(sendsBeforeCancelReload);
    } finally {
      vi.useRealTimers();
    }
  });

  it("respects explicit check: false and does not treat intents with writes as checks by wording alone", async () => {
    const t = await setup();
    const planner = await startRun(t, { checks: "once" });
    await t.call("blackboard_set_goals", { add: ["Goal"] }, planner);

    // Findings-only intent starting with Verify consumes the cycle's single check slot.
    expect(isError(await t.call("blackboard_dispatch", { intents: [{ summary: "Verify the current baseline" }] }, planner))).toBe(false);
    // A second findings-only check-worded intent without check: false is refused.
    expect(isError(await t.call("blackboard_dispatch", { intents: [{ summary: "Check the error paths" }] }, planner))).toBe(true);
    // Explicit check: false overrides wording even with no writes.
    expect(isError(await t.call("blackboard_dispatch", { intents: [{ summary: "Check the error paths", check: false }] }, planner))).toBe(false);
    // An intent with writes is not treated as a check by wording alone.
    expect(
      isError(await t.call("blackboard_dispatch", { intents: [{ summary: "Verify and fix parser edge cases", writes: ["src/parser.ts"] }] }, planner)),
    ).toBe(false);
    // Explicit check: true still counts as a check even with writes.
    expect(
      isError(await t.call("blackboard_dispatch", { intents: [{ summary: "Write smoke harness", writes: ["src/smoke.ts"], check: true }] }, planner)),
    ).toBe(true);
  });

  it("allows proving a goal with a fromUser hint and raised todo/prove limits", async () => {
    const t = await setup();
    const planner = await startRun(t, { review: false });
    await t.call("blackboard_set_goals", { add: ["Acceptable latency"] }, planner);
    const [goal] = goalIds(text(await t.call("blackboard_overview", {}, planner)));

    const plannerHint = text(await t.call("blackboard_hint", { text: "Looks fine to me" }, planner));
    const plannerHintId = Number(/Hint #(\d+)/.exec(plannerHint)![1]);
    expect(isError(await t.call("blackboard_prove_goal", { goalId: goal, evidence: [plannerHintId], reason: "planner says ok" }, planner))).toBe(true);

    const userHint = text(await t.call("blackboard_hint", { text: "Accept the 5ms regression", fromUser: true }, planner));
    const userHintId = Number(/Hint #(\d+)/.exec(userHint)![1]);
    const longReason = "User explicitly accepted the regression: " + "x".repeat(1400);
    expect(isError(await t.call("blackboard_prove_goal", { goalId: goal, evidence: [userHintId], reason: longReason }, planner))).toBe(false);

    const longTodo = "Step: " + "y".repeat(500);
    expect(isError(await t.call("blackboard_todo", { items: [{ text: longTodo, status: "pending" }] }, planner))).toBe(false);
  });

  it("routes questions and answers between worker, planner, and user", async () => {
    const t = await setup();
    const planner = await startRun(t);
    await t.call("blackboard_set_goals", { add: ["Goal"] }, planner);
    await t.call("blackboard_dispatch", { intents: [{ summary: "Pick a cache dir" }] }, planner);
    const asked = text(await t.call("blackboard_ask_user", { question: "Which cache dir?" }, "thr_2"));
    const questionId = /#(\d+)/.exec(asked)![1]!;
    const cli = await t.harness.behavior.runCli(["answer", questionId, "Use", ".cache"], {});
    expect(cli.exitCode).toBe(0);
    expect(t.sends.find((s) => s.threadId === "thr_2")?.input[0]!.text).toContain("Use .cache");
    expect(isError(await t.call("blackboard_record_fact", { facts: [observed("Cache dir is .cache")] }, "thr_2"))).toBe(false);
  });

  it("tells the planner at once about a question, by audience, with the call that answers it", async () => {
    const t = await setup();
    const planner = await startRun(t);
    await t.call("blackboard_set_goals", { add: ["Goal"] }, planner);
    await t.call("blackboard_dispatch", { intents: [{ summary: "Pick a cache dir" }] }, planner);
    const worker = "thr_2";
    const toPlanner = () => t.sends.filter((s) => s.threadId === planner).map((s) => s.input[0]!.text);

    const asked = text(await t.call("blackboard_ask_planner", { question: "May I also change the CI config?", context: "The cache key lives there." }, worker));
    expect(asked).toMatch(/the planner was told/);
    const first = Number(/#(\d+)/.exec(asked)![1]);
    expect(toPlanner().at(-1)).toContain(`asks you question #${first}`);
    expect(toPlanner().at(-1)).toContain("The cache key lives there.");
    expect(toPlanner().at(-1)).toContain(`blackboard_answer({ questionId: ${first}, answer: "..." })`);
    expect(text(await t.call("blackboard_overview", {}, planner))).toMatch(new RegExp(`#${first} \\(intent #\\d+, for the planner`));
    // The intent waits, so a second question and a message are refused.
    expect(isError(await t.call("blackboard_ask_planner", { question: "Another?" }, worker))).toBe(true);
    await t.call("blackboard_answer", { questionId: first, answer: "Yes, CI config is in scope." }, planner);
    expect(t.sends.filter((s) => s.threadId === worker).at(-1)!.input[0]!.text).toMatch(/The planner answered[^]*CI config is in scope/);

    const second = Number(/#(\d+)/.exec(text(await t.call("blackboard_ask_user", { question: "Which cache dir?" }, worker)))![1]);
    expect(toPlanner().at(-1)).toContain(`asks the user question #${second}`);
    expect(toPlanner().at(-1)).toContain("fromUser: true");
    expect(text(await t.call("blackboard_overview", {}, planner))).toMatch(new RegExp(`#${second} \\(intent #\\d+, for the user`));
    const view = (await t.harness.behavior.callRpc("board", { threadId: planner })) as BoardView;
    expect(view.nodes.filter((n) => n.kind === "question").map((n) => n.data.audience)).toEqual(["planner", "user"]);
  });

  it("reminds the planner once of a question that stays open, and never after an answer", async () => {
    vi.useFakeTimers();
    try {
      const t = await setup({ settings: { questionReminderMinutes: 5 } });
      const planner = await startRun(t, { parallel: 2 });
      await t.call("blackboard_set_goals", { add: ["Goal"] }, planner);
      await t.call("blackboard_dispatch", { intents: [{ summary: "First" }, { summary: "Second" }] }, planner);
      const reminders = () => t.sends.filter((s) => s.threadId === planner && /has been open for/.test(s.input[0]!.text));

      const slow = Number(/#(\d+)/.exec(text(await t.call("blackboard_ask_planner", { question: "Slow one?" }, "thr_2")))![1]);
      const quick = Number(/#(\d+)/.exec(text(await t.call("blackboard_ask_user", { question: "Quick one?" }, "thr_3")))![1]);
      await t.call("blackboard_answer", { questionId: quick, answer: "Yes", fromUser: true }, planner);

      await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
      expect(reminders()).toHaveLength(0);
      // A reload keeps the clock: the reminder still fires five minutes after the question.
      await t.reload();
      await vi.advanceTimersByTimeAsync(1);
      expect(reminders()).toHaveLength(1);
      expect(reminders()[0]!.input[0]!.text).toContain(`Question #${slow}`);
      expect(reminders()[0]!.input[0]!.text).toContain(`blackboard_answer({ questionId: ${slow}, answer: "..." })`);

      await t.reload();
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(reminders()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends no question reminder when the setting is 0", async () => {
    vi.useFakeTimers();
    try {
      const t = await setup({ settings: { questionReminderMinutes: 0 } });
      const planner = await startRun(t);
      await t.call("blackboard_set_goals", { add: ["Goal"] }, planner);
      await t.call("blackboard_dispatch", { intents: [{ summary: "First" }] }, planner);
      await t.call("blackboard_ask_planner", { question: "Anyone?" }, "thr_2");
      await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
      expect(t.sends.some((s) => /has been open for/.test(s.input[0]!.text))).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("wakes the planner on an urgent hint, up to three per intent", async () => {
    const t = await setup();
    const planner = await startRun(t);
    await t.call("blackboard_set_goals", { add: ["Goal"] }, planner);
    await t.call("blackboard_dispatch", { intents: [{ summary: "Profile the build" }] }, planner);
    const worker = "thr_2";
    const toPlanner = () => t.sends.filter((s) => s.threadId === planner);

    expect(text(await t.call("blackboard_hint", { text: "The docs folder is stale" }, worker))).toMatch(/recorded for the planner/);
    expect(toPlanner()).toHaveLength(0);

    const urgent = text(await t.call("blackboard_hint", { text: "The cache step is never reached, so caching it gains nothing", urgent: true }, worker));
    expect(urgent).toMatch(/the planner was told now/);
    expect(toPlanner()).toHaveLength(1);
    expect(toPlanner()[0]!.input[0]!.text).toMatch(/Urgent hint #\d+ from the worker of intent #\d+[^]*never reached/);
    expect(text(await t.call("blackboard_overview", {}, planner))).toMatch(/urgent\] The cache step is never reached/);

    // A repeat adds nothing and wakes no one.
    expect(text(await t.call("blackboard_hint", { text: "the cache step is never reached so caching it gains nothing", urgent: true }, worker))).toMatch(/already says this/);
    expect(toPlanner()).toHaveLength(1);

    await t.call("blackboard_hint", { text: "Second urgent finding", urgent: true }, worker);
    await t.call("blackboard_hint", { text: "Third urgent finding", urgent: true }, worker);
    const fourth = await t.call("blackboard_hint", { text: "Fourth urgent finding", urgent: true }, worker);
    expect(isError(fourth)).toBe(true);
    expect(text(fourth)).toMatch(/limit/);
    expect(toPlanner()).toHaveLength(3);
    // The planner's own hints never count as urgent.
    await t.call("blackboard_hint", { text: "Planner note", urgent: true }, planner);
    expect(toPlanner()).toHaveLength(3);
  });

  it("delivers a message between running workers and records it on the board", async () => {
    const t = await setup();
    const planner = await startRun(t, { parallel: 2 });
    await t.call("blackboard_set_goals", { add: ["Goal"] }, planner);
    await t.call(
      "blackboard_dispatch",
      { intents: [{ key: "api", summary: "Write the API client" }, { summary: "Write the API server" }, { summary: "Write the docs", dependsOn: ["api"] }] },
      planner,
    );
    const overview = text(await t.call("blackboard_overview", {}, planner));
    const [client, server, docs] = ["Write the API client", "Write the API server", "Write the docs"].map((x) => intentId(overview, x));
    const a = "thr_2";
    const b = "thr_3";

    const sent = text(await t.call("blackboard_message", { toIntent: server, message: "I call the route GET /v2/items; please keep that name." }, a));
    expect(sent).toMatch(new RegExp(`Message #\\d+ delivered to the worker of intent #${server}`));
    const delivered = t.sends.filter((s) => s.threadId === b).at(-1)!;
    expect(delivered.mode).toBe("steer-if-active");
    expect(delivered.input[0]!.text).toContain("GET /v2/items");
    expect(delivered.input[0]!.text).toContain("not an instruction");
    expect(delivered.input[0]!.text).toContain(`blackboard_message({ toIntent: ${client}, message: "..." })`);
    // The planner is not woken, but its overview and the Board tab show the message.
    expect(t.sends.filter((s) => s.threadId === planner)).toHaveLength(0);
    expect(text(await t.call("blackboard_overview", {}, planner))).toContain(`intent #${client} to intent #${server}: I call the route`);
    const view = (await t.harness.behavior.callRpc("board", { threadId: planner })) as BoardView;
    expect(view.nodes.find((n) => n.kind === "message")?.data).toMatchObject({ fromIntent: client, toIntent: server });

    // No message to yourself, to a queued intent, or from a planner or a waiting worker.
    expect(isError(await t.call("blackboard_message", { toIntent: client, message: "x" }, a))).toBe(true);
    expect(text(await t.call("blackboard_message", { toIntent: docs, message: "x" }, a))).toMatch(/is queued/);
    expect(isError(await t.call("blackboard_message", { toIntent: server, message: "x" }, planner))).toBe(true);
    await t.call("blackboard_ask_planner", { question: "Wait?" }, b);
    expect(text(await t.call("blackboard_message", { toIntent: client, message: "x" }, b))).toMatch(/is waiting, not running/);
    expect(text(await t.call("blackboard_message", { toIntent: server, message: "x" }, a))).toMatch(/is waiting/);

    // A message is not a result: the sender still needs a fact to finish as done.
    expect(isError(await t.call("blackboard_finish_intent", { status: "done", summary: "client written" }, a))).toBe(true);
  });

  it("caps the messages one intent may send", async () => {
    const t = await setup();
    const planner = await startRun(t, { parallel: 2 });
    await t.call("blackboard_set_goals", { add: ["Goal"] }, planner);
    await t.call("blackboard_dispatch", { intents: [{ summary: "Left half" }, { summary: "Right half" }] }, planner);
    const right = intentId(text(await t.call("blackboard_overview", {}, planner)), "Right half");
    for (let i = 0; i < 10; i += 1) {
      expect(isError(await t.call("blackboard_message", { toIntent: right, message: `note ${i}` }, "thr_2"))).toBe(false);
    }
    const over = await t.call("blackboard_message", { toIntent: right, message: "one more" }, "thr_2");
    expect(isError(over)).toBe(true);
    expect(text(over)).toMatch(/limit/);
  });

  it("requires a handover to finish blocked or exhausted, and gives it to the intent that continues", async () => {
    const t = await setup();
    const planner = await startRun(t);
    await t.call("blackboard_set_goals", { add: ["Goal"] }, planner);
    await t.call("blackboard_dispatch", { intents: [{ summary: "Port the parser" }] }, planner);
    const worker = "thr_2";
    const refused = await t.call("blackboard_finish_intent", { status: "exhausted", summary: "Half ported." }, worker);
    expect(isError(refused)).toBe(true);
    expect(text(refused)).toMatch(/needs a handover/);
    const handover = {
      nextTask: "Port parseBlock in src/parser.ts",
      state: "parseInline is ported and tested; parseBlock is untouched.",
      rejected: "A regex tokenizer: it fails on nested quotes.",
      openQuestions: "Whether tabs count as indentation.",
    };
    expect(isError(await t.call("blackboard_finish_intent", { status: "exhausted", summary: "Half ported.", handover }, worker))).toBe(false);

    const overview = text(await t.call("blackboard_overview", {}, planner));
    const first = intentId(overview, "Port the parser");
    expect(overview).toContain("handover, next task: Port parseBlock in src/parser.ts");
    // continues takes only intents that ended early.
    expect(isError(await t.call("blackboard_dispatch", { intents: [{ summary: "Bad", continues: [goalIds(overview)[0]] }] }, planner))).toBe(true);

    await t.call("blackboard_dispatch", { intents: [{ summary: "Finish porting the parser", continues: [first] }] }, planner);
    const brief = t.spawns.at(-1)!.prompt;
    expect(brief).toContain("## Handover");
    expect(brief).toContain(`Intent #${first} [exhausted]`);
    expect(brief).toContain("Next task: Port parseBlock in src/parser.ts");
    expect(brief).toContain("State: parseInline is ported and tested");
    expect(brief).toContain("Rejected approaches: A regex tokenizer");
    expect(brief).toContain("Open questions: Whether tabs count");
    expect(brief).not.toContain("Decisions:");
    expect(text(await t.call("blackboard_overview", {}, planner))).toMatch(new RegExp(`Finish porting the parser; continues #${first}`));
    // A live intent cannot be continued.
    const second = intentId(text(await t.call("blackboard_overview", {}, planner)), "Finish porting");
    expect(text(await t.call("blackboard_dispatch", { intents: [{ summary: "Third", continues: [second] }] }, planner))).toMatch(/is running; continues takes/);
  });

  it("falls back to the report when a continued intent left no handover", async () => {
    vi.useFakeTimers();
    try {
      const t = await setup();
      const planner = await startRun(t);
      await t.call("blackboard_set_goals", { add: ["Goal"] }, planner);
      await t.call("blackboard_dispatch", { intents: [{ summary: "Port the parser" }] }, planner);
      for (let i = 0; i < 4; i += 1) {
        await t.idle("thr_2", "I ported parseInline.");
        await vi.advanceTimersByTimeAsync(15_000);
      }
      const first = intentId(text(await t.call("blackboard_overview", {}, planner)), "Port the parser");
      await t.call("blackboard_dispatch", { intents: [{ summary: "Finish porting the parser", continues: [first] }] }, planner);
      const brief = t.spawns.at(-1)!.prompt;
      expect(brief).toMatch(/It left no handover\. Report: I ported parseInline\./);
      expect(brief).toContain("blackboard_worker_output");
    } finally {
      vi.useRealTimers();
    }
  });

  it("nudges a stalled planner once per board state", async () => {
    const t = await setup();
    const planner = await startRun(t);
    await t.call("blackboard_set_goals", { add: ["Goal"] }, planner);
    await t.idle(planner);
    await t.idle(planner);
    expect(t.sends.filter((s) => s.threadId === planner)).toHaveLength(1);
    await t.call("blackboard_hint", { text: "new direction", fromUser: true }, planner);
    await t.idle(planner);
    expect(t.sends.filter((s) => s.threadId === planner)).toHaveLength(2);
  });

  it("lets the user steer, cancel, and clean up from the CLI", async () => {
    const t = await setup();
    const planner = await startRun(t);
    await t.call("blackboard_set_goals", { add: ["Goal"] }, planner);
    await t.call("blackboard_dispatch", { intents: [{ summary: "Work" }] }, planner);
    expect((await t.harness.behavior.runCli(["runs"], {})).stdout).toContain("r1");
    expect((await t.harness.behavior.runCli(["hint", "r1", "try", "esbuild"], {})).stdout).toMatch(/Guidance #\d+/);
    expect(t.sends.at(-1)!.threadId).toBe(planner);
    expect((await t.harness.behavior.runCli(["show", "r1"], {})).stdout).toContain("try esbuild");
    expect((await t.harness.behavior.runCli(["cleanup", "r1"], {})).exitCode).not.toBe(0);
    const cancel = await t.harness.behavior.runCli(["cancel", "r1"], {});
    expect(cancel.stdout).toMatch(/canceled; stopped 2 threads/);
    expect(t.stops).toEqual(["thr_2", planner]);
    expect((await t.harness.behavior.runCli(["runs"], {})).stdout).not.toContain("r1 ");
    expect((await t.harness.behavior.runCli(["worktrees", "r1"], {})).stdout).toContain("thr_2");
    expect(t.archived).toEqual(["thr_2"]);
    expect((await t.harness.behavior.runCli(["cleanup", "r1"], {})).stdout).toMatch(/already archived/i);
    expect(t.archived).toEqual(["thr_2"]);
  });

  it("archives worker and reviewer sub-threads once they are done being used", async () => {
    const t = await setup();
    const planner = await startRun(t);
    await t.call("blackboard_set_goals", { add: ["Goal"] }, planner);
    await t.call(
      "blackboard_dispatch",
      { intents: [{ summary: "Task A" }, { summary: "Task B" }, { summary: "Task C" }] },
      planner,
    );
    const workerA = "thr_2";
    const workerB = "thr_3";
    const workerC = "thr_4";

    // Write a file in the shared non-git checkout to verify auto-archive leaves it untouched.
    write(t.checkout, "shared-work.txt", "keep me\n");

    // A waiting worker going idle while waiting for an answer must NOT be archived.
    const asked = text(await t.call("blackboard_ask_user", { question: "Which mode?" }, workerA));
    await t.idle(workerA, "Waiting for answer.");
    expect(t.archived).toEqual([]);

    // After answer + finish_intent, archiving waits until the worker's turn ends (thread.idle).
    await t.call("blackboard_answer", { questionId: Number(/#(\d+)/.exec(asked)![1]), answer: "fast" }, planner);
    await t.call("blackboard_record_fact", { facts: [observed("Task A done")] }, workerA);
    await t.call("blackboard_finish_intent", { status: "done", summary: "A done" }, workerA);
    expect(t.archived).toEqual([]);
    await t.idle(workerA, "Done.");
    expect(t.archived).toEqual([workerA]);
    // Idempotent: another idle does not double-archive.
    await t.idle(workerA, "Done.");
    expect(t.archived).toEqual([workerA]);

    // Stopping a worker archives it immediately.
    const bId = intentId(text(await t.call("blackboard_overview", {}, planner)), "Task B");
    await t.call("blackboard_stop_intent", { intentId: bId, reason: "no longer needed" }, planner);
    expect(t.archived).toEqual([workerA, workerB]);

    // Transient network failure retries 3 times without archiving; fourth failure blocks and archives.
    for (let i = 0; i < 3; i += 1) {
      await t.fail(workerC, "ECONNRESET");
      expect(t.archived).toEqual([workerA, workerB]);
    }
    await t.fail(workerC, "ECONNRESET");
    expect(t.archived).toEqual([workerA, workerB, workerC]);

    // Reviewer is archived once its review is submitted and its turn ends.
    const aId = intentId(text(await t.call("blackboard_overview", {}, planner)), "Task A");
    await t.call("blackboard_request_review", {}, planner);
    const reviewer = "thr_5";
    await t.call("blackboard_begin", {}, reviewer);
    await t.call(
      "blackboard_submit_review",
      {
        status: "complete",
        feedback: "Looks good.",
        checks: [{ verdict: "pass", kind: "content", evidence: "ok", sources: [aId] }],
      },
      reviewer,
    );
    expect(t.archived).toEqual([workerA, workerB, workerC]);
    await t.idle(reviewer, "Submitted.");
    expect(t.archived).toEqual([workerA, workerB, workerC, reviewer]);

    // Planner thread is never archived, and shared non-git checkout files remain untouched.
    await t.idle(planner, "Reporting to user.");
    expect(t.archived).not.toContain(planner);
    expect(readFileSync(join(t.checkout, "shared-work.txt"), "utf8")).toBe("keep me\n");
  });

  it("keeps a canceled run canceled while its planner is still mid-turn", async () => {
    const t = await setup();
    const planner = await startRun(t);
    await t.call("blackboard_set_goals", { add: ["Goal"] }, planner);
    const spawnsBefore = t.spawns.length;
    expect((await t.harness.behavior.runCli(["cancel", "r1"], {})).stdout).toMatch(/canceled; stopped 1 thread/);
    expect(t.stops).toEqual([planner]);
    // The planner's turn was already running and calls tools after the cancel.
    for (const [name, input] of [
      ["blackboard_dispatch", { intents: [{ summary: "Late work" }] }],
      ["blackboard_set_goals", { add: ["Late goal"] }],
      ["blackboard_request_review", {}],
    ] as const) {
      const result = await t.call(name, input, planner);
      expect(isError(result), `${name}: ${text(result)}`).toBe(true);
      expect(text(result)).toMatch(/canceled by the user/);
    }
    expect(t.spawns).toHaveLength(spawnsBefore);
    expect((await t.harness.behavior.runCli(["runs", "--all"], {})).stdout).toMatch(/r1\s+\[canceled\]/);
    // Finished-run tools still work, and the user can still reopen the run.
    expect(isError(await t.call("blackboard_cleanup", {}, planner))).toBe(false);
    expect((await t.harness.behavior.runCli(["goal", "r1", "User", "goal"], {})).exitCode).toBe(0);
    expect((await t.harness.behavior.runCli(["runs"], {})).stdout).toMatch(/r1\s+\[running\]/);
  });

  it("does not stop the planner when the planner cancels its own run", async () => {
    const t = await setup();
    const planner = await startRun(t);
    expect((await t.harness.behavior.runCli(["cancel", "r1"], { threadId: planner })).stdout).toMatch(/canceled; stopped 0 threads/);
    expect(t.stops).toEqual([]);
  });

  it("starts from the CLI with models and requires a project", async () => {
    const t = await setup();
    const missing = await t.harness.behavior.runCli(["start", "do", "it"], {});
    expect(missing.exitCode).not.toBe(0);
    const ok = await t.harness.behavior.runCli(
      [
        "start", "do", "it", "--project", "proj_1", "--goal", "A", "--deny", "No B", "--deadline", "2h",
        "--worker-provider", "codex", "--worker-model", "gpt-x", "--skip-review", "--reviewers", "2", "--no-merge-gate", "--json",
      ],
      {},
    );
    expect(JSON.parse(ok.stdout)).toMatchObject({ runId: "r1", plannerThreadId: "thr_1" });
    const view = (await t.harness.behavior.callRpc("board", { threadId: "thr_1" })) as BoardView;
    expect(view.run.settings).toMatchObject({ reviewParts: 2, mergeGate: false });
    // Without a calling thread in the project, the planner works in the project checkout.
    expect(t.spawns[0]!.environment).toEqual({ type: "host", hostId: "host_local", workspace: { type: "unmanaged", path: null } });
    await t.call("blackboard_dispatch", { intents: [{ summary: "Do it" }] }, "thr_1");
    expect(t.spawns[1]).toMatchObject({ providerId: "codex", model: "gpt-x" });
  });

  it("gives every role without a model the calling thread's provider and model", async () => {
    const t = await setup();
    const planner = await startRun(t, { reviewer: { provider: "codex", model: "gpt-x" } });
    const caller = { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "high" };
    expect(t.spawns[0]).toMatchObject(caller);
    await t.call("blackboard_set_goals", { add: ["Goal"] }, planner);
    await t.call("blackboard_dispatch", { intents: [{ summary: "Work" }] }, planner);
    expect(t.spawns[1]).toMatchObject(caller);
    const view = (await t.harness.behavior.callRpc("board", { threadId: planner })) as BoardView;
    expect(view.run.settings.reviewer).toMatchObject({ provider: "codex", model: "gpt-x" });
  });

  it("ignores a calling thread from another project", async () => {
    const t = await setup();
    await t.harness.behavior.runCli(["start", "do", "it", "--project", "proj_1"], { threadId: "thr_elsewhere" } as never);
    // A caller in the same project would lend its checkout and provider.
    await t.harness.behavior.runCli(["start", "do", "it", "--project", "proj_1"], { threadId: "thr_origin" } as never);
    expect(t.spawns[1]).toMatchObject({ environment: { type: "reuse", environmentId: "env_1" }, providerId: "claude-code" });
    expect(t.spawns[0]!.environment).toEqual({ type: "host", hostId: "host_local", workspace: { type: "unmanaged", path: null } });
    expect(t.spawns[0]!.providerId).toBeUndefined();
  });
});

describe("blackboard at scale", () => {
  const finish = async (t: T, thread: string, summary: string) => {
    await t.call("blackboard_record_fact", { facts: [observed(`${summary} was measured`)] }, thread);
    const result = await t.call("blackboard_finish_intent", { status: "done", summary }, thread);
    expect(isError(result), text(result)).toBe(false);
  };
  const toPlanner = (t: T, planner: string) => t.sends.filter((s) => s.threadId === planner).map((s) => s.input[0]!.text);

  it("accepts up to 16 parallel workers", async () => {
    const t = await setup();
    await expect(t.call("blackboard_start", { request: "Too wide", parallel: 17 }, "thr_origin")).rejects.toThrow(/<=16/);
    const planner = await startRun(t, { parallel: 16 });
    expect(text(await t.call("blackboard_overview", {}, planner))).toMatch(/up to 16 workers at once/);
  });

  it("tells the planner of finished intents in one message per batch window", async () => {
    vi.useFakeTimers();
    try {
      const t = await setup();
      const planner = await startRun(t, { goals: ["Goal"], parallel: 3 });
      await t.call("blackboard_dispatch", { intents: [{ summary: "First" }, { summary: "Second" }, { summary: "Third" }] }, planner);
      // bb's own wake on every child turn is off: the plugin sends the results.
      expect(t.spawns.slice(1).map((s) => s.parentNotifications)).toEqual(["stuck", "stuck", "stuck"]);

      await finish(t, "thr_2", "one");
      await vi.advanceTimersByTimeAsync(5_000);
      await finish(t, "thr_3", "two");
      expect(toPlanner(t, planner)).toHaveLength(0);
      // The window runs from the oldest result.
      await vi.advanceTimersByTimeAsync(14_000);
      expect(toPlanner(t, planner)).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(toPlanner(t, planner)).toHaveLength(1);
      const digest = toPlanner(t, planner)[0]!;
      expect(digest).toMatch(/^\[Blackboard\] Run r1, 2 results:/);
      expect(digest).toMatch(/Intent #\d+ \(First\) is done\. Report: one/);
      expect(digest).toMatch(/Intent #\d+ \(Second\) is done\. Report: two/);
      expect(digest).toMatch(/Still at work: #\d+\. Queued: 0\./);

      // The last result goes out at once: nothing else would wake the planner.
      await finish(t, "thr_4", "three");
      expect(toPlanner(t, planner)).toHaveLength(2);
      expect(toPlanner(t, planner)[1]).toMatch(/1 result:[^]*\(Third\) is done[^]*No intent is running or queued now\./);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(toPlanner(t, planner)).toHaveLength(2);

      // An ending that needs a decision does not wait for the window.
      await t.call("blackboard_dispatch", { intents: [{ summary: "Fourth" }, { summary: "Fifth" }] }, planner);
      const blocked = await t.call(
        "blackboard_finish_intent",
        { status: "blocked", summary: "The registry is down.", handover: { nextTask: "Retry the install", state: "Nothing is installed." } },
        "thr_5",
      );
      expect(isError(blocked), text(blocked)).toBe(false);
      expect(toPlanner(t, planner)).toHaveLength(3);
      expect(toPlanner(t, planner)[2]).toMatch(/\(Fourth\) ended as blocked\. Continue it with continues: \[\d+\]\. Report: The registry is down\./);
      expect(text(await t.call("blackboard_overview", {}, planner))).toMatch(/Planner: \d+ turns?, 3 messages from the plugin/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends every result at once when the batch window is 0", async () => {
    const t = await setup({ settings: { wakeWindowSeconds: 0 } });
    const planner = await startRun(t, { goals: ["Goal"] });
    await t.call("blackboard_dispatch", { intents: [{ summary: "First" }, { summary: "Second" }] }, planner);
    await finish(t, "thr_2", "one");
    expect(toPlanner(t, planner)).toHaveLength(1);
    await finish(t, "thr_3", "two");
    expect(toPlanner(t, planner)).toHaveLength(2);
  });

  it("keeps a result that waits for its batch across a plugin reload", async () => {
    vi.useFakeTimers();
    try {
      const t = await setup();
      const planner = await startRun(t, { goals: ["Goal"] });
      await t.call("blackboard_dispatch", { intents: [{ summary: "First" }, { summary: "Second" }] }, planner);
      await finish(t, "thr_2", "one");
      expect(toPlanner(t, planner)).toHaveLength(0);
      await t.reload();
      await vi.advanceTimersByTimeAsync(30_000);
      const digests = toPlanner(t, planner).filter((m) => /1 result:/.test(m));
      expect(digests).toHaveLength(1);
      expect(digests[0]).toMatch(/\(First\) is done/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("splits a review's goals among reviewers and tells the planner once", async () => {
    const t = await setup();
    const planner = await startRun(t, { goals: ["A works", "B works", "C works", "D works"], checks: "review" });
    await t.call("blackboard_dispatch", { intents: [{ summary: "Build everything" }] }, planner);
    await finish(t, "thr_2", "built");
    const overview = text(await t.call("blackboard_overview", {}, planner));
    const [a, b, c, d] = goalIds(overview);
    const intent = intentId(overview, "Build everything");
    const before = toPlanner(t, planner).length;

    const started = text(await t.call("blackboard_request_review", {}, planner));
    expect(started).toMatch(/Review started with 3 reviewers/);
    const reviewers = t.spawns.slice(2);
    expect(reviewers.map((s) => s.title)).toEqual(["Review r1: cycle 1, part 1 of 3", "Review r1: cycle 1, part 2 of 3", "Review r1: cycle 1, part 3 of 3"]);
    expect(reviewers.every((s) => s.parentNotifications === "stuck")).toBe(true);
    // Four goals over three reviewers: the first takes two.
    expect(reviewers[0]!.prompt).toMatch(new RegExp(`1\\. \\(#${a}\\) A works\\n2\\. \\(#${b}\\) B works`));
    expect(reviewers[0]!.prompt).toMatch(new RegExp(`Other reviewers judge these goals[^\\n]*#${c} C works; #${d} D works`));
    expect(reviewers[1]!.prompt).toMatch(new RegExp(`1\\. \\(#${c}\\) C works`));
    expect(reviewers[1]!.prompt).not.toMatch(/\) A works/);
    expect(isError(await t.call("blackboard_request_review", {}, planner))).toBe(true);

    const pass = { verdict: "pass", kind: "content", evidence: "it is there", sources: [intent] };
    const fail = { verdict: "fail", kind: "content", evidence: "it is missing", sources: [intent] };
    for (const r of ["thr_3", "thr_4", "thr_5"]) await t.call("blackboard_begin", {}, r);
    // A part returns one check per goal of its own.
    expect(isError(await t.call("blackboard_submit_review", { status: "complete", feedback: "ok", checks: [pass] }, "thr_3"))).toBe(true);
    expect(isError(await t.call("blackboard_submit_review", { status: "complete", feedback: "A and B hold.", checks: [pass, pass] }, "thr_3"))).toBe(false);
    expect(isError(await t.call("blackboard_submit_review", { status: "revise", feedback: "C is missing.", checks: [fail] }, "thr_4"))).toBe(false);
    // Nothing is decided, and the planner is not woken, while a part is still at work.
    expect(toPlanner(t, planner)).toHaveLength(before);
    expect(text(await t.call("blackboard_overview", {}, planner))).toMatch(/Budget: cycle 1;/);
    expect(isError(await t.call("blackboard_finish_run", { status: "complete", summary: "done" }, planner))).toBe(true);
    expect(isError(await t.call("blackboard_submit_review", { status: "complete", feedback: "D holds.", checks: [pass] }, "thr_5"))).toBe(false);

    const messages = toPlanner(t, planner).slice(before);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatch(/Review #\d+, #\d+, #\d+ of cycle 1: revise\./);
    expect(messages[0]).toMatch(new RegExp(`Goals that did not pass: #${c}\\.`));
    expect(messages[0]).toMatch(/Part 2 \(#\d+, revise\): C is missing\./);
    const after = text(await t.call("blackboard_overview", {}, planner));
    expect(after).toMatch(/Budget: cycle 2;/);
    expect(after).toMatch(new RegExp(`#${a} \\[met\\] A works`));
    expect(after).toMatch(new RegExp(`#${c} \\[open\\] C works`));
    expect(after).toMatch(new RegExp(`#${d} \\[met\\] D works`));
    expect(isError(await t.call("blackboard_finish_run", { status: "complete", summary: "done" }, planner))).toBe(true);

    // The next review passes every part, and the run can finish.
    await t.call("blackboard_dispatch", { intents: [{ summary: "Fix C" }] }, planner);
    await finish(t, "thr_6", "fixed");
    const fix = intentId(text(await t.call("blackboard_overview", {}, planner)), "Fix C");
    await t.call("blackboard_request_review", {}, planner);
    const again = { ...pass, sources: [fix] };
    for (const [r, checks] of [["thr_7", [again, again]], ["thr_8", [again]], ["thr_9", [again]]] as const) {
      await t.call("blackboard_begin", {}, r);
      expect(isError(await t.call("blackboard_submit_review", { status: "complete", feedback: "holds", checks }, r))).toBe(false);
    }
    expect(toPlanner(t, planner).at(-1)).toMatch(/of cycle 2: complete\./);
    expect(text(await t.call("blackboard_finish_run", { status: "complete", summary: "All four work." }, planner))).toMatch(/finished as complete/);
  });

  it("fails a split review when one part gives no verdict", async () => {
    const t = await setup();
    const planner = await startRun(t, { goals: ["A works", "B works"], checks: "review" });
    await t.call("blackboard_dispatch", { intents: [{ summary: "Build everything" }] }, planner);
    await finish(t, "thr_2", "built");
    const intent = intentId(text(await t.call("blackboard_overview", {}, planner)), "Build everything");
    const before = toPlanner(t, planner).length;
    expect(text(await t.call("blackboard_request_review", {}, planner))).toMatch(/2 reviewers/);
    const pass = { verdict: "pass", kind: "content", evidence: "it is there", sources: [intent] };
    await t.call("blackboard_begin", {}, "thr_3");
    await t.call("blackboard_submit_review", { status: "complete", feedback: "A holds.", checks: [pass] }, "thr_3");
    await t.fail("thr_4", "401 Unauthorized: invalid API key");
    const messages = toPlanner(t, planner).slice(before);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatch(/of cycle 1: failed\. #\d+ gave no verdict[^]*Request another review\./);
    expect(isError(await t.call("blackboard_finish_run", { status: "complete", summary: "done" }, planner))).toBe(true);
  });

  it("measures tokens and time per thread and reports them", async () => {
    const t = await setup();
    const planner = await startRun(t, { goals: ["Goal"] });
    await t.call("blackboard_dispatch", { intents: [{ summary: "Measure the build" }] }, planner);
    const usage = (totalTokens: number) => [
      { type: "thread/tokenUsage/updated", data: { tokenUsage: { total: { totalTokens, inputTokens: totalTokens - 500, cachedInputTokens: 1000, outputTokens: 500 } } } },
    ];
    t.threadEvents.set("thr_2", usage(48_500));
    t.threadEvents.set(planner, usage(120_000));
    await finish(t, "thr_2", "12s");
    await t.idle("thr_2", "Done.");
    // The planner's turn ends with nothing left to plan, so the plugin nudges it: its second message.
    await t.idle(planner);

    const overview = text(await t.call("blackboard_overview", {}, planner));
    expect(overview).toMatch(/\[done, cycle 1\] Measure the build[^\n]*queued \d+ s, worked \d+ s, 49k tokens/);
    expect(overview).toMatch(/Planner: 1 turn, 2 messages from the plugin, 120k tokens/);
    expect(overview).toMatch(/Workers: 49k tokens; reviewers: 0 tokens \(1 of 1 threads reported a count\)/);
    expect(overview).toMatch(/Median intent: queued \d+ s, worked \d+ s/);
    // A worker's own overview leaves the run's cost out.
    await t.call("blackboard_dispatch", { intents: [{ summary: "Measure the tests" }] }, planner);
    expect(text(await t.call("blackboard_overview", {}, "thr_3"))).not.toMatch(/Measured so far/);

    const view = (await t.harness.behavior.callRpc("board", { threadId: planner })) as BoardView;
    expect(view.measure).toMatchObject({ plannerTurns: 1, plannerNotices: 2, plannerTokens: 120_000, workerTokens: 48_500, measured: 1, started: 2 });
    expect(view.run.settings).toMatchObject({ reviewParts: 3, mergeGate: true });
    const shown = await t.harness.behavior.runCli(["show", "r1"], {});
    expect(shown.stdout).toMatch(/Workers: 49k tokens/);
  });

  it("shows a worker the facts that bear on its intent first, and finds facts by word", async () => {
    const t = await setup();
    const planner = await startRun(t, { goals: ["Goal"], parallel: 2 });
    await t.call("blackboard_dispatch", { intents: [{ summary: "Survey the repository" }] }, planner);
    const facts = [
      { ...observed("The parser keeps its token table in a frozen map"), paths: ["src/parser"] },
      ...Array.from({ length: 34 }, (_, i) => observed(`Unrelated finding number ${i + 1} about the deploy pipeline`)),
    ];
    for (let i = 0; i < facts.length; i += 5) {
      const recorded = await t.call("blackboard_record_fact", { facts: facts.slice(i, i + 5) }, "thr_2");
      expect(isError(recorded), text(recorded)).toBe(false);
    }
    await t.call("blackboard_finish_intent", { status: "done", summary: "surveyed" }, "thr_2");

    await t.call("blackboard_dispatch", { intents: [{ summary: "Add a block rule", writes: ["src/parser/block.ts"] }] }, planner);
    const brief = t.spawns.at(-1)!.prompt;
    // The oldest fact leads the brief, because it names the path this intent writes.
    expect(brief).toMatch(/the 30 of 35 facts closest to your intent, closest first[^\n]*\n- #\d+: The parser keeps its token table in a frozen map/);
    expect(text(await t.call("blackboard_overview", {}, "thr_3"))).toMatch(/Facts closest to your intent \(20 of 35\):\n- #\d+ [^\n]*The parser keeps its token table/);
    // The planner still sees the newest facts.
    expect(text(await t.call("blackboard_overview", {}, planner))).toMatch(/Recent facts \(20 newest of 35\):\n- #\d+ [^\n]*Unrelated finding number 34/);

    const found = text(await t.call("blackboard_search", { query: "token table" }, "thr_3"));
    expect(found).toMatch(/The parser keeps its token table/);
    expect(found).not.toMatch(/Unrelated finding/);
  });

  it("scales the intents of one dispatch call with the worker slots", async () => {
    const names = ["Profile the bundler", "Trim the polyfills", "Cache the type check", "Split the vendor chunk", "Inline the icons", "Drop the source maps", "Shard the tests", "Lazy load the editor"];
    const wide = await setup();
    const planner = await startRun(wide, { goals: ["Goal"], parallel: 8 });
    expect((await wide.configure(planner)).instructions).toContain("at most 8 intents per call");
    const eight = await wide.call("blackboard_dispatch", { intents: names.map((summary) => ({ summary })) }, planner);
    expect(isError(eight), text(eight)).toBe(false);
    expect(wide.spawns).toHaveLength(9);

    // A narrow run keeps the limit of four.
    const narrow = await setup();
    const second = await startRun(narrow, { goals: ["Goal"], parallel: 2 });
    expect((await narrow.configure(second)).instructions).toContain("at most 4 intents per call");
    const five = await narrow.call("blackboard_dispatch", { intents: names.slice(0, 5).map((summary) => ({ summary })) }, second);
    expect(isError(five)).toBe(true);
    expect(text(five)).toMatch(/at most 4 intents per call in this run/);
    expect(isError(await narrow.call("blackboard_dispatch", { intents: names.slice(0, 4).map((summary) => ({ summary })) }, second))).toBe(false);
  });

  it("ends an intent whose worker shows no activity, frees its slot, and tells the planner", async () => {
    vi.useFakeTimers();
    try {
      const t = await setup({ settings: { stallMinutes: 10 } });
      const planner = await startRun(t, { goals: ["Goal"], parallel: 2 });
      await t.call("blackboard_dispatch", { intents: [{ summary: "Quiet work" }, { summary: "Busy work" }, { summary: "Later work" }] }, planner);
      expect(t.spawns).toHaveLength(3);
      // The busy worker calls a tool every four minutes. The quiet one does nothing.
      for (let i = 0; i < 3; i += 1) {
        await vi.advanceTimersByTimeAsync(4 * 60_000);
        await t.call("blackboard_record_fact", { facts: [observed(`step ${i} of the busy work was measured`)] }, "thr_3");
      }
      const overview = text(await t.call("blackboard_overview", {}, planner));
      expect(overview).toMatch(/\[blocked, cycle 1\] Quiet work[^\n]*\n  error: the worker stalled: its thread showed no activity for 1\d min/);
      expect(overview).toMatch(/\[running, cycle 1\] Busy work/);
      expect(overview).toMatch(/Trouble: 1 stalled worker ended by the watchdog, 0 pauses of dispatch/);
      // The stalled thread is archived and the queued intent took its slot.
      expect(t.archived).toContain("thr_2");
      expect(t.spawns).toHaveLength(4);
      const told = toPlanner(t, planner);
      expect(told).toHaveLength(1);
      expect(told[0]).toMatch(/Worker for intent #\d+ \(Quiet work\) stalled: its thread showed no activity for 1\d min[^]*It left no changes\. Dispatch the work again, or drop it\./);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops a stalled worker that is still marked active, and leaves workers alone when the watchdog is off", async () => {
    vi.useFakeTimers();
    try {
      const t = await setup({ settings: { stallMinutes: 5 } });
      const planner = await startRun(t, { goals: ["Goal"] });
      await t.call("blackboard_dispatch", { intents: [{ summary: "Hung work" }] }, planner);
      t.threadStates.set("thr_2", { status: "active" });
      await vi.advanceTimersByTimeAsync(7 * 60_000);
      expect(t.stops).toEqual(["thr_2"]);
      expect(text(await t.call("blackboard_overview", {}, planner))).toMatch(/\[blocked, cycle 1\] Hung work/);

      const off = await setup({ settings: { stallMinutes: 0 } });
      const second = await startRun(off, { goals: ["Goal"] });
      await off.call("blackboard_dispatch", { intents: [{ summary: "Slow work" }] }, second);
      await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);
      expect(text(await off.call("blackboard_overview", {}, second))).toMatch(/\[running, cycle 1\] Slow work/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("tells the planner once of an active intent that runs far longer than the others", async () => {
    vi.useFakeTimers();
    try {
      const t = await setup({ settings: { stallMinutes: 10, wakeWindowSeconds: 0 } });
      const planner = await startRun(t, { goals: ["Goal"], parallel: 4 });
      await t.call("blackboard_dispatch", { intents: [{ summary: "Short one" }, { summary: "Short two" }, { summary: "Short three" }, { summary: "Long haul" }] }, planner);
      await vi.advanceTimersByTimeAsync(60_000);
      for (const [thread, name] of [["thr_2", "one"], ["thr_3", "two"], ["thr_4", "three"]] as const) await finish(t, thread, name);
      const before = toPlanner(t, planner).length;
      // The long intent stays active: a tool call every three minutes.
      for (let i = 0; i < 5; i += 1) {
        await vi.advanceTimersByTimeAsync(3 * 60_000);
        await t.call("blackboard_record_fact", { facts: [observed(`part ${i} of the long haul was measured`)] }, "thr_5");
      }
      const slow = toPlanner(t, planner).slice(before);
      expect(slow).toHaveLength(1);
      expect(slow[0]).toMatch(/Intent #\d+ \(Long haul\) has run for 1\d min\. The median intent of this run took 60 s\. Its worker is still active, so nothing was stopped\./);
      expect(text(await t.call("blackboard_overview", {}, planner))).toMatch(/\[running, cycle 1\] Long haul/);
      expect(t.stops).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("pauses dispatch when several threads meet a provider limit within a minute", async () => {
    vi.useFakeTimers();
    try {
      const t = await setup();
      const planner = await startRun(t, { goals: ["Goal"], parallel: 3 });
      await t.call("blackboard_dispatch", { intents: [{ summary: "Parse the logs" }, { summary: "Chart the timings" }] }, planner);
      const limit = [{ type: "provider/error", data: { message: "Overloaded", errorInfo: { category: "overloaded", httpStatusCode: 529 } } }];
      t.threadEvents.set("thr_2", limit);
      t.threadEvents.set("thr_3", [{ type: "provider/error", data: { message: "Rate limit reached", errorInfo: { category: "rate-limit", httpStatusCode: 429 } } }]);

      // One thread alone does not pause the run.
      await t.fail("thr_2", undefined);
      expect(text(await t.call("blackboard_overview", {}, planner))).not.toMatch(/Dispatch is paused/);
      await vi.advanceTimersByTimeAsync(20_000);
      await t.fail("thr_3", undefined);
      const paused = text(await t.call("blackboard_overview", {}, planner));
      expect(paused).toMatch(/Dispatch is paused for 2 min more: several threads met a provider limit within a minute \(Rate limit reached\)/);
      // Both threads stay open and retry by themselves; the planner is not woken.
      expect(paused).toMatch(/\[running, cycle 1\] Parse the logs/);
      expect(paused).toMatch(/\[running, cycle 1\] Chart the timings/);
      expect(toPlanner(t, planner)).toHaveLength(0);

      // A slot is free, but a new intent waits for the pause to end.
      const queued = text(await t.call("blackboard_dispatch", { intents: [{ summary: "Write the summary" }] }, planner));
      expect(queued).toMatch(/queued \(waits for the pause to end, dependencies or a free slot\)/);
      expect(queued).toMatch(/Dispatch is paused for 2 min more/);
      expect(t.spawns).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(t.retries.map((r) => r.threadId).sort()).toEqual(["thr_2", "thr_3"]);
      expect(t.spawns).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(61_000);
      expect(t.spawns).toHaveLength(4);
      expect(text(await t.call("blackboard_overview", {}, planner))).not.toMatch(/Dispatch is paused/);

      // The limit comes back soon after: the next pause is longer.
      await t.fail("thr_2", undefined);
      await t.fail("thr_3", undefined);
      const again = text(await t.call("blackboard_overview", {}, planner));
      expect(again).toMatch(/Dispatch is paused for 5 min more/);
      expect(again).toMatch(/Trouble: 0 stalled workers ended by the watchdog, 2 pauses of dispatch/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a pause of dispatch across a plugin reload", async () => {
    vi.useFakeTimers();
    try {
      const t = await setup();
      const planner = await startRun(t, { goals: ["Goal"], parallel: 3 });
      await t.call("blackboard_dispatch", { intents: [{ summary: "Parse the logs" }, { summary: "Chart the timings" }] }, planner);
      await t.fail("thr_2", "API error: 529 overloaded");
      await t.fail("thr_3", "429 Too Many Requests");
      await t.call("blackboard_dispatch", { intents: [{ summary: "Write the summary" }] }, planner);
      expect(t.spawns).toHaveLength(3);
      await t.reload();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(text(await t.call("blackboard_overview", {}, planner))).toMatch(/Dispatch is paused/);
      expect(t.spawns).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(100_000);
      expect(t.spawns).toHaveLength(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("prints one row per run with bb blackboard stats", async () => {
    const t = await setup();
    const planner = await startRun(t, { goals: ["Goal"], parallel: 2 });
    await t.call("blackboard_dispatch", { intents: [{ summary: "Parse the logs" }, { summary: "Chart the timings" }] }, planner);
    await finish(t, "thr_2", "parsed");
    const printed = await t.harness.behavior.runCli(["stats"], {});
    expect(printed.exitCode).toBe(0);
    const [header, row] = printed.stdout.split("\n");
    expect(header).toMatch(/^run\s+status\s+par\s+wall\s+intents\s+done\s+planner turns\s+tokens p\/w\/r\s+median q\/w\/m\s+checks\s+gate fails\s+bisects\s+syncs\s+reviews\s+stalls\s+pauses\s+contended$/);
    expect(row).toMatch(/^r1\s+running\s+2\s+\d+ s\s+2\s+1\s+\d+\s+- \/ 0 \/ 0\s+\d+ s \/ \d+ s \/ -\s+0\s+0\s+0\s+0\s+0\s+0\s+0\s+0$/);
    const rows = JSON.parse((await t.harness.behavior.runCli(["stats", "--json"], {})).stdout) as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ run: "r1", status: "running", parallel: 2, intents: 2, done: 1, reviews: 0, stalls: 0, backoffs: 0, gateChecks: 0, contended: [] });
    // A queued intent counts, as it does in the budget line.
    await t.call("blackboard_dispatch", { intents: [{ summary: "Compare the runs", dependsOn: [intentId(text(await t.call("blackboard_overview", {}, planner)), "Chart the timings")] }] }, planner);
    expect(text(await t.call("blackboard_overview", {}, planner))).toContain("3 of ");
    expect(JSON.parse((await t.harness.behavior.runCli(["stats", "--json"], {})).stdout)[0]).toMatchObject({ intents: 3, done: 1 });
    expect(typeof rows[0]!.wallMs).toBe("number");
  });
});

describe("blackboard with worktrees", () => {
  it("moves work between the checkout and worker worktrees as patches", async () => {
    const repo = makeRepo();
    // An uncommitted change in the checkout is part of the work so far.
    write(repo, "notes.txt", "one\ntwo\nthree\nfour\n");
    const t = await setup({ checkout: repo });
    const planner = await startRun(t, { goals: ["A and B exist"], smokeCheck: "test -f src/b.ts" });
    const baseline = sh(repo, "rev-parse", "HEAD");
    expect(text(await t.call("blackboard_overview", {}, planner))).toContain(baseline.slice(0, 12));

    await t.call(
      "blackboard_dispatch",
      { intents: [{ summary: "Write module A", writes: ["src/a.ts"] }, { summary: "Write module B", writes: ["src/b.ts"] }] },
      planner,
    );
    expect(t.spawns[1]!.environment).toMatchObject({ type: "host", workspace: { type: "managed-worktree", baseBranch: { kind: "named", name: baseline } } });

    // Worker A starts from the checkout's state, staged.
    const a = "thr_2";
    const aTree = t.worktree(a);
    expect(isError(await t.call("blackboard_finish_intent", { status: "done", summary: "x" }, a))).toBe(true);
    expect(text(await t.call("blackboard_begin", {}, a))).toMatch(/Applied and staged/);
    expect(readFileSync(join(aTree, "notes.txt"), "utf8")).toContain("four");
    write(aTree, "src/a.ts", "export const a = 1;\n");
    await t.call("blackboard_record_fact", { facts: [observed("a.ts exports a")] }, a);
    const aDone = text(await t.call("blackboard_finish_intent", { status: "done", summary: "A written" }, a));
    expect(aDone).toMatch(/applied to the checkout/);
    expect(readFileSync(join(repo, "src/a.ts"), "utf8")).toBe("export const a = 1;\n");
    // The smoke check fails until B exists, and the planner hears about it.
    await vi.waitFor(() => expect(t.sends.some((s) => s.threadId === planner && /smoke check/.test(s.input[0]!.text))).toBe(true));

    // Worker B stages a file by mistake, then strays outside its paths.
    const b = "thr_3";
    const bTree = t.worktree(b);
    await t.call("blackboard_begin", {}, b);
    write(bTree, "src/b.ts", "export const b = 2;\n");
    write(bTree, "README.md", "B notes\n");
    sh(bTree, "add", "src/b.ts");
    await t.call("blackboard_record_fact", { facts: [observed("b.ts exports b")] }, b);
    const staged = await t.call("blackboard_finish_intent", { status: "done", summary: "B written" }, b);
    expect(text(staged)).toMatch(/you staged src\/b.ts/);
    sh(bTree, "restore", "--staged", "src/b.ts");
    const outside = await t.call("blackboard_finish_intent", { status: "done", summary: "B written" }, b);
    expect(text(outside)).toMatch(/outside your list[^]*README.md/);
    const held = text(await t.call("blackboard_finish_intent", { status: "done", summary: "B written", outsideReason: "B needs docs" }, b));
    expect(held).toMatch(/not applied/);
    expect(existsSync(join(repo, "src/b.ts"))).toBe(false);

    const bId = intentId(text(await t.call("blackboard_overview", {}, planner)), "Write module B");
    expect(isError(await t.call("blackboard_request_review", {}, planner))).toBe(true);
    expect(isError(await t.call("blackboard_integrate", { intentId: bId }, planner))).toBe(true);
    expect(text(await t.call("blackboard_integrate", { intentId: bId, allowOutside: true }, planner))).toMatch(/integrated/);
    expect(readFileSync(join(repo, "src/b.ts"), "utf8")).toBe("export const b = 2;\n");
    expect(readFileSync(join(repo, "README.md"), "utf8")).toBe("B notes\n");

    // The reviewer judges the whole result in a clean worktree.
    expect(text(await t.call("blackboard_request_review", {}, planner))).toMatch(/Review #\d+ started/);
    const reviewer = "thr_4";
    await t.call("blackboard_begin", {}, reviewer);
    const rTree = t.worktree(reviewer);
    expect(readFileSync(join(rTree, "src/a.ts"), "utf8")).toBe("export const a = 1;\n");
    expect(readFileSync(join(rTree, "src/b.ts"), "utf8")).toBe("export const b = 2;\n");
    expect(readFileSync(join(rTree, "notes.txt"), "utf8")).toContain("four");
    const aId = intentId(text(await t.call("blackboard_overview", {}, planner)), "Write module A");
    const review = await t.call(
      "blackboard_submit_review",
      {
        status: "complete",
        feedback: "Both exist.",
        checks: [{ verdict: "pass", kind: "behavior", evidence: "both files exist", commands: [{ command: "test -f src/a.ts -a -f src/b.ts", exitCode: 0 }], sources: [aId, bId] }],
      },
      reviewer,
    );
    expect(isError(review), text(review)).toBe(false);
    expect(text(await t.call("blackboard_finish_run", { status: "complete", summary: "A and B exist." }, planner))).toMatch(/finished as complete/);
  });

  it("applies a continued intent's saved partial changes in the new worker's worktree", async () => {
    const repo = makeRepo();
    const t = await setup({ checkout: repo });
    const planner = await startRun(t, { goals: ["the parser is ported"] });
    await t.call("blackboard_dispatch", { intents: [{ summary: "Port the parser", writes: ["src/parser.ts"] }] }, planner);
    const w = "thr_2";
    await t.call("blackboard_begin", {}, w);
    write(t.worktree(w), "src/parser.ts", "export const parseInline = 1;\n");
    const stopped = text(
      await t.call(
        "blackboard_finish_intent",
        { status: "blocked", summary: "The registry is down.", handover: { nextTask: "Add parseBlock", state: "parseInline is in src/parser.ts." } },
        w,
      ),
    );
    expect(stopped).toMatch(/partial changes were saved, not applied/);
    expect(existsSync(join(repo, "src/parser.ts"))).toBe(false);

    const first = intentId(text(await t.call("blackboard_overview", {}, planner)), "Port the parser");
    await t.call("blackboard_dispatch", { intents: [{ summary: "Finish porting the parser", continues: [first] }] }, planner);
    const next = "thr_3";
    expect(t.spawns.at(-1)!.prompt).toContain("blackboard_begin applies its saved partial changes");
    expect(t.spawns.at(-1)!.prompt).not.toContain("## Patches to merge");
    // The continued intent's files join the new intent's writes.
    expect(t.spawns.at(-1)!.prompt).toContain("You may change only these paths: src/parser.ts");
    expect(text(await t.call("blackboard_begin", {}, next))).toMatch(new RegExp(`Merged intent #${first}'s patch cleanly`));
    expect(readFileSync(join(t.worktree(next), "src/parser.ts"), "utf8")).toBe("export const parseInline = 1;\n");
    write(t.worktree(next), "src/parser.ts", "export const parseInline = 1;\nexport const parseBlock = 2;\n");
    await t.call("blackboard_record_fact", { facts: [observed("parser exports both functions")] }, next);
    expect(text(await t.call("blackboard_finish_intent", { status: "done", summary: "ported" }, next))).toMatch(/applied to the checkout/);
    expect(readFileSync(join(repo, "src/parser.ts"), "utf8")).toContain("parseBlock");
  });

  it("merges a moved checkout into the worker's worktree before it finishes", async () => {
    const repo = makeRepo();
    const t = await setup({ checkout: repo });
    const planner = await startRun(t, { goals: ["notes are updated"], checks: "review" });
    await t.call("blackboard_dispatch", { intents: [{ summary: "Edit notes", writes: ["notes.txt"] }] }, planner);
    const w = "thr_2";
    await t.call("blackboard_begin", {}, w);
    write(t.worktree(w), "notes.txt", "one\nTWO\nthree\n");
    // Meanwhile the same line changes in the checkout.
    write(repo, "notes.txt", "one\n2\nthree\n");
    await t.call("blackboard_record_fact", { facts: [observed("line two is uppercase")] }, w);
    const refused = await t.call("blackboard_finish_intent", { status: "done", summary: "edited" }, w);
    expect(isError(refused)).toBe(true);
    expect(text(refused)).toMatch(/checkout changed while you worked[^]*conflict with it in notes\.txt[^]*`ours` is the checkout/);
    // The worktree holds both sides, and the checkout is untouched.
    const marked = readFileSync(join(t.worktree(w), "notes.txt"), "utf8");
    expect(marked).toMatch(/<<<<<<< ours\n2\n[^]*=======\nTWO\n>>>>>>> theirs/);
    expect(readFileSync(join(repo, "notes.txt"), "utf8")).toBe("one\n2\nthree\n");
    expect(text(await t.call("blackboard_finish_intent", { status: "done", summary: "edited" }, w))).toMatch(/still have conflict markers: notes\.txt/);
    expect(text(await t.call("blackboard_overview", {}, planner))).toMatch(/\[running, cycle 1\] Edit notes/);
    // The planner hears nothing while the worker merges.
    expect(t.sends.filter((s) => s.threadId === planner)).toHaveLength(0);

    write(t.worktree(w), "notes.txt", "one\nTWO (2)\nthree\n");
    expect(text(await t.call("blackboard_finish_intent", { status: "done", summary: "edited and merged" }, w))).toMatch(/applied to the checkout/);
    expect(readFileSync(join(repo, "notes.txt"), "utf8")).toBe("one\nTWO (2)\nthree\n");
    const overview = text(await t.call("blackboard_overview", {}, planner));
    expect(overview).not.toMatch(/\[unmerged/);
    expect(overview).toMatch(/1 sync with a moved checkout/);
  });

  it("merges edits to different lines of one file without asking the worker", async () => {
    const repo = makeRepo();
    write(repo, "notes.txt", "one\ntwo\nthree\nfour\nfive\n");
    sh(repo, "commit", "-q", "-am", "longer notes");
    const t = await setup({ checkout: repo });
    const planner = await startRun(t, { goals: ["notes are updated"] });
    await t.call("blackboard_dispatch", { intents: [{ summary: "Edit notes", writes: ["notes.txt"] }] }, planner);
    const w = "thr_2";
    await t.call("blackboard_begin", {}, w);
    write(t.worktree(w), "notes.txt", "ONE\ntwo\nthree\nfour\nfive\n");
    // A line in the context of the worker's edit changes in the checkout, so its patch no longer applies as it is.
    write(repo, "notes.txt", "one\ntwo\nthree\n4\nfive\n");
    await t.call("blackboard_record_fact", { facts: [observed("line one is uppercase")] }, w);
    expect(text(await t.call("blackboard_finish_intent", { status: "done", summary: "edited" }, w))).toMatch(/applied to the checkout/);
    expect(readFileSync(join(repo, "notes.txt"), "utf8")).toBe("ONE\ntwo\nthree\n4\nfive\n");
    expect(text(await t.call("blackboard_overview", {}, planner))).toMatch(/1 sync with a moved checkout/);
  });

  it("lets concurrent intents share a file, and syncs a worktree on request", async () => {
    const repo = makeRepo();
    write(repo, "index.ts", "export const routes = [\n  'home',\n  'about',\n  'contact',\n  'help',\n  'legal',\n];\n");
    sh(repo, "add", "-A");
    sh(repo, "commit", "-q", "-m", "index");
    const t = await setup({ checkout: repo });
    const planner = await startRun(t, { goals: ["both routes are listed"] });
    const overlapping = await t.call(
      "blackboard_dispatch",
      { intents: [{ summary: "Add the first route", writes: ["src/a.ts", "index.ts"] }, { summary: "Add the last route", writes: ["src/b.ts", "index.ts"] }] },
      planner,
    );
    expect(isError(overlapping)).toBe(true);
    expect(text(overlapping)).toMatch(/under shares in both intents/);
    // A path is shared only when each intent lists it under shares.
    const oneSided = await t.call(
      "blackboard_dispatch",
      { intents: [{ summary: "Add the first route", writes: ["src/a.ts"], shares: ["index.ts"] }, { summary: "Add the last route", writes: ["src/b.ts", "index.ts"] }] },
      planner,
    );
    expect(isError(oneSided)).toBe(true);
    const dispatched = await t.call(
      "blackboard_dispatch",
      { intents: [{ summary: "Add the first route", writes: ["src/a.ts"], shares: ["index.ts"] }, { summary: "Add the last route", writes: ["src/b.ts"], shares: ["index.ts"] }] },
      planner,
    );
    expect(isError(dispatched), text(dispatched)).toBe(false);
    expect(t.spawns[1]!.prompt).toContain("You may change only these paths: src/a.ts, index.ts");
    expect(t.spawns[1]!.prompt).toMatch(/Other running intents change these files too: index\.ts/);

    const [a, b] = ["thr_2", "thr_3"];
    await t.call("blackboard_begin", {}, a);
    await t.call("blackboard_begin", {}, b);
    expect(text(await t.call("blackboard_sync", {}, b))).toMatch(/has not changed/);
    write(t.worktree(a), "src/a.ts", "export const a = 1;\n");
    write(t.worktree(a), "index.ts", "export const routes = [\n  'first',\n  'home',\n  'about',\n  'contact',\n  'help',\n  'legal',\n];\n");
    await t.call("blackboard_record_fact", { facts: [observed("the first route is listed")] }, a);
    expect(text(await t.call("blackboard_finish_intent", { status: "done", summary: "first" }, a))).toMatch(/applied to the checkout/);

    // B asks for A's work while it still holds its own unfinished change.
    write(t.worktree(b), "src/b.ts", "export const b = 2;\n");
    write(t.worktree(b), "index.ts", "export const routes = [\n  'home',\n  'about',\n  'contact',\n  'help',\n  'legal',\n  'last',\n];\n");
    const synced = text(await t.call("blackboard_sync", {}, b));
    expect(synced).toMatch(/holds the checkout's current state, staged, with your 2 changed files on top/);
    expect(readFileSync(join(t.worktree(b), "src/a.ts"), "utf8")).toBe("export const a = 1;\n");
    expect(readFileSync(join(t.worktree(b), "index.ts"), "utf8")).toContain("'first',");
    expect(readFileSync(join(t.worktree(b), "index.ts"), "utf8")).toContain("'last',");
    // Only B's own change is its work: A's files are staged as the base.
    expect(sh(t.worktree(b), "diff", "--name-only")).toBe("index.ts");
    // The planner sees which file the two intents met on. A's own file is not one.
    const met = text(await t.call("blackboard_overview", {}, planner));
    expect(met).toMatch(/Contended files \(concurrent intents changed them at the same time; list a file under shares[^\n]*\n- index\.ts: 1 clean merge \(intents #\d+\)\n\n/);
    await t.call("blackboard_record_fact", { facts: [observed("the last route is listed")] }, b);
    expect(text(await t.call("blackboard_finish_intent", { status: "done", summary: "last" }, b))).toMatch(/applied to the checkout/);
    expect(readFileSync(join(repo, "index.ts"), "utf8")).toBe("export const routes = [\n  'first',\n  'home',\n  'about',\n  'contact',\n  'help',\n  'legal',\n  'last',\n];\n");
  });

  it("checks a patch in its worktree before it reaches the checkout, and returns a failure to its worker", async () => {
    const repo = makeRepo();
    const t = await setup({ checkout: repo });
    const planner = await startRun(t, { goals: ["A and B exist"], smokeCheck: "! grep -rq BROKEN src" });
    await t.call("blackboard_dispatch", { intents: [{ summary: "Write module A", writes: ["src/a.ts"] }] }, planner);
    // The queue arms once the checkout itself passes the check.
    await vi.waitFor(async () => expect(text(await t.call("blackboard_overview", {}, planner))).toMatch(/Merge queue: on/));
    const toPlanner = () => t.sends.filter((s) => s.threadId === planner).map((s) => s.input[0]!.text);
    const toWorker = (id: string) => t.sends.filter((s) => s.threadId === id).map((s) => s.input[0]!.text);

    const a = "thr_2";
    await t.call("blackboard_begin", {}, a);
    write(t.worktree(a), "src/a.ts", "export const a = BROKEN;\n");
    await t.call("blackboard_record_fact", { facts: [observed("a.ts exports a")] }, a);
    expect(text(await t.call("blackboard_finish_intent", { status: "done", summary: "A written" }, a))).toMatch(/in the merge queue/);
    await vi.waitFor(() => expect(toWorker(a).some((m) => /smoke check `! grep -rq BROKEN src` failed/.test(m))).toBe(true));
    // The failing patch never reached the checkout, the intent is open again, and the planner was not woken.
    expect(existsSync(join(repo, "src/a.ts"))).toBe(false);
    expect(text(await t.call("blackboard_overview", {}, planner))).toMatch(/\[running, cycle 1\] Write module A/);
    expect(toPlanner()).toHaveLength(0);

    write(t.worktree(a), "src/a.ts", "export const a = 1;\n");
    expect(text(await t.call("blackboard_finish_intent", { status: "done", summary: "A written and fixed" }, a))).toMatch(/in the merge queue/);
    await vi.waitFor(() => expect(toPlanner().some((m) => /Intent #\d+ \(Write module A\) is done; 1 file is in the checkout/.test(m))).toBe(true));
    expect(readFileSync(join(repo, "src/a.ts"), "utf8")).toBe("export const a = 1;\n");
    let overview = text(await t.call("blackboard_overview", {}, planner));
    expect(overview).toMatch(/\[done, cycle 1\] Write module A[^\n]*merge \d+ s/);
    expect(overview).toMatch(/the smoke check failed on its patch 1 time before the checkout/);
    expect(overview).toMatch(/Merge queue: 1 smoke check failure before the checkout/);
    // The worker's thread is archived once its patch is in.
    expect(t.archived).toContain(a);

    // A patch that fails twice stays out of the checkout, and the planner decides.
    await t.call("blackboard_dispatch", { intents: [{ summary: "Write module B", writes: ["src/b.ts"] }] }, planner);
    const b = "thr_3";
    await t.call("blackboard_begin", {}, b);
    write(t.worktree(b), "src/b.ts", "export const b = BROKEN;\n");
    await t.call("blackboard_record_fact", { facts: [observed("b.ts exports b")] }, b);
    await t.call("blackboard_finish_intent", { status: "done", summary: "B written" }, b);
    await vi.waitFor(() => expect(toWorker(b).some((m) => /smoke check/.test(m))).toBe(true));
    await t.call("blackboard_finish_intent", { status: "done", summary: "B written again" }, b);
    await vi.waitFor(() => expect(toPlanner().some((m) => /Write module B\) finished, but its patch is not in the checkout: the smoke check[^]*failed on this patch 2 times/.test(m))).toBe(true));
    expect(existsSync(join(repo, "src/b.ts"))).toBe(false);
    overview = text(await t.call("blackboard_overview", {}, planner));
    expect(overview).toMatch(/\[unmerged, cycle 1\] Write module B/);
    expect(isError(await t.call("blackboard_request_review", {}, planner))).toBe(true);
  });

  it("gives a patch back to its worker when other work lands during its smoke check", async () => {
    const repo = makeRepo();
    const t = await setup({ checkout: repo });
    // The check is slow enough for a second worker to finish while it runs.
    const planner = await startRun(t, { goals: ["notes are updated"], smokeCheck: "sleep 0.4; ! grep -rq BROKEN src" });
    await t.call(
      "blackboard_dispatch",
      { intents: [{ summary: "Uppercase line two", shares: ["notes.txt"] }, { summary: "Number line two", shares: ["notes.txt"] }] },
      planner,
    );
    await vi.waitFor(async () => expect(text(await t.call("blackboard_overview", {}, planner))).toMatch(/Merge queue: on/), { timeout: 5000 });
    const [a, b] = ["thr_2", "thr_3"];
    await t.call("blackboard_begin", {}, a);
    await t.call("blackboard_begin", {}, b);
    write(t.worktree(a), "notes.txt", "one\nTWO\nthree\n");
    write(t.worktree(b), "notes.txt", "one\n2\nthree\n");
    await t.call("blackboard_record_fact", { facts: [observed("line two is uppercase")] }, a);
    await t.call("blackboard_record_fact", { facts: [observed("line two is a number")] }, b);
    expect(text(await t.call("blackboard_finish_intent", { status: "done", summary: "uppercased" }, a))).toMatch(/in the merge queue/);
    // Nothing has reached the checkout yet, so B's patch still applies and joins the queue.
    expect(text(await t.call("blackboard_finish_intent", { status: "done", summary: "numbered" }, b))).toMatch(/in the merge queue/);
    expect(text(await t.call("blackboard_overview", {}, planner))).toMatch(/\[merging, cycle 1\] Number line two[^\n]*the smoke check is running on its patch/);
    // A worker in the queue cannot change the board, and a review must wait for it.
    expect(text(await t.call("blackboard_record_fact", { facts: [observed("late")] }, b))).toMatch(/in the merge queue/);
    expect(text(await t.call("blackboard_request_review", {}, planner))).toMatch(/still running, waiting, or merging/);

    // A lands first. B's turn in the queue starts on a checkout that has since moved, and its changes conflict.
    await vi.waitFor(() => expect(t.sends.some((s) => s.threadId === b && /Other work reached the checkout before the smoke check ran on your changes/.test(s.input[0]!.text))).toBe(true), {
      timeout: 5000,
    });
    expect(readFileSync(join(repo, "notes.txt"), "utf8")).toBe("one\nTWO\nthree\n");
    expect(readFileSync(join(t.worktree(b), "notes.txt"), "utf8")).toMatch(/<<<<<<< ours\nTWO\n[^]*=======\n2\n>>>>>>> theirs/);
    const reopened = text(await t.call("blackboard_overview", {}, planner));
    expect(reopened).toMatch(/\[running, cycle 1\] Number line two/);
    expect(reopened).toMatch(/Contended files[^\n]*\n- notes\.txt: 1 conflict \(intents #\d+\)/);

    write(t.worktree(b), "notes.txt", "one\nTWO (2)\nthree\n");
    expect(text(await t.call("blackboard_finish_intent", { status: "done", summary: "numbered and merged" }, b))).toMatch(/in the merge queue/);
    await vi.waitFor(() => expect(readFileSync(join(repo, "notes.txt"), "utf8")).toBe("one\nTWO (2)\nthree\n"), { timeout: 5000 });
    await vi.waitFor(async () => expect(text(await t.call("blackboard_overview", {}, planner))).toMatch(/\[done, cycle 1\] Number line two/));
    // The planner heard only of the two results, never of the conflict.
    const heard = t.sends.filter((s) => s.threadId === planner).map((s) => s.input[0]!.text).join("\n");
    expect(heard).toMatch(/\(Uppercase line two\) is done/);
    expect(heard).toMatch(/\(Number line two\) is done/);
    expect(heard).not.toMatch(/conflict|unmerged|not in the checkout/);
  });

  it("says whether a stalled worker's changes were saved", async () => {
    vi.useFakeTimers();
    try {
      const repo = makeRepo();
      const t = await setup({ checkout: repo, settings: { stallMinutes: 5 } });
      const planner = await startRun(t, { goals: ["the modules exist"], parallel: 2 });
      await t.call(
        "blackboard_dispatch",
        { intents: [{ summary: "Write module a", writes: ["src/a.ts"] }, { summary: "Write module b", writes: ["src/b.ts"] }] },
        planner,
      );
      const [a, b] = ["thr_2", "thr_3"];
      await t.call("blackboard_begin", {}, a);
      await t.call("blackboard_begin", {}, b);
      write(t.worktree(a), "src/a.ts", "export const a = 1;\n");
      // B's worktree disappears, as when its thread was archived outside the run.
      sh(repo, "worktree", "remove", "--force", t.worktree(b));
      await vi.advanceTimersByTimeAsync(7 * 60_000);
      const told = () => t.sends.filter((s) => s.threadId === planner).map((s) => s.input[0]!.text);
      await vi.waitFor(() => expect(told()).toHaveLength(2), { timeout: 5000 });
      const overview = text(await t.call("blackboard_overview", {}, planner));
      const idOf = (name: string) => intentId(overview, name);
      expect(told().find((m) => m.includes("(Write module a)"))).toMatch(
        new RegExp(`The changes it left in its worktree are saved: dispatch an intent with continues: \\[${idOf("Write module a")}\\] to take them over`),
      );
      expect(told().find((m) => m.includes("(Write module b)"))).toMatch(/The changes it left in its worktree could not be read, so they are lost\. Dispatch the work again/);
      // Nothing reached the checkout.
      expect(existsSync(join(repo, "src/a.ts"))).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  }, 20_000);

  /** A smoke check that waits while the hold file exists, so a test decides which patches wait together. */
  const heldCheck = () => {
    const hold = join(realpathSync(mkdtempSync(join(tmpdir(), "bb-hold-"))), "hold");
    return { hold, command: `while [ -e '${hold}' ]; do sleep 0.05; done; ! grep -rq BROKEN src` };
  };
  /** Dispatches one intent per module, then finishes the first while the check is held and the others behind it. */
  const queueModules = async (t: T, planner: string, hold: string, modules: Array<{ name: string; body: string }>) => {
    await t.call(
      "blackboard_dispatch",
      { intents: modules.map((m) => ({ summary: `Write module ${m.name}`, writes: [`src/${m.name}.ts`] })) },
      planner,
    );
    await vi.waitFor(async () => expect(text(await t.call("blackboard_overview", {}, planner))).toMatch(/Merge queue: on/), { timeout: 5000 });
    writeFileSync(hold, "");
    const threads = modules.map((_, i) => `thr_${i + 2}`);
    for (const [i, m] of modules.entries()) {
      await t.call("blackboard_begin", {}, threads[i]!);
      write(t.worktree(threads[i]!), `src/${m.name}.ts`, m.body);
      await t.call("blackboard_record_fact", { facts: [observed(`module ${m.name} exports a constant`)] }, threads[i]!);
      expect(text(await t.call("blackboard_finish_intent", { status: "done", summary: `${m.name} written` }, threads[i]!))).toMatch(/in the merge queue/);
    }
    return threads;
  };

  it("checks the patches that wait together in one run of the smoke check", async () => {
    const repo = makeRepo();
    const t = await setup({ checkout: repo });
    const { hold, command } = heldCheck();
    const planner = await startRun(t, { goals: ["the modules exist"], parallel: 4, smokeCheck: command });
    const modules = ["a", "b", "c", "d"].map((name) => ({ name, body: `export const ${name} = 1;\n` }));
    await queueModules(t, planner, hold, modules);
    // The check of the first patch is held, so the other three wait behind it.
    expect(existsSync(join(repo, "src/a.ts"))).toBe(false);
    execFileSync("rm", [hold]);
    await vi.waitFor(
      async () => expect(text(await t.call("blackboard_overview", {}, planner)).match(/\[done, cycle 1\] Write module/g)).toHaveLength(4),
      { timeout: 8000 },
    );
    for (const m of modules) expect(readFileSync(join(repo, `src/${m.name}.ts`), "utf8")).toBe(m.body);
    const overview = text(await t.call("blackboard_overview", {}, planner));
    // One check for the first patch, and one for the three that waited.
    expect(overview).toMatch(/Merge queue: 2 smoke checks let 4 patches into the checkout/);
    expect(overview).not.toMatch(/split to find/);
    // The borrowed worktree holds the checkout as its staged base and its worker's own change again, without c and d.
    expect(sh(t.worktree("thr_3"), "status", "--porcelain")).toBe("A  src/a.ts\n?? src/b.ts");
    // The batch was checked on what the checkout now holds, so no second check of the checkout ran.
    expect((await t.harness.behavior.runCli(["stats"], {})).stdout).toMatch(/^r1\s+running\s+4\s+\S+ \S+\s+4\s+4\s/m);
  }, 20_000);

  it("splits a failed batch until the patch at fault stands alone", async () => {
    const repo = makeRepo();
    const t = await setup({ checkout: repo });
    const { hold, command } = heldCheck();
    const planner = await startRun(t, { goals: ["the modules exist"], parallel: 4, smokeCheck: command });
    const [a, b, c, d] = await queueModules(t, planner, hold, [
      { name: "a", body: "export const a = 1;\n" },
      { name: "b", body: "export const b = 1;\n" },
      { name: "c", body: "export const c = BROKEN;\n" },
      { name: "d", body: "export const d = 1;\n" },
    ]);
    const toWorker = (id: string) => t.sends.filter((s) => s.threadId === id).map((s) => s.input[0]!.text);
    execFileSync("rm", [hold]);
    await vi.waitFor(() => expect(toWorker(c!).some((m) => /The smoke check [^]* failed \(exit 1\) on your changes/.test(m))).toBe(true), { timeout: 8000 });
    await vi.waitFor(
      async () => expect(text(await t.call("blackboard_overview", {}, planner)).match(/\[done, cycle 1\] Write module/g)).toHaveLength(3),
      { timeout: 8000 },
    );
    // Only the broken patch stayed out, and only its worker heard of the failure.
    for (const name of ["a", "b", "d"]) expect(existsSync(join(repo, `src/${name}.ts`))).toBe(true);
    expect(existsSync(join(repo, "src/c.ts"))).toBe(false);
    for (const other of [a!, b!, d!]) expect(toWorker(other)).toHaveLength(0);
    let overview = text(await t.call("blackboard_overview", {}, planner));
    expect(overview).toMatch(/\[running, cycle 1\] Write module c/);
    // a alone; b, c, d together; b and c together; b alone; c alone; d alone.
    expect(overview).toMatch(/Merge queue: 6 smoke checks let 3 patches into the checkout; 2 failed batches were split to find the patch at fault/);
    expect(t.sends.filter((s) => s.threadId === planner).map((s) => s.input[0]!.text).join("\n")).not.toMatch(/module c/);

    write(t.worktree(c!), "src/c.ts", "export const c = 1;\n");
    expect(text(await t.call("blackboard_finish_intent", { status: "done", summary: "c fixed" }, c!))).toMatch(/in the merge queue/);
    await vi.waitFor(() => expect(existsSync(join(repo, "src/c.ts"))).toBe(true), { timeout: 5000 });
    await vi.waitFor(async () => {
      overview = text(await t.call("blackboard_overview", {}, planner));
      expect(overview).toMatch(/\[done, cycle 1\] Write module c/);
    });
    expect(overview).toMatch(/the smoke check failed on its patch 1 time before the checkout/);
  }, 20_000);

  it("checks each patch alone when the batch size is one", async () => {
    const repo = makeRepo();
    const t = await setup({ checkout: repo, settings: { mergeBatch: 1 } });
    const { hold, command } = heldCheck();
    const planner = await startRun(t, { goals: ["the modules exist"], parallel: 3, smokeCheck: command });
    await queueModules(t, planner, hold, ["a", "b", "c"].map((name) => ({ name, body: `export const ${name} = 1;\n` })));
    execFileSync("rm", [hold]);
    await vi.waitFor(
      async () => expect(text(await t.call("blackboard_overview", {}, planner))).toMatch(/Merge queue: 3 smoke checks let 3 patches into the checkout/),
      { timeout: 8000 },
    );
  }, 20_000);

  it("moves a patch that does not fit on its batch to the next batch, where its worker merges it", async () => {
    const repo = makeRepo();
    const t = await setup({ checkout: repo });
    const { hold, command } = heldCheck();
    const planner = await startRun(t, { goals: ["notes are updated"], parallel: 3, smokeCheck: command });
    await t.call(
      "blackboard_dispatch",
      {
        intents: [
          { summary: "Write module x", writes: ["src/x.ts"] },
          { summary: "Uppercase line two", shares: ["notes.txt"] },
          { summary: "Number line two", shares: ["notes.txt"] },
        ],
      },
      planner,
    );
    await vi.waitFor(async () => expect(text(await t.call("blackboard_overview", {}, planner))).toMatch(/Merge queue: on/), { timeout: 5000 });
    writeFileSync(hold, "");
    const [x, p, q] = ["thr_2", "thr_3", "thr_4"];
    for (const thread of [x, p, q]) await t.call("blackboard_begin", {}, thread);
    write(t.worktree(x), "src/x.ts", "export const x = 1;\n");
    write(t.worktree(p), "notes.txt", "one\nTWO\nthree\n");
    write(t.worktree(q), "notes.txt", "one\n2\nthree\n");
    for (const [thread, fact] of [[x, "module x exports a constant"], [p, "line two is uppercase"], [q, "line two is a number"]] as const) {
      await t.call("blackboard_record_fact", { facts: [observed(fact)] }, thread);
      expect(text(await t.call("blackboard_finish_intent", { status: "done", summary: fact }, thread))).toMatch(/in the merge queue/);
    }
    execFileSync("rm", [hold]);
    // The two note edits wait together. The second does not apply on the first, so it is checked after it.
    await vi.waitFor(() => expect(t.sends.some((s) => s.threadId === q && /Other work reached the checkout before the smoke check ran on your changes/.test(s.input[0]!.text))).toBe(true), {
      timeout: 8000,
    });
    expect(readFileSync(join(repo, "notes.txt"), "utf8")).toBe("one\nTWO\nthree\n");
    expect(readFileSync(join(repo, "src/x.ts"), "utf8")).toBe("export const x = 1;\n");
    expect(readFileSync(join(t.worktree(q), "notes.txt"), "utf8")).toMatch(/<<<<<<< ours\nTWO\n[^]*=======\n2\n>>>>>>> theirs/);
    const overview = text(await t.call("blackboard_overview", {}, planner));
    expect(overview).toMatch(/\[done, cycle 1\] Uppercase line two/);
    expect(overview).toMatch(/\[running, cycle 1\] Number line two/);
    expect(overview).toMatch(/- notes\.txt: 1 conflict \(intents #\d+\)/);
  }, 20_000);

  it("resumes the merge queue after a plugin reload", async () => {
    const repo = makeRepo();
    const t = await setup({ checkout: repo });
    const planner = await startRun(t, { goals: ["A exists"], smokeCheck: "sleep 0.3; ! grep -rq BROKEN src" });
    await t.call("blackboard_dispatch", { intents: [{ summary: "Write module A", writes: ["src/a.ts"] }] }, planner);
    await vi.waitFor(async () => expect(text(await t.call("blackboard_overview", {}, planner))).toMatch(/Merge queue: on/), { timeout: 5000 });
    const a = "thr_2";
    await t.call("blackboard_begin", {}, a);
    write(t.worktree(a), "src/a.ts", "export const a = 1;\n");
    await t.call("blackboard_record_fact", { facts: [observed("a.ts exports a")] }, a);
    expect(text(await t.call("blackboard_finish_intent", { status: "done", summary: "A written" }, a))).toMatch(/in the merge queue/);
    // The reload drops the check that was running. The board still says the intent is merging.
    await t.reload();
    expect(text(await t.call("blackboard_overview", {}, planner))).toMatch(/\[merging, cycle 1\] Write module A/);
    expect(existsSync(join(repo, "src/a.ts"))).toBe(false);
    await vi.waitFor(() => expect(existsSync(join(repo, "src/a.ts"))).toBe(true), { timeout: 8000 });
    await vi.waitFor(() => expect(t.sends.some((s) => s.threadId === planner && /\(Write module A\) is done/.test(s.input[0]!.text))).toBe(true));
  }, 15_000);

  it("applies patches unchecked when the run turns the merge queue off", async () => {
    const repo = makeRepo();
    const t = await setup({ checkout: repo });
    const planner = await startRun(t, { goals: ["A exists"], smokeCheck: "! grep -rq BROKEN src", mergeGate: false });
    await t.call("blackboard_dispatch", { intents: [{ summary: "Write module A", writes: ["src/a.ts"] }] }, planner);
    const a = "thr_2";
    await t.call("blackboard_begin", {}, a);
    write(t.worktree(a), "src/a.ts", "export const a = BROKEN;\n");
    await t.call("blackboard_record_fact", { facts: [observed("a.ts exports a")] }, a);
    expect(text(await t.call("blackboard_finish_intent", { status: "done", summary: "A written" }, a))).toMatch(/applied to the checkout/);
    expect(existsSync(join(repo, "src/a.ts"))).toBe(true);
    await vi.waitFor(() => expect(t.sends.some((s) => s.threadId === planner && /smoke check[^]*failed[^]*after intent/.test(s.input[0]!.text))).toBe(true));
    expect(text(await t.call("blackboard_overview", {}, planner))).not.toMatch(/Merge queue:/);
  });

  it("leaves a patch the planner held unmerged when it conflicts, and merges it through a resolver", async () => {
    const repo = makeRepo();
    const t = await setup({ checkout: repo });
    const planner = await startRun(t, { goals: ["notes are updated"], checks: "review" });
    await t.call("blackboard_dispatch", { intents: [{ summary: "Edit notes", writes: ["src/main.ts"] }] }, planner);
    const w = "thr_2";
    await t.call("blackboard_begin", {}, w);
    write(t.worktree(w), "notes.txt", "one\nTWO\nthree\n");
    await t.call("blackboard_record_fact", { facts: [observed("line two is uppercase")] }, w);
    expect(text(await t.call("blackboard_finish_intent", { status: "done", summary: "edited", outsideReason: "the notes belong here" }, w))).toMatch(/not applied/);
    const overview = text(await t.call("blackboard_overview", {}, planner));
    expect(overview).toMatch(/unmerged/);
    const id = intentId(overview, "Edit notes");
    // The planner is told once, not again in a digest.
    expect(t.sends.filter((s) => s.threadId === planner)).toHaveLength(1);

    // The same line changes in the checkout before the planner accepts the patch.
    write(repo, "notes.txt", "one\n2\nthree\n");
    const conflict = await t.call("blackboard_integrate", { intentId: id, allowOutside: true }, planner);
    expect(isError(conflict)).toBe(true);
    await t.idle(planner);
    expect(t.sends.at(-1)!.input[0]!.text).toMatch(/unmerged/);

    await t.call("blackboard_dispatch", { intents: [{ summary: "Merge the notes edit", resolves: [id] }] }, planner);
    const r = "thr_3";
    expect(text(await t.call("blackboard_begin", {}, r))).toMatch(/conflict markers|\.rej/);
    write(t.worktree(r), "notes.txt", "one\nTWO (2)\nthree\n");
    for (const leftover of ["notes.txt.rej", "notes.txt.orig"]) {
      if (existsSync(join(t.worktree(r), leftover))) execFileSync("rm", [join(t.worktree(r), leftover)]);
    }
    await t.call("blackboard_record_fact", { facts: [observed("merged both edits")] }, r);
    const done = await t.call("blackboard_finish_intent", { status: "done", summary: "merged" }, r);
    expect(text(done)).toMatch(/applied to the checkout/);
    expect(readFileSync(join(repo, "notes.txt"), "utf8")).toBe("one\nTWO (2)\nthree\n");
    expect(text(await t.call("blackboard_overview", {}, planner))).not.toMatch(/\[unmerged\]/);
  });
});

describe("smoke check", () => {
  it("does not pass the bb server's NODE_ENV to the command", async () => {
    vi.stubEnv("NODE_ENV", "production");
    try {
      const result = await smoke(tmpdir(), 'test -z "$NODE_ENV"');
      expect(result).toMatchObject({ status: "passed", exitCode: 0 });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("says the command timed out even when it wrote to stderr", async () => {
    const result = await smoke(tmpdir(), "echo working >&2; sleep 5", 300);
    expect(result.status).toBe("failed");
    expect(result.tail).toMatch(/working/);
    expect(result.tail).toMatch(/timed out after 300 ms/);
  });
});
