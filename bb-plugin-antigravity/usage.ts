// Reads Antigravity quota through the CLI's own `/usage` slash command.
// `agy -p /usage --output-format json` answers locally in about 3 seconds,
// spends no quota, and saves no conversation.

import { execFile } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

export type UsageWindow = {
  kind: "five-hour" | "weekly" | "custom";
  label: string;
  model: string | null;
  usedPercent: number;
  resetsAt: string | null;
};

export type Usage =
  | { status: "ok"; accountEmail: null; planLabel: null; windows: UsageWindow[] }
  | { status: "not_installed" }
  | { status: "unauthenticated" }
  | { status: "error"; accountEmail: null; planLabel: null; message: string };

export type CliRun = {
  code: number | null;
  stdout: string;
  stderr: string;
  missing?: boolean;
};

const SIGNED_OUT = /not (?:logged|signed) in|log ?in to|sign ?in to|unauthenticated/i;

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/** "Gemini Models" -> "Gemini", "Claude and GPT models" -> "Claude and GPT". */
export function shortGroupName(name: string): string {
  return name.replace(/\s+models?$/i, "").trim() || name;
}

/** A bucket that has not started reports the Unix epoch as its reset time. */
function resetTime(value: unknown): string | null {
  const iso = text(value);
  if (iso === null) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
}

function windowKind(value: unknown): UsageWindow["kind"] {
  if (value === "5h") return "five-hour";
  if (value === "weekly") return "weekly";
  return "custom";
}

function errorMessage(run: CliRun, json: Record<string, unknown> | null): string {
  const detail =
    text(json?.error) ?? text(json?.response) ?? text(run.stderr) ?? text(run.stdout);
  const firstLine = detail?.split("\n")[0]?.slice(0, 300);
  if (firstLine) return firstLine;
  return `agy /usage exited with code ${run.code ?? "unknown"}.`;
}

/** Maps one `agy -p /usage --output-format json` run to a provider usage state. */
export function parseUsageRun(run: CliRun): Usage {
  if (run.missing) return { status: "not_installed" };
  let json: Record<string, unknown> | null = null;
  try {
    json = record(JSON.parse(run.stdout));
  } catch {
    json = null;
  }
  const groups = record(record(json?.command)?.data)?.groups;
  if (json?.status === "SUCCESS" && Array.isArray(groups)) {
    const windows: UsageWindow[] = [];
    for (const group of groups) {
      const g = record(group);
      const groupName = text(g?.name);
      if (!g || groupName === null || !Array.isArray(g.buckets)) continue;
      const model = shortGroupName(groupName);
      for (const bucket of g.buckets) {
        const b = record(bucket);
        const remaining = b?.remaining_fraction;
        if (!b || typeof remaining !== "number" || !Number.isFinite(remaining)) continue;
        const kind = windowKind(b.window);
        const used = Math.min(100, Math.max(0, (1 - remaining) * 100));
        windows.push({
          kind,
          model,
          label: `${model} ${kind === "five-hour" ? "5-hour" : kind === "weekly" ? "weekly" : (text(b.name) ?? "limit")}`,
          usedPercent: Math.round(used * 10) / 10,
          resetsAt: resetTime(b.reset_time),
        });
      }
    }
    if (windows.length > 0) {
      return { status: "ok", accountEmail: null, planLabel: null, windows };
    }
    return {
      status: "error",
      accountEmail: null,
      planLabel: null,
      message: "agy /usage returned no limits.",
    };
  }
  const message = errorMessage(run, json);
  if (SIGNED_OUT.test(message) || SIGNED_OUT.test(run.stderr)) {
    return { status: "unauthenticated" };
  }
  return { status: "error", accountEmail: null, planLabel: null, message };
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Finds `agy` on PATH, then in the usual install locations. */
export function resolveAgy(env: NodeJS.ProcessEnv = process.env): string | null {
  const dirs = (env.PATH ?? "").split(delimiter).filter(Boolean);
  dirs.push("/opt/homebrew/bin", "/usr/local/bin", join(homedir(), ".local", "bin"));
  for (const dir of dirs) {
    const candidate = join(dir, "agy");
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

const RUN_TIMEOUT_MS = 30_000;

export function runUsageCommand(command: string | null = resolveAgy()): Promise<CliRun> {
  if (command === null) {
    return Promise.resolve({ code: null, stdout: "", stderr: "", missing: true });
  }
  return new Promise((resolve) => {
    execFile(
      command,
      ["-p", "/usage", "--output-format", "json"],
      { timeout: RUN_TIMEOUT_MS, maxBuffer: 1024 * 1024, cwd: homedir() },
      (error, stdout, stderr) => {
        const err = error as (Error & { code?: unknown; killed?: boolean }) | null;
        if (err?.code === "ENOENT") {
          resolve({ code: null, stdout: "", stderr: "", missing: true });
          return;
        }
        const code = err === null ? 0 : typeof err.code === "number" ? err.code : null;
        resolve({
          code,
          stdout: String(stdout),
          stderr: err?.killed ? `agy /usage timed out after ${RUN_TIMEOUT_MS / 1000} s.` : String(stderr),
        });
      },
    );
  });
}

const CACHE_MS = 30_000;

/**
 * Shares one in-flight run and reuses a result for 30 s, so overlapping reads
 * do not stack. `refresh` skips the cache but still joins a run in flight.
 */
export function createUsageReader(run: () => Promise<CliRun> = () => runUsageCommand()) {
  let cached: { at: number; usage: Usage } | null = null;
  let inFlight: Promise<Usage> | null = null;
  return function read(
    options: { refresh?: boolean; now?: () => number } = {},
  ): Promise<Usage> {
    const now = options.now ?? Date.now;
    if (!options.refresh && cached && now() - cached.at < CACHE_MS) {
      return Promise.resolve(cached.usage);
    }
    inFlight ??= run()
      .then(parseUsageRun)
      .then((usage) => {
        cached = { at: now(), usage };
        return usage;
      })
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  };
}
