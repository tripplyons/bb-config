import { describe, expect, it, vi } from "vitest";
import { editOutline, editorView, emptyOutline, outlineState, readOutline, shareOutline, type OutlineState } from "./outline";

function add(state: OutlineState, text: string, parent: number | null = null) {
  return editOutline(state, { op: "add", text, parent }, "bot");
}

describe("shared outline", () => {
  it("timestamps transitions in both copies and resets the clock on re-completion", () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(100);
    try {
      let state = add(add(emptyOutline(), "A"), "B");
      const check = { op: "check", id: 1, done: true } as const;
      state = editOutline(state, { op: "edit", id: 2, text: "Draft" }, "user");
      state = outlineState.parse(editOutline(state, check, "bot"));
      expect(state.published[0].completedAt).toBe(100);
      expect(state.draft?.[0].completedAt).toBe(100);
      clock.mockReturnValue(200);
      state = editOutline(state, check, "bot");
      expect(state.published[0].completedAt).toBe(100);
      state = editOutline(state, { ...check, done: false }, "user");
      expect(editorView(state).items[0]).not.toHaveProperty("completedAt");
      state = editOutline(state, check, "user");
      expect(editorView(state).pending).toContain(1);
      expect(readOutline(state).items[0].completedAt).toBe(100);
      expect(readOutline(shareOutline(state)).items[0].completedAt).toBe(200);
    } finally { clock.mockRestore(); }
  });

  it("orders subtrees, checks items and tracks removals by revision", () => {
    let state = add(add(add(emptyOutline(), "A"), "B"), "Child", 1);
    const since = state.revision;
    state = editOutline(state, { op: "move", id: 2, parent: null, before: 1 }, "user");
    expect(editorView(state).items.map(t => t.id)).toEqual([2, 1, 3]);
    expect(readOutline(state).items.map(t => t.id)).toEqual([1, 3, 2]);
    state = editOutline(state, { op: "check", id: 1, done: true }, "user");
    state = editOutline(state, { op: "remove", id: 3 }, "user");
    state = shareOutline(state);
    expect(readOutline(state, since)).toMatchObject({ full: false, removed: [3], items: [
      { id: 2, after: null }, { id: 1, done: true, after: 2 },
    ] });
    expect(readOutline(state, state.revision).items).toEqual([]);
    expect(state.history).toHaveLength(4);
  });

  it("rejects broken trees and overlapping writes but merges independent updates", () => {
    let state = add(add(emptyOutline(), "Parent"), "Child", 1);
    expect(() => editOutline(state, { op: "move", id: 1, parent: 2 }, "user")).toThrow(/parent/);
    expect(() => editOutline(state, { op: "remove", id: 1 }, "bot")).toThrow(/child/);
    expect(() => editOutline(state, { op: "move", id: 2, parent: null, before: 7 }, "user")).toThrow(/sibling/);
    state = editOutline(state, { op: "edit", id: 2, text: "Draft" }, "user");
    expect(() => editOutline(state, { op: "edit", id: 2, text: "Gone" }, "bot")).toThrow(/pending/);
    state = add(state, "Independent");
    expect(readOutline(state).items.map(t => t.text)).toEqual(["Parent", "Child", "Independent"]);
    expect(editorView(state).items.map(t => t.text)).toEqual(["Parent", "Draft", "Independent"]);
    state = editOutline(state, { op: "edit", id: 2, text: "Child" }, "user");
    expect(state.draft).toBeNull();
  });

  it("handles a 700-topic outline and refreshes expired cursors", () => {
    let state = emptyOutline();
    for (let i = 0; i < 700; i++) state = add(state, String(i), i % 10 ? i : null);
    expect(readOutline(state, 1).full).toBe(true);
    expect(readOutline(state, 699).items).toMatchObject([{ id: 700, parent: 699 }]);
    expect(state.published).toHaveLength(700);
  });
});
