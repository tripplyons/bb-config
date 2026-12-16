---
name: memory
description: Read this skill at the start of every task, including follow-ups. Update memory before each final reply. Use for requests to remember, forget, recall, dream, or maintain agent memory.
---

Give the next agent a head start. Save what would change its first move and cost time to rediscover.

## At the start of every task

Start with the index bb supplies or read `~/.agents/memory/MEMORY.md`. Open the project page and relevant topic pages. Before repeating a difficult investigation, search the store with `rg -i <term> ~/.agents/memory`. For the original exchange, use `bb thread search <query>` and `bb thread log <id>`.

Treat notes as leads. Follow current instructions and direct observations. When a test disproves a note, correct it while the evidence is fresh.

## Before the final reply for every task

Review what changed, even for short or blocked tasks. If nothing new will help a future session, leave the files unchanged. Otherwise, correct stale notes and record new durable preferences, corrections, costly traps, or the reason behind a decision. For work spanning sessions, keep a dated goal, progress, and next step. Retire stale checkpoints.

Write one searchable fact per bullet. Give the condition, what worked, and how you know. Preserve exact commands, paths, and errors. Date the evidence, for example `[verified 2026-11-29: ran X]`. Label necessary hypotheses `[unverified]`. Skip routine repo facts, diaries, secrets, and private details about others.

- Use `projects/<repo>.md` for project knowledge and `<topic>.md` for shared techniques.
- Other agents write here too. Reread before editing, replace stale lines in place, and check the change.
- Link each new page once from `MEMORY.md` with a cue for when to read it. Keep only global preferences, dated active goals, and the index there. bb injects up to 200 lines or 25 KB.

When I say "remember", write it now and say where. For "forget", remove the fact and duplicates from memory, check the index, and confirm without repeating it. For "what do you know", distinguish recorded facts from inference.

For a requested dream or consolidation, follow [references/dream.md](references/dream.md). Suggest a pass if bb reports maintenance issues.
