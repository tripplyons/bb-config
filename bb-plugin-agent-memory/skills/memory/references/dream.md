# Dream pass

A dream pass is offline consolidation. It corrects notes against the record,
promotes repeated lessons, and removes what no longer earns its place. The
transcripts and sources are inputs only: never edit them.

## Contents

- Before you start
- 1. Choose the focus
- 2. Verify
- 3. Mine transcripts
- 4. Merge, prune, and promote
- 5. Relink and fit the budget
- 6. Record and report

## Before you start

`~/.agents/memory` is a local git repository with no remote. Commit the
current state first, so the pass shows as one reviewable diff the user can
revert:

```sh
cd ~/.agents/memory
git add -A && git commit -q -m "Before dream $(date +%F)" || true
```

If the directory is not a repository yet, run `git init -q` and commit first.

## 1. Choose the focus

Do not reverify everything. Spend the pass where notes drift:

- notes marked `[unverified]` or with old verification dates
- pages about fast-moving things: tool versions, APIs, project status, plans
- pages touched by recent sessions
- anything bb listed as an upkeep problem: over budget, missing pages,
  unlinked pages

Stable facts, such as user preferences the user stated directly, need no
check unless something contradicts them.

## 2. Verify

For each note in focus, check it against the source of truth: the repo, the
tool's own output, or the transcript where it was learned. Then do one of the
following:

- It holds: update the tag, such as `[verified 2026-11-29: ran X]`.
- It is wrong: fix it and keep the reason if the mistake is likely to recur.
- It cannot be checked and nothing depends on it: delete it.

## 3. Mine transcripts

Look through recent sessions for lessons that should have been in memory:

- the same correction from the user more than once
- the same failure or workaround found in more than one session
- a fact rediscovered at real cost

In bb, list recent threads with `bb thread list --include-archived --json`,
search with `bb thread search <query>`, and read a thread with
`bb thread log <id>`. Add what you find to the right page, with its source.

## 4. Merge, prune, and promote

- Merge pages that overlap. Merge duplicate bullets.
- Delete notes that are stale, derivable from a source, or never used.
- Promote a lesson that applies across projects from a project page to a topic
  page, or to `MEMORY.md` when it applies to nearly every session.
- Demote detail from `MEMORY.md` into pages.

Watch for bloat. A memory as large as what it describes abstracts nothing.
After the pass, the store should be no larger than before unless it gained
real lessons.

## 5. Relink and fit the budget

- Every page has exactly one line in `MEMORY.md`. Fix or remove links to
  missing pages.
- `MEMORY.md` stays well under 200 lines and 25 KB.

## 6. Record and report

1. Append one dated line to `log.md` that says what changed.
2. Commit: `git add -A && git commit -q -m "Dream $(date +%F)"`.
3. Tell the user what changed in a few lines: notes fixed, deleted, merged,
   and promoted. Point to `git -C ~/.agents/memory show --stat HEAD` for the
   detail, and mention that `git -C ~/.agents/memory revert HEAD` undoes the
   pass.
