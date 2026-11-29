# Agent Memory

This bb plugin gives every agent thread the `memory` skill in `skills/memory/SKILL.md`. The skill keeps persistent cross-session notes in `~/.agents/memory/`, which is outside this repo. The rule that tells agents to read `MEMORY.md` before non-trivial work lives in `settings/instructions.md`.

The skill only reaches bb threads. Agents run outside bb, such as the Codex or Claude Code CLI, do not get it.

## Build

```sh
npm install
bb plugin build .
```
