// @vitest-environment jsdom
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { describe, expect, it } from "vitest";
import type { BoardView, NodeView } from "./rpc";

const now = Date.now();
let nextId = 0;

function node(kind: NodeView["kind"], summary: string, extra: Partial<NodeView> = {}): NodeView {
  nextId += 1;
  return { id: nextId, kind, status: "open", summary, detail: null, data: {}, origin: "planner", threadId: null, createdAt: now, updatedAt: now, ...extra };
}

function view(): BoardView {
  nextId = 0;
  const goal = node("goal", "Build under 10s", { status: "met", data: { proof: { reason: "6.2s < 10s", evidence: [9] } } });
  const open = node("goal", "CI stays green");
  const running = node("intent", "Enable incremental builds", { status: "running", threadId: "thr_2", data: { writes: ["src/build"], cycle: 1 } });
  const unmerged = node("intent", "Rewrite the bundler", {
    status: "unmerged",
    threadId: "thr_3",
    data: { files: ["src/build/bundle.ts"], integrationError: "patch does not apply: src/build/bundle.ts" },
  });
  const done = node("intent", "Measure the build", {
    status: "done",
    createdAt: now - 400_000,
    data: {
      report: "Type checking takes 9s.",
      shares: ["package.json"],
      firstStartedAt: now - 396_000,
      mergingAt: now - 96_000,
      finishedAt: now - 75_000,
      integratedAt: now - 75_000,
      gateFailures: 1,
      usage: { total: 48_500, input: 48_000, cached: 0, output: 500 },
    },
  });
  const question = node("question", "May I upgrade TypeScript?", { origin: "intent #3", data: { intentId: 3, audience: "user" } });
  const forPlanner = node("question", "Is the CI config in scope?", { origin: "intent #3", data: { intentId: 3, audience: "planner" } });
  const exhausted = node("intent", "Port the parser", {
    status: "exhausted",
    data: { report: "Half ported.", handover: { nextTask: "Port parseBlock", state: "parseInline is done." } },
  });
  const continuing = node("intent", "Finish porting the parser", { status: "queued", data: { continues: [exhausted.id] } });
  const urgent = node("hint", "The cache step is never reached", { status: "active", origin: "intent #3", data: { intentId: 3, urgent: true } });
  const message = node("message", "Keep the route name GET /v2/items", { status: "sent", origin: "intent #3", data: { fromIntent: 3, toIntent: 4 } });
  const review = node("review", "Cycle 1 review", {
    status: "revise",
    threadId: "thr_4",
    data: {
      cycle: 1,
      feedback: "CI fails on the cache step.",
      checks: [
        { verdict: "pass", kind: "behavior", evidence: "real 6.1s", commands: [{ command: "time pnpm build", exitCode: 0 }] },
        { verdict: "fail", kind: "behavior", evidence: "CI job 12 failed" },
      ],
    },
  });
  const merging = node("intent", "Add the cache step", { status: "merging", threadId: "thr_5", data: { writes: ["ci.yml"], mergingAt: now } });
  const partOne = node("review", "Cycle 2 review, part 1 of 2", { status: "running", threadId: "thr_6", data: { cycle: 2, part: 1, parts: 2, goalIds: [1] } });
  partOne.data.group = partOne.id;
  const partTwo = node("review", "Cycle 2 review, part 2 of 2", {
    status: "complete",
    threadId: "thr_7",
    data: { cycle: 2, part: 2, parts: 2, group: partOne.id, goalIds: [2], feedback: "CI is green.", checks: [{ verdict: "pass", kind: "behavior", evidence: "job 14 passed", commands: [{ command: "gh run view 14", exitCode: 0 }] }] },
  });
  const fact = node("fact", "Type checking takes 9s of 12s", { data: { confidence: "observed", source: "tool_output", intentId: 5 } });
  return {
    role: "worker",
    nodeId: unmerged.id,
    run: {
      id: "r1",
      title: "Make the build faster",
      request: "Make the build faster",
      status: "running",
      summary: null,
      cycle: 2,
      plannerThreadId: "thr_1",
      baselineCommit: "0123456789abcdef",
      context: null,
      todo: [],
      deadlineAt: null,
      createdAt: now - 5 * 60_000,
      finishedAt: null,
      settings: {
        parallel: 3,
        maxIntents: 30,
        workspace: "worktree",
        checks: "once",
        review: true,
        setup: null,
        smokeCheck: "pnpm typecheck",
        workers: [{ provider: "acp-opencode", model: "opencode-go/glm-5.3-flash", reasoningLevel: null }],
        reviewer: { provider: null, model: null, reasoningLevel: null },
        reviewParts: 3,
        mergeGate: true,
      },
    },
    measure: {
      plannerTurns: 4,
      plannerNotices: 2,
      plannerTokens: 120_000,
      workerTokens: 48_500,
      reviewerTokens: 9_000,
      measured: 3,
      started: 4,
      medianQueued: 4_000,
      medianWorked: 300_000,
      medianMerge: 21_000,
      gateFailures: 1,
      syncs: 2,
      gateChecks: 3,
      gateLanded: 5,
      gateBisects: 1,
      stalls: 1,
      backoffs: 2,
      contended: [{ path: "src/index.ts", merges: 2, conflicts: 1, intents: [4, 5] }],
      pausedUntil: null,
    },
    nodes: [goal, open, running, unmerged, done, question, forPlanner, exhausted, continuing, urgent, message, review, merging, partOne, partTwo],
    facts: [fact],
    factCount: 1,
  };
}

