# Google Antigravity

A bb plugin that shows Google Antigravity's weekly and 5-hour limits in bb's Provider Usage view (Settings and the sidebar card) and auto-compacts idle Antigravity threads at a configurable token threshold.

bb's built-in ACP providers plugin (provider-acp) runs Antigravity threads as provider `acp-antigravity` when `agy` is installed on the machine. That provider launches `agy acp` with `--dangerously-skip-permissions` in full-access mode, supports `/compact`, passes bb's instructions as Antigravity's system prompt, and lists skills from Antigravity plugins. It has no usage reader, and `agy acp` ignores `AGY_CLI_AUTO_COMPACT_OVERRIDE`, so this plugin adds both usage reporting and between-turn auto-compaction. This plugin registers no provider. bb accepts only one plugin per provider id, so a second registration would hide the built-in provider.

## Auto-compaction

The plugin defines one setting, `autoCompactTokens`, defaulting to `200000` (set to `0` to disable). When an `acp-antigravity` thread transitions to `idle` with no queued messages or active background agents, the server entry reads `bb.sdk.threads.context()` and calls `bb.sdk.threads.compact()` if `usedTokens >= autoCompactTokens`. It ignores the `thread.idle` event emitted when that compaction finishes so a thread that remains above the threshold does not loop.

## How it reads usage

The server entry registers a `provider-usage.v1` usage source. It lists one resource for each machine that offers `acp-antigravity`, from any plugin. To read a resource, it calls `readUsage` on the plugin's host entry on that machine.

The host entry runs `agy -p /usage --output-format json`. That is the CLI's own `/usage` command. It answers in about 2 to 3 seconds, spends no quota, and saves no conversation. Each bucket becomes one window:

- `kind`: `weekly` or `five-hour`, from the bucket's `window`.
- `model`: the group name without "models", such as "Gemini" or "Claude and GPT".
- `usedPercent`: `(1 - remaining_fraction) * 100`.
- `resetsAt`: the bucket's `reset_time`, or none when it is the Unix epoch (a window that has not started).

A missing `agy` reports "not installed". A signed-out CLI reports "unauthenticated". Other failures report the CLI's error. The host caches a reading for 30 seconds and the server for 60 seconds. A refresh skips both caches. Provider Usage decides when to refresh, as it does for the other providers.

## Files

- `server.ts`: registers the usage source and auto-compaction handler.
- `auto-compact.ts`: defines `autoCompactTokens` (default `200000`) and compacts idle `acp-antigravity` threads above that threshold.
- `auto-compact.test.ts`: threshold, filtering, and loop-guard tests.
- `usage-source.ts`: the `provider-usage.v1` RPC contract that Provider Usage discovers.
- `host.ts`: the host entry, which answers `readUsage`.
- `host-contract.ts`: the RPC contract between the server entry and the host entry.
- `usage.ts`: runs `agy /usage` and parses its output.
- `constants.ts`: the provider id.
- `icons/antigravity.svg`: the plugin icon, the monochrome Antigravity mark from provider-acp.
- `usage.test.ts`: parser and cache tests.

## Build and install

```sh
npm install
npm test
bb plugin build .
bb plugin install --yes path:$PWD
```

## Check it

```sh
echo '{}' > /tmp/empty.json
bb plugin rpc call antigravity provider-usage.v1.listResources --input-file /tmp/empty.json --json
```

`bb settings usage` does not list Antigravity, because it reads only the providers' own usage readers. The Provider Usage view reads this plugin's source.
