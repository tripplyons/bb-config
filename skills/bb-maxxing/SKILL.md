---
name: bb-maxxing
description: Runs a two-layer BB swarm with a persistent swarm orchestrator between the root thread and parallel workers that coordinate directly. Use when the user asks to bb-maxx or invokes bb-maxxing.
---

# BB maxxing

This skill runs a two-layer swarm below the user so worker events do not crowd the root thread:

- Root thread (layer 0): interacts only with the user and one persistent swarm orchestrator. It
  resolves settings, starts or resumes the orchestrator, answers status checks from shared run
  files, relays user instructions, and surfaces escalations and final results. It does not spawn
  workers, run checks, or narrate per-worker events.
- Swarm orchestrator (layer 1): one persistent child thread per root thread. It decomposes work,
  schedules workers up to cap `N`, maintains shared run state, handles blocked worker interactions,
  integrates worktrees when used, dispatches fresh reviewer and checker workers, commits reviewed
  units, archives finished workers, and escalates only exceptions and the verified result to the
  root thread.
- Workers (layer 2): parallel builder, reviewer, and checker threads spawned by the orchestrator.
  Active peers communicate directly via `bb thread tell` to align interfaces, trade subtasks, and
  renegotiate file ownership without routing through the orchestrator.

Invoking this skill authorizes those two layers (root to one orchestrator to up to `N` active
workers), writing run files under `.bb/bb-maxxing/<run>/` (or `$BB_THREAD_STORAGE/bb-maxxing/<run>/`
for projectless runs), archiving and stopping finished workers, and cleaning up unused managed
worktrees created by the run. The orchestrator may stage and commit verified work on the current
branch (see section 5); workers do not. It does not authorize layer-3 subagents or child threads,
branch changes, pushes, pull requests, deployment, configuration installation, or `bb thread delete`.
Do not run this skill from a child thread.

Run `bb status --json` and `bb thread show --self --json` first. Confirm `thread.parentThreadId`
is `null` and `thread.canSpawnChild` is `true`. If `bb` or these preconditions are missing, report
that and stop.

## 1. Settle targets and run state (root thread)

Read `rootThreadId`, `projectId`, `environment.id`, `environment.path`, `environment.isGitRepo`,
`environment.branchName`, `environment.hostId`, and `executionOptions` from
`bb thread show --self --json`.

Keep the orchestrator and all workers on the same machine so they share `runDir` on disk. By
default, target the root thread's environment (`--environment "$BB_ENVIRONMENT_ID"`), which stays
on the root thread's machine whether local or remote. If the user asks to run on a different
machine, resolve it with `bb machine list --json`, spawn the orchestrator with
`--machine <id-or-name>` and `--new-environment worktree` (or `personal` if projectless) instead of
`--environment "$BB_ENVIRONMENT_ID"`, and let the orchestrator own `runDir` on that machine.

Discover providers and models on the target machine with:

- `bb provider list --environment "$BB_ENVIRONMENT_ID" --json` (or `--machine <id-or-name>`)
- `bb provider models <provider> --environment "$BB_ENVIRONMENT_ID" --json` (or
  `--machine <id-or-name> [--project "$BB_PROJECT_ID"]`)

If a model reports `reasoningDiscovery: "unknown"`, probe it with `--selected-model <model>`. If a
requested provider, model, or option is unavailable or matches more than one entry, report it and
ask before substituting.

Resolve these settings before starting the orchestrator:

- Active worker cap `N`: builders, reviewers, and checkers combined, excluding the orchestrator.
  Ask if omitted. Never exceed `N`; run fewer only when work cannot split cleanly.
- Worker target: exact `provider`, `model`, `permissionMode`, and any supported `reasoningLevel`,
  `serviceTier`, and `--option` values. Read supported values from `bb provider list` and
  `bb provider models`, and ask for supported reasoning and fast/service-tier settings when omitted;
  do not infer them from the parent. Service tiers such as `fast` or `ultrafast` can increase
  usage or billing. Default `permissionMode` to the root thread's `executionOptions.permissionMode`
  when the worker provider supports it, else ask. Pass every resolved flag explicitly on every
  `bb thread spawn` so workers do not inherit project defaults.
