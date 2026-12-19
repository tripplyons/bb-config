import type { z } from "zod";
import { BoardError, type BoardNode } from "./board.js";
import { message } from "./shared.js";
import type { answerSchema } from "./schemas.js";
import { outlineOnlyRequest, OUTLINE_UPDATE } from "./prompts.js";
import type { Runtime } from "./runtime.js";

type Answer = z.infer<typeof answerSchema>;

/** Validate the batch before sending. Deliver once per recipient. If a
 * recipient is unavailable, leave just its decisions open for retry. */
export function sendAnswers(rt: Runtime, runId: string, answers: Answer[], by: "bot" | "user") {
  const { board } = rt;
  return rt.withRunLock(runId, async () => {
    const run = board.requireRun(runId);
    if (board.isArchived(run.botId)) throw new BoardError("Restore this archived bot before answering.");
    const completed = run.status === "complete" && board.currentRun(run.botId)?.id === run.id;
    if (!completed && run.status !== "running") throw new BoardError("These questions have closed.");
    const groups = new Map<string, Array<{ q: BoardNode; worker: BoardNode | null; answer: string | null }>>();
    const seen = new Set<number>();
    for (const { questionId, answer, revision } of answers) {
      const q = board.requireNode(questionId, run.id, "question");
      if (q.status !== "open" || q.data.revision !== revision || seen.has(q.id)) {
        throw new BoardError(`Question #${q.id} changed or closed. Review the current questions before sending.`);
      }
      seen.add(q.id);
      if (by === "bot" && q.data.audience === "user") throw new BoardError("Wait for the user to decide. Relay their explicit answer with fromUser.");
      const worker = q.data.intentId ? board.requireNode(Number(q.data.intentId), runId, "intent") : null;
      if (completed && (worker || q.origin !== "bot" || q.data.audience !== "user")) throw new BoardError("These questions have closed.");
      if (worker && (worker.status !== "waiting" || worker.data.questionId !== q.id)) throw new BoardError("That worker is no longer waiting.");
      const to = worker ? worker.threadId : run.botThreadId;
      if (!to) throw new BoardError("The recipient has no thread.");
      const batch = groups.get(to) ?? [];
      batch.push({ q, worker, answer });
      groups.set(to, batch);
    }

    const sent: number[] = [];
    const errors: string[] = [];
    for (const [threadId, batch] of groups) {
      if (board.requireRun(runId).status !== run.status) {
        errors.push("Work stopped before all answers were sent.");
        break;
      }
      const body = batch.map(({ q, answer }) => answer === null
        ? `The user dismissed #${q.id} (${q.summary}). No approval was given. Do not take the proposed action.`
        : `The ${by} answered your question #${q.id}.\nQ: ${q.summary}\nA: ${answer}`).join("\n\n");
      try {
        let next = completed ? "The run is complete. Stay in this conversation." : "Continue any unblocked work.";
        if (completed && batch.some(({ answer }) => answer !== null && !outlineOnlyRequest(answer))) {
          next += " If the user's answer explicitly requests repository work or investigation, call bots_set_goals with add now. No extra chat confirmation is needed. A preference alone does not authorize work.";
        }
        const update = threadId === run.botThreadId && batch.some(item => item.answer !== null);
        await rt.sendText(threadId, `[Bots] ${body}\n\n${next}${update ? " " + OUTLINE_UPDATE : ""}`);
      } catch (error) {
        errors.push(`Could not send #${batch.map(b => b.q.id).join(", #")}. ${message(error)}`);
        continue;
      }
      for (const { q, worker, answer } of batch) {
        if (board.getNode(q.id)?.status !== "open") continue;
        // Only delivered user answers to the completed run's bot enter the
        // same follow-up window as chat. A final reply closes that window.
        const post = completed && by === "user" && answer !== null
          ? board.post(runId, "user", answer, {
              followUp: true, decisionQuestion: q.summary, outlineOnly: outlineOnlyRequest(answer),
            })
          : null;
        board.updateNode(q.id, {
          status: answer === null ? "dismissed" : "answered",
          data: { answer, answeredBy: by, answeredAt: Date.now(), ...(post && { answerPostId: post.id }) },
        });
        if (worker && board.getNode(worker.id)?.status === "waiting") {
          board.updateNode(worker.id, { status: "running", data: { questionId: null } });
        }
        rt.cancelQuestionReminder(q.id);
        sent.push(q.id);
      }
    }
    return { sent, errors };
  });
}

export async function answerOne(rt: Runtime, q: BoardNode, answer: string, by: "user" | "bot") {
  const result = await sendAnswers(rt, q.runId, [{ questionId: q.id, revision: Number(q.data.revision), answer }], by);
  if (result.errors.length) throw new BoardError(result.errors.join("\n"));
  return `Answered question #${q.id}. The recipient can resume.`;
}
