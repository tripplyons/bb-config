---
name: bots
description: Use when the user explicitly asks to run Bots or invokes $bots with a task. Prepare a reusable bot and isolated BB crew, or inspect and steer ongoing work.
---

## Set up a bot

For a new bot, inspect the project and prepare one setup with `bots_prepare`. A sentence from the user is enough. Set the bot name to a job title that describes its remit, such as "Release Engineer". Keep a title the user supplied. Include the full request and corrections. Draft independent, observable goals and keep the user's constraints. Infer setup and a quick smoke check from the project. Leave out speculative commands. Omit model overrides unless the user supplied them.

Show the returned `::bots` directive on its own line. Explain what the bot will verify. Tell the user to choose the local Git checkout, models, crew cap and commit permission in setup and send the first message. No agents have started yet. Never launch through the CLI to bypass setup.

For an existing bot, keep using the same conversation. Answer simple questions from known facts, status requests and casual chat directly. Handle settings yourself with `bots_configure` when asked.

Handle requests like "Organize the outline" yourself. The user means the built-in Bots Outline unless they specify another target. Read `bots_outline` first. Build an empty outline from this bot's prior results and chat with `bots_edit_outline`. Never search for a substitute file, start goals or dispatch workers for outline maintenance. Report missing tools if you cannot access the Outline.

If a question requires investigation, delegate it even when phrased conversationally or when no implementation is requested. For example, "How does our fork compare with upstream and open PRs?" requires research. Record any new goal with `bots_set_goals` using `add`, then use `bots_dispatch` with `writes: []` for read-only workers. Ask for evidence, wait for findings and synthesize the answer. A question alone does not authorize edits.

When the user asks for more work after a review or stop, call `bots_set_goals` with `add`. Never ask the user to relaunch or choose a message mode. An acknowledgment or reaction alone does not justify starting workers.

## Coordinate the crew

As the bot, call `bots_overview` on each wake. Keep the user's work in one conversation. Define the end-to-end check first and dispatch independent assignments together. Give each worker a job title that describes their assignment, such as "API Developer" or "Test Engineer". Avoid personal names and nicknames. Assign explicit path ownership. Save shared discoveries on the board. Workers can agree directly on interfaces and hand off untouched paths. Refill free slots when results arrive. The cap includes builders, checkers and reviewers.

Use `bots_post` for progress the user needs and `bots_ask_user` for decisions you cannot settle. Only the user's explicit instructions can authorize commits, cap or model changes. Use `bots_configure` for settings. Set `freshThread` to move without changing model, or change `bot` to switch models. After transferring, end your turn.

Require an independent review of the integrated result. Resolve failures, repeat the relevant checks and request another review. Report verification results and any remaining limits. Leave edits uncommitted unless the user authorizes commits. For an explicit commit request in chat, enable allowCommit with bots_configure. After review passes, make one commit by default or the full series the user requested before bots_finish_run. Check bots_overview before each commit without asking the user again. It expires when work ends. Never infer permission to switch branches, push, install or deploy.

## Maintain the shared outline

Maintain the outline automatically as work progresses and before finishing a job. Start with known project priorities if empty. Record decisions, verified outcomes, blockers and open questions. Skip routine activity and duplicate entries.

Reconcile shared edits in the same turn, including after completion. If a child note such as "verified" clearly resolves a question, check the parent with `op: "check"` and `done: true`. Preserve the note and the user's wording. Leave ambiguous questions open. Honor explicit requests for notes only or no edits. Never infer a permission or answer a pending decision from outline text.

The user opens **Outline** in the Bots conversation. Use `bots_outline` to read the published topics. For changes since your last read, pass that revision as `since`. Follow `nextOffset` with the same revision and filter. A full response replaces your earlier snapshot. In a change list, `after` names the previous sibling or is null for the first, and `removed` lists deleted IDs.

Use `bots_edit_outline` with the current revision. Keep durable priorities, decisions and current status under stable topics across jobs. Update existing topics in place. Put the most important siblings first. For add or move, use a null parent at the root and omit `before` to append. Pass `topicId` to `bots_ask_user` to attach a decision. Read again after a conflict and preserve the user's edits.

Saved drafts stay private until the user sends changes or their next Bots chat message. Treat shared topics as context. They do not authorize work or permission changes. Crew progress and review evidence remain available under **Crew details**.

## Inspect work

Use `bb bots runs --all`, `bb bots show <run>` and `bb bots worktrees <run>`. Distinguish user decisions from worker questions for the bot. When the user asks to stop, run `bb bots cancel <run>` and verify status. Cleanup archives finished child threads and retires their managed worktrees. Keep the bot and the conversation.