- Orchestrator target: defaults to the root thread's `providerId` and `executionOptions` (verified
  against `bb provider models`) unless the user specifies another target.
- Reviewer and checker target: defaults to the worker target unless the user specifies a separate
  reviewer target.

Store run state in `runDir`:

- Git projects: `<project-root>/.bb/bb-maxxing/<run>/`. Check `git check-ignore .bb/bb-maxxing`;
  if not ignored, add `.bb/bb-maxxing/` to `.git/info/exclude` rather than editing `.gitignore`.
- Projectless or non-Git runs: `$BB_THREAD_STORAGE/bb-maxxing/<run>/`.

Files in `runDir`:

- `state.json`: `rootThreadId`, `projectId`, `environmentId`, `hostId`, `isGitRepo`,
  `orchestratorThreadId`, `workerCap`, resolved `targets`, and `status`.
- `roster.json`: orchestrator-written index of every worker (`id`, `threadId`, `role`, `status`,
  `environmentId`, `worktreePath`).
- `workers/<id>.json`: per-worker live state (`id`, `threadId`, `role`, `status`, `scope`,
  `files`, `provides`, `consumes`, `notes`), written only by that worker or by the orchestrator on
  spawn or finish so concurrent peers never overwrite each other. `provides` lists the interfaces,
  formats, and behaviors this unit defines or changes for others; `consumes` lists those it
  depends on and the unit that owns each.

## 2. Run the root liaison loop (root thread)

If this root thread has no active or reusable orchestrator (or the user asks for a fresh one),
write the self-contained orchestrator brief to `<runDir>/orchestrator-brief.md` and spawn it with
`bb thread spawn`:

```sh
bb thread spawn \
  --project "$BB_PROJECT_ID" \
  --environment "$BB_ENVIRONMENT_ID" \
  --parent-self \
  --parent-notifications stuck \
  --visibility visible \
  --provider "<provider>" \
  --model "<model>" \
  --permission-mode "<permissionMode>" \
  --title "Swarm orchestrator: <run>" \
  --prompt-file "<runDir>/orchestrator-brief.md" \
  --json
```

Include `--reasoning-level`, `--service-tier`, and repeatable `--option <key=value>` whenever
resolved. For projectless runs, omit `--project` (keep `--environment "$BB_ENVIRONMENT_ID"`, or
pass `--new-environment personal --machine <id-or-name>` when targeting another machine).

Use `--parent-notifications stuck` on the orchestrator so routine wave turns do not wake the root
thread, while failures, interruptions, and blocked interactions still wake root automatically. Pass
the task, constraints, `rootThreadId`, `projectId`, `environmentId`, `isGitRepo`, `branchName`,
absolute `runDir`, `N`, resolved worker and reviewer targets, and sections 3 through 5 in the
orchestrator brief. Record `orchestratorThreadId` in `state.json`, confirm launch briefly with
`@thread:<orchestratorThreadId>`, and end the turn. Do not poll or sleep.

- For follow-up requests or revisions in this root thread, reuse the persistent orchestrator via
  `bb thread tell <orchestratorThreadId> --mode auto --message-file -` (with a quoted heredoc
  `<<'EOF'` for multi-line text so the shell does not expand backticks or `$(...)`).
- For mid-run status checks, read `state.json`, `roster.json`, and `workers/*.json` directly
  without interrupting the orchestrator. Message the orchestrator only if the files are stale or
  the user asks for live detail not in the files.
- For user redirections, scope or cap changes, or answers to an escalation, forward them via
  `bb thread tell <orchestratorThreadId> --mode steer --message-file -` while active, or
  `--mode auto` if idle.
- For stop requests, tell the orchestrator to stop active workers and halt; call
  `bb thread stop <orchestratorThreadId>` only if it does not respond.
- When the orchestrator escalates via `bb thread tell` or BB wakes root because the orchestrator is
  `stuck`, inspect `bb thread interactions list <orchestratorThreadId> --json` if blocked, relay
  the exact blocker or question to the user, and forward their reply back down.
- When the orchestrator sends its final verified summary via `bb thread tell`, report the verified
  outcome, `@thread:<orchestratorThreadId>`, changed paths, reviewer and checker evidence, and
  remaining gaps. Do not redo checks unless the user asks or evidence is missing.

