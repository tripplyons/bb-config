# Bots

Give a bot a job title, choose its checkout, and send a message. The bot stays in the Threads sidebar. Ask questions, give it work, or change its settings in the same chat.

## Start a conversation

1. Choose **+** beside **Bots** above the threads. You can also invoke `$bots` with a request in a project thread and open the setup link.
2. Give the bot a job title such as "Release Engineer". Add standing instructions if you want it to remember project conventions.
3. Choose a project and its local Git checkout. Choose the bot model and effort. Workers and reviewers follow the bot's model unless you choose their models separately. The crew cap counts workers and reviewers together. It excludes the bot.
4. Leave **Allow commits after review** off to keep changes uncommitted. Send your first message.

For example, send "Add a keyboard shortcut for search and test it." Then ask "Which keys did you choose?" or "Make it work on Windows too." The bot answers from known facts and reports status directly. If you ask "How does our fork compare with upstream and open PRs?", the bot assigns read-only workers to investigate and summarizes their evidence. When you request changes, the bot coordinates implementation and review.

The sidebar shows active bots in three columns. A dot marks an unread reply, a spinner shows work in progress, and the input indicator flags a pending decision. Open **All bots** for previews and management controls.

Use **Cmd+1** through **Cmd+9** on Mac to open the corresponding visible sidebar item. Bots count first when expanded. BB uses **Control** for these shortcuts in a Mac browser. You can also open **Bots** from the navigation rail. Open a bot's BB thread by clicking its title.

## Change settings

Open the gear in the chat header. You can also say "Limit the crew to two people" or "Switch to a fresh thread and keep your settings." Changing the bot model or effort starts a new BB thread in the same checkout. Its handoff includes recent messages and board context. You can open the previous thread from the chat. Active workers keep their models.

Only the bot can commit on the current branch after review passes. It makes one commit by default. Ask for separate commits in chat, for example "Commit the fix and tests separately." That request covers the full series. The approval expires when work ends or stops. You can grant or revoke it in settings or by explicit instruction in chat. This is an instruction to the agent. BB's tool approval mode still applies. Neither setting grants permission to push or deploy.

## Follow the work

- Reply to a message to quote it. Answer questions in chat or open **Needs you** for suggested options. Open a linked BB request to handle a tool approval.
- Chat shows your messages and the lead’s replies. Open **Board** for crew progress, evidence, and the review. Click a crew member's title to inspect their thread.
- Choose **Stop work** to stop the crew. Changes already applied stay in your checkout. Send another message whenever you're ready.
- Choose **Archive** on an idle bot in **All bots** or the conversation header to move it out of the active list. BB archives the current thread with the bot and restores both together. You can still read the conversation history while the bot is archived. Bots refuses to archive a bot with active work or pending requests. Open **Archived** in the sidebar or **All bots** to inspect or restore an archived bot.

Use a Git repository root on the BB server with at least one commit. Remote machines, temporary worker environments, and project subdirectories cannot host a bot. Every worker and reviewer gets a separate managed worktree. Bots brings in current changes as Git patches. Ignored files stay out. Only supply explicit paths for required read-only inputs.

Workers can message each other and agree to transfer untouched paths. Set **Setup and checks** to specify an install command or a smoke check for new worktrees. With the merge check enabled, Bots checks the starting checkout and tests patches before integration. A fresh reviewer checks the combined result. If the checkout changes after review, Bots requires another review. BB archives completed crew threads and retires their worktrees.

## Inspect from the terminal

```sh
bb bots list --all
bb bots archive c1
bb bots restore c1
bb bots runs --all
bb bots show r1
bb bots worktrees r1
bb bots rename r1 "Release Engineer"
bb bots cancel r1
```

Replace `c1` with a bot ID from `bb bots list --all` (or pass a run ID such as `r1` to `archive` and `restore`). Run IDs identify internal work records. You never need one in chat. `bb bots start` previews a setup. Only `--launch` starts the bot from the CLI.

## Build locally

Keep this folder beside `shared/` in the configuration repo. Bots and Auto Sidebar use the same thread list and preview code. From `bb-plugin-bots/`, run

```sh
npm ci
npm run typecheck
npm test
bb plugin build .
bb plugin install . --yes
bb settings ui set sidebar.threadListProvider bots/threads
```

For an existing install, rebuild and run `bb plugin reload bots`. The repo's `apply.sh` also handles the transition from the older local tools. It leaves Blackboard's saved history in `~/.bb/plugins/blackboard/` and backs up the standalone bb-maxxing skill.
