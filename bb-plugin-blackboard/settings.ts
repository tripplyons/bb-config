// The plugin's user settings: defaults for new runs and the timers that
// batch, watch, and remind.

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { MAX_BUDGET } from "./board.js";
import { MAX_PARALLEL } from "./schemas.js";

export function defineSettings(bb: BbPluginApi) {
  return bb.settings.define({
    parallel: {
      type: "number",
      label: "Default workers at once",
      default: 3,
      experimental_schema: z.number().int().min(1).max(MAX_PARALLEL),
    },
    reviewParts: {
      type: "number",
      label: "Most reviewers per review (the goals are split among them)",
      default: 3,
      experimental_schema: z.number().int().min(1).max(10),
    },
    mergeGate: {
      type: "boolean",
      label: "Run the smoke check on each patch before it reaches the checkout",
      default: true,
    },
    wakeWindowSeconds: {
      type: "number",
      label: "Seconds of finished work batched into one planner message (0 sends each result at once)",
      default: 20,
      experimental_schema: z.number().int().min(0).max(600),
    },
    mergeBatch: {
      type: "number",
      label: "Most patches the merge queue checks in one run of the smoke check (1 checks each patch alone)",
      default: 8,
      experimental_schema: z.number().int().min(1).max(MAX_PARALLEL),
    },
    stallMinutes: {
      type: "number",
      label: "Minutes without activity before a running intent counts as stalled (0 turns the watchdog off)",
      default: 30,
      experimental_schema: z.number().int().min(0).max(1440),
    },
    maxIntents: {
      type: "number",
      label: "Default intent budget per run",
      default: 30,
      experimental_schema: z.number().int().min(1).max(MAX_BUDGET),
    },
    checks: {
      type: "select",
      label: "Default check intents",
      options: ["review", "once", "thorough"],
      experimental_optionLabels: {
        review: "None: the reviewer is the only check",
        once: "One per cycle",
        thorough: "One per piece of work that matters",
      },
      default: "once",
    },
    review: {
      type: "boolean",
      label: "Require a reviewer before a run completes",
      default: true,
    },
    workerVisibility: {
      type: "select",
      label: "Worker and reviewer thread visibility",
      options: ["visible", "hidden"],
      default: "visible",
    },
    lessons: {
      type: "select",
      label: "Lessons shown to later runs",
      options: ["off", "shadow", "adopted", "all"],
      experimental_optionLabels: {
        off: "Off",
        shadow: "Shadow (log what would be shown)",
        adopted: "Adopted lessons only",
        all: "Adopted and candidate lessons",
      },
      default: "adopted",
    },
    stallNudge: {
      type: "boolean",
      label: "Nudge a stalled planner",
      default: true,
    },
    questionReminderMinutes: {
      type: "number",
      label: "Minutes before the planner is reminded of an open question (0 turns reminders off)",
      default: 10,
      experimental_schema: z.number().int().min(0).max(1440),
    },
  });
}

export type Settings = Awaited<ReturnType<ReturnType<typeof defineSettings>["get"]>>;
