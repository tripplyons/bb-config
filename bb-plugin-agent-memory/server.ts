// Gives every thread the memory skill and adds a Memory section to its
// instructions. Top-level threads also get the start of MEMORY.md, a pointer
// to the project's page, and any upkeep problems. Child threads, such as
// Blackboard workers, get a short pointer instead unless a setting says
// otherwise. The memory rules live here, not in bb's custom instructions, so
// turning the plugin off removes all of it. bb reads the instructions when a provider session starts, so an
// edit to MEMORY.md reaches a thread at its next session start.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { buildInstructions, expandHome, projectNames, readSnapshot } from "./memory.js";

const SKILL = "memory";

export default async function plugin(bb: BbPluginApi) {
  const handle = bb.settings.define({
    directory: {
      type: "string",
      label: "Memory directory",
      description: "Where the memory store lives. ~ expands to the home directory.",
      default: "~/.agents/memory",
    },
    injectIndex: {
      type: "boolean",
      label: "Add MEMORY.md to top-level threads",
      description: "Adds the first 200 lines or 25 KB of MEMORY.md to each top-level thread's instructions. When off, threads get only a pointer to memory.",
      default: true,
    },
    childThreads: {
      type: "boolean",
      label: "Add MEMORY.md to child threads too",
      description: "Child threads, such as Blackboard workers, otherwise get only a pointer to memory.",
      default: false,
    },
  });
  let settings = await handle.get();
  handle.onChange((next) => {
    settings = next;
  });

  bb.agents.configure((context) => {
    const displayDir = settings.directory.trim() || "~/.agents/memory";
    const child = context.thread.parentThreadId !== null;
    const pointerOnly = !settings.injectIndex || (child && !settings.childThreads);
    try {
      const snapshot = pointerOnly ? { index: null, pages: [] } : readSnapshot(expandHome(displayDir));
      const instructions = buildInstructions({
        displayDir,
        snapshot,
        projectNames: projectNames(context.project),
        pointerOnly,
      });
      return { tools: [], skills: [SKILL], instructions };
    } catch (error) {
      bb.log.warn(`could not read memory in ${displayDir}: ${error instanceof Error ? error.message : String(error)}`);
      return { tools: [], skills: [SKILL] };
    }
  });
}
