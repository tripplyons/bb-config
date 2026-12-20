// The board: runs, their exploration graph (goal, constraint, intent, fact,
// hint, question nodes joined by typed edges), and the cross-run lesson and
// capability-gap ledgers. Everything here is synchronous better-sqlite3 so the
// agent `configure` callback, which must be synchronous, can read it.
//
// Edge direction: `from` is upstream, `to` is downstream, for every relation.
//   spawns        goal → intent        (the intent works toward the goal)
//   derived_from  fact/hint/intent → intent or fact (the child came from it)
//   yields        intent → fact/hint/question (the intent produced it)
//   proves        fact/hint → goal
//   depends_on    intent → intent      (the downstream intent waits for it)

import { OUTLINE_RETENTION_MS, emptyOutline, outlineState, type OutlineState } from "./outline.js";
import type Database from "better-sqlite3";
import { defaultBotTitle } from "./titles.js";
import { intentTimes, type IntentTimes } from "./format.js";

export const MIGRATIONS: string[] = [
  `CREATE TABLE runs (
    id TEXT PRIMARY KEY,
    seq INTEGER NOT NULL UNIQUE,
    captain_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    origin_thread_id TEXT,
    captain_thread_id TEXT,
    environment_id TEXT,
    title TEXT NOT NULL,
    request TEXT NOT NULL,
    status TEXT NOT NULL,
    settings TEXT NOT NULL,
    todo TEXT NOT NULL DEFAULT '[]',
    summary TEXT,
    nudge_fingerprint TEXT,
    deadline_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    finished_at INTEGER
  )`,
  `CREATE INDEX runs_project ON runs(project_id, seq)`,
  `CREATE INDEX runs_captain ON runs(captain_id, seq)`,
  `CREATE UNIQUE INDEX active_task ON runs(captain_id) WHERE status = 'running'`,
  `CREATE TABLE captain_threads (
    thread_id TEXT PRIMARY KEY,
    captain_id TEXT NOT NULL
  )`,
  `CREATE TABLE nodes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    status TEXT NOT NULL,
    summary TEXT NOT NULL,
    detail TEXT,
    data TEXT NOT NULL DEFAULT '{}',
    origin TEXT NOT NULL,
    thread_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX nodes_run_kind ON nodes(run_id, kind, id)`,
  `CREATE INDEX nodes_thread ON nodes(thread_id)`,
  `CREATE TABLE edges (
    from_id INTEGER NOT NULL,
    to_id INTEGER NOT NULL,
    rel TEXT NOT NULL,
    PRIMARY KEY (from_id, to_id, rel)
  )`,
  `CREATE INDEX edges_to ON edges(to_id)`,
  `CREATE TABLE lessons (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    cue TEXT NOT NULL,
    action TEXT NOT NULL,
    dedupe_key TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE lesson_evidence (
    lesson_id INTEGER NOT NULL,
    run_id TEXT NOT NULL,
    node_id INTEGER NOT NULL,
    note TEXT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (lesson_id, node_id)
  )`,
  `CREATE TABLE lesson_usage (
    lesson_id INTEGER NOT NULL,
    thread_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    role TEXT NOT NULL,
    mode TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (lesson_id, thread_id)
  )`,
  `CREATE TABLE gaps (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    intent_id INTEGER,
    capability TEXT NOT NULL,
    capability_key TEXT NOT NULL,
    detail TEXT,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX gaps_project ON gaps(project_id, capability_key)`,
  `ALTER TABLE runs ADD COLUMN cycle INTEGER NOT NULL DEFAULT 1`,
  `ALTER TABLE runs ADD COLUMN baseline_commit TEXT`,
  `ALTER TABLE runs ADD COLUMN context TEXT`,
  `CREATE TABLE patches (
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    content BLOB NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (run_id, name)
  )`,
  `ALTER TABLE runs ADD COLUMN stats TEXT NOT NULL DEFAULT '{}'`,
  // Ranked text search over every node. The triggers keep it in step with nodes.
  `CREATE VIRTUAL TABLE nodes_fts USING fts5(summary, detail, data, tokenize = 'porter unicode61')`,
  `CREATE TRIGGER nodes_fts_insert AFTER INSERT ON nodes BEGIN
    INSERT INTO nodes_fts (rowid, summary, detail, data) VALUES (new.id, new.summary, COALESCE(new.detail, ''), new.data);
  END`,
  `CREATE TRIGGER nodes_fts_delete AFTER DELETE ON nodes BEGIN
    DELETE FROM nodes_fts WHERE rowid = old.id;
  END`,
  `CREATE TRIGGER nodes_fts_update AFTER UPDATE OF summary, detail, data ON nodes BEGIN
    DELETE FROM nodes_fts WHERE rowid = old.id;
    INSERT INTO nodes_fts (rowid, summary, detail, data) VALUES (new.id, new.summary, COALESCE(new.detail, ''), new.data);
  END`,
  `INSERT INTO nodes_fts (rowid, summary, detail, data) SELECT id, summary, COALESCE(detail, ''), data FROM nodes`,
  // Keep the first local preview's trial, settings, review and thread bindings.
  `ALTER TABLE runs RENAME COLUMN captain_id TO bot_id`,
  `ALTER TABLE runs RENAME COLUMN captain_thread_id TO bot_thread_id`,
  `ALTER TABLE captain_threads RENAME TO bot_threads`,
  `ALTER TABLE bot_threads RENAME COLUMN captain_id TO bot_id`,
  `UPDATE runs SET settings = json_remove(json_set(settings, '$.bot', json_extract(settings, '$.captain')), '$.captain')
      WHERE json_type(settings, '$.captain') IS NOT NULL`,
  `UPDATE runs SET stats = json_remove(json_set(stats,
      '$.botTurns', json_extract(stats,'$.captainTurns'), '$.botNotices', json_extract(stats,'$.captainNotices'),
      '$.botTokens', json_extract(stats,'$.captainTokens')), '$.captainTurns', '$.captainNotices', '$.captainTokens')`,
  `UPDATE nodes SET origin = 'bot' WHERE origin = 'captain'`,
  `UPDATE nodes SET data = json_set(data, '$.audience', 'bot') WHERE json_extract(data, '$.audience') = 'captain'`,
  `UPDATE lesson_usage SET role = 'bot' WHERE role = 'captain'`,
  // A grant from the earlier preview expired when its work ended.
  `UPDATE runs SET settings = json_set(settings, '$.allowCommit', json('false'))
    WHERE status <> 'running' AND json_extract(settings, '$.allowCommit') = 1`,
  `CREATE TABLE archived_bots (
    bot_id TEXT PRIMARY KEY,
    archived_at INTEGER NOT NULL
  )`,
  `CREATE TABLE outlines (bot_id TEXT PRIMARY KEY, state TEXT NOT NULL)`,
  `CREATE TABLE chat_images (bot_id TEXT, post_id INTEGER, parts TEXT NOT NULL, PRIMARY KEY(bot_id, post_id))`,
];

// ---------------------------------------------------------------- types

export type RunStatus = "running" | "complete" | "blocked" | "canceled";
export const FINISHED_RUN: readonly RunStatus[] = ["complete", "blocked", "canceled"];

/** All editing and review takes place in isolated BB-managed worktrees. */
export type WorkspaceMode = "worktree";

/** How many check intents a cycle may have. */
export type CheckMode = "review" | "once" | "thorough";

/** A provider and model for a worker or the reviewer. Null fields inherit. */
export interface Target {
  provider: string | null;
  model: string | null;
  reasoningLevel: string | null;
  serviceTier: string | null;
  sessionOptions: Record<string, string | boolean> | null;
}

/** Optional provider/model override passed by callers. */
export interface TargetInput {
  provider?: string;
  model?: string;
  reasoningLevel?: string;
  serviceTier?: string;
  sessionOptions?: Record<string, string | boolean>;
}

export interface RunSettings {
  name: string;
  instructions: string;
  bot: Target;
  permissionMode: "auto" | "accept-edits" | "full" | null;
  allowCommit: boolean;
  checkout: string;
  hostId: string;
  parallel: number;
  workspace: WorkspaceMode;
  checks: CheckMode;
  setup: string | null;
  smokeCheck: string | null;
  /** Absolute paths of files the work must use. */
  sources: string[];
  /** Absolute paths of git-ignored files that worktrees do not have. */
  inputs: string[];
  /** Worker targets; intents rotate through them in dispatch order. */
  workers: Target[];
  workersFollow: boolean;
  reviewer: Target;
  reviewerFollows: boolean;
  workerVisibility: "visible" | "hidden";
  /** Most reviewers per cycle. The goals are split among them. */
  reviewParts: number;
  /** When true, a patch reaches the checkout only after the smoke check passes on it in the worker's worktree. */
  mergeGate: boolean;
}

/** Tokens a thread used, as its provider reported them. */
export interface Usage {
  total: number;
  input: number;
  cached: number;
  output: number;
}

/** What the plugin measured about a run's bot. Intents and reviews carry their own figures. */
export interface RunStats {
  /** Turns the bot thread finished. */
  botTurns?: number;
  /** Messages the plugin sent to the bot thread. */
  botNotices?: number;
  botTokens?: Usage | null;
  /** The newest smoke check result for the checkout itself. The merge queue runs only while it passed. */
  checkoutSmoke?: { status: "passed" | "failed"; at: number } | null;
  /** Dispatch is paused until `until`, after several threads hit a provider limit close together. */
  backoff?: Backoff | null;
  /** Times dispatch was paused. */
  backoffs?: number;
  /** Intents the watchdog ended because their worker stopped moving. */
  stalls?: number;
  /** Smoke checks the merge queue ran, and the patches they let into the checkout. */
  gateChecks?: number;
  gateLanded?: number;
  /** Batches that failed the smoke check and were split to find the patch at fault. */
  gateBisects?: number;
  /** Files that concurrent intents changed at the same time, by path. */
  contended?: Record<string, Contention>;
}

/** A pause of dispatch. `level` picks the length of the next pause when the limit persists. */
export interface Backoff {
  until: number;
  level: number;
  reason: string;
}

/** How often one file was merged or left in conflict when a worktree met a moved checkout. */
export interface Contention {
  merges: number;
  conflicts: number;
  intents: number[];
}

export interface TodoItem {
  text: string;
  status: "pending" | "in_progress" | "completed";
}

export interface Run {
  id: string;
  seq: number;
  botId: string;
  projectId: string;
  originThreadId: string | null;
  botThreadId: string | null;
  environmentId: string | null;
  title: string;
  request: string;
  status: RunStatus;
  settings: RunSettings;
  todo: TodoItem[];
  summary: string | null;
  nudgeFingerprint: string | null;
  deadlineAt: number | null;
  cycle: number;
  baselineCommit: string | null;
  /** Instructions every intent's brief carries once. */
  context: string | null;
  createdAt: number;
  updatedAt: number;
  finishedAt: number | null;
  stats: RunStats;
}

export type NodeKind = "goal" | "constraint" | "intent" | "fact" | "hint" | "question" | "review" | "fix" | "message" | "post";

/** Who a worker's question is for. The bot relays a user question. */
export type Audience = "user" | "bot";

/** What a worker that ends blocked or exhausted leaves for the worker that continues it. */
export interface Handover {
  nextTask: string;
  state: string;
  decisions?: string;
  rejected?: string;
  openQuestions?: string;
}

/** Urgent hints one intent may send. Each one wakes the bot. */
export const URGENT_HINT_LIMIT = 3;
/** Messages one intent may send to other workers. */
export const MESSAGE_LIMIT = 10;

export type IntentStatus =
  | "queued"
  | "running"
  | "waiting"
  | "done"
  | "blocked"
  | "exhausted"
  | "stopped"
  | "skipped"
  // The worker finished, and the smoke check is running on its patch before the patch reaches the checkout.
  | "merging"
  // Finished, but its patch is not in the checkout yet.
  | "unmerged";
export const LIVE_INTENT: readonly IntentStatus[] = ["queued", "running", "waiting", "merging"];
/** Intent statuses included in run statistics. Skipped intents never ran. */
export const COUNTED_INTENT: readonly IntentStatus[] = ["queued", "running", "waiting", "merging", "done", "blocked", "exhausted", "stopped", "unmerged"];
export const SETTLED_INTENT: readonly IntentStatus[] = [
  "done",
  "blocked",
  "exhausted",
  "stopped",
  "skipped",
];

