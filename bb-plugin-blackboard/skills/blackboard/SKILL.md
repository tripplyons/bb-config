---
name: blackboard
description: Starts and steers Blackboard runs, where a planner thread turns a request into acceptance criteria, dispatches parallel worker threads in their own worktrees that share a board of facts and hints, and has a fresh reviewer check each cycle. Use when the user asks for a Blackboard run, for goal-driven planner, worker, and reviewer work, or to read, steer, cancel, or clean up a run, review lessons, or list capability gaps.
---

# Blackboard runs

A run has one planner thread, up to 16 worker threads at once, and up to three
reviewer threads per cycle. The planner records goals (acceptance criteria) and constraints,
dispatches intents, and proves goals with evidence. Each intent becomes one
worker thread in its own worktree. Workers record facts and hints on the shared
board, ask the planner or the user questions, send each other short messages,
and report the capabilities they lacked. The
plugin moves each worker's changes into the planner's checkout as a patch,
after the smoke check passes on it. Fresh reviewers then judge the whole result
against each goal. A revise verdict starts the next cycle. Lessons from finished runs reach later runs in the same
project after the user adopts them.

## Prepare a run

A one-sentence task is enough. Do not ask the user to fill in settings. Spend
a few tool calls on the repository, then fill in what the user left out:

- **Goals.** Draft one to five acceptance criteria from the request, each
  checkable on its own, such as a command that must exit 0 or a behavior
  someone can observe. Do not add work the user did not ask for. The reviewer
  returns one verdict per goal, so a vague goal gets a vague review.
- **Setup command.** The install a fresh worktree needs, from the lockfile or
  the docs, such as `npm ci` or `uv sync`. Add a `cd` into the package folder
  when it is not at the root. Leave it out when a tracked `.bb-env-setup.sh`
  covers it or nothing needs installing.
- **Smoke check.** One fast command, such as a typecheck or the package's
  tests. It runs on each patch in its worker's worktree before the patch
  reaches the checkout, so it must pass on the checkout as it is now and take
  seconds, not minutes. A slow check holds every patch for its run time.
- **Constraints, shared context, sources, and ignored inputs.** Only what the
  user stated, plus run commands you found. Worktrees lack git-ignored files
  unless a tracked `.worktreeinclude` copies them, so pass their absolute paths
  as inputs.
- **Models.** Leave them out unless the user named some. Every role then uses
  the calling thread's provider and model. Users can name models with
  `bb provider list` and `bb provider models <provider>`.
- **Check intents.** `once` (default, one per cycle), `review` (none), or
  `thorough` (one per piece of work that matters).

Ask the user only when the request is too vague to draft any checkable goal.

## Start a run

From an agent thread, call `blackboard_start` with the user's full request, a
short title, and the fields you drafted. The planner sees only that text, so
include every detail the user gave. Then give the user the planner thread link
and the goals you drafted, and tell them they can change goals or settings by
talking to the planner. Do not do the work yourself.

From a terminal:

```sh
bb blackboard start "Port the CLI from yargs to commander and keep every flag" \
  --goal "All existing CLI tests pass on commander" \
  --goal "bin/cli --help lists the same flags as before" \
  --deny "Do not change the public flag names" \
  --setup "pnpm install" --smoke "pnpm typecheck" \
  --worker-provider codex --worker-model gpt-5.5 \
  --reviewer-provider claude-code --reviewer-model claude-opus-5-5 \
  --parallel 6 --deadline 2h
```

`--parallel` takes 1 to 16. Raise it only when the work splits into pieces
with separate files. The planner can queue work in one dispatch call. Workers
start as slots become free and dependencies finish.

The planner works in the calling thread's environment when that thread is in
the run's project. Otherwise, for example with `--project <id>` from a terminal
or from another project's thread, it works in the project's own checkout. It
never gets a fresh worktree, because archiving the planner would then delete
the run's result. `--context`, `--source`, `--input`, and `--checks` match the
fields above. `--skip-review` lets the planner complete without a reviewer.
`--reviewers <n>` sets the most reviewers that share one review's goals, and
`--no-merge-gate` applies patches without the smoke check first.

## How work moves

