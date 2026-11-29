---
name: memory
description: "Recalls, records, and consolidates the user's persistent cross-session agent memory in ~/.agents/memory/, a small folder of Markdown pages indexed by MEMORY.md. Use when starting non-trivial work that earlier sessions may inform, when learning something a future session would need and could not cheaply rediscover (a user preference or correction, a verified rule, a costly trap, the reason behind a decision), when the user says 'remember', 'forget', 'note that', or 'what do you know about', and when asked to 'dream', consolidate, verify, or clean up memories."
---

# Persistent agent memory

Memory carries what one session learned to the sessions after it. Each note is
a prediction that a later session will need it and could not cheaply find it
again. Write for that reader: an agent who has your tools but none of your
context.

The store is `~/.agents/memory/`, plain Markdown shared by every agent the user
runs, possibly at the same time:

```
MEMORY.md           index: a few user-wide preferences, then one line per page
projects/<repo>.md  one page per project, named after the repo directory
<topic>.md          tools, environments, techniques that span projects
log.md              one dated line per dream pass
```

The layout is a starting point. A few well-kept pages beat many small ones.

## Recall

In bb, the start of `MEMORY.md` is already in your instructions, along with
the path to this project's page. Elsewhere, read `MEMORY.md` first.

- Open only the pages that apply to the task.
- Before you rederive something hard, such as an environment quirk, a build
  command, or a preference, search for it: `rg -i <term> ~/.agents/memory`.
- A note is a hint, not ground truth. When it disagrees with what you observe,
  trust the observation and fix the note in the same session.
- Memory holds distilled lessons. For what actually happened, search the
  transcripts. In bb, use `bb thread search <query>` and `bb thread log <id>`.

## What is worth keeping

Keep what changes how a future session acts:

- The user's preferences and corrections, especially ones they had to repeat.
- Rules you tested, with how you know: `[verified 2026-11-29: ran X]`.
- Traps that cost real time, and the way around them.
- Why something is the way it is, and where the real config or command is,
  when the repo does not say.
- For work that spans sessions: the goal, the plan, what is done, and what is
  next. Update it as you go, because the session may end without warning.

Leave out what is cheap to read from the source of truth (code, `git log`,
READMEs, `--help`). Leave out event diaries, untested guesses stated as fact,
secrets, and private details about other people. If you must keep a
hypothesis, mark it `[unverified]`.

## How to write

- Edit the page that already covers the subject. Replace or delete lines that
  became wrong; do not append a contradiction below them.
- Other agents may edit the same files. Read a page right before you change
  it, make targeted edits, and never rewrite a whole page from memory. One
  page per project or entity keeps writers apart.
- One fact per bullet. Copy exact names, commands, error strings, and paths
  verbatim, since those are what a later search will match.
- A new page needs a one-line link in `MEMORY.md` that says what is there and
  when to open it.
- Write at natural breakpoints, such as after a fix is confirmed or at the end
  of a task, so that note-taking does not pull attention from the work.
- "Remember X": write it now and say where. "Forget X": delete it, then say
  so.

## Keep MEMORY.md small

`MEMORY.md` reaches every session, so each line costs attention in all of
them. bb injects at most its first 200 lines or 25 KB and says when it is over
budget, links a missing page, or misses a page. Keep it well under the
budget. Hold only the preferences that apply everywhere, the page index, and
any active goals with dates. Push detail down into pages and leave a link.

## Dream

A dream pass checks notes against transcripts and sources, merges and prunes
them, and keeps the index small. Run one when the user asks, or suggest one
when bb reports upkeep problems or the store feels messy. Follow
[references/dream.md](references/dream.md).
