// Per-run serialization, the planner's checkout, and the environments that
// worker and reviewer threads start in.

import { BoardError, type Run, type Target } from "./board.js";
import * as git from "./git.js";
import type { Runtime } from "./runtime.js";

export function targetArgs(target: Target, fallbackProvider: string | null) {
  const providerId = target.provider ?? fallbackProvider;
  return {
    ...(providerId ? { providerId } : {}),
    ...(target.model ? { model: target.model } : {}),
    ...(target.reasoningLevel ? { reasoningLevel: target.reasoningLevel } : {}),
    ...(target.serviceTier ? { serviceTier: target.serviceTier } : {}),
    ...(target.sessionOptions ? { sessionOptions: target.sessionOptions } : {}),
  };
}

/** Where a new worker or reviewer thread starts. */
export type ChildEnvironment =
  | { type: "host"; hostId?: string; workspace: { type: "unmanaged"; path: null } | { type: "managed-worktree"; baseBranch: { kind: "named"; name: string } } }
  | { type: "reuse"; environmentId: string };

/** What the workspace module adds to the runtime. */
export interface WorkspaceApi {
  /**
   * Runs `fn` after every earlier locked call for the same run settles. It
   * guards the checkout: snapshots, integrations, and dispatch. Never nest it.
   */
  withRunLock<T>(runId: string, fn: () => Promise<T>): Promise<T>;
  threadWorkspace(threadId: string): Promise<{ environmentId: string; path: string } | null>;
  /** The planner's checkout, where integrated work lands. */
  checkoutRoot(run: Run): Promise<string | null>;
  ensureWorkspace(run: Run): Promise<Run>;
  plannerProvider(run: Run): Promise<string | null>;
  projectCheckout(projectId: string): Promise<ChildEnvironment>;
  childEnvironment(run: Run): Promise<ChildEnvironment>;
}

export function createWorkspace(rt: Runtime): WorkspaceApi {
  const { bb, board } = rt;

  // ------------------------------------------------------------ per-run serialization

  const chains = new Map<string, Promise<unknown>>();

  /**
   * Runs `fn` after every earlier locked call for the same run settles. It
   * guards the checkout: snapshots, integrations, and dispatch. Never nest it.
   */
  function withRunLock<T>(runId: string, fn: () => Promise<T>): Promise<T> {
    const previous = chains.get(runId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(fn);
    chains.set(runId, next);
    return next;
  }

  // ------------------------------------------------------------ workspace

  const roots = new Map<string, string>();

  async function environmentPath(environmentId: string): Promise<string | null> {
    try {
      return (await bb.sdk.environments.get({ environmentId })).path ?? null;
    } catch {
      return null;
    }
  }

  async function threadWorkspace(threadId: string): Promise<{ environmentId: string; path: string } | null> {
    try {
      const thread = await bb.sdk.threads.get({ threadId });
      if (!thread.environmentId) return null;
      const path = await environmentPath(thread.environmentId);
      return path ? { environmentId: thread.environmentId, path } : null;
    } catch {
      return null;
    }
  }

  /**
   * The planner's checkout, where integrated work lands. Resolves the run's
   * environment from the planner thread when the run started without one.
   */
  async function checkoutRoot(run: Run): Promise<string | null> {
    const cached = roots.get(run.id);
    if (cached) return cached;
    let environmentId = run.environmentId;
    if (!environmentId && run.plannerThreadId) {
      try {
        environmentId = (await bb.sdk.threads.get({ threadId: run.plannerThreadId })).environmentId ?? null;
        if (environmentId) board.updateRun(run.id, { environmentId });
      } catch {
        environmentId = null;
      }
    }
    if (!environmentId) return null;
    const path = await environmentPath(environmentId);
    if (!path) return null;
    const root = (await git.repoRoot(path)) ?? path;
    roots.set(run.id, root);
    return root;
  }

  /**
   * Settles the run's workspace mode the first time it matters: worktrees at
   * the checkout's HEAD for a git checkout, the shared checkout otherwise.
   */
  async function ensureWorkspace(run: Run): Promise<Run> {
    if (run.settings.workspace !== "pending") return run;
    const root = await checkoutRoot(run);
    if (!root) return run;
    if ((await git.repoRoot(root)) === null) {
      return board.updateRun(run.id, { settings: { ...run.settings, workspace: "shared" } });
    }
    const head = await git.headCommit(root);
    return board.updateRun(run.id, { settings: { ...run.settings, workspace: "worktree" }, baselineCommit: head });
  }

  async function hostOf(run: Run): Promise<string | undefined> {
    const current = board.getRun(run.id) ?? run;
    if (!current.environmentId) return undefined;
    try {
      return (await bb.sdk.environments.get({ environmentId: current.environmentId })).hostId;
    } catch {
      return undefined;
    }
  }

  async function plannerProvider(run: Run): Promise<string | null> {
    if (!run.plannerThreadId) return null;
    try {
      return (await bb.sdk.threads.get({ threadId: run.plannerThreadId })).providerId ?? null;
    } catch {
      return null;
    }
  }

  /**
   * The project's own checkout on its default host. bb's project default can
   * be a fresh worktree, which archiving the planner would retire along with
   * the run's integrated result, so a run never asks for it.
   */
  async function projectCheckout(projectId: string) {
    const project = await bb.sdk.projects.get({ projectId });
    const source = project.sources.find((s) => s.isDefault) ?? project.sources[0];
    if (!source?.hostId) {
      throw new BoardError(`project ${projectId} has no checkout on a machine. Start the run from a thread in that project.`);
    }
    // A null path is the host's configured checkout for the project.
    return { type: "host" as const, hostId: source.hostId, workspace: { type: "unmanaged" as const, path: null } };
  }

  async function childEnvironment(run: Run) {
    if (run.settings.workspace === "worktree" && run.baselineCommit) {
      const hostId = await hostOf(run);
      return {
        type: "host" as const,
        ...(hostId ? { hostId } : {}),
        workspace: { type: "managed-worktree" as const, baseBranch: { kind: "named" as const, name: run.baselineCommit } },
      };
    }
    const environmentId = (board.getRun(run.id) ?? run).environmentId;
    return environmentId ? { type: "reuse" as const, environmentId } : await projectCheckout(run.projectId);
  }

  return { withRunLock, threadWorkspace, checkoutRoot, ensureWorkspace, plannerProvider, projectCheckout, childEnvironment };
}
