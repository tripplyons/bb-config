# bb config

This repo holds my bb configuration. bb stores its settings in `~/.bb/bb.db`. The files here are the source of truth, and `apply.sh` writes them into bb.

## Export and apply

After you change plugins or settings in the bb app, save them here:

```sh
./export.sh
git diff
```

To push this repo's config into bb:

```sh
./apply.sh
bb provider list
```

`apply.sh` does these steps in order:

1. Writes `provider-acp/custom-agents.json` with `bb plugin config`. This runs before the plugins load, because a custom agent and a plugin cannot register the same provider id.
2. Applies `plugins/plugins.json`.
3. Applies the files in `settings/`.
4. Copies `theme/` into `~/.bb/theme` and runs `bb theme set tripp`.
5. Copies `skills/` into `~/.bb/skills`.

On a machine that used the previous crew tools, apply disables the local Blackboard plugin and moves the standalone bb-maxxing skill to a backup folder. The old database stays in `~/.bb/plugins/blackboard/`. Export skips this retired plugin.

## New machine

Run `./apply.sh` from this checkout. It installs dependencies and builds local plugins before their first install. Check the paths in [plugins/plugins.json](plugins/plugins.json) if your checkout lives elsewhere.

Then install the Antigravity CLI with `brew install --cask antigravity-cli` and sign in with `agy acp --login`.

For [Microsoft FreeHand](https://github.com/microsoft/FreeHand), run `uv tool install freehand-ai` on the machine where bb runs the thread. Make sure `uv` and `freehand` are on bb's `PATH`. Run `freehand login` to sign in with ChatGPT, then check `freehand status`. Confirm that `freehand models` lists `gpt-6.3-astra` and that `bb provider list` shows `acp-freehand`.

## Local plugins

`plugins/plugins.json` installs each of these from its folder in this repo.

- `bb-plugin-agent-memory/`: gives every bb thread persistent cross-session memory in `~/.agents/memory/`. It adds the memory rules and the start of `MEMORY.md` to each thread's instructions, and ships the `memory` skill. Agents outside bb do not get it.
- `bb-plugin-auto-collapse-composer/`: keeps the message composer unfocused when you enter a thread, and collapses it when it is empty and unfocused.
- `bb-plugin-auto-compact/` compacts idle threads across all models at `autoCompactTokens` (default `200000`).
- `bb-plugin-auto-sidebar/`: replaces the sidebar thread list with automatic **Working**, **Active**, and **Archived** sections, with no manual folders.
- [Bots](bb-plugin-bots/README.md) adds named bots above the threads in Auto Sidebar. Message a bot to ask questions, change its settings, or give it work. Workers coordinate directly in isolated Git worktrees. A separate reviewer checks the integrated result. The plugin includes the `$bots` setup skill.
- [Socratic Tutor](bb-plugin-socratic-tutor/README.md) pairs interactive inline-vis experiments with native question cards, hints, and skill progress in chat.
- `bb-plugin-thread-graph/`: draws every active thread as a force-directed graph.

BB displays one thread list at a time. The saved provider, `bots/threads`, uses the same thread rows, section state, and actions as Auto Sidebar. Switch to `auto-sidebar/auto-sidebar` in Appearance to show just the threads.

Bots and Auto Sidebar import [the thread list](shared/auto-sidebar/thread-list.tsx). Both plugins and Thread Graph use [shared previews](shared/thread-preview/). Each resolves types from its own install through [shared/tsconfig.paths.json](shared/tsconfig.paths.json). A plugin build only scans its own folder for Tailwind classes, so Bots and Auto Sidebar also declare `shared/` as a dependency. [Its package.json](shared/package.json) lists the files to scan. Run preview tests in `bb-plugin-thread-graph/` and thread-list tests in `bb-plugin-auto-sidebar/`.

## Other files

- `plugins/plugins.json` lists managed plugins with each source and enabled state.
- `scripts/plugins.py` syncs plugins with bb. Apply leaves unlisted plugins alone except for the retired local Blackboard install.
- `scripts/settings.py`: exports or applies the files in `settings/`.
- `settings/`: other bb settings.
  - `general.json`: Settings → General preferences, such as keyboard hints and the default provider.
  - `experiments.json`: experiment toggles.
  - `ui.json`: UI preferences that differ from the defaults, such as sidebar layout.
  - `keyboard.json`: keyboard shortcut overrides. An empty list means bb's default shortcuts.
  - `instructions.md`: bb gives these instructions to every agent. Only Antigravity is asked to check long jobs at least every five minutes while keeping the command running. Memory rules come from `bb-plugin-agent-memory/`.
  - `plugin-config.json`: each plugin's own settings, such as notification levels, workflow limits, and provider options.
  - `keep-awake.json`: whether Keep Awake stops hosts from sleeping, and which hosts.
  - `concurrency.json`: the overall thread limit (`null` means unlimited) and per-host overrides keyed by host id. A host not listed uses the automatic limit, one thread per processor.
- `provider-acp/custom-agents.json` registers `acp-freehand` in the ACP providers plugin's `customAgents` setting. Select `FreeHand (gpt-6.3-astra)` in bb and choose `low`, `medium`, `high` (default), `xhigh`, or `max` in the composer. Changes apply on the next message, including in existing threads. The model stays pinned even when the picker says "Agent default".
  - FreeHand 0.1.5 ignores `--effort` on ACP resume. The [launcher](provider-acp/freehand-acp) uses the installed uv tool and [applies the effort in memory](provider-acp/freehand_acp.py) without changing FreeHand defaults. Run `./provider-acp/apply.py` to update just the ACP settings after moving the checkout or editing the agent list.
  - After upgrading FreeHand, run `"$(uv tool dir)/freehand-ai/bin/python" -B provider-acp/test_freehand_acp.py` to check resumed requests offline.
- `theme/tripp/theme.css`: the app theme. It sets a 20px base font and darker colors for light and dark mode.
- `skills/ask-me/SKILL.md`: activates only when invoked by name, as `$ask-me`. It researches first, then asks questions until the task's intent is clear, before it produces the result.
- `skills/bro/SKILL.md`: activates only when invoked by name, as `$bro`. It restates the last reply in plain language and keeps that style until told to stop.
- `skills/skill-distill/SKILL.md`: distills a successful bb reference thread into a reusable skill for a chosen student model. It runs a no-skill baseline and parallel child-thread trials, iterates on the first divergence, and waits for user acceptance.
- `skills/zoom-out/SKILL.md`: activates only when invoked by name, as `$zoom-out`. It rereads the user's prompts about a project to find the real intent, questions the big decisions, simplifies the project, and proves the result works.
- `export.sh`: copies the current plugin list and settings from bb into this repo.
- `apply.sh`: writes this repo's config into bb, as described above.
