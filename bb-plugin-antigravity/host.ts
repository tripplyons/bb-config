// Host entry: the ACP provider bridge plus an "antigravity" dialect whose
// maintenance hooks read quota through `agy -p /usage`.

import {
  experimental_acpProviderBridge,
  experimental_registerAcpDialect,
} from "@get-bb/plugin-sdk/provider-bridge/acp";
import { ACP_DIALECT_ID } from "./constants.js";
import { createUsageReader } from "./usage.js";

const readUsage = createUsageReader();

experimental_registerAcpDialect({
  id: ACP_DIALECT_ID,
  maintenance: {
    loginCommand: "agy acp --login",
    installer: () => ({
      command: "brew",
      args: ["install", "--cask", "antigravity-cli"],
      displayCommand: "brew install --cask antigravity-cli",
    }),
    // agy prints no account email, so a successful /usage read stands in for "signed in".
    async readAccount() {
      const usage = await readUsage();
      if (usage.status === "ok") return { email: null };
      if (usage.status === "error") throw new Error(usage.message);
      return null;
    },
    async readUsage() {
      return { supported: true, usage: await readUsage() };
    },
  },
});

export const experimental_providerBridge = experimental_acpProviderBridge;
