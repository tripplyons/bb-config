// Small types and helpers that several server modules use.

import { type BoardNode, type Run } from "./board.js";
import { type PluginAgentToolResult } from "@get-bb/plugin-sdk";

export type LessonMode = "off" | "shadow" | "adopted" | "all";

export type Role =
  | { role: "planner"; run: Run }
  | { role: "worker"; run: Run; intent: BoardNode }
  | { role: "reviewer"; run: Run; review: BoardNode };

export function errorResult(message: string): PluginAgentToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

export function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export const BASE = (intentId: number) => `base-${intentId}`;
export const WORK = (intentId: number) => `intent-${intentId}`;
export const REVIEW = (reviewId: number) => `review-${reviewId}`;