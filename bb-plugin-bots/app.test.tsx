// @vitest-environment jsdom
import type { MarkdownProps, PluginProvidersState } from "@get-bb/plugin-sdk/app";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, waitFor } from "@testing-library/react";
import { editOutline, editorView, emptyOutline, type OutlineEdit } from "./outline";
import type { BoardView, NodeView, Room } from "./rpc";

const markdown = vi.hoisted(() => vi.fn<(props: MarkdownProps) => void>());
vi.mock(import("@get-bb/plugin-sdk/app"), async importOriginal => {
  const sdk = await importOriginal();
  return { ...sdk, Markdown(props: MarkdownProps) {
    markdown(props);
    return <sdk.Markdown {...props}/>;
  } };
});

const now = Date.now();
let nextId = 0;

function node(kind: NodeView["kind"], summary: string, extra: Partial<NodeView> = {}): NodeView {
  nextId += 1;
  return { id: nextId, kind, status: "open", summary, detail: null, data: {}, origin: "bot", threadId: null, createdAt: now, updatedAt: now, ...extra };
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
  const forBot = node("question", "Is the CI config in scope?", { origin: "intent #3", data: { intentId: 3, audience: "bot" } });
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
      botId: "c1",
      id: "r1",
      title: "Make the build faster",
      request: "Make the build faster",
      status: "running",
      summary: null,
      cycle: 2,
      botThreadId: "thr_1",
      baselineCommit: "0123456789abcdef",
      context: null,
      todo: [],
      deadlineAt: null,
      createdAt: now - 5 * 60_000,
      finishedAt: null,
      settings: {
        parallel: 3,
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
      botTurns: 4,
      botNotices: 2,
      botTokens: 120_000,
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
    nodes: [goal, open, running, unmerged, done, question, forBot, exhausted, continuing, urgent, message, review, merging, partOne, partTwo],
    facts: [fact],
    factCount: 1,
  };
}

describe("Outline drawer", () => {
  it("does not add a BB thread tab", async () => {
    const app = await loadPluginApp(() => import("./app"));
    expect(app.tabs).toHaveLength(0);
  });

  it("keeps crew details and thread links under the outline", async () => {
    const slot = await page("c1", { room: () => ({ ...conversation(), board: view() }) });
    fireEvent.click(await slot.findByLabelText("Outline"));
    fireEvent.click(slot.getByText("Crew details"));
    expect(slot.getByRole("heading", { name: "Make the build faster" })).toBeTruthy();
    expect(slot.getByText("1 of 2 goals met")).toBeTruthy();
    expect(slot.getByText("6.2s < 10s")).toBeTruthy();
    expect(slot.getByText(/works on the highlighted intent/)).toBeTruthy();
    expect(slot.getByText("Worktrees from 0123456")).toBeTruthy();
    expect(slot.getByText("6 total, up to 3 workers at once")).toBeTruthy();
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
    expect(slot.getByText("Bot's provider default")).toBeTruthy();
    expect(slot.getByText("Enable incremental builds")).toBeTruthy();
    // Errors from the server are capitalized for display.
    expect(slot.getByText("Patch does not apply: src/build/bundle.ts")).toBeTruthy();
    expect(slot.getByText("May I upgrade TypeScript?")).toBeTruthy();
    // A question names who answers it.
    expect(slot.getByText("Answer in Bots.")).toBeTruthy();
    expect(slot.getByText("The bot answers this one.")).toBeTruthy();
    expect(slot.getByText("Handover, next step: Port parseBlock")).toBeTruthy();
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
    expect(slot.inspection.rpcCalls[0]).toMatchObject({ method: "room", input: { botId: "c1" } });

    // Live intents sort before unmerged and done ones; the thread's own intent is highlighted.
    const rows = [...slot.container.querySelectorAll("li")].map((li) => li.textContent ?? "");
    const order = ["Enable incremental builds", "Rewrite the bundler", "Measure the build"].map((t) => rows.findIndex((r) => r.startsWith(t)));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(slot.getByText("Rewrite the bundler").closest("button")!.className).toContain("bg-accent");

    slot.getByText("Rewrite the bundler").closest("button")!.click();
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ threadId: "thr_3" });
    slot.getByText("Open bot").click();
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ threadId: "thr_1" });
    slot.lifecycle.unmount();
  });

});

function conversation(): Room {
  const board = view();
  board.nodes = [
    node("intent", "Check build", {id: 5, data:{name:"Build Engineer"}, threadId:"thr_2", status:"running"}),
  ];
  board.role = "bot";
  board.nodeId = null;
  return {
    earlierDecisions: [], outline: { version: 0, items: [], pending: [] }, board, name: "Release Engineer", instructions: "", bot: { provider:"codex", model:"gpt-6.3-astra", reasoningLevel:"low" },
    projectId: "proj_1", environmentId: "env_1", permissionMode: "auto", allowCommit: false, archivedAt: null, checkout: "/tmp/demo",
    workersFollow:true, reviewerFollows:true,
    timeline: {first:{text:board.run.request, at:board.run.createdAt}, before:null, items:[...board.nodes, node("post", "Fixed in the patch", {id: 40, threadId:"thr_1", origin:"bot", data: {versions: ["Checking the patch"]}})]},
    threads: [{id:"thr_1", status:"active", pending:false}, {id:"thr_2",status:"active",pending:true}],
  };
}
type Provider = PluginProvidersState["providers"][number];
function provider(id: string, permissionModes: Provider["capabilities"]["permissionModes"]) {
  return { id, capabilities: { permissionModes } } as Provider;
}

