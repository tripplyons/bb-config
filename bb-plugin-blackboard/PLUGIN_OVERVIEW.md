Give a request to a planner thread that turns it into acceptance criteria,
runs parallel workers in their own worktrees, and finishes only when a fresh
reviewer passes every criterion.

## What you get

- A `blackboard_start` tool in every agent thread. It creates a planner thread
  for the request and leaves your thread free.
- A planner that records goals and constraints, dispatches a full set of
  workers in one call with the paths each may write, steers or stops workers, and proves
  goals with facts.
- Worker threads that each do one intent in a managed worktree, record facts
  with evidence and a confidence level, pass leads to the planner as hints, and
  ask the planner or you a question when they cannot proceed.
- Direct lines between agents: a question reaches the planner at once, an
  urgent hint wakes it mid-run, and a worker can send a short note to another
  running worker. A question left open for 10 minutes sends one reminder.
- Handovers: a worker that stops early records the next task and what it
  ruled out, and the worker that continues the intent starts from that.
- Automatic patches: each worker's changes are checked against its paths and
  applied to the planner's checkout. Nothing is committed.
- A merge queue: your smoke check runs on finished patches before they reach
  the checkout. Patches that wait together are checked in one run, and a
  failed batch is split until the patch at fault goes back to its worker.
- A watchdog that ends a worker with no activity for 30 minutes and tells the
  planner, and a pause of dispatch when several threads meet a provider limit
  within a minute.
- Up to 16 workers at once. Workers that must all touch one file, such as a
  package manifest, list it as shared, and each merges the others' edits.
- Batched results: the planner gets one message for the intents that finished
  in the last 20 seconds, not one wake per worker.
- Up to three reviewers per cycle that split the goals, check the whole result
  in clean worktrees, and return one verdict per goal. Failed goals start the
  next cycle.
- Measurement: time queued, worked, and merging per intent, tokens per thread,
  planner turns, and the files that concurrent intents met on, in the overview
  and the Board tab. `bb blackboard stats` compares runs, one row each.
- Lessons from finished runs. You adopt them, and later runs in the same
  project see them.
- A list of the skills, tools, and access that workers needed and did not have.
- A Board tab in each run thread's side panel that shows goals, intents,
  reviews, questions, and recent facts, and updates as the run works.
- Steering through chat: ask the planner thread to change goals, clean up
  child threads, or adopt and retire lessons.
- A `bb blackboard` command to start runs, read boards, add guidance, goals,
  and constraints, answer questions, cancel runs, archive their threads, and
  review lessons and gaps.

## How it works

The board and the patches live in this plugin's storage on the bb server.
Workers and reviewers are child threads of the planner. The plugin, not bb,
tells the planner when they finish, so several results cost it one turn. The
plugin starts queued intents as dependencies finish and slots free up. The checkout must be on the bb server's machine. It needs no
account, API key, or external service.

The workflow follows the planner, worker, and knowledge-graph design of
[ARTEX](https://github.com/BaaRai/ARTEX), applied to general work, with the
criteria, worktree, and review flow of the `bb-altex` skill. The ask, urgent
hint, handover, and worker message paths adapt
[pi-intercom](https://pi.dev/packages/pi-intercom).

## For agents

The bundled `blackboard` skill tells an agent how to prepare and start a run,
which CLI commands steer it, and how lessons and gaps work.
