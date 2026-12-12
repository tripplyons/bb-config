// Per-run serialization, the bot's checkout, and the environments that
// worker and reviewer threads start in.

import { BoardError, type Run, type Target } from "./board.js";
import * as git from "./git.js";
import type { Core } from "./runtime.js";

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

export type Checkout = {
  root: string;
  baseline: string;
  hostId: string;
  environment: { type: "reuse"; environmentId: string }
    | { type: "host"; hostId: string; workspace: { type: "unmanaged"; path: null } };
};

export type WorkspaceApi = ReturnType<typeof createWorkspace>;

export function createWorkspace(rt: Core) {
  const { bb } = rt;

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
    const release = () => { if (chains.get(runId) === next) chains.delete(runId); };
    void next.then(release, release);
    return next;
  }

  // Git and smoke checks run in the BB server process. Never interpret a
  // path from another machine as a local path, even when it happens to exist.
  async function resolveCheckout(projectId: string, environmentId?: string | null): Promise<Checkout> {
    const { primaryHostId } = await bb.sdk.system.config();
    if (!primaryHostId) throw new BoardError("Bots needs a local BB machine to run Git.");
    const project = await bb.sdk.projects.get({ projectId });
    const source = project.sources.find((s) => s.hostId === primaryHostId && s.type === "local_path");
    if (!source?.path) throw new BoardError("Select a Git project with a checkout on this BB server. Remote and personal workspaces cannot host the crew.");
    let path = source.path;
    if (environmentId) {
      const environment = await bb.sdk.environments.get({ environmentId });
      if (environment.hostId !== primaryHostId || environment.projectId !== projectId || !environment.path ||
          environment.status !== "ready" || environment.managed) {
        throw new BoardError("Select this project's local checkout. Remote machines and temporary worker environments cannot host a bot.");
      }
      path = environment.path;
    }
    const root = await git.repoRoot(path);
    if (!root) throw new BoardError("Bots requires a local Git checkout. Every worker and reviewer needs an isolated worktree.");
    if (!await git.samePath(root, source.path) || !await git.samePath(root, path)) {
      throw new BoardError("Select the project checkout at the Git repository root. Bots cannot isolate work in a subfolder or a different checkout.");
    }
    const baseline = await git.headCommit(root).catch(() => {
      throw new BoardError("This Git checkout has no HEAD. Choose a project with at least one commit.");
    });
    return {
      root, baseline, hostId: primaryHostId,
      environment: environmentId ? { type: "reuse", environmentId }
        : { type: "host", hostId: primaryHostId, workspace: { type: "unmanaged", path: null } },
    };
  }

  async function threadWorkspace(threadId: string) {
    const thread = await bb.sdk.threads.get({ threadId });
    if (!thread.environmentId) return null;
    const env = await bb.sdk.environments.get({ environmentId: thread.environmentId });
    if (!env.path || env.status !== "ready") return null;
    if (env.hostId !== (await bb.sdk.system.config()).primaryHostId || !env.managed || !env.isWorktree || env.projectId !== thread.projectId) {
      throw new BoardError("BB did not provision a local worktree for this thread. Stop before editing and report the workspace error.");
    }
    return { environmentId: env.id, path: env.path };
  }

  async function checkoutRoot(run: Run): Promise<string> {
    const { checkout, hostId } = run.settings;
    if (!checkout || !hostId || hostId !== (await bb.sdk.system.config()).primaryHostId) {
      throw new BoardError("The bot's original local checkout is unavailable. Restore it before continuing.");
    }
    return checkout;
  }

  async function ensureWorkspace(run: Run): Promise<Run> {
    const root = await checkoutRoot(run);
    const actual = await git.repoRoot(root);
    if (!run.baselineCommit || !actual || !await git.samePath(root, actual)) {
      throw new BoardError("The bot's checkout is no longer available. Workers require an isolated Git worktree.");
    }
    return run;
  }

  async function botProvider(run: Run): Promise<string | null> {
    if (run.settings.bot.provider) return run.settings.bot.provider;
    if (!run.botThreadId) return null;
    return (await bb.sdk.threads.get({ threadId: run.botThreadId })).providerId;
  }

  function childEnvironment(run: Run) {
    if (!run.baselineCommit || !run.settings.hostId) throw new BoardError("Missing worktree baseline or host.");
    return {
      type: "host" as const, hostId: run.settings.hostId,
      workspace: { type: "managed-worktree" as const, baseBranch: { kind: "named" as const, name: run.baselineCommit } },
    };
  }

  return { withRunLock, threadWorkspace, checkoutRoot, resolveCheckout, ensureWorkspace, botProvider, childEnvironment };

}
