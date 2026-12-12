---
name: skill-distill
description: Use $skill-distill or a request to teach a chosen model to reproduce a completed BB thread. Compare fresh trials with and without a skill. For ordinary skill editing or model fine-tuning, use another workflow.
---

Teach the smallest transferable lesson that closes the gap between a student's work and a successful reference. Let trials tell you what to teach. The user judges the result.

## Establish a fair comparison

Run `bb status --json` and `bb thread show --self --json`. Trials require a root thread with `thread.parentThreadId` null and `thread.canSpawnChild` true. Report missing prerequisites. Never simulate independent trials in one thread.

For a requested distillation, gather these inputs yourself and ask together for missing decisions.

- Read the named reference or current thread with `bb thread log <id> --format minimal --all`. Inspect the finished work. Preserve the original prompt verbatim. Identify later user decisions the student would otherwise have to guess.
- Recover the actual starting commit from recorded evidence. A timestamp only suggests a candidate. Confirm uncertain starting state, missing inputs, and any setup for uncommitted changes before running. Use a fresh personal environment for projectless work.
- Resolve the user's student via `bb provider list --environment "$BB_ENVIRONMENT_ID" --json` and `bb provider models <provider> --environment "$BB_ENVIRONMENT_ID" --json`. Probe unknown reasoning with `--selected-model <model>`. Confirm ambiguous options and smoke-test an unverified endpoint.
- Set a lowercase hyphenated skill name of at most 64 characters. Default to three parallel trials per round and up to eight candidate rounds. Respect user limits. Isolate external effects. Never replay a deployment, purchase, or message to a real recipient as a test.

## Define success before teaching

Use a unique `<run>` under `.bb/skill-distill/<slug>/` or `$BB_THREAD_STORAGE/skill-distill/<slug>/` for projectless work. Keep it out of version control. Check ignore rules and use the local Git exclude file if needed.

Save the original `prompt.md`, an empty `skill/`, and `acceptance.md` with observable outcomes, required checks, and a consistent scoring rule. Include quality and real interactions. For repeatable checks write `checks.sh <workspace> <out-dir>`. Test the checks against the reference and a known failure. Investigate discrepancies before adjusting a check.

Keep `ledger.md` with the baseline SHA or setup, reference, model flags, limits, decisions, and one row per trial. Record iteration, trial, thread ID, verdict, score, first divergence, and proposed fix. After interruption reconcile existing trials before launching more.

## Run a round

Round 00 uses the exact prompt alone. For each later round freeze the entire candidate under `<run>/iters/<NN>/skill/`. Copy the original prompt to `<run>/iters/<NN>/prompt.md` and append only this instruction for candidate rounds.

> Read and follow the skill at `<absolute-path-to-frozen-skill>/SKILL.md` before starting.

Verify the student can read the frozen resources. For remote trials transfer all required files and adjust the pointer. Keep the candidate out of installed skill folders. Global BB and provider instructions still apply. Check for prior access to the answer or skill and disclose contamination.

Spawn fresh trials together, one environment per trial.

```sh
bb thread spawn --project "$BB_PROJECT_ID" --parent-self --parent-notifications auto \
  --new-environment worktree --base-branch "<baselineCommit>" \
  --provider "<provider>" --model "<model>" --title "Distill <slug> i<NN> t<k>" \
  --prompt-file "<run>/iters/<NN>/prompt.md" --json
```

Pass resolved `--reasoning-level`, `--service-tier`, and repeatable `--option` flags explicitly. For projectless trials omit project and base branch and use `--new-environment personal`. Record IDs immediately, then end the turn. BB wakes you on outcomes. Inspect blocks via `bb thread interactions list <id> --json`. Stop looping trials with `bb thread stop <id>` and record why.

## Find the first divergence

Once all trials settle, get each environment from `bb thread show <id> --json`. Run the checks yourself. Inspect files, untracked changes, interactions, and rendered output. Compare with the reference blind where practical. Read the trace to locate the earliest mistake that explains each gap.

Score valid results from 0 to 10 using the agreed rule. Use `match` only for work you'd deliver as equal to the reference. Mark other results `close` or `miss`. Mark setup or provider failures `broken`. Exclude those from the mean, fix the setup, and replace missing trials within budget. An incomplete round cannot prove success. If no trial is valid, resolve the blocker before rewriting anything.

- If every baseline trial matches, show the evidence. The student needs no added skill.
- If every candidate trial matches, present it for review.
- At the round limit or after three candidate rounds without a new best mean, present the best round and remaining gaps.
- Otherwise revise and start the next round immediately.

## Teach what transfers

Trace each edit to a failure or a hard-won lesson from the reference. If the student missed a rule, put it at the decision point. If it misunderstood, show a small example. If it repeatedly fumbled a mechanical step, supply a tested script. Remove advice it consistently follows unaided.

Match the directory and YAML name. Describe when to use the skill. Put the goal first, link resources from the step that needs them, and finish with concrete checks. Verify links, commands, and dependencies. Keep the reference answer, private data, and host-specific shortcuts out of the skill.

## Deliver

Show the reference and best trial side by side with thread links, paths, checks, baseline and candidate scores, match counts, limits, and the frozen skill path. Ask for a pass or fail. Offer one approved variant prompt to test transfer from the same baseline. Record its result separately.

On failure, record feedback, update the criteria, and retry within the agreed budget. On acceptance, copy the exact winning snapshot to `<run>/final/<skill-name>/`. Check for secrets and private paths. Record tested model, iteration count, match rate, baseline score, and variant coverage alongside it.

Get approval before installation, archiving trial threads, or cleaning up worktrees. Use `bb thread archive <id>` and `bb environment cleanup <environmentId>` for approved cleanup. Leave branches, commits, pushes, and thread deletion to explicit requests.

Method inspired by [sybil-solutions/skill-distill](https://github.com/sybil-solutions/skill-distill).
