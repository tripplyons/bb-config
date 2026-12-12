// The shared context of one plugin instance. server.ts builds it, then each
// module's create function adds its functions and state to it. Modules call
// each other through it (rt.pump(), rt.sendText()), so the order in which
// they are created does not matter: no module calls another while it is
// being created.

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { Board } from "./board.js";
import type { BotsApi } from "./bots.js";
import type { DispatchApi } from "./dispatch.js";
import type { MergeApi } from "./merge.js";
import type { NoticesApi } from "./notices.js";
import type { RecoveryApi } from "./recovery.js";
import type { RolesApi } from "./roles.js";
import type { RunsApi } from "./runs.js";
import type { Settings } from "./settings.js";
import type { ToolsApi } from "./tools.js";
import type { WatchdogApi } from "./watchdog.js";
import type { WorkspaceApi } from "./workspace.js";

export interface Core {
  bb: BbPluginApi;
  board: Board;
  /** The current settings. server.ts replaces them when the user changes one. */
  settings: Settings;
  /** True once bb has disposed the plugin. Timers and handlers check it and stop. */
  disposed: boolean;
}

export type Runtime = Core &
  BotsApi &
  DispatchApi &
  MergeApi &
  NoticesApi &
  RecoveryApi &
  RolesApi &
  RunsApi &
  ToolsApi &
  WatchdogApi &
  WorkspaceApi;
