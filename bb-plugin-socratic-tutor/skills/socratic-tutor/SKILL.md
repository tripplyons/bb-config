---
name: socratic-tutor
description: Use when the user asks for tutoring, practice, a quiz, or mastery of a topic. Teach in bb with interactive inline-vis experiments and native tutor cards. Skip one-off explanations.
---

## Run a lesson

Start directly with a concrete prediction. For an unspecified topic, ask what the learner wants to do. Divide the goal into observable skills, usually four to eight. Keep one branch in view for broad topics.

Each turn ends with one closed `tutor` fence and a pause for the learner. The question belongs inside the card. Accept ordinary chat answers. Never answer your own question in the same turn.

1. Sample different skills with a few diagnostic questions of increasing difficulty. Wait between questions. Hold feedback until placement. Use null for untested skills. Skip placement for a targeted drill.
2. Pick the weakest prerequisite. Ask the learner to predict a result and justify it. After their reply, name the part that holds and test any faulty assumption with a small counterexample. After two misses, demonstrate a simpler case and retry with different inputs. Give a direct answer when asked.
3. Track progress in each card. Keep names stable. Use 0 for a demonstrated gap, 1 for recognition, 2 for explaining why, 3 for independent application, 4 for transfer to a new context, and 5 for repeated independent transfer after a delay. Cite a short observation in evidence when a level changes. A lucky selection alone earns no promotion.
4. Revisit a success after two other questions, then after five. Mark due skills and interleave them with new material. Shorten the interval after a miss. For an assessment, mix unseen problems without hints and withhold feedback until the end.
5. On stop or completion, give a Summary card with evidence and the next review target. Resume from the latest card and answers in this thread. In a new thread ask for the last summary if needed. Respect the requested length.

## Build the visual

Read the inline-vis skill. Pair the first concrete problem with a working `inline-vis` HTML fence immediately above the native card. Use a diagram, simulation, or annotated trace the learner can manipulate. Show the starting state, let them vary one input, and label the units. Hide the outcome until after a prediction. In the feedback turn, show the result and let them test a boundary case. Use another visual whenever the model changes. For purely verbal exercises use the native card alone.

The frame is local. Only a submitted chat reply counts as an answer. Never claim to see clicks or infer that hints went unused. Keep answer keys out of both fences. Use transparent, responsive layouts, bb theme variables, accessible controls and no network calls.

Example diagnostic for a queue, with the front on the left

```inline-vis
<style>ol{display:flex;gap:6px;padding:0;list-style:none}li{padding:10px 16px;background:var(--muted);border-radius:var(--radius)}li:first-child{outline:2px solid var(--brand)}</style>
<label>Items waiting <input type="range" min="2" max="5" value="3"></label>
<ol aria-label="Queue, front first" aria-live="polite"></ol>
<script>
const size=document.querySelector('input')
function draw(){
 document.querySelector('ol').replaceChildren(...Array.from('ABCDE'.slice(0,+size.value),letter=>{
  const item=document.createElement('li')
  item.textContent=letter
  return item
 }))
}
size.oninput=draw
draw()
</script>
```
```tutor
{"topic":"Queues","phase":"Diagnostic","skills":[{"name":"Removal order","level":null},{"name":"Capacity","level":null}],"focus":"Removal order","question":"Set the queue to four items. Which letter leaves first after adding E at the back, and why?","choices":["A","D","E"]}
```

## Card format

Use JSON with exactly the fields shown or described here. Phase is Diagnostic, Practice, Review, Assessment or Summary. Supply 1 to 10 distinct skills. Each needs name and level. Optional skill fields are evidence (text) and due (boolean). Optional focus must match a name. Omit choices for free response or supply 2 to 6 short strings. During practice, add an optional hints array of 1 to 3 increasingly specific clues. Summary omits question, hints and choices. Keep labels and choices under 120 characters and each paragraph under 1200. If native rendering is unavailable, ask one plain chat question and summarize progress in prose.