- The baseline is the checkout's HEAD when the run starts. Every worker and
  reviewer gets a managed worktree at that commit.
- A worker's first call, `blackboard_begin`, applies the checkout's current
  difference from the baseline and stages it. The worker's unstaged and
  untracked changes are its work.
- `blackboard_finish_intent` collects that work. It refuses staged work, merge
  leftovers, conflict markers, and paths outside the intent's `writes`, and
  the worker fixes what it names. The plugin then applies the patch to the
  checkout, whole or not at all.
- Concurrent intents need disjoint `writes`. A file that several must each
  change a little, such as a package manifest or a route index, goes under
  `shares` in every intent that touches it.
- When the checkout moved and a patch no longer applies, the plugin merges the
  checkout into the worker's worktree. The worker resolves any conflict and
  finishes again. A worker can ask for the same merge with `blackboard_sync`,
  to get what another intent just finished.
- Merge queue: while the checkout passes the smoke check, each patch must pass
  it first, and its intent shows as `merging`. Patches that wait together are
  checked in one run of the command, on top of the current checkout. A batch
  that fails is split until the patch at fault stands alone. That failure
  returns the output and the intent to its worker. After two failures the
  intent ends as `unmerged`. A run whose checkout fails the smoke check
  applies patches unchecked and checks after each one, as before.
- A patch that cannot reach the checkout leaves the intent `unmerged`. The
  planner retries with `blackboard_integrate`, dispatches a resolver with
  `resolves: [<id>]`, or stops it.
- A worker that finishes blocked or exhausted must record a handover: the next
  task, the state of the work, its decisions, the approaches it ruled out, and
  the open questions. The planner continues such an intent with
  `continues: [<id>]`. The new worker gets the handover in its brief and the
  saved partial changes in its worktree.
- Nobody commits. The result stays as uncommitted changes in the checkout for
  the user to review.
- If the checkout is not a git repository, workers share it instead, and no
  patches move.

## How agents talk

The board is the shared record. The plugin tells the planner of finished
intents in one message per batch window, at once when no worker is running. A
failure, a blocked or unmerged intent, and a review result do not wait. These
paths carry what else cannot wait for the planner's next wake:

- `blackboard_ask_planner` asks the planner a question it can decide from the
  plan and the board. `blackboard_ask_user` asks what only the user can decide
  or supply. Either way the plugin tells the planner at once, the worker's
  intent waits, and `blackboard_answer` resumes it. The planner passes a user
  question on to the user.
- A question open for 10 minutes sends the planner one reminder.
- `blackboard_hint` with `urgent: true` wakes the planner now. A worker uses it
  for a discovery that changes the plan, at most three times per intent.
- `blackboard_message` sends a note from one running worker to another, at
  most ten per intent. The sender does not wait for a reply. The message is a
  report, not an instruction: it cannot change the other intent or its paths.
  The planner sees each message in the overview.

## Steer a run as the user

Talk to the planner thread directly, or use the CLI. The planner can add
guidance, goals, and constraints, answer questions, stop workers, change the
run's worker and reviewer models with `blackboard_set_models`, or override the
provider, model, or reasoning level on individual intents (`worker` in
`blackboard_dispatch`) and reviews (`reviewer` in `blackboard_request_review`)
when you ask for task- or situation-specific routing (omitted by default). Finished
worker and reviewer threads are archived automatically when they are done (and
`blackboard_cleanup` archives any that remain). It lists lessons with
`blackboard_lessons`, and adopts or retires one with `fromUser: true` only on
the user's request.

Each of these commands records the change and tells the planner:

| Command | Effect |
| --- | --- |
| `bb blackboard hint <run> <text>` | Adds user guidance. The run needs a review after it before it can complete. |
| `bb blackboard goal <run> <text>` | Adds a goal, which reopens a finished run. |
| `bb blackboard constraint <run> <text> --type deny\|allow` | Adds a rule every new worker sees. |
| `bb blackboard models <run> [--worker-provider id] [--worker-model id] [--worker-reasoning level] [--reviewer-...]` | Changes the models of workers and reviewers that start later. Running threads keep theirs. Without options it prints the current models. |
| `bb blackboard answer <question-id> <text>` | Answers a worker's question; the worker resumes. |
| `bb blackboard cancel <run>` | Ends the run, then stops its workers, reviewer, and planner turn. The planner's tools refuse work on a canceled run, so only the user can reopen it. |
| `bb blackboard cleanup <run>` | Archives a finished run's child threads, which retires their worktrees. |

