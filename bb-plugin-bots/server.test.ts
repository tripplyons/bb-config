import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { Board, defaultRunSettings } from "./board.js";
import { smoke } from "./git.js";
import type { BoardView, Room } from "./rpc.js";
import plugin, { BOT_TOOLS, REVIEWER_TOOLS, START_TOOLS, WORKER_TOOLS } from "./server.js";

type Spawn = {
  prompt: string;
  title: string;
  parentThreadId?: string;
  parentNotifications?: string;
  pluginMetadata: Record<string, unknown>;
  environment: { type: string; workspace?: { type?: string; baseBranch?: { name?: string } } };
  model?: string;
  providerId?: string;
  permissionMode?: string;
  reasoningLevel?: string;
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

function fixture() {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "bb-bots-test-")));
  onTestFinished(() => rmSync(path, { recursive: true, force: true, maxRetries: 3 }));
  return path;
}

// Copy a small independent repository per test. Keeping its immutable
// template here avoids hundreds of extra git init/config/commit processes.
let template: string | undefined;
afterAll(() => { if (template) rmSync(template, { recursive: true, force: true }); });

function makeRepo(): string {
  const dest = fixture();
  if (!template) template = makeTemplate();
  cpSync(template, dest, { recursive: true });
  return dest;
}

function makeTemplate() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "bb-bots-template-")));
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
 * A fake bb host. The bot's checkout is `checkout`. A thread spawned
 * with a managed worktree gets a real `git worktree` at the requested base
 * commit, the way bb provisions one.
 */
async function setup(opts: { settings?: Record<string, string | number | boolean>; checkout?: string } = {}) {
  const checkout = opts.checkout ?? makeRepo();
  let next = 0;
  const spawns: Spawn[] = [];
  const sends: Send[] = [];
  const failures = { archive: false, unarchive: false, send: false, spawn: false };
  const retries: Retry[] = [];
  const stops: string[] = [];
  const unarchived: string[] = [];
  const archived: string[] = [];
  const metadata = new Map<string, unknown>();
  const envOf = new Map<string, string>();
  const paths = new Map<string, string>([["env_1", checkout]]);
  const threadEvents = new Map<string, ThreadEventStub[]>();
  const threadOutputs = new Map<string, string | null>();
  const threadStates = new Map<string, Record<string, unknown>>();
  const initialHost = createFakePluginHost({
    pluginId: "bots",
    agentSkillIds: ["bots"],
    settings: opts.settings ?? {},
    sdk: {
      system: { config: async () => ({ primaryHostId: "host_local" }) },
      threads: {
        list: async ({ threadIds }: {threadIds: string[]}) =>
          threadIds.map(id => ({ id, status: "idle", hasPendingInteraction: false, ...threadStates.get(id) })),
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
        update: async ({ threadId, title }: {threadId: string; title: string}) => {
          threadStates.set(threadId, { ...threadStates.get(threadId), title });
        },
        spawn: async (input: Spawn) => {
          if (failures.spawn) throw new Error("provider unavailable");
          if (input.providerId === "acp-freehand" && !["accept-edits", "full"].includes(input.permissionMode ?? "")) {
            throw new Error("Provider acp-freehand only supports accept-edits, full permission mode");
          }
          next += 1;
          const id = `thr_${next}`;
          const parts = (input as Spawn & { input?: Array<{ text: string }> }).input;
          spawns.push({ ...input, prompt: input.prompt ?? parts?.map(p => p.text).join("\n") ?? "" });
          metadata.set(id, input.pluginMetadata);
          let environmentId = "env_1";
          if (input.environment.type === "host" && input.environment.workspace?.type === "managed-worktree") {
            const base = input.environment.workspace!.baseBranch!.name!;
            const path = join(fixture(), "worktree");
            sh(checkout, "worktree", "add", "-q", "--detach", path, base);
            environmentId = `env_${id}`;
            paths.set(environmentId, path);
          }
          envOf.set(id, environmentId);
          return makeThreadResponse({ id, projectId: "proj_1", environmentId, providerId: "claude-code" });
        },
        send: async (input: Send) => {
          if (failures.send) throw new Error("offline");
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
          if (failures.archive) throw new Error("archive failed");
          archived.push(threadId);
          return { ok: true, archivedThreadIds: [threadId] };
        },
        unarchive: async ({ threadId }: { threadId: string }) => {
          if (failures.unarchive) throw new Error("restore failed");
          unarchived.push(threadId);
          return { ok: true, progress: "complete" };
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
          hostId: "host_local", projectId: "proj_1", status: "ready", isWorktree: environmentId !== "env_1", managed: environmentId !== "env_1",
        }),
      },
    } as never,
  });
  let current = initialHost;
  await plugin(current.bb);
  onTestFinished(() => current.harness.lifecycle.dispose());
  const call = async (name: string, input: unknown, threadId: string) => {
    const invoke = (tool: string, data: unknown) => current.harness.behavior.callAgentTool(tool, data, { threadId, projectId: "proj_1" });
    // Scheduling fixtures follow the same first-call protocol as real workers.
    // Worktree-specific tests below prepare the workspace explicitly.
    if (!opts.checkout && name === "bots_finish_intent") await invoke("bots_begin", {});
    return invoke(name, input);
  };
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
    failures,
    sends,
    retries,
    stops,
    archived,
    unarchived,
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

function launch(settings: Record<string, unknown> = {}) {
  return {
    settings,
    composer: {
      projectId: "proj_1", providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "high",
      permissionMode: "auto", executionInputSources: {}, environment: { type: "reuse", environmentId: "env_1" },
      input: [{ type: "text", text: "Make the build faster", mentions: [] }],
    },
  };
}

