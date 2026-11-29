# Blackboard

A bb plugin for goal-driven work by one planner thread, up to 16 worker
threads at once, and up to a few reviewer threads per cycle. All of them read
and write one shared board.
The design adapts [ARTEX](https://github.com/BaaRai/ARTEX), a
penetration-testing agent, to general work. It keeps ARTEX's ways to record
knowledge, pass information, and judge goals, and drops the security parts.
From the `bb-altex` skill it takes acceptance criteria, worktrees joined by
patches, write scopes, cycles, and the reviewer. From
[pi-intercom](https://pi.dev/packages/pi-intercom) it takes direct questions,
urgent updates, handovers, and worker-to-worker messages.

## The board

Each run has these nodes:

- **Goal**: an acceptance criterion. A goal closes only when the planner cites
  observed facts from tool output or user input, or when a reviewer passes it.
- **Constraint**: an allow or deny rule. Every worker sees constraints first.
- **Intent**: one unit of work for one worker thread, with the paths it may
  write and the files it shares with other running intents. An intent can
  depend on other intents and starts only when they are done.
- **Fact**: a result with evidence, a confidence (observed or inferred), a
  source, and the paths it is about. A repeated fact becomes a corroboration
  of the first.
- **Hint**: a lead a worker found outside its intent, or guidance from the
  user. A worker can mark a hint urgent, which wakes the planner at once.
- **Question**: something a worker needs from the planner or from the user.
  Its intent waits until an answer arrives.
- **Message**: a short note one running worker sent to another.
- **Review**: a reviewer's verdict on one cycle, with one check per goal. A
  review with several goals is split into parts, one reviewer each.
- **Fix**: a small change the planner made in the checkout, which the next
  review must cover.

Edges record where each node came from: goals spawn intents, intents yield
facts, facts prove goals, and later intents derive from earlier facts.

The run also holds shared context, sources, ignored inputs, a setup command, a
smoke check, the worker and reviewer models, and the baseline commit.

## Roles

`blackboard_start` creates a run and a planner thread. The planner cannot be
the calling thread, because bb attaches tools only when a provider session
starts.

The planner records goals and constraints, then dispatches intents: as many
per call as the run has worker slots, and at least four. The plugin turns each intent into a worker thread when its
dependencies are done and a slot is free. When workers finish, the plugin
tells the planner in one message per batch. The planner can steer a running
worker, stop it, answer its
questions, keep a todo list for serial chains, make and record small fixes,
prove goals, request a review, and finish the run.

A worker does its one intent in its own worktree. It records facts as it goes,
reports outside leads as hints, asks questions, reports missing capabilities,
and finishes as done, blocked, or exhausted. It cannot finish as done until it
has recorded a fact, and it cannot finish as blocked or exhausted without a
handover.

A reviewer starts fresh each cycle in a clean worktree that holds the whole
result. It returns complete or revise, with one check per goal. A run with
several goals splits them in order among up to three reviewers, so each
reviewer reads the result with fewer goals in mind. The review is complete
only when every part is complete, and the planner hears once, after the last
part ends. The board
refuses a complete verdict unless every check passes, refuses a behavior pass
without a command that exited 0, and accepts only intents of the current cycle
as sources. A revise verdict reopens the failed goals and starts the next
cycle. A goal that fails two reviews in a row goes to the user.

## Worktrees and patches

The planner's checkout is the calling thread's environment when that thread is
in the run's project, and the project's own checkout otherwise. It is never a
fresh worktree, because bb retires a worktree when its threads are archived,
and the checkout holds the run's only copy of the result.

1. The run's baseline is the checkout's HEAD when the run starts.
2. bb creates each worker's and reviewer's managed worktree at the baseline.
3. `blackboard_begin` snapshots the checkout's difference from the baseline,
   with a temporary index so the user's index stays as it is, and applies it
   to the worktree with `git apply --index`.
4. `blackboard_finish_intent` collects the worker's unstaged and untracked
   changes. It refuses work that is staged, merge leftovers, conflict markers,
   and paths outside the intent's `writes` unless the worker gives a reason.
5. If the checkout moved while the worker worked and the patch no longer
   applies, the plugin brings the checkout's current state into the worker's
   worktree with a three-way merge. A clean merge goes on. A conflict stays in
   the worktree as markers, and the worker that wrote the change resolves it
   and finishes again. `blackboard_sync` does the same merge on request.
6. While the checkout passes the smoke check, the patch waits in the merge
   queue: the smoke check runs in the worker's worktree, which now holds the
   checkout plus the patch. A failure returns the output and the intent to
   the worker. A second failure leaves the intent `unmerged`.
7. The plugin applies the patch to the checkout with `git apply`, whole or not
   at all. If other work reached the checkout during the check, the smoke
   check runs once more in the checkout, and a failure tells the planner.
8. A patch that cannot reach the checkout leaves its intent `unmerged`. A
   resolver intent (`resolves: [id]`) gets that patch through a three-way
   merge and resolves the conflict in its own worktree.

Patches live in the plugin's SQLite database. Git runs asynchronously so it
never blocks the bb server. If the checkout is not a git repository, workers
share it and nothing moves.

## Larger swarms

A run takes up to 16 workers at once. These parts keep the planner, the
checkout, and the reviewers from becoming the limit as that number grows.

- **Batched results.** Workers and reviewers start with bb's parent
  notification set to `stuck`, so a child's turn end does not wake the planner.
  The plugin marks each ending on its node and sends one message per batch
  window (20 seconds by default) with a line per result. It sends at once when
  no worker is running, and for a failure, a blocked or unmerged intent, a
  review, a question, or an urgent hint. The marks live on the board, so a
  plugin reload loses none.
- **Merge queue.** A red checkout costs every worker that starts after it, so
  a patch must pass the smoke check before it lands, not after. The queue is
  on only while the checkout itself passes, which a probe checks at the first
  dispatch. A run that starts red, or turns red, falls back to checking after
  each integration until the checkout passes again.
- **Batched checks.** The queue runs one smoke check at a time. Each check
  takes every patch that waits, up to 8: the first worker's worktree is
  brought up to the checkout, the other patches are applied on top, and the
  command runs once. On a pass all of them land, and the checkout then holds
  exactly what was checked, so no second check of the checkout is needed. On a
  failure the batch is split in two and each half is checked, until the patch
  at fault stands alone and goes back to its worker. A patch that does not
  apply on top of the others waits for the next batch, where its worker's
  worktree gets a three-way merge.
- **Shared files.** Concurrent intents need disjoint `writes`, except for
  files that each lists under `shares`, such as a package manifest or an
  export list. Each worker makes a small edit there, and the sync at finish
  merges the others' edits into its own.
- **Facts by relevance.** A worker's brief and overview list the facts closest
  to its intent first: facts it was told to read, facts about the paths it
  writes, facts from intents it depends on or continues, then facts that share
  rare words with its task. `blackboard_search` uses SQLite FTS5.
- **Contended files.** Each time a worktree is brought up to a moved checkout,
  the board records the files that both the worker and other work changed, as
  a clean merge or a conflict. The overview lists them for the planner, which
  can put a file under `shares` or order the intents with `dependsOn`.
- **Stall watchdog.** Once a minute the plugin looks at every running intent.
  An intent whose thread shows no event, tool call, or message for 30 minutes
  ends as blocked: its thread is stopped, its partial changes are saved, its
  slot is freed, and the planner is told. An intent that is still active but
  has run four times the run's median, and at least 30 minutes, is only
  reported to the planner once, because the plugin cannot tell slow work from
  lost work.
- **Provider limits.** A thread that fails with an overload or rate-limit
  error retries by itself after 1, 5, and 10 minutes. When two threads of one
  run fail that way within a minute (three in a run of six or more workers),
  the dispatcher starts no new worker for 2 minutes. If the limit comes back
  within 10 minutes of a pause, the next pause is 5, then 10, then 20
  minutes. Running workers go on, queued intents start when the pause ends,
  and the pause survives a plugin reload.
- **Split reviews.** Up to three reviewers share the goals of one review.
- **Measurement.** The board records, per intent, the time queued, worked, and
  in the merge queue, and the tokens its thread used, as the provider reported
  them. It counts the planner's turns, the messages the plugin sent it, and
  its tokens. The overview, the Board tab, and `bb blackboard show` print
  these with the medians, the smoke check failures the queue caught, the
  number of syncs, the checks the queue ran and the patches they let in, the
  stalled workers, and the pauses of dispatch. `bb blackboard stats` prints
  one row per run, so you can compare runs with different settings. Costs in
  dollars are not recorded.

## The Board tab

A planner, worker, or reviewer thread shows a Board tab in its side panel. The
tab reads the run that the thread belongs to and shows:

- the run's status, cycle, intent budget, workspace mode, and baseline
- each goal, with the reason the planner gave when it proved it
- open questions, marked as for you or for the planner. You answer yours in
  the planner thread.
- intents grouped as live, merging, unmerged, done, and ended, with their
  paths, shared files, time and tokens, integration errors, failed smoke
  checks, handovers, and a link to each thread
- reviews, one row per part, with one check per goal and the commands the
  reviewer ran
- what the run cost so far: planner turns and messages, tokens, the median
  time an intent spent queued, worked, and merging, the merge queue's checks,
  a pause of dispatch, stalled workers, and the most contended files
- guidance, worker messages, planner fixes, constraints, the planner's todo
  list, and the 40 newest facts

In a worker or reviewer thread, the tab marks that thread's own intent or
review. The tab is read-only. To change a run, talk to its planner thread.
Finished worker and reviewer threads are archived automatically once their
turn ends (and `blackboard_cleanup` archives any that remain). The planner
lists, adopts, or retires lessons with `blackboard_lessons`, only when you ask.
To change a run's intent budget, tell the planner, for example "raise the
budget by 20". It calls `blackboard_set_budget`, and only on your word.

The tab reads the board through the plugin's `board` RPC method. Each board
write invalidates that read, so the tab updates while the run works.

## Ideas taken from ARTEX

- The planner dispatches only for directions that no live intent covers, and
  the board refuses a duplicate of a live intent.
- The planner must keep work moving: one nudge per board state arrives when
  nothing is queued, running, or waiting and the run cannot complete.
- Goal proof is gated on evidence: inferred facts and external content cannot
  close a goal.
- Workers record only what is new, treat a precise negative result as real
  work, and check their own claims before they finish.
- Settled intents fold into counts in the overview, so long runs stay readable.
- Lessons need a cue, an action, and evidence. They start as candidates, and
  only the user can adopt them. Agents see them as prior outcomes, not as
  instructions, with at most 8 lessons and 1800 characters per thread.
- Workers report missing skills and tools to a backlog that counts them across
  runs.
- A run has an intent budget and an optional deadline. After the deadline, the
  board refuses new intents. To change the budget of a run, tell its planner
  in chat, or run `bb blackboard budget <run> 50` for a new total or
  `bb blackboard budget <run> +20` to add intents. A budget is at most 200
  intents and not less than the number already used.

## Ideas taken from pi-intercom

[pi-intercom](https://pi.dev/packages/pi-intercom) sends direct messages
between Pi sessions. Blackboard keeps the board as the shared record and adds
these message paths on top of it:

- **Ask the planner** (`need_decision`). `blackboard_ask_planner` sends a
  question the planner can decide from the plan and the board. The plugin
  tells the planner at once, with the `blackboard_answer` call that replies.
  `blackboard_ask_user` works the same way and stays for decisions only the
  user can make. The worker ends its turn and resumes on the answer. It does
  not block inside the tool call, because that would hold a provider turn open
  for as long as the answer takes.
- **Urgent hint** (`progress_update`). A worker hint with `urgent: true` wakes
  the planner now, while the worker keeps working. An intent gets three.
- **Handover**. A worker that finishes blocked or exhausted records the next
  task, the state of the work, its decisions, the approaches it ruled out, and
  the open questions. An intent dispatched with `continues: [id]` gets that
  handover in its brief, and the saved partial patch in its worktree. An
  intent the plugin ended has no handover, so the brief carries its report.
- **Question reminder** (ask timeout). A question open for 10 minutes sends
  the planner one reminder. The setting changes the time, and 0 turns it off.
  The clock survives a plugin reload.
- **Worker messages** (`send`). `blackboard_message` sends a note to the worker
  of another running intent and records it on the board, where the planner
  reads it. It is send-only: a blocking ask between two workers could leave
  both waiting on each other. A message is a report, not an instruction, and
  only the planner changes an intent. An intent gets ten.

## Ideas taken from bb-altex

- Goals are acceptance criteria. The starting agent drafts them from a
  one-sentence task, and the user changes them through the planner.
- Check intents are limited by mode, and a title that starts with Verify,
  Check, Validate, or Audit counts as a check.
- Concurrent intents must have disjoint `writes`, depend on each other, or
  both list the file under `shares`.
- Worker models rotate across intents, and the reviewer has its own model.
- A run completes only after a complete review with no intent, fix, goal,
  constraint, or user hint recorded after it.

## Files

- `board.ts`: the SQLite schema and every board rule. It has no bb imports.
- `git.ts`: snapshot, collect, rebase, overlay, integrate, resolve, and smoke
  check.
- `prompts.ts`: the overview renderer and the planner, worker, and reviewer
  instructions and briefs.
- `server.ts`: the plugin entry. It builds the runtime context, creates every
  module below, and handles startup and disposal.
- `runtime.ts`: the runtime context type. Modules call each other through it,
  and each module's `...Api` interface lists what it adds.
- `settings.ts`: the user settings.
- `schemas.ts`: the tool name lists for each role and the zod input schemas.
- `shared.ts`: small types and helpers that several modules use.
- `roles.ts`: role resolution and the instructions each role's agent gets.
- `notices.ts`: messages to threads, the planner digests, and token
  measurement.
- `workspace.ts`: per-run locking, the planner's checkout, and child thread
  environments.
- `dispatch.ts`: the dispatcher and the pause of dispatch after provider
  limits.
- `merge.ts`: the merge queue, worktree syncs, background smoke checks, and
  integration into the checkout.
- `runs.ts`: starting runs, stopping threads and live work, partial changes,
  and archiving child threads.
- `tools.ts`, `planner-tools.ts`, `worker-tools.ts`: the agent tools. The
  first holds the registration helper, `blackboard_start`, and the shared read
  tools.
- `recovery.ts`: retries after transient failures and resumes after
  interrupted turns.
- `watchdog.ts`: the stall watchdog and reminders of open questions.
- `events.ts`: thread idle, active, failed, and deleted events.
- `view.ts`: the `board` RPC method.
- `cli.ts`: the `bb blackboard` CLI.
- `rpc.ts`: the RPC contract and board view types that the server and the app
  share.
- `app.tsx`: the Board tab.
- `format.ts`: durations, token counts, and an intent's times, shared by the
  server and the app.
- `skills/blackboard/SKILL.md`: how agents prepare, start, and steer runs.
- `server.test.ts`: end-to-end tests on bb's fake plugin host, with real git
  worktrees in temporary directories.
- `board.test.ts`: unit tests of board queries on an in-memory database.
- `app.test.tsx`: render tests for the Board tab with a fake RPC handler.

## Build and install

```sh
npm install
npm test
bb plugin build .
bb plugin install . --yes
```

After you edit a source file, run `bb plugin build . && bb plugin reload blackboard`.
Tool and instruction changes reach only threads whose provider session starts
after the reload.
