// The plugin's only content is the memory skill in skills/memory/SKILL.md,
// which bb gives to every agent thread. bb requires a server entry for every plugin.
import type { BbPluginApi } from "@get-bb/plugin-sdk";

export default async function plugin(bb: BbPluginApi) {
  bb.log.info("loaded");
}
