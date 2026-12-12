---
name: blackboard
description: Start a Blackboard run on request for goal-driven work with a planner and parallel workers. Use to inspect, steer, cancel, or clean up Blackboard runs and manage lessons and capability gaps.
---

Identify the action first. A status question, cancellation, or request to edit this skill needs no new run.

## Launch

A sentence is enough. Inspect the repo briefly, then call `blackboard_start`. Ask only if you cannot define a checkable goal. The planner sees the request you send, so include the full request, corrections, and constraints. Give the run a short title.

- Draft one to five independently testable goals. Cover the whole requested outcome. Name the observable behavior or command that proves each one.
- Derive setup from the lockfile or docs. Include the package directory. Omit setup when unnecessary or covered by tracked `.bb-env-setup.sh`.
- Choose a fast smoke check that passes now. It runs before patches merge. Omit it if none fits.
- Include user constraints, relevant commands, and absolute paths to required sources and ignored inputs missing from worktrees. Check `.worktreeinclude`.
- Leave models unset unless named. Roles inherit the calling model. Raise parallelism only for independent work.

Give the user the planner link, drafted goals, and how to change them by talking to the planner. Leave execution to the planner.

## Manage an existing run

Use `bb blackboard runs --all` to find the run and `bb blackboard show <run>` to identify the next action. Look for unanswered questions, blocked work, unmerged patches, and failed goals. Report what needs attention and recommend the next move.

| User intent | Command after `bb blackboard` |
| --- | --- |
| Guide the next review | `hint <run> <text>` |
| Add a goal or reopen a finished run | `goal <run> <text>` |
| Set a constraint | `constraint <run> <text> --type deny` or `--type allow` |
| Inspect or change future assignments | `models <run>` with optional worker or reviewer flags |
| Resume a waiting worker | `answer <question-id> <text>` |
| Stop the run and its agents | `cancel <run>` |
| Archive finished children and retire worktrees | `cleanup <run>` |

Verify the resulting state. Keep cancellation and cleanup separate. Adopt or retire lessons only on request.

## Run mechanics

The planner owns the checkout. Workers start with `blackboard_begin`, which stages the checkout's changes over the baseline in their own worktrees. Leave worker edits unstaged. Use disjoint `writes` or declare common files in `shares`. Use `blackboard_sync` for dependencies. Finish with `blackboard_finish_intent`. Leave results uncommitted. Outside Git, workers share the checkout.

Close goals with observations from tools or the user. A fresh reviewer checks each goal by default. After two consecutive reviews fail the same goal, ask the user how to proceed.

Read [references/operations.md](references/operations.md) for terminal launch, dispatch, recovery, messaging, review settings, diagnostics, and lessons.