export type Confidence = "observed" | "inferred";
export type FactSource = "tool_output" | "external_content" | "user_input" | "inference";
export type LessonKind = "positive" | "negative" | "caution";
export type LessonStatus = "candidate" | "adopted" | "retired";
export type Rel = "spawns" | "derived_from" | "yields" | "proves" | "depends_on";

export interface BoardNode {
  id: number;
  runId: string;
  kind: NodeKind;
  status: string;
  summary: string;
  detail: string | null;
  data: Record<string, unknown>;
  origin: string;
  threadId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface Edge {
  from: number;
  to: number;
  rel: Rel;
}

export interface Lesson {
  id: number;
  projectId: string;
  kind: LessonKind;
  cue: string;
  action: string;
  status: LessonStatus;
  support: number;
  createdAt: number;
  updatedAt: number;
}

export class BoardError extends Error {}

// ---------------------------------------------------------------- helpers

/** Lowercase, drop punctuation, and collapse whitespace, for duplicate checks. */
export function normalizeText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** One line, no control characters, at most `max` characters. */
export function oneLine(text: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  const flat = text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, Math.max(0, max - 1))}…` : flat;
}

export function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n… (${text.length - max} more characters)` : text;
}

type Row = Record<string, unknown>;

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== "string") return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function toRun(row: Row): Run {
  return {
    id: String(row.id),
    seq: Number(row.seq),
    botId: String(row.bot_id),
    projectId: String(row.project_id),
    originThreadId: (row.origin_thread_id as string | null) ?? null,
    botThreadId: (row.bot_thread_id as string | null) ?? null,
    environmentId: (row.environment_id as string | null) ?? null,
    title: String(row.title),
    request: String(row.request),
    status: row.status as RunStatus,
    settings: { ...defaultRunSettings(), ...parseJson<Partial<RunSettings>>(row.settings, {}) },
    todo: parseJson<TodoItem[]>(row.todo, []),
    summary: (row.summary as string | null) ?? null,
    nudgeFingerprint: (row.nudge_fingerprint as string | null) ?? null,
    deadlineAt: (row.deadline_at as number | null) ?? null,
    cycle: Number(row.cycle ?? 1),
    baselineCommit: (row.baseline_commit as string | null) ?? null,
    context: (row.context as string | null) ?? null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    finishedAt: (row.finished_at as number | null) ?? null,
    stats: parseJson<RunStats>(row.stats, {}),
  };
}

