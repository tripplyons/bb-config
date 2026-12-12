// Moves work between the project checkout and the workers' worktrees as
// patches, without commits. Every call is async so a long git or smoke
// command never blocks the bb server.
//
// - snapshot: the checkout's difference from the baseline commit, untracked
//   files included, built with a temporary index so the user's index stays
//   as it is. Workers apply it first (`git apply --index`), and reviewers
//   apply it to judge the whole result.
// - collect: a worker's own changes, which are what it left unstaged or
//   untracked on top of the staged base.
// - integrate: applies a collected patch to the checkout, whole or not at all.
// - rebase: moves a worker's own changes onto a newer snapshot inside its
//   worktree, with a three-way merge, so a conflict goes to the worker that
//   made the change.
// - overlay and restore: put other intents' patches on top of one worktree
//   for a batched smoke check, and take them off again.

import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MAX_BUFFER = 1024 * 1024 * 1024;

export class GitError extends Error {}

interface RunResult {
  stdout: Buffer;
  stderr: string;
  code: number;
}

/**
 * Variables of the bb server process that must not reach a user's command.
 * The server runs with NODE_ENV=production, which makes React and other
 * libraries load production builds, so a project's tests fail in a smoke
 * check while they pass in a terminal.
 */
const SERVER_ONLY_ENV = ["NODE_ENV"];

function userEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of SERVER_ONLY_ENV) delete env[key];
  return env;
}

function run(
  cmd: string,
  args: string[],
  opts: { cwd: string; env?: Record<string, string>; timeoutMs?: number; userCommand?: boolean },
): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      {
        cwd: opts.cwd,
        env: { ...(opts.userCommand ? userEnv() : process.env), ...opts.env },
        maxBuffer: MAX_BUFFER,
        encoding: "buffer",
        timeout: opts.timeoutMs ?? 0,
      },
      (error, stdout, stderr) => {
        const code = error ? (typeof (error as { code?: unknown }).code === "number" ? Number((error as { code: number }).code) : 1) : 0;
        const message = error && !stderr?.length ? error.message : "";
        // A timeout kills the process with a signal, so the exit code alone
        // does not show it. Say so even when the command wrote to stderr.
        const limit = opts.timeoutMs ?? 0;
        const timedOut = error?.killed && limit ? `\n[timed out after ${limit >= 1000 ? `${Math.round(limit / 1000)} s` : `${limit} ms`}]` : "";
        resolve({ stdout: stdout ?? Buffer.alloc(0), stderr: `${stderr?.toString() ?? ""}${message}${timedOut}`, code });
      },
    );
  });
}

async function git(cwd: string, args: string[], env?: Record<string, string>): Promise<Buffer> {
  const result = await run("git", args, { cwd, env });
  if (result.code !== 0) throw new GitError(result.stderr.trim() || `git ${args.join(" ")} exited ${result.code}`);
  return result.stdout;
}

async function gitOk(cwd: string, args: string[]): Promise<boolean> {
  return (await run("git", args, { cwd })).code === 0;
}

