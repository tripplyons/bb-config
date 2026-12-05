// Registers Google Antigravity as an ACP provider and as a Provider Usage source.
//
// The declaration launches `agy acp` with the skill roots, capabilities, and
// service tiers that bb's provider-acp plugin uses. It adds the "antigravity"
// ACP dialect from host.ts, whose maintenance hooks report sign-in state and
// quota.

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { ACP_DIALECT_ID, DISPLAY_NAME, PROVIDER_ID } from "./constants.js";
import { registerUsageSource } from "./usage-source.js";

const nativeSkillRoots = {
  user: [".gemini/config/skills"],
  project: [
    { path: ".agents/skills", ancestors: true },
    { path: ".agent/skills", ancestors: true },
  ],
};

export default function antigravity(bb: BbPluginApi) {
  bb.providers.register({
    id: PROVIDER_ID,
    displayName: DISPLAY_NAME,
    family: "acp",
    icon: "./icons/antigravity.svg",
    strings: {
      signInHint: "Run `agy acp --login` on the machine to sign in.",
      expiredHint: "Your Google Antigravity session expired. Run `agy acp --login`, then reload.",
      installUrl: "https://antigravity.google",
    },
    serviceTiers: [
      { id: "default", label: "Default" },
      { id: "fast", label: "Fast" },
    ],
    experimental_nativeSkillRoots: {
      user: [...nativeSkillRoots.user],
      project: nativeSkillRoots.project.map((root) => ({ ...root })),
    },
    experimental_bridgeOptions: {
      acpDialect: ACP_DIALECT_ID,
      acpLaunchSpec: {
        displayName: DISPLAY_NAME,
        command: "agy",
        args: ["acp"],
        env: {},
        nativeSkillRoots,
      },
    },
    models: { scope: "host" },
    maintenance: { health: true, usage: true, installation: false },
    capabilities: {
      supportsServiceTier: true,
      supportsNativeUserQuestion: false,
      supportsManualCompaction: false,
      supportsThreadArchive: false,
      supportsThreadRename: false,
      fork: "none",
      permissionModes: ["accept-edits", "full"],
      reasoningLevels: ["low", "medium", "high", "xhigh", "max"],
    },
    composerActions: [],
  });

  registerUsageSource(bb, PROVIDER_ID);
}