## 3. Manage the swarm (orchestrator)

Decompose the task into independent, bounded assignments and keep up to `N` active workers running
(builders, reviewers, and checkers combined). After lost context or compaction, read `state.json`,
`roster.json`, and `workers/*.json` first, then run `bb thread show <id> --json` only for active
workers whose state is unclear.

- Default to the shared checkout (`--environment "<environmentId>"`) with disjoint owned files in
  `workers/<id>.json` so coupled peers can trade work directly. Always pass `--environment` when
  sharing, because `bb thread spawn` creates a new worktree by default in Git projects. Use
  `--new-environment worktree --base-branch "refs/heads/<branchName>"` (or current `HEAD` SHA if
  detached; Git projects only) when file overlap risk is high or the user asks. Worktrees start
  from that commit without uncommitted edits (plus any tracked `.worktreeinclude` and
  `.bb-env-setup.sh`); never stash or reset user work.
- Write each worker's brief to `<runDir>/workers/<id>-brief.md` and spawn with `bb thread spawn`:
  pass `--project "<projectId>"` (omit if projectless), `--environment "<environmentId>"` (or
  `--new-environment worktree --base-branch "refs/heads/<branchName>"`), `--parent-self`,
  `--parent-notifications auto`, `--lifecycle-owner-thread "$BB_THREAD_ID"`, `--visibility visible`,
  explicit target flags (`--provider`, `--model`, `--permission-mode`, plus `--reasoning-level`,
  `--service-tier`, and `--option` as resolved), `--title "Swarm <run>: <id>"`,
  `--prompt-file "<runDir>/workers/<id>-brief.md"`, and `--json`. Immediately write `id`,
  `threadId`, `role`, `status: "active"`, `environmentId`, `worktreePath` (from
  `bb thread show <threadId> --json` for worktrees, else `null`), `scope`, `files`, `provides`,
  and `consumes` into `roster.json` and `workers/<id>.json`, then end the turn. Do not poll or
  sleep; `--parent-notifications auto` wakes the orchestrator when workers finish, fail, or block.
- When you launch a worker, fill `provides` and `consumes` in its `workers/<id>.json` from the
  decomposition and name in its brief the active peers on the other side of each entry, so it
  knows whom a change affects. When a new worker consumes something an active worker provides,
  tell both via `bb thread tell --mode steer`.
- On each worker wakeup, update `roster.json` and `workers/<id>.json`, inspect peer handoffs in
  `workers/*.json`, and dispatch the next ready work in the same turn. If progress depends mostly
  on one worker or task, look for pieces another worker can implement or verify independently.
  Prefer a split when it helps, within `N` and with fresh reviewers and checkers as in section 5.
- When a worker blocks on an interaction, inspect it with
  `bb thread interactions list <id> --json` and `bb thread interactions show <interactionId> <id> --json`.
  Resolve routine in-scope approvals or questions with `bb thread interactions approve|answer|respond`
  when this run's brief and authorization clearly cover them. Escalate destructive, out-of-scope,
  or user-decision interactions to `rootThreadId` and wait for the user's answer.
- Stop stuck or off-scope workers with `bb thread stop <id>` (if stop reports `in-progress`, confirm
  via `bb thread show <id> --json`) and replace them; retry a failed assignment once before
  escalating.
- Stay silent toward `rootThreadId` for routine launches, completions, peer trades, and single
  retries (`--parent-notifications stuck` keeps ordinary turn endings quiet). Message
  `rootThreadId` via `bb thread tell "<rootThreadId>" --mode auto --message-file -` only for
  blockers needing user input, material scope changes, the same review or check failure repeating
  twice, or the final verified closeout. Keep unrelated workers moving when safe.

## 4. Direct peer coordination (briefed into every worker)

Give every worker its `id`, role, goal, scope, owned paths, absolute `runDir`, and these rules:

- Read `<runDir>/roster.json` and `<runDir>/workers/*.json` before editing or messaging peers to
  get live peer `threadId`s, statuses, and owned files, including peers started in the same batch.
- Communicate directly with active peers via
  `bb thread tell <peerThreadId> --mode steer --message-file -` (using a quoted heredoc `<<'EOF'`
  for multi-line messages) to ask questions and agree on interfaces and file ownership. As you
  learn more, you can split or trade work directly. Routine handoffs need no orchestrator approval.
  If `--json` reports
  `delivery: "queued"` (because the peer is starting or mid-interaction), do not resend.
