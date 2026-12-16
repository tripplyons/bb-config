# Agent Memory

This bb plugin gives every agent thread persistent cross-session memory. The store is `~/.agents/memory/`, a small folder of Markdown pages indexed by `MEMORY.md`. The store is outside this repo.

The design follows Anthropic's "The components of agent memory" post, the Memory tool docs, and Claude Code's auto memory. Agents read the memory skill and relevant notes at the start of every task, including follow-ups. Before replying, they save new durable lessons and correct stale notes. They skip the write when nothing changed.

## What a thread gets

- **Instructions.** `server.ts` adds a Memory section to each thread through `bb.agents.configure`. It says what memory is for and how to treat notes. For top-level threads it also includes:
  - the first 200 lines or 25 KB of `MEMORY.md`, the same budget as Claude Code
  - the path to this project's page, `projects/<name>.md`, or a suggested path when none exists
  - upkeep problems: an index over budget, links to missing pages, and pages the index does not link

  Child threads, such as Bots workers, get the same task instructions and a pointer to the index. bb reads the instructions when a provider session starts, so a change to `MEMORY.md` reaches a thread at its next session start.
- **The `memory` skill.** `skills/memory/SKILL.md` covers recall, what is worth keeping, how to write safely when several agents share the store, and the index budget. `skills/memory/references/dream.md` holds the dream procedure, which the agent loads only when it runs a pass.

The memory rules live in this plugin rather than in bb's custom instructions, so turning the plugin off removes all of it.

## Dream passes

A dream pass verifies volatile notes against sources and bb transcripts (`bb thread search`, `bb thread log`), mines transcripts for repeated corrections, merges and prunes pages, and keeps `MEMORY.md` small. It runs only when you ask. `~/.agents/memory` is a local git repository with no remote. A pass commits before and after, so `git -C ~/.agents/memory show --stat HEAD` shows what changed and `git -C ~/.agents/memory revert HEAD` undoes it.

## Settings

| Setting | Default | Effect |
| --- | --- | --- |
| Memory directory | `~/.agents/memory` | Where the store lives. |
| Add MEMORY.md to top-level threads | on | When off, threads get only the pointer. |
| Add MEMORY.md to child threads too | off | Gives child threads the full section. |

## Develop

```sh
npm install
npm run typecheck
npm test
bb plugin build .
bb plugin reload agent-memory
```

`memory.ts` holds the pure logic and `memory.test.ts` tests it. `server.ts` only wires settings and `configure`.
