import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { applyBase, collect, integrate, snapshot } from "./git.js";

function sh(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "bots-git-"));
  sh(dir, "init", "-q");
  sh(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "base");
  return dir;
}

describe("collect", () => {
  it("does not silently discard edits staged over an existing base path", async () => {
    const root = repo();
    const worktree = repo();
    try {
      writeFileSync(join(root, "draft.txt"), "initial user work\n");
      const base = await snapshot(root, "HEAD");
      await applyBase(worktree, base!);
      writeFileSync(join(worktree, "draft.txt"), "worker edit\n");
      sh(worktree, "add", "draft.txt");
      expect((await collect(worktree, root, base)).stagedOutsideBase).toEqual(["draft.txt"]);
      expect(readFileSync(join(worktree, "draft.txt"), "utf8")).toBe("worker edit\n");
      expect(readFileSync(join(root, "draft.txt"), "utf8")).toBe("initial user work\n");
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(worktree, { recursive: true, force: true });
    }
  });
  it("keeps a worker's deletion of a file that came from the base patch", async () => {
    // The checkout holds two files that the baseline commit does not have.
    const root = repo();
    const worktree = repo();
    try {
      writeFileSync(join(root, "old.patch"), "stale\n");
      writeFileSync(join(root, "keep.txt"), "a\n");
      const base = await snapshot(root, "HEAD");
      expect(base).not.toBeNull();
      await applyBase(worktree, base!);

      // The worker deletes one base file, edits the other, and adds a new one.
      rmSync(join(worktree, "old.patch"));
      writeFileSync(join(worktree, "keep.txt"), "a\nb\n");
      writeFileSync(join(worktree, "new.txt"), "new\n");

      const own = await collect(worktree, root, base);
      expect(own.files.sort()).toEqual(["keep.txt", "new.txt", "old.patch"]);

      expect(await integrate(root, own.patch!)).toEqual({ status: "applied" });
      expect(existsSync(join(root, "old.patch"))).toBe(false);
      expect(readFileSync(join(root, "keep.txt"), "utf8")).toBe("a\nb\n");
      expect(readFileSync(join(root, "new.txt"), "utf8")).toBe("new\n");
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(worktree, { recursive: true, force: true });
    }
  });
});
