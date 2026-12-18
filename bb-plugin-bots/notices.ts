// Messages to threads, batched digests of finished work for the bot,
// and token measurement of finished threads.

import { type BoardNode, oneLine, reviewGroup, type Run, type Usage } from "./board.js";
import { message } from "./shared.js";
import { OUTLINE_UPDATE } from "./prompts.js";
import type { Runtime } from "./runtime.js";

/** What the notices module adds to the runtime. */
export interface NoticesApi {
  sendText(threadId: string, text: string, mode?: "steer-if-active"): Promise<void>;
  notifyBot(run: Run, text: string, about?: number[]): Promise<boolean>;
  digestTimers: Map<string, ReturnType<typeof setTimeout>>;
  settleNotices(runId: string): Promise<void>;
  threadUsage(threadId: string): Promise<Usage | null>;
  measureNode(node: BoardNode, threadId: string): Promise<void>;
}

export function createNotices(rt: Runtime): NoticesApi {
  const { bb, board } = rt;

  // ------------------------------------------------------------ thread messaging

  async function sendText(threadId: string, text: string, mode: "steer-if-active" = "steer-if-active"): Promise<void> {
    // A thread that was just given work is not stalled.
    rt.touch(threadId);
    await bb.sdk.threads.send({
      threadId,
      mode,
      input: [{ type: "text", text, mentions: [] }],
    });
  }

  /**
   * Sends the bot a message and counts it. `about` names nodes whose
   * ending the message reports, so the next digest does not repeat them.
   */
  async function notifyBot(run: Run, text: string, about: number[] = []): Promise<boolean> {
    for (const id of about) {
      if (typeof board.getNode(id)?.data.noticeAt === "number") board.updateNode(id, { data: { noticeAt: null } });
    }
    const current = board.getRun(run.id);
    if (!current?.botThreadId || board.isArchived(current.botId) || board.currentRun(current.botId)?.id !== run.id) return false;
    try {
      await sendText(current.botThreadId, text, "steer-if-active");
      if (board.getRun(run.id)) board.bumpStats(run.id, { botNotices: 1 });
      return true;
    } catch (error) {
      bb.log.warn(`could not notify bot of ${run.id}: ${message(error)}`);
      return false;
    }
  }

  // ------------------------------------------------------------ bot digests

  // Workers and reviewers start with parentNotifications "stuck", so bb does
  // not wake the bot each time one of their turns ends. The plugin tells
  // the bot instead: every ending is marked on its node (data.noticeAt)
  // and sent in one message per batch window. A plugin reload finds the
  // marks again, so no ending is lost.
  const digestTimers = new Map<string, ReturnType<typeof setTimeout>>();

  function digestLine(node: BoardNode): string {
    if (node.kind === "review") {
      const outcome = board.outcomeOf(board.reviewParts(node));
      const ids = outcome.parts.map((p) => `#${p.id}`).join(", ");
      const split = outcome.parts.length > 1;
      const said = outcome.parts
        .filter((p) => p.data.feedback)
        .map((p) => `${split ? `Part ${Number(p.data.part)} (#${p.id}, ${p.status}): ` : ""}${oneLine(String(p.data.feedback), split ? 500 : 1200)}`);
      const failed = outcome.parts.filter((p) => p.status === "failed");
      const lines = [`- Review ${ids} of cycle ${outcome.cycle}: ${outcome.status}.`];
      if (outcome.status === "failed") {
        lines[0] += ` ${failed.map((p) => `#${p.id} gave no verdict (${oneLine(String(p.data.error ?? "no reason recorded"), 200)})`).join("; ")}. Request another review.`;
      }
      const notPassed = [...outcome.checks].filter(([, check]) => check.verdict !== "pass").map(([goal]) => `#${goal}`);
      if (notPassed.length) lines.push(`  Goals that did not pass: ${notPassed.join(", ")}.`);
      if (outcome.checkIn.length) {
        lines.push(`  Goals ${outcome.checkIn.map((g) => `#${g}`).join(", ")} failed two reviews in a row. Take them to the user before you dispatch more work.`);
      }
      for (const line of said) lines.push(`  ${line}`);
      return lines.join("\n");
    }
    const head = `- Intent #${node.id} (${oneLine(node.summary, 100)})`;
    const report = node.data.report ? ` Report: ${oneLine(String(node.data.report), 400)}` : "";
    if (node.status === "done") {
      const files = (node.data.files as string[] | undefined)?.length ?? 0;
      return `${head} is done${files ? `; ${files} file${files === 1 ? " is" : "s are"} in the checkout` : ""}.${report}`;
    }
    if (node.status === "unmerged") {
      return `${head} finished, but its patch is not in the checkout: ${oneLine(String(node.data.integrationError ?? "not integrated"), 400)}. Dispatch an intent with resolves: [${node.id}], or stop it.${report}`;
    }
    const why = node.data.error ? `: ${oneLine(String(node.data.error), 300)}` : "";
    const next = node.data.handover || node.data.patch ? ` Continue it with continues: [${node.id}].` : "";
    return `${head} ended as ${node.status}${why}.${next}${report}`;
  }

  /**
   * Tells the bot which intents and reviews ended since it last heard.
   * A finished intent waits for the batch window while other workers run, so
   * a burst of results costs the bot one turn. A failure, a review, and
   * the last result before the run goes quiet are sent at once.
   */
  async function settleNotices(runId: string): Promise<void> {
    if (rt.disposed) return;
    const run = board.getRun(runId);
    if (!run) return;
    const pending = board.pendingNotices(runId);
    if (!pending.length) return;
    if (run.status !== "running") {
      for (const node of pending) board.updateNode(node.id, { data: { noticeAt: null } });
      return;
    }
    // A review speaks once, after its last part ends.
    const ready = pending.filter((n) => n.kind !== "review" || !board.reviewParts(n).some((p) => p.status === "running"));
    if (!ready.length) return;
    const now = Date.now();
    const dueAt = Math.min(...ready.map((n) => Number(n.data.noticeAt))) + rt.settings.wakeWindowSeconds * 1000;
    const busy = board.countNodes(runId, "intent", ["running", "merging"]) > 0;
    const urgent = ready.some((n) => n.kind === "review" || n.status !== "done");
    if (busy && !urgent && now < dueAt) {
      if (!digestTimers.has(runId)) {
        const timer = setTimeout(() => {
          digestTimers.delete(runId);
          void settleNotices(runId);
        }, dueAt - now);
        timer.unref?.();
        digestTimers.set(runId, timer);
      }
      return;
    }
    const timer = digestTimers.get(runId);
    if (timer) clearTimeout(timer);
    digestTimers.delete(runId);
    // One line per review, whichever of its parts carry a mark.
    const seen = new Set<number>();
    const lines: string[] = [];
    for (const node of ready) {
      const key = node.kind === "review" ? reviewGroup(node) : node.id;
      if (!seen.has(key)) lines.push(digestLine(node));
      seen.add(key);
    }
    for (const node of ready) board.updateNode(node.id, { data: { noticeAt: null } });
    const running = board.listNodes(runId, "intent", { statuses: ["running", "waiting", "merging"] });
    const queued = board.countNodes(runId, "intent", ["queued"]);
    const state = running.length || queued
      ? `Still at work: ${running.length ? running.map((i) => `#${i.id}`).join(", ") : "none"}. Queued: ${queued}.`
      : "No intent is running or queued now.";
    const sent = await notifyBot(
      run,
      `[Bots] Run ${run.id}, ${lines.length} result${lines.length === 1 ? "" : "s"}:\n${lines.join("\n")}\n${state} Read more with bots_node or bots_worker_output. ${OUTLINE_UPDATE}`,
    );
    // An undelivered digest stays marked for the next try.
    if (!sent && run.botThreadId) {
      for (const node of ready) {
        if (board.getNode(node.id)) board.updateNode(node.id, { data: { noticeAt: node.data.noticeAt } });
      }
    }
  }

  // ------------------------------------------------------------ measurement

  /** Reads how many tokens a thread has used so far, as its provider reported. */
  async function threadUsage(threadId: string): Promise<Usage | null> {
    try {
      const rows = await bb.sdk.threads.events.list({ threadId, types: ["thread/tokenUsage/updated"], order: "desc", limit: "1" });
      const total = (rows[0]?.data as { tokenUsage?: { total?: Record<string, unknown> } } | undefined)?.tokenUsage?.total;
      if (!total || typeof total.totalTokens !== "number") return null;
      const n = (key: string) => (typeof total[key] === "number" ? Number(total[key]) : 0);
      return { total: n("totalTokens"), input: n("inputTokens"), cached: n("cachedInputTokens"), output: n("outputTokens") };
    } catch {
      return null;
    }
  }

  /** Records a worker's or reviewer's token use after one of its turns ends. */
  async function measureNode(node: BoardNode, threadId: string): Promise<void> {
    const usage = await threadUsage(threadId);
    if (rt.disposed || !usage || !board.getNode(node.id)) return;
    if ((board.getNode(node.id)!.data.usage as Usage | undefined)?.total === usage.total) return;
    board.recordUsage(node.id, usage);
  }

  return { sendText, notifyBot, digestTimers, settleNotices, threadUsage, measureNode };
}
