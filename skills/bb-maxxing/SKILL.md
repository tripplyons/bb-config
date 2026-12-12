---
name: bb-maxxing
description: Use when the user asks to bb-maxx or invokes $bb-maxxing. Coordinate parallel BB workers through one persistent orchestrator with direct peer handoffs and independent verification.
---

Keep the user in one conversation. The root owns decisions and results. One persistent orchestrator owns delivery. Workers coordinate directly. Use parallelism to finish the whole outcome sooner, including integration and verification.

## 1. Set up once (root)

For a requested swarm, run `bb status --json` and `bb thread show --self --json`. Require a root thread with `thread.parentThreadId` null and `thread.canSpawnChild` true. If unavailable, report the specific blocker. Never nest another swarm.

Read thread and project IDs, environment ID, machine, path, Git status, branch, and execution options. Keep everyone on the same machine. Discover targets with `bb provider list --environment "$BB_ENVIRONMENT_ID" --json` and `bb provider models <provider> --environment "$BB_ENVIRONMENT_ID" --json`. Probe unknown reasoning support with `--selected-model <model>`.

Resolve missing choices in one batch. Recommend a worker cap based on independent work.

- Cap `N` counts active builders, reviewers, and checkers together. Exclude the orchestrator.
- Confirm worker provider, model, supported reasoning, service tier, and options. Flag paid tiers. Use root permission mode if supported. Ask before substituting. Default orchestrator to root settings and reviewers and checkers to worker settings.
- Ask once during setup whether the orchestrator should commit verified work unless already answered. Without explicit approval leave edits uncommitted. Carry the answer into every handoff. A swarm request grants no permission to switch branches, push, deploy, or install changes.

Use an absolute shared `runDir` under `.bb/bb-maxxing/<run>/` in Git or `$BB_THREAD_STORAGE/bb-maxxing/<run>/` otherwise. Check ignore rules. Use `git rev-parse --git-path info/exclude` for a local exclusion if needed. Record root and orchestrator IDs, project, environment, machine, branch, targets, cap, commit decision, and status in `state.json`.

## 2. Launch and steer (root)

Reuse the orchestrator for follow-ups unless asked for a new one. Write the task, success checks, constraints, run directory, state, and sections 3 through 5 into its brief.

```sh
bb thread spawn --project "$BB_PROJECT_ID" --environment "$BB_ENVIRONMENT_ID" \
  --parent-self --parent-notifications stuck --visibility visible \
  --provider "<provider>" --model "<model>" --permission-mode "<mode>" \
  --title "Swarm orchestrator: <run>" --prompt-file "<runDir>/orchestrator-brief.md" --json
```

For every spawn pass resolved `--reasoning-level`, `--service-tier`, and repeatable `--option key=value` explicitly. Omit `--project` if projectless. For a requested remote machine, discover targets there with `--machine`. Replace `--environment` with `--machine <id> --new-environment worktree` (or `personal` if projectless). Have the orchestrator initialize shared state there and report its path.

Record the returned ID, share `@thread:<id>`, and end the turn. BB wakes root for blockers. Read state files for status. Forward instructions with `bb thread tell <id> --mode steer --message-file -` while active or `--mode auto` when idle. Use quoted heredocs. For a stop request, halt workers through the orchestrator, then verify. If unresponsive, stop the affected threads directly.

Resolve blockers from evidence first. Relay decisions only the user can make. Report the final verified result, changed paths, checks, gaps, and orchestrator link.

## 3. Keep work moving (orchestrator)

Define the end-to-end check first. Split around independent outcomes and file ownership. Start ready work together. If one task dominates, peel off a test, dependency, or independent investigation. Keep useful slots busy within `N`.

- Maintain `roster.json` with IDs, thread IDs, roles, status, environments, and worktree paths. Initialize `workers/<id>.json` with scope, files, interfaces provided and consumed, and notes. Each active worker owns its file until it finishes. After compaction reread state, roster, and worker files before dispatching.
- Default to explicit `--environment <id>` for disjoint shared edits. For overlap use `--new-environment worktree --base-branch refs/heads/<branch>` or the exact HEAD SHA. Account for missing uncommitted changes. Preserve user work.
- Use the spawn pattern above with the worker's resolved flags, `--parent-notifications auto`, `--lifecycle-owner-thread "$BB_THREAD_ID"`, a unique title, and `workers/<id>-brief.md`. Include section 4, owned paths, peers, dependencies, and completion checks. Record each returned ID immediately. Connect new peers both ways.
- Dispatch all ready assignments before ending the turn. On wake, reconcile handoffs and refill slots. Use notifications instead of polling.
- Inspect blocks with `bb thread interactions list <id> --json`. Resolve only questions and actions covered by the brief. Stop stuck workers with `bb thread stop <id>`, verify status, and retry once with a better brief. Keep independent work moving.
- Tell root via `bb thread tell <rootThreadId> --mode auto --message-file -` for user decisions, changes to the goal, repeated failures, and verified completion. Keep routine updates in the files.

## 4. Coordinate directly (workers)

Read roster and worker files before editing. Agree on interfaces with active peers before changing shared behavior. Send discoveries that invalidate their assumptions immediately with evidence. Use `bb thread tell <peerThreadId> --mode steer --message-file -`. A queued message needs no resend. For inactive peers read their notes or `bb thread output <id>`.

Trade work directly by agreement. Both peers update their own scope, files, provides, consumes, and notes before editing transferred paths. Continue independent work while waiting. Report conflicts with finished work to the orchestrator.

Finish with paths, trades, checks, results, and open issues. BB delivers your final reply. Leave Git staging, commits, thread management, and further dispatch to the orchestrator.

## 5. Prove delivery (orchestrator)

Assign fresh reviewers to inspect scope, diffs, untracked files, and regressions. Assign fresh checkers to run acceptance tests. Never let a builder certify its own work. Integrate reviewed worktree changes into the original checkout, preserving intervening edits. Check the combined result with fresh workers. For non-Git work inspect files directly.

Send defects back with reproduction steps. Recheck fixes independently. Escalate a second identical failure with the command and output. Commit only explicitly approved, reviewed, passing work on the current branch. Stage just the intended changes.

Once integrated work is verified and peers are finished with it, archive and stop finished workers. Use `bb environment cleanup <envId>` only for clean, unused managed worktrees created by this run. Never delete threads. Update roster and worker records. Mark the run done only when all goals pass. Send root the result, changed paths, any approved commits, reviewer and checker evidence, and remaining limits.