/** Start with the same command as the setup form. */
async function startRun(t: T, extra: Record<string, unknown> = {}) {
  const result = await t.harness.behavior.callRpc("launch", launch(extra)) as { threadId: string };
  return result.threadId;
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

describe("the Bots page", () => {
  const message = (text: string) => ({ mode: "steer-if-active" as const, input: [{ type: "text", text, mentions: [] }] });
  const room = async (t: T) => t.harness.behavior.callRpc("room", { botId: "c1" }) as Promise<Room>;
  const rpc = (t: T, method: string, input: unknown) => t.harness.behavior.callRpc(method, input);

  it("persists chat images across reload without copying them into board summaries", async () => {
    const t = await setup();
    const data = launch();
    const image = { type: "image", url: "data:image/png;base64,aGVsbG8=" };
    const local = { type: "localImage", path: "uploads/sample.png" };
    const input = [...data.composer.input, local, image];
    await rpc(t, "launch", { ...data, composer: { ...data.composer, input } });
    expect(t.spawns[0]).toMatchObject({ input: [...input, expect.objectContaining({ visibility: "agent-only" })] });
    const { id } = await rpc(t, "say", { botId: "c1", request: { ...message(""), input: [image] } }) as { id: number };
    expect(t.sends.at(-1)?.input[0]).toEqual(image);
    await t.reload();
    const state = await room(t);
    expect(state.timeline.first?.text).toBe("Make the build faster\n[Image]\n[Image]");
    expect(JSON.stringify(state)).not.toContain(image.url);
    expect(await rpc(t, "chatImages", { botId: "c1", postId: 0 })).toEqual([
      { text: "Make the build faster" }, { path: local.path }, { url: image.url },
    ]);
    expect(await rpc(t, "chatImages", { botId: "c1", postId: id })).toEqual([{ url: image.url }]);
  });

  it("recovers only unambiguous legacy chat images from visible turn input", async () => {
    const t = await setup();
    const bot = await startRun(t);
    await rpc(t, "say", { botId: "c1", request: message("Look\n[Image]") });
    const post = (await room(t)).timeline.items.at(-1)!;
    const event = { type: "client/turn/requested", createdAt: post.createdAt, data: { input: [
      ...message("Look").input, { type: "localImage", path: "sample.png" },
      { type: "localImage", path: "hidden.png", visibility: "agent-only" },
    ] } };
    const read = () => rpc(t, "chatImages", { botId: "c1", postId: post.id });
    t.threadEvents.set(bot, [event]);
    expect(await read()).toBeNull(); // The user literally typed "[Image]".
    t.bb.storage.database().prepare("DELETE FROM chat_images WHERE post_id = ?").run(post.id);
    expect(await read()).toEqual([{ text: "Look" }, { path: "sample.png" }]);
    t.threadEvents.set(bot, [event, event]);
    expect(await read()).toBeNull();
  });

  it("keeps outline drafts private through reload, failures and thread changes", async () => {
    const t = await setup();
    const bot = await startRun(t);
    const botId = "c1";
    const edit = { op: "add", parent: null, text: "Investigate startup" };
    const save = (version: number) => rpc(t, "editOutline", { botId, version, edit });
    expect(await save(0)).toMatchObject({ version: 1, pending: [1] });
    await expect(save(0)).rejects.toThrow(/changed/);
    expect(t.sends).toHaveLength(0);
    await t.reload();
    expect((await room(t)).outline.items[0]?.text).toBe(edit.text);
    expect(JSON.parse(text(await t.call("bots_outline", {}, bot)))).toEqual({ revision: 0, full: true, items: [], nextOffset: null });
    t.failures.send = true;
    await expect(rpc(t, "say", { botId, request: message("Review it") })).rejects.toThrow("offline");
    expect((await room(t)).outline.pending).toEqual([1]);
    t.failures.send = false;
    await rpc(t, "say", { botId, request: message("What do you think?") });
    expect(t.sends.at(-1)?.input[1]).toMatchObject({ visibility: "agent-only", text: expect.stringContaining(edit.text) });
    expect((await room(t)).outline.pending).toEqual([]);
    await expect(rpc(t, "say", { botId, outlineVersion: 1, request: message("Review it") })).rejects.toThrow(/changed/);
    await rpc(t, "say", { botId, request: message("Another question") });
    expect(JSON.stringify(t.sends.at(-1))).not.toContain(edit.text);
    const update = { revision: 1, edit: { op: "add", text: "Timing", parent: 1 } };
    expect(JSON.parse(text(await t.call("bots_edit_outline", update, bot)))).toEqual({ revision: 2, id: 2 });
    expect(isError(await t.call("bots_edit_outline", update, bot))).toBe(true);
    expect(isError(await t.call("bots_ask_user", { topicId: 99, question: "Where?" }, bot))).toBe(true);
    await t.call("bots_ask_user", { topicId: 2, question: "Which timer?" }, bot);
    expect((await room(t)).board.nodes).toContainEqual(expect.objectContaining({ data: expect.objectContaining({ topicId: 2 }) }));
    await rpc(t, "configure", { runId: "r1", changes: { freshThread: true } });
    expect(isError(await t.call("bots_outline", {}, bot))).toBe(true);
    expect(JSON.parse(text(await t.call("bots_outline", { since: 1 }, "thr_2")))).toMatchObject({
      revision: 2, full: false, items: [{ id: 2, parent: 1, text: "Timing", by: "bot" }],
    });
    const other = await startRun(t);
    expect(JSON.parse(text(await t.call("bots_outline", {}, other))).items).toEqual([]);
    expect(isError(await t.call("bots_edit_outline", { ...update, revision: 0 }, other))).toBe(true);
    await save(3);
    const discarded = await rpc(t, "editOutline", { botId, version: 4, edit: { op: "discard" } });
    expect(discarded).toMatchObject({ version: 5, pending: [], items: [{ text: edit.text }, { text: "Timing" }] });
    await save(5);
    await rpc(t, "say", { botId, outlineVersion: 6, request: message("Review my outline changes.") });
    expect(t.sends.at(-1)?.threadId).toBe("thr_2");
    expect((await room(t)).outline.pending).toEqual([]);
    await rpc(t, "cancel", { runId: "r1" });
    await rpc(t, "archive", { botId });
    await expect(save(7)).rejects.toThrow(/archived/);
    expect((await room(t)).outline.items).toHaveLength(3);
  });

  it("prepares from a thread without launching and rejects unsupported checkouts", async () => {
    const t = await setup();
    const result = text(await t.call("bots_prepare", { name: "Release Engineer", request: "Make this green" }, "thr_origin"));
    const draftId = /::bots\{draft="([^"]+)"/.exec(result)![1]!;
    expect(await rpc(t, "defaults", { draftId })).toMatchObject({
      draft: { request: { name: "Release Engineer" }, target: { reasoningLevel: "high" }, environmentId: "env_1" },
    });
    const data = launch({ name: "Release Engineer" });
    data.composer.environment.environmentId = "env_unknown";
    await expect(rpc(t, "launch", data)).rejects.toThrow(/local checkout/);
    data.composer.environment = { type: "provider", environmentProviderId: "managed-worktree" } as never;
    await expect(rpc(t, "launch", data)).rejects.toThrow(/Project checkout/);
    expect(t.spawns).toHaveLength(0);
    const plain = await setup({ checkout: fixture() });
    await expect(startRun(plain)).rejects.toThrow(/Git checkout/);
    expect(await rpc(plain, "bots", {})).toEqual([]);
    await expect(startRun(await setup({ checkout: join(makeRepo(), "src") }))).rejects.toThrow(/repository root/);
    const submit = () => rpc(t, "launch", { ...launch({ name: "Release Engineer" }), draftId });
    const results = await Promise.allSettled([submit(), submit()]);
    expect(results.map(r => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(t.spawns).toHaveLength(1);
    await expect(submit()).rejects.toThrow(/already been sent/);
    expect(await rpc(t, "defaults", { draftId })).toMatchObject({ draft: null });
    expect(await rpc(t, "bots", {})).toMatchObject([{ id: "c1", name: "Release Engineer", threadId: "thr_1" }]);
  });

  it("inherits the bot model for effort-only selections and dismisses canceled decisions", async () => {
    const t = await setup();
    const bot = await startRun(t, { workers: [{ reasoningLevel: "low" }], reviewer: { reasoningLevel: "medium" } });
    const crew = (await room(t)).board.run.settings;
    expect(crew.workers[0]).toMatchObject({ model: launch().composer.model, reasoningLevel: "low" });
    expect(crew.reviewer).toMatchObject({ model: launch().composer.model, reasoningLevel: "medium" });
    await t.call("bots_ask_user", { question: "Should we proceed?" }, bot);
    await rpc(t, "cancel", { runId: "r1" });
    expect((await room(t)).board.nodes).toContainEqual(expect.objectContaining({ kind: "question", status: "dismissed" }));
  });

  it("keeps role titles in the bot conversation and BB thread list without launching a replacement", async () => {
    const t = await setup();
    const bot = await startRun(t, { goals: ["Tests pass"] });
    await t.call("bots_dispatch", { intents: [{ summary: "Write docs", writes: ["README.md"] }] }, bot);
    expect(t.spawns[0]?.title).toContain("Engineering Lead");
    expect(t.spawns[1]?.title).toContain("Technical Writer");
    const run = (...args: string[]) => t.harness.behavior.runCli(["rename", "r1", ...args], {});
    expect((await run("Developer Experience Lead")).exitCode).toBe(0);
    expect((await run("Documentation Engineer", "--member", "2")).exitCode).toBe(0);
    expect((await run("Test Engineer", "--member", "1")).exitCode).not.toBe(0);
    expect(t.threadStates.get(bot)?.title).toBe("Bots · Developer Experience Lead");
    expect(t.threadStates.get("thr_2")?.title).toContain("Documentation Engineer");
    await t.reload();
    expect((await room(t)).name).toBe("Developer Experience Lead");
    expect((await room(t)).board.nodes.find(n => n.kind === "intent")?.data.name).toEqual("Documentation Engineer");
    expect(t.spawns).toHaveLength(2);
  });

  it("archives and restores bots and their current threads while safeguarding active work, pending input, and stale clients", async () => {
    const t = await setup();
    const bot = await startRun(t, { name: "Release Engineer" });
    await t.call("bots_post", { text: "Ready to help." }, bot);

    // 1. Refuse archive while bot thread is active, starting, stopping, or has queued work.
    for (const state of [
      { status: "active" },
      { status: "starting" },
      { status: "stopping" },
      { status: "idle", queuedWork: "waiting" },
    ]) {
      t.threadStates.set(bot, state);
      await expect(rpc(t, "archive", { botId: "c1", runId: "r1" })).rejects.toThrow(/Stop active work/i);
    }

    // 2. Refuse archive while bot thread has a pending BB interaction.
    t.threadStates.set(bot, { status: "idle", hasPendingInteraction: true });
    await expect(rpc(t, "archive", { botId: "c1", runId: "r1" })).rejects.toThrow(/pending requests/i);
    t.threadStates.set(bot, { status: "idle", hasPendingInteraction: false });

    // 3. Refuse archive while an open user question exists.
    await t.call("bots_ask_user", { question: "Ship now?" }, bot);
    await expect(rpc(t, "archive", { botId: "c1", runId: "r1" })).rejects.toThrow(/pending requests/i);
    await rpc(t, "cancel", { runId: "r1" });

    // 4. Refuse archive with a stale runId.
    await expect(rpc(t, "archive", { botId: "c1", runId: "r99" })).rejects.toThrow(/conversation changed/i);

    // Refusals never touch the native thread. SDK failures leave the bot retryable.
    expect(t.archived).toEqual([]);
    t.failures.archive = true;
    await expect(rpc(t, "archive", { botId: "c1" })).rejects.toThrow("archive failed");
    expect((await room(t)).archivedAt).toBeNull();
    t.failures.archive = false;
    const archived = await rpc(t, "archive", { botId: "c1", runId: "r1" }) as { botId: string; archivedAt: number; changed: boolean };
    expect(archived).toMatchObject({ botId: "c1", changed: true });
    expect(archived.archivedAt).toBeGreaterThan(0);
    expect(t.archived).toEqual([bot]);

    // Idempotent second archive preserves timestamp.
    expect(await rpc(t, "archive", { botId: "c1" })).toMatchObject({ botId: "c1", archivedAt: archived.archivedAt, changed: false });

    expect(t.archived).toEqual([bot]);

    // Card stays in bots() with archivedAt so sidebar keeps raw threadId reserved.
    expect(await rpc(t, "bots", {})).toMatchObject([{ id: "c1", threadId: bot, archivedAt: archived.archivedAt, needs: 0, working: false }]);

    // Conversation history, board, and thread remain readable while archived.
    const archivedRoom = await room(t);
    expect(archivedRoom.archivedAt).toBe(archived.archivedAt);
    expect(archivedRoom.timeline.items.some(n => n.summary === "Ready to help.")).toBe(true);
    const postId = archivedRoom.timeline.items.find(n => n.summary === "Ready to help.")!.id;

    // Stale clients cannot mutate an archived bot.
    await expect(rpc(t, "say", { botId: "c1", request: message("Wake up") })).rejects.toThrow(/archived/i);
    await expect(rpc(t, "react", { botId: "c1", postId, reaction: "helpful" })).rejects.toThrow(/archived/i);
    await expect(rpc(t, "configure", { runId: "r1", changes: { name: "Other" } })).rejects.toThrow(/archived/i);
    expect(isError(await t.call("bots_configure", { parallel: 2 }, bot))).toBe(true);

    // CLI lists archived bots, guards mutations (including attempts to reopen work), and restores by bot or run ID.
    expect((await t.harness.behavior.runCli(["list"], {})).stdout).toMatch(/No active bots/i);
    expect((await t.harness.behavior.runCli(["list", "--archived"], {})).stdout).toMatch(/c1\s+\[archived\]\s+Release Engineer/);
    expect((await t.harness.behavior.runCli(["hint", "r1", "Try again"], {})).exitCode).not.toBe(0);
    expect((await t.harness.behavior.runCli(["goal", "r1", "Reopen work"], {})).exitCode).not.toBe(0);
    t.failures.unarchive = true;
    await expect(rpc(t, "restore", { botId: "c1" })).rejects.toThrow("restore failed");
    expect((await room(t)).archivedAt).toBe(archived.archivedAt);
    t.failures.unarchive = false;
    expect((await t.harness.behavior.runCli(["restore", "r1"], {})).stdout).toMatch(/Restored bot c1/);

    expect(await rpc(t, "restore", { botId: "c1" })).toMatchObject({ changed: false });
    expect(t.unarchived).toEqual([bot]);

    // Reload preserves restored state, and normal chat/config works again.
    await t.reload();
    expect((await room(t)).archivedAt).toBeNull();
    expect((await t.harness.behavior.runCli(["list"], {})).stdout).toMatch(/c1\s+\[active\]\s+Release Engineer/);
    await rpc(t, "say", { botId: "c1", request: message("Welcome back") });
    expect((await room(t)).timeline.items.some(n => n.summary === "Welcome back")).toBe(true);

    // CLI archive also refuses active board work (goals/intents on a running run).
    await t.call("bots_set_goals", { add: ["Ship v2"] }, bot);
    expect((await t.harness.behavior.runCli(["archive", "c1"], {})).exitCode).not.toBe(0);
    await rpc(t, "cancel", { runId: "r2" });
    expect((await t.harness.behavior.runCli(["archive", "c1"], {})).stdout).toMatch(/Archived bot c1/);
    expect(t.archived).toEqual([bot, bot]);
  });

  it("handles conversation and fresh work on the same bot, with one send and no stale grants", async () => {
    const t = await setup();
    const bot = await startRun(t, { name: "Release Engineer", instructions: "Keep it short.", allowCommit: true, parallel: 2 });
    expect((await room(t)).allowCommit).toBe(true);
    await t.call("bots_configure", { parallel: 4 }, bot);
    await t.call("bots_post", { text: "First!" }, bot);
    await t.call("bots_finish_run", { status: "blocked", summary: "Missing sample." }, bot);
    await t.idle(bot, "I need a sample.");
    await t.reload();
    const say = (s: string) => rpc(t, "say", {botId:"c1",request:message(s)});
    const act = () => t.call("bots_set_goals", { add: ["Read sample"] }, bot);
    expect(isError(await act())).toBe(true);
    t.failures.send = true;
    await expect(say("Lost")).rejects.toThrow(/offline/);
    t.failures.send = false;
    expect(isError(await act())).toBe(true);
    await say("Which format?");
    await t.idle(bot, "CSV.");
    expect((await room(t)).board.run).toMatchObject({id:"r1", status:"blocked"});
    expect(isError(await act())).toBe(true);
    await say("Use a different input");
    const sends = t.sends.length;
    expect(text(await act())).toMatch(/Goal #\d+ added/);
    expect(t.sends).toHaveLength(sends);
    expect(t.spawns).toHaveLength(1);
    const after = await room(t);
    expect(after).toMatchObject({name:"Release Engineer",instructions:"Keep it short.",allowCommit:false,
      board:{run:{id:"r2",botThreadId:bot,settings:{parallel:4},request:"Use a different input"}}});
    expect(after.timeline.first?.text).toBe("Make the build faster");
    expect(after.timeline.items.map(p => p.summary)).toEqual(expect.arrayContaining(["I need a sample.", "Which format?", "CSV.", "Use a different input"]));
    expect(after.timeline.items.find(n => n.summary === "Lost")).toBeUndefined();
    const quote = after.timeline.items.find(n => n.summary === "CSV.")!;
    await rpc(t, "say", { botId:"c1", request: message("Keep that format"), replyTo:quote.id });
    expect(t.sends.at(-1)?.input[1]?.text).toContain("CSV.");
    expect(text(await t.call("bots_overview", {}, bot))).toContain("Use a different input");
    expect(isError(await t.call("bots_finish_run", {status:"complete",summary:"Done."},bot))).toBe(true);
  });

  it("routes an empty Outline to this bot's history after reload without starting a new job", async () => {
    const t = await setup();
    const bot = await startRun(t);
    const other = await startRun(t);
    await t.call("bots_post", { text: "Unrelated release notes" }, other);
    await t.call("bots_finish_run", { status: "blocked", summary: "Need more samples" }, bot);
    await t.idle(bot, "Cold startup took 5 seconds.");
    await t.reload();
    const say = (text: string) => rpc(t, "say", { botId: "c1", request: message(text) });
    await say("Organize the outline");
    const guidance = t.sends.at(-1)!.input.at(-1)!;
    expect(guidance).toMatchObject({ visibility: "agent-only" });
    expect(guidance.text).toContain("0 shared topics");
    expect(guidance.text).toContain("Read bots_outline first");
    expect(guidance.text).toContain("bots_edit_outline");
    expect(guidance.text).toContain("Need more samples");
    expect(guidance.text).toContain("Cold startup took 5 seconds");
    expect(guidance.text).not.toMatch(/bots_set_goals|bots_dispatch|Unrelated release notes/);
    const attempted = await t.call("bots_set_goals", { add: ["Edit docs"] }, bot);
    expect(isError(attempted)).toBe(true);
    expect(text(attempted)).toContain("bots_edit_outline");
    expect(isError(await t.call("bots_dispatch", { intents: [{ summary: "Edit docs", writes: ["docs/RESULTS.md"] }] }, bot))).toBe(true);
    expect(t.spawns).toHaveLength(2);
    expect(isError(await t.call("bots_edit_outline", { revision: 0, edit: { op: "add", parent: null, text: "Startup" } }, bot))).toBe(false);
    expect((await room(t)).board.run.id).toBe("r1");
    expect(text(await t.call("bots_overview", {}, bot))).toContain("Bots Outline revision 1");
    await say("Organize the outline in docs/RESULTS.md");
    expect(t.sends.at(-1)!.input.at(-1)!.text).toContain("bots_set_goals");
    expect(isError(await t.call("bots_set_goals", { add: ["Edit docs"] }, bot))).toBe(false);
    expect((await room(t)).board.run.request).toBe("Organize the outline in docs/RESULTS.md");
  });

  it("provides outline guidance at launch and during work without exposing unsent topics", async () => {
    const t = await setup();
    const data = launch();
    data.composer.input[0].text = "Organize the outline";
    const { threadId } = await rpc(t, "launch", data) as { threadId: string };
    expect(t.spawns[0].prompt).toContain("Read bots_outline first");
    expect(t.spawns[0].prompt).not.toContain("bots_dispatch");
    expect((await t.configure(threadId)).instructions).toContain("built-in Outline");
    expect(isError(await t.call("bots_set_goals", { add: ["Edit docs"] }, threadId))).toBe(true);
    expect(isError(await t.call("bots_dispatch", { intents: [{ summary: "Edit docs", writes: ["README.md"] }] }, threadId))).toBe(true);
    await rpc(t, "say", { botId: "c1", request: message("Organize the outline from our chat.") });
    expect(t.sends.at(-1)!.input.at(-1)!.text).toContain("Read bots_outline first");
    await rpc(t, "editOutline", { botId: "c1", version: 0, edit: { op: "add", text: "Quiet draft", parent: null } });
    const overview = text(await t.call("bots_overview", {}, threadId));
    expect(overview).toContain("0 shared topics");
    expect(overview).not.toContain("Quiet draft");
    await rpc(t, "say", { botId: "c1", outlineVersion: 1, request: message("Read my outline changes") });
    expect(t.sends.at(-1)!.input.at(-1)!.text).toContain("This turn is for the Outline only");
    expect(isError(await t.call("bots_set_goals", { add: ["Edit docs"] }, threadId))).toBe(true);
    await rpc(t, "say", { botId: "c1", request: message("Edit README.md") });
    expect(isError(await t.call("bots_set_goals", { add: ["Edit docs"] }, threadId))).toBe(false);
  });

  it("preserves read-only investigation guidance for an idle bot follow-up", async () => {
    const t = await setup();
    await startRun(t);
    await rpc(t, "cancel", { runId: "r1" });
    await rpc(t, "say", { botId: "c1", request: message("Which upstream changes are missing?") });
    const guidance = t.sends.at(-1)?.input[1]?.text;
    expect(guidance).toContain("requires investigation, delegate it");
    expect(guidance).toContain("bots_dispatch with writes: []");
    expect(guidance).not.toContain("Reply directly to questions");
  });

  it("allows a requested series of reviewed commits through chat until revoked", async () => {
    const t = await setup();
    const bot = await startRun(t);
    const overview = async () => text(await t.call("bots_overview", {}, bot));
    expect(await overview()).toContain("Commit permission is off");
    expect(isError(await t.call("bots_configure", { allowCommit: true }, bot))).toBe(false);
    const granted = await overview();
    expect(granted).toContain("one commit by default");
    expect(granted).toContain("Complete the whole series without asking again");
    expect(isError(await t.call("bots_configure", { allowCommit: false }, bot))).toBe(false);
    expect(await overview()).toContain("Commit permission is off");
  });

  it("accepts messages after a stop without restarting paused work or leaking a grant", async () => {
    const t = await setup();
    const bot = await startRun(t, {allowCommit:true});
    await rpc(t, "cancel", {runId:"r1"});
    await t.idle(bot,"Late reply");
    expect((await room(t)).allowCommit).toBe(false);
    await rpc(t, "say", {botId:"c1",request:message("What changed?")});
    await t.idle(bot, "Only a test.");
    const state = await room(t);
    expect(state.board.run.status).toBe("canceled");
    expect(state.timeline.items.map(n => n.summary)).toEqual(["What changed?", "Only a test."]);
    await rpc(t, "configure", {runId:"r1",changes:{allowCommit:true}});
    await rpc(t, "say", {botId:"c1",request:message("Add this test.")});
    expect(isError(await t.call("bots_set_goals", {add:["A new test"]}, bot))).toBe(false);
    expect((await room(t)).allowCommit).toBe(true);
    await rpc(t, "cancel", {runId:"r2"});
    expect((await room(t)).allowCommit).toBe(false);
    expect(t.spawns).toHaveLength(1);
  });

  it("keeps a conversation across two independently reviewed edits without relaunching the bot", async () => {
    const t = await setup();
    const bot = await startRun(t, { name: "Build Engineer", goals: ["Add build instructions"], parallel: 1 });
    const ask = (s: string) => rpc(t, "say", {botId:"c1",request:message(s)});
    const check = async (worker: string, reviewer: string, line: string) => {
      const assignment = { summary: "Document the build", writes: ["notes.txt"] };
      expect(isError(await t.call("bots_dispatch", {intents:[assignment]}, bot))).toBe(false);
      expect(isError(await t.call("bots_begin", {}, worker))).toBe(false);
      await t.call("bots_post", { text: `![preview](${t.worktree(worker)}/preview.png)\n![worker](/thread-storage/${worker}/image.png)\n![other](/thread-storage/thr_2/other.png)` }, bot);
      const base = readFileSync(join(t.checkout,"notes.txt"),"utf8");
      expect(readFileSync(join(t.worktree(worker),"notes.txt"),"utf8")).toBe(base);
      write(t.worktree(worker), "notes.txt", base + line);
      await t.call("bots_record_fact", {facts:[observed("Instructions present")]}, worker);
      expect(isError(await t.call("bots_finish_intent", {status:"done",summary:line}, worker))).toBe(false);
      await t.call("bots_request_review", {}, bot);
      expect(isError(await t.call("bots_begin", {}, reviewer))).toBe(false);
      expect(t.worktree(worker)).not.toBe(t.worktree(reviewer));
      expect(readFileSync(join(t.worktree(reviewer),"notes.txt"),"utf8")).toBe(base + line);
      const report = {status:"complete",feedback:"Checked instructions",checks:[{verdict:"pass",kind:"content",evidence:line}]};
      expect(isError(await t.call("bots_submit_review", report, reviewer))).toBe(false);
      expect(isError(await t.call("bots_finish_run", {status:"complete",summary:line}, bot))).toBe(false);
      await t.idle(bot, line.trim());
    };
    await check("thr_2","thr_3","Build with npm run build.\n");
    expect(isError(await t.call("bots_ask_user", { question: "Finished worker?" }, "thr_2"))).toBe(true);
    await ask("What changed?");
    await t.idle(bot, "I documented the build.");
    expect(t.spawns).toHaveLength(3);
    await rpc(t, "editOutline", { botId: "c1", version: 0, edit: { op: "add", text: "Build", parent: null } });
    await ask("Document the test command too.");
    await t.call("bots_ask_user", { topicId: 1, question: "Include commands?" }, bot);
    const q = (await room(t)).board.nodes.find(n => n.data.topicId === 1)!;
    await rpc(t, "answer", { runId: "r1", answers: [{ questionId: q.id, revision: 1, answer: "Yes" }] });
    await ask("Use npm.");
    await t.call("bots_post", {text:"Checking the test command."}, bot);
    expect(isError(await t.call("bots_set_goals", {add:["Explain how to run tests"]}, bot))).toBe(false);
    expect((await room(t)).board.run.request).toBe("Document the test command too.\n\nQ: Include commands?\nA: Yes\n\nUse npm.");
    expect((await room(t)).outline.items[0].text).toBe("Build");
    expect((await room(t)).earlierDecisions).toMatchObject([{ id: q.id, data: { topicId: 1, answer: "Yes" } }]);
    await check("thr_4","thr_5","Test with npm test.\n");
    const state = await room(t);
    expect(state.board.run).toMatchObject({status:"complete",botThreadId:bot});
    expect(state.timeline.items.filter(n => n.imageRoots).map(n => n.imageWorkerIds))
      .toEqual([["thr_2"], ["thr_4", "thr_2"]]);
    expect(state.timeline.items.filter(n => n.imageRoots).map(n => n.imageRoots))
      .toEqual([[t.worktree("thr_2")], [t.worktree("thr_4")]]);
    expect(state.timeline.items.some(n => n.kind === "review" || n.kind === "intent")).toBe(false);
    expect(state.board.nodes.some(n => n.kind === "review" && n.status === "complete")).toBe(true);
    expect(state.timeline.items.filter(n => n.origin === "user").map(n => n.summary)).toEqual(["What changed?", "Document the test command too.", "Yes", "Use npm."]);
    expect(t.spawns).toHaveLength(5);
    expect(readFileSync(join(t.checkout, "notes.txt"), "utf8")).toContain("Build with npm run build.\nTest with npm test.");
  });

  it("reconciles a shared verification after completion in one turn without starting work", async () => {
    const t = await setup();
    const bot = await startRun(t, { goals: ["Check notes"] });
    await t.call("bots_request_review", {}, bot);
    await t.call("bots_begin", {}, "thr_2");
    await t.call("bots_submit_review", { status: "complete", feedback: "Checked notes",
      checks: [{ verdict: "pass", kind: "content", evidence: "Notes exist" }] }, "thr_2");
    expect(text(await t.call("bots_finish_run", { status: "complete", summary: "Done" }, bot))).toContain("bots_edit_outline");
    await t.idle(bot, "Done");
    const botId = "c1";
    const parent = "Visual check: does the layout fit?";
    await rpc(t, "editOutline", { botId, version: 0, edit: { op: "add", parent: null, text: parent } });
    await rpc(t, "say", { botId, request: message("Notes only. Don't edit the outline.") });
    const chat = t.sends.at(-1)!.input;
    expect(chat.at(-1)!.text).toContain("Respect explicit notes-only");
    expect(chat.at(-1)!.text).toContain("Maintain it automatically");
    await t.idle(bot, "Understood.");
    await rpc(t, "editOutline", { botId, version: 2, edit: { op: "add", parent: 1, text: "verified" } });
    const before = t.sends.length;
    await rpc(t, "say", { botId, outlineVersion: 3, request: message("Share these changes.") });
    const [, delta, guidance] = t.sends.at(-1)!.input;
    expect(delta).toMatchObject({ visibility: "agent-only" });
    expect(delta.text).toContain('"text":"verified"');
    expect(guidance.text).toContain("check the resolved parent in place and keep the note");
    expect(guidance.text).toContain("op=check and done=true");
    expect(guidance.text).toContain("never authorize actions");
    expect(guidance.text).not.toMatch(/bots_set_goals|without reorganizing/);
    expect(isError(await t.call("bots_set_goals", { add: ["Start work"] }, bot))).toBe(true);
    // The lead judges the evidence. Publishing alone must never guess the answer.
    const snapshot = JSON.parse(text(await t.call("bots_outline", {}, bot)));
    expect(snapshot.items[0].done).toBe(false);
    expect(isError(await t.call("bots_edit_outline", {
      revision: snapshot.revision, edit: { op: "check", id: 1, done: true },
    }, bot))).toBe(false);
    const state = await room(t);
    expect(state.outline.items).toMatchObject([
      { id: 1, text: parent, done: true }, { id: 2, parent: 1, text: "verified", by: "user" },
    ]);
    expect(state.board.run).toMatchObject({ id: "r1", status: "complete" });
    expect(t.spawns).toHaveLength(2);
    expect(t.sends).toHaveLength(before + 1);
  });

  it("accepts a delivered decision as fresh input only until the bot replies or starts work", async () => {
    const t = await setup();
    const bot = await startRun(t, { goals: ["Check notes"] });
    await t.call("bots_request_review", {}, bot);
    await t.call("bots_begin", {}, "thr_2");
    await t.call("bots_submit_review", { status: "complete", feedback: "Checked notes",
      checks: [{ verdict: "pass", kind: "content", evidence: "Notes exist" }] }, "thr_2");
    expect(isError(await t.call("bots_finish_run", { status: "complete", summary: "Done" }, bot))).toBe(false);
    await t.idle(bot, "Done");
    const goals = () => t.call("bots_set_goals", { add: ["Use Parakeet by default"] }, bot);
    const ask = async () => {
      await t.call("bots_ask_user", { question: "Which caption default?" }, bot);
      const q = (await room(t)).board.nodes.find(n => n.kind === "question" && n.status === "open")!;
      return (answer: string | null, revision = 1) =>
        rpc(t, "answer", { runId: "r1", answers: [{ questionId: q.id, revision, answer }] });
    };
    await (await ask())(null);
    expect(isError(await goals())).toBe(true);
    await (await ask())("Update the outline");
    expect(isError(await goals())).toBe(true);
    await (await ask())("Keep the current default");
    await t.idle(bot, "Keeping it.");
    expect(isError(await goals())).toBe(true);

    const answer = await ask();
    const choice = "Make Parakeet the default";
    await expect(answer(choice, 2)).rejects.toThrow(/changed or closed/);
    expect(isError(await goals())).toBe(true);
    t.failures.send = true;
    expect(await answer(choice)).toMatchObject({ sent: [] });
    t.failures.send = false;
    expect(isError(await goals())).toBe(true);
    await answer(choice);
    expect(t.sends.at(-1)?.input[0]?.text).toContain("bots_set_goals");
    expect((await room(t)).board.run).toMatchObject({ id: "r1", status: "complete" });
    expect(isError(await goals())).toBe(false);
    expect((await room(t)).board.run).toMatchObject({
      id: "r2", status: "running", request: "Q: Which caption default?\nA: Make Parakeet the default",
    });
    await expect(answer(choice)).rejects.toThrow(/closed/);
  });

  it("delivers decisions to the current bot after completion without restarting work", async () => {
    const t = await setup();
    const bot = await startRun(t, { goals: ["Check notes"] });
    await t.call("bots_request_review", {}, bot);
    await t.call("bots_begin", {}, "thr_2");
    await t.call("bots_submit_review", { status: "complete", feedback: "Checked notes",
      checks: [{ verdict: "pass", kind: "content", evidence: "Notes exist" }] }, "thr_2");
    expect(isError(await t.call("bots_finish_run", { status: "complete", summary: "Done" }, bot))).toBe(false);
    await t.idle(bot, "Done");
    const ask = (thread: string) => t.call("bots_ask_user", { question: "Which color?" }, thread);
    expect(isError(await ask("thr_2"))).toBe(true);
    expect(isError(await ask(bot))).toBe(false);
    const q = (await room(t)).board.nodes.find(n => n.kind === "question")!;
    expect(q).toMatchObject({ status: "open", data: { audience: "user" } });
    expect(await rpc(t, "bots", {})).toMatchObject([{ needs: 1 }]);
    const answers = [{ questionId: q.id, revision: 1, answer: "Blue" }];
    expect(await rpc(t, "answer", { runId: "r1", answers })).toEqual({ sent: [q.id], errors: [] });
    expect(t.sends.at(-1)?.threadId).toBe(bot);
    expect(t.sends.at(-1)?.input[0]?.text).toContain("A: Blue");
    expect(t.sends.at(-1)?.input[0]?.text).toContain("bots_edit_outline");
    expect((await room(t)).board.nodes).toContainEqual(expect.objectContaining({ id: q.id, status: "answered" }));

    expect(isError(await ask(bot))).toBe(false);
    const chat = (await room(t)).board.nodes.find(n => n.kind === "question" && n.status === "open")!;
    await rpc(t, "say", { botId: "c1", request: message("Green"), seenQuestions: { [chat.id]: 1 } });
    const before = t.sends.length;
    expect(isError(await t.call("bots_answer", { questionId: chat.id, answer: "Green", fromUser: true }, bot))).toBe(false);
    expect(t.sends).toHaveLength(before);
    expect(await rpc(t, "bots", {})).toMatchObject([{ needs: 0 }]);
    expect((await room(t)).board.run).toMatchObject({ id: "r1", status: "complete" });
    expect(t.spawns).toHaveLength(2);
  });

  it.each(["accept-edits", "full"])("switches to FreeHand with explicit %s and keeps it for the crew", async permissionMode => {
    const t = await setup();
    await startRun(t, { goals: ["Build passes"] });
    const bot = { provider: "acp-freehand", model: "freehand" };
    const changes = { bot, permissionMode };
    await rpc(t, "configure", { runId: "r1", changes });
    const expected = { providerId: bot.provider, permissionMode };
    expect(t.spawns[1]).toMatchObject(expected);
    await t.reload();
    expect(await room(t)).toMatchObject({ permissionMode, bot, board: { run: {
      botThreadId: "thr_2", settings: { workers: [bot], reviewer: bot },
    } } });
    await t.call("bots_dispatch", { intents: [{ name: "Build Engineer", summary: "Test" }] }, "thr_2");
    expect(t.spawns[2]).toMatchObject(expected);
    await rpc(t, "configure", { runId: "r1", changes: { freshThread: true } });
    expect(t.spawns[3]).toMatchObject(expected);
    await t.call("bots_record_fact", { facts: [observed("Build passes")] }, "thr_3");
    await t.call("bots_finish_intent", { status: "done", summary: "Build passes." }, "thr_3");
    expect(text(await t.call("bots_request_review", {}, "thr_4"))).toMatch(/started/);
    expect(t.spawns[4]).toMatchObject({ ...expected, pluginMetadata: { role: "reviewer" } });
  });

  it("preserves the old thread and mode when a switch fails and never retries with more permissions", async () => {
    const t = await setup();
    const botThreadId = await startRun(t);
    const changes = { bot: { provider: "acp-freehand" } };
    await expect(rpc(t, "configure", { runId: "r1", changes })).rejects.toThrow(/only supports/);
    t.failures.spawn = true;
    await expect(rpc(t, "configure", { runId: "r1", changes: { ...changes, permissionMode: "full" } }))
      .rejects.toThrow(/provider unavailable/);
    expect(await room(t)).toMatchObject({ permissionMode: "auto", bot: { provider: "claude-code" }, board: { run: { botThreadId } } });
    expect(t.spawns).toHaveLength(1);
  });

  it("only allows Settings to rotate the bot for a permission change", async () => {
    const t = await setup();
    const bot = await startRun(t);
    await t.call("bots_configure", { permissionMode: "full" }, bot);
    expect((await room(t)).permissionMode).toBe("auto");
    expect(t.spawns).toHaveLength(1);
    const changes = { permissionMode: "accept-edits" };
    await rpc(t, "configure", { runId: "r1", changes });
    expect(t.spawns[1]).toMatchObject(changes);
    await rpc(t, "configure", { runId: "r1", changes });
    expect(t.spawns).toHaveLength(2);
  });

  it("moves a bot safely, keeps workers and decisions, denies the old thread and routes replies to the new one", async () => {
    const t = await setup();
    const bot = await startRun(t, { name: "Release Engineer", goals: ["Build passes"] });
    await t.call("bots_dispatch", { intents: [{ name: "Build Engineer", summary: "Test", writes: ["src"] }] }, bot);
    await t.call("bots_ask_user", { title: "Color", question: "Red or blue?" }, bot);
    const post = text(await t.call("bots_post", { text: "Waiting for color." }, "thr_2"));
    const id = Number(/#(\d+)/.exec(post)![1]);
    const changes = { bot: { provider: "codex", model: "gpt-6.3-astra", reasoningLevel: "low" } };
    t.failures.spawn = true;
    await expect(rpc(t, "configure", { runId: "r1", changes })).rejects.toThrow(/provider unavailable/);
    t.failures.spawn = false;
    expect((await room(t)).board.run.botThreadId).toBe(bot);
    const moved = text(await t.call("bots_configure", changes, bot));
    expect(moved).toContain("@thread:thr_3");
    expect(t.spawns[2]).toMatchObject({ providerId: "codex", model: "gpt-6.3-astra", reasoningLevel: "low" });
    expect(t.spawns[2]?.prompt).toContain("Red or blue?");
    expect((await t.configure(bot)).tools).toEqual([]);
    expect(isError(await t.call("bots_configure", { allowCommit: true }, bot))).toBe(true);
    expect(isError(await t.call("bots_ask_user", { question: "Old thread?" }, bot))).toBe(true);
    t.threadStates.set("thr_2", { hasPendingInteraction: true });
    const state = await room(t);
    expect(state.board.run.settings.workers[0]).toMatchObject(changes.bot);
    expect(state.board.run.settings.reviewer).toMatchObject(changes.bot);
    expect(state.threads).toMatchObject([{ id: "thr_3" }, { id: "thr_2", pending: true }]);
    expect(state.timeline.items.some(n => n.id === id)).toBe(false);
    const questionId = state.board.nodes.find(n => n.kind === "question")!.id;
    await rpc(t, "answer", { runId: "r1", answers: [{ questionId, revision: 1, answer: "blue" }] });
    expect(t.sends.at(-1)?.threadId).toBe("thr_3");
    await rpc(t, "say", { botId: "c1", request: message("Confirmed"), replyTo: id });
    expect(t.sends.at(-1)?.input[1]?.text).toContain("Waiting for color.");
    await rpc(t, "react", { botId: "c1", postId: id, reaction: "helpful" });
    expect(t.sends.at(-1)?.threadId).toBe("thr_3");
    expect(text(await t.call("bots_overview", {}, "thr_3"))).toContain("Confirmed");
    expect(await rpc(t, "configure", { runId: "r1", changes: { freshThread: true } })).toMatchObject({ threadId: "thr_4" });
    expect((await t.configure("thr_3")).tools).toEqual([]);
  });

  it("keeps all 51 earlier answers until each reaches 24 hours", async () => {
    const t = await setup();
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => { vi.useRealTimers(); });
    const board = new Board(t.bb.storage.database());
    const run = (botId?: string) => board.createRun({
      botId, projectId: "proj_1", originThreadId: null, environmentId: null, title: "Test",
      request: "Test", settings: defaultRunSettings(), deadlineAt: null,
    });
    const first = run();
    const start = Date.now();
    const ids = Array.from({ length: 51 }, (_, i) => {
      vi.setSystemTime(start + i * 1000);
      return board.addNode({ runId: first.id, kind: "question", status: "answered", origin: "bot",
        summary: `Q${i}`, data: { audience: "user", answer: `A${i}`, ...(i === 0 && { topicId: 1 }),
          ...(i !== 50 && { answeredAt: Date.now() }) }, // Last answer predates answeredAt support.
      }).id;
    });
    board.updateRun(first.id, { status: "complete" });
    board.updateRun(run(first.botId).id, { botThreadId: "thr_1" });
    const visible = async () => (await room(t)).earlierDecisions.map(q => q.id);
    const expiry = start + 86_400_000;
    expect(await visible()).toHaveLength(51);
    board.updateNode(ids[0], { detail: "Edited after answering" });
    vi.setSystemTime(expiry - 1);
    expect(await visible()).toEqual(expect.arrayContaining(ids));
    vi.setSystemTime(expiry);
    expect(await visible()).toEqual(ids.slice(1));
    vi.setSystemTime(expiry + 49_999);
    expect(await visible()).toEqual(ids.slice(50));
    vi.setSystemTime(expiry + 50_000);
    expect(await visible()).toEqual([]);
    expect(board.chatPage(first.botId).items.map(q => q.id)).toEqual(ids);
  });

  it("keeps standalone answers and their delivery time in history after Outline expiry", async () => {
    const t = await setup();
    const bot = await startRun(t);
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => { vi.useRealTimers(); });
    await t.call("bots_ask_user", { question: "Which color?" }, bot);
    const q = (await room(t)).board.nodes.find(n => n.kind === "question")!;
    vi.setSystemTime(q.createdAt + 90_000_000);
    const answeredAt = Date.now();
    await rpc(t, "answer", { runId: "r1", answers: [{ questionId: q.id, revision: 1, answer: "Blue" }] });
    vi.setSystemTime(answeredAt + 86_400_000);
    const state = await room(t);
    expect(state.board.nodes.find(n => n.id === q.id)).toMatchObject({ status: "answered", data: { answeredAt, answer: "Blue" } });
    expect(state.timeline.items.find(n => n.id === q.id)?.data.answer).toBe("Blue");
  });

  it("records explicit chat answers once, never invented or outdated answers", async () => {
    const t = await setup();
    const bot = await startRun(t);
    await t.call("bots_ask_user", {question:"Use blue?"}, bot);
    const questionId = (await room(t)).board.nodes.find(n => n.kind === "question")!.id;
    const answer = (s: string) => t.call("bots_answer", {questionId, answer:s, fromUser:true}, bot);
    expect(isError(await answer("Yes"))).toBe(true);
    await rpc(t, "say", {botId:"c1",request:message("Yes"),seenQuestions:{[questionId]:1}});
    await t.call("bots_ask_user", {question:"Use green instead?",replace:questionId}, bot);
    expect(isError(await answer("Yes"))).toBe(true);
    await rpc(t, "say", {botId:"c1",request:message("Okay"),seenQuestions:{[questionId]:1}});
    expect(isError(await answer("Okay"))).toBe(true);
    await rpc(t, "say", {botId:"c1",request:message("Use blue as before."),seenQuestions:{[questionId]:2}});
    expect(isError(await answer("Use green."))).toBe(true);
    const before = t.sends.length;
    expect(isError(await answer("Use blue as before."))).toBe(false);
    expect(isError(await answer("Use blue as before."))).toBe(true);
    expect(t.sends.length).toBe(before);
    expect((await room(t)).board.nodes).toContainEqual(expect.objectContaining({
      id:questionId, status:"answered", data:expect.objectContaining({answer:"Use blue as before.",answeredBy:"user"}),
    }));
  });

  it("keeps batched decisions open on replacement, failed delivery and stale answers", async () => {
    const t = await setup();
    const c = await startRun(t);
    await t.call("bots_ask_user", { question: "First?" }, c);
    await t.call("bots_ask_user", { question: "Second?" }, c);
    const answers = (await room(t)).board.nodes.map((q, i) => ({ questionId: q.id, revision: 1, answer: i ? null : "A" }));
    const submit = () => rpc(t, "answer", { runId: "r1", answers });
    expect(await rpc(t, "bots", {})).toMatchObject([{ needs: 2 }]);
    await t.call("bots_ask_user", { question: "Replacement?", replace: answers[1]!.questionId }, c);
    await expect(submit()).rejects.toThrow(/changed or closed/);
    expect(t.sends).toHaveLength(0);
    answers[1]!.revision++;
    t.failures.send = true;
    expect(await submit()).toMatchObject({ sent: [], errors: [expect.stringContaining("offline")] });
    t.failures.send = false;
    await t.reload();
    expect(await submit()).toMatchObject({ sent: answers.map(a => a.questionId), errors: [] });
    expect(t.sends).toHaveLength(1);
    expect(t.sends[0]!.input[0]?.text).toContain("No approval");
    expect((await room(t)).board.nodes.map(q => q.status)).toEqual(["answered", "dismissed"]);
    await expect(submit()).rejects.toThrow(/closed/);
  });

  it("lets two builders trade an untouched path and carries dependencies across the handoff", async () => {
    const t = await setup();
    const c = await startRun(t, { goals: ["Add feature"], parallel: 2 });
    await t.call("bots_dispatch", { intents: [
      { key: "one", name: "Software Engineer", summary: "Build the code", writes: ["src", "notes.txt", "other.txt"] },
      { name: "Technical Writer", summary: "Write guide", writes: ["README.md"] },
      { summary: "Run end to end", dependsOn: ["one"] },
    ] }, c);
    for (const id of ["thr_2", "thr_3"]) await t.call("bots_begin", {}, id);
    const intents = async () => (await room(t)).board.nodes.filter(n => n.kind === "intent");
    const [a, b] = await intents();
    const offer = (path: string) => t.call("bots_handoff", { toIntent: b!.id, paths: [path], note: "Please document this." }, "thr_2");
    const offerId = Number(/#(\d+)/.exec(text(await offer("notes.txt")))![1]);
    expect(isError(await t.call("bots_handoff", { offerId, accept: true }, "thr_2"))).toBe(true);
    expect(text(await t.call("bots_handoff", { offerId, accept: true }, "thr_3"))).toContain("accepted");
    const [x, y, z] = await intents();
    expect(x!.data.writes).toEqual(["src", "other.txt"]);
    expect(y!.data.writes).toEqual(["README.md", "notes.txt"]);
    expect(z!.data.dependsOn).toEqual([a!.id, b!.id]);
    write(t.worktree("thr_2"), "src/main.ts", "changed");
    expect(text(await offer("src"))).toContain("already have edits");
    const dirty = Number(/#(\d+)/.exec(text(await offer("other.txt")))![1]);
    write(t.worktree("thr_2"), "other.txt", "started");
    expect(text(await t.call("bots_handoff", { offerId: dirty, accept: true }, "thr_3"))).toContain("already have edits");
    expect((await intents())[0]!.data.writes).toContain("other.txt");
  });
});

describe("crew limits and evidence", () => {
  it("requires the exact reviewed checkout at completion and clean reviewer evidence", async () => {
    const t = await setup();
    const c = await startRun(t, { goals: ["Check the notes."] });
    write(t.checkout, "notes.txt", "user work\n");
    const pass = { status: "complete", feedback: "Checked notes", checks: [{ verdict: "pass", kind: "content", evidence: "User work is present" }] };
    await t.call("bots_request_review", {}, c);
    await t.call("bots_begin", {}, "thr_2");
    await t.call("bots_submit_review", pass, "thr_2");
    write(t.checkout, "other.txt", "new file after review\n");
    const finish = () => t.call("bots_finish_run", { status: "complete", summary: "Done" }, c);
    expect(text(await finish())).toMatch(/checkout changed/);
    await t.call("bots_request_review", {}, c);
    await t.call("bots_begin", {}, "thr_3");
    write(t.worktree("thr_3"), "notes.txt", "tampered\n");
    expect(text(await t.call("bots_submit_review", pass, "thr_3"))).toMatch(/review worktree changed/);
    write(t.worktree("thr_3"), "notes.txt", "user work\n");
    expect(isError(await t.call("bots_submit_review", pass, "thr_3"))).toBe(false);
    expect(isError(await finish())).toBe(false);
  });

  it("keeps a waiting worker's slot and refuses a question as proof", async () => {
    const t = await setup();
    const bot = await startRun(t, { parallel: 1, goals: ["One", "Two"] });
    await t.call("bots_dispatch", { intents: [{ summary: "Write" }] }, bot);
    const question = await t.call("bots_ask_user", { question: "Which format?" }, "thr_2");
    expect(text(await t.call("bots_finish_intent", { status: "done", summary: "early" }, "thr_2"))).toContain("Wait for the answer");
    await t.call("bots_dispatch", { intents: [{ summary: "Read" }] }, bot);
    expect(t.spawns).toHaveLength(2);
    await t.call("bots_answer", { questionId: Number(/#(\d+)/.exec(text(question))![1]), answer: "CSV", fromUser: true }, bot);
    expect(text(await t.call("bots_finish_intent", { status: "done", summary: "ok" }, "thr_2"))).toContain("record at least one fact");
    await t.call("bots_record_fact", { facts: [observed("A")] }, "thr_2");
    await t.call("bots_finish_intent", { status: "done", summary: "written" }, "thr_2");
    expect(t.spawns).toHaveLength(3);
    await t.call("bots_record_fact", { facts: [observed("B")] }, "thr_3");
    await t.call("bots_finish_intent", { status: "done", summary: "read" }, "thr_3");
    await t.call("bots_request_review", {}, bot);
    expect(t.spawns).toHaveLength(4);
  });

  it("cannot claim a question or a hint as a fact", async () => {
    const t = await setup();
    const bot = await startRun(t);
    await t.call("bots_dispatch", { intents: [{ summary: "Measure" }] }, bot);
    await t.call("bots_hint", { text: "Try another path" }, "thr_2");
    expect(text(await t.call("bots_finish_intent", { status: "done", summary: "none" }, "thr_2"))).toContain("record at least one fact");
  });
});

describe("bots crew coordination", () => {
  it("offers only setup to ordinary threads", async () => {
    const t = await setup();
    const config = await t.configure("thr_origin");
    expect(config.tools.map((x) => x.name)).toEqual([...START_TOOLS]);
    expect(config.skills).toEqual(["bots"]);
  });

  it("spawns a bot in the caller's environment with bot tools", async () => {
    const t = await setup();
    const bot = await startRun(t, {
      goals: ["Build under 10s"],
      constraints: [{ type: "deny", text: "Do not delete tests" }],
      context: "Use pnpm, not npm.",
    });
    expect(t.spawns[0]!.environment).toEqual({ type: "reuse", environmentId: "env_1" });
    expect(t.spawns[0]!.pluginMetadata).toEqual({ runId: "r1", role: "bot" });
    expect(t.spawns[0]!.prompt).toContain("Make the build faster");
    expect(t.spawns[0]!.prompt).toContain("reconcile the outcome before bots_finish_run");
    const config = await t.configure(bot);
    expect(config.tools.map((x) => x.name).sort()).toEqual([...BOT_TOOLS].sort());
    expect(config.instructions).toContain("Build under 10s");
    expect(config.instructions).toContain("Do not delete tests");
    expect(text(await t.call("bots_overview", {}, bot))).toMatch(/workers use worktrees/);
  });

  it("routes research questions to read-only workers at kickoff and on later turns", async () => {
    const t = await setup();
    const question = "How does our fork compare with upstream and open PRs?";
    const bot = await startRun(t, { name: "FullDex Contributor", goals: [question] });
    for (const prompt of [t.spawns[0]!.prompt, (await t.configure(bot)).instructions]) {
      expect(prompt).toContain("known facts, status requests and casual chat directly");
      expect(prompt).toContain("Handle settings yourself with bots_configure");
      expect(prompt).toContain("requires investigation, delegate it even when phrased conversationally");
      expect(prompt).toContain(question);
      expect(prompt).toContain("bots_dispatch with writes: [] for read-only workers");
      expect(prompt).not.toContain("Answer questions directly.");
    }
    const result = await t.call("bots_dispatch", { intents: [{ summary: question, writes: [] }] }, bot);
    expect(isError(result)).toBe(false);
    expect(t.spawns[1]!.prompt).toContain("You may change only these paths: none. Report findings only.");
  });

  it("runs dependent intents in order and gates finishing on recorded facts", async () => {
    const t = await setup();
    const bot = await startRun(t, { context: "Use pnpm, not npm." });
    await t.call("bots_set_goals", { add: ["Build under 10s"], fromUser: true }, bot);
    const dispatched = text(
      await t.call(
        "bots_dispatch",
        {
          intents: [
            { key: "measure", summary: "Measure where build time goes" },
            { summary: "Cache the slowest step", dependsOn: ["measure"] },
          ],
        },
        bot,
      ),
    );
    expect(dispatched).toMatch(/#\d+ started: @thread:thr_2/);
    expect(dispatched).toMatch(/queued/);
    expect(t.spawns).toHaveLength(2);
    expect(t.spawns[1]!.parentThreadId).toBe(bot);
    expect(t.spawns[1]!.environment.workspace?.type).toBe("managed-worktree");
    expect(t.spawns[1]!.prompt).toContain("Use pnpm, not npm.");

    const worker = "thr_2";
    const wconfig = await t.configure(worker);
    expect(wconfig.tools.map((x) => x.name).sort()).toEqual([...WORKER_TOOLS].sort());
    expect(wconfig.skills).toEqual([]);

    expect(isError(await t.call("bots_dispatch", { intents: [{ summary: "x" }] }, worker))).toBe(true);
    expect(isError(await t.call("bots_finish_intent", { status: "done", summary: "measured" }, worker))).toBe(true);
    expect(isError(await t.call("bots_record_fact", { facts: [{ ...observed("x"), source: "inference" }] }, worker))).toBe(true);

    expect(text(await t.call("bots_record_fact", { facts: [observed("Type checking takes 9s of 12s")] }, worker))).toMatch(/Fact #\d+ recorded/);
    expect(text(await t.call("bots_record_fact", { facts: [observed("Type checking takes 9s of 12s")] }, worker))).toMatch(/corroboration/);

    await t.call("bots_finish_intent", { status: "done", summary: "Type checking dominates.", output: "Full trace of the measurement." }, worker);
    expect(t.spawns).toHaveLength(3);
    expect(t.spawns[2]!.prompt).toContain("Type checking dominates.");

    const overview = text(await t.call("bots_overview", {}, bot));
    const out = text(await t.call("bots_worker_output", { intentId: intentId(overview, "Measure") }, bot));
    expect(out).toContain("Full trace of the measurement.");

    expect(isError(await t.call("bots_record_fact", { facts: [observed("late")] }, worker))).toBe(true);
  });

  it("refuses duplicates, overlapping writes, and extra check intents", async () => {
    const t = await setup();
    const bot = await startRun(t);
    await t.call("bots_set_goals", { add: ["Goal"] }, bot);
    await t.call("bots_dispatch", { intents: [{ key: "a", summary: "Profile the build", writes: ["src/build"] }] }, bot);
    expect(isError(await t.call("bots_dispatch", { intents: [{ summary: "profile the build" }] }, bot))).toBe(true);
    // Overlapping writes need a dependency.
    const overlap = await t.call("bots_dispatch", { intents: [{ summary: "Rewrite the bundler", writes: ["src/build/bundle.ts"] }] }, bot);
    expect(isError(overlap)).toBe(true);
    expect(text(overlap)).toMatch(/same paths as #\d+/);
    expect(isError(await t.call("bots_dispatch", { intents: [{ summary: "Rewrite the bundler", writes: ["src/build/bundle.ts"], dependsOn: [Number(/same paths as #(\d+)/.exec(text(overlap))![1])] }] }, bot))).toBe(
      false,
    );
    // The default mode allows one check intent per cycle; the title counts.
    expect(isError(await t.call("bots_dispatch", { intents: [{ summary: "Verify the profile numbers" }] }, bot))).toBe(false);
    expect(isError(await t.call("bots_dispatch", { intents: [{ summary: "Audit the cache keys" }] }, bot))).toBe(true);
  });

  it("requires a complete review before completion", async () => {
    const t = await setup();
    const bot = await startRun(t);
    await t.call("bots_set_goals", { add: ["Build under 10s"] }, bot);
    await t.call("bots_dispatch", { intents: [{ summary: "Enable incremental builds" }] }, bot);
    const worker = "thr_2";
    const out = text(
      await t.call(
        "bots_record_fact",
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
    await t.call("bots_finish_intent", { status: "done", summary: "6.2s" }, worker);

    const [goal] = goalIds(text(await t.call("bots_overview", {}, bot)));
    expect(isError(await t.call("bots_prove_goal", { goalId: goal, evidence: [inferredId], reason: "x" }, bot))).toBe(true);
    expect(text(await t.call("bots_prove_goal", { goalId: goal, evidence: [observedId], reason: "6.2s < 10s" }, bot))).toMatch(
      /request_review/,
    );
    expect(text(await t.call("bots_finish_run", { status: "complete", summary: "done" }, bot))).toMatch(/complete review/);

    const started = text(await t.call("bots_request_review", { note: "First review." }, bot));
    expect(started).toMatch(/Review #\d+ started: @thread:thr_3/);
    const reviewer = "thr_3";
    expect(t.spawns[2]!.pluginMetadata).toMatchObject({ role: "reviewer" });
    expect((await t.configure(reviewer)).tools.map((x) => x.name).sort()).toEqual([...REVIEWER_TOOLS].sort());
    // No dispatch while a review is live.
    expect(isError(await t.call("bots_dispatch", { intents: [{ summary: "More" }] }, bot))).toBe(true);
    await t.call("bots_begin", {}, reviewer);
    const reviewView = (await t.harness.behavior.callRpc("board", { threadId: reviewer })) as BoardView;
    expect(reviewView.role).toBe("reviewer");
    expect(reviewView.nodes.find((n) => n.id === reviewView.nodeId)!.kind).toBe("review");

    const intent = intentId(text(await t.call("bots_overview", {}, bot)), "Enable incremental");
    // A behavior pass needs a command that exited 0.
    const noCommand = await t.call(
      "bots_submit_review",
      { status: "complete", feedback: "Fast.", checks: [{ verdict: "pass", kind: "behavior", evidence: "It looks fast.", sources: [intent] }] },
      reviewer,
    );
    expect(isError(noCommand)).toBe(true);
    const submitted = await t.call(
      "bots_submit_review",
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
        "bots_finish_run",
        {
          status: "complete",
          summary: "Build now takes 6.2s.",
          lessons: [{ kind: "positive", cue: "a TypeScript build is slow", action: "measure type checking first", evidence: [observedId] }],
        },
        bot,
      ),
    );
    expect(finished).toMatch(/finished as complete/);
    expect(finished).toMatch(/candidate/);

    // Child threads are archived when the run finishes (and cleanup is a no-op once already archived).
    expect(t.archived.sort()).toEqual(["thr_2", "thr_3"]);
    expect(text(await t.call("bots_cleanup", {}, bot))).toMatch(/already archived/i);
    expect(t.archived.sort()).toEqual(["thr_2", "thr_3"]);

    // Candidate lessons stay hidden until the user adopts them.
    const second = await startRun(t);
    expect((await t.configure(second)).instructions).not.toContain("measure type checking first");
    expect(isError(await t.call("bots_cleanup", {}, second))).toBe(true);
    const listed = text(await t.call("bots_lessons", { action: "list" }, second));
    expect(listed).toContain("measure type checking first");
    const lessonId = Number(/^(\d+) \[candidate/m.exec(listed)![1]);
    expect(isError(await t.call("bots_lessons", { action: "adopt", lessonId }, second))).toBe(true);
    const lessons = await t.harness.behavior.runCli(["lessons", "--project", "proj_1"], {});
    expect(lessons.stdout).toMatch(new RegExp(`^${lessonId}\\b`, "m"));
    expect(text(await t.call("bots_lessons", { action: "adopt", lessonId, fromUser: true }, second))).toMatch(/adopted/);
    const third = await startRun(t);
    expect((await t.configure(third)).instructions).toContain("measure type checking first");
    await t.harness.behavior.runCli(["lessons", "retire", String(lessonId)], {});
    const fourth = await startRun(t);
    expect((await t.configure(fourth)).instructions).not.toContain("measure type checking first");
  });

  it("serves each run thread's board over RPC and refreshes it on writes", async () => {
    const t = await setup();
    const bot = await startRun(t);
    expect(await t.harness.behavior.callRpc("board", { threadId: "thr_origin" })).toBeNull();
    expect(await t.harness.behavior.callRpc("board", { threadId: "thr_unknown" })).toBeNull();

    await new Promise((r) => setTimeout(r, 80));
    const before = t.harness.inspection.experimental_rpcInvalidations.length;
    await t.call("bots_set_goals", { add: ["Build under 10s"] }, bot);
    await t.call("bots_dispatch", { intents: [{ summary: "Enable incremental builds", writes: ["src"] }] }, bot);
    await new Promise((r) => setTimeout(r, 80));
    const batches = t.harness.inspection.experimental_rpcInvalidations.slice(before);
    // Git may finish after the first batch. Every batch has the same tags.
    expect(batches.length).toBeGreaterThan(0);
    for (const tags of batches) expect(tags).toEqual(["run:r1", "bot:c1", "membership", "bots"]);

    const view = (await t.harness.behavior.callRpc("board", { threadId: bot })) as BoardView;
    expect(view.role).toBe("bot");
    expect(view.nodeId).toBeNull();
    expect(view.run).toMatchObject({ id: "r1", status: "running", botThreadId: bot });
    expect(view.nodes.map((n) => n.kind)).toEqual(["goal", "intent"]);

    const worker = "thr_2";
    const workerView = (await t.harness.behavior.callRpc("board", { threadId: worker })) as BoardView;
    expect(workerView.role).toBe("worker");
    expect(workerView.nodeId).toBe(view.nodes[1]!.id);

    await t.call("bots_record_fact", { facts: [observed("Build takes 6.2s")] }, worker);
    await t.call("bots_finish_intent", { status: "done", summary: "6.2s", output: "A long trace." }, worker);
    const after = (await t.harness.behavior.callRpc("board", { threadId: bot })) as BoardView;
    expect(after.factCount).toBe(1);
    expect(after.facts[0]!.summary).toBe("Build takes 6.2s");
    const done = after.nodes.find((n) => n.kind === "intent")!;
    expect(done.status).toBe("done");
    expect(done.data.output).toBeUndefined();
    expect(JSON.stringify(after)).not.toContain("A long trace.");
  });

  it("reopens failed goals on revise and flags goals that fail twice", async () => {
    const t = await setup();
    const bot = await startRun(t, { goals: ["A works", "B works"], checks: "review", reviewers: 1 });
    await t.call("bots_dispatch", { intents: [{ summary: "Build A and B" }] }, bot);
    await t.call("bots_record_fact", { facts: [observed("A and B built")] }, "thr_2");
    await t.call("bots_finish_intent", { status: "done", summary: "built" }, "thr_2");
    const intent = intentId(text(await t.call("bots_overview", {}, bot)), "Build A and B");
    const checks = (bVerdict: string, sources: number[]) => [
      { verdict: "pass", kind: "content", evidence: "A is there", sources },
      { verdict: bVerdict, kind: "content", evidence: "B is missing", sources },
    ];

    await t.call("bots_request_review", {}, bot);
    await t.call("bots_begin", {}, "thr_3");
    expect(isError(await t.call("bots_submit_review", { status: "complete", feedback: "B missing", checks: checks("fail", [intent]) }, "thr_3"))).toBe(true);
    await t.call("bots_submit_review", { status: "revise", feedback: "B missing", checks: checks("fail", [intent]) }, "thr_3");
    let overview = text(await t.call("bots_overview", {}, bot));
    expect(overview).toMatch(/cycle 2/i);

    await t.call("bots_dispatch", { intents: [{ summary: "Fix B" }] }, bot);
    await t.call("bots_record_fact", { facts: [observed("B fixed")] }, "thr_4");
    await t.call("bots_finish_intent", { status: "done", summary: "fixed" }, "thr_4");
    overview = text(await t.call("bots_overview", {}, bot));
    const fix = intentId(overview, "Fix B");
    await t.call("bots_request_review", {}, bot);
    await t.call("bots_begin", {}, "thr_5");
    // Earlier cycles' intents are not sources.
    expect(isError(await t.call("bots_submit_review", { status: "revise", feedback: "still", checks: checks("unknown", [intent]) }, "thr_5"))).toBe(true);
    const second = text(await t.call("bots_submit_review", { status: "revise", feedback: "still", checks: checks("unknown", [fix]) }, "thr_5"));
    expect(second).toMatch(/failed two reviews in a row/);
  });

  it("reminds an idle worker up to 3 times before exhausting; a failed thread is blocked and notifies the bot", async () => {
    vi.useFakeTimers();
    try {
      const t = await setup();
      const bot = await startRun(t, { parallel: 1 });
      await t.call("bots_set_goals", { add: ["Goal"] }, bot);
      await t.call("bots_dispatch", { intents: [{ summary: "First" }, { summary: "Second" }] }, bot);
      expect(t.spawns).toHaveLength(2);

      for (let i = 0; i < 3; i += 1) {
        await t.idle("thr_2", "I got halfway.");
        expect(t.spawns).toHaveLength(2);
        expect(t.sends.at(-1)!.threadId).toBe("thr_2");
        expect(t.sends.at(-1)!.mode).toBe("steer-if-active");
        expect(t.sends.at(-1)!.input[0]!.text).toMatch(/bots_finish_intent/);
        await vi.advanceTimersByTimeAsync(15_000);
      }

      await t.idle("thr_2", "I got halfway.");
      expect(t.spawns).toHaveLength(3);
      const output = text(await t.call("bots_worker_output", { intentId: intentId(text(await t.call("bots_overview", {}, bot)), "First") }, bot));
      expect(output).toContain("[exhausted]");
      expect(output).toContain("I got halfway.");

      await t.fail("thr_3", "boom");
      expect(text(await t.call("bots_overview", {}, bot))).toMatch(/blocked/);
      const botNotice = t.sends.filter((s) => s.threadId === bot).at(-1);
      expect(botNotice?.mode).toBe("steer-if-active");
      expect(botNotice?.input[0]!.text).toMatch(/failed.*boom/i);
    } finally {
      vi.useRealTimers();
    }
  });

  it("always sends steer-if-active messages for notifications, answers, steers, and reminders", async () => {
    const t = await setup();
    const bot = await startRun(t);
    await t.call("bots_set_goals", { add: ["Goal"] }, bot);
    await t.call("bots_dispatch", { intents: [{ summary: "Work" }] }, bot);

    // Bot steer to worker.
    await t.call("bots_steer", { intentId: intentId(text(await t.call("bots_overview", {}, bot)), "Work"), message: "focus" }, bot);
    // Worker idle reminder.
    await t.idle("thr_2");
    // Worker asks question; bot answers via tool.
    const asked1 = text(await t.call("bots_ask_user", { question: "Q1?" }, "thr_2"));
    await t.call("bots_answer", { questionId: Number(/#(\d+)/.exec(asked1)![1]), answer: "A1", fromUser: true }, bot);
    // Worker asks another question; user answers via CLI.
    const asked2 = text(await t.call("bots_ask_user", { question: "Q2?" }, "thr_2"));
    await t.harness.behavior.runCli(["answer", /#(\d+)/.exec(asked2)![1]!, "A2"], {});
    // CLI hint notifies bot.
    await t.harness.behavior.runCli(["hint", "r1", "steer", "bot"], {});

    // Finish worker, start reviewer, trigger reviewer idle reminder.
    await t.call("bots_record_fact", { facts: [observed("done")] }, "thr_2");
    await t.call("bots_finish_intent", { status: "done", summary: "done" }, "thr_2");
    await t.call("bots_request_review", {}, bot);
    await t.idle("thr_3");

    expect(t.sends.length).toBeGreaterThanOrEqual(6);
    for (const send of t.sends) {
      expect(send.mode).toBe("steer-if-active");
    }
  });

  it("reads real failure causes, retries transient errors with backoff, and notifies the bot on worker and reviewer failures", async () => {
    vi.useFakeTimers();
    try {
      const t = await setup();
      const bot = await startRun(t);
      await t.call("bots_set_goals", { add: ["Goal"] }, bot);
      await t.call("bots_dispatch", { intents: [{ summary: "Worker A" }] }, bot);

      // Worker fails with undefined error, real cause is transient network ECONNRESET in provider/error.
      t.threadEvents.set("thr_2", [
        { type: "provider/error", data: { message: "read ECONNRESET", errorInfo: { category: "connection-failed", httpStatusCode: null } } },
      ]);
      // 3 delayed retries for network errors: 60s, 5m, 10m.
      const networkDelays = [60_000, 300_000, 600_000];
      for (let i = 0; i < networkDelays.length; i += 1) {
        await t.fail("thr_2", undefined);
        expect(t.retries).toHaveLength(i);
        expect(text(await t.call("bots_overview", {}, bot))).toMatch(/\[running/);
        expect(t.sends.filter((s) => s.threadId === bot)).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(networkDelays[i]! - 1);
        expect(t.retries).toHaveLength(i);
        await vi.advanceTimersByTimeAsync(1);
        expect(t.retries).toHaveLength(i + 1);
        expect(t.retries[i]).toMatchObject({ threadId: "thr_2" });
        expect(t.retries[i]!.reason).toContain("read ECONNRESET");
      }

      // Fourth failure exhausts network retries: marks blocked with real cause and notifies bot.
      await t.fail("thr_2", undefined);
      expect(t.retries).toHaveLength(3);
      const overviewAfterWorker = text(await t.call("bots_overview", {}, bot));
      expect(overviewAfterWorker).toMatch(/\[blocked/);
      expect(overviewAfterWorker).toContain("read ECONNRESET");
      expect(overviewAfterWorker).not.toContain("unknown error");
      const workerNotice = t.sends.filter((s) => s.threadId === bot).at(-1);
      expect(workerNotice?.mode).toBe("steer-if-active");
      expect(workerNotice?.input[0]!.text).toContain("read ECONNRESET");

      // Non-transient failure with undefined error falls back to thread output and is not retried.
      await t.call("bots_dispatch", { intents: [{ summary: "Worker B" }] }, bot);
      t.threadOutputs.set("thr_3", "Fatal syntax error in config");
      await t.fail("thr_3", null);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(t.retries).toHaveLength(3);
      const overviewAfterB = text(await t.call("bots_overview", {}, bot));
      expect(overviewAfterB).toContain("Fatal syntax error in config");

      // Reviewer dies on transient non-network 503 with undefined error: retries once after 60s, fails + notifies bot on second.
      await t.call("bots_request_review", {}, bot);
      const reviewer = "thr_4";
      t.threadEvents.set(reviewer, [
        { type: "provider/error", data: { message: "HTTP 503 Service Unavailable", errorInfo: { category: "internal", httpStatusCode: 503 } } },
      ]);
      await t.fail(reviewer, undefined);
      expect(t.retries).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(t.retries).toHaveLength(4);
      expect(t.retries[3]).toMatchObject({ threadId: reviewer });
      expect(text(await t.call("bots_overview", {}, bot))).toMatch(/Review of cycle 1/);

      await t.fail(reviewer, undefined);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(t.retries).toHaveLength(4);
      const overviewAfterReview = text(await t.call("bots_overview", {}, bot));
      expect(overviewAfterReview).toMatch(/\[failed\].*Review of cycle 1/);
      expect(overviewAfterReview).toContain("HTTP 503 Service Unavailable");
      const reviewNotice = t.sends.filter((s) => s.threadId === bot).at(-1);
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
      const bot = await startRun(t);
      await t.call("bots_set_goals", { add: ["Goal"] }, bot);
      await t.call("bots_dispatch", { intents: [{ summary: "Network worker" }] }, bot);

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
      expect(t.sends.filter((s) => s.threadId === bot)).toHaveLength(0);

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

      // Fourth failure gives up, records ENOTFOUND in the intent error and bot notification.
      await t.fail("thr_2", "Provider error");
      const overview = text(await t.call("bots_overview", {}, bot));
      expect(overview).toMatch(/\[blocked/);
      expect(overview).toContain("ENOTFOUND");
      const workerId = intentId(overview, "Network worker");
      const workerNode = text(await t.call("bots_node", { id: workerId }, bot));
      expect(workerNode).toContain("ENOTFOUND");
      const botNotice = t.sends.filter((s) => s.threadId === bot).at(-1);
      expect(botNotice?.input[0]!.text).toContain("ENOTFOUND");

      // Permanent auth error behind generic "Provider error" must NOT be retried even if an earlier willRetry event existed.
      await t.call("bots_dispatch", { intents: [{ summary: "Auth worker" }] }, bot);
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
      const authOverview = text(await t.call("bots_overview", {}, bot));
      expect(authOverview).toContain("401 Unauthorized: invalid x-api-key");
      expect(t.archived).toContain("thr_3");
      const authNotice = t.sends.filter((s) => s.threadId === bot).at(-1);
      expect(authNotice?.input[0]!.text).toContain("401 Unauthorized: invalid x-api-key");

      // Reviewer path: turn/completed holding ENOTFOUND behind generic "Provider error" retries with delay and reports ENOTFOUND if exhausted.
      await t.call("bots_request_review", {}, bot);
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
      const reviewOverview = text(await t.call("bots_overview", {}, bot));
      expect(reviewOverview).toMatch(/\[failed\].*Review of cycle 1/);
      expect(reviewOverview).toContain("ENOTFOUND");
      const reviewNotice = t.sends.filter((s) => s.threadId === bot).at(-1);
      expect(reviewNotice?.input[0]!.text).toContain("ENOTFOUND");
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads ENOTFOUND from thread output when events are generic, and cancels pending retries when the run stops", async () => {
    vi.useFakeTimers();
    try {
      const t = await setup();
      const bot = await startRun(t);
      await t.call("bots_set_goals", { add: ["Goal"] }, bot);
      await t.call("bots_dispatch", { intents: [{ summary: "Output fallback worker" }] }, bot);

      t.threadEvents.set("thr_2", [
        { type: "provider/error", data: { message: "Provider error", errorInfo: { category: "unknown", httpStatusCode: null } } },
      ]);
      t.threadOutputs.set("thr_2", "API Error: Can't reach the API server (ENOTFOUND)");

      await t.fail("thr_2", "Provider error");
      expect(t.retries).toHaveLength(0);
      expect(text(await t.call("bots_overview", {}, bot))).toMatch(/\[running/);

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
      const bot = await startRun(t);
      await t.call("bots_set_goals", { add: ["Goal"] }, bot);
      await t.call("bots_dispatch", { intents: [{ summary: "Long suite" }] }, bot);

      // Background task is running on the worker thread.
      t.threadEvents.set("thr_2", [
        { type: "item/started", data: { item: { id: "bg_1", type: "backgroundTask", taskStatus: "running" } } },
      ]);
      for (let i = 0; i < 4; i += 1) {
        await t.idle("thr_2", "Waiting for tests...");
        await vi.advanceTimersByTimeAsync(15_000);
      }
      // Still running (not exhausted) because background reminders did not consume RETRY_LIMIT.
      expect(text(await t.call("bots_overview", {}, bot))).toMatch(/\[running/);
      expect(t.sends.at(-1)!.mode).toBe("steer-if-active");
      expect(t.sends.at(-1)!.input[0]!.text).toMatch(/background job is still running/i);

      // Once the background task completes, normal idle retries (3) apply before exhaustion.
      t.threadEvents.set("thr_2", [
        { type: "item/backgroundTask/completed", data: { item: { id: "bg_1", type: "backgroundTask", taskStatus: "completed" } } },
        { type: "item/started", data: { item: { id: "bg_1", type: "backgroundTask", taskStatus: "running" } } },
      ]);
      for (let i = 0; i < 3; i += 1) {
        await t.idle("thr_2", "Done waiting.");
        expect(text(await t.call("bots_overview", {}, bot))).toMatch(/\[running/);
        await vi.advanceTimersByTimeAsync(15_000);
      }
      await t.idle("thr_2", "Still forgot.");
      expect(text(await t.call("bots_overview", {}, bot))).toMatch(/\[exhausted/);

      // Same for a reviewer with an active background agent/command.
      await t.call("bots_request_review", {}, bot);
      for (let i = 0; i < 4; i += 1) {
        await t.idle("thr_3", "Waiting for suite...", { activeBackgroundAgentCount: 1 });
        await vi.advanceTimersByTimeAsync(15_000);
      }
      expect(text(await t.call("bots_overview", {}, bot))).toMatch(/\[running\] Review of cycle 1/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not remind, exhaust, or archive a manually stopped worker, reviewer, or bot", async () => {
    vi.useFakeTimers();
    try {
      const t = await setup();
      const bot = await startRun(t);
      await t.call("bots_set_goals", { add: ["Goal"] }, bot);
      await t.call("bots_dispatch", { intents: [{ summary: "Long test run" }] }, bot);
      const worker = "thr_2";
      const workerId = intentId(text(await t.call("bots_overview", {}, bot)), "Long test run");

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
      const botNotices = t.sends.filter((s) => s.threadId === bot);
      expect(botNotices).toHaveLength(1);
      expect(botNotices[0]!.input[0]!.text).toContain(`[Bots] The worker of intent #${workerId} was stopped manually mid-turn`);

      const workerNodeText = text(await t.call("bots_node", { id: workerId }, bot));
      expect(workerNodeText).toContain("[running]");
      expect(workerNodeText).toContain('"interruptedAt": 1795890614889');
      expect(workerNodeText).not.toContain('"retries"');

      // After the worker resumes and later finishes a turn normally without bots_finish_intent,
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
      expect(text(await t.call("bots_overview", {}, bot))).toMatch(/\[exhausted/);
      expect(t.archived).toEqual([worker]);

      // Manually stopped bot does not receive a stall nudge.
      const botSendsBefore = t.sends.filter((s) => s.threadId === bot).length;
      t.threadEvents.set(bot, [
        { seq: 21, createdAt: 1795890800000, type: "turn/completed", data: { status: "interrupted" } },
        { seq: 20, createdAt: 1795890799990, type: "system/thread/interrupted", data: { reason: "manual-stop" } },
      ]);
      await t.idle(bot);
      expect(t.sends.filter((s) => s.threadId === bot)).toHaveLength(botSendsBefore);

      // Once the bot runs again and ends normally, the stall nudge works as expected.
      await t.active(bot);
      t.threadEvents.set(bot, [
        { seq: 31, createdAt: 1795890850000, type: "turn/completed", data: { status: "completed" } },
        { seq: 30, createdAt: 1795890820000, type: "turn/started", data: {} },
      ]);
      await t.idle(bot);
      expect(t.sends.filter((s) => s.threadId === bot)).toHaveLength(botSendsBefore + 1);

      // Manually stopped reviewer stays running, is not archived, gets no reminder, and notifies the bot once.
      await t.call("bots_request_review", {}, bot);
      const reviewer = "thr_3";
      t.threadEvents.set(reviewer, [
        { seq: 11, createdAt: 1795890900000, type: "turn/completed", data: { status: "interrupted" } },
        { seq: 10, createdAt: 1795890899990, type: "system/thread/interrupted", data: { reason: "manual-stop" } },
      ]);
      const botSendsBeforeReview = t.sends.filter((s) => s.threadId === bot).length;
      await t.idle(reviewer);
      await t.idle(reviewer);
      expect(t.sends.filter((s) => s.threadId === reviewer)).toHaveLength(0);
      expect(t.archived).toEqual([worker]);
      expect(text(await t.call("bots_overview", {}, bot))).toMatch(/\[running\] Review of cycle 1/);
      const reviewNotices = t.sends.filter((s) => s.threadId === bot).slice(botSendsBeforeReview);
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
      const bot = await startRun(t);
      await t.call("bots_set_goals", { add: ["Goal"] }, bot);
      await t.call("bots_dispatch", { intents: [{ summary: "Rapidly stopped worker" }] }, bot);
      const worker = "thr_2";
      const workerId = intentId(text(await t.call("bots_overview", {}, bot)), "Rapidly stopped worker");

      // Even without explicit system/thread/interrupted events, turns ending immediately after reminders
      // in a short window must trip the rapid-idle guard instead of exhausting the intent.
      await t.idle(worker);
      await vi.advanceTimersByTimeAsync(3_000);
      await t.idle(worker);
      await vi.advanceTimersByTimeAsync(2_000);
      await t.idle(worker);

      expect(t.archived).toEqual([]);
      const nodeText = text(await t.call("bots_node", { id: workerId }, bot));
      expect(nodeText).toContain("[running]");
      expect(nodeText).toContain('"interruptedReason": "rapid-idle"');
      expect(nodeText).toContain('"retries": 0');
      expect(t.sends.filter((s) => s.threadId === worker)).toHaveLength(2);
      expect(t.sends.filter((s) => s.threadId === bot)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("resumes interrupted live intents and reviews once after a restart, and never resumes canceled runs", async () => {
    vi.useFakeTimers();
    try {
      const t = await setup();
      const bot = await startRun(t);
      await t.call("bots_set_goals", { add: ["Goal"] }, bot);
      await t.call("bots_dispatch", { intents: [{ summary: "Worker interrupted before reload" }, { summary: "Worker still active" }] }, bot);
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
      await t.call("bots_record_fact", { facts: [observed("Work done")] }, interruptedWorker);
      await t.call("bots_finish_intent", { status: "done", summary: "Done" }, interruptedWorker);
      await t.call("bots_record_fact", { facts: [observed("Second done")] }, activeWorker);
      await t.call("bots_finish_intent", { status: "done", summary: "Second done" }, activeWorker);
      await t.call("bots_request_review", {}, bot);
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
    const bot = await startRun(t, { checks: "once" });
    await t.call("bots_set_goals", { add: ["Goal"] }, bot);

    // Findings-only intent starting with Verify consumes the cycle's single check slot.
    expect(isError(await t.call("bots_dispatch", { intents: [{ summary: "Verify the current baseline" }] }, bot))).toBe(false);
    // A second findings-only check-worded intent without check: false is refused.
    expect(isError(await t.call("bots_dispatch", { intents: [{ summary: "Check the error paths" }] }, bot))).toBe(true);
    // Explicit check: false overrides wording even with no writes.
    expect(isError(await t.call("bots_dispatch", { intents: [{ summary: "Check the error paths", check: false }] }, bot))).toBe(false);
    // An intent with writes is not treated as a check by wording alone.
    expect(
      isError(await t.call("bots_dispatch", { intents: [{ summary: "Verify and fix parser edge cases", writes: ["src/parser.ts"] }] }, bot)),
    ).toBe(false);
    // Explicit check: true still counts as a check even with writes.
    expect(
      isError(await t.call("bots_dispatch", { intents: [{ summary: "Write smoke harness", writes: ["src/smoke.ts"], check: true }] }, bot)),
    ).toBe(true);
  });

  it("allows proving a goal with a fromUser hint and raised todo/prove limits", async () => {
    const t = await setup();
    const bot = await startRun(t);
    await t.call("bots_set_goals", { add: ["Acceptable latency"] }, bot);
    const [goal] = goalIds(text(await t.call("bots_overview", {}, bot)));

    const botHint = text(await t.call("bots_hint", { text: "Looks fine to me" }, bot));
    const botHintId = Number(/Hint #(\d+)/.exec(botHint)![1]);
    expect(isError(await t.call("bots_prove_goal", { goalId: goal, evidence: [botHintId], reason: "bot says ok" }, bot))).toBe(true);

    const userHint = text(await t.call("bots_hint", { text: "Accept the 5ms regression", fromUser: true }, bot));
    const userHintId = Number(/Hint #(\d+)/.exec(userHint)![1]);
    const longReason = "User explicitly accepted the regression: " + "x".repeat(1400);
    expect(isError(await t.call("bots_prove_goal", { goalId: goal, evidence: [userHintId], reason: longReason }, bot))).toBe(false);

    const longTodo = "Step: " + "y".repeat(500);
    expect(isError(await t.call("bots_todo", { items: [{ text: longTodo, status: "pending" }] }, bot))).toBe(false);
  });

  it("routes questions and answers between worker, bot, and user", async () => {
    const t = await setup();
    const bot = await startRun(t);
    await t.call("bots_set_goals", { add: ["Goal"] }, bot);
    await t.call("bots_dispatch", { intents: [{ summary: "Pick a cache dir" }] }, bot);
    const asked = text(await t.call("bots_ask_user", { question: "Which cache dir?" }, "thr_2"));
    const questionId = /#(\d+)/.exec(asked)![1]!;
    const cli = await t.harness.behavior.runCli(["answer", questionId, "Use", ".cache"], {});
    expect(cli.exitCode).toBe(0);
    expect(t.sends.find((s) => s.threadId === "thr_2")?.input[0]!.text).toContain("Use .cache");
    expect(isError(await t.call("bots_record_fact", { facts: [observed("Cache dir is .cache")] }, "thr_2"))).toBe(false);
  });

  it("tells the bot at once about a question, by audience, with the call that answers it", async () => {
    const t = await setup();
    const bot = await startRun(t);
    await t.call("bots_set_goals", { add: ["Goal"] }, bot);
    await t.call("bots_dispatch", { intents: [{ summary: "Pick a cache dir" }] }, bot);
    const worker = "thr_2";
    const toBot = () => t.sends.filter((s) => s.threadId === bot).map((s) => s.input[0]!.text);

    const asked = text(await t.call("bots_ask_bot", { question: "May I also change the CI config?", context: "The cache key lives there." }, worker));
    expect(asked).toMatch(/the bot was told/);
    const first = Number(/#(\d+)/.exec(asked)![1]);
    expect(toBot().at(-1)).toContain(`asks you question #${first}`);
    expect(toBot().at(-1)).toContain("The cache key lives there.");
    expect(toBot().at(-1)).toContain(`bots_answer({ questionId: ${first}, answer: "..." })`);
    expect(text(await t.call("bots_overview", {}, bot))).toMatch(new RegExp(`#${first} \\(intent #\\d+, for the bot`));
    // The intent waits, so a second question and a message are refused.
    expect(isError(await t.call("bots_ask_bot", { question: "Another?" }, worker))).toBe(true);
    await t.call("bots_answer", { questionId: first, answer: "Yes, CI config is in scope." }, bot);
    expect(t.sends.filter((s) => s.threadId === worker).at(-1)!.input[0]!.text).toMatch(/The bot answered[^]*CI config is in scope/);

    const second = Number(/#(\d+)/.exec(text(await t.call("bots_ask_user", { question: "Which cache dir?" }, worker)))![1]);
    expect(toBot().at(-1)).toContain(`asks the user question #${second}`);
    expect(toBot().at(-1)).toContain("fromUser: true");
    expect(text(await t.call("bots_overview", {}, bot))).toMatch(new RegExp(`#${second} \\(intent #\\d+, for the user`));
    const view = (await t.harness.behavior.callRpc("board", { threadId: bot })) as BoardView;
    expect(view.nodes.filter((n) => n.kind === "question").map((n) => n.data.audience)).toEqual(["bot", "user"]);
  });

  it("reminds the bot once of a question that stays open, and never after an answer", async () => {
    vi.useFakeTimers();
    try {
      const t = await setup({ settings: { questionReminderMinutes: 5 } });
      const bot = await startRun(t, { parallel: 2 });
      await t.call("bots_set_goals", { add: ["Goal"] }, bot);
      await t.call("bots_dispatch", { intents: [{ summary: "First" }, { summary: "Second" }] }, bot);
      const reminders = () => t.sends.filter((s) => s.threadId === bot && /has been open for/.test(s.input[0]!.text));

      const slow = Number(/#(\d+)/.exec(text(await t.call("bots_ask_bot", { question: "Slow one?" }, "thr_2")))![1]);
      const quick = Number(/#(\d+)/.exec(text(await t.call("bots_ask_user", { question: "Quick one?" }, "thr_3")))![1]);
      await t.call("bots_answer", { questionId: quick, answer: "Yes", fromUser: true }, bot);

      await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
      expect(reminders()).toHaveLength(0);
      // A reload keeps the clock: the reminder still fires five minutes after the question.
      await t.reload();
      await vi.advanceTimersByTimeAsync(1);
      expect(reminders()).toHaveLength(1);
      expect(reminders()[0]!.input[0]!.text).toContain(`Question #${slow}`);
      expect(reminders()[0]!.input[0]!.text).toContain(`bots_answer({ questionId: ${slow}, answer: "..." })`);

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
      const bot = await startRun(t);
      await t.call("bots_set_goals", { add: ["Goal"] }, bot);
      await t.call("bots_dispatch", { intents: [{ summary: "First" }] }, bot);
      await t.call("bots_ask_bot", { question: "Anyone?" }, "thr_2");
      await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
      expect(t.sends.some((s) => /has been open for/.test(s.input[0]!.text))).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("wakes the bot on an urgent hint, up to three per intent", async () => {
    const t = await setup();
    const bot = await startRun(t);
    await t.call("bots_set_goals", { add: ["Goal"] }, bot);
    await t.call("bots_dispatch", { intents: [{ summary: "Profile the build" }] }, bot);
    const worker = "thr_2";
    const toBot = () => t.sends.filter((s) => s.threadId === bot);

    expect(text(await t.call("bots_hint", { text: "The docs folder is stale" }, worker))).toMatch(/recorded for the bot/);
    expect(toBot()).toHaveLength(0);

    const urgent = text(await t.call("bots_hint", { text: "The cache step is never reached, so caching it gains nothing", urgent: true }, worker));
    expect(urgent).toMatch(/the bot was told now/);
    expect(toBot()).toHaveLength(1);
    expect(toBot()[0]!.input[0]!.text).toMatch(/Urgent hint #\d+ from the worker of intent #\d+[^]*never reached/);
    expect(text(await t.call("bots_overview", {}, bot))).toMatch(/urgent\] The cache step is never reached/);

    // A repeat adds nothing and wakes no one.
    expect(text(await t.call("bots_hint", { text: "the cache step is never reached so caching it gains nothing", urgent: true }, worker))).toMatch(/already says this/);
    expect(toBot()).toHaveLength(1);

    await t.call("bots_hint", { text: "Second urgent finding", urgent: true }, worker);
    await t.call("bots_hint", { text: "Third urgent finding", urgent: true }, worker);
    const fourth = await t.call("bots_hint", { text: "Fourth urgent finding", urgent: true }, worker);
    expect(isError(fourth)).toBe(true);
    expect(text(fourth)).toMatch(/limit/);
    expect(toBot()).toHaveLength(3);
    // The bot's own hints never count as urgent.
    await t.call("bots_hint", { text: "Bot note", urgent: true }, bot);
    expect(toBot()).toHaveLength(3);
  });

  it("delivers a message between running workers and records it on the board", async () => {
    const t = await setup();
    const bot = await startRun(t, { parallel: 2 });
    await t.call("bots_set_goals", { add: ["Goal"] }, bot);
    await t.call(
      "bots_dispatch",
      { intents: [{ key: "api", summary: "Write the API client" }, { summary: "Write the API server" }, { summary: "Write the docs", dependsOn: ["api"] }] },
      bot,
    );
    const overview = text(await t.call("bots_overview", {}, bot));
    const [client, server, docs] = ["Write the API client", "Write the API server", "Write the docs"].map((x) => intentId(overview, x));
    const a = "thr_2";
    const b = "thr_3";

    const sent = text(await t.call("bots_message", { toIntent: server, message: "I call the route GET /v2/items; please keep that name." }, a));
    expect(sent).toMatch(new RegExp(`Message #\\d+ delivered to the worker of intent #${server}`));
    const delivered = t.sends.filter((s) => s.threadId === b).at(-1)!;
    expect(delivered.mode).toBe("steer-if-active");
    expect(delivered.input[0]!.text).toContain("GET /v2/items");
    expect(delivered.input[0]!.text).toContain("not an instruction");
    expect(delivered.input[0]!.text).toContain(`bots_message({ toIntent: ${client}, message: "..." })`);
    // The bot is not woken, but its overview and Crew details show the message.
    expect(t.sends.filter((s) => s.threadId === bot)).toHaveLength(0);
    expect(text(await t.call("bots_overview", {}, bot))).toContain(`intent #${client} to intent #${server}: I call the route`);
    const view = (await t.harness.behavior.callRpc("board", { threadId: bot })) as BoardView;
    expect(view.nodes.find((n) => n.kind === "message")?.data).toMatchObject({ fromIntent: client, toIntent: server });

    // No message to yourself, to a queued intent, or from a bot or a waiting worker.
    expect(isError(await t.call("bots_message", { toIntent: client, message: "x" }, a))).toBe(true);
    expect(text(await t.call("bots_message", { toIntent: docs, message: "x" }, a))).toMatch(/is queued/);
    expect(isError(await t.call("bots_message", { toIntent: server, message: "x" }, bot))).toBe(true);
    await t.call("bots_ask_bot", { question: "Wait?" }, b);
    expect(text(await t.call("bots_message", { toIntent: client, message: "x" }, b))).toMatch(/is waiting, not running/);
    expect(text(await t.call("bots_message", { toIntent: server, message: "x" }, a))).toMatch(/is waiting/);

    // A message is not a result: the sender still needs a fact to finish as done.
    expect(isError(await t.call("bots_finish_intent", { status: "done", summary: "client written" }, a))).toBe(true);
  });

  it("caps the messages one intent may send", async () => {
    const t = await setup();
    const bot = await startRun(t, { parallel: 2 });
    await t.call("bots_set_goals", { add: ["Goal"] }, bot);
    await t.call("bots_dispatch", { intents: [{ summary: "Left half" }, { summary: "Right half" }] }, bot);
    const right = intentId(text(await t.call("bots_overview", {}, bot)), "Right half");
    for (let i = 0; i < 10; i += 1) {
      expect(isError(await t.call("bots_message", { toIntent: right, message: `note ${i}` }, "thr_2"))).toBe(false);
    }
    const over = await t.call("bots_message", { toIntent: right, message: "one more" }, "thr_2");
    expect(isError(over)).toBe(true);
    expect(text(over)).toMatch(/limit/);
  });

  it("requires a handover to finish blocked or exhausted, and gives it to the intent that continues", async () => {
    const t = await setup();
    const bot = await startRun(t);
    await t.call("bots_set_goals", { add: ["Goal"] }, bot);
    await t.call("bots_dispatch", { intents: [{ summary: "Port the parser" }] }, bot);
    const worker = "thr_2";
    const refused = await t.call("bots_finish_intent", { status: "exhausted", summary: "Half ported." }, worker);
    expect(isError(refused)).toBe(true);
    expect(text(refused)).toMatch(/needs a handover/);
    const handover = {
      nextTask: "Port parseBlock in src/parser.ts",
      state: "parseInline is ported and tested; parseBlock is untouched.",
      rejected: "A regex tokenizer: it fails on nested quotes.",
      openQuestions: "Whether tabs count as indentation.",
    };
    expect(isError(await t.call("bots_finish_intent", { status: "exhausted", summary: "Half ported.", handover }, worker))).toBe(false);

    const overview = text(await t.call("bots_overview", {}, bot));
    const first = intentId(overview, "Port the parser");
    expect(overview).toContain("handover, next task: Port parseBlock in src/parser.ts");
    // continues takes only intents that ended early.
    expect(isError(await t.call("bots_dispatch", { intents: [{ summary: "Bad", continues: [goalIds(overview)[0]] }] }, bot))).toBe(true);

    await t.call("bots_dispatch", { intents: [{ summary: "Finish porting the parser", continues: [first] }] }, bot);
    const brief = t.spawns.at(-1)!.prompt;
    expect(brief).toContain("## Handover");
    expect(brief).toContain(`Intent #${first} [exhausted]`);
    expect(brief).toContain("Next task: Port parseBlock in src/parser.ts");
    expect(brief).toContain("State: parseInline is ported and tested");
    expect(brief).toContain("Rejected approaches: A regex tokenizer");
    expect(brief).toContain("Open questions: Whether tabs count");
    expect(brief).not.toContain("Decisions:");
    expect(text(await t.call("bots_overview", {}, bot))).toMatch(new RegExp(`Finish porting the parser; continues #${first}`));
    // A live intent cannot be continued.
    const second = intentId(text(await t.call("bots_overview", {}, bot)), "Finish porting");
    expect(text(await t.call("bots_dispatch", { intents: [{ summary: "Third", continues: [second] }] }, bot))).toMatch(/is running; continues takes/);
  });

  it("falls back to the report when a continued intent left no handover", async () => {
    vi.useFakeTimers();
    try {
      const t = await setup();
      const bot = await startRun(t);
      await t.call("bots_set_goals", { add: ["Goal"] }, bot);
      await t.call("bots_dispatch", { intents: [{ summary: "Port the parser" }] }, bot);
      for (let i = 0; i < 4; i += 1) {
        await t.idle("thr_2", "I ported parseInline.");
        await vi.advanceTimersByTimeAsync(15_000);
      }
      const first = intentId(text(await t.call("bots_overview", {}, bot)), "Port the parser");
      await t.call("bots_dispatch", { intents: [{ summary: "Finish porting the parser", continues: [first] }] }, bot);
      const brief = t.spawns.at(-1)!.prompt;
      expect(brief).toMatch(/It left no handover\. Report: I ported parseInline\./);
      expect(brief).toContain("bots_worker_output");
    } finally {
      vi.useRealTimers();
    }
  });

  it("nudges a stalled bot once per board state", async () => {
    const t = await setup();
    const bot = await startRun(t);
    await t.call("bots_set_goals", { add: ["Goal"] }, bot);
    await t.idle(bot);
    await t.idle(bot);
    expect(t.sends.filter((s) => s.threadId === bot)).toHaveLength(1);
    await t.call("bots_hint", { text: "new direction", fromUser: true }, bot);
    await t.idle(bot);
    expect(t.sends.filter((s) => s.threadId === bot)).toHaveLength(2);
  });

  it("lets the user steer, cancel, and clean up from the CLI", async () => {
    const t = await setup();
    const bot = await startRun(t);
    await t.call("bots_set_goals", { add: ["Goal"] }, bot);
    await t.call("bots_dispatch", { intents: [{ summary: "Work" }] }, bot);
    expect((await t.harness.behavior.runCli(["runs"], {})).stdout).toContain("r1");
    expect((await t.harness.behavior.runCli(["hint", "r1", "try", "esbuild"], {})).stdout).toMatch(/Guidance #\d+/);
    expect(t.sends.at(-1)!.threadId).toBe(bot);
    expect((await t.harness.behavior.runCli(["show", "r1"], {})).stdout).toContain("try esbuild");
    expect((await t.harness.behavior.runCli(["cleanup", "r1"], {})).exitCode).not.toBe(0);
    const cancel = await t.harness.behavior.runCli(["cancel", "r1"], {});
    expect(cancel.stdout).toMatch(/canceled; stopped 2 threads/);
    expect(t.stops).toEqual(["thr_2", bot]);
    expect((await t.harness.behavior.runCli(["runs"], {})).stdout).not.toContain("r1 ");
    expect((await t.harness.behavior.runCli(["worktrees", "r1"], {})).stdout).toContain("thr_2");
    expect(t.archived).toEqual(["thr_2"]);
    expect((await t.harness.behavior.runCli(["cleanup", "r1"], {})).stdout).toMatch(/already archived/i);
    expect(t.archived).toEqual(["thr_2"]);
  });

  it("archives worker and reviewer sub-threads once they are done being used", async () => {
    const t = await setup();
    const bot = await startRun(t);
    await t.call("bots_set_goals", { add: ["Goal"] }, bot);
    await t.call(
      "bots_dispatch",
      { intents: [{ summary: "Task A" }, { summary: "Task B" }, { summary: "Task C" }] },
      bot,
    );
    const workerA = "thr_2";
    const workerB = "thr_3";
    const workerC = "thr_4";

    // Write a file in the project checkout to verify auto-archive leaves it untouched.
    write(t.checkout, "shared-work.txt", "keep me\n");

    // A waiting worker going idle while waiting for an answer must NOT be archived.
    const asked = text(await t.call("bots_ask_user", { question: "Which mode?" }, workerA));
    await t.idle(workerA, "Waiting for answer.");
    expect(t.archived).toEqual([]);

    // After answer + finish_intent, archiving waits until the worker's turn ends (thread.idle).
    await t.call("bots_answer", { questionId: Number(/#(\d+)/.exec(asked)![1]), answer: "fast", fromUser: true }, bot);
    await t.call("bots_record_fact", { facts: [observed("Task A done")] }, workerA);
    await t.call("bots_finish_intent", { status: "done", summary: "A done" }, workerA);
    expect(t.archived).toEqual([]);
    await t.idle(workerA, "Done.");
    expect(t.archived).toEqual([workerA]);
    // Idempotent: another idle does not double-archive.
    await t.idle(workerA, "Done.");
    expect(t.archived).toEqual([workerA]);

    // Stopping a worker archives it immediately.
    const bId = intentId(text(await t.call("bots_overview", {}, bot)), "Task B");
    await t.call("bots_stop_intent", { intentId: bId, reason: "no longer needed" }, bot);
    expect(t.archived).toEqual([workerA, workerB]);

    // Transient network failure retries 3 times without archiving; fourth failure blocks and archives.
    for (let i = 0; i < 3; i += 1) {
      await t.fail(workerC, "ECONNRESET");
      expect(t.archived).toEqual([workerA, workerB]);
    }
    await t.fail(workerC, "ECONNRESET");
    expect(t.archived).toEqual([workerA, workerB, workerC]);

    // Reviewer is archived once its review is submitted and its turn ends.
    const aId = intentId(text(await t.call("bots_overview", {}, bot)), "Task A");
    await t.call("bots_request_review", {}, bot);
    const reviewer = "thr_5";
    await t.call("bots_begin", {}, reviewer);
    await t.call(
      "bots_submit_review",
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

    // Bot thread is never archived, and project checkout files remain untouched.
    await t.idle(bot, "Reporting to user.");
    expect(t.archived).not.toContain(bot);
    expect(readFileSync(join(t.checkout, "shared-work.txt"), "utf8")).toBe("keep me\n");
  });

  it("keeps a canceled run canceled while its bot is still mid-turn", async () => {
    const t = await setup();
    const bot = await startRun(t);
    await t.call("bots_set_goals", { add: ["Goal"] }, bot);
    const spawnsBefore = t.spawns.length;
    expect((await t.harness.behavior.runCli(["cancel", "r1"], {})).stdout).toMatch(/canceled; stopped 1 thread/);
    expect(t.stops).toEqual([bot]);
    // The bot's turn was already running and calls tools after the cancel.
    for (const [name, input] of [
      ["bots_dispatch", { intents: [{ summary: "Late work" }] }],
      ["bots_set_goals", { add: ["Late goal"] }],
      ["bots_request_review", {}],
    ] as const) {
      const result = await t.call(name, input, bot);
      expect(isError(result), `${name}: ${text(result)}`).toBe(true);
      expect(text(result)).toMatch(/canceled by the user/);
    }
    expect(t.spawns).toHaveLength(spawnsBefore);
    expect((await t.harness.behavior.runCli(["runs", "--all"], {})).stdout).toMatch(/r1\s+\[canceled\]/);
    // Finished-run tools still work, and the user can still reopen the run.
    expect(isError(await t.call("bots_cleanup", {}, bot))).toBe(false);
    expect((await t.harness.behavior.runCli(["goal", "r1", "User", "goal"], {})).exitCode).toBe(0);
    expect((await t.harness.behavior.runCli(["runs"], {})).stdout).toMatch(/r1\s+\[running\]/);
  });

  it("does not stop the bot when the bot cancels its own run", async () => {
    const t = await setup();
    const bot = await startRun(t);
    expect((await t.harness.behavior.runCli(["cancel", "r1"], { threadId: bot })).stdout).toMatch(/canceled; stopped 0 threads/);
    expect(t.stops).toEqual([]);
  });

  it("starts from the CLI with models and requires a project", async () => {
    const t = await setup();
    const missing = await t.harness.behavior.runCli(["start", "do", "it"], {});
    expect(missing.exitCode).not.toBe(0);
    const preview = await t.harness.behavior.runCli(["start", "do", "it", "--project", "proj_1", "--json"], {});
    expect(JSON.parse(preview.stdout)).toMatchObject({ allowCommit: false, parallel: 3, checkout: t.checkout });
    expect(t.spawns).toHaveLength(0);
    const ok = await t.harness.behavior.runCli(
      [
        "start", "do", "it", "--launch", "--project", "proj_1", "--goal", "A", "--deny", "No B", "--deadline", "2h",
        "--worker-provider", "codex", "--worker-model", "gpt-x", "--reviewers", "2", "--no-merge-gate", "--json",
      ],
      {},
    );
    expect(JSON.parse(ok.stdout)).toMatchObject({ runId: "r1", botThreadId: "thr_1" });
    const view = (await t.harness.behavior.callRpc("board", { threadId: "thr_1" })) as BoardView;
    expect(view.run.settings).toMatchObject({ reviewParts: 2, mergeGate: false });
    // Without a calling thread in the project, the bot works in the project checkout.
    expect(t.spawns[0]!.environment).toEqual({ type: "host", hostId: "host_local", workspace: { type: "unmanaged", path: null } });
    await t.call("bots_dispatch", { intents: [{ summary: "Do it" }] }, "thr_1");
    expect(t.spawns[1]).toMatchObject({ providerId: "codex", model: "gpt-x" });
  });

  it("gives every role without a model the calling thread's provider and model", async () => {
    const t = await setup();
    const bot = await startRun(t, { reviewer: { provider: "codex", model: "gpt-x" } });
    const caller = { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "high" };
    expect(t.spawns[0]).toMatchObject(caller);
    await t.call("bots_set_goals", { add: ["Goal"] }, bot);
    await t.call("bots_dispatch", { intents: [{ summary: "Work" }] }, bot);
    expect(t.spawns[1]).toMatchObject(caller);
    const view = (await t.harness.behavior.callRpc("board", { threadId: bot })) as BoardView;
    expect(view.run.settings.reviewer).toMatchObject({ provider: "codex", model: "gpt-x" });
  });

  it("changes the worker and reviewer models of a running run for threads that start later", async () => {
    const t = await setup();
    const bot = await startRun(t);
    await t.call("bots_set_goals", { add: ["Goal"] }, bot);
    await t.call("bots_dispatch", { intents: [{ summary: "First" }] }, bot);
    expect(t.spawns[1]).toMatchObject({ providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "high" });
    // A worker may not change models.
    expect(isError(await t.call("bots_set_models", { workers: [{ model: "gpt-x" }] }, "thr_2"))).toBe(true);
    expect(isError(await t.call("bots_set_models", {}, bot))).toBe(true);

    // An omitted field keeps its value.
    const changed = text(await t.call("bots_set_models", { workers: [{ model: "claude-sonnet-5-5", reasoningLevel: "medium" }] }, bot));
    expect(changed).toMatch(/claude-code \/ claude-sonnet-5-5 \/ reasoning medium/);
    expect(changed).toMatch(/1 running worker keeps its model/);
    await t.call("bots_dispatch", { intents: [{ summary: "Second" }] }, bot);
    expect(t.spawns[2]).toMatchObject({ providerId: "claude-code", model: "claude-sonnet-5-5", reasoningLevel: "medium" });
    expect(text(await t.call("bots_overview", {}, bot))).toContain("claude-sonnet-5-5");

    // A new provider drops the old provider's model and reasoning level.
    const cli = await t.harness.behavior.runCli(["models", "r1", "--worker-provider", "codex", "--reviewer-model", "gpt-r"], {});
    expect(cli.stdout).toMatch(/codex \/ default model/);
    expect(cli.stdout).not.toContain("bots_stop_intent");
    expect(t.sends.at(-1)).toMatchObject({ threadId: bot });
    expect(t.sends.at(-1)!.input[0]!.text).toContain("The user changed the run's models");
    await t.call("bots_dispatch", { intents: [{ summary: "Third" }] }, bot);
    expect(t.spawns[3]!.providerId).toBe("codex");
    expect(t.spawns[3]!.model).toBeUndefined();
    const shown = await t.harness.behavior.runCli(["models", "r1"], {});
    expect(shown.stdout).toContain("Workers: codex / default model");
    expect(shown.stdout).toContain("Reviewer: claude-code / gpt-r / reasoning high");

    await t.harness.behavior.runCli(["cancel", "r1"], {});
    expect((await t.harness.behavior.runCli(["models", "r1", "--worker-model", "gpt-x"], {})).exitCode).not.toBe(0);
  });

  it("supports optional per-intent worker and per-review reviewer target overrides", async () => {
    const t = await setup();
    const bot = await startRun(t, { parallel: 4 });
    await t.call("bots_set_goals", { add: ["Goal"] }, bot);

    // Omitting worker, or passing an empty object, uses the run's default worker target.
    await t.call(
      "bots_dispatch",
      {
        intents: [
          { summary: "Default worker" },
          { summary: "Empty override", worker: {} },
          { summary: "Partial override", worker: { model: "claude-sonnet-5-5", reasoningLevel: "low" } },
          { summary: "Provider override", worker: { provider: "codex" } },
        ],
      },
      bot,
    );
    const defaultTarget = { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "high" };
    expect(t.spawns[1]).toMatchObject(defaultTarget);
    expect(t.spawns[2]).toMatchObject(defaultTarget);
    expect(t.spawns[3]).toMatchObject({ providerId: "claude-code", model: "claude-sonnet-5-5", reasoningLevel: "low" });
    expect(t.spawns[4]!.providerId).toBe("codex");
    expect(t.spawns[4]!.model).toBeUndefined();
    expect(t.spawns[4]!.reasoningLevel).toBeUndefined();

    const overview = text(await t.call("bots_overview", {}, bot));
    expect(overview).toContain("worker claude-sonnet-5-5 / reasoning low");
    expect(overview).toContain("worker codex");

    // Stop live workers so we can test per-review overrides.
    for (const id of [2, 3, 4, 5]) {
      await t.call("bots_stop_intent", { intentId: id, reason: "done testing dispatch" }, bot);
    }

    // Request a review with an explicit reviewer override.
    await t.call(
      "bots_request_review",
      { reviewer: { provider: "codex", model: "gpt-5.5", reasoningLevel: "medium" } },
      bot,
    );
    expect(t.spawns[5]).toMatchObject({ providerId: "codex", model: "gpt-5.5", reasoningLevel: "medium" });
    expect(text(await t.call("bots_overview", {}, bot))).toContain("codex / gpt-5.5 / reasoning medium");

    // Submit a revise verdict so we can start a second review without an override.
    await t.call("bots_begin", {}, "thr_6");
    await t.call(
      "bots_submit_review",
      {
        status: "revise",
        feedback: "Try again",
        checks: [{ verdict: "fail", kind: "content", evidence: "not ready", commands: [], sources: [] }],
      },
      "thr_6",
    );

    // The run's default reviewer target is unchanged when reviewer is omitted or empty.
    await t.call("bots_request_review", { reviewer: {} }, bot);
    expect(t.spawns[6]).toMatchObject(defaultTarget);
  });

  it("ignores a calling thread from another project", async () => {
    const t = await setup();
    await t.harness.behavior.runCli(["start", "do", "it", "--launch", "--project", "proj_1"], { threadId: "thr_elsewhere" } as never);
    // A caller in the same project would lend its checkout and provider.
    await t.harness.behavior.runCli(["start", "do", "it", "--launch", "--project", "proj_1"], { threadId: "thr_origin" } as never);
    expect(t.spawns[1]).toMatchObject({ environment: { type: "reuse", environmentId: "env_1" }, providerId: "claude-code" });
    expect(t.spawns[0]!.environment).toEqual({ type: "host", hostId: "host_local", workspace: { type: "unmanaged", path: null } });
    expect(t.spawns[0]!.providerId).toBeUndefined();
  });
});

describe("bots at scale", () => {
  const finish = async (t: T, thread: string, summary: string) => {
    await t.call("bots_record_fact", { facts: [observed(`${summary} was measured`)] }, thread);
    const result = await t.call("bots_finish_intent", { status: "done", summary }, thread);
    expect(isError(result), text(result)).toBe(false);
  };
  const toBot = (t: T, bot: string) => t.sends.filter((s) => s.threadId === bot).map((s) => s.input[0]!.text);

  it("accepts up to 16 parallel workers", async () => {
    const t = await setup();
    await expect(t.call("bots_prepare", { request: "Too wide", parallel: 17 }, "thr_origin")).rejects.toThrow(/<=16/);
    const bot = await startRun(t, { parallel: 16 });
    expect(text(await t.call("bots_overview", {}, bot))).toMatch(/up to 16 workers at once/);
  });

  it("tells the bot of finished intents in one message per batch window", async () => {
    vi.useFakeTimers();
    try {
      const t = await setup();
      const bot = await startRun(t, { goals: ["Goal"], parallel: 3 });
      await t.call("bots_dispatch", { intents: [{ summary: "First" }, { summary: "Second" }, { summary: "Third" }] }, bot);
      // bb's own wake on every child turn is off: the plugin sends the results.
      expect(t.spawns.slice(1).map((s) => s.parentNotifications)).toEqual(["stuck", "stuck", "stuck"]);

      await finish(t, "thr_2", "one");
      await vi.advanceTimersByTimeAsync(5_000);
      await finish(t, "thr_3", "two");
      expect(toBot(t, bot)).toHaveLength(0);
      // The window runs from the oldest result.
      await vi.advanceTimersByTimeAsync(14_000);
      expect(toBot(t, bot)).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(toBot(t, bot)).toHaveLength(1);
      const digest = toBot(t, bot)[0]!;
      expect(digest).toContain("bots_edit_outline");
      expect(digest).toMatch(/^\[Bots\] Run r1, 2 results:/);
      expect(digest).toMatch(/Intent #\d+ \(First\) is done\. Report: one/);
      expect(digest).toMatch(/Intent #\d+ \(Second\) is done\. Report: two/);
      expect(digest).toMatch(/Still at work: #\d+\. Queued: 0\./);

      // The last result goes out at once: nothing else would wake the bot.
      await finish(t, "thr_4", "three");
      expect(toBot(t, bot)).toHaveLength(2);
      expect(toBot(t, bot)[1]).toMatch(/1 result:[^]*\(Third\) is done[^]*No intent is running or queued now\./);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(toBot(t, bot)).toHaveLength(2);

      // An ending that needs a decision does not wait for the window.
      await t.call("bots_dispatch", { intents: [{ summary: "Fourth" }, { summary: "Fifth" }] }, bot);
      const blocked = await t.call(
        "bots_finish_intent",
        { status: "blocked", summary: "The registry is down.", handover: { nextTask: "Retry the install", state: "Nothing is installed." } },
        "thr_5",
      );
      expect(isError(blocked), text(blocked)).toBe(false);
      expect(toBot(t, bot)).toHaveLength(3);
      expect(toBot(t, bot)[2]).toMatch(/\(Fourth\) ended as blocked\. Continue it with continues: \[\d+\]\. Report: The registry is down\./);
      expect(text(await t.call("bots_overview", {}, bot))).toMatch(/Bot: \d+ turns?, 3 messages from the plugin/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends every result at once when the batch window is 0", async () => {
    const t = await setup({ settings: { wakeWindowSeconds: 0 } });
    const bot = await startRun(t, { goals: ["Goal"] });
    await t.call("bots_dispatch", { intents: [{ summary: "First" }, { summary: "Second" }] }, bot);
    await finish(t, "thr_2", "one");
    expect(toBot(t, bot)).toHaveLength(1);
    await finish(t, "thr_3", "two");
    expect(toBot(t, bot)).toHaveLength(2);
  });

  it("keeps a result that waits for its batch across a plugin reload", async () => {
    vi.useFakeTimers();
    try {
      const t = await setup();
      const bot = await startRun(t, { goals: ["Goal"] });
      await t.call("bots_dispatch", { intents: [{ summary: "First" }, { summary: "Second" }] }, bot);
      await finish(t, "thr_2", "one");
      expect(toBot(t, bot)).toHaveLength(0);
      await t.reload();
      await vi.advanceTimersByTimeAsync(30_000);
      const digests = toBot(t, bot).filter((m) => /1 result:/.test(m));
      expect(digests).toHaveLength(1);
      expect(digests[0]).toMatch(/\(First\) is done/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("splits a review's goals among reviewers and tells the bot once", async () => {
    const t = await setup();
    const bot = await startRun(t, { goals: ["A works", "B works", "C works", "D works"], checks: "review" });
    await t.call("bots_dispatch", { intents: [{ summary: "Build everything" }] }, bot);
    await finish(t, "thr_2", "built");
    const overview = text(await t.call("bots_overview", {}, bot));
    const [a, b, c, d] = goalIds(overview);
    const intent = intentId(overview, "Build everything");
    const before = toBot(t, bot).length;

    const started = text(await t.call("bots_request_review", {}, bot));
    expect(started).toMatch(/Review started with 3 reviewers/);
    const reviewers = t.spawns.slice(2);
    expect(reviewers.map((s) => s.title)).toEqual(["Code Reviewer · r1, cycle 1, part 1 of 3", "Code Reviewer · r1, cycle 1, part 2 of 3", "Code Reviewer · r1, cycle 1, part 3 of 3"]);
    expect(reviewers.every((s) => s.parentNotifications === "stuck")).toBe(true);
    // Four goals over three reviewers: the first takes two.
    expect(reviewers[0]!.prompt).toMatch(new RegExp(`1\\. \\(#${a}\\) A works\\n2\\. \\(#${b}\\) B works`));
    expect(reviewers[0]!.prompt).toMatch(new RegExp(`Other reviewers judge these goals[^\\n]*#${c} C works; #${d} D works`));
    expect(reviewers[1]!.prompt).toMatch(new RegExp(`1\\. \\(#${c}\\) C works`));
    expect(reviewers[1]!.prompt).not.toMatch(/\) A works/);
    expect(isError(await t.call("bots_request_review", {}, bot))).toBe(true);

    const pass = { verdict: "pass", kind: "content", evidence: "it is there", sources: [intent] };
    const fail = { verdict: "fail", kind: "content", evidence: "it is missing", sources: [intent] };
    for (const r of ["thr_3", "thr_4", "thr_5"]) await t.call("bots_begin", {}, r);
    // A part returns one check per goal of its own.
    expect(isError(await t.call("bots_submit_review", { status: "complete", feedback: "ok", checks: [pass] }, "thr_3"))).toBe(true);
    expect(isError(await t.call("bots_submit_review", { status: "complete", feedback: "A and B hold.", checks: [pass, pass] }, "thr_3"))).toBe(false);
    expect(isError(await t.call("bots_submit_review", { status: "revise", feedback: "C is missing.", checks: [fail] }, "thr_4"))).toBe(false);
    // Nothing is decided, and the bot is not woken, while a part is still at work.
    expect(toBot(t, bot)).toHaveLength(before);
    expect(text(await t.call("bots_overview", {}, bot))).toMatch(/Run details: cycle 1;/);
    expect(isError(await t.call("bots_finish_run", { status: "complete", summary: "done" }, bot))).toBe(true);
    expect(isError(await t.call("bots_submit_review", { status: "complete", feedback: "D holds.", checks: [pass] }, "thr_5"))).toBe(false);

    const messages = toBot(t, bot).slice(before);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatch(/Review #\d+, #\d+, #\d+ of cycle 1: revise\./);
    expect(messages[0]).toMatch(new RegExp(`Goals that did not pass: #${c}\\.`));
    expect(messages[0]).toMatch(/Part 2 \(#\d+, revise\): C is missing\./);
    const after = text(await t.call("bots_overview", {}, bot));
    expect(after).toMatch(/Run details: cycle 2;/);
    expect(after).toMatch(new RegExp(`#${a} \\[met\\] A works`));
    expect(after).toMatch(new RegExp(`#${c} \\[open\\] C works`));
    expect(after).toMatch(new RegExp(`#${d} \\[met\\] D works`));
    expect(isError(await t.call("bots_finish_run", { status: "complete", summary: "done" }, bot))).toBe(true);

    // The next review passes every part, and the run can finish.
    await t.call("bots_dispatch", { intents: [{ summary: "Fix C" }] }, bot);
    await finish(t, "thr_6", "fixed");
    const fix = intentId(text(await t.call("bots_overview", {}, bot)), "Fix C");
    await t.call("bots_request_review", {}, bot);
    const again = { ...pass, sources: [fix] };
    for (const [r, checks] of [["thr_7", [again, again]], ["thr_8", [again]], ["thr_9", [again]]] as const) {
      await t.call("bots_begin", {}, r);
      expect(isError(await t.call("bots_submit_review", { status: "complete", feedback: "holds", checks }, r))).toBe(false);
    }
    expect(toBot(t, bot).at(-1)).toMatch(/of cycle 2: complete\./);
    expect(text(await t.call("bots_finish_run", { status: "complete", summary: "All four work." }, bot))).toMatch(/finished as complete/);
  });

  it("fails a split review when one part gives no verdict", async () => {
    const t = await setup();
    const bot = await startRun(t, { goals: ["A works", "B works"], checks: "review" });
    await t.call("bots_dispatch", { intents: [{ summary: "Build everything" }] }, bot);
    await finish(t, "thr_2", "built");
    const intent = intentId(text(await t.call("bots_overview", {}, bot)), "Build everything");
    const before = toBot(t, bot).length;
    expect(text(await t.call("bots_request_review", {}, bot))).toMatch(/2 reviewers/);
    const pass = { verdict: "pass", kind: "content", evidence: "it is there", sources: [intent] };
    await t.call("bots_begin", {}, "thr_3");
    await t.call("bots_submit_review", { status: "complete", feedback: "A holds.", checks: [pass] }, "thr_3");
    await t.fail("thr_4", "401 Unauthorized: invalid API key");
    const messages = toBot(t, bot).slice(before);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatch(/of cycle 1: failed\. #\d+ gave no verdict[^]*Request another review\./);
    expect(isError(await t.call("bots_finish_run", { status: "complete", summary: "done" }, bot))).toBe(true);
  });

  it("measures tokens and time per thread and reports them", async () => {
    const t = await setup();
    const bot = await startRun(t, { goals: ["Goal"] });
    await t.call("bots_dispatch", { intents: [{ summary: "Measure the build" }] }, bot);
    const usage = (totalTokens: number) => [
      { type: "thread/tokenUsage/updated", data: { tokenUsage: { total: { totalTokens, inputTokens: totalTokens - 500, cachedInputTokens: 1000, outputTokens: 500 } } } },
    ];
    t.threadEvents.set("thr_2", usage(48_500));
    t.threadEvents.set(bot, usage(120_000));
    await finish(t, "thr_2", "12s");
    await t.idle("thr_2", "Done.");
    // The bot's turn ends with nothing left to plan, so the plugin nudges it: its second message.
    await t.idle(bot);

    const overview = text(await t.call("bots_overview", {}, bot));
    expect(overview).toMatch(/\[done, cycle 1\] Measure the build[^\n]*queued \d+ s, worked \d+ s, merge \d+ s, 49k tokens/);
    expect(overview).toMatch(/Bot: 1 turn, 2 messages from the plugin, 120k tokens/);
    expect(overview).toMatch(/Workers: 49k tokens; reviewers: 0 tokens \(1 of 1 threads reported a count\)/);
    expect(overview).toMatch(/Median intent: queued \d+ s, worked \d+ s/);
    // A worker's own overview leaves the run's cost out.
    await t.call("bots_dispatch", { intents: [{ summary: "Measure the tests" }] }, bot);
    expect(text(await t.call("bots_overview", {}, "thr_3"))).not.toMatch(/Measured so far/);

    const view = (await t.harness.behavior.callRpc("board", { threadId: bot })) as BoardView;
    expect(view.measure).toMatchObject({ botTurns: 1, botNotices: 2, botTokens: 120_000, workerTokens: 48_500, measured: 1, started: 2 });
    expect(view.run.settings).toMatchObject({ reviewParts: 3, mergeGate: true });
    const shown = await t.harness.behavior.runCli(["show", "r1"], {});
    expect(shown.stdout).toMatch(/Workers: 49k tokens/);
  });

  it("shows a worker the facts that bear on its intent first, and finds facts by word", async () => {
    const t = await setup();
    const bot = await startRun(t, { goals: ["Goal"], parallel: 2 });
    await t.call("bots_dispatch", { intents: [{ summary: "Survey the repository" }] }, bot);
    const facts = [
      { ...observed("The parser keeps its token table in a frozen map"), paths: ["src/parser"] },
      ...Array.from({ length: 34 }, (_, i) => observed(`Unrelated finding number ${i + 1} about the deploy pipeline`)),
    ];
    for (let i = 0; i < facts.length; i += 5) {
      const recorded = await t.call("bots_record_fact", { facts: facts.slice(i, i + 5) }, "thr_2");
      expect(isError(recorded), text(recorded)).toBe(false);
    }
    await t.call("bots_finish_intent", { status: "done", summary: "surveyed" }, "thr_2");

    await t.call("bots_dispatch", { intents: [{ summary: "Add a block rule", writes: ["src/parser/block.ts"] }] }, bot);
    const brief = t.spawns.at(-1)!.prompt;
    // The oldest fact leads the brief, because it names the path this intent writes.
    expect(brief).toMatch(/the 30 of 35 facts closest to your intent, closest first[^\n]*\n- #\d+: The parser keeps its token table in a frozen map/);
    expect(text(await t.call("bots_overview", {}, "thr_3"))).toMatch(/Facts closest to your intent \(20 of 35\):\n- #\d+ [^\n]*The parser keeps its token table/);
    // The bot still sees the newest facts.
    expect(text(await t.call("bots_overview", {}, bot))).toMatch(/Recent facts \(20 newest of 35\):\n- #\d+ [^\n]*Unrelated finding number 34/);

    const found = text(await t.call("bots_search", { query: "token table" }, "thr_3"));
    expect(found).toMatch(/The parser keeps its token table/);
    expect(found).not.toMatch(/Unrelated finding/);
  });

  it("queues more than 200 intents in one call and starts only as many workers as there are slots", async () => {
    const t = await setup();
    const bot = await startRun(t, { goals: ["Goal"], parallel: 2, checks: "thorough" });
    const intents = Array.from({ length: 201 }, (_, i) => ({ summary: `Task ${i + 1}`, check: i < 2 }));
    const dispatched = await t.call("bots_dispatch", { intents }, bot);
    expect(isError(dispatched), text(dispatched)).toBe(false);
    expect(text(dispatched)).toContain("more intents queued");
    expect(t.spawns).toHaveLength(3);

    const more = await t.call("bots_dispatch", { intents: [{ summary: "Follow-up task" }] }, bot);
    expect(isError(more), text(more)).toBe(false);
    expect(text(await t.call("bots_overview", {}, bot))).toContain("202 intents");
    expect(t.spawns).toHaveLength(3);

    await finish(t, "thr_2", "first task done");
    expect(t.spawns).toHaveLength(4);
    expect(t.spawns.at(-1)!.prompt).toContain("Task 3");
  });

  it("ends an intent whose worker shows no activity, frees its slot, and tells the bot", async () => {
    vi.useFakeTimers();
    try {
      const t = await setup({ settings: { stallMinutes: 10 } });
      const bot = await startRun(t, { goals: ["Goal"], parallel: 2 });
      await t.call("bots_dispatch", { intents: [{ summary: "Quiet work" }, { summary: "Busy work" }, { summary: "Later work" }] }, bot);
      expect(t.spawns).toHaveLength(3);
      // The busy worker calls a tool every four minutes. The quiet one does nothing.
      for (let i = 0; i < 3; i += 1) {
        await vi.advanceTimersByTimeAsync(4 * 60_000);
        await t.call("bots_record_fact", { facts: [observed(`step ${i} of the busy work was measured`)] }, "thr_3");
      }
      const overview = text(await t.call("bots_overview", {}, bot));
      expect(overview).toMatch(/\[blocked, cycle 1\] Quiet work[^\n]*\n  error: the worker stalled: its thread showed no activity for 1\d min/);
      expect(overview).toMatch(/\[running, cycle 1\] Busy work/);
      expect(overview).toMatch(/Trouble: 1 stalled worker ended by the watchdog, 0 pauses of dispatch/);
      // The stalled thread is archived and the queued intent took its slot.
      expect(t.archived).toContain("thr_2");
      await vi.waitFor(() => expect(t.spawns).toHaveLength(4));
      const told = toBot(t, bot);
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
      const bot = await startRun(t, { goals: ["Goal"] });
      await t.call("bots_dispatch", { intents: [{ summary: "Hung work" }] }, bot);
      t.threadStates.set("thr_2", { status: "active" });
      await vi.advanceTimersByTimeAsync(7 * 60_000);
      expect(t.stops).toEqual(["thr_2"]);
      expect(text(await t.call("bots_overview", {}, bot))).toMatch(/\[blocked, cycle 1\] Hung work/);

      const off = await setup({ settings: { stallMinutes: 0 } });
      const second = await startRun(off, { goals: ["Goal"] });
      await off.call("bots_dispatch", { intents: [{ summary: "Slow work" }] }, second);
      await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);
      expect(text(await off.call("bots_overview", {}, second))).toMatch(/\[running, cycle 1\] Slow work/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("tells the bot once of an active intent that runs far longer than the others", async () => {
    vi.useFakeTimers();
    try {
      const t = await setup({ settings: { stallMinutes: 10, wakeWindowSeconds: 0 } });
      const bot = await startRun(t, { goals: ["Goal"], parallel: 4 });
      await t.call("bots_dispatch", { intents: [{ summary: "Short one" }, { summary: "Short two" }, { summary: "Short three" }, { summary: "Long haul" }] }, bot);
      await vi.advanceTimersByTimeAsync(60_000);
      for (const [thread, name] of [["thr_2", "one"], ["thr_3", "two"], ["thr_4", "three"]] as const) await finish(t, thread, name);
      const before = toBot(t, bot).length;
      // The long intent stays active: a tool call every three minutes.
      for (let i = 0; i < 5; i += 1) {
        await vi.advanceTimersByTimeAsync(3 * 60_000);
        await t.call("bots_record_fact", { facts: [observed(`part ${i} of the long haul was measured`)] }, "thr_5");
      }
      const slow = toBot(t, bot).slice(before);
      expect(slow).toHaveLength(1);
      expect(slow[0]).toMatch(/Intent #\d+ \(Long haul\) has run for 1\d min\. The median intent of this run took 60 s\. Its worker is still active, so nothing was stopped\./);
      expect(text(await t.call("bots_overview", {}, bot))).toMatch(/\[running, cycle 1\] Long haul/);
      expect(t.stops).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("pauses dispatch when several threads meet a provider limit within a minute", async () => {
    vi.useFakeTimers();
    try {
      const t = await setup();
      const bot = await startRun(t, { goals: ["Goal"], parallel: 3 });
      await t.call("bots_dispatch", { intents: [{ summary: "Parse the logs" }, { summary: "Chart the timings" }] }, bot);
      const limit = [{ type: "provider/error", data: { message: "Overloaded", errorInfo: { category: "overloaded", httpStatusCode: 529 } } }];
      t.threadEvents.set("thr_2", limit);
      t.threadEvents.set("thr_3", [{ type: "provider/error", data: { message: "Rate limit reached", errorInfo: { category: "rate-limit", httpStatusCode: 429 } } }]);

      // One thread alone does not pause the run.
      await t.fail("thr_2", undefined);
      expect(text(await t.call("bots_overview", {}, bot))).not.toMatch(/Dispatch is paused/);
      await vi.advanceTimersByTimeAsync(20_000);
      await t.fail("thr_3", undefined);
      const paused = text(await t.call("bots_overview", {}, bot));
      expect(paused).toMatch(/Dispatch is paused for 2 min more: several threads met a provider limit within a minute \(Rate limit reached\)/);
      // Both threads stay open and retry by themselves; the bot is not woken.
      expect(paused).toMatch(/\[running, cycle 1\] Parse the logs/);
      expect(paused).toMatch(/\[running, cycle 1\] Chart the timings/);
      expect(toBot(t, bot)).toHaveLength(0);

      // A slot is free, but a new intent waits for the pause to end.
      const queued = text(await t.call("bots_dispatch", { intents: [{ summary: "Write the summary" }] }, bot));
      expect(queued).toMatch(/queued \(waits for the pause to end, dependencies or a free slot\)/);
      expect(queued).toMatch(/Dispatch is paused for 2 min more/);
      expect(t.spawns).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(t.retries.map((r) => r.threadId).sort()).toEqual(["thr_2", "thr_3"]);
      expect(t.spawns).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(61_000);
      await vi.waitFor(() => expect(t.spawns).toHaveLength(4));
      expect(text(await t.call("bots_overview", {}, bot))).not.toMatch(/Dispatch is paused/);

      // The limit comes back soon after: the next pause is longer.
      await t.fail("thr_2", undefined);
      await t.fail("thr_3", undefined);
      const again = text(await t.call("bots_overview", {}, bot));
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
      const bot = await startRun(t, { goals: ["Goal"], parallel: 3 });
      await t.call("bots_dispatch", { intents: [{ summary: "Parse the logs" }, { summary: "Chart the timings" }] }, bot);
      await t.fail("thr_2", "API error: 529 overloaded");
      await t.fail("thr_3", "429 Too Many Requests");
      await t.call("bots_dispatch", { intents: [{ summary: "Write the summary" }] }, bot);
      expect(t.spawns).toHaveLength(3);
      await t.reload();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(text(await t.call("bots_overview", {}, bot))).toMatch(/Dispatch is paused/);
      expect(t.spawns).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(100_000);
      await vi.waitFor(() => expect(t.spawns).toHaveLength(4));
    } finally {
      vi.useRealTimers();
    }
  });

  it("prints one row per run with bb bots stats", async () => {
    const t = await setup();
    const bot = await startRun(t, { goals: ["Goal"], parallel: 2 });
    await t.call("bots_dispatch", { intents: [{ summary: "Parse the logs" }, { summary: "Chart the timings" }] }, bot);
    await finish(t, "thr_2", "parsed");
    const printed = await t.harness.behavior.runCli(["stats"], {});
    expect(printed.exitCode).toBe(0);
    const [header, row] = printed.stdout.split("\n");
    expect(header).toMatch(/^run\s+status\s+par\s+wall\s+intents\s+done\s+bot turns\s+tokens p\/w\/r\s+median q\/w\/m\s+checks\s+gate fails\s+bisects\s+syncs\s+reviews\s+stalls\s+pauses\s+contended$/);
    expect(row).toMatch(/^r1\s+running\s+2\s+\d+ s\s+2\s+1\s+\d+\s+- \/ 0 \/ 0\s+\d+ s \/ \d+ s \/ \d+ s\s+0\s+0\s+0\s+0\s+0\s+0\s+0\s+0$/);
    const rows = JSON.parse((await t.harness.behavior.runCli(["stats", "--json"], {})).stdout) as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ run: "r1", status: "running", parallel: 2, intents: 2, done: 1, reviews: 0, stalls: 0, backoffs: 0, gateChecks: 0, contended: [] });
    // Queued intents also count.
    await t.call("bots_dispatch", { intents: [{ summary: "Compare the runs", dependsOn: [intentId(text(await t.call("bots_overview", {}, bot)), "Chart the timings")] }] }, bot);
    expect(text(await t.call("bots_overview", {}, bot))).toContain("3 intents");
    expect(JSON.parse((await t.harness.behavior.runCli(["stats", "--json"], {})).stdout)[0]).toMatchObject({ intents: 3, done: 1 });
    expect(typeof rows[0]!.wallMs).toBe("number");
  });
});

describe("bots with worktrees", () => {
  // A merge can require several serial Git subprocesses after a worker returns.
  // Poll the resulting state until it arrives, including on busy machines.
  const waitForGit = (assertion: () => unknown) => vi.waitFor(assertion, { timeout: 30_000, interval: 100 });

  it("moves work between the checkout and worker worktrees as patches", async () => {
    const repo = makeRepo();
    // An uncommitted change in the checkout is part of the work so far.
    write(repo, "notes.txt", "one\ntwo\nthree\nfour\n");
    const t = await setup({ checkout: repo });
    const bot = await startRun(t, { goals: ["A and B exist"], smokeCheck: "test -f src/b.ts" });
    const baseline = sh(repo, "rev-parse", "HEAD");
    expect(text(await t.call("bots_overview", {}, bot))).toContain(baseline.slice(0, 12));

    await t.call(
      "bots_dispatch",
      { intents: [{ summary: "Write module A", writes: ["src/a.ts"] }, { summary: "Write module B", writes: ["src/b.ts"] }] },
      bot,
    );
    expect(t.spawns[1]!.environment).toMatchObject({ type: "host", workspace: { type: "managed-worktree", baseBranch: { kind: "named", name: baseline } } });

    // Worker A starts from the checkout's state, staged.
    const a = "thr_2";
    const aTree = t.worktree(a);
    expect(isError(await t.call("bots_finish_intent", { status: "done", summary: "x" }, a))).toBe(true);
    expect(text(await t.call("bots_begin", {}, a))).toMatch(/Applied and staged/);
    expect(readFileSync(join(aTree, "notes.txt"), "utf8")).toContain("four");
    write(aTree, "src/a.ts", "export const a = 1;\n");
    await t.call("bots_record_fact", { facts: [observed("a.ts exports a")] }, a);
    const aDone = text(await t.call("bots_finish_intent", { status: "done", summary: "A written" }, a));
    expect(aDone).toMatch(/applied to the checkout/);
    expect(readFileSync(join(repo, "src/a.ts"), "utf8")).toBe("export const a = 1;\n");
    // The smoke check fails until B exists, and the bot hears about it.
    await waitForGit(() => expect(t.sends.some((s) => s.threadId === bot && /smoke check/.test(s.input[0]!.text))).toBe(true));

    // Worker B stages a file by mistake, then strays outside its paths.
    const b = "thr_3";
    const bTree = t.worktree(b);
    await t.call("bots_begin", {}, b);
    write(bTree, "src/b.ts", "export const b = 2;\n");
    write(bTree, "README.md", "B notes\n");
    sh(bTree, "add", "src/b.ts");
    await t.call("bots_record_fact", { facts: [observed("b.ts exports b")] }, b);
    const staged = await t.call("bots_finish_intent", { status: "done", summary: "B written" }, b);
    expect(text(staged)).toMatch(/you staged src\/b.ts/);
    sh(bTree, "restore", "--staged", "src/b.ts");
    const outside = await t.call("bots_finish_intent", { status: "done", summary: "B written" }, b);
    expect(text(outside)).toMatch(/outside your list[^]*README.md/);
    const held = text(await t.call("bots_finish_intent", { status: "done", summary: "B written", outsideReason: "B needs docs" }, b));
    expect(held).toMatch(/not applied/);
    expect(existsSync(join(repo, "src/b.ts"))).toBe(false);

    const bId = intentId(text(await t.call("bots_overview", {}, bot)), "Write module B");
    expect(isError(await t.call("bots_request_review", {}, bot))).toBe(true);
    expect(isError(await t.call("bots_integrate", { intentId: bId }, bot))).toBe(true);
    expect(text(await t.call("bots_integrate", { intentId: bId, allowOutside: true }, bot))).toMatch(/integrated/);
    expect(readFileSync(join(repo, "src/b.ts"), "utf8")).toBe("export const b = 2;\n");
    expect(readFileSync(join(repo, "README.md"), "utf8")).toBe("B notes\n");

    // The reviewer judges the whole result in a clean worktree.
    expect(text(await t.call("bots_request_review", {}, bot))).toMatch(/Review #\d+ started/);
    const reviewer = "thr_4";
    await t.call("bots_begin", {}, reviewer);
    const rTree = t.worktree(reviewer);
    expect(readFileSync(join(rTree, "src/a.ts"), "utf8")).toBe("export const a = 1;\n");
    expect(readFileSync(join(rTree, "src/b.ts"), "utf8")).toBe("export const b = 2;\n");
    expect(readFileSync(join(rTree, "notes.txt"), "utf8")).toContain("four");
    const aId = intentId(text(await t.call("bots_overview", {}, bot)), "Write module A");
    const review = await t.call(
      "bots_submit_review",
      {
        status: "complete",
        feedback: "Both exist.",
        checks: [{ verdict: "pass", kind: "behavior", evidence: "both files exist", commands: [{ command: "test -f src/a.ts -a -f src/b.ts", exitCode: 0 }], sources: [aId, bId] }],
      },
      reviewer,
    );
    expect(isError(review), text(review)).toBe(false);
    expect(text(await t.call("bots_finish_run", { status: "complete", summary: "A and B exist." }, bot))).toMatch(/finished as complete/);
  });

  it("applies a continued intent's saved partial changes in the new worker's worktree", async () => {
    const repo = makeRepo();
    const t = await setup({ checkout: repo });
    const bot = await startRun(t, { goals: ["the parser is ported"] });
    await t.call("bots_dispatch", { intents: [{ summary: "Port the parser", writes: ["src/parser.ts"] }] }, bot);
    const w = "thr_2";
    await t.call("bots_begin", {}, w);
    write(t.worktree(w), "src/parser.ts", "export const parseInline = 1;\n");
    const stopped = text(
      await t.call(
        "bots_finish_intent",
        { status: "blocked", summary: "The registry is down.", handover: { nextTask: "Add parseBlock", state: "parseInline is in src/parser.ts." } },
        w,
      ),
    );
    expect(stopped).toMatch(/partial changes were saved, not applied/);
    expect(existsSync(join(repo, "src/parser.ts"))).toBe(false);

    const first = intentId(text(await t.call("bots_overview", {}, bot)), "Port the parser");
    await t.call("bots_dispatch", { intents: [{ summary: "Finish porting the parser", continues: [first] }] }, bot);
    const next = "thr_3";
    expect(t.spawns.at(-1)!.prompt).toContain("bots_begin applies its saved partial changes");
    expect(t.spawns.at(-1)!.prompt).not.toContain("## Patches to merge");
    // The continued intent's files join the new intent's writes.
    expect(t.spawns.at(-1)!.prompt).toContain("You may change only these paths: src/parser.ts");
    expect(text(await t.call("bots_begin", {}, next))).toMatch(new RegExp(`Merged intent #${first}'s patch cleanly`));
    expect(readFileSync(join(t.worktree(next), "src/parser.ts"), "utf8")).toBe("export const parseInline = 1;\n");
    write(t.worktree(next), "src/parser.ts", "export const parseInline = 1;\nexport const parseBlock = 2;\n");
    await t.call("bots_record_fact", { facts: [observed("parser exports both functions")] }, next);
    expect(text(await t.call("bots_finish_intent", { status: "done", summary: "ported" }, next))).toMatch(/applied to the checkout/);
    expect(readFileSync(join(repo, "src/parser.ts"), "utf8")).toContain("parseBlock");
  });

  it("merges a moved checkout into the worker's worktree before it finishes", async () => {
    const repo = makeRepo();
    const t = await setup({ checkout: repo });
    const bot = await startRun(t, { goals: ["notes are updated"], checks: "review" });
    await t.call("bots_dispatch", { intents: [{ summary: "Edit notes", writes: ["notes.txt"] }] }, bot);
    const w = "thr_2";
    await t.call("bots_begin", {}, w);
    write(t.worktree(w), "notes.txt", "one\nTWO\nthree\n");
    // Meanwhile the same line changes in the checkout.
    write(repo, "notes.txt", "one\n2\nthree\n");
    await t.call("bots_record_fact", { facts: [observed("line two is uppercase")] }, w);
    const refused = await t.call("bots_finish_intent", { status: "done", summary: "edited" }, w);
    expect(isError(refused)).toBe(true);
    expect(text(refused)).toMatch(/checkout changed while you worked[^]*conflict with it in notes\.txt[^]*`ours` is the checkout/);
    // The worktree holds both sides, and the checkout is untouched.
    const marked = readFileSync(join(t.worktree(w), "notes.txt"), "utf8");
    expect(marked).toMatch(/<<<<<<< ours\n2\n[^]*=======\nTWO\n>>>>>>> theirs/);
    expect(readFileSync(join(repo, "notes.txt"), "utf8")).toBe("one\n2\nthree\n");
    expect(text(await t.call("bots_finish_intent", { status: "done", summary: "edited" }, w))).toMatch(/still have conflict markers: notes\.txt/);
    expect(text(await t.call("bots_overview", {}, bot))).toMatch(/\[running, cycle 1\] Edit notes/);
    // The bot hears nothing while the worker merges.
    expect(t.sends.filter((s) => s.threadId === bot)).toHaveLength(0);

    write(t.worktree(w), "notes.txt", "one\nTWO (2)\nthree\n");
    expect(text(await t.call("bots_finish_intent", { status: "done", summary: "edited and merged" }, w))).toMatch(/applied to the checkout/);
    expect(readFileSync(join(repo, "notes.txt"), "utf8")).toBe("one\nTWO (2)\nthree\n");
    const overview = text(await t.call("bots_overview", {}, bot));
    expect(overview).not.toMatch(/\[unmerged/);
    expect(overview).toMatch(/1 sync with a moved checkout/);
  });

  it("merges edits to different lines of one file without asking the worker", async () => {
    const repo = makeRepo();
    write(repo, "notes.txt", "one\ntwo\nthree\nfour\nfive\n");
    sh(repo, "commit", "-q", "-am", "longer notes");
    const t = await setup({ checkout: repo });
    const bot = await startRun(t, { goals: ["notes are updated"] });
    await t.call("bots_dispatch", { intents: [{ summary: "Edit notes", writes: ["notes.txt"] }] }, bot);
    const w = "thr_2";
    await t.call("bots_begin", {}, w);
    write(t.worktree(w), "notes.txt", "ONE\ntwo\nthree\nfour\nfive\n");
    // A line in the context of the worker's edit changes in the checkout, so its patch no longer applies as it is.
    write(repo, "notes.txt", "one\ntwo\nthree\n4\nfive\n");
    await t.call("bots_record_fact", { facts: [observed("line one is uppercase")] }, w);
    expect(text(await t.call("bots_finish_intent", { status: "done", summary: "edited" }, w))).toMatch(/applied to the checkout/);
    expect(readFileSync(join(repo, "notes.txt"), "utf8")).toBe("ONE\ntwo\nthree\n4\nfive\n");
    expect(text(await t.call("bots_overview", {}, bot))).toMatch(/1 sync with a moved checkout/);
  });

  it("lets concurrent intents share a file, and syncs a worktree on request", async () => {
    const repo = makeRepo();
    write(repo, "index.ts", "export const routes = [\n  'home',\n  'about',\n  'contact',\n  'help',\n  'legal',\n];\n");
    sh(repo, "add", "-A");
    sh(repo, "commit", "-q", "-m", "index");
    const t = await setup({ checkout: repo });
    const bot = await startRun(t, { goals: ["both routes are listed"] });
    const overlapping = await t.call(
      "bots_dispatch",
      { intents: [{ summary: "Add the first route", writes: ["src/a.ts", "index.ts"] }, { summary: "Add the last route", writes: ["src/b.ts", "index.ts"] }] },
      bot,
    );
    expect(isError(overlapping)).toBe(true);
    expect(text(overlapping)).toMatch(/under shares in both intents/);
    // A path is shared only when each intent lists it under shares.
    const oneSided = await t.call(
      "bots_dispatch",
      { intents: [{ summary: "Add the first route", writes: ["src/a.ts"], shares: ["index.ts"] }, { summary: "Add the last route", writes: ["src/b.ts", "index.ts"] }] },
      bot,
    );
    expect(isError(oneSided)).toBe(true);
    const dispatched = await t.call(
      "bots_dispatch",
      { intents: [{ summary: "Add the first route", writes: ["src/a.ts"], shares: ["index.ts"] }, { summary: "Add the last route", writes: ["src/b.ts"], shares: ["index.ts"] }] },
      bot,
    );
    expect(isError(dispatched), text(dispatched)).toBe(false);
    expect(t.spawns[1]!.prompt).toContain("You may change only these paths: src/a.ts, index.ts");
    expect(t.spawns[1]!.prompt).toMatch(/Other running intents change these files too: index\.ts/);

    const [a, b] = ["thr_2", "thr_3"];
    await t.call("bots_begin", {}, a);
    await t.call("bots_begin", {}, b);
    expect(text(await t.call("bots_sync", {}, b))).toMatch(/has not changed/);
    write(t.worktree(a), "src/a.ts", "export const a = 1;\n");
    write(t.worktree(a), "index.ts", "export const routes = [\n  'first',\n  'home',\n  'about',\n  'contact',\n  'help',\n  'legal',\n];\n");
    await t.call("bots_record_fact", { facts: [observed("the first route is listed")] }, a);
    expect(text(await t.call("bots_finish_intent", { status: "done", summary: "first" }, a))).toMatch(/applied to the checkout/);

    // B asks for A's work while it still holds its own unfinished change.
    write(t.worktree(b), "src/b.ts", "export const b = 2;\n");
    write(t.worktree(b), "index.ts", "export const routes = [\n  'home',\n  'about',\n  'contact',\n  'help',\n  'legal',\n  'last',\n];\n");
    const synced = text(await t.call("bots_sync", {}, b));
    expect(synced).toMatch(/holds the checkout's current state, staged, with your 2 changed files on top/);
    expect(readFileSync(join(t.worktree(b), "src/a.ts"), "utf8")).toBe("export const a = 1;\n");
    expect(readFileSync(join(t.worktree(b), "index.ts"), "utf8")).toContain("'first',");
    expect(readFileSync(join(t.worktree(b), "index.ts"), "utf8")).toContain("'last',");
    // Only B's own change is its work: A's files are staged as the base.
    expect(sh(t.worktree(b), "diff", "--name-only")).toBe("index.ts");
    // The bot sees which file the two intents met on. A's own file is not one.
    const met = text(await t.call("bots_overview", {}, bot));
    expect(met).toMatch(/Contended files \(concurrent intents changed them at the same time; list a file under shares[^\n]*\n- index\.ts: 1 clean merge \(intents #\d+\)\n\n/);
    await t.call("bots_record_fact", { facts: [observed("the last route is listed")] }, b);
    expect(text(await t.call("bots_finish_intent", { status: "done", summary: "last" }, b))).toMatch(/applied to the checkout/);
    expect(readFileSync(join(repo, "index.ts"), "utf8")).toBe("export const routes = [\n  'first',\n  'home',\n  'about',\n  'contact',\n  'help',\n  'legal',\n  'last',\n];\n");
  });

  it("checks a patch in its worktree before it reaches the checkout, and returns a failure to its worker", async () => {
    const repo = makeRepo();
    const t = await setup({ checkout: repo });
    const bot = await startRun(t, { goals: ["A and B exist"], smokeCheck: "! grep -rq BROKEN src" });
    await t.call("bots_dispatch", { intents: [{ summary: "Write module A", writes: ["src/a.ts"] }] }, bot);
    // The queue arms once the checkout itself passes the check.
    await waitForGit(async () => expect(text(await t.call("bots_overview", {}, bot))).toMatch(/Merge queue: on/));
    const toBot = () => t.sends.filter((s) => s.threadId === bot).map((s) => s.input[0]!.text);
    const toWorker = (id: string) => t.sends.filter((s) => s.threadId === id).map((s) => s.input[0]!.text);

    const a = "thr_2";
    await t.call("bots_begin", {}, a);
    write(t.worktree(a), "src/a.ts", "export const a = BROKEN;\n");
    await t.call("bots_record_fact", { facts: [observed("a.ts exports a")] }, a);
    expect(text(await t.call("bots_finish_intent", { status: "done", summary: "A written" }, a))).toMatch(/in the merge queue/);
    await waitForGit(() => expect(toWorker(a).some((m) => /smoke check `! grep -rq BROKEN src` failed/.test(m))).toBe(true));
    // The failing patch never reached the checkout, the intent is open again, and the bot was not woken.
    expect(existsSync(join(repo, "src/a.ts"))).toBe(false);
    expect(text(await t.call("bots_overview", {}, bot))).toMatch(/\[running, cycle 1\] Write module A/);
    expect(toBot()).toHaveLength(0);

    write(t.worktree(a), "src/a.ts", "export const a = 1;\n");
    expect(text(await t.call("bots_finish_intent", { status: "done", summary: "A written and fixed" }, a))).toMatch(/in the merge queue/);
    await waitForGit(() => expect(toBot().some((m) => /Intent #\d+ \(Write module A\) is done; 1 file is in the checkout/.test(m))).toBe(true));
    expect(readFileSync(join(repo, "src/a.ts"), "utf8")).toBe("export const a = 1;\n");
    let overview = text(await t.call("bots_overview", {}, bot));
    expect(overview).toMatch(/\[done, cycle 1\] Write module A[^\n]*merge \d+ s/);
    expect(overview).toMatch(/the smoke check failed on its patch 1 time before the checkout/);
    expect(overview).toMatch(/Merge queue: 1 smoke check failure before the checkout/);
    // The worker's thread is archived once its patch is in.
    expect(t.archived).toContain(a);

    // A patch that fails twice stays out of the checkout, and the bot decides.
    await t.call("bots_dispatch", { intents: [{ summary: "Write module B", writes: ["src/b.ts"] }] }, bot);
    const b = "thr_3";
    await t.call("bots_begin", {}, b);
    write(t.worktree(b), "src/b.ts", "export const b = BROKEN;\n");
    await t.call("bots_record_fact", { facts: [observed("b.ts exports b")] }, b);
    await t.call("bots_finish_intent", { status: "done", summary: "B written" }, b);
    await waitForGit(() => expect(toWorker(b).some((m) => /smoke check/.test(m))).toBe(true));
    await t.call("bots_finish_intent", { status: "done", summary: "B written again" }, b);
    await waitForGit(() => expect(toBot().some((m) => /Write module B\) finished, but its patch is not in the checkout: the smoke check[^]*failed on this patch 2 times/.test(m))).toBe(true));
    expect(existsSync(join(repo, "src/b.ts"))).toBe(false);
    overview = text(await t.call("bots_overview", {}, bot));
    expect(overview).toMatch(/\[unmerged, cycle 1\] Write module B/);
    expect(isError(await t.call("bots_request_review", {}, bot))).toBe(true);
  });

  it("gives a patch back to its worker when other work lands during its smoke check", async () => {
    const repo = makeRepo();
    const t = await setup({ checkout: repo });
    // The check is slow enough for a second worker to finish while it runs.
    const bot = await startRun(t, { goals: ["notes are updated"], smokeCheck: "sleep 0.4; ! grep -rq BROKEN src" });
    await t.call(
      "bots_dispatch",
      { intents: [{ summary: "Uppercase line two", shares: ["notes.txt"] }, { summary: "Number line two", shares: ["notes.txt"] }] },
      bot,
    );
    await waitForGit(async () => expect(text(await t.call("bots_overview", {}, bot))).toMatch(/Merge queue: on/));
    const [a, b] = ["thr_2", "thr_3"];
    await t.call("bots_begin", {}, a);
    await t.call("bots_begin", {}, b);
    write(t.worktree(a), "notes.txt", "one\nTWO\nthree\n");
    write(t.worktree(b), "notes.txt", "one\n2\nthree\n");
    await t.call("bots_record_fact", { facts: [observed("line two is uppercase")] }, a);
    await t.call("bots_record_fact", { facts: [observed("line two is a number")] }, b);
    expect(text(await t.call("bots_finish_intent", { status: "done", summary: "uppercased" }, a))).toMatch(/in the merge queue/);
    // Nothing has reached the checkout yet, so B's patch still applies and joins the queue.
    expect(text(await t.call("bots_finish_intent", { status: "done", summary: "numbered" }, b))).toMatch(/in the merge queue/);
    expect(text(await t.call("bots_overview", {}, bot))).toMatch(/\[merging, cycle 1\] Number line two[^\n]*the smoke check is running on its patch/);
    // A worker in the queue cannot change the board, and a review must wait for it.
    expect(text(await t.call("bots_record_fact", { facts: [observed("late")] }, b))).toMatch(/in the merge queue/);
    expect(text(await t.call("bots_request_review", {}, bot))).toMatch(/still running, waiting, or merging/);

    // A lands first. B's turn in the queue starts on a checkout that has since moved, and its changes conflict.
    await waitForGit(() => expect(t.sends.some((s) => s.threadId === b && /Other work reached the checkout before the smoke check ran on your changes/.test(s.input[0]!.text))).toBe(true));
    expect(readFileSync(join(repo, "notes.txt"), "utf8")).toBe("one\nTWO\nthree\n");
    expect(readFileSync(join(t.worktree(b), "notes.txt"), "utf8")).toMatch(/<<<<<<< ours\nTWO\n[^]*=======\n2\n>>>>>>> theirs/);
    const reopened = text(await t.call("bots_overview", {}, bot));
    expect(reopened).toMatch(/\[running, cycle 1\] Number line two/);
    expect(reopened).toMatch(/Contended files[^\n]*\n- notes\.txt: 1 conflict \(intents #\d+\)/);

    write(t.worktree(b), "notes.txt", "one\nTWO (2)\nthree\n");
    expect(text(await t.call("bots_finish_intent", { status: "done", summary: "numbered and merged" }, b))).toMatch(/in the merge queue/);
    await waitForGit(() => expect(readFileSync(join(repo, "notes.txt"), "utf8")).toBe("one\nTWO (2)\nthree\n"));
    await waitForGit(async () => expect(text(await t.call("bots_overview", {}, bot))).toMatch(/\[done, cycle 1\] Number line two/));
    // The bot heard only of the two results, never of the conflict.
    const heard = t.sends.filter((s) => s.threadId === bot).map((s) => s.input[0]!.text).join("\n");
    expect(heard).toMatch(/\(Uppercase line two\) is done/);
    expect(heard).toMatch(/\(Number line two\) is done/);
    expect(heard).not.toMatch(/conflict|unmerged|not in the checkout/);
  });

  it("says whether a stalled worker's changes were saved", async () => {
    vi.useFakeTimers();
    try {
      const repo = makeRepo();
      const t = await setup({ checkout: repo, settings: { stallMinutes: 5 } });
      const bot = await startRun(t, { goals: ["the modules exist"], parallel: 2 });
      await t.call(
        "bots_dispatch",
        { intents: [{ summary: "Write module a", writes: ["src/a.ts"] }, { summary: "Write module b", writes: ["src/b.ts"] }] },
        bot,
      );
      const [a, b] = ["thr_2", "thr_3"];
      await t.call("bots_begin", {}, a);
      await t.call("bots_begin", {}, b);
      write(t.worktree(a), "src/a.ts", "export const a = 1;\n");
      // B's worktree disappears, as when its thread was archived outside the run.
      sh(repo, "worktree", "remove", "--force", t.worktree(b));
      await vi.advanceTimersByTimeAsync(7 * 60_000);
      const told = () => t.sends.filter((s) => s.threadId === bot).map((s) => s.input[0]!.text);
      await waitForGit(() => expect(told()).toHaveLength(2));
      const overview = text(await t.call("bots_overview", {}, bot));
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
  });

  /** A smoke check that waits while the hold file exists, so a test decides which patches wait together. */
  const heldCheck = () => {
    const hold = join(fixture(), "hold");
    return { hold, command: `while [ -e '${hold}' ]; do sleep 0.05; done; ! grep -rq BROKEN src` };
  };
  /** Dispatches one intent per module, then finishes the first while the check is held and the others behind it. */
  const queueModules = async (t: T, bot: string, hold: string, modules: Array<{ name: string; body: string }>) => {
    await t.call(
      "bots_dispatch",
      { intents: modules.map((m) => ({ summary: `Write module ${m.name}`, writes: [`src/${m.name}.ts`] })) },
      bot,
    );
    await waitForGit(async () => expect(text(await t.call("bots_overview", {}, bot))).toMatch(/Merge queue: on/));
    writeFileSync(hold, "");
    const threads = modules.map((_, i) => `thr_${i + 2}`);
    for (const [i, m] of modules.entries()) {
      await t.call("bots_begin", {}, threads[i]!);
      write(t.worktree(threads[i]!), `src/${m.name}.ts`, m.body);
      await t.call("bots_record_fact", { facts: [observed(`module ${m.name} exports a constant`)] }, threads[i]!);
      expect(text(await t.call("bots_finish_intent", { status: "done", summary: `${m.name} written` }, threads[i]!))).toMatch(/in the merge queue/);
    }
    return threads;
  };

  it("checks the patches that wait together in one run of the smoke check", async () => {
    const repo = makeRepo();
    const t = await setup({ checkout: repo });
    const { hold, command } = heldCheck();
    const bot = await startRun(t, { goals: ["the modules exist"], parallel: 4, smokeCheck: command });
    const modules = ["a", "b", "c", "d"].map((name) => ({ name, body: `export const ${name} = 1;\n` }));
    await queueModules(t, bot, hold, modules);
    // The check of the first patch is held, so the other three wait behind it.
    expect(existsSync(join(repo, "src/a.ts"))).toBe(false);
    execFileSync("rm", [hold]);
    await waitForGit(
      async () => expect(text(await t.call("bots_overview", {}, bot)).match(/\[done, cycle 1\] Write module/g)).toHaveLength(4));
    for (const m of modules) expect(readFileSync(join(repo, `src/${m.name}.ts`), "utf8")).toBe(m.body);
    const overview = text(await t.call("bots_overview", {}, bot));
    // One check for the first patch, and one for the three that waited.
    expect(overview).toMatch(/Merge queue: 2 smoke checks let 4 patches into the checkout/);
    expect(overview).not.toMatch(/split to find/);
    // The borrowed worktree holds the checkout as its staged base and its worker's own change again, without c and d.
    expect(sh(t.worktree("thr_3"), "status", "--porcelain")).toBe("A  src/a.ts\n?? src/b.ts");
    // The batch was checked on what the checkout now holds, so no second check of the checkout ran.
    expect((await t.harness.behavior.runCli(["stats"], {})).stdout).toMatch(/^r1\s+running\s+4\s+\S+ \S+\s+4\s+4\s/m);
  });

  it("splits a failed batch until the patch at fault stands alone", async () => {
    const repo = makeRepo();
    const t = await setup({ checkout: repo });
    const { hold, command } = heldCheck();
    const bot = await startRun(t, { goals: ["the modules exist"], parallel: 4, smokeCheck: command });
    const [a, b, c, d] = await queueModules(t, bot, hold, [
      { name: "a", body: "export const a = 1;\n" },
      { name: "b", body: "export const b = 1;\n" },
      { name: "c", body: "export const c = BROKEN;\n" },
      { name: "d", body: "export const d = 1;\n" },
    ]);
    const toWorker = (id: string) => t.sends.filter((s) => s.threadId === id).map((s) => s.input[0]!.text);
    execFileSync("rm", [hold]);
    await waitForGit(() => expect(toWorker(c!).some((m) => /The smoke check [^]* failed \(exit 1\) on your changes/.test(m))).toBe(true));
    await waitForGit(
      async () => expect(text(await t.call("bots_overview", {}, bot)).match(/\[done, cycle 1\] Write module/g)).toHaveLength(3));
    // Only the broken patch stayed out, and only its worker heard of the failure.
    for (const name of ["a", "b", "d"]) expect(existsSync(join(repo, `src/${name}.ts`))).toBe(true);
    expect(existsSync(join(repo, "src/c.ts"))).toBe(false);
    for (const other of [a!, b!, d!]) expect(toWorker(other)).toHaveLength(0);
    let overview = text(await t.call("bots_overview", {}, bot));
    expect(overview).toMatch(/\[running, cycle 1\] Write module c/);
    // a alone; b, c, d together; b and c together; b alone; c alone; d alone.
    expect(overview).toMatch(/Merge queue: 6 smoke checks let 3 patches into the checkout; 2 failed batches were split to find the patch at fault/);
    expect(t.sends.filter((s) => s.threadId === bot).map((s) => s.input[0]!.text).join("\n")).not.toMatch(/module c/);

    write(t.worktree(c!), "src/c.ts", "export const c = 1;\n");
    expect(text(await t.call("bots_finish_intent", { status: "done", summary: "c fixed" }, c!))).toMatch(/in the merge queue/);
    await waitForGit(() => expect(existsSync(join(repo, "src/c.ts"))).toBe(true));
    await waitForGit(async () => {
      overview = text(await t.call("bots_overview", {}, bot));
      expect(overview).toMatch(/\[done, cycle 1\] Write module c/);
    });
    expect(overview).toMatch(/the smoke check failed on its patch 1 time before the checkout/);
  });

  it("rechecks the checkout when a bot changes the smoke command", async () => {
    const t = await setup({ checkout: makeRepo() });
    const c = await startRun(t, { smokeCheck: "true" });
    await t.call("bots_dispatch", { intents: [{ summary: "Work", writes: ["src"] }] }, c);
    const overview = async () => text(await t.call("bots_overview", {}, c));
    await waitForGit(async () => expect(await overview()).toMatch(/Merge queue: on/));
    await t.call("bots_configure", { smokeCheck: "false" }, c);
    await waitForGit(async () => expect(await overview()).toMatch(/Merge queue: off/));
    await t.call("bots_configure", { smokeCheck: "true" }, c);
    await waitForGit(async () => expect(await overview()).toMatch(/Merge queue: on/));
  });

  it("checks each patch alone when the batch size is one", async () => {
    const repo = makeRepo();
    const t = await setup({ checkout: repo, settings: { mergeBatch: 1 } });
    const { hold, command } = heldCheck();
    const bot = await startRun(t, { goals: ["the modules exist"], parallel: 3, smokeCheck: command });
    await queueModules(t, bot, hold, ["a", "b", "c"].map((name) => ({ name, body: `export const ${name} = 1;\n` })));
    execFileSync("rm", [hold]);
    await waitForGit(
      async () => expect(text(await t.call("bots_overview", {}, bot))).toMatch(/Merge queue: 3 smoke checks let 3 patches into the checkout/));
  });

  it("moves a patch that does not fit on its batch to the next batch, where its worker merges it", async () => {
    const repo = makeRepo();
    const t = await setup({ checkout: repo });
    const { hold, command } = heldCheck();
    const bot = await startRun(t, { goals: ["notes are updated"], parallel: 3, smokeCheck: command });
    await t.call(
      "bots_dispatch",
      {
        intents: [
          { summary: "Write module x", writes: ["src/x.ts"] },
          { summary: "Uppercase line two", shares: ["notes.txt"] },
          { summary: "Number line two", shares: ["notes.txt"] },
        ],
      },
      bot,
    );
    await waitForGit(async () => expect(text(await t.call("bots_overview", {}, bot))).toMatch(/Merge queue: on/));
    writeFileSync(hold, "");
    const [x, p, q] = ["thr_2", "thr_3", "thr_4"];
    for (const thread of [x, p, q]) await t.call("bots_begin", {}, thread);
    write(t.worktree(x), "src/x.ts", "export const x = 1;\n");
    write(t.worktree(p), "notes.txt", "one\nTWO\nthree\n");
    write(t.worktree(q), "notes.txt", "one\n2\nthree\n");
    for (const [thread, fact] of [[x, "module x exports a constant"], [p, "line two is uppercase"], [q, "line two is a number"]] as const) {
      await t.call("bots_record_fact", { facts: [observed(fact)] }, thread);
      expect(text(await t.call("bots_finish_intent", { status: "done", summary: fact }, thread))).toMatch(/in the merge queue/);
    }
    execFileSync("rm", [hold]);
    // The two note edits wait together. The second does not apply on the first, so it is checked after it.
    await waitForGit(() => expect(t.sends.some((s) => s.threadId === q && /Other work reached the checkout before the smoke check ran on your changes/.test(s.input[0]!.text))).toBe(true));
    expect(readFileSync(join(repo, "notes.txt"), "utf8")).toBe("one\nTWO\nthree\n");
    expect(readFileSync(join(repo, "src/x.ts"), "utf8")).toBe("export const x = 1;\n");
    expect(readFileSync(join(t.worktree(q), "notes.txt"), "utf8")).toMatch(/<<<<<<< ours\nTWO\n[^]*=======\n2\n>>>>>>> theirs/);
    const overview = text(await t.call("bots_overview", {}, bot));
    expect(overview).toMatch(/\[done, cycle 1\] Uppercase line two/);
    expect(overview).toMatch(/\[running, cycle 1\] Number line two/);
    expect(overview).toMatch(/- notes\.txt: 1 conflict \(intents #\d+\)/);
  });

  it("resumes the merge queue after a plugin reload", async () => {
    const repo = makeRepo();
    const t = await setup({ checkout: repo });
    const bot = await startRun(t, { goals: ["A exists"], smokeCheck: "sleep 0.3; ! grep -rq BROKEN src" });
    await t.call("bots_dispatch", { intents: [{ summary: "Write module A", writes: ["src/a.ts"] }] }, bot);
    await waitForGit(async () => expect(text(await t.call("bots_overview", {}, bot))).toMatch(/Merge queue: on/));
    const a = "thr_2";
    await t.call("bots_begin", {}, a);
    write(t.worktree(a), "src/a.ts", "export const a = 1;\n");
    await t.call("bots_record_fact", { facts: [observed("a.ts exports a")] }, a);
    expect(text(await t.call("bots_finish_intent", { status: "done", summary: "A written" }, a))).toMatch(/in the merge queue/);
    // The reload drops the check that was running. The board still says the intent is merging.
    await t.reload();
    expect(text(await t.call("bots_overview", {}, bot))).toMatch(/\[merging, cycle 1\] Write module A/);
    expect(existsSync(join(repo, "src/a.ts"))).toBe(false);
    await waitForGit(() => expect(existsSync(join(repo, "src/a.ts"))).toBe(true));
    await waitForGit(() => expect(t.sends.some((s) => s.threadId === bot && /\(Write module A\) is done/.test(s.input[0]!.text))).toBe(true));
  });

  it("applies patches unchecked when the run turns the merge queue off", async () => {
    const repo = makeRepo();
    const t = await setup({ checkout: repo });
    const bot = await startRun(t, { goals: ["A exists"], smokeCheck: "! grep -rq BROKEN src", mergeGate: false });
    await t.call("bots_dispatch", { intents: [{ summary: "Write module A", writes: ["src/a.ts"] }] }, bot);
    const a = "thr_2";
    await t.call("bots_begin", {}, a);
    write(t.worktree(a), "src/a.ts", "export const a = BROKEN;\n");
    await t.call("bots_record_fact", { facts: [observed("a.ts exports a")] }, a);
    expect(text(await t.call("bots_finish_intent", { status: "done", summary: "A written" }, a))).toMatch(/applied to the checkout/);
    expect(existsSync(join(repo, "src/a.ts"))).toBe(true);
    await waitForGit(() => expect(t.sends.some((s) => s.threadId === bot && /smoke check[^]*failed[^]*after intent/.test(s.input[0]!.text))).toBe(true));
    expect(text(await t.call("bots_overview", {}, bot))).not.toMatch(/Merge queue:/);
  });

  it("leaves a patch the bot held unmerged when it conflicts, and merges it through a resolver", async () => {
    const repo = makeRepo();
    const t = await setup({ checkout: repo });
    const bot = await startRun(t, { goals: ["notes are updated"], checks: "review" });
    await t.call("bots_dispatch", { intents: [{ summary: "Edit notes", writes: ["src/main.ts"] }] }, bot);
    const w = "thr_2";
    await t.call("bots_begin", {}, w);
    write(t.worktree(w), "notes.txt", "one\nTWO\nthree\n");
    await t.call("bots_record_fact", { facts: [observed("line two is uppercase")] }, w);
    expect(text(await t.call("bots_finish_intent", { status: "done", summary: "edited", outsideReason: "the notes belong here" }, w))).toMatch(/not applied/);
    const overview = text(await t.call("bots_overview", {}, bot));
    expect(overview).toMatch(/unmerged/);
    const id = intentId(overview, "Edit notes");
    // The bot is told once, not again in a digest.
    expect(t.sends.filter((s) => s.threadId === bot)).toHaveLength(1);

    // The same line changes in the checkout before the bot accepts the patch.
    write(repo, "notes.txt", "one\n2\nthree\n");
    const conflict = await t.call("bots_integrate", { intentId: id, allowOutside: true }, bot);
    expect(isError(conflict)).toBe(true);
    await t.idle(bot);
    expect(t.sends.at(-1)!.input[0]!.text).toMatch(/unmerged/);

    await t.call("bots_dispatch", { intents: [{ summary: "Merge the notes edit", resolves: [id] }] }, bot);
    const r = "thr_3";
    expect(text(await t.call("bots_begin", {}, r))).toMatch(/conflict markers|\.rej/);
    write(t.worktree(r), "notes.txt", "one\nTWO (2)\nthree\n");
    for (const leftover of ["notes.txt.rej", "notes.txt.orig"]) {
      if (existsSync(join(t.worktree(r), leftover))) execFileSync("rm", [join(t.worktree(r), leftover)]);
    }
    await t.call("bots_record_fact", { facts: [observed("merged both edits")] }, r);
    const done = await t.call("bots_finish_intent", { status: "done", summary: "merged" }, r);
    expect(text(done)).toMatch(/applied to the checkout/);
    expect(readFileSync(join(repo, "notes.txt"), "utf8")).toBe("one\nTWO (2)\nthree\n");
    expect(text(await t.call("bots_overview", {}, bot))).not.toMatch(/\[unmerged\]/);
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
