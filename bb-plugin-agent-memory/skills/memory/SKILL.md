---
name: memory
description: "Read, write, and consolidate the user's persistent cross-session agent memory in ~/.agents/memory/. Use at the start of non-trivial work to recall what earlier sessions learned (user preferences, project facts, verified rules, traps), whenever something is learned that a future session would need and could not cheaply rediscover, when the user says 'remember', 'forget', 'note that', or 'what do you know about', and when asked to 'dream', 'consolidate', or 'clean up memories'."
---

# Persistent agent memory

Memory is knowledge gained from experience that a *future* session will need
and cannot cheaply rediscover. Writing a note is a prediction that this will
matter again. Based on Anthropic's "The components of agent memory" (Nov 2026).

Store: `~/.agents/memory/` (plain Markdown, shared by every agent and harness).

```
~/.agents/memory/
  MEMORY.md          # index + dashboard. Small. Read at session start.
  user.md            # who the user is, how they like to work
  projects/<name>.md # one page per repo/project (name = repo dir name)
  <topic>.md         # tools, environments, techniques, recurring traps…
  log.md             # append-only journal of dream passes (optional)
```

Make whatever pages and folders fit the knowledge. The layout above is a
starting point, not a rule. Prefer a few well-kept pages to many small ones.

## 1. Recall (read)

- At the start of non-trivial work, read `MEMORY.md`. Then open only the pages
  it points to that are relevant to the task (e.g. `projects/<repo>.md`).
- Before you re-derive something hard (an environment quirk, a build
  incantation, a user preference), check memory: `rg -i <term> ~/.agents/memory`.
- Memory can be stale or wrong. Treat a note as a strong hint, not ground
  truth. When the note and reality disagree, trust reality and fix the note.
- For what happened in past sessions, search the transcripts (e.g. the
  `session_search` / `session_read` tools in pi). Memory holds the distilled
  lessons; transcripts hold the raw record.

## 2. Write (judge salience)

Write when you learn something that is **durable, non-obvious, and useful
later**. Use your judgment. Good candidates:

- A user preference or correction ("don't do X", "always Y"), especially one
  you had to be told twice.
- A rule you **verified**, together with how you know it is true.
- A trap: something that wasted time, and how to avoid it next time.
- Project facts that cannot be read straight from the repo: why something is
  the way it is, where the real config lives, which command actually works.
- Current goal, plan, or open thread for long-running work across sessions.

Do **not** store:

- Anything cheap to read from the source of truth (code, `git log`, README,
  `--help`, the screen). It goes stale and costs tokens. Link to it instead.
- Per-event diaries ("today I fixed a bug in foo.ts"). Distill the lesson or
  skip it.
- Secrets, tokens, credentials, or private data about third parties.
- Untested guesses presented as fact. If you must record a hypothesis, mark it.

How to write:

- **Update the existing page** instead of creating a new one. Rewrite or delete
  outdated lines; don't just append contradictions.
- Make small targeted edits (other agents may be writing at the same time).
  Read the file right before editing it. Never overwrite a whole page blindly.
- One fact per bullet. Mark confidence and source:
  `- Run tests with \`uv run pytest -x\`; bare pytest misses the venv. [verified 2026-11-09]`
  `- Flaky CI on macOS may be the keychain prompt. [unverified]`
- When you add a page, add a one-line link to it in `MEMORY.md`.
- When the user says "remember X", write it now and confirm where.
  When they say "forget X", delete it (don't just mark it) and confirm.
- Write memory at natural breakpoints (after a fix is confirmed, at the end of
  a task), not mid-flow in a way that derails the main work.

## 3. Keep MEMORY.md small (the injected layer)

`MEMORY.md` is the top of the hierarchy: it's read every session, so every
line costs attention. Keep it under ~150 lines. It holds:

- A short "About the user" section: the few preferences that apply everywhere.
- An index: one line per page, saying what's there and when to open it.
- Optionally, active goals or open threads, each with a date.

Push details down into pages and leave a link behind. If a line in
`MEMORY.md` hasn't helped anyone in months, move it down or delete it.

## 4. Dream (consolidate and correct)

When the user asks you to "dream" or consolidate, or when `MEMORY.md` exceeds
~150 lines or a page is clearly messy, run a pass of sleep-time
consolidation:

1. **Verify**: for notes that are recent, unverified, or likely to drift,
   check them against the source of truth (the repo, the tool, or the session
   transcripts via `session_search`). Fix what is wrong. Mark what is
   confirmed `[verified <date>]`.
2. **Mine transcripts**: skim recent sessions for repeated corrections from the
   user, repeated failures, or facts that were rediscovered more than once.
   Those are lessons that should have been in memory. Add them.
3. **Merge and prune**: merge duplicate or overlapping pages. Delete stale,
   redundant, or derivable notes. A memory that is as big as what it describes
   abstracts nothing.
4. **Relink**: fix dangling links, make sure every page is reachable from
   `MEMORY.md`, and keep `MEMORY.md` within budget.
5. **Log**: append one dated line to `log.md` summarising what changed.

Focus the effort on what changes often or is used most; don't re-verify
everything every time.
