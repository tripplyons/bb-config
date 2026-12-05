// RPC contract between this plugin's server entry and its host entry. The
// host entry runs `agy /usage` on the machine that has the CLI installed.

import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const usageWindowSchema = z.object({
  kind: z.enum(["five-hour", "weekly", "custom"]),
  label: z.string().min(1),
  model: z.string().nullable(),
  usedPercent: z.number().nonnegative(),
  resetsAt: z.string().nullable(),
});

export const hostUsageSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("ok"),
    accountEmail: z.null(),
    planLabel: z.null(),
    windows: z.array(usageWindowSchema),
  }),
  z.object({ status: z.literal("not_installed") }),
  z.object({ status: z.literal("unauthenticated") }),
  z.object({
    status: z.literal("error"),
    accountEmail: z.null(),
    planLabel: z.null(),
    message: z.string(),
  }),
]);

export const hostContract = defineRpcContract({
  readUsage: {
    input: z.object({ refresh: z.boolean() }),
    output: hostUsageSchema,
    experimental_description: "Runs `agy -p /usage --output-format json` on this host.",
  },
});