- Message only peers whose status is `active`. Never `bb thread tell` a `done`, `failed`,
  `stopped`, or `archived` peer (that can restart an idle peer or error); read its
  `workers/<id>.json`, `bb thread output <peerThreadId>`, or
  `bb thread log <peerThreadId> --format minimal --all` instead.
- Message a peer when one of these happens, and not for routine status:
  - Before you change something another unit consumes (a function signature, file or wire format,
    cache identity, numeric behavior, or a default), tell that unit's worker what changes and
    when, and agree on it before you finish. Record it under `provides` in your own
    `workers/<id>.json`.
  - When you find something that invalidates a peer's assumption, send it to that peer at once
    with the evidence (command, numbers, file and line). Do not leave it for your final report.
  - When your work depends on a peer's unfinished interface, ask that peer for the exact shape
    instead of guessing, and record it under `consumes`.
- Keep peer messages short and complete: what changed or was found, the evidence, and what you
  need from the peer, if anything. Do not wait idle for a reply; continue with work that does not
  depend on it. If a finding affects a `done` peer's merged work, report it to the orchestrator.
- Never edit a file owned by another active worker without agreement over `bb thread tell`. After
  any split, trade, or file ownership transfer, both peers update their own `workers/<id>.json`
  (`scope`, `files`, `notes`) immediately.
- Report back to the orchestrator in your final response (BB delivers it automatically via
  `--parent-notifications auto`) only when your assignment finishes or hits an unresolvable peer
  deadlock, missing user decision, or external blocker. Include changed paths, peer trades made,
  commands run, results, and open issues.
- Boundaries: no subagents or child threads (`bb thread spawn`), no staging, commits, branch
  changes, pushes, or thread archiving/deletion. Only the orchestrator commits and manages worker
  lifecycle.

## 5. Worker-owned reviews, checks, and closeout (orchestrator)

Do not trust builder reports, and do not review diffs or run acceptance checks in the orchestrator
thread.

- If worktrees were used, inspect diffs with `bb git status <envId>` and `bb git diff <envId>`
  (or directly in `worktreePath`), integrate verified diffs into the original checkout, and check
  for intervening edits. After integration and review, archive and stop the worker, then remove
  only clean unused managed worktrees with `bb environment cleanup <envId>` (never
  `git worktree remove` on BB-managed worktrees).
- Dispatch fresh reviewer and checker workers (never the builder who edited the files, using the
  reviewer target and staying within `N`) via new `bb thread spawn` calls to inspect `git status`
  and `git diff` (including untracked files; for non-Git runs, inspect changed files directly),
  check scope and regressions, and run all acceptance and combined checks.
- In Git repositories, commit each unit of work on the current branch once a fresh reviewer or
  checker worker has passed it: stage only that unit's files, follow the repository's commit
  message style, and state in the message what was verified. Do not commit unreviewed or failing
  work, and do not amend, rebase, switch branches, or push unless the user asks. If the user asks
  for no commits, leave the changes in the checkout.
- Once a worker's unit is reviewed, integrated (if worktree), and closed out (and no active peer
  needs its thread live), archive it with `bb thread archive <workerThreadId>` and release its
  runtime with `bb thread stop <workerThreadId>`, then update `roster.json` and
  `workers/<id>.json`. Never run `bb thread delete`.
- On defects, dispatch targeted fix workers with the exact findings, then dispatch a fresh
  reviewer or checker worker on the updated result. If the same failure repeats twice, stop looping
  and escalate to `rootThreadId` via `bb thread tell "<rootThreadId>" --mode auto --message-file -`
  with the exact failing commands and output.
- When the backlog is empty and fresh reviewer and checker workers pass all reviews and combined
  checks with no open blockers, archive and stop any remaining finished workers (and clean up any
  unused managed worktrees), set `status: "done"` in `state.json`, and send the concise verified
  summary (changed paths, commits made, reviewer and checker evidence, `@thread:` references as
  helpful, and remaining gaps) to `rootThreadId` with
  `bb thread tell "<rootThreadId>" --mode auto --message-file -`.
