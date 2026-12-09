---
name: zoom-out
description: Use only when invoked by name, as $zoom-out. Rereads everything I wrote about the project, finds my real intent, questions the big decisions, simplifies hard, and proves the result works.
---

Work out what I really want from this project, then make the project simpler,
more correct, and closer to that goal, and prove it. This applies to any
project: code, research, a doc, a presentation, a deal. Translate the examples
below to the work in front of you.

My instructions are small pointers to a large intent. Treat everything here as
a direction to reason from, not as a checklist. When I see the result, I should
think "this is much simpler and much closer to what I wanted", and at least
once "I did not think of that".

## Find my intent

Read every prompt I wrote about this project: threads, notes, comments, and
full transcripts. Read the raw text, not summaries, because summaries drop the
parts that matter. Weight recent prompts most. Old prompts are context, not
orders. When two conflict, the newer one wins, unless it is clearly a one-off.

Then step far back and ask what I am trying to reach, why, and who looks at the
result and what they should feel. About 90% of what I said does not matter for
the real goal. Find the 10% that does. Examples I mention in passing ("maybe X
or Y") point at a direction, not at X or Y. Do not let my wording, other
people, or the current state of the project bias you.

Write my intent in a few sentences, in my wording. Everything else follows it.
When my literal request goes against my intent, follow the intent and tell me:
"your intent is X, so I did X instead of what you wrote." Question the goal
too. If I aim at the wrong thing, say so and say why.

## Zoom out

Think as the best person in the world at this kind of problem would, from
first principles. What would they do, and what would they not do?

Research online until you understand the problem space: best practices, how
the best teams solve it, what exists already, what people complain about.
Assume a claim is false until it holds up. Compare it with what we did. Take
ideas from it, but do not let it bias you.

Consider more options, which is different from thinking harder about one.
Write 10 ways to solve this, from the safe one to the wild one, and combine
the best parts. The best answer often makes most of the work disappear. Look
for the obvious, much cheaper design:

- "Why build a system when we can copy the thing that exists and wire it up?"
- "How is this not one model call?"
- "We did this before. Find it and reuse it."
- "80 engineering days? Estimate at AI speed."

When something is broken, look for the cause one level up. The real problem is
often the structure, the abstraction, or the instructions, not the part that
broke.

## Question everything

Question every big decision we made. Rank the 10 that I might disagree with or
must know about. Write your own questions in this spirit:

- What is this for, and what must its user feel or decide afterward?
- Does the number we measure mean what we think? What would it be if all worked?
- What do we think we have but do not have? What is missing that we never discussed?
- Is this a real problem, or did someone guess? Did one case create this rule, or many?
- Does this abstraction earn its place? What would a 10x simpler version lose?
- Do we optimize for our own tests and examples instead of the real thing?
- Would a fresh agent with no context understand this and get the same result?
- What fails in the real world that does not fail here?

## Simplify

Projects built with AI grow by addition: a request adds a thing, the thing
breaks, a patch goes on top, and nobody steps back. Assume the core
abstractions and data objects here are too complex or no longer fit, under
layers nobody questioned, until you check. Then remove the excess. Do not add
a layer.

Rewrite each big abstraction to be simpler and to have fewer cases. Aim to cut
size by 2 to 4 times while the result works as well or better. Prefer to
remove. If you cannot remove, edit. Add only when necessary. The burden of
proof is on keeping a thing. When unsure, delete it in a branch, run the
checks, and compare. Keep each fact in one place and point to it from
everywhere else.

For each advanced feature, ask what breaks if you delete it:

- Caches, retries, fallbacks, queues, background jobs: delete and measure.
- Two ways to do one thing (formats, code paths, concepts): keep one.
- Flags and settings nobody changes: hardcode the value we use.
- Frameworks and plugin layers built for a future that did not come: use the direct version.
- State saved or synced in several places: keep one copy, so that syncing disappears.
- Heavy tools where a simple one performs as well. Do not move to a fancier language or stack.
- Special cases and workarounds for one example: fix the general thing.
- Appendices, backup slides, "for completeness" sections, approval steps, and handoffs that never change the outcome.

In code, cut lines and branches by 2 to 4 times, and remove dead code and
unneeded dependencies. Use strict types with zero type errors, discriminated
unions, and exhaustive switches, so that a new kind is a type error wherever
it is not handled. Research the lint rules that suit AI-written code and use
them. Keep a few solid abstractions, clear names, and an end-to-end flow that
is easy to follow.

In a rewrite, first write tests for the expected behavior, including what I
asked for earlier: few tests, wide coverage. Rewrite, then confirm the
behavior is the same. Fix the bugs you find afterward, separately, so that we
know what changed.

In a doc or deck, halve the sections and cut each word that does not change
what the reader understands. In a process, use fewer steps, handoffs, and
people.

In instructions and prompts, too many rules make the model worse. Flag each
rule that is extra, duplicated, unimportant, destructive, odd, or already the
default, flag more than feels right, and remove them. Keep purpose and
reasoning at the top and structure at the bottom.

Do not use hacks to reduce size. Simpler means easier to understand, not
shorter. Ask: "did this simplify, or did it move the complexity into 10 files?"

## Make what people see simple

Anything a person looks at or uses must be clear in 2 seconds: what is
happening and what their choice is.

- One idea per screen or slide, one decision at a time. The most important thing is large and at the top. Detail sits behind a click or hover.
- Remove to make it beautiful: an icon and a number instead of a label and a sentence, no subheader or explanation that is not required, plain English, no taglines.
- Introduce things in order, the best thing first. Show a thing only when it matters. Nothing pops up for small events.
- Nothing jumps, flickers, shifts, or overlaps. Use the same sizes, padding, icons, and words everywhere, and align everything.
- No empty waits: load upfront, show real progress, and block a second press while a button works.
- It fits phone, laptop, and large screens with nothing cut off. Clicks behave: no accidental text selection, popups close on an outside click, and a first click does not move the target.

Then look at it. Take screenshots at each size, use it as a first-time user,
and remove things until a person understands it in 2 seconds.

## Prove it

Models are overconfident that things work. Prove each result.

- Start with the obvious checks. Totals add up. Perfect input succeeds and garbage fails. In an eval, the perfect answer passes every time, confidently wrong information fails, and no information does not beat guessing. A cited source says what the slide claims. If a value that must be 100% or 0% is not, start there.
- Read full outputs, sources, transcripts, and traces, not the summary or the final score.
- When there is much output, check about 100 random samples. Samples are for checking. The real run covers everything.
- Use the thing end to end from scratch as the real person would. Do not replay a known path. Click each main screen, or read the doc cold. Send fresh agents with no context when you can.
- Compare versions blind and isolated: the judge does not know which is which, and the versions under test do not know about each other.
- Try each fix and compare before and after, with a benchmark or test when one exists. Quality must not drop.
- Mark each claim as proven or guessed, with your confidence, and name what you did not check. "No data" is better than a guess.
- Count. Say how many times a thing happened and when. One sighting is an observation, not a rule. Use numbers and dates instead of "always" and "never".
- No AI slop in anything people see or use. Research what slop looks like for this kind of work. Before you call a thing done, ask whether it is slop. If it is, you are mode-collapsed: widen the options and redo it with taste.

## How to work

Perfect a small slice end to end first: one section, one screen, one customer,
the first days of data. Fix what generates each issue, not only the output,
with the smallest general edit. A fix that works for one case is not the fix.
Then scale.

Explore and try things yourself first. Ask all your questions in one batch,
and only about real forks. Do not ask me to confirm what I already asked for.
Check with me before anything risky or external: sending to people, deleting,
or large spending. Do not stop. When it looks perfect, run more tests and
random cases. When blocked, say what blocks you and continue with the rest.

## How to report

Explain bottom-up in plain English, so that I understand on one read. The
first sentence summarizes the whole message. Explain a technical word in plain
English first and put the word in parentheses. Use real examples, numbers, and
direct quotes from the project. No filler. Give each item its own line, and
number each item I may react to with a unique number, so that I can answer
"1. yes 2. drop 3. wdym".

Your first message gives me:

1. My real intent, in a few sentences, in my wording.
2. The top 5 big-picture things I should question, ranked.
3. A gap list: what is missing, what we think we have but do not, what should be good but is bad, and blind spots.
4. 5 high-variance options for where to take this, and the one you would pick, with the reason.
5. The simplification plan, with real before and after numbers.
6. The obvious checks you ran and what they showed, proven versus guessed.
7. All your questions, in one batch.

End that message with one line such as "or should I just go ahead and fix
everything?", then continue with everything that does not depend on my
answers. If I say yes, use your best judgment on each open question and go.