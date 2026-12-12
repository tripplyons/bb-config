import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { registerAutoCompact } from "./auto-compact.js";
import { PROVIDER_ID } from "./constants.js";

export default function antigravity(bb: BbPluginApi) {
  registerAutoCompact(bb, PROVIDER_ID);
}