const page = async (subPath: string, rpc: Record<string,(input: unknown) => unknown>) => {
  const app = await loadPluginApp(() => import("./app"));
  const nav = app.navPanels.find(p => p.path === "chat")!;
  expect(nav).toMatchObject({ title: "Bots", experimental_hideFromNavigation: true });
  return renderSlot(nav, {subPath}, {rpc, providers: { providers: [
    provider("codex", ["auto", "accept-edits", "full"]),
    provider("acp-freehand", ["accept-edits", "full"]),
    provider("limited", ["accept-edits"]),
  ] }});
};

describe("bot conversations", () => {
  beforeEach(() => { localStorage.clear(); });

  it("offers to organize an empty outline using the existing conversation", async () => {
    const say = vi.fn().mockResolvedValue({ id: 42 });
    const slot = await page("c1", { room: conversation, say });
    try {
      fireEvent.click(await slot.findByLabelText("Outline"));
      expect(say).not.toHaveBeenCalled();
      fireEvent.click(slot.getByText("Organize from chat"));
      await slot.findByText("Asked Release Engineer to organize the outline.");
      expect(say.mock.calls[0][0]).toMatchObject({ botId: "c1", request: {
        mode: "queue-if-active", input: [{ text: "Organize the outline from our chat." }],
      } });
    } finally { slot.lifecycle.unmount(); }
  });

  it("nests, searches, zooms and sends saved topics without waking the bot while editing", async () => {
    const state = conversation();
    let outline = emptyOutline();
    const say = vi.fn().mockResolvedValue({ id: 42 });
    const slot = await page("c1", { room: () => state, say, editOutline: input => {
      const { edit, version } = input as { edit: OutlineEdit; version: number };
      expect(version).toBe(outline.version);
      outline = editOutline(outline, edit, "user");
      return editorView(outline);
    } });
    try {
      fireEvent.click(await slot.findByLabelText("Outline"));
      const field = () => slot.getByLabelText("Topic text");
      fireEvent.click(slot.getByText("Add topic"));
      fireEvent.change(field(), { target: { value: "Startup" } });
      fireEvent.keyDown(field(), { key: "Enter" });
      await slot.findByText("Startup");
      fireEvent.keyDown(field(), { key: "Tab" });
      fireEvent.change(field(), { target: { value: "Cold boot" } });
      fireEvent.click(slot.getByText("Save"));
      await slot.findByText("Cold boot");
      expect(outline.draft?.[1].parent).toBe(1);
      expect(say).not.toHaveBeenCalled();
      fireEvent.click(slot.getByLabelText("Collapse topic"));
      expect(slot.queryByText("Cold boot")).toBeNull();
      fireEvent.change(slot.getByLabelText("Search outline"), { target: { value: "boot" } });
      expect(slot.getByText("Startup")).toBeTruthy();
      fireEvent.click(slot.getByLabelText("Zoom into Cold boot"));
      expect(slot.getByText("All topics")).toBeTruthy();
      fireEvent.click(slot.getByText("Send changes"));
      await waitFor(() => expect(say).toHaveBeenCalledTimes(1));
      expect(say.mock.calls[0][0]).toMatchObject({ botId: "c1", outlineVersion: 2, request: { mode: "queue-if-active", input: [{ text: "Share these outline changes and flag any remaining open questions." }] } });
      await waitFor(() => expect(slot.queryByText("Send changes")).toBeNull());
    } finally { slot.lifecycle.unmount(); }
  });

  it("answers an attached decision from its topic and keeps archived outlines read-only", async () => {
    const state = conversation();
    state.outline = editorView(editOutline(emptyOutline(), { op: "add", parent: null, text: "Packaging" }, "bot"));
    state.earlierDecisions.push(node("question", "Which runtime?", { status: "answered",
      data: { audience: "user", topicId: 1, answerPostId: 12, answer: "Node 26" } }));
    state.board.nodes.push(node("question", "Use npm?", { id: 17, data: { audience: "user", revision: 4, topicId: 1 } }));
    const answer = vi.fn().mockResolvedValue({ sent: [17], errors: [] });
    const slot = await page("c1", { room: () => state, answer });
    try {
      fireEvent.click(await slot.findByLabelText("Outline"));
      expect(slot.getByText("Node 26").closest("li")?.textContent).toContain("Packaging");
      fireEvent.click(slot.getByRole("button", { name: "Use npm?" }));
      const field = slot.getByLabelText("Custom answer");
      expect(field.closest("li")?.textContent).toContain("Packaging");
      fireEvent.change(field, { target: { value: "Yes" } });
      fireEvent.click(slot.getByText("Send answer"));
      await waitFor(() => expect(answer).toHaveBeenCalled());
      expect(answer.mock.calls[0][0]).toEqual({ runId: "r1", answers: [{ questionId: 17, revision: 4, answer: "Yes" }] });
    } finally { slot.lifecycle.unmount(); }
    const archived = await page("c1", { room: () => ({ ...state, archivedAt: now }) });
    try {
      await archived.findByRole("complementary", { name: "Outline" });
      expect(archived.getByText("Packaging").hasAttribute("disabled")).toBe(true);
      expect(archived.queryByText("Add topic")).toBeNull();
    } finally { archived.lifecycle.unmount(); }
  });

  it("launches only when setup is submitted, with no undefined fields in the BB request", async () => {
    const launch = vi.fn().mockResolvedValue({ botId:"c1", runId:"r1", threadId:"thr_1" });
    const slot = await page("new", {
      defaults: () => ({draft:null, hostId:"host_1",providerId:"codex",parallel:3,reviewers:3}),
      launch,
    });
    await slot.findByText("New bot");
    expect(slot.inspection.rpcCalls[0]?.input).toStrictEqual({});
    fireEvent.change(slot.getByPlaceholderText("e.g. Release Engineer"),{target:{value:"Release Engineer"}});
    fireEvent.click(slot.getByLabelText("Decrease crew cap"));
    expect(slot.getByLabelText("Crew cap").textContent).toBe("2");
    expect(slot.getByLabelText("Reviewers").textContent).toBe("2");
    fireEvent.change(slot.getByTestId("bb-new-thread-composer-input"),{target:{value:"Fix the build"}});
    expect(launch).not.toHaveBeenCalled();
    fireEvent.click(slot.getByTestId("bb-new-thread-composer-submit"));
    await waitFor(() => expect(launch).toHaveBeenCalledTimes(1));
    const payload = launch.mock.calls[0]![0];
    expect(payload).toStrictEqual(JSON.parse(JSON.stringify(payload)));
    expect(payload).toMatchObject({settings:{ name:"Release Engineer", parallel:2, reviewers:2, allowCommit:false },
      composer:{environment:{type:"host",hostId:"host_1"}, input:[{text:"Fix the build"}]}});
    await waitFor(() => expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({path:"chat",options:{subPath:"c1",replace:true}}));
    slot.lifecycle.unmount();
  });

  it("passes inline-vis to BB only in assistant messages with their original thread", async () => {
    const state = conversation();
    const threadId = "thr_old";
    const fence = '```inline-vis\n<div>Score</div>\n```';
    const workspace = '::inline-vis{file="demo.html"}';
    const storage = '::inline-vis{source="thread-storage" file="reports/result.html"}';
    const mixed = ['![shot](shot.png)', workspace, '```text\n' + storage + '\n```'].join('\n\n');
    const summary = storage + '\n\n::inline-vis{source="workspace" file="notes.md"}';
    Object.assign(state.board.run, { summary, finishedAt: now + 1 });
    state.timeline.items.push(
      node("post", fence, { threadId, id: 41 }),
      node("post", mixed, { threadId, id: 42 }),
      node("post", workspace, { threadId, id: 43, origin: "user" }),
      node("post", storage, { id: 44 }),
    );
    markdown.mockClear();
    const app = await loadPluginApp(() => import("./app"));
    const slot = renderSlot(app.navPanels.find(p => p.path === "chat")!, { subPath: "c1" }, {
      rpc: { room: () => state }, sdk: { threads: { storageLocation: async () => ({ hostId: "host_1", storageRootPath: "/storage" }) } },
    });
    try {
      const context = (id: string, source = threadId) => ({ id, threadId: source, turnId: null, projectId: null });
      await waitFor(() => expect(markdown.mock.calls.map(([props]) => props)).toEqual(expect.arrayContaining([
        { content: fence, experimental_message: context("bots-post-41") },
        { content: mixed, experimental_message: context("bots-post-42"), experimental_document: expect.objectContaining({ rootPath: "/storage" }) },
        { content: summary, experimental_message: context("bots-summary-r1", "thr_1") },
        { content: workspace, experimental_message: undefined },
        { content: storage, experimental_message: undefined },
      ])));
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("renders chat images in opening and follow-up bubbles after reopening", async () => {
    const state = conversation();
    state.timeline.first!.text = "Look\n[Image]\n[Image]";
    state.timeline.items.push(node("post", "[Image]", { id: 41, origin: "user" }));
    const url = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const read = vi.fn().mockResolvedValue({ mimeType: "image/png", bytes: new Uint8Array([1]) });
    const app = await loadPluginApp(() => import("./app"));
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: () => "blob:preview", revokeObjectURL }));
    try {
      for (let i = 0; i < 2; i++) {
        const slot = renderSlot(app.navPanels.find(p => p.path === "chat")!, { subPath: "c1" }, {
          rpc: { room: () => state, chatImages: input =>
            (input as { postId: number }).postId === 0 ? [{ text: "Look" }, { url }, { path: "sample.png" }] : [{ url }] },
          sdk: { projects: { attachments: { read } } },
        });
        try {
          await waitFor(() => expect(slot.getAllByAltText("Attached image").map(img => img.getAttribute("src")))
            .toEqual([url, "blob:preview", url]));
          expect(read).toHaveBeenCalledWith(expect.objectContaining({ projectId: "proj_1", path: "sample.png" }));
          expect(slot.getByText("Look")).toBeTruthy();
          expect(slot.queryByText(/\[Image\]/)).toBeNull();
        } finally { slot.lifecycle.unmount(); }
      }
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:preview");
    } finally { vi.unstubAllGlobals(); }
  });

  it("routes Game Dev image pairs to a completed worker and previews only previously viewed temporary links", async () => {
    const state = conversation();
    const threadId = "thr_ueh93bii5a";
    const storage = `/Users/tripp/.bb/thread-storage/${threadId}`;
    const root = "/Users/tripp/.bb/plugins/environment-git-worktree/host-data/worktrees/thr_ahtpgcvwx9-1/games";
    const assets = `${root}/stormfall/assets`;
    state.board.nodes.push(node("intent", "Generate textures", {
      status: "done", threadId: "thr_ahtpgcvwx9", data: { begun: true, worktreePath: root },
    }));
    const first = `Simulation tests run without a window. I’ve also required hidden rendering for screenshot tests and started adding a reusable capture command.\n\nThe first two Seedream assets are ready.\n\n**Boss**\n\n![Stormfall boss](${assets}/boss.png)\n\n**Arena background**\n\n![Stormfall sky](${assets}/sky.png)`;
    const second = `The player and platform textures are ready. I’m checking their transparent edges before showing them in gameplay.\n\n**Player**\n\n![Stormfall player](${assets}/hero.png)\n\n**Platform**\n\n![Stormfall platform](${assets}/platform.png)`;
    const preview = "I’ve embedded the [four-asset preview](/private/tmp/stormfall-art.jpg) directly in chat.";
    const outside = `![outside](${root}-other/secret.png)\n\n![temporary](/private/tmp/stormfall-art.jpg)`;
    const local = "![screenshot](shot.png)";
    const worker = `![player](<${assets}/hero.png>)`;
    for (const [i, summary] of [first, second, preview, outside, "[other](/private/tmp/other.png)", `${worker}\n\n${local}`].entries()) {
      state.timeline.items.push(node("post", summary, { threadId, id: 41 + i, imageRoots: [root] }));
    }
    const checkout = "/Users/tripp/projects/games";
    const recoveredImages = ["boss", "sky", "hero", "platform"].map(name => ({
      source: `${assets}/${name}.png`, root: checkout, path: `${checkout}/stormfall/assets/${name}.png`,
    }));
    for (const [index, summary] of [first, second].entries()) {
      state.timeline.items.push(node("post", summary, { threadId, id: [603, 610][index]!, imageRoots: [root], recoveredImages }));
    }
    const storageLocation = vi.fn().mockResolvedValue({ hostId: "host_1", storageRootPath: storage });
    const list = vi.fn().mockResolvedValue([
      { createdAt: now - 1, type: "item/completed", data: { item: { type: "imageView", path: "/private/tmp/stormfall-art.jpg" } } },
    ]).mockResolvedValueOnce([
      ...Array.from({length: 100}, (_, i) => ({ seq: 200 - i, createdAt: now + 1,
        data: { item: { type: "imageView", path: "/private/tmp/stormfall-art.jpg" } } })),


    ]);
    markdown.mockClear();
    const app = await loadPluginApp(() => import("./app"));
    const slot = renderSlot(app.navPanels.find(p => p.path === "chat")!, { subPath: "c1" }, {
      rpc: { room: () => state }, sdk: { threads: { storageLocation, events: { list } } },
    });
    try {
      const routed = (content: string, rootPath: string) => expect.objectContaining({
        content, experimental_document: {
          threadId: null, rootPath, target: { kind: "host", hostId: "host_1", path: `${rootPath}/message.md` },
        },
      });
      await waitFor(() => expect(markdown.mock.calls.map(([props]) => props)).toEqual(expect.arrayContaining([
        ...recoveredImages.map(({ path }, i) => routed(`![Stormfall ${["boss", "sky", "player", "platform"][i]}](<${path}>)`, checkout)),
        routed(first, root), routed(second, root), routed(outside, storage), expect.objectContaining({ content: preview }),
        routed("![Image preview](/private/tmp/stormfall-art.jpg)", "/private/tmp"),
        routed(worker, root), routed(`\n\n${local}`, storage),
      ])));
      expect(list).toHaveBeenCalledWith({ threadId, beforeSeq: 101, types: ["item/completed"], order: "desc", limit: "100" });
      expect(storageLocation).toHaveBeenCalledTimes(7);
      expect(markdown.mock.calls.some(([p]) => p.experimental_document?.rootPath === "/private/tmp" &&
        p.content !== "![Image preview](/private/tmp/stormfall-art.jpg)")).toBe(false);
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("isolates the Video Editor preview from links and unrelated storage", async () => {
    const state = conversation();
    const threadId = "thr_xmc9an9nf5";
    const worker = "thr_245vvi899y";
    const root = (id: string) => `/Users/tripp/.bb/thread-storage/${id}`;
    const content = "Two reusable animated scenes are ready. The first demonstrates edge detection with a sliding filter. The second shows how a moving average smooths a noisy signal.\n\n![Rendered animation previews](/Users/tripp/.bb/thread-storage/thr_245vvi899y/scenes-full.png)\n\n[Scene guide](docs/scenes.md) · [Rust example](examples/scenes/video.rs)\n\nAll 21 Rust tests passed, and the existing 18-shot demo still renders. The tracking tutorial is still in progress.";
    const final = "New videos now use **fully compiled, per-video Rust code** with fframes 1.5.0. You can use shared kit scenes, write custom animations from scratch, or combine both in the same video.\n\n```sh\nscripts/vid new my-video\nscripts/vid review my-video\nscripts/vid export my-video\n```\n\nEdit `projects/my-video/video.rs`. Recompilation happens automatically.\n\n### New scenes\n\nThe shared kit now includes animated edge detection and signal smoothing demonstrations.\n\n![Rendered scene previews](/Users/tripp/.bb/thread-storage/thr_245vvi899y/scenes-full.png)\n\n### Documentation and examples\n\n- [Getting started with Rust videos](README.md)\n- [Detailed animation tutorial based on ff-tracking](docs/tracking.md)\n- [Reusable scene guide](docs/scenes.md)\n- [Watch the tracking example](/Users/tripp/.bb/thread-storage/thr_fb5qvqwkmr/tracking-study.mp4)\n\n**Verification passed.** All 21 Rust tests, nine Python tests, the existing 18-shot demo, and independent review passed. Existing JSON projects remain compatible. A nonblocking macOS QTKit linker warning remains.\n\nChanges are uncommitted.";
    const later = `Here are the new **edge detection** and **signal smoothing** animations, sampled at four points each.

![New animated kit scenes](/Users/tripp/.bb/thread-storage/thr_245vvi899y/scenes-full.png)

And here's the [binary search tracking animation](/Users/tripp/.bb/thread-storage/thr_fb5qvqwkmr/tracking-study.mp4).

I'm rendering all four new animations into one interactive player now.`;
    const example = ["~~~~md", content.split("\n\n")[1], "~~~", "~~~~", "```md", content.split("\n\n")[1]].join("\n");
    const unrelated = `![other](${root("thr_other")}/shot.png)`;
    state.timeline.items.push(node("post", content, { threadId, id: 1018, imageWorkerIds: [worker] }),
      node("post", unrelated, { threadId, id: 1019 }),
      node("post", final, { threadId, id: 1020, data: { final: true }, imageWorkerIds: [worker] }),
      node("post", later, { threadId, id: 1130, imageWorkerIds: [worker] }),
      node("post", example, { threadId, id: 1021, imageWorkerIds: [worker] }));
    const storageLocation = vi.fn(async ({ threadId }) => ({ hostId: "host_1", storageRootPath: root(threadId) }));
    markdown.mockClear();
    const app = await loadPluginApp(() => import("./app"));
    const slot = renderSlot(app.navPanels.find(p => p.path === "chat")!, { subPath: "c1" }, {
      rpc: { room: () => state }, sdk: { threads: { storageLocation } },
    });
    try {
      const routed = (content: string, id: string) => expect.objectContaining({
        content, experimental_document: expect.objectContaining({ rootPath: root(id) }),
      });
      await waitFor(() => expect(markdown.mock.calls.map(([props]) => props)).toEqual(expect.arrayContaining([
        routed(example, threadId),
        routed(later.split("\n\n")[1]!, worker),
        routed(later.slice(later.indexOf("\n\nAnd here")), threadId),
        routed(final.slice(0, final.indexOf("![")), threadId),
        routed(final.split("\n\n")[5]!, worker),
        routed(final.slice(final.indexOf("\n\n### Documentation")), threadId),
        routed(content.split("\n\n")[1]!, worker), routed(unrelated, threadId),
        routed(content.slice(content.indexOf("\n\n[Scene guide]")), threadId),
      ])));
      expect(storageLocation).not.toHaveBeenCalledWith({ threadId: "thr_other" });
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("routes saved screenshots through the posting thread's storage after a thread switch", async () => {
    const state = conversation();
    const threadId = "thr_peadyb7e7y";
    const root = `/Users/tripp/.bb/thread-storage/${threadId}`;
    const content = `![Updated Bots sidebar with larger unread indicator](<${root}/sidebar.png>)`;
    state.timeline.items.push(node("post", content, { threadId, id: 41 }));
    const storageLocation = vi.fn().mockResolvedValue({ hostId: "host_1", storageRootPath: root });
    // The SDK test renderer prints the source. Inspect the routing props it receives.
    markdown.mockClear();
    const app = await loadPluginApp(() => import("./app"));
    const slot = renderSlot(app.navPanels.find(p => p.path === "chat")!, {subPath:"c1"}, {
      rpc: { room: () => state }, sdk: { threads: { storageLocation } },
    });
    try {
      await slot.findByText(content);
      await waitFor(() => expect(markdown.mock.calls.map(([props]) => props)).toContainEqual({
        content, experimental_message: { id: "bots-post-41", threadId, turnId: null, projectId: null },
        experimental_document: {
          threadId: null, rootPath: root, target: { kind: "host", hostId: "host_1", path: `${root}/message.md` },
        },
      }));
      expect(storageLocation).toHaveBeenCalledExactlyOnceWith({ threadId });
      expect(slot.getByText("Fixed in the patch")).toBeTruthy();
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it.each(["accept-edits", "full"])("requires a supported choice when switching to FreeHand with %s", async permissionMode => {
    const configure = vi.fn().mockResolvedValue({ runId: "r1", botId: "c1", threadId: "thr_new" });
    const slot = await page("c1", { room: conversation, configure });
    fireEvent.click(await slot.findByLabelText("Settings"));
    const select = slot.getByLabelText("Permission mode") as HTMLSelectElement;
    expect(select.value).toBe("auto");
    fireEvent.change(slot.getByLabelText("Provider ID"), { target: { value: "acp-freehand" } });
    fireEvent.change(slot.getByLabelText("Model"), { target: { value: "freehand-model" } });
    fireEvent.click(slot.getByText("Apply execution selection"));
    expect(select.value).toBe("");
    expect([...select.options].map(o => o.value)).toEqual(["", "accept-edits", "full"]);
    fireEvent.click(slot.getByText("Save and switch"));
    expect(configure).not.toHaveBeenCalled();
    fireEvent.change(select, { target: { value: permissionMode } });
    fireEvent.click(slot.getByText("Save and switch"));
    await waitFor(() => expect(configure).toHaveBeenCalledWith({ runId: "r1", changes: {
      bot: { provider: "acp-freehand", model: "freehand-model", reasoningLevel: "low" }, permissionMode,
    } }));
    slot.lifecycle.unmount();
  });

  it("keeps a compatible mode and filters out permissions unsupported by the reviewer", async () => {
    const state = conversation();
    state.permissionMode = "accept-edits";
    state.reviewerFollows = false;
    state.board.run.settings.reviewer = { provider: "limited", model: "review", reasoningLevel: null };
    const configure = vi.fn().mockResolvedValue({ runId: "r1", botId: "c1", threadId: "thr_new" });
    const slot = await page("c1", { room: () => state, configure });
    fireEvent.click(await slot.findByLabelText("Settings"));
    fireEvent.change(slot.getAllByLabelText("Provider ID")[0]!, { target: { value: "acp-freehand" } });
    fireEvent.click(slot.getAllByText("Apply execution selection")[0]!);
    const select = slot.getByLabelText("Permission mode") as HTMLSelectElement;
    expect(select.value).toBe("accept-edits");
    expect([...select.options].map(o => o.value)).toEqual(["accept-edits"]);
    fireEvent.click(slot.getByText("Save and switch"));
    await waitFor(() => expect(configure).toHaveBeenCalled());
    expect(configure.mock.calls[0]![0].changes).not.toHaveProperty("permissionMode");
    slot.lifecycle.unmount();
  });

  it("retains an explicit downgrade when the bot provider changes", async () => {
    const state = conversation();
    state.permissionMode = "full";
    const slot = await page("c1", { room: () => state });
    fireEvent.click(await slot.findByLabelText("Settings"));
    const select = slot.getByLabelText("Permission mode") as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "accept-edits" } });
    fireEvent.change(slot.getByLabelText("Provider ID"), { target: { value: "acp-freehand" } });
    fireEvent.click(slot.getByText("Apply execution selection"));
    expect(select.value).toBe("accept-edits");
    slot.lifecycle.unmount();
  });

  it("switches threads for a permission change alone", async () => {
    const configure = vi.fn().mockResolvedValue({ runId: "r1", botId: "c1", threadId: "thr_new" });
    const slot = await page("c1", { room: conversation, configure });
    fireEvent.click(await slot.findByLabelText("Settings"));
    fireEvent.change(slot.getByLabelText("Permission mode"), { target: { value: "accept-edits" } });
    fireEvent.click(slot.getByText("Save and switch"));
    await waitFor(() => expect(configure).toHaveBeenCalledWith({ runId: "r1", changes: { permissionMode: "accept-edits" } }));
    slot.lifecycle.unmount();
  });

  it("quotes the lead and routes the reply and a settings edit to the active bot", async () => {
    const state = conversation();
    const say = vi.fn().mockResolvedValue({id:41});
    const configure = vi.fn().mockResolvedValue({runId:"r1", botId:"c1",threadId:"thr_new"});
    const slot = await page("c1", {room:()=>state, say, configure});
    await slot.findByText("Fixed in the patch");
    expect(slot.inspection.rpcCalls[0]?.input).toStrictEqual({botId:"c1"});
    fireEvent.click(slot.getByText(/Open pending request in BB/));
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({threadId:"thr_2"});
    fireEvent.click(slot.getByText("Edited"));
    expect(slot.getByText("Checking the patch")).toBeTruthy();
    fireEvent.click(slot.getByLabelText("Reply with quote"));
    fireEvent.change(slot.getByTestId("bb-follow-up-composer-input"),{target:{value:"Run the test"}});
    fireEvent.click(slot.getByText("Steer"));
    await waitFor(()=>expect(say).toHaveBeenCalled());
    expect(say.mock.calls[0]![0]).toMatchObject({botId:"c1",replyTo:40,request:{mode:"steer-if-active",input:[{text:"Run the test"}]}});
    fireEvent.click(slot.getByLabelText("Settings"));
    fireEvent.change(slot.getByLabelText("Model"),{target:{value:"different-model"}});
    fireEvent.click(slot.getByText("Apply execution selection"));
    fireEvent.click(slot.getByText("Save and switch"));
    await waitFor(()=>expect(configure).toHaveBeenCalled());
    expect(configure.mock.calls[0]![0]).toEqual({runId:"r1",changes:{bot:{provider:"codex",model:"different-model",reasoningLevel:"low"}}});
    slot.lifecycle.unmount();
  });

  it("lets the user type normally while the bot waits for a decision", async () => {
    const state = conversation();
    const q = node("question", "Which shortcut?", {id: 51, data:{audience:"user",title:"Shortcut",revision:2}});
    state.board.nodes.push(q);
    state.timeline.items.push(q);
    const say = vi.fn().mockResolvedValue({id:52});
    const slot = await page("c1",{room:()=>state,say});
    await slot.findByText("Which shortcut?");
    const input = slot.getByTestId("bb-follow-up-composer-input");
    fireEvent.change(input,{target:{value:"Use Cmd+1"}});
    fireEvent.click(slot.getByTestId("bb-follow-up-composer-submit"));
    await waitFor(() => expect(say).toHaveBeenCalledTimes(1));
    expect(say.mock.calls[0]![0]).toMatchObject({botId:"c1",seenQuestions:{51:2},request:{input:[{text:"Use Cmd+1"}]}});
    slot.lifecycle.unmount();
  });

  it.each(["running", "complete"] as const)("keeps drafts across reloads and sends selected answers together when the run is %s", async status => {
    const state = conversation();
    state.board.run.status = status;
    if (status === "complete") {
      state.board.nodes = [];
      state.threads = [{id:"thr_1",status:"idle",pending:false}];
    }
    const q = (id: number, title: string) => node("question", title, {id, data:{
      audience:"user", title, choices:[{label:"First"},{label:"Second"}], revision:1,
    }});
    const one = q(100, "Package name");
    const two = q(101, "Export name");
    state.board.nodes.push(one,two);
    state.timeline.items.push(one,two);
    const answer = vi.fn().mockResolvedValue({sent:[100,101],errors:[]});
    const load = async () => {
      const slot = await page("c1",{room:()=>state,answer});
      const needs = await slot.findByText(/Needs you · 2/);
      expect(slot.getByTestId("bb-follow-up-composer-input")).toBeTruthy();
      fireEvent.click(needs);
      await slot.findByText("Save & next");
      return slot;
    };
    const slot = await load();
    fireEvent.click(slot.getByText("First"));
    fireEvent.click(slot.getByText("Save & next"));
    fireEvent.change(slot.getByLabelText("Custom answer"), {target:{value:"custom"}});
    expect(slot.getByText("Send 2 answers")).toBeTruthy();
    slot.lifecycle.unmount();
    one.data.revision = 2;
    const reopened = await load();
    expect(reopened.getByText("Send 1 answer")).toBeTruthy();
    fireEvent.click(reopened.getByText("Second"));
    fireEvent.click(reopened.getByText("Send 2 answers"));
    await waitFor(()=>expect(answer).toHaveBeenCalled());
    expect(answer.mock.calls[0]![0]).toEqual({runId:"r1",answers:[
      {questionId:100,revision:2,answer:"Second"}, {questionId:101,revision:1,answer:"custom"},
    ]});
    reopened.lifecycle.unmount();
  });

  it("keeps one composer after review, with the commit choice only in settings", async () => {
    const state = conversation();
    state.board.run.status = "complete";
    state.threads = [{id:"thr_1",status:"idle",pending:false}];
    const say = vi.fn().mockResolvedValue({id:41});
    const configure = vi.fn().mockResolvedValue({runId:"r1",botId:"c1",threadId:"thr_1"});
    const slot = await page("c1", {room:()=>state,say,configure});
    const composer = await slot.findByTestId("bb-follow-up-composer-input");
    expect(slot.container.textContent).not.toMatch(/task complete|new task|allow commits|task history/i);
    expect(slot.queryByRole("button", {name:"Message"})).toBeNull();
    expect(slot.queryByLabelText("Crew")).toBeNull();
    fireEvent.change(composer,{target:{value:"Try again"}});
    fireEvent.click(slot.getByTestId("bb-follow-up-composer-submit"));
    await waitFor(()=>expect(say).toHaveBeenCalledTimes(1));
    expect(say.mock.calls[0]![0]).toMatchObject({botId:"c1",request:{input:[{text:"Try again"}]}});
    expect(slot.inspection.navigateCalls).toHaveLength(0);
    fireEvent.click(slot.getByLabelText("Settings"));
    fireEvent.click(slot.getByLabelText("Allow commits after review"));
    fireEvent.click(slot.getByText("Save settings"));
    await waitFor(()=>expect(configure).toHaveBeenCalledWith({runId:"r1",changes:{allowCommit:true}}));
    slot.lifecycle.unmount();
  });

  it("follows delayed layout and a reopened panel but respects scrollback", async () => {
    let resize!: () => void;
    vi.stubGlobal("ResizeObserver", class {
      constructor(private callback: () => void) {}
      observe(target: Element) {
        if (target.matches(".bots-stream")) resize = this.callback;
      }
      disconnect() {}
      unobserve() {}
    });
    try {
      const slot = await page("c1", { room: () => conversation() });
      const log = await slot.findByRole("log");
      let height = 800, viewport = 300, top = 0;
      Object.defineProperties(log, {
        scrollHeight: { get: () => height },
        clientHeight: { get: () => viewport },
        scrollTop: { get: () => top, set: value => { top = Math.min(value, height - viewport); } },
      });
      act(resize);
      expect(top).toBe(500);
      height += 200;
      fireEvent.scroll(log);
      act(resize);
      expect(top).toBe(700);
      top -= 20;
      fireEvent.scroll(log);
      height += 100;
      act(resize);
      expect(top).toBe(680);
      viewport = 0;
      act(resize);
      viewport = 250;
      act(resize);
      expect(top).toBe(850);
      slot.lifecycle.unmount();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("loads older messages inline and leaves the current composer in place", async () => {
    const state = conversation();
    state.timeline.before = 5;
    state.timeline.first = null;
    const earlier = vi.fn().mockResolvedValue({first:{text:"Earlier request",at:now-60000},before:null,items:[]});
    const slot = await page("c1",{room:()=>state,earlier});
    const input = await slot.findByTestId("bb-follow-up-composer-input");
    expect(input.closest("[data-follow-up-composer]")).toBeTruthy();
    fireEvent.change(input,{target:{value:"Draft"}});
    const log = slot.getByRole("log");
    Object.defineProperties(log, {
      clientHeight: { value: 300 },
      scrollHeight: { get: () => log.textContent?.includes("Earlier request") ? 1000 : 800 },
    });
    log.scrollTop = 10;
    fireEvent.scroll(log);
    fireEvent.click(slot.getByText("Earlier messages"));
    await slot.findByText("Earlier request");
    expect(log.scrollTop).toBe(210);
    expect(slot.getByText("Fixed in the patch")).toBeTruthy();
    expect(slot.getByDisplayValue("Draft")).toBe(input);
    expect(earlier).toHaveBeenCalledWith({botId:"c1",before:5});
    slot.lifecycle.unmount();
  });

  it("groups lead replies and hides internal messages, avatars and composer model controls", async () => {
    const state = conversation();
    const start = new Date(2026, 11, 12, 10).getTime();
    const post = (intentId: number, offset: number) => node("post", "Build update", {
      threadId: `thr_${intentId}`, origin: "bot", createdAt: start + offset,
      data: { replyTo: 99 },
    });
    state.timeline = {
      first: null, before: null,
      items: [
        node("post", "Internal update", {id:99, origin:"worker"}),
        node("review", "Check", {status:"complete", data:{feedback:"CI is green."}}),
        node("message", "Internal handoff"),
        post(5, 0), post(5, 20_000), post(6, 40_000), post(6, 340_000),
      ],
    };
    const slot = await page("c1", { room: () => state });
    await slot.findByRole("log");
    expect(slot.container.querySelector(".bots-message header")?.textContent).not.toContain(state.name);
    expect(slot.container.querySelector(".bots-feed .bots-avatar, .bots-quote")).toBeNull();
    expect(slot.container.querySelector(".bots-feed")?.textContent).not.toMatch(/Internal update|Review passed|CI is green|Peer message/);
    expect(slot.queryByLabelText("Crew")).toBeNull();
    expect(slot.queryByLabelText("Change bot settings")).toBeNull();
    const bubbles = Array.from(slot.container.querySelectorAll("article[data-post]"));
    expect(bubbles.map(el => !!el.closest(".bots-follow"))).toEqual([false, true, false, false]);
    slot.lifecycle.unmount();
  });

  it("skips archived bots in default navigation, and supports finding and restoring them", async () => {
    const cards = [
      { id: "c1", name: "Old Bot", checkout: "/tmp/a", threadId: "thr_1", updatedAt: 300, archivedAt: 250, needs: 2, working: false, lastReplyAt: 0, lastMessage: "Done" },
      { id: "c2", name: "Active Bot", checkout: "/tmp/b", threadId: "thr_2", updatedAt: 200, archivedAt: null, needs: 0, working: false, lastReplyAt: 0, lastMessage: "Ready" },
    ];
    const restore = vi.fn().mockResolvedValue({ botId: "c1", archivedAt: null, changed: true });

    // Default navigation picks active bot c2, skipping archived c1.
    const home = await page("", { bots: () => cards });
    await waitFor(() => expect(home.inspection.navigateCalls.at(-1)).toMatchObject({ path: "chat", options: { subPath: "c2", replace: true } }));
    home.lifecycle.unmount();

    // Keep the archive reachable even on a phone with the sidebar closed.
    const allArchived = cards.map(c => ({ ...c, archivedAt: 250 }));
    const emptyHome = await page("", { bots: () => allArchived });
    await waitFor(() => expect(emptyHome.inspection.navigateCalls.at(-1)).toMatchObject({ path: "chat", options: { subPath: "all/archived", replace: true } }));
    emptyHome.lifecycle.unmount();

    // All bots archived tab finds and restores archived bots.
    const dir = await page("all/archived", { bots: () => cards, restore });
    await dir.findByText("Old Bot");
    expect(dir.queryByText("Active Bot")).toBeNull();
    fireEvent.click(dir.getByLabelText("Restore Old Bot"));
    await waitFor(() => expect(restore).toHaveBeenCalledWith({ botId: "c1" }));
    dir.lifecycle.unmount();
  });

  it("safeguards archiving in conversation and shows a reversible archived view", async () => {
    // Active work disables archive button.
    const active = conversation();
    const activeSlot = await page("c1", { room: () => active });
    await activeSlot.findByText("Fixed in the patch");
    expect((activeSlot.getByLabelText("Archive bot") as HTMLButtonElement).disabled).toBe(true);
    activeSlot.lifecycle.unmount();

    // Idle complete bot can be archived with its current runId.
    const idle = conversation();
    idle.board.run.status = "complete";
    idle.threads = [{ id: "thr_1", status: "idle", pending: false }];
    const archive = vi.fn().mockResolvedValue({ botId: "c1", archivedAt: 500, changed: true });
    const idleSlot = await page("c1", { room: () => idle, archive });
    await idleSlot.findByText("Fixed in the patch");
    const archiveBtn = idleSlot.getByLabelText("Archive bot") as HTMLButtonElement;
    expect(archiveBtn.disabled).toBe(false);
    fireEvent.click(archiveBtn);
    await waitFor(() => expect(archive).toHaveBeenCalledWith({ botId: "c1", runId: "r1" }));
    idleSlot.lifecycle.unmount();

    // Archived conversation hides composer and settings, keeps history and board, and offers Restore.
    const archivedRoom = conversation();
    archivedRoom.board.run.status = "complete";
    archivedRoom.archivedAt = 500;
    archivedRoom.threads = [{ id: "thr_1", status: "idle", pending: false }];
    const restore = vi.fn().mockResolvedValue({ botId: "c1", archivedAt: null, changed: true });
    const archivedSlot = await page("c1", { room: () => archivedRoom, restore });
    await archivedSlot.findByText("Fixed in the patch");
    expect(archivedSlot.queryByTestId("bb-follow-up-composer-input")).toBeNull();
    expect(archivedSlot.queryByLabelText("Settings")).toBeNull();
    expect(archivedSlot.queryByLabelText("Reply with quote")).toBeNull();
    expect(archivedSlot.getByLabelText("Outline")).toBeTruthy();
    fireEvent.click(archivedSlot.getByRole("button", { name: "Restore" }));
    await waitFor(() => expect(restore).toHaveBeenCalledWith({ botId: "c1" }));
    archivedSlot.lifecycle.unmount();
  });
});
