// Adds Google Antigravity's weekly and 5-hour limits to Provider Usage and
// auto-compacts idle Antigravity threads at a configurable token threshold.
//
// bb's built-in provider-acp plugin runs Antigravity threads as provider
// `acp-antigravity`, but it has no usage reader for it and `agy acp` ignores
// `AGY_CLI_AUTO_COMPACT_OVERRIDE`. This plugin registers a usage source
// through its host entry (host.ts) and triggers `/compact` on `thread.idle`
// once context usage crosses the threshold.

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { registerAutoCompact } from "./auto-compact.js";
import { PROVIDER_ID } from "./constants.js";
import { registerUsageSource } from "./usage-source.js";

export default function antigravity(bb: BbPluginApi) {
  registerUsageSource(bb, PROVIDER_ID);
  registerAutoCompact(bb, PROVIDER_ID);
}
