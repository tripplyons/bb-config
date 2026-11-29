// The `board` RPC method that the Board tab reads.

import { type BoardNode, type Target } from "./board.js";
import { type BoardView, FACT_LIMIT, type NodeView, rpcContract } from "./rpc.js";
import { type Role } from "./shared.js";
import { pausedUntil } from "./dispatch.js";
import type { Runtime } from "./runtime.js";

function nodeView(node: BoardNode): NodeView {
  // A worker's full output can be 40 KB; the panel links to its thread instead.
  const { output: _output, ...data } = node.data;
  return {
    id: node.id,
    kind: node.kind,
    status: node.status,
    summary: node.summary,
    detail: node.detail,
    data,
    origin: node.origin,
    threadId: node.threadId,
    createdAt: node.createdAt,
    updatedAt: node.updatedAt,
  };
}

export function registerView(rt: Runtime): void {
  const { bb, board } = rt;

  function boardViewFor(role: Role): BoardView {
    const run = board.requireRun(role.run.id);
    const kinds = ["goal", "constraint", "intent", "hint", "question", "review", "fix", "message"] as const;
    const nodes = kinds.flatMap((k) => board.listNodes(run.id, k)).sort((a, b) => a.id - b.id);
    const target = (t: Target) => ({ provider: t.provider, model: t.model, reasoningLevel: t.reasoningLevel });
    return {
      role: role.role,
      nodeId: role.role === "worker" ? role.intent.id : role.role === "reviewer" ? role.review.id : null,
      run: {
        id: run.id,
        title: run.title,
        request: run.request,
        status: run.status,
        summary: run.summary,
        cycle: run.cycle,
        plannerThreadId: run.plannerThreadId,
        baselineCommit: run.baselineCommit,
        context: run.context,
        todo: run.todo,
        deadlineAt: run.deadlineAt,
        createdAt: run.createdAt,
        finishedAt: run.finishedAt,
        settings: {
          parallel: run.settings.parallel,
          maxIntents: run.settings.maxIntents,
          workspace: run.settings.workspace,
          checks: run.settings.checks,
          review: run.settings.review,
          setup: run.settings.setup,
          smokeCheck: run.settings.smokeCheck,
          workers: run.settings.workers.map(target),
          reviewer: target(run.settings.reviewer),
          reviewParts: run.settings.reviewParts,
          mergeGate: run.settings.mergeGate,
        },
      },
      measure: { ...board.measure(run.id), pausedUntil: run.status === "running" ? pausedUntil(run) : null },
      nodes: nodes.map(nodeView),
      facts: board.listNodes(run.id, "fact", { order: "desc", limit: FACT_LIMIT }).map(nodeView),
      factCount: board.countNodes(run.id, "fact"),
    };
  }

  bb.rpc.register(rpcContract, {
    async board({ threadId }) {
      // Read-only: unlike resolveRole, this never binds a thread to the board.
      let role = rt.roleFromDb(threadId);
      if (!role) {
        try {
          role = rt.roleFromMetadata(threadId, await bb.sdk.threads.getPluginMetadata({ threadId }));
        } catch {
          role = null;
        }
      }
      return role ? boardViewFor(role) : null;
    },
  });}
