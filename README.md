# bb config

This repo holds my bb configuration. bb stores its settings in `~/.bb/bb.db`, so the files here are the source of truth and `apply.sh` writes them into bb.

## Files

- `provider-acp/custom-agents.json`: the `customAgents` setting of the ACP providers plugin. Each entry becomes provider `acp-<id>`. It is empty because `bb-plugin-antigravity/` now provides `acp-antigravity`.
- `theme/tripp/theme.css`: the app theme. It sets a 20px base font and darker colors for both light and dark mode.
- `skills/`: bb user skills copied into `~/.bb/skills/` by `apply.sh`.
  - `skill-distill/SKILL.md`: distills a successful bb reference thread into a reusable skill for a chosen student model by running a no-skill baseline and parallel child-thread trials in bb, iterating on the first divergence, and waiting for user acceptance.
- `plugins/plugins.json`: every installed plugin, with its source and whether it is enabled. Run `./scripts/plugins.py export` after you change plugins in bb to update it.
- `scripts/plugins.py`: exports the plugin list from bb, or applies it. Apply installs missing plugins and enables or disables each one to match. It reports plugins that are installed but not in the file, and leaves them alone.
- `bb-plugin-thread-graph/`: my Thread Graph plugin. `plugins.json` installs it from this path. Run `npm install` and `bb plugin build .` in it before `apply.sh` on a new machine, because `dist/` is not committed.
- `bb-plugin-auto-collapse-composer/`: keeps the message composer unfocused when entering a thread and collapses it when it is both empty and unfocused. `plugins.json` installs it from this path. Run `npm install` and `bb plugin build .` in it before `apply.sh` on a new machine, because `dist/` is not committed.
- `bb-plugin-auto-sidebar/`: replaces the sidebar thread list with automatically managed **Working**, **Active**, and **Archived** sections and no manual folders. `plugins.json` installs it from this path. Run `npm install` and `bb plugin build .` in it before `apply.sh` on a new machine, because `dist/` is not committed.
- `bb-plugin-blackboard/`: runs a planner thread that turns a request into acceptance criteria, dispatches worker threads in their own worktrees, applies their work to the checkout as patches, and has a fresh reviewer check each cycle. It keeps a shared board of facts, hints, and lessons. It adapts the workflow of [ARTEX](https://github.com/BaaRai/ARTEX) and the `bb-altex` skill. `plugins.json` installs it from this path. Run `npm install` and `bb plugin build .` in it before `apply.sh` on a new machine, because `dist/` is not committed.
- `bb-plugin-agent-memory/`: gives every bb thread persistent cross-session memory in `~/.agents/memory/`. It adds the memory rules and the start of `MEMORY.md` to each thread's instructions and ships the `memory` skill. Agents outside bb do not get it. `plugins.json` installs it from this path. Run `npm install` and `bb plugin build .` in it before `apply.sh` on a new machine, because `dist/` is not committed.
- `bb-plugin-antigravity/`: runs Google Antigravity threads through `agy acp` as provider `acp-antigravity`, the id the old custom agent used, and shows its weekly and 5-hour limits in Provider Usage. It reads the limits with `agy -p /usage --output-format json`, which spends no quota and saves no conversation. `plugins.json` installs it from this path. Run `npm install` and `bb plugin build .` in it before `apply.sh` on a new machine, because `dist/` is not committed.
- `shared/thread-preview/`: preview code that the Thread Graph and Auto Sidebar plugins import by relative path. It reads a thread's latest reply or thinking and turns the markdown into preview text. Each plugin's `tsconfig.json` maps `react` and `@get-bb/plugin-sdk/app` to its own `node_modules`, because this folder has none. Run its tests with `npm test` in `bb-plugin-thread-graph/`.
- `settings/`: other bb settings.
  - `general.json`: Settings → General preferences, such as keyboard hints and the default provider.
  - `experiments.json`: experiment toggles.
  - `ui.json`: UI preferences you have changed, such as sidebar layout. Preferences left at their defaults are not listed.
  - `keyboard.json`: keyboard shortcut overrides. An empty list means bb's default shortcuts.
  - `instructions.md`: custom instructions bb adds for every agent. It is empty; the memory rules come from `bb-plugin-agent-memory/`.
  - `plugin-config.json`: each plugin's own settings, such as notification channels and levels, workflow limits, and provider options. The ACP agents and custom instructions live in their own files instead.
  - `keep-awake.json`: whether Keep Awake stops hosts from sleeping, and which hosts.
  - `concurrency.json`: the overall thread limit (`null` means unlimited) and per-host overrides keyed by host id. A host not listed uses the automatic limit, one thread per processor.
- `scripts/settings.py`: exports or applies the files in `settings/`.
- `export.sh`: copies the current plugin list and settings from bb into this repo. Run it after you change something in the bb app.
- `apply.sh`: writes the ACP agents with `bb plugin config` before it applies the plugin list, so a plugin can take over a removed agent's provider id. It then applies the settings, copies the theme into `~/.bb/theme`, runs `bb theme set tripp`, and copies `skills/` into `~/.bb/skills`.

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

## Agents

- `acp-antigravity`: Google Antigravity, run as `agy acp` by `bb-plugin-antigravity/`. Install it with `brew install --cask antigravity-cli`, then sign in with `agy acp --login`.