async function tab() {
  const app = await loadPluginApp(() => import("./app"));
  const registration = app.tabs.find((t) => t.id === "board");
  expect(registration).toBeDefined();
  return registration!;
}

describe("Board tab", () => {
  it("registers a fixed thread tab", async () => {
    const registration = await tab();
    expect(registration).toMatchObject({ title: "Board", availability: "fixed", context: { kind: "thread" } });
  });

  it("renders the run's sections and highlights the thread's own intent", async () => {
    const registration = await tab();
    const slot = renderSlot(registration as never, { threadId: "thr_3", environment: null } as never, { rpc: { board: () => view() } });
    await slot.findByText("Make the build faster");
    expect(slot.getByText("1 of 2 goals met")).toBeTruthy();
    expect(slot.getByText("6.2s < 10s")).toBeTruthy();
    expect(slot.getByText(/works on the highlighted intent/)).toBeTruthy();
    expect(slot.getByText("Worktrees from 0123456")).toBeTruthy();
    expect(slot.getByText("6 of 30 used, 3 at once")).toBeTruthy();
    // The merge queue, an intent's cost, and the run's measured cost.
    expect(slot.getByText("In the merge queue")).toBeTruthy();
    expect(slot.getByText("Queued 4 s, worked 5 min, merge 21 s, 49k tokens")).toBeTruthy();
    expect(slot.getByText("The smoke check failed on its patch once before the checkout")).toBeTruthy();
    expect(slot.getByText("Shares package.json with other intents")).toBeTruthy();
    expect(slot.getByText("4 turns, 2 messages from the plugin, 120k tokens")).toBeTruthy();
    expect(slot.getByText("49k workers, 9.0k reviewers (3 of 4 threads reported)")).toBeTruthy();
    expect(slot.getByText("Queued 4 s, worked 5 min, merge 21 s")).toBeTruthy();
    expect(slot.getByText("3 checks for 5 patches, 1 failure caught, 2 syncs, 1 batch split")).toBeTruthy();
    expect(slot.getByText("1 stalled worker, 2 pauses of dispatch")).toBeTruthy();
    expect(slot.getByText(/1 conflict, 2 merges/)).toBeTruthy();
    expect(slot.getByText(/Required, one check intent per cycle, up to 3 reviewers/)).toBeTruthy();
    // A split review shows each part with the goals it judges.
    expect(slot.getByText("Cycle 2, part 1 of 2")).toBeTruthy();
    expect(slot.getByText("Judges goals #1")).toBeTruthy();
    expect(slot.getByText("job 14 passed").parentElement!.textContent).toContain("CI stays green");
    expect(slot.getByText("glm-5.3-flash (acp-opencode)")).toBeTruthy();
    expect(slot.getByText("Planner's provider default")).toBeTruthy();
    expect(slot.getByText("Enable incremental builds")).toBeTruthy();
    // Errors from the server are capitalized for display.
    expect(slot.getByText("Patch does not apply: src/build/bundle.ts")).toBeTruthy();
    expect(slot.getByText("May I upgrade TypeScript?")).toBeTruthy();
    // A question names who answers it.
    expect(slot.getByText("Answer it in the planner thread.")).toBeTruthy();
    expect(slot.getByText("The planner answers this one.")).toBeTruthy();
    expect(slot.getByText("Handover, next task: Port parseBlock")).toBeTruthy();
    expect(slot.getByText("Continues #8")).toBeTruthy();
    expect(slot.getByText("Intent #3, urgent")).toBeTruthy();
    expect(slot.getByText("Keep the route name GET /v2/items")).toBeTruthy();
    expect(slot.getByText("Intent #3 to #4")).toBeTruthy();
    expect(slot.getByText("CI fails on the cache step.")).toBeTruthy();
    // Only the newest review shows its checks.
    expect(slot.getByText(/gh run view 14 → 0/)).toBeTruthy();
    expect(slot.queryByText(/time pnpm build → 0/)).toBeNull();
    expect(slot.getByText("Type checking takes 9s of 12s")).toBeTruthy();
    expect(slot.getByText("Intent #5")).toBeTruthy();
    expect(slot.inspection.rpcCalls[0]).toMatchObject({ method: "board", input: { threadId: "thr_3" } });

    // Live intents sort before unmerged and done ones; the thread's own intent is highlighted.
    const rows = [...slot.container.querySelectorAll("li")].map((li) => li.textContent ?? "");
    const order = ["Enable incremental builds", "Rewrite the bundler", "Measure the build"].map((t) => rows.findIndex((r) => r.startsWith(t)));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(slot.getByText("Rewrite the bundler").closest("button")!.className).toContain("bg-accent");

    slot.getByText("Rewrite the bundler").closest("button")!.click();
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ threadId: "thr_3" });
    slot.getByText("Open planner").click();
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ threadId: "thr_1" });
  });

  it("says when the thread is not part of a run", async () => {
    const registration = await tab();
    const slot = renderSlot(registration as never, { threadId: "thr_9", environment: null } as never, { rpc: { board: () => null } });
    await slot.findByText("This thread is not part of a Blackboard run.");
  });
});
