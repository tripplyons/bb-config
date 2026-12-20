// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { editOutline, editorView, emptyOutline, type OutlineEdit, type Topic } from "./outline";
import { Outline } from "./outline-panel";
import type { Room } from "./rpc";

const call = vi.hoisted(() => vi.fn());
vi.mock("@get-bb/plugin-sdk/app", () => ({ useRpc: () => ({ call }), experimental_Icon: () => null }));
vi.mock("./details", () => ({ CrewDetails: () => null }));
vi.mock("./questions", () => ({ Decision: () => null, Decisions: () => null }));

function topic(id: number, fields: Partial<Topic> = {}): Topic {
  return { id, text: "Topic " + id, parent: null, done: true, by: "bot", ...fields };
}

function panel(items: Topic[], pending: number[] = [], decision?: number) {
  const room = {
    archivedAt: null, earlierDecisions: [], outline: { version: 1, items, pending },
    board: { run: { botId: "test" }, nodes: decision ? [
      { kind: "question", status: "open", data: { audience: "user", topicId: decision } },
    ] : [] },
  } as unknown as Room;
  return render(<Outline room={room}/>);
}

afterEach(() => {
  cleanup();
  call.mockReset();
  localStorage.clear();
  vi.useRealTimers();
});

it("hides legacy completions immediately and expires each topic at 24 hours while open", () => {
  vi.useFakeTimers();
  const now = Date.now();
  const items = [topic(1), topic(2, { completedAt: now - 100 }), topic(3, { completedAt: now })];
  const view = panel(items);
  expect(view.queryByText("Topic 1")).toBeNull();
  fireEvent.click(view.getByLabelText("Zoom into Topic 2"));
  act(() => vi.advanceTimersByTime(86_399_899));
  expect(view.getByText("Topic 2")).toBeTruthy();
  act(() => vi.advanceTimersByTime(1));
  expect(view.queryByText("Topic 2")).toBeNull();
  expect(view.getByText("Topic 3")).toBeTruthy();
  act(() => vi.advanceTimersByTime(100));
  expect(view.queryByText("Topic 3")).toBeNull();
  expect(items).toHaveLength(3);
});

it("keeps ancestors, pending edits and open decisions, protecting hidden children", () => {
  const view = panel([topic(1), topic(2, { parent: 1, done: false }), topic(3, { parent: 2 }),
    topic(4), topic(5)], [4], 5);
  for (const id of [1, 2, 4, 5]) expect(view.getByText("Topic " + id)).toBeTruthy();
  expect(view.queryByText("Topic 3")).toBeNull();
  fireEvent.click(view.getByText("Topic 2"));
  expect(view.queryByText("Remove")).toBeNull();
});

it("keeps the editor until the local draft is dismissed", () => {
  vi.useFakeTimers();
  const view = panel([topic(1, { completedAt: Date.now() })]);
  fireEvent.click(view.getByText("Topic 1"));
  fireEvent.change(view.getByLabelText("Topic text"), { target: { value: "Draft" } });
  act(() => vi.advanceTimersByTime(86_400_000));
  expect(view.getByDisplayValue("Draft")).toBeTruthy();
  fireEvent.click(view.getByText("Cancel"));
  expect(view.queryByText("Topic 1")).toBeNull();
});

it("skips hidden siblings when offering move and indent actions", () => {
  const view = panel([topic(1), topic(2, { done: false }), topic(3)]);
  fireEvent.click(view.getByText("Topic 2"));
  expect(view.queryByText("Indent")).toBeNull();
  expect(view.queryByText("Move up")).toBeNull();
  expect(view.queryByText("Move down")).toBeNull();
  expect(view.getByText("Remove")).toBeTruthy();
});

function editable(items: Topic[]) {
  let state = { ...emptyOutline(), version: 1, published: items, next: Math.max(...items.map(t => t.id)) + 1 };
  call.mockImplementation(async (_, { edit }: { edit: OutlineEdit }) => {
    state = editOutline(state, edit, "user");
    return editorView(state);
  });
  return panel(items);
}

function order(view: ReturnType<typeof panel>) {
  return view.getAllByRole("button", { name: /^Topic \d+$/ }).map(el => Number(el.textContent?.split(" ")[1]));
}

it("sorts each branch by creation across search, manual moves and reload", async () => {
  const items = [topic(4), topic(2, { parent: 4 }), topic(9, { parent: 4 }), topic(5, { parent: 4 }),
    topic(1), topic(7), topic(10)].map(t => ({ ...t, done: t.id === 10 }));
  const view = editable(items);
  expect(order(view)).toEqual([7, 4, 9, 5, 2, 1]);
  const search = view.getByLabelText("Search outline");
  fireEvent.change(search, { target: { value: "Topic 9" } });
  expect(order(view)).toEqual([4, 9]);
  fireEvent.change(search, { target: { value: "" } });
  fireEvent.click(view.getByText("Topic 9"));
  expect(view.queryByText("Move down")).toBeNull();
  fireEvent.change(view.getByLabelText("Outline order"), { target: { value: "manual" } });
  expect(order(view)).toEqual([4, 2, 9, 5, 1, 7]);
  await act(async () => { fireEvent.click(view.getByText("Move down")); });
  expect(order(view)).toEqual([4, 2, 5, 9, 1, 7]);
  const saved = await call.mock.results[0].value;
  view.unmount();
  expect(order(panel(JSON.parse(JSON.stringify(saved.items))))).toEqual([7, 4, 9, 5, 2, 1]);
});

it("puts additions first and lets Tab nest the next draft under the new topic", async () => {
  const view = editable([topic(2, { done: false }), topic(1, { done: false })]);
  fireEvent.click(view.getByText("Add topic"));
  const editor = view.getByLabelText("Topic text");
  fireEvent.change(editor, { target: { value: "Topic 3" } });
  await act(async () => { fireEvent.keyDown(editor, { key: "Enter" }); });
  expect(order(view)).toEqual([3, 2, 1]);
  fireEvent.keyDown(editor, { key: "Tab" });
  expect(view.getByText("Under Topic 3")).toBeTruthy();
  fireEvent.change(editor, { target: { value: "Topic 4" } });
  await act(async () => { fireEvent.click(view.getByText("Save")); });
  expect(order(view)).toEqual([3, 4, 2, 1]);
  fireEvent.click(view.getByLabelText("Collapse topic"));
  expect(order(view)).toEqual([3, 2, 1]);
});
