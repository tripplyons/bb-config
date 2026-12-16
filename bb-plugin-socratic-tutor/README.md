# Socratic Tutor

Ask bb "Teach me how queues work" or "Quiz me on binary search." For a short session, specify a question count. Ask to stop for a summary, or resume in the same thread.

The [lesson guide](skills/socratic-tutor/SKILL.md) pairs bb's built-in inline-vis experiments with native `tutor` cards. Choose a prediction to append it to the thread draft, add your reasoning, then send it. You can also write your own answer. Hints open locally. The agent sees only messages you send.

Each card records progress at that point in the transcript. The agent chooses levels and review intervals from the conversation. The plugin has no separate learner database. It uses bb's experimental code fence renderer and requires inline-vis for simulations.

Run `npm ci`, `npm test` (Node 24), `npm run typecheck`, and `npm run build`. Install with `bb plugin install .` and start a fresh session.

The teaching approach draws on [Jane Street's Socratic Tutor](https://github.com/janestreet/agent_skills/blob/master/socratic-tutor/SKILL.md).
