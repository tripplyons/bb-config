// Host entry: reads Antigravity quota on this machine through `agy -p /usage`.
// The provider itself is bb's built-in `acp-antigravity` from provider-acp.

import { experimental_defineHostEntry } from "@get-bb/plugin-sdk";
import { hostContract } from "./host-contract.js";
import { createUsageReader } from "./usage.js";

const readUsage = createUsageReader();

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    readUsage: ({ refresh }) => readUsage({ refresh }),
  },
});