/** Runs `fn` with the patch written to a temporary file. */
async function withPatchFile<T>(patch: Buffer, fn: (file: string) => Promise<T>): Promise<T> {
  const scratch = await mkdtemp(join(tmpdir(), "bots-"));
  try {
    const file = join(scratch, "p.patch");
    await writeFile(file, patch);
    return await fn(file);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** The repository root of `path`, or null when it is not a git checkout. */
export async function repoRoot(path: string): Promise<string | null> {
  const result = await run("git", ["rev-parse", "--show-toplevel"], { cwd: path });
  return result.code === 0 ? result.stdout.toString().trim() : null;
}

export async function headCommit(root: string): Promise<string> {
  return (await git(root, ["rev-parse", "HEAD"])).toString().trim();
}

export async function samePath(a: string, b: string): Promise<boolean> {
  try {
    return (await realpath(a)) === (await realpath(b));
  } catch {
    return false;
  }
}

/**
 * The checkout's difference from `baseline`, with untracked files and without
 * ignored ones. Null when the checkout matches the baseline.
 */
export async function snapshot(root: string, baseline: string): Promise<Buffer | null> {
  const scratch = await mkdtemp(join(tmpdir(), "bots-"));
  try {
    const env = { GIT_INDEX_FILE: join(scratch, "index") };
    await git(root, ["read-tree", baseline], env);
    await git(root, ["add", "-A"], env);
    const patch = await git(root, ["diff", "--cached", "--binary", baseline], env);
    return patch.length ? patch : null;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export function sameBytes(a: Buffer | null, b: Buffer | null): boolean {
  return a === null || b === null ? a === b : a.equals(b);
}

/** The paths a patch changes, both sides of a rename included. */
export async function patchPaths(root: string, patch: Buffer): Promise<string[]> {
  const fields = (await withPatchFile(patch, (f) => git(root, ["apply", "--numstat", "-z", f]))).toString().split("\0");
  const paths: string[] = [];
  for (let i = 0; i < fields.length; i++) {
    const path = fields[i]!.split("\t")[2];
    if (path === undefined) continue;
    // A rename has an empty path, followed by the old and new paths.
    if (path === "") paths.push(fields[++i] ?? "", fields[++i] ?? "");
    else paths.push(path);
  }
  return [...new Set(paths.filter(Boolean))];
}

/** True when `path` is one of `writes` or under a directory in it. */
export function inScope(path: string, writes: readonly string[]): boolean {
  return writes.some((entry) => path === entry || path.startsWith(`${entry.replace(/\/+$/, "")}/`));
}

/** True when two write lists can touch the same path. */
export function writesOverlap(a: readonly string[], b: readonly string[]): boolean {
  return a.some((x) => b.some((y) => inScope(x, [y]) || inScope(y, [x])));
}

/** Applies the base patch into a fresh worktree and stages it. */
export async function applyBase(worktree: string, patch: Buffer): Promise<void> {
  await withPatchFile(patch, (f) => git(worktree, ["apply", "--index", f]));
}

/** Applies a patch to a working tree only (the reviewer's copy of the result). */
export async function applyWorking(worktree: string, patch: Buffer): Promise<void> {
  await withPatchFile(patch, (f) => git(worktree, ["apply", f]));
}

/**
 * Applies another intent's patch for a resolver: a three-way merge first,
 * which leaves conflict markers, then `--reject`, which leaves `.rej` files.
 * Either can touch the index, so the index is then rebuilt to hold exactly
 * the base patch, and the merged changes count as the resolver's own work.
 */
export async function applyForResolve(worktree: string, patch: Buffer, basePatch: Buffer | null): Promise<"clean" | "conflicts" | "rejects"> {
  const outcome = await withPatchFile(patch, async (f) => {
    const threeWay = await run("git", ["apply", "--3way", f], { cwd: worktree });
    if (threeWay.code === 0) return "clean" as const;
    if (/conflict/i.test(threeWay.stderr)) return "conflicts" as const;
    await run("git", ["apply", "--reject", f], { cwd: worktree });
    return "rejects" as const;
  });
  await git(worktree, ["read-tree", "HEAD"]);
  if (basePatch) await withPatchFile(basePatch, (f) => git(worktree, ["apply", "--cached", f]));
  return outcome;
}

export interface Collected {
  patch: Buffer | null;
  files: string[];
  stagedOutsideBase: string[];
  rejects: string[];
}

/** Collects a worker's own changes: whatever it left unstaged or untracked. */
export async function collect(worktree: string, root: string, basePatch: Buffer | null): Promise<Collected> {
  if (await samePath(worktree, root)) throw new GitError("the worktree is the project checkout");
  // Comparing path lists alone misses staged edits to a path that already
  // carried a user's change. Compare the index contents with the staged
  // starting snapshot. Intent-to-add entries are part of the working diff.
  const staged = await git(worktree, ["diff", "--cached", "--binary", "--ita-invisible-in-index", "HEAD"]);
  const stagedPatch = staged.length ? staged : null;
  const stagedOutsideBase = sameBytes(stagedPatch, basePatch) ? [] : movedPaths(basePatch, stagedPatch);
  if (!stagedOutsideBase.length && !sameBytes(stagedPatch, basePatch)) {
    // Quoted and renamed paths can lack a simple "diff --git a/… b/…" header.
    for (const changed of [basePatch, stagedPatch]) {
      if (changed) stagedOutsideBase.push(...await patchPaths(root, changed));
    }
    if (!stagedOutsideBase.length) throw new GitError("The worker changed the staged base. Preserve the working files and restore the base index.");
  }
  const untracked = (await git(worktree, ["ls-files", "--others", "--exclude-standard", "-z"])).toString().split("\0").filter(Boolean);
  const rejects = untracked.filter((p) => p.endsWith(".rej") || p.endsWith(".orig"));
  if (stagedOutsideBase.length || rejects.length) return { patch: null, files: [], stagedOutsideBase, rejects };
  // Mark untracked files with intent-to-add so `git diff` shows them. Plain
  // `git add -N .` also drops the index entry of a staged file the worker
  // deleted, and then the deletion vanishes from the diff. `--ignore-removal`
  // keeps that entry, so a deleted base file shows as a deletion.
  await git(worktree, ["add", "-N", "--ignore-removal", "."]);
  const patch = await git(worktree, ["diff", "--binary"]);
  if (!patch.length) return { patch: null, files: [], stagedOutsideBase, rejects };
  return { patch, files: await patchPaths(root, patch), stagedOutsideBase, rejects };
}

export type RebaseResult =
  | { status: "clean" | "conflicts" | "rejects"; files: string[] }
  | { status: "refused"; stagedOutsideBase: string[]; rejects: string[] };

/**
 * Moves a worker's own changes from `oldBase` onto `newBase`, the checkout's
 * current snapshot. The worktree ends with `newBase` staged and the worker's
 * changes unstaged on top, the same shape `bots_begin` leaves. Where
 * both changed the same lines, the file gets conflict markers: `ours` is the
 * checkout and `theirs` is the worker. Ignored files stay as they are. When
 * a step fails, the worktree goes back to how it was.
 */
export async function rebase(worktree: string, root: string, oldBase: Buffer | null, newBase: Buffer | null): Promise<RebaseResult> {
  const own = await collect(worktree, root, oldBase);
  if (own.stagedOutsideBase.length || own.rejects.length) {
    return { status: "refused", stagedOutsideBase: own.stagedOutsideBase, rejects: own.rejects };
  }
  const clear = async () => {
    await git(worktree, ["reset", "-q", "--hard", "HEAD"]);
    await git(worktree, ["clean", "-qfd"]);
  };
  try {
    await clear();
    if (newBase) await applyBase(worktree, newBase);
    const outcome = own.patch ? await applyForResolve(worktree, own.patch, newBase) : "clean";
    return { status: outcome, files: own.files };
  } catch (error) {
    try {
      await clear();
      if (oldBase) await applyBase(worktree, oldBase);
      if (own.patch) await applyWorking(worktree, own.patch);
    } catch (restoreError) {
      throw new GitError(
        `the sync failed (${error instanceof Error ? error.message : String(error)}) and the worktree could not be restored (${restoreError instanceof Error ? restoreError.message : String(restoreError)})`,
      );
    }
    throw error instanceof GitError ? error : new GitError(String(error));
  }
}

/**
 * Applies another intent's patch on top of a worktree's working tree, whole
 * or not at all, so the merge queue can check several patches in one run of
 * the smoke check. False when the patch does not apply there.
 */
export async function overlay(worktree: string, patch: Buffer): Promise<boolean> {
  return withPatchFile(patch, (f) => gitOk(worktree, ["apply", f]));
}

/**
 * Puts a worktree back to its staged base with only its worker's own changes
 * on top, after the merge queue overlaid other patches on it.
 */
export async function restore(worktree: string, base: Buffer | null, own: Buffer | null): Promise<void> {
  await git(worktree, ["reset", "-q", "--hard", "HEAD"]);
  await git(worktree, ["clean", "-qfd"]);
  if (base) await applyBase(worktree, base);
  if (own) await applyWorking(worktree, own);
}

/** A patch's per-file sections, keyed by the path each one changes. */
function sections(patch: Buffer | null): Map<string, string> {
  const out = new Map<string, string>();
  if (!patch) return out;
  // latin1 keeps every byte, so binary sections compare exactly.
  for (const part of patch.toString("latin1").split(/^(?=diff --git )/m)) {
    const header = /^diff --git a\/.* b\/(.*)$/m.exec(part);
    if (header) out.set(Buffer.from(header[1]!, "latin1").toString("utf8"), part);
  }
  return out;
}

/** The paths whose content differs between two snapshots of the checkout. */
export function movedPaths(oldBase: Buffer | null, newBase: Buffer | null): string[] {
  const before = sections(oldBase);
  const after = sections(newBase);
  return [...new Set([...before.keys(), ...after.keys()])].filter((path) => before.get(path) !== after.get(path));
}

/** The paths git names when a patch does not apply. */
export function failedPaths(error: string): string[] {
  const paths = new Set<string>();
  for (const line of error.split("\n")) {
    const match = /^error: patch failed: (.+):\d+$/.exec(line.trim()) ?? /^error: (.+): (?:patch does not apply|already exists in working directory|No such file or directory|does not exist in index)$/.exec(line.trim());
    if (match) paths.add(match[1]!);
  }
  return [...paths];
}

/** Files with unresolved conflict markers among `files` in `worktree`. */
export async function conflictMarkers(worktree: string, files: readonly string[]): Promise<string[]> {
  if (!files.length) return [];
  const result = await run("git", ["grep", "-l", "--untracked", "-e", "^<<<<<<< ", "-e", "^>>>>>>> ", "--", ...files], { cwd: worktree });
  return result.code === 0 ? result.stdout.toString().split("\n").filter(Boolean) : [];
}

/** True when a patch would apply to the checkout as it is now, or is already in it. */
export async function applies(root: string, patch: Buffer): Promise<boolean> {
  return withPatchFile(patch, async (f) => (await gitOk(root, ["apply", "--check", f])) || (await gitOk(root, ["apply", "--check", "--reverse", f])));
}

export type IntegrateResult = { status: "applied" } | { status: "already-held" } | { status: "conflict"; error: string };

/** Applies a patch to the checkout's working tree, whole or not at all. */
export async function integrate(root: string, patch: Buffer): Promise<IntegrateResult> {
  return withPatchFile(patch, async (f) => {
    if (await gitOk(root, ["apply", "--check", "--reverse", f])) return { status: "already-held" } as const;
    const result = await run("git", ["apply", f], { cwd: root });
    if (result.code !== 0) return { status: "conflict", error: result.stderr.trim() } as const;
    return { status: "applied" } as const;
  });
}

export interface SmokeResult {
  status: "passed" | "failed";
  exitCode: number;
  tail: string;
  at: number;
}

/** Runs the smoke check in the checkout or a worktree, with a ten-minute limit. */
export async function smoke(root: string, command: string, timeoutMs = 600_000): Promise<SmokeResult> {
  const result = await run("sh", ["-c", command], { cwd: root, timeoutMs, userCommand: true });
  const output = `${result.stdout.toString()}${result.stderr}`;
  return { status: result.code === 0 ? "passed" : "failed", exitCode: result.code, tail: output.slice(-2000), at: Date.now() };
}
