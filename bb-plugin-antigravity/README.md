# Antigravity auto-compaction

This plugin compacts idle `acp-antigravity` threads between turns because `agy acp` ignores `AGY_CLI_AUTO_COMPACT_OVERRIDE`. bb's built-in ACP provider runs the threads and reports quota usage.

Set `autoCompactTokens` to the number of context tokens that triggers compaction. The default is `200000`. Set it to `0` to disable auto-compaction.

When a thread becomes idle, the plugin skips threads with queued messages or active background agents. It reads the context token count from bb and calls `bb.sdk.threads.compact()` if the count meets or exceeds the threshold. It ignores the idle event that follows compaction to prevent a loop.

## Build and install

```sh
npm ci
npm run typecheck
npm test
bb plugin build .
bb plugin install --yes "path:$PWD"
```
