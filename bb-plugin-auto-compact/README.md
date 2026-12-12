# Auto-compact

The plugin checks idle threads across all providers and models between turns. It uses bb's native compaction and skips threads without context usage data. Providers can compact earlier, including on models with smaller context windows.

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
