import type { NodeView } from "./rpc.js";

export function minutes(ms: number): string {
  const m = Math.round(Math.abs(ms) / 60_000);
  if (m < 1) return "under a minute";
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
}

export function ago(at: number): string {
  return Date.now() - at < 60_000 ? "Just now" : `${minutes(Date.now() - at)} ago`;
}

export const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** A fact's source as a label, such as "Tool output". */
export const source = (f: NodeView) => cap(String(f.data.source).replace(/_/g, " "));

/** A duration for a board line: seconds below two minutes, then minutes, then hours. */
export function span(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 120) return `${seconds} s`;
  const m = Math.round(seconds / 60);
  if (m < 120) return `${m} min`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}

/** A token count in thousands or millions. */
export function tokenCount(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(n < 10_000_000 ? 2 : 1)}M`;
}

/** How long an intent waited for a worker, was worked on, and waited to reach the checkout, in milliseconds. */
export interface IntentTimes {
  queued: number | null;
  worked: number | null;
  merge: number | null;
}

export function intentTimes(intent: { createdAt: number; data: Record<string, unknown> }): IntentTimes {
  const at = (key: string) => (typeof intent.data[key] === "number" ? Number(intent.data[key]) : null);
  const started = at("firstStartedAt") ?? at("startedAt");
  // An intent in the merge queue ended its work when it entered the queue.
  const ended = at("mergingAt") ?? at("finishedAt");
  const integrated = at("integratedAt");
  return {
    queued: started === null ? null : Math.max(0, started - intent.createdAt),
    worked: started === null || ended === null ? null : Math.max(0, ended - started),
    merge: ended === null || integrated === null ? null : Math.max(0, integrated - ended),
  };
}

/** What an intent cost: its time in each stage and its worker's tokens. Empty before it starts. */
export function costOf(intent: { createdAt: number; data: Record<string, unknown> }): string {
  const t = intentTimes(intent);
  const bits: string[] = [];
  if (t.queued !== null) bits.push(`queued ${span(t.queued)}`);
  if (t.worked !== null) bits.push(`worked ${span(t.worked)}`);
  if (t.merge !== null) bits.push(`merge ${span(t.merge)}`);
  const total = (intent.data.usage as { total?: unknown } | undefined)?.total;
  if (typeof total === "number" && total > 0) bits.push(`${tokenCount(total)} tokens`);
  return bits.join(", ");
}

/** Rows as text columns, each as wide as its widest cell. Columns named in `right` are right-aligned. */
export function table(header: string[], rows: string[][], right: number[] = []): string {
  const all = [header, ...rows];
  const widths = header.map((_, col) => Math.max(...all.map((row) => (row[col] ?? "").length)));
  return all
    .map((row) =>
      header
        .map((_, col) => (right.includes(col) ? (row[col] ?? "").padStart(widths[col]!) : (row[col] ?? "").padEnd(widths[col]!)))
        .join("  ")
        .trimEnd(),
    )
    .join("\n");
}
