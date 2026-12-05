// Adds Google Antigravity's weekly and 5-hour limits to Provider Usage.
//
// bb's built-in provider-acp plugin runs Antigravity threads as provider
// `acp-antigravity`, but it has no usage reader for it. This plugin registers
// a usage source for that provider and reads the limits through its host
// entry (host.ts).

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { PROVIDER_ID } from "./constants.js";
import { registerUsageSource } from "./usage-source.js";

export default function antigravityUsage(bb: BbPluginApi) {
  registerUsageSource(bb, PROVIDER_ID);
}