When two reviews in a row fail the same goal, the planner stops and asks the
user whether to continue, change the goal, or stop.

## Read a run

Each planner, worker, and reviewer thread has a Board tab in its side panel. It
shows the run's goals, intents, reviews, questions, guidance, worker messages,
newest facts, and measured cost, and updates as the board changes. It marks each question as
for the user or for the planner. It is read-only.

| Command | Output |
| --- | --- |
| `bb blackboard runs [--all]` | Runs with cycle, goal progress, and live intent counts. |
| `bb blackboard show <run>` | The board as agents see it, with reviews, unmerged intents, contended files, and the measured time and tokens. |
| `bb blackboard stats [--project id] [--limit n]` | One row per run, newest first: wall time, intents, planner turns, tokens by role, median queue, work, and merge times, merge queue checks, failures, and splits, syncs, reviews, stalls, pauses, and contended files. |
| `bb blackboard facts <run> [--query text]` | Facts, newest first. |
| `bb blackboard node <id>` | One node with its links. |
| `bb blackboard worktrees <run>` | Child threads and their worktree paths. |

Add `--json` to any of these for machine-readable output.

## Lessons and gaps

When the planner finishes a run, it can record up to three lessons. Each lesson
has a cue, an action, and evidence from the run. New lessons are candidates.
By default later runs see only adopted lessons.

- `bb blackboard lessons` lists candidate and adopted lessons for the project.
- `bb blackboard lessons show <id>` prints a lesson and its evidence.
- `bb blackboard lessons adopt <id>` and `bb blackboard lessons retire <id>`
  change its status.
- `bb blackboard gaps` lists the skills, tools, and access that workers needed
  and did not have, counted across runs.

## Settings

Set these in bb's plugin settings for Blackboard:

- Default workers at once (3, up to 16).
- Most reviewers per review (3). The goals are split evenly among them.
- Run the smoke check on each patch before it reaches the checkout (on).
- Seconds of finished work batched into one planner message (20). 0 sends
  each result at once.
- Most patches the merge queue checks in one run of the smoke check (8). 1
  checks each patch alone.
- Minutes without activity before a running intent counts as stalled (30). 0
  turns the watchdog off. Raise it for work with long silent commands.
- Default check intents (`once`) and whether a reviewer is required (on).
- Worker and reviewer thread visibility.
- Lessons shown to later runs: off, shadow (log what would be shown), adopted
  only, or adopted and candidate.
- Nudge a stalled planner: one reminder per board state when nothing is moving.
- Minutes before the planner is reminded of an open question (10). 0 turns the
  reminder off.

## Limits

- Tools attach when a thread's provider session starts, so an existing thread
  cannot become a planner. `blackboard_start` always creates a new planner
  thread.
- Patches move through git on the bb server's machine, so the checkout must be
  on that machine.
- A goal closes only with observed facts whose source is tool output or user
  input. A reviewer's passing check records such a fact.
- A worker that ends its turn without `blackboard_finish_intent` gets one
  reminder. The second time, it is recorded as exhausted and its partial
  changes are saved. Such an intent has no handover, so the worker that
  continues it gets its report instead.
- Workers cannot ask each other blocking questions. A worker that needs a
  decision asks the planner.
- Token counts come from each thread's provider. A provider that reports none
  leaves its threads out of the totals, and the overview says how many threads
  reported.
- The merge queue runs one smoke check at a time, so a patch waits for the
  check before it. A change to the checkout from outside the queue, such as a
  planner fix during a check, makes the plugin check the checkout again.
- The watchdog cannot tell a hung worker from one that runs a silent command
  for longer than the stall limit, or one that waits on a permission prompt.
  It ends all three as blocked and saves their partial changes.
- A pause of dispatch stops new workers only. It does not hold running
  workers, reviewers, or the planner.
