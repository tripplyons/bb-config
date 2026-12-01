# Google Antigravity

A bb plugin that runs Google Antigravity threads through `agy acp` and shows Antigravity's weekly and 5-hour limits in bb's Provider Usage view (Settings and the sidebar card).

It registers provider `acp-antigravity`. That is the id the old ACP custom agent used, so older threads keep a working provider. The provider declaration copies what bb's provider-acp plugin builds for a custom agent: the same launch command, skill roots, capabilities, and service tiers. It also adds an `antigravity` ACP dialect with maintenance hooks.

## How it reads usage

The dialect runs `agy -p /usage --output-format json` on the host. That is the CLI's own `/usage` command. It answers in about 3 seconds, spends no quota, and saves no conversation. Each bucket becomes one window:

- `kind`: `weekly` or `five-hour`, from the bucket's `window`.
- `model`: the group name without "models", such as "Gemini" or "Claude and GPT".
- `usedPercent`: `(1 - remaining_fraction) * 100`.
- `resetsAt`: the bucket's `reset_time`, or none when it is the Unix epoch (a window that has not started).

A missing `agy` reports "not installed". A signed-out CLI reports "unauthenticated". Other failures report the CLI's error. The host caches a reading for 30 seconds and the server for 60 seconds. Provider Usage decides when to refresh, as it does for the other providers.

agy prints no account email, so health checks report a successful `/usage` read as signed in, with no email.

## Files

- `server.ts`: registers the provider and the usage source.
- `host.ts`: registers the `antigravity` ACP dialect and exports the SDK's ACP provider bridge.
- `usage.ts`: runs `agy /usage` and parses its output.
- `usage-source.ts`: the `provider-usage.v1` RPC contract that Provider Usage discovers.
- `constants.ts`: the provider id, display name, and dialect id.
- `icons/antigravity.svg`: the monochrome Antigravity mark from bb's provider-acp plugin.
- `usage.test.ts`: parser and cache tests.

## Build and install

```sh
npm install
npm test
bb plugin build .
bb plugin install --yes path:$PWD
```

Remove the `antigravity` entry from `provider-acp/custom-agents.json` before you install, or bb refuses the duplicate provider id.