function toNode(row: Row): BoardNode {
  return {
    id: Number(row.id),
    runId: String(row.run_id),
    kind: row.kind as NodeKind,
    status: String(row.status),
    summary: String(row.summary),
    detail: (row.detail as string | null) ?? null,
    data: parseJson<Record<string, unknown>>(row.data, {}),
    origin: String(row.origin),
    threadId: (row.thread_id as string | null) ?? null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function emptyTarget(): Target {
  return { provider: null, model: null, reasoningLevel: null, serviceTier: null, sessionOptions: null };
}

export function defaultRunSettings(): RunSettings {
  return {
    name: defaultBotTitle,
    instructions: "",
    bot: emptyTarget(),
    permissionMode: null,
    allowCommit: false,
    checkout: "",
    hostId: "",
    parallel: 3,
    workspace: "worktree",
    checks: "once",
    setup: null,
    smokeCheck: null,
    sources: [],
    inputs: [],
    workers: [emptyTarget()],
    workersFollow: true,
    reviewer: emptyTarget(),
    reviewerFollows: true,
    workerVisibility: "visible",
    reviewParts: 1,
    mergeGate: false,
  };
}

export function describeTarget(target: Target): string {
  const parts = [target.provider ?? "bot's provider", target.model ?? "default model"];
  if (target.reasoningLevel) parts.push(`reasoning ${target.reasoningLevel}`);
  return parts.join(" / ");
}

/** Words that mark a findings-only intent as a check intent when `check` is omitted. */
const CHECK_WORDS = /^\s*(verify|check|validate|audit|confirm|double-check|re-check|recheck|cross-check)\b/i;

export function isCheckIntent(
  summary: string,
  flag: boolean | undefined,
  writes?: readonly string[],
): boolean {
  if (flag !== undefined) return flag;
  if (writes?.length) return false;
  return CHECK_WORDS.test(summary);
}

/** Normalizes a repository-relative path; refuses absolute and parent paths. */
export function normalizeWritePath(path: string): string {
  const clean = path.trim().replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/\/+$/, "");
  if (!clean || clean === ".") throw new BoardError(`a writes entry is empty; name files or directories relative to the repository root`);
  if (clean.startsWith("/") || /^[a-zA-Z]:/.test(clean)) throw new BoardError(`writes entry "${path}" is absolute; use a path relative to the repository root`);
  if (clean.split("/").includes("..")) throw new BoardError(`writes entry "${path}" leaves the repository`);
  return clean;
}

/** A fact's paths in repository-relative form. A path that is not inside the repository is dropped. */
function factPaths(paths: readonly string[] | undefined): string[] {
  const out = new Set<string>();
  for (const path of paths ?? []) {
    try {
      out.add(normalizeWritePath(path));
    } catch {
      // A fact may name a path outside the repository; it does not help ranking.
    }
  }
  return [...out].slice(0, 20);
}

const STOP_WORDS = new Set(
  "the and for with that this from into are was were has have had not but its their they them then than when where which while will would should could can may must use uses used using add adds added make makes made run runs each every all any one two new out off per via also only more most some such does did done been being about after before under over between".split(" "),
);

/** The distinct words of a text that can tell one subject from another. */
function terms(text: string): string[] {
  return [...new Set(text.toLowerCase().match(/[\p{L}\p{N}_]{3,}/gu) ?? [])].filter((t) => !STOP_WORDS.has(t));
}

function overlaps(a: readonly string[], b: readonly string[]): boolean {
  const inside = (p: string, d: string) => p === d || p.startsWith(`${d}/`);
  return a.some((x) => b.some((y) => inside(x, y) || inside(y, x)));
}

// ---------------------------------------------------------------- inputs

export interface IntentSpec {
  name?: string;
  key?: string;
  summary: string;
  instructions?: string;
  parents?: number[];
  dependsOn?: Array<number | string>;
  check?: boolean;
  priority?: number;
  /** Paths, relative to the repository root, the intent may change. */
  writes?: string[];
  /**
   * Paths the intent may change at the same time as other intents that also
   * list them, such as a package manifest or a route index. They count as writes.
   */
  shares?: string[];
  /** Unmerged intents whose patches this intent merges into the checkout. */
  resolves?: number[];
  /** Blocked, exhausted, or stopped intents whose work this intent continues from their handovers. */
  continues?: number[];
  /** Optional provider/model override for this intent's worker only. */
  worker?: TargetInput;
}

/** One criterion's verdict in a review, in goal order. */
export interface ReviewCheck {
  verdict: "pass" | "fail" | "unknown";
  kind: "behavior" | "content";
  evidence: string;
  commands: Array<{ command: string; exitCode: number }>;
  sources: number[];
}

export interface ReviewSpec {
  status: "complete" | "revise";
  feedback: string;
  checks: ReviewCheck[];
}

/** A whole review: every part that one request started, and what they found together. */
export interface ReviewOutcome {
  /** The id of the review's first part, which names the review. */
  group: number;
  /** The id of its last part. Nodes after it came after the review. */
  lastId: number;
  cycle: number;
  status: "running" | "complete" | "revise" | "failed";
  parts: BoardNode[];
  /** The newest check for each goal the parts covered, by goal id. */
  checks: Map<number, ReviewCheck>;
  checkIn: number[];
}

/** What a run cost and where its time went. Token counts cover only threads whose provider reported them. */
export interface RunMeasure {
  botTurns: number;
  botNotices: number;
  botTokens: number | null;
  workerTokens: number;
  reviewerTokens: number;
  /** Intents and reviews with a token count, of those that started. */
  measured: number;
  started: number;
  medianQueued: number | null;
  medianWorked: number | null;
  medianMerge: number | null;
  /** Times the smoke check failed on a patch before it reached the checkout. */
  gateFailures: number;
  /** Times a worker's worktree was brought up to a checkout that had moved. */
  syncs: number;
  /** Smoke checks the merge queue ran, the patches they let in, and the batches it had to split. */
  gateChecks: number;
  gateLanded: number;
  gateBisects: number;
  /** Intents the watchdog ended, and times dispatch was paused for a provider limit. */
  stalls: number;
  backoffs: number;
  /** The files concurrent intents met on most often, most contended first. */
  contended: Array<{ path: string } & Contention>;
}

function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

/** The id that a review's parts share. A review from before parts is its own group. */
export function reviewGroup(review: BoardNode): number {
  return Number(review.data.group ?? review.id);
}

export interface FactSpec {
  summary: string;
  detail?: string;
  evidence: string;
  confidence: Confidence;
  source: FactSource;
  negative?: boolean;
  parents?: number[];
  /** Files or directories the fact is about, relative to the repository root. */
  paths?: string[];
}

export interface LessonSpec {
  kind: LessonKind;
  cue: string;
  action: string;
  evidence: number[];
}

export interface FactResult {
  id: number;
  merged: boolean;
}

// ---------------------------------------------------------------- board

export class Board {
  /** Called with a run's id after any write to that run or its nodes. */
  onChange: ((runId: string) => void) | null = null;

  constructor(
    private readonly db: Database.Database,
    private readonly now: () => number = () => Date.now(),
  ) {}

  outline(botId: string): OutlineState {
    const row = this.db.prepare("SELECT state FROM outlines WHERE bot_id = ?").get(botId) as { state: string } | undefined;
    return row ? outlineState.parse(JSON.parse(row.state)) : emptyOutline();
  }

  saveOutline(run: Run, state: OutlineState) {
    this.db.prepare("INSERT OR REPLACE INTO outlines (bot_id, state) VALUES (?, ?)").run(run.botId, JSON.stringify(state));
    this.onChange?.(run.id);
  }

  private changed(runId: string): void {
    this.db.prepare("UPDATE runs SET updated_at = ? WHERE id = ?").run(this.now(), runId);
    this.onChange?.(runId);
  }

  // ------------------------------------------------------------ runs

  createRun(input: {
    botId?: string;
    projectId: string;
    originThreadId: string | null;
    environmentId: string | null;
    title: string;
    request: string;
    settings: RunSettings;
    deadlineAt: number | null;
    context?: string | null;
  }): Run {
    const t = this.now();
    const seq =
      Number(
        (this.db.prepare(`SELECT COALESCE(MAX(seq), 0) AS s FROM runs`).get() as Row).s,
      ) + 1;
    const id = `r${seq}`;
    this.db
      .prepare(
        `INSERT INTO runs (id, seq, bot_id, project_id, origin_thread_id, environment_id, title, request,
           status, settings, deadline_at, context, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        seq,
        input.botId ?? `c${seq}`,
        input.projectId,
        input.originThreadId,
        input.environmentId,
        input.title,
        input.request,
        JSON.stringify(input.settings),
        input.deadlineAt,
        input.context?.trim() || null,
        t,
        t,
      );
    this.changed(id);
    return this.requireRun(id);
  }

  getRun(id: string): Run | null {
    const row = this.db.prepare(`SELECT * FROM runs WHERE id = ?`).get(id.trim().toLowerCase()) as
      | Row
      | undefined;
    return row ? toRun(row) : null;
  }

  requireRun(id: string): Run {
    const run = this.getRun(id);
    if (!run) throw new BoardError(`run ${id} does not exist`);
    return run;
  }

  listRuns(filter: { botId?: string; projectId?: string; includeFinished?: boolean; limit?: number }): Run[] {
    const where: string[] = [];
    const args: unknown[] = [];
    if (filter.botId) {
      where.push("bot_id = ?");
      args.push(filter.botId);
    }
    if (filter.projectId) {
      where.push(`project_id = ?`);
      args.push(filter.projectId);
    }
    if (!filter.includeFinished) where.push(`status = 'running'`);
    const sql = `SELECT * FROM runs ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY seq DESC LIMIT ?`;
    args.push(filter.limit ?? 50);
    return (this.db.prepare(sql).all(...args) as Row[]).map(toRun);
  }

  // Only the current thread can direct this bot's crew.
  currentRun(botId: string): Run | null {
    const row = this.db.prepare("SELECT * FROM runs WHERE bot_id = ? ORDER BY seq DESC LIMIT 1").get(botId);
    return row ? toRun(row as Row) : null;
  }

  bots(): Run[] {
    return (this.db.prepare(`SELECT * FROM runs WHERE seq IN
      (SELECT MAX(seq) FROM runs WHERE bot_thread_id IS NOT NULL GROUP BY bot_id)
      ORDER BY updated_at DESC`).all() as Row[]).map(toRun);
  }

  archivedAt(botId: string): number | null {
    const row = this.db.prepare("SELECT archived_at FROM archived_bots WHERE bot_id = ?").get(botId.trim().toLowerCase()) as Row | undefined;
    return row ? Number(row.archived_at) : null;
  }

  isArchived(botId: string): boolean {
    return this.archivedAt(botId) !== null;
  }

  archivedBots(): Map<string, number> {
    const rows = this.db.prepare("SELECT bot_id, archived_at FROM archived_bots").all() as Row[];
    return new Map(rows.map(r => [String(r.bot_id), Number(r.archived_at)]));
  }

  archiveBot(botId: string): { run: Run; archivedAt: number; changed: boolean } {
    const key = botId.trim().toLowerCase();
    const run = this.currentRun(key);
    if (!run) throw new BoardError(`bot ${botId} does not exist`);
    const existing = this.archivedAt(key);
    if (existing !== null) return { run, archivedAt: existing, changed: false };
    const at = this.now();
    this.db.prepare("INSERT INTO archived_bots (bot_id, archived_at) VALUES (?, ?)").run(key, at);
    this.onChange?.(run.id);
    return { run, archivedAt: at, changed: true };
  }

  restoreBot(botId: string): { run: Run; changed: boolean } {
    const key = botId.trim().toLowerCase();
    const run = this.currentRun(key);
    if (!run) throw new BoardError(`bot ${botId} does not exist`);
    const result = this.db.prepare("DELETE FROM archived_bots WHERE bot_id = ?").run(key);
    if (result.changes > 0) this.onChange?.(run.id);
    return { run, changed: result.changes > 0 };
  }

  // Prior decisions are context only. Never route an answer to an old job.
  earlierDecisions(run: Run): BoardNode[] {
    const rows = this.db.prepare(`SELECT n.* FROM nodes n JOIN runs r ON r.id = n.run_id
      WHERE r.bot_id = ? AND r.id <> ? AND n.kind = 'question' AND n.status = 'answered'
      AND json_extract(n.data, '$.audience') = 'user'
      AND CASE WHEN json_type(n.data, '$.answeredAt') IN ('integer', 'real')
        THEN json_extract(n.data, '$.answeredAt') ELSE n.updated_at END > ?
      ORDER BY n.updated_at, n.id`).all(run.botId, run.id, this.now() - OUTLINE_RETENTION_MS) as Row[];
    return rows.map(toNode);
  }

  // The chat outlives individual work and model changes. Page only visible
  // events, never bring worker logs, patches or facts into the conversation.
  chatPage(botId: string, before = Number.MAX_SAFE_INTEGER, size = 80, audience: "crew" | "chat" = "crew") {
    // Filter before pagination so internal activity cannot displace conversation history.
    const visible = audience === "chat"
      ? `((n.kind = 'post' AND (n.origin IN ('user', 'bot') OR
            (n.origin = 'system' AND (json_extract(n.data, '$.previousThread') IS NOT NULL OR json_extract(n.data, '$.warning') = 1))))
          OR (n.kind = 'question' AND n.origin = 'bot' AND json_extract(n.data, '$.audience') = 'user'))`
      : `(n.kind IN ('post', 'message', 'intent', 'review') OR
          (n.kind = 'question' AND json_extract(n.data, '$.audience') = 'user'))`;
    const rows = this.db.prepare(`SELECT n.* FROM nodes n JOIN runs r ON r.id = n.run_id
      WHERE r.bot_id = ? AND n.id < ? AND ${visible} ORDER BY n.id DESC LIMIT ?`).all(botId, before, size + 1) as Row[];
    const more = rows.length > size;
    const items = rows.slice(0, size).reverse().map(toNode);
    const first = more ? null : this.db.prepare(`SELECT request AS text, created_at AS at
      FROM runs WHERE bot_id = ? ORDER BY seq LIMIT 1`).get(botId) as { text: string; at: number } | undefined;
    return { items, first: first ?? null, before: more ? items[0]!.id : null };
  }

  // Keep attachments out of board nodes, prompts and recurring room refreshes.
  // Post zero is the first request, which lives on the run instead of a node.
  saveChatImages(botId: string, postId: number, parts: unknown[]) {
    this.db.prepare("INSERT INTO chat_images VALUES (?, ?, ?)").run(botId, postId, JSON.stringify(parts));
  }

  chatImages(botId: string, postId: number) {
    const row = this.db.prepare("SELECT parts FROM chat_images WHERE bot_id = ? AND post_id = ?")
      .get(botId, postId) as { parts: string } | undefined;
    return row && JSON.parse(row.parts) as unknown;
  }

  firstRun(botId: string) {
    const row = this.db.prepare("SELECT id FROM runs WHERE bot_id = ? ORDER BY seq LIMIT 1").get(botId) as { id: string };
    return this.requireRun(row.id);
  }

  chatPost(botId: string, id: number): BoardNode {
    const post = this.requireNode(id, undefined, "post");
    if (this.requireRun(post.runId).botId !== botId) throw new BoardError("That message belongs to another bot.");
    return post;
  }

  // Progress posts do not consume a request. A completed assistant reply
  // closes the window so a later notification cannot restart previous work.
  pendingMessages(runId: string): BoardNode[] {
    return (this.db.prepare(`SELECT * FROM nodes WHERE run_id = ? AND kind = 'post'
      AND origin = 'user' AND json_extract(data, '$.followUp') = 1
      AND id > COALESCE((SELECT MAX(id) FROM nodes WHERE run_id = ? AND kind = 'post'
        AND origin = 'bot' AND json_extract(data, '$.final') = 1), 0)
      ORDER BY id`).all(runId, runId) as Row[]).map(toNode);
  }

  lastChatMessage(botId: string): BoardNode | null {
    const row = this.db.prepare(`SELECT n.* FROM nodes n JOIN runs r ON r.id = n.run_id
      WHERE r.bot_id = ? AND n.kind = 'post' AND n.origin IN ('user', 'bot') ORDER BY n.id DESC LIMIT 1`).get(botId);
    return row ? toNode(row as Row) : null;
  }

  botForThread(threadId: string): string | null {
    const row = this.db.prepare("SELECT bot_id FROM bot_threads WHERE thread_id = ?").get(threadId) as Row | undefined;
    return row ? String(row.bot_id) : null;
  }

  runForBot(threadId: string): Run | null {
    const id = this.botForThread(threadId);
    const run = id && this.currentRun(id);
    return run && run.botThreadId === threadId ? run : null;
  }

  // Only remove a reservation before it has launched a thread.
  discardLaunch(runId: string): void {
    this.db.prepare("DELETE FROM runs WHERE id = ? AND bot_thread_id IS NULL").run(runId);
    this.changed(runId);
  }

  updateRun(
    id: string,
    patch: Partial<
      Pick<
        Run,
        "botThreadId" | "status" | "todo" | "summary" | "nudgeFingerprint" | "finishedAt" | "settings" | "environmentId" | "cycle" | "baselineCommit" | "context" | "stats"
      >
    >,
  ): Run {
    if (patch.status && patch.status !== "running") {
      patch = { ...patch, settings: { ...(patch.settings ?? this.requireRun(id).settings), allowCommit: false } };
    }
    const sets: string[] = [];
    const args: unknown[] = [];
    const map: Record<string, [string, (v: unknown) => unknown]> = {
      botThreadId: ["bot_thread_id", (v) => v],
      status: ["status", (v) => v],
      todo: ["todo", (v) => JSON.stringify(v)],
      environmentId: ["environment_id", (v) => v],
      cycle: ["cycle", (v) => v],
      baselineCommit: ["baseline_commit", (v) => v],
      context: ["context", (v) => v],
      summary: ["summary", (v) => v],
      nudgeFingerprint: ["nudge_fingerprint", (v) => v],
      finishedAt: ["finished_at", (v) => v],
      settings: ["settings", (v) => JSON.stringify(v)],
      stats: ["stats", (v) => JSON.stringify(v)],
    };
    for (const [key, value] of Object.entries(patch)) {
      const entry = map[key];
      if (!entry || value === undefined) continue;
      sets.push(`${entry[0]} = ?`);
      args.push(entry[1](value));
    }
    // Match getRun, which accepts "R3" or " r3 ".
    const key = id.trim().toLowerCase();
    sets.push(`updated_at = ?`);
    args.push(this.now(), key);
    this.db.prepare(`UPDATE runs SET ${sets.join(", ")} WHERE id = ?`).run(...args);
    const run = this.requireRun(key);
    if (patch.botThreadId) {
      this.db.prepare("INSERT OR IGNORE INTO bot_threads (thread_id, bot_id) VALUES (?, ?)")
        .run(patch.botThreadId, run.botId);
    }
    this.changed(key);
    return run;
  }

  /**
   * Refuses work that would reopen a run the user canceled. Only the user
   * reopens a canceled run; a bot or reviewer that is still mid-turn when
   * the cancel lands must not bring it back.
   */
  assertReopenable(runId: string, origin: string): Run {
    const run = this.requireRun(runId);
    if (this.currentRun(run.botId)?.id !== run.id) throw new BoardError("This record is read-only. Open the current bot.");
    if (this.isArchived(run.botId)) throw new BoardError("This bot is archived. Restore it before continuing.");
    if (run.status === "canceled" && origin !== "user") {
      throw new BoardError(`run ${runId} was canceled by the user. Stop planning and end your turn.`);
    }
    return run;
  }

  /** Reopens a finished run. Used when the user adds a goal or work. */
  reopen(runId: string, origin: string): Run {
    const run = this.assertReopenable(runId, origin);
    if (run.status === "running") return run;
    return this.updateRun(runId, { status: "running", finishedAt: null, settings: { ...run.settings, allowCommit: false } });
  }

  // ------------------------------------------------------------ nodes

  addNode(input: {
    runId: string;
    kind: NodeKind;
    status: string;
    summary: string;
    detail?: string | null;
    data?: Record<string, unknown>;
    origin: string;
    threadId?: string | null;
    parents?: Array<{ id: number; rel: Rel }>;
  }): BoardNode {
    const t = this.now();
    const info = this.db
      .prepare(
        `INSERT INTO nodes (run_id, kind, status, summary, detail, data, origin, thread_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.runId,
        input.kind,
        input.status,
        input.summary,
        input.detail ?? null,
        JSON.stringify(input.data ?? {}),
        input.origin,
        input.threadId ?? null,
        t,
        t,
      );
    const id = Number(info.lastInsertRowid);
    for (const parent of input.parents ?? []) this.addEdge(parent.id, id, parent.rel);
    this.changed(input.runId);
    return this.requireNode(id);
  }

  getNode(id: number): BoardNode | null {
    const row = this.db.prepare(`SELECT * FROM nodes WHERE id = ?`).get(id) as Row | undefined;
    return row ? toNode(row) : null;
  }

  requireNode(id: number, runId?: string, kind?: NodeKind): BoardNode {
    const node = this.getNode(id);
    if (!node || (runId && node.runId !== runId)) {
      throw new BoardError(`node #${id} does not exist${runId ? ` in run ${runId}` : ""}`);
    }
    if (kind && node.kind !== kind) {
      throw new BoardError(`node #${id} is a ${node.kind}, not a ${kind}`);
    }
    return node;
  }

  updateNode(
    id: number,
    patch: { status?: string; summary?: string; detail?: string | null; data?: Record<string, unknown>; threadId?: string | null },
  ): BoardNode {
    const current = this.requireNode(id);
    const data = patch.data ? { ...current.data, ...patch.data } : current.data;
    this.db
      .prepare(
        `UPDATE nodes SET status = ?, summary = ?, detail = ?, data = ?, thread_id = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        patch.status ?? current.status,
        patch.summary ?? current.summary,
        patch.detail === undefined ? current.detail : patch.detail,
        JSON.stringify(data),
        patch.threadId === undefined ? current.threadId : patch.threadId,
        this.now(),
        id,
      );
    this.changed(current.runId);
    return this.requireNode(id);
  }

  listNodes(
    runId: string,
    kind: NodeKind,
    opts: { statuses?: readonly string[]; order?: "asc" | "desc"; limit?: number; beforeId?: number } = {},
  ): BoardNode[] {
    const where = [`run_id = ?`, `kind = ?`];
    const args: unknown[] = [runId, kind];
    if (opts.statuses?.length) {
      where.push(`status IN (${opts.statuses.map(() => "?").join(",")})`);
      args.push(...opts.statuses);
    }
    if (opts.beforeId) {
      where.push(`id < ?`);
      args.push(opts.beforeId);
    }
    let sql = `SELECT * FROM nodes WHERE ${where.join(" AND ")} ORDER BY id ${opts.order === "desc" ? "DESC" : "ASC"}`;
    if (opts.limit) {
      sql += ` LIMIT ?`;
      args.push(opts.limit);
    }
    return (this.db.prepare(sql).all(...args) as Row[]).map(toNode);
  }

  countNodes(runId: string, kind: NodeKind, statuses?: readonly string[]): number {
    const where = [`run_id = ?`, `kind = ?`];
    const args: unknown[] = [runId, kind];
    if (statuses?.length) {
      where.push(`status IN (${statuses.map(() => "?").join(",")})`);
      args.push(...statuses);
    }
    return Number(
      (this.db.prepare(`SELECT COUNT(*) AS n FROM nodes WHERE ${where.join(" AND ")}`).get(...args) as Row).n,
    );
  }

  imageWorkerIds(post: BoardNode): string[] {
    // Look up only referenced threads through nodes_thread, including earlier runs.
    const ids = new Set(Array.from(post.summary.matchAll(/\/thread-storage\/(thr_[\w-]+)\//g), match => match[1]!));
    if (!ids.size) return [];
    const owner = this.db.prepare(`SELECT n.data FROM nodes n
      JOIN runs worker ON worker.id = n.run_id
      JOIN runs posting ON posting.id = ? AND posting.bot_id = worker.bot_id
      WHERE n.thread_id = ? AND n.kind = 'intent' AND worker.seq <= posting.seq`);
    return [...ids].filter(id => {
      const row = owner.get(post.runId, id) as Row | undefined;
      return row && parseJson<Record<string, unknown>>(row.data, {}).begun === true;
    });
  }

  intentForThread(threadId: string): BoardNode | null {
    const row = this.db
      .prepare(`SELECT * FROM nodes WHERE kind = 'intent' AND thread_id = ? ORDER BY id DESC LIMIT 1`)
      .get(threadId) as Row | undefined;
    return row ? toNode(row) : null;
  }

  addEdge(from: number, to: number, rel: Rel): void {
    this.db.prepare(`INSERT OR IGNORE INTO edges (from_id, to_id, rel) VALUES (?, ?, ?)`).run(from, to, rel);
  }

  parents(id: number): Edge[] {
    return (this.db.prepare(`SELECT * FROM edges WHERE to_id = ? ORDER BY from_id`).all(id) as Row[]).map((r) => ({
      from: Number(r.from_id),
      to: Number(r.to_id),
      rel: r.rel as Rel,
    }));
  }

  children(id: number): Edge[] {
    return (this.db.prepare(`SELECT * FROM edges WHERE from_id = ? ORDER BY to_id`).all(id) as Row[]).map((r) => ({
      from: Number(r.from_id),
      to: Number(r.to_id),
      rel: r.rel as Rel,
    }));
  }

  /**
   * Finds a run's nodes by text, best match first. Words are matched by stem
   * and prefix and ranked with BM25, with the summary weighted highest. A
   * query that matches no word falls back to a substring match.
   */
  search(runId: string, query: string, limit: number): BoardNode[] {
    const terms = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])].slice(0, 24);
    if (terms.length) {
      try {
        const match = terms.map((t) => (t.length >= 3 ? `"${t}"*` : `"${t}"`)).join(" OR ");
        const rows = this.db
          .prepare(
            `SELECT n.* FROM nodes_fts JOIN nodes n ON n.id = nodes_fts.rowid
             WHERE nodes_fts MATCH ? AND n.run_id = ?
             ORDER BY bm25(nodes_fts, 8.0, 3.0, 1.0), n.id DESC LIMIT ?`,
          )
          .all(match, runId, limit) as Row[];
        if (rows.length) return rows.map(toNode);
      } catch {
        // A database without the index still answers through the scan below.
      }
    }
    const like = `%${query.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
    return (
      this.db
        .prepare(
          `SELECT * FROM nodes WHERE run_id = ? AND (summary LIKE ? ESCAPE '\\' OR detail LIKE ? ESCAPE '\\' OR data LIKE ? ESCAPE '\\')
           ORDER BY id DESC LIMIT ?`,
        )
        .all(runId, like, like, like, limit) as Row[]
    ).map(toNode);
  }

  // ------------------------------------------------------------ goals and constraints

  addGoals(runId: string, texts: string[], origin: string): BoardNode[] {
    this.assertReopenable(runId, origin);
    const existing = new Set(this.listNodes(runId, "goal").map((g) => normalizeText(g.summary)));
    const added: BoardNode[] = [];
    for (const raw of texts) {
      const text = raw.trim();
      if (!text) continue;
      const key = normalizeText(text);
      if (existing.has(key)) continue;
      existing.add(key);
      added.push(this.addNode({ runId, kind: "goal", status: "open", summary: text, origin }));
    }
    if (added.length) this.reopen(runId, origin);
    return added;
  }

  reopenGoal(runId: string, goalId: number, reason: string, origin: string): BoardNode {
    this.requireNode(goalId, runId, "goal");
    this.assertReopenable(runId, origin);
    this.db.prepare(`DELETE FROM edges WHERE to_id = ? AND rel = 'proves'`).run(goalId);
    this.reopen(runId, origin);
    return this.updateNode(goalId, { status: "open", data: { proof: null, reopened: { reason, origin, at: this.now() } } });
  }

  addConstraints(runId: string, items: Array<{ type: "allow" | "deny"; text: string }>, origin: string): BoardNode[] {
    const existing = new Set(
      this.listNodes(runId, "constraint", { statuses: ["active"] }).map(
        (c) => `${String(c.data.type)}:${normalizeText(c.summary)}`,
      ),
    );
    const added: BoardNode[] = [];
    for (const item of items) {
      const text = item.text.trim();
      if (!text) continue;
      const key = `${item.type}:${normalizeText(text)}`;
      if (existing.has(key)) continue;
      existing.add(key);
      added.push(
        this.addNode({ runId, kind: "constraint", status: "active", summary: text, data: { type: item.type }, origin }),
      );
    }
    return added;
  }

  removeConstraint(runId: string, id: number): BoardNode {
    this.requireNode(id, runId, "constraint");
    return this.updateNode(id, { status: "removed" });
  }

  /**
   * Marks a goal met. Evidence must be observed facts from this run whose
   * source is a tool the agent ran or the user, or active guidance hints from
   * the user (`fromUser`). An inferred fact, external content, or a non-user
   * hint cannot close a goal.
   */
  proveGoal(runId: string, goalId: number, evidenceIds: number[], reason: string, origin: string): BoardNode {
    const goal = this.requireNode(goalId, runId, "goal");
    if (goal.status === "met") throw new BoardError(`goal #${goalId} is already met`);
    if (!reason.trim()) throw new BoardError(`give the reason the evidence satisfies goal #${goalId}`);
    if (evidenceIds.length === 0) throw new BoardError(`cite at least one fact or user hint as evidence`);
    for (const id of evidenceIds) {
      const node = this.getNode(id);
      if (!node || node.runId !== runId) {
        throw new BoardError(`evidence #${id} is not a node of run ${runId}`);
      }
      if (node.kind === "hint") {
        if (node.origin !== "user") {
          throw new BoardError(
            `hint #${id} is not from the user. Only observed tool_output/user_input facts or user guidance hints (fromUser) can prove a goal.`,
          );
        }
        if (node.status !== "active") throw new BoardError(`hint #${id} is not active`);
        continue;
      }
      if (node.kind !== "fact") {
        throw new BoardError(`evidence #${id} is a ${node.kind}, not a fact or user hint of run ${runId}`);
      }
      if (node.status !== "active") throw new BoardError(`fact #${id} was retracted`);
      if (node.data.confidence !== "observed") {
        throw new BoardError(
          `fact #${id} is inferred. Goal #${goalId} stays open. Prove it with an observed fact, or dispatch an intent that observes the result directly.`,
        );
      }
      if (node.data.source !== "tool_output" && node.data.source !== "user_input") {
        throw new BoardError(
          `fact #${id} has source ${String(node.data.source)}. Only tool_output or user_input facts can prove a goal, because external content and inference can be wrong or planted.`,
        );
      }
    }
    for (const id of evidenceIds) this.addEdge(id, goalId, "proves");
    return this.updateNode(goalId, {
      status: "met",
      data: { proof: { evidence: evidenceIds, reason: reason.trim(), origin, at: this.now() } },
    });
  }

  // ------------------------------------------------------------ intents

  /** Every intent that `id` depends on, directly or through other intents. */
  private ancestors(id: number): Set<number> {
    const seen = new Set<number>();
    const stack = [id];
    while (stack.length) {
      const node = this.getNode(stack.pop()!);
      for (const dep of (node?.data.dependsOn as number[] | undefined) ?? []) {
        if (!seen.has(dep)) {
          seen.add(dep);
          stack.push(dep);
        }
      }
    }
    return seen;
  }

  /**
   * Queues new intents. Refuses an intent that repeats a live one, one whose
   * writes overlap a live intent it does not depend on, more check intents
   * than the run's check mode allows, and anything past the deadline.
   * `dependsOn` names an existing intent by id or an intent in the same batch
   * by its `key`.
   */
  addIntents(runId: string, specs: IntentSpec[], origin: string): BoardNode[] {
    const run = this.assertReopenable(runId, origin);
    if (specs.length === 0) throw new BoardError(`give at least one intent`);
    if (run.deadlineAt !== null && this.now() > run.deadlineAt) {
      throw new BoardError(`the run's deadline has passed. Verify what exists and finish the run.`);
    }
    if (this.liveReview(runId)) throw new BoardError(`a review is in progress; wait for its result before you dispatch`);
    const live = this.listNodes(runId, "intent", { statuses: [...LIVE_INTENT, "unmerged"] });
    const liveKeys = new Map(live.filter((n) => n.status !== "unmerged").map((n) => [normalizeText(n.summary), n.id]));
    const batchKeys = new Set<string>();
    for (const spec of specs) {
      const key = normalizeText(spec.summary);
      if (!key) throw new BoardError(`an intent summary is empty`);
      const dup = liveKeys.get(key);
      if (dup !== undefined) throw new BoardError(`intent "${oneLine(spec.summary, 80)}" repeats live intent #${dup}`);
      if (batchKeys.has(key)) throw new BoardError(`intent "${oneLine(spec.summary, 80)}" appears twice in this call`);
      batchKeys.add(key);
    }
    const checks = specs.filter((s) => isCheckIntent(s.summary, s.check, s.writes)).length;
    if (checks) {
      if (run.settings.checks === "review") {
        throw new BoardError(`this run's check mode is "review": the reviewer is the only check. Dispatch work, not check intents (findings-only summaries starting with Verify, Check, Validate, or Audit count as checks unless check: false).`);
      }
      if (run.settings.checks === "once") {
        const thisCycle = this.listNodes(runId, "intent").filter(
          (i) => i.status !== "skipped" && Number(i.data.cycle ?? 1) === run.cycle && i.data.check,
        ).length;
        if (thisCycle + checks > 1) {
          throw new BoardError(`this run allows one check intent per cycle and cycle ${run.cycle} ${thisCycle ? "already has one" : "would get " + checks}. Make one check intent depend on all the work it checks; the reviewer checks every goal anyway.`);
        }
      }
    }
    const goals = this.listNodes(runId, "goal", { statuses: ["open"] });
    const workerCount = Math.max(1, run.settings.workers.length);
    let rotation = this.countNodes(runId, "intent");
    const keyToId = new Map<string, number>();
    const added: BoardNode[] = [];
    const tx = this.db.transaction(() => {
      for (const spec of specs) {
        for (const parent of spec.parents ?? []) {
          const node = this.getNode(parent);
          if (!node || node.runId !== runId) throw new BoardError(`parent #${parent} is not a node of run ${runId}`);
        }
        const dependsOn: number[] = [];
        for (const dep of spec.dependsOn ?? []) {
          const id = typeof dep === "number" ? dep : keyToId.get(dep) ?? Number.NaN;
          if (!Number.isInteger(id)) {
            throw new BoardError(`dependsOn "${String(dep)}" is not an intent id or the key of an earlier intent in this call`);
          }
          const depNode = this.requireNode(id, runId, "intent");
          if (["blocked", "exhausted", "stopped", "skipped"].includes(depNode.status)) {
            throw new BoardError(`intent #${id} ended as ${depNode.status}, so nothing can depend on it`);
          }
          dependsOn.push(id);
        }
        const resolves: number[] = [];
        const shares = [...new Set((spec.shares ?? []).map(normalizeWritePath))];
        const writes = new Set([...(spec.writes ?? []).map(normalizeWritePath), ...shares]);
        for (const id of spec.resolves ?? []) {
          const target = this.requireNode(id, runId, "intent");
          const partial = ["exhausted", "blocked", "stopped"].includes(target.status) && Boolean(target.data.patch);
          if (target.status !== "unmerged" && !partial) {
            throw new BoardError(`intent #${id} is ${target.status} without a saved patch; resolves takes unmerged intents, or exhausted, blocked, or stopped intents that left partial work`);
          }
          for (const f of (target.data.files as string[] | undefined) ?? []) writes.add(f);
          resolves.push(id);
        }
        const continues: number[] = [];
        for (const id of spec.continues ?? []) {
          const target = this.requireNode(id, runId, "intent");
          if (!["exhausted", "blocked", "stopped"].includes(target.status)) {
            throw new BoardError(`intent #${id} is ${target.status}; continues takes blocked, exhausted, or stopped intents`);
          }
          if (continues.includes(id)) continue;
          continues.push(id);
          // Saved partial work comes along, the way resolves applies it.
          if (target.data.patch && !resolves.includes(id)) {
            for (const f of (target.data.files as string[] | undefined) ?? []) writes.add(f);
            resolves.push(id);
          }
        }
        const writeList = [...writes];
        // Concurrent intents that can touch the same paths would conflict at integration.
        const mine = new Set(dependsOn.flatMap((d) => [d, ...this.ancestors(d)]));
        for (const other of [...live, ...added]) {
          if (mine.has(other.id) || resolves.includes(other.id)) continue;
          const theirs = (other.data.writes as string[] | undefined) ?? [];
          // Two intents may meet on a path only when both list it under shares.
          const theirShares = (other.data.shares as string[] | undefined) ?? [];
          const myOwn = writeList.filter((w) => !shares.includes(w));
          const theirOwn = theirs.filter((w) => !theirShares.includes(w));
          if (overlaps(myOwn, theirs) || overlaps(writeList, theirOwn)) {
            throw new BoardError(
              `intent "${oneLine(spec.summary, 60)}" may write the same paths as #${other.id} (${theirs.join(", ")}). Keep the writes of concurrent intents disjoint, add dependsOn: [${other.id}], or list a file both must change under shares in both intents.`,
            );
          }
        }
        const explicitGoals = (spec.parents ?? []).filter((p) => this.getNode(p)?.kind === "goal");
        const parents: Array<{ id: number; rel: Rel }> = [
          ...(spec.parents ?? [])
            .filter((p) => !explicitGoals.includes(p))
            .map((id) => ({ id, rel: "derived_from" as Rel })),
          ...(explicitGoals.length ? explicitGoals : goals.map((g) => g.id)).map((id) => ({ id, rel: "spawns" as Rel })),
          ...dependsOn.map((id) => ({ id, rel: "depends_on" as Rel })),
          ...[...new Set([...resolves, ...continues])]
            .filter((id) => !(spec.parents ?? []).includes(id))
            .map((id) => ({ id, rel: "derived_from" as Rel })),
        ];
        const workerTarget =
          spec.worker &&
          (spec.worker.provider ||
            spec.worker.model ||
            spec.worker.reasoningLevel ||
            spec.worker.serviceTier ||
            (spec.worker.sessionOptions && Object.keys(spec.worker.sessionOptions).length > 0))
            ? spec.worker
            : null;
        const node = this.addNode({
          runId,
          kind: "intent",
          status: "queued",
          summary: spec.summary.trim(),
          detail: spec.instructions?.trim() || null,
          data: {
            dependsOn,
            ...(spec.name ? { name: spec.name } : {}),
            check: isCheckIntent(spec.summary, spec.check, spec.writes),
            priority: spec.priority ?? 5,
            attempts: 0,
            cycle: run.cycle,
            writes: writeList,
            shares,
            resolves,
            continues,
            target: rotation % workerCount,
            ...(workerTarget ? { workerTarget } : {}),
          },
          origin,
          parents,
        });
        rotation += 1;
        if (spec.key) keyToId.set(spec.key, node.id);
        added.push(node);
      }
    });
    tx();
    this.reopen(runId, origin);
    return added;
  }

  /**
   * Returns the queued intents that can start now, in start order, after
   * marking as skipped every queued intent whose dependency settled without
   * finishing. `slots` is how many more workers may run.
   */
  readyIntents(runId: string): { ready: BoardNode[]; skipped: BoardNode[]; slots: number } {
    const run = this.requireRun(runId);
    const skipped: BoardNode[] = [];
    let changed = true;
    while (changed) {
      changed = false;
      for (const intent of this.listNodes(runId, "intent", { statuses: ["queued"] })) {
        const deps = (intent.data.dependsOn as number[] | undefined) ?? [];
        const failed = deps.find((d) => {
          const s = this.getNode(d)?.status;
          return s === "blocked" || s === "exhausted" || s === "stopped" || s === "skipped";
        });
        if (failed !== undefined) {
          skipped.push(
            this.updateNode(intent.id, {
              status: "skipped",
              data: { error: `dependency #${failed} did not finish (${this.getNode(failed)?.status})` },
            }),
          );
          changed = true;
        }
      }
    }
    // Waiting workers can resume on an answer and a failed check returns to its worker.
    const running = this.countNodes(runId, "intent", ["running", "waiting", "merging"]);
    const slots = run.status === "running" && !this.liveReview(runId) ? Math.max(0, run.settings.parallel - running) : 0;
    const ready = this.listNodes(runId, "intent", { statuses: ["queued"] })
      .filter((intent) =>
        ((intent.data.dependsOn as number[] | undefined) ?? []).every((d) => this.getNode(d)?.status === "done"),
      )
      .sort((a, b) => Number(b.data.priority ?? 5) - Number(a.data.priority ?? 5) || a.id - b.id);
    return { ready: ready.slice(0, slots), skipped, slots };
  }

  markIntentStarted(intentId: number, threadId: string): BoardNode {
    const intent = this.requireNode(intentId, undefined, "intent");
    return this.updateNode(intentId, {
      status: "running",
      threadId,
      data: {
        startedAt: this.now(),
        ...(typeof intent.data.firstStartedAt === "number" ? {} : { firstStartedAt: this.now() }),
        attempts: Number(intent.data.attempts ?? 0) + 1,
      },
    });
  }

  /** Records what the plugin measured about an intent or a review, such as its thread's token use. */
  recordUsage(nodeId: number, usage: Usage): BoardNode {
    return this.updateNode(nodeId, { data: { usage } });
  }

  finishIntent(
    intentId: number,
    report: {
      status: "done" | "blocked" | "exhausted" | "stopped" | "unmerged";
      summary: string;
      output?: string;
      origin: string;
      error?: string;
      extra?: Record<string, unknown>;
      /** True when the bot already knows, or will hear another way. */
      quiet?: boolean;
    },
  ): BoardNode {
    const intent = this.requireNode(intentId, undefined, "intent");
    if (SETTLED_INTENT.includes(intent.status as IntentStatus)) {
      throw new BoardError(`intent #${intentId} already finished as ${intent.status}`);
    }
    if (intent.status === "unmerged" && report.status !== "stopped") {
      throw new BoardError(`intent #${intentId} already finished and waits for integration`);
    }
    if (intent.data.questionId) {
      const pending = this.getNode(Number(intent.data.questionId));
      if (pending?.status === "open") this.updateNode(pending.id, { status: "dismissed", data: { closed: "Assignment ended" } });
    }
    for (const offer of this.listNodes(intent.runId, "message", { statuses: ["offered"] })) {
      if (offer.data.fromIntent === intent.id || offer.data.toIntent === intent.id) this.updateNode(offer.id, { status: "expired" });
    }
    return this.updateNode(intentId, {
      status: report.status,
      data: {
        ...(report.summary.trim() || !intent.data.report ? { report: report.summary.trim() } : {}),
        ...(report.output ? { output: report.output } : {}),
        finishedAt: this.now(),
        finishedBy: report.origin,
        ...(report.error ? { error: report.error } : {}),
        // The bot is told of every ending it did not cause.
        noticeAt: report.quiet || report.origin === "bot" ? null : this.now(),
        ...report.extra,
      },
    });
  }

  /**
   * Records a worker's report and holds the intent while the smoke check
   * runs on its patch. The intent then becomes unmerged and done, or goes
   * back to running when the check fails.
   */
  markMerging(intentId: number, report: { summary: string; output?: string; origin: string; extra?: Record<string, unknown> }): BoardNode {
    const intent = this.requireNode(intentId, undefined, "intent");
    if (intent.status !== "running") throw new BoardError(`intent #${intentId} is ${intent.status}, not running`);
    return this.updateNode(intentId, {
      status: "merging",
      data: {
        report: report.summary.trim(),
        ...(report.output ? { output: report.output } : {}),
        mergingAt: this.now(),
        finishedBy: report.origin,
        ...report.extra,
      },
    });
  }

  /** Gives a merging intent back to its worker, whose patch failed the smoke check. */
  reopenIntent(intentId: number, data: Record<string, unknown> = {}): BoardNode {
    const intent = this.requireNode(intentId, undefined, "intent");
    if (intent.status !== "merging") throw new BoardError(`intent #${intentId} is ${intent.status}, not merging`);
    return this.updateNode(intentId, { status: "running", data: { retries: 0, backgroundRetries: 0, mergingAt: null, ...data } });
  }

  /** Moves an unmerged intent to done once its patch is in the checkout. */
  markIntegrated(intentId: number, extra: Record<string, unknown> = {}): BoardNode {
    const intent = this.requireNode(intentId, undefined, "intent");
    if (intent.status !== "unmerged") throw new BoardError(`intent #${intentId} is ${intent.status}, not unmerged`);
    return this.updateNode(intentId, { status: "done", data: { integrated: true, integratedAt: this.now(), integrationError: null, ...extra } });
  }

  /** Intents and reviews whose outcome the bot has not been told yet, oldest first. */
  pendingNotices(runId: string): BoardNode[] {
    return [...this.listNodes(runId, "intent"), ...this.listNodes(runId, "review")]
      .filter((n) => typeof n.data.noticeAt === "number")
      .sort((a, b) => Number(a.data.noticeAt) - Number(b.data.noticeAt) || a.id - b.id);
  }

  measure(runId: string): RunMeasure {
    const run = this.requireRun(runId);
    const intents = this.listNodes(runId, "intent").filter((i) => typeof i.data.startedAt === "number");
    const reviews = this.listNodes(runId, "review").filter((r) => r.threadId);
    const tokens = (nodes: BoardNode[]) => nodes.reduce((sum, n) => sum + Number((n.data.usage as Usage | undefined)?.total ?? 0), 0);
    const times = intents.map(intentTimes);
    const pick = (key: keyof IntentTimes) => median(times.map((t) => t[key]).filter((v): v is number => v !== null));
    return {
      botTurns: run.stats.botTurns ?? 0,
      botNotices: run.stats.botNotices ?? 0,
      botTokens: run.stats.botTokens?.total ?? null,
      workerTokens: tokens(intents),
      reviewerTokens: tokens(reviews),
      measured: [...intents, ...reviews].filter((n) => n.data.usage).length,
      started: intents.length + reviews.length,
      medianQueued: pick("queued"),
      medianWorked: pick("worked"),
      medianMerge: pick("merge"),
      gateFailures: intents.reduce((sum, i) => sum + Number(i.data.gateFailures ?? 0), 0),
      syncs: intents.reduce((sum, i) => sum + Number(i.data.syncs ?? 0), 0),
      gateChecks: run.stats.gateChecks ?? 0,
      gateLanded: run.stats.gateLanded ?? 0,
      gateBisects: run.stats.gateBisects ?? 0,
      stalls: run.stats.stalls ?? 0,
      backoffs: run.stats.backoffs ?? 0,
      contended: Object.entries(run.stats.contended ?? {})
        .map(([path, c]) => ({ path, ...c }))
        .sort((a, b) => b.conflicts - a.conflicts || b.merges - a.merges || a.path.localeCompare(b.path)),
    };
  }

  /**
   * Records that an intent's changes met other work in these files when its
   * worktree was brought up to the checkout: merged without help, or left in
   * conflict for the worker.
   */
  noteContention(runId: string, intentId: number, files: readonly string[], kind: "merges" | "conflicts"): void {
    if (!files.length) return;
    const stats = this.requireRun(runId).stats;
    const contended = { ...(stats.contended ?? {}) };
    for (const path of files) {
      const entry = contended[path] ?? { merges: 0, conflicts: 0, intents: [] };
      contended[path] = {
        ...entry,
        [kind]: entry[kind] + 1,
        intents: entry.intents.includes(intentId) ? entry.intents : [...entry.intents, intentId].slice(-12),
      };
    }
    // The ledger keeps the most contended paths, so one wide refactor cannot grow it without limit.
    const kept = Object.entries(contended)
      .sort(([, a], [, b]) => b.conflicts + b.merges - (a.conflicts + a.merges))
      .slice(0, 60);
    this.updateRun(runId, { stats: { ...stats, contended: Object.fromEntries(kept) } });
  }

  /** Adds to a run's counters, or replaces its recorded bot usage. */
  bumpStats(
    runId: string,
    patch: {
      botTurns?: number;
      botNotices?: number;
      botTokens?: Usage | null;
      checkoutSmoke?: RunStats["checkoutSmoke"];
      /** A pause to record, or null to end the current one. */
      backoff?: Backoff | null;
      backoffs?: number;
      stalls?: number;
      gateChecks?: number;
      gateLanded?: number;
      gateBisects?: number;
    },
  ): Run {
    const stats = this.requireRun(runId).stats;
    return this.updateRun(runId, {
      stats: {
        ...stats,
        ...(patch.botTurns ? { botTurns: (stats.botTurns ?? 0) + patch.botTurns } : {}),
        ...(patch.botNotices ? { botNotices: (stats.botNotices ?? 0) + patch.botNotices } : {}),
        ...(patch.botTokens ? { botTokens: patch.botTokens } : {}),
        ...(patch.checkoutSmoke !== undefined ? { checkoutSmoke: patch.checkoutSmoke } : {}),
        ...(patch.backoff !== undefined ? { backoff: patch.backoff } : {}),
        ...(patch.backoffs ? { backoffs: (stats.backoffs ?? 0) + patch.backoffs } : {}),
        ...(patch.stalls ? { stalls: (stats.stalls ?? 0) + patch.stalls } : {}),
        ...(patch.gateChecks ? { gateChecks: (stats.gateChecks ?? 0) + patch.gateChecks } : {}),
        ...(patch.gateLanded ? { gateLanded: (stats.gateLanded ?? 0) + patch.gateLanded } : {}),
        ...(patch.gateBisects ? { gateBisects: (stats.gateBisects ?? 0) + patch.gateBisects } : {}),
      },
    });
  }

  /** Move exact, untouched ownership entries, all or none. No worktree
   * contents change. Revalidate the offer after asynchronous Git reads. */
  resolveHandoff(runId: string, offerId: number, peer: number, accept: boolean): BoardNode {
    return this.db.transaction(() => {
      const offer = this.requireNode(offerId, runId, "message");
      if (offer.status !== "offered" || offer.data.toIntent !== peer) {
        throw new BoardError("Only the recipient of an open handoff can answer it.");
      }
      if (!accept) return this.updateNode(offerId, { status: "declined" });
      const source = this.requireNode(Number(offer.data.fromIntent), runId, "intent");
      const target = this.requireNode(peer, runId, "intent");
      if (this.requireRun(runId).status !== "running" || source.status !== "running" || target.status !== "running") {
        throw new BoardError("Both workers must still be running.");
      }
      const paths = offer.data.paths as string[];
      const writes = source.data.writes as string[];
      if (!paths.length || paths.some(p => !writes.includes(p)) ||
          overlaps(paths, writes.filter(p => !paths.includes(p))) || overlaps(paths, source.data.shares as string[])) {
        throw new BoardError("The sender must own each entire exclusive path. Refresh bots_overview.");
      }
      // A dependent of the donor can no longer assume the path will be
      // ready when the donor finishes. Make it wait on the recipient too.
      for (const queued of this.listNodes(runId, "intent", { statuses: ["queued"] })) {
        const deps = queued.data.dependsOn as number[];
        if (deps.includes(source.id) && !deps.includes(peer)) {
          this.updateNode(queued.id, { data: { dependsOn: [...deps, peer] } });
          this.addEdge(peer, queued.id, "depends_on");
        }
      }
      this.updateNode(source.id, { data: { writes: writes.filter(p => !paths.includes(p)) } });
      this.updateNode(target.id, { data: { writes: [...(target.data.writes as string[]), ...paths] } });
      return this.updateNode(offerId, { status: "accepted" });
    })();
  }

  // ------------------------------------------------------------ facts, hints, questions

  /**
   * Records facts yielded by an intent. A fact whose summary matches an
   * existing active fact in the run joins it as corroboration instead of
   * adding a duplicate node.
   */
  recordFacts(runId: string, intentId: number | null, facts: FactSpec[], origin: string): FactResult[] {
    if (facts.length === 0) throw new BoardError(`give at least one fact`);
    if (facts.length > 5) throw new BoardError(`record at most 5 facts per call; merge related observations into one fact`);
    const results: FactResult[] = [];
    const existing = new Map(
      this.listNodes(runId, "fact", { statuses: ["active"] }).map((f) => [normalizeText(f.summary), f]),
    );
    for (const fact of facts) {
      const summary = fact.summary.trim();
      if (!summary) throw new BoardError(`a fact summary is empty`);
      if (!fact.evidence.trim()) throw new BoardError(`fact "${oneLine(summary, 60)}" needs evidence`);
      if (fact.confidence === "observed" && fact.source === "inference") {
        throw new BoardError(`fact "${oneLine(summary, 60)}" cannot be observed with source inference; use confidence inferred`);
      }
      for (const parent of fact.parents ?? []) {
        const node = this.getNode(parent);
        if (!node || node.runId !== runId) throw new BoardError(`parent #${parent} is not a node of run ${runId}`);
      }
      const dup = existing.get(normalizeText(summary));
      if (dup) {
        const corroborations = (dup.data.corroborations as unknown[] | undefined) ?? [];
        this.updateNode(dup.id, {
          data: { corroborations: [...corroborations, { intentId, evidence: fact.evidence.trim(), origin, at: this.now() }] },
        });
        if (intentId !== null) this.addEdge(intentId, dup.id, "yields");
        results.push({ id: dup.id, merged: true });
        continue;
      }
      const node = this.addNode({
        runId,
        kind: "fact",
        status: "active",
        summary,
        detail: fact.detail?.trim() || null,
        data: {
          evidence: fact.evidence.trim(),
          confidence: fact.confidence,
          source: fact.source,
          negative: Boolean(fact.negative),
          intentId,
          paths: factPaths(fact.paths),
        },
        origin,
        parents: [
          ...(intentId !== null ? [{ id: intentId, rel: "yields" as Rel }] : []),
          ...(fact.parents ?? []).map((id) => ({ id, rel: "derived_from" as Rel })),
        ],
      });
      existing.set(normalizeText(summary), node);
      results.push({ id: node.id, merged: false });
    }
    return results;
  }

  /**
   * A run's active facts, the most useful to `intent` first. A fact ranks by
   * the paths it names against the intent's write scope, then by whether it
   * came from an intent this one depends on, continues, or resolves, then by
   * rare words it has in common with the intent, then by age.
   */
  relevantFacts(runId: string, intent: BoardNode, limit: number): BoardNode[] {
    const facts = this.listNodes(runId, "fact", { statuses: ["active"] });
    if (!facts.length) return [];
    const writes = (intent.data.writes as string[] | undefined) ?? [];
    const names = writes
      .flatMap((w) => [w, w.split("/").pop() ?? ""])
      .map((w) => w.toLowerCase())
      .filter((w) => w.length >= 5 && /[./]/.test(w));
    const direct = [
      ...((intent.data.dependsOn as number[] | undefined) ?? []),
      ...((intent.data.continues as number[] | undefined) ?? []),
      ...((intent.data.resolves as number[] | undefined) ?? []),
    ];
    const lineage = new Set([...direct, ...direct.flatMap((d) => [...this.ancestors(d)])]);
    const cited = new Set(this.parents(intent.id).map((e) => e.from));
    const intents = new Map(this.listNodes(runId, "intent").map((i) => [i.id, i]));
    const wanted = new Set(terms(`${intent.summary} ${intent.detail ?? ""}`));
    const factTerms = facts.map((f) => new Set(terms(`${f.summary} ${f.detail ?? ""}`)));
    const seenIn = new Map<string, number>();
    for (const set of factTerms) for (const t of set) if (wanted.has(t)) seenIn.set(t, (seenIn.get(t) ?? 0) + 1);
    const scored = facts.map((fact, i) => {
      let score = 0;
      if (cited.has(fact.id)) score += 200;
      const source = intents.get(Number(fact.data.intentId));
      const named = (fact.data.paths as string[] | undefined) ?? [];
      const text = `${fact.summary} ${fact.detail ?? ""}`.toLowerCase();
      if (writes.length && named.length && overlaps(named, writes)) score += 100;
      else if (names.some((n) => text.includes(n))) score += 80;
      else if (source && writes.length) {
        const touched = (source.data.files as string[] | undefined) ?? (source.data.writes as string[] | undefined) ?? [];
        if (touched.length && overlaps(touched, writes)) score += 50;
      }
      if (source && lineage.has(source.id)) score += 70;
      let words = 0;
      for (const t of factTerms[i]!) {
        if (wanted.has(t)) words += Math.log(1 + facts.length / (seenIn.get(t) ?? 1));
      }
      score += Math.min(40, 6 * words);
      return { fact, score };
    });
    return scored
      .sort((a, b) => b.score - a.score || b.fact.id - a.fact.id)
      .slice(0, limit)
      .map((x) => x.fact);
  }

  /** The hint in the run that says the same as `text`, if any. */
  findHint(runId: string, text: string): BoardNode | null {
    const key = normalizeText(text);
    return this.listNodes(runId, "hint").find((h) => normalizeText(h.summary) === key) ?? null;
  }

  /**
   * Records a hint, or returns the existing hint that says the same. An
   * urgent hint is one the server sends to the bot at once; an intent
   * gets `URGENT_HINT_LIMIT` of them.
   */
  addHint(
    runId: string,
    text: string,
    origin: string,
    intentId: number | null,
    parents: number[] = [],
    opts: { urgent?: boolean } = {},
  ): BoardNode {
    const summary = text.trim();
    if (!summary) throw new BoardError(`the hint is empty`);
    const dup = this.findHint(runId, summary);
    if (dup) return dup;
    const urgent = Boolean(opts.urgent) && intentId !== null;
    if (urgent) {
      const sent = this.listNodes(runId, "hint").filter((h) => h.data.urgent && Number(h.data.intentId) === intentId).length;
      if (sent >= URGENT_HINT_LIMIT) {
        throw new BoardError(
          `your intent already sent ${URGENT_HINT_LIMIT} urgent hints, the limit. Record this one without urgent; the bot reads it at its next wake.`,
        );
      }
    }
    return this.addNode({
      runId,
      kind: "hint",
      status: "active",
      summary,
      data: { intentId, ...(urgent ? { urgent: true } : {}) },
      origin,
      parents: [
        ...(intentId !== null ? [{ id: intentId, rel: "yields" as Rel }] : []),
        ...parents.map((id) => ({ id, rel: "derived_from" as Rel })),
      ],
    });
  }

  askQuestion(
    runId: string,
    intentId: number,
    question: string,
    context: string | null,
    origin: string,
    audience: Audience = "user",
  ): BoardNode {
    const intent = this.requireNode(intentId, runId, "intent");
    if (intent.status !== "running") throw new BoardError(`intent #${intentId} is ${intent.status}, not running`);
    const node = this.addNode({
      runId,
      kind: "question",
      status: "open",
      summary: question.trim(),
      detail: context?.trim() || null,
      data: { intentId, audience, revision: 1 },
      origin,
      parents: [{ id: intentId, rel: "yields" }],
    });
    this.updateNode(intentId, { status: "waiting", data: { questionId: node.id } });
    return node;
  }

  /**
   * Records a message from one running worker to another. The server
   * delivers it. The edge is `derived_from`, not `yields`, so a message does
   * not count as a result of the sender's intent.
   */
  addMessage(runId: string, fromIntentId: number, toIntentId: number, text: string): BoardNode {
    const summary = text.trim();
    if (!summary) throw new BoardError(`the message is empty`);
    const from = this.requireNode(fromIntentId, runId, "intent");
    if (from.status !== "running") throw new BoardError(`your intent #${fromIntentId} is ${from.status}, not running`);
    if (toIntentId === fromIntentId) throw new BoardError(`intent #${toIntentId} is your own intent`);
    const to = this.requireNode(toIntentId, runId, "intent");
    if (to.status !== "running" || !to.threadId) {
      throw new BoardError(
        `intent #${toIntentId} is ${to.status}, so no worker can read a message. Record a fact for what you found, or a hint for the bot.`,
      );
    }
    const sent = this.listNodes(runId, "message").filter((m) => Number(m.data.fromIntent) === fromIntentId).length;
    if (sent >= MESSAGE_LIMIT) {
      throw new BoardError(`your intent already sent ${MESSAGE_LIMIT} messages, the limit. Record a fact, or a hint for the bot.`);
    }
    return this.addNode({
      runId,
      kind: "message",
      status: "sent",
      summary,
      data: { fromIntent: fromIntentId, toIntent: toIntentId },
      origin: `intent #${fromIntentId}`,
      parents: [{ id: fromIntentId, rel: "derived_from" }],
    });
  }

  /** The room contains only intentional updates and outcomes. Never expose
   * reasoning, command logs or full transcripts as group messages. */
  post(runId: string, origin: string, text: string, data: Record<string, unknown> = {}, threadId?: string | null): BoardNode {
    return this.addNode({ runId, kind: "post", status: "sent", summary: clip(text, 64000), origin, data, threadId });
  }

  // ------------------------------------------------------------ reviews and bot fixes

  /** A reviewer that is still at work, if any. A review can have several. */
  liveReview(runId: string): BoardNode | null {
    return this.listNodes(runId, "review", { statuses: ["running"], order: "desc", limit: 1 })[0] ?? null;
  }

  liveReviews(runId: string): BoardNode[] {
    return this.listNodes(runId, "review", { statuses: ["running"] });
  }

  /**
   * The parts of the review that `review` belongs to, in goal order. A
   * review splits its goals among parts, one reviewer each.
   */
  reviewParts(review: BoardNode): BoardNode[] {
    const group = reviewGroup(review);
    return this.listNodes(review.runId, "review").filter((r) => reviewGroup(r) === group);
  }

  /** The goals a review part checks, in check order. */
  reviewGoals(review: BoardNode): BoardNode[] {
    const goals = this.listNodes(review.runId, "goal");
    const ids = review.data.goalIds as number[] | undefined;
    return ids ? goals.filter((g) => ids.includes(g.id)) : goals;
  }

  /** The newest review whose every part has ended, with its combined result. */
  lastReview(runId: string, before?: number): ReviewOutcome | null {
    const all = this.listNodes(runId, "review");
    const groups = [...new Set(all.map(reviewGroup))].sort((x, y) => y - x);
    for (const group of groups) {
      if (before !== undefined && group >= before) continue;
      const parts = all.filter((r) => reviewGroup(r) === group);
      if (parts.some((p) => p.status === "running")) continue;
      return this.outcomeOf(parts);
    }
    return null;
  }

  /** The newest review that returned a verdict from every part. */
  lastVerdict(runId: string, before?: number): ReviewOutcome | null {
    let at = before;
    for (;;) {
      const outcome = this.lastReview(runId, at);
      if (!outcome || outcome.status !== "failed") return outcome;
      at = outcome.group;
    }
  }

  /** Combines a review's parts: complete only when every part is complete, failed when a part gave no verdict. */
  outcomeOf(parts: BoardNode[]): ReviewOutcome {
    const first = parts[0]!;
    const checks = new Map<number, ReviewCheck>();
    for (const part of parts) {
      const goals = this.reviewGoals(part);
      ((part.data.checks as ReviewCheck[] | undefined) ?? []).forEach((check, i) => {
        const goal = goals[i];
        if (goal) checks.set(goal.id, check);
      });
    }
    const status = parts.some((p) => p.status === "running")
      ? "running"
      : parts.some((p) => p.status === "failed")
        ? "failed"
        : parts.some((p) => p.status === "revise")
          ? "revise"
          : "complete";
    return {
      group: reviewGroup(first),
      lastId: Math.max(...parts.map((p) => p.id)),
      cycle: Number(first.data.cycle ?? 1),
      status,
      parts,
      checks,
      checkIn: [...new Set(parts.flatMap((p) => (p.data.checkIn as number[] | undefined) ?? []))],
    };
  }

  reviewForThread(threadId: string): BoardNode | null {
    const row = this.db
      .prepare(`SELECT * FROM nodes WHERE kind = 'review' AND thread_id = ? ORDER BY id DESC LIMIT 1`)
      .get(threadId) as Row | undefined;
    return row ? toNode(row) : null;
  }

  /**
   * Opens a review of the current cycle. Needs goals, no worker running or
   * waiting, and no unmerged patch. Queued intents are skipped.
   * The goals are split in order among at most `parts` reviewers.
   */
  startReview(
    runId: string,
    note: string | null,
    origin: string,
    parts = 1,
    reviewerTarget: Target | null = null,
  ): { reviews: BoardNode[]; skipped: number[] } {
    const run = this.requireRun(runId);
    if (run.status !== "running") throw new BoardError(`run ${runId} is ${run.status}`);
    const goals = this.listNodes(runId, "goal");
    if (!goals.length) throw new BoardError(`the run has no goals to review`);
    if (this.liveReview(runId)) throw new BoardError(`a review is already in progress`);
    const busy = this.listNodes(runId, "intent", { statuses: ["running", "waiting", "merging"] });
    if (busy.length) {
      throw new BoardError(`intents ${busy.map((i) => `#${i.id}`).join(", ")} are still running, waiting, or merging. Review the whole result once they finish, or stop them.`);
    }
    const unmerged = this.listNodes(runId, "intent", { statuses: ["unmerged"] });
    if (unmerged.length) {
      throw new BoardError(`intents ${unmerged.map((i) => `#${i.id}`).join(", ")} finished but their patches are not in the checkout. Integrate, resolve, or stop them first.`);
    }
    const count = Math.max(1, Math.min(Math.floor(parts), goals.length, run.settings.parallel));
    const skipped: number[] = [];
    const reviews: BoardNode[] = [];
    const tx = this.db.transaction(() => {
      for (const intent of this.listNodes(runId, "intent", { statuses: ["queued"] })) {
        this.updateNode(intent.id, { status: "skipped", data: { error: "skipped when the review started" } });
        skipped.push(intent.id);
      }
      let from = 0;
      for (let part = 0; part < count; part += 1) {
        // Earlier parts take the remainder, so sizes differ by at most one.
        const size = Math.floor(goals.length / count) + (part < goals.length % count ? 1 : 0);
        const slice = goals.slice(from, from + size);
        from += size;
        const node = this.addNode({
          runId,
          kind: "review",
          status: "running",
          summary: count > 1 ? `Review of cycle ${run.cycle}, part ${part + 1} of ${count}` : `Review of cycle ${run.cycle}`,
          detail: note?.trim() || null,
          data: {
            cycle: run.cycle,
            attempts: 0,
            goalIds: slice.map((g) => g.id),
            part: part + 1,
            parts: count,
            ...(reviewerTarget ? { reviewerTarget } : {}),
          },
          origin,
        });
        reviews.push(this.updateNode(node.id, { data: { group: reviews[0]?.id ?? node.id } }));
      }
    });
    tx();
    return { reviews, skipped };
  }

  /**
   * Records a reviewer's verdict with these rules: one check per goal of
   * its part in goal order, complete only when every check passes, a
   * behavior check passes only on a command that exited 0, and sources are
   * finished intents of the current cycle. Each passing check becomes an
   * observed fact that proves its goal. A check that does not pass reopens
   * its goal. The next cycle starts when the last part ends and any part
   * said revise. `checkIn` lists goals that failed this review and the one
   * before it, which the bot must take to the user. `outcome` is the
   * whole review so far; its status is running while a part is at work.
   */
  submitReview(
    reviewId: number,
    spec: ReviewSpec,
    origin: string,
  ): { review: BoardNode; reopened: number[]; proved: number[]; checkIn: number[]; outcome: ReviewOutcome } {
    const review = this.requireNode(reviewId, undefined, "review");
    if (review.status !== "running") throw new BoardError(`review #${reviewId} already ended as ${review.status}`);
    const run = this.requireRun(review.runId);
    const goals = this.reviewGoals(review);
    if (spec.checks.length !== goals.length) {
      throw new BoardError(`return exactly ${goals.length} check${goals.length === 1 ? "" : "s"}, one per goal in this order: ${goals.map((g) => `#${g.id}`).join(", ")}`);
    }
    if (!spec.feedback.trim()) throw new BoardError(`give feedback the bot can act on`);
    spec.checks.forEach((check, i) => {
      const goal = goals[i]!;
      if (!check.evidence.trim()) throw new BoardError(`check ${i + 1} (goal #${goal.id}) needs evidence`);
      if (check.verdict === "pass" && check.kind === "behavior" && !check.commands.some((c) => c.exitCode === 0)) {
        throw new BoardError(
          `check ${i + 1} (goal #${goal.id}) is a behavior check, so it passes only on a command you ran in this review that exited 0. Reading, listing, or copying files does not count. Run one, or use unknown.`,
        );
      }
      for (const source of check.sources) {
        const node = this.getNode(source);
        if (!node || node.runId !== run.id || node.kind !== "intent" || node.status !== "done" || Number(node.data.cycle ?? 1) !== run.cycle) {
          throw new BoardError(`check ${i + 1} cites #${source}, which is not a finished intent of cycle ${run.cycle}. Earlier cycles' work is part of the result, not a source.`);
        }
      }
    });
    if (spec.status === "complete" && spec.checks.some((c) => c.verdict !== "pass")) {
      throw new BoardError(`a complete review needs every check to pass; one fail or unknown means revise`);
    }
    const previous = this.lastVerdict(run.id, reviewGroup(review));
    const reopened: number[] = [];
    const proved: number[] = [];
    const checkIn: number[] = [];
    const tx = this.db.transaction(() => {
      spec.checks.forEach((check, i) => {
        const goal = goals[i]!;
        if (check.verdict === "pass") {
          const commands = check.commands.map((c) => `$ ${c.command} (exit ${c.exitCode})`).join("\n");
          const [fact] = this.recordFacts(
            run.id,
            null,
            [
              {
                summary: `Review of cycle ${run.cycle}: goal #${goal.id} passes`,
                detail: check.evidence,
                evidence: clip(`${commands ? `${commands}\n` : ""}${check.evidence}`, 2000),
                confidence: "observed",
                source: "tool_output",
                parents: [goal.id],
              },
            ],
            origin,
          );
          this.addEdge(reviewId, fact!.id, "yields");
          if (this.requireNode(goal.id).status !== "met") {
            this.proveGoal(run.id, goal.id, [fact!.id], `The cycle ${run.cycle} review passed this goal.`, origin);
            proved.push(goal.id);
          }
        } else {
          if (goal.status === "met") this.reopenGoal(run.id, goal.id, `review #${reviewId}: ${check.verdict}`, origin);
          reopened.push(goal.id);
          const before = previous?.checks.get(goal.id);
          if (before && before.verdict !== "pass") checkIn.push(goal.id);
        }
      });
      const parts = Number(review.data.parts ?? 1);
      this.updateNode(reviewId, {
        status: spec.status,
        summary: oneLine(
          `Cycle ${run.cycle} review${parts > 1 ? `, part ${Number(review.data.part)} of ${parts}` : ""}: ${spec.status}. ${spec.feedback}`,
          400,
        ),
        data: { checks: spec.checks, feedback: spec.feedback.trim(), checkIn, finishedAt: this.now(), noticeAt: this.now() },
      });
      this.closeReview(reviewId);
    });
    tx();
    const done = this.requireNode(reviewId);
    return { review: done, reopened, proved, checkIn, outcome: this.outcomeOf(this.reviewParts(done)) };
  }

  /** Starts the next cycle once, when the last part of a review ends and any part said revise. */
  private closeReview(reviewId: number): void {
    const review = this.requireNode(reviewId, undefined, "review");
    const parts = this.reviewParts(review);
    if (parts.some((p) => p.status === "running")) return;
    if (!parts.some((p) => p.status === "revise")) return;
    const run = this.requireRun(review.runId);
    const cycle = Number(review.data.cycle ?? run.cycle);
    if (run.cycle === cycle) this.updateRun(run.id, { cycle: cycle + 1 });
  }

  /** Ends a review part without a verdict. `quiet` is for an ending the bot already knows. */
  failReview(reviewId: number, error: string, quiet = false): BoardNode {
    const review = this.requireNode(reviewId, undefined, "review");
    if (review.status !== "running") return review;
    const failed = this.updateNode(reviewId, {
      status: "failed",
      data: { error, finishedAt: this.now(), noticeAt: quiet ? null : this.now() },
    });
    this.closeReview(reviewId);
    return failed;
  }

  addFix(runId: string, text: string, files: string[], origin: string): BoardNode {
    const run = this.requireRun(runId);
    if (!text.trim()) throw new BoardError(`describe the fix`);
    const paths = files.map(normalizeWritePath);
    if (!paths.length) throw new BoardError(`name at least one file the fix changed`);
    if (this.liveReview(runId)) throw new BoardError(`a review is in progress; make fixes after its verdict`);
    return this.addNode({ runId, kind: "fix", status: "active", summary: text.trim(), data: { files: paths, cycle: run.cycle }, origin });
  }

  /**
   * Why the run cannot finish as complete yet, or null. Every goal must be
   * met, every patch integrated, and, when the run requires a review, the
   * newest review must be complete with no work, fix, goal, constraint, or
   * user hint recorded after it.
   */
  completeBlocker(runId: string): string | null {
    this.requireRun(runId);
    if (this.countNodes(runId, "question", ["open"])) return "answer or dismiss open questions before finishing";
    const goals = this.listNodes(runId, "goal");
    if (!goals.length) return "the run has no goals, so it cannot be complete";
    const open = goals.filter((g) => g.status !== "met");
    if (open.length) return `goals ${open.map((g) => `#${g.id}`).join(", ")} are still open. Prove them, or finish as blocked.`;
    const unmerged = this.listNodes(runId, "intent", { statuses: ["unmerged"] });
    if (unmerged.length) return `intents ${unmerged.map((i) => `#${i.id}`).join(", ")} are not integrated`;
    const merging = this.listNodes(runId, "intent", { statuses: ["merging"] });
    if (merging.length) return `intents ${merging.map((i) => `#${i.id}`).join(", ")} are in the merge queue`;
    if (this.liveReview(runId)) return "a review is in progress";
    if (this.countNodes(runId, "intent", ["queued", "running", "waiting"])) return "finish or stop the remaining work before finishing";
    const last = this.lastReview(runId);
    if (!last || last.status !== "complete") return "the run needs a complete review first: call bots_request_review";
    const later = (this.db
      .prepare(
        `SELECT id, kind, origin FROM nodes WHERE run_id = ? AND id > ? AND (kind IN ('intent','fix','goal','constraint') OR (kind = 'hint' AND origin = 'user'))
         ORDER BY id LIMIT 5`,
      )
      .all(runId, last.lastId) as Row[]);
    if (later.length) {
      return `${later.map((r) => `${String(r.kind)} #${String(r.id)}`).join(", ")} came after the last complete review (#${last.lastId}), so a new review must cover them`;
    }
    return null;
  }

  // ------------------------------------------------------------ patches

  /** Stores a patch (base-<intent>, intent-<intent>, review-<review>); null deletes it. */
  savePatch(runId: string, name: string, content: Buffer | null): void {
    if (!content) {
      this.db.prepare(`DELETE FROM patches WHERE run_id = ? AND name = ?`).run(runId, name);
      return;
    }
    this.db
      .prepare(`INSERT OR REPLACE INTO patches (run_id, name, content, created_at) VALUES (?, ?, ?, ?)`)
      .run(runId, name, content, this.now());
  }

  getPatch(runId: string, name: string): Buffer | null {
    const row = this.db.prepare(`SELECT content FROM patches WHERE run_id = ? AND name = ?`).get(runId, name) as Row | undefined;
    return row ? (row.content as Buffer) : null;
  }

  // ------------------------------------------------------------ run fingerprint

  /** Changes whenever a goal, intent, question, fact, hint, review, or fix is added or changes state. */
  fingerprint(runId: string): string {
    const rows = this.db
      .prepare(
        `SELECT id, status FROM nodes WHERE run_id = ? AND kind IN ('goal','intent','question','fact','hint','review','fix') ORDER BY id`,
      )
      .all(runId) as Row[];
    return rows.map((r) => `${r.id}:${r.status}`).join(",");
  }

  // ------------------------------------------------------------ lessons

  /**
   * Admits lessons from a finished run. A lesson needs a cue, an action, and
   * at least one evidence node (a fact or a finished intent) from this run.
   * A lesson that matches an existing one in the project adds evidence to it.
   * New lessons start as candidates. Only the user adopts them.
   */
  admitLessons(runId: string, specs: LessonSpec[]): Lesson[] {
    const run = this.requireRun(runId);
    const out: Lesson[] = [];
    for (const spec of specs) {
      const cue = oneLine(spec.cue, 200);
      const action = oneLine(spec.action, 320);
      if (!cue || !action) throw new BoardError(`a lesson needs both a cue and an action`);
      if (spec.evidence.length === 0) throw new BoardError(`lesson "${oneLine(action, 60)}" needs at least one evidence node`);
      for (const id of spec.evidence) {
        const node = this.getNode(id);
        const ok =
          node &&
          node.runId === runId &&
          (node.kind === "fact" || (node.kind === "intent" && SETTLED_INTENT.includes(node.status as IntentStatus)));
        if (!ok) throw new BoardError(`lesson evidence #${id} is not a fact or finished intent of run ${runId}`);
      }
    }
    for (const spec of specs) {
      const cue = oneLine(spec.cue, 200);
      const action = oneLine(spec.action, 320);
      const key = `${run.projectId}|${spec.kind}|${normalizeText(cue)}|${normalizeText(action)}`;
      const t = this.now();
      this.db
        .prepare(
          `INSERT OR IGNORE INTO lessons (project_id, kind, cue, action, dedupe_key, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'candidate', ?, ?)`,
        )
        .run(run.projectId, spec.kind, cue, action, key, t, t);
      const row = this.db.prepare(`SELECT id FROM lessons WHERE dedupe_key = ?`).get(key) as Row;
      const lessonId = Number(row.id);
      for (const nodeId of spec.evidence) {
        this.db
          .prepare(`INSERT OR IGNORE INTO lesson_evidence (lesson_id, run_id, node_id, created_at) VALUES (?, ?, ?, ?)`)
          .run(lessonId, runId, nodeId, t);
      }
      this.db.prepare(`UPDATE lessons SET updated_at = ? WHERE id = ?`).run(t, lessonId);
      out.push(this.requireLesson(lessonId));
    }
    return out;
  }

  requireLesson(id: number): Lesson {
    const row = this.db
      .prepare(
        `SELECT l.*, (SELECT COUNT(DISTINCT run_id) FROM lesson_evidence e WHERE e.lesson_id = l.id) AS support
         FROM lessons l WHERE l.id = ?`,
      )
      .get(id) as Row | undefined;
    if (!row) throw new BoardError(`lesson ${id} does not exist`);
    return toLesson(row);
  }

  listLessons(filter: { projectId?: string; statuses?: readonly LessonStatus[] }): Lesson[] {
    const where: string[] = [];
    const args: unknown[] = [];
    if (filter.projectId) {
      where.push(`project_id = ?`);
      args.push(filter.projectId);
    }
    if (filter.statuses?.length) {
      where.push(`status IN (${filter.statuses.map(() => "?").join(",")})`);
      args.push(...filter.statuses);
    }
    const rows = this.db
      .prepare(
        `SELECT l.*, (SELECT COUNT(DISTINCT run_id) FROM lesson_evidence e WHERE e.lesson_id = l.id) AS support
         FROM lessons l ${where.length ? `WHERE ${where.join(" AND ")}` : ""}`,
      )
      .all(...args) as Row[];
    const rank: Record<LessonKind, number> = { positive: 0, negative: 1, caution: 2 };
    return rows
      .map(toLesson)
      .sort((a, b) => rank[a.kind] - rank[b.kind] || b.support - a.support || b.updatedAt - a.updatedAt);
  }

  lessonEvidence(lessonId: number): Array<{ runId: string; nodeId: number }> {
    return (
      this.db.prepare(`SELECT run_id, node_id FROM lesson_evidence WHERE lesson_id = ? ORDER BY created_at`).all(lessonId) as Row[]
    ).map((r) => ({ runId: String(r.run_id), nodeId: Number(r.node_id) }));
  }

  setLessonStatus(id: number, status: LessonStatus): Lesson {
    this.requireLesson(id);
    this.db.prepare(`UPDATE lessons SET status = ?, updated_at = ? WHERE id = ?`).run(status, this.now(), id);
    return this.requireLesson(id);
  }

  recordLessonUsage(lessonIds: number[], threadId: string, runId: string, role: string, mode: string): void {
    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO lesson_usage (lesson_id, thread_id, run_id, role, mode, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const t = this.now();
    for (const id of lessonIds) stmt.run(id, threadId, runId, role, mode, t);
  }

  lessonUsageCount(lessonId: number): number {
    return Number(
      (this.db.prepare(`SELECT COUNT(*) AS n FROM lesson_usage WHERE lesson_id = ?`).get(lessonId) as Row).n,
    );
  }

  // ------------------------------------------------------------ capability gaps

  reportGap(runId: string, intentId: number | null, capability: string, detail: string | null): void {
    const run = this.requireRun(runId);
    const name = oneLine(capability, 120);
    if (!name) throw new BoardError(`name the missing capability`);
    this.db
      .prepare(
        `INSERT INTO gaps (project_id, run_id, intent_id, capability, capability_key, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(run.projectId, runId, intentId, name, normalizeText(name), detail ? oneLine(detail, 500) : null, this.now());
  }

  listGaps(projectId?: string): Array<{ capability: string; count: number; runs: number; lastSeen: number; detail: string | null }> {
    const rows = this.db
      .prepare(
        `SELECT capability_key, MAX(capability) AS capability, COUNT(*) AS n, COUNT(DISTINCT run_id) AS runs,
                MAX(created_at) AS last_seen,
                (SELECT detail FROM gaps g2 WHERE g2.capability_key = g.capability_key AND g2.detail IS NOT NULL
                   ${projectId ? `AND g2.project_id = ?` : ""} ORDER BY created_at DESC LIMIT 1) AS detail
         FROM gaps g ${projectId ? `WHERE project_id = ?` : ""}
         GROUP BY capability_key ORDER BY n DESC, last_seen DESC LIMIT 50`,
      )
      .all(...(projectId ? [projectId, projectId] : [])) as Row[];
    return rows.map((r) => ({
      capability: String(r.capability),
      count: Number(r.n),
      runs: Number(r.runs),
      lastSeen: Number(r.last_seen),
      detail: (r.detail as string | null) ?? null,
    }));
  }
}

function toLesson(row: Row): Lesson {
  return {
    id: Number(row.id),
    projectId: String(row.project_id),
    kind: row.kind as LessonKind,
    cue: String(row.cue),
    action: String(row.action),
    status: row.status as LessonStatus,
    support: Number(row.support ?? 0),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}
