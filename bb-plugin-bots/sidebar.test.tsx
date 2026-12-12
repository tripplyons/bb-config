// @vitest-environment jsdom
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeThread } from "../shared/auto-sidebar/fixture";
import type { Card } from "./rpc";

const card = (id: number, needs = 0, extra: Partial<Card> = {}): Card => ({
  id: `c${id}`,
  name: `Release Lead ${id}`, checkout: "/tmp/example", threadId: `thr_bot_${id}`, updatedAt: 200,
  archivedAt: null,
  lastReplyAt: 0, lastMessage: "Checked **the build**", needs, working: !!needs,
  ...extra,
});

async function sidebar(cards: Card[], current?: string, rpcExtra: Record<string, (input: unknown) => unknown> = {}) {
  const app = await loadPluginApp(() => import("./app"));
  expect(app.navPanels[0]?.experimental_sidebar).toBeUndefined();
  const list = app.threadLists.find(l => l.id === "threads")!;
  const onNavigate = vi.fn();
  let openThread: (id: string) => void;
  const scrollElement = document.createElement("div");
  const List = list.component;
  function Host() {
    const [activeThreadId, show] = useState<string | null>(null);
    openThread = show;
    return <List activeThreadId={activeThreadId} activeProjectId={null} onNavigate={onNavigate}
      isCompactViewport={false} experimental_scrollElement={scrollElement}/>;
  }
  const slot = renderSlot({ component: Host }, {}, {
    pluginId: "bots",
    context: { experimental_pluginPanel: current ? { pluginId: "bots", path: "chat", subPath: current } : null },
    rpc: { bots: () => cards, ...rpcExtra },
    sidebarShortcuts: {thr_bot_1: {label:"⌘1", ariaKeyshortcuts:"Meta+1"}},
    sidebarThreads: { status: "ready", threads: [
      makeThread({ id: "thr_bot_1", title: "Raw bot thread" }),
      makeThread({ id: "thr_active", title: "Ordinary thread" }),
      makeThread({ id: "thr_work", title: "Build", parentThreadId: "thr_bot_1", status: "active" }),
      makeThread({ id: "thr_old", title: "Archived", isArchived: true, archivedAt: 1000 }),
    ] },
  });
  const activeCount = cards.filter(c => c.archivedAt === null).length;
  await waitFor(() => expect(slot.getByText(String(activeCount), { selector: "section[aria-label=Bots] span" })).toBeTruthy());
  return {slot, onNavigate, openThread: (id: string) => act(() => openThread(id))};
}

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

