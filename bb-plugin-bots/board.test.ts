import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { Board, MIGRATIONS, defaultRunSettings } from "./board.js";

function freshBoard(): Board {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  for (const sql of MIGRATIONS) db.exec(sql);
  return new Board(db);
}

function run(board: Board, projectId: string) {
  return board.createRun({
    projectId,
    originThreadId: null,
    environmentId: null,
    title: "t",
    request: "r",
    settings: defaultRunSettings(),
    deadlineAt: null,
  });
}

describe("board", () => {
  it("pages backwards through one bot's messages without exposing another bot or private facts", () => {
    const board = freshBoard();
    const first = run(board, "proj_a");
    const other = run(board, "proj_a");
    const one = board.post(first.id, "user", "One");
    const foreign = board.post(other.id, "user", "Other");
    board.addGoals(first.id, ["An internal goal"], "user");
    const two = board.post(first.id, "bot", "Two");
    board.post(first.id, "bot", "Three");
    const page = board.chatPage(first.botId, undefined, 2);
    expect(page.items.map(n => n.summary)).toEqual(["Two", "Three"]);
    expect(page.first).toBeNull();
    expect(page.before).toBe(two.id);
    const earlier = board.chatPage(first.botId, page.before!, 2);
    expect(earlier.items.map(n => n.id)).toEqual([one.id]);
    expect(earlier.first?.text).toBe(first.request);
    expect(earlier.before).toBeNull();
    expect(() => board.chatPost(first.botId, foreign.id)).toThrow(/another bot/);
  });

  it("lists a project's capability gaps with that project's own detail", () => {
    let now = 1_000;
    const db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    for (const sql of MIGRATIONS) db.exec(sql);
    const board = new Board(db, () => now++);
    const mine = run(board, "proj_a");
    const theirs = run(board, "proj_b");
    board.reportGap(mine.id, null, "Browser", "needed to check the page");
    // A newer report in another project must not leak into proj_a's list.
    board.reportGap(theirs.id, null, "Browser", "secret detail from another project");

    expect(board.listGaps("proj_a")).toMatchObject([{ capability: "Browser", count: 1, runs: 1, detail: "needed to check the page" }]);
    expect(board.listGaps()).toMatchObject([{ count: 2, runs: 2, detail: "secret detail from another project" }]);
  });

  it("updates a run addressed by an id in another case", () => {
    const board = freshBoard();
    const created = run(board, "proj_a");
    const updated = board.updateRun(` ${created.id.toUpperCase()} `, { summary: "done" });
    expect(updated.summary).toBe("done");
    expect(board.requireRun(created.id).summary).toBe("done");
  });

  it("ignores the intent budget stored by older versions", () => {
    const board = freshBoard();
    const created = run(board, "proj_a");
    const legacySettings = { ...created.settings, maxIntents: 1 };
    board.updateRun(created.id, { settings: legacySettings, status: "blocked", summary: "Intent budget reached" });

    const added = board.addIntents(created.id, [{ summary: "First task" }, { summary: "Second task" }], "bot");
    expect(added).toHaveLength(2);
    expect(board.requireRun(created.id).status).toBe("running");
  });
});
