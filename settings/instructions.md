## Antigravity only

For long jobs, limit each tool wait to five minutes. Start the command once with
`bb terminal run --environment <environment-id> --timeout 5m -- <command> [args...]`.
If the wait times out, the command keeps running. Keep its terminal ID.
Check progress and new user instructions between tool calls. If the job should
continue, use a separate tool call for each
`bb terminal wait <terminal-id> --timeout 5m` until the command exits.