describe("Bots and threads", () => {
  it("moves bots in both directions and restores their order when the server list changes", async () => {
    const order = (root: HTMLElement) =>
      Array.from(root.querySelectorAll("[data-bot-row]"), tile => tile.getAttribute("data-bot-row"));
    function drag(source: HTMLElement, target: HTMLElement) {
      const dataTransfer = { setData: vi.fn() };
      fireEvent.dragStart(source, { dataTransfer });
      expect(fireEvent.dragOver(target, { dataTransfer })).toBe(false);
      fireEvent.drop(target, { dataTransfer });
      fireEvent.dragEnd(source, { dataTransfer });
    }

    const {slot, onNavigate} = await sidebar([card(1), card(2), card(3)]);
    expect(order(slot.container)).toEqual(["c1", "c2", "c3"]);
    drag(slot.getByRole("link", {name:/Release Lead 3/}), slot.getByRole("link", {name:/Release Lead 1/}));
    expect(order(slot.container)).toEqual(["c3", "c1", "c2"]);
    expect(onNavigate).not.toHaveBeenCalled();
    slot.lifecycle.unmount();

    const {slot:again} = await sidebar([card(2), card(3, 1), card(1)]);
    expect(order(again.container)).toEqual(["c3", "c1", "c2"]);
    const moved = again.getByRole("link", {name:/Release Lead 3/});
    drag(moved, again.getByRole("link", {name:/Release Lead 2/}));
    expect(order(again.container)).toEqual(["c1", "c2", "c3"]);
    expect(again.inspection.navigateCalls).toHaveLength(0);
    fireEvent.click(again.getByText("Release Lead 3"));
    expect(again.inspection.navigateCalls.at(-1)).toMatchObject({path:"chat", options:{subPath:"c3"}});
  });

  it("renders bots first and keeps ordinary groups, nested crew work and selection", async () => {
    const {slot, onNavigate} = await sidebar([card(1), card(2, 1)], "c1/r1");
    expect(slot.getAllByRole("region").map(n => n.getAttribute("aria-label"))).toEqual(["Bots", "Working", "Active", "Archived"]);
    const row = slot.getByRole("link", {name:"Release Lead 1, example"});
    expect(row.getAttribute("aria-current")).toBe("page");
    expect(row.getAttribute("aria-keyshortcuts")).toBe("Meta+1");
    expect(row.title).toContain("⌘1");
    const order = () => Array.from(slot.container.querySelectorAll("[data-sidebar-thread-shortcut-target]"),
      n => n.getAttribute("data-sidebar-thread-id"));
    expect(order()).toEqual(["thr_bot_1", "thr_bot_2", "thr_work", "thr_active"]);
    fireEvent.click(slot.getByText("Bots"));
    expect(order()).toEqual(["thr_work", "thr_active"]);
    fireEvent.click(slot.getByText("Bots"));
    expect(slot.queryByText("Raw bot thread")).toBeNull();
    expect(slot.getByRole("link", { name: /1 need you/ })).toBeTruthy();
    expect(slot.queryByText("Checked the build")).toBeNull();
    expect(slot.container.querySelector('[data-thread-row-id="thr_work"]')).toBeTruthy();
    expect(slot.container.querySelector('[data-thread-row-id="thr_active"]')).toBeTruthy();
    fireEvent.click(slot.getByText("Release Lead 2"));
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({path:"chat",options:{subPath:"c2"}});
    fireEvent.click(slot.getByLabelText("New bot"));
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({path:"chat",options:{subPath:"new"}});
    expect(onNavigate).toHaveBeenCalledTimes(2);
  });

  it("keeps avatars visible and clears unread independently of work when the feed reaches the reply", async () => {
    const { markSeen } = await import("./feed");
    const {slot} = await sidebar([card(1), card(2, 0, {working:true, lastReplyAt:200}), card(3, 0, {lastReplyAt:100})]);
    const tiles = slot.container.querySelectorAll(".bots-tile");
    expect(slot.container.querySelectorAll(".bots-tile .bots-avatar")).toHaveLength(3);
    expect(tiles[0]!.children).toHaveLength(2);
    expect(tiles[1]!.getAttribute("aria-label")).toContain("working, unread");
    expect(tiles[2]!.querySelector(".bots-tile-unread")).toBeTruthy();
    act(() => markSeen("seen.c2", 200));
    expect(tiles[1]!.querySelector(".bots-tile-unread")).toBeNull();
    expect(tiles[1]!.querySelector(".bots-tile-state")).toBeTruthy();
    expect(tiles[2]!.querySelector(".bots-tile-unread")).toBeTruthy();
  });

  it("follows a desktop number jump to chat only when BB opens the matching bot thread", async () => {
    const {slot, openThread} = await sidebar([card(1),card(2)]);
    fireEvent.keyDown(window, {metaKey:true,key:"1",code:"Digit1"});
    expect(slot.inspection.navigateCalls).toHaveLength(0);
    openThread("thr_bot_1");
    expect(slot.inspection.navigateCalls).toEqual([expect.objectContaining({
      path:"chat", options:{ subPath:"c1",replace:true },
    })]);
    fireEvent.keyDown(window, {metaKey:true,key:"3",code:"Digit3"});
    openThread("thr_work");
    fireEvent.keyDown(window, {metaKey:true,key:"2",code:"Digit2"});
    fireEvent.pointerDown(slot.getByText("Release Lead 2"));
    openThread("thr_bot_2");
    expect(slot.inspection.navigateCalls).toHaveLength(1);
    fireEvent.click(slot.getByText("Bots"));
    fireEvent.keyDown(window, {metaKey:true,key:"1",code:"Digit1"});
    openThread("thr_bot_1");
    expect(slot.inspection.navigateCalls).toHaveLength(1);
  });

  it("shows every active bot in the grid, and saves collapse separately", async () => {
    const cards = Array.from({length:8}, (_, i) => card(i + 1, i === 7 ? 2 : 0));
    const {slot} = await sidebar(cards,"c7");
    expect(slot.container.querySelectorAll(".bots-grid > .bots-tile")).toHaveLength(8);
    expect(slot.getByText("Release Lead 7")).toBeTruthy();
    expect(slot.getByText("Release Lead 8")).toBeTruthy();
    expect(slot.queryByText("All bots")).toBeNull();
    fireEvent.click(slot.getByText("Bots"));
    expect(slot.queryByText("Release Lead 7")).toBeNull();
    expect(slot.getByText("Working")).toBeTruthy();
    slot.lifecycle.unmount();
    const {slot:again} = await sidebar(cards);
    expect(again.queryByText("Release Lead 1")).toBeNull();
    expect(again.getByLabelText("New bot")).toBeTruthy();
    fireEvent.click(again.getByText("Bots"));
    expect(again.getByText("Release Lead 1")).toBeTruthy();
  });

  it("offers new bot when there are no bots and leaves all thread rows in place", async () => {
    const {slot} = await sidebar([]);
    expect(slot.getByLabelText("New bot")).toBeTruthy();
    expect(slot.container.querySelector('[data-thread-row-id="thr_bot_1"]')).toBeTruthy();
  });

  it("excludes archived bots from active sidebar and shortcuts while keeping their raw thread reserved", async () => {
    const archive = vi.fn().mockResolvedValue({ botId: "c2", archivedAt: 500, changed: true });
    const cards = [
      card(1, 0, { archivedAt: 400 }),
      card(2, 0),
      card(3, 1, { working: true }),
    ];
    const { slot } = await sidebar(cards, "c2", { archive });
    // Archived c1 is not in active Bots list or shortcuts, yet its raw thread stays reserved.
    expect(slot.queryByText("Release Lead 1")).toBeNull();
    expect(slot.queryByText("Raw bot thread")).toBeNull();
    const order = Array.from(slot.container.querySelectorAll("[data-sidebar-thread-shortcut-target]"),
      n => n.getAttribute("data-sidebar-thread-id"));
    expect(order).toEqual(["thr_bot_2", "thr_bot_3", "thr_work", "thr_active"]);
    // Discoverable entry point for archived bots.
    fireEvent.click(slot.getByText("Archived (1)"));
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ path: "chat", options: { subPath: "all/archived" } });
    expect(slot.queryByLabelText("Archive Release Lead 2")).toBeNull();
    expect(archive).not.toHaveBeenCalled();
    slot.lifecycle.unmount();

    // When all bots are archived, sidebar still shows a visible path to restore them.
    const { slot: allArchived } = await sidebar([card(1, 0, { archivedAt: 400 })]);
    expect(allArchived.queryByText("Release Lead 1")).toBeNull();
    expect(allArchived.queryByText("Raw bot thread")).toBeNull();
    fireEvent.click(allArchived.getByText("Archived (1)"));
    expect(allArchived.inspection.navigateCalls.at(-1)).toMatchObject({ path: "chat", options: { subPath: "all/archived" } });
  });
});
