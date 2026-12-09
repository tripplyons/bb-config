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

## New machine

The local plugins do not commit `dist/`. Build each one before you run `apply.sh`:

```sh
for p in bb-plugin-*/; do
  (cd "$p" && npm install && bb plugin build .)
done
./apply.sh
```

Then install the Antigravity CLI with `brew install --cask antigravity-cli` and sign in with `agy acp --login`.

## Local plugins

`plugins/plugins.json` installs each of these from its folder in this repo.

- `bb-plugin-agent-memory/`: gives every bb thread persistent cross-session memory in `~/.agents/memory/`. It adds the memory rules and the start of `MEMORY.md` to each thread's instructions, and ships the `memory` skill. Agents outside bb do not get it.
- `bb-plugin-antigravity/`: shows Google Antigravity's weekly and 5-hour limits in Provider Usage (via `agy -p /usage --output-format json`, which spends no quota and saves no conversation) and auto-compacts idle `acp-antigravity` threads at `autoCompactTokens` (default `200000`, since `agy acp` ignores `AGY_CLI_AUTO_COMPACT_OVERRIDE`). bb's built-in ACP providers plugin runs the threads as provider `acp-antigravity`. This plugin must not register that provider again.
- `bb-plugin-auto-collapse-composer/`: keeps the message composer unfocused when you enter a thread, and collapses it when it is empty and unfocused.
- `bb-plugin-auto-sidebar/`: replaces the sidebar thread list with automatic **Working**, **Active**, and **Archived** sections, with no manual folders.
- `bb-plugin-blackboard/`: runs a planner thread that turns a request into acceptance criteria, dispatches worker threads in their own worktrees, applies their work to the checkout as patches, and has a fresh reviewer check each cycle. It keeps a shared board of facts, hints, and lessons.
- `bb-plugin-thread-graph/`: draws every active thread as a force-directed graph.

`shared/thread-preview/` holds preview code that Thread Graph and Auto Sidebar import by relative path. It reads a thread's latest reply or thinking and turns the markdown into preview text. This folder has no `node_modules`, so each plugin's `tsconfig.json` maps `react` and `@get-bb/plugin-sdk/app` to its own. Run its tests with `npm test` in `bb-plugin-thread-graph/`.

## Other files

- `plugins/plugins.json`: every installed plugin, with its source and whether it is enabled.
- `scripts/plugins.py`: exports the plugin list from bb, or applies it. Apply installs missing plugins and enables or disables each one to match. It reports plugins that are installed but not in the file, and leaves them alone.
- `scripts/settings.py`: exports or applies the files in `settings/`.
- `settings/`: other bb settings.
  - `general.json`: Settings → General preferences, such as keyboard hints and the default provider.
  - `experiments.json`: experiment toggles.
  - `ui.json`: UI preferences that differ from the defaults, such as sidebar layout.
  - `keyboard.json`: keyboard shortcut overrides. An empty list means bb's default shortcuts.
  - `instructions.md`: custom instructions bb adds for every agent. It is empty, because the memory rules come from `bb-plugin-agent-memory/`.
  - `plugin-config.json`: each plugin's own settings, such as notification levels, workflow limits, and provider options.
  - `keep-awake.json`: whether Keep Awake stops hosts from sleeping, and which hosts.
  - `concurrency.json`: the overall thread limit (`null` means unlimited) and per-host overrides keyed by host id. A host not listed uses the automatic limit, one thread per processor.
- `provider-acp/custom-agents.json`: the `customAgents` setting of the ACP providers plugin. Each entry becomes provider `acp-<id>`. It is empty.
- `theme/tripp/theme.css`: the app theme. It sets a 20px base font and darker colors for light and dark mode.
- `skills/ask-me/SKILL.md`: activates only when invoked by name, as `$ask-me`. It researches first, then asks questions until the task's intent is clear, before it produces the result.
- `skills/bb-maxxing/SKILL.md`: runs a two-layer bb swarm with one persistent orchestrator thread between the root thread and parallel workers that coordinate directly over `bb thread tell`.
- `skills/bro/SKILL.md`: activates only when invoked by name, as `$bro`. It restates the last reply in plain language and keeps that style until told to stop.
- `skills/skill-distill/SKILL.md`: distills a successful bb reference thread into a reusable skill for a chosen student model. It runs a no-skill baseline and parallel child-thread trials, iterates on the first divergence, and waits for user acceptance.
- `skills/zoom-out/SKILL.md`: activates only when invoked by name, as `$zoom-out`. It rereads the user's prompts about a project to find the real intent, questions the big decisions, simplifies the project, and proves the result works.
- `export.sh`: copies the current plugin list and settings from bb into this repo.
- `apply.sh`: writes this repo's config into bb, as described above.
