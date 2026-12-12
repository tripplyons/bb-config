// @vitest-environment jsdom
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeThread } from "../shared/auto-sidebar/fixture";
import type { Card } from "./rpc";

const card = (id: number, needs = 0): Card => ({
  id: `c${id}`,
  name: `Release Lead ${id}`, checkout: "/tmp/example", threadId: `thr_bot_${id}`, updatedAt: 200,
  lastMessage: "Checked **the build**", needs, working: !!needs,
});

async function sidebar(cards: Card[], current?: string) {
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
    rpc: { bots: () => cards },
    sidebarShortcuts: {thr_bot_1: {label:"⌘1", ariaKeyshortcuts:"Meta+1"}},
    sidebarThreads: { status: "ready", threads: [
      makeThread({ id: "thr_bot_1", title: "Raw bot thread" }),
      makeThread({ id: "thr_active", title: "Ordinary thread" }),
      makeThread({ id: "thr_work", title: "Build", parentThreadId: "thr_bot_1", status: "active" }),
      makeThread({ id: "thr_old", title: "Archived", isArchived: true, archivedAt: 1000 }),
    ] },
  });
  await waitFor(() => expect(slot.getByText(String(cards.length), { selector: "section[aria-label=Bots] span" })).toBeTruthy());
  return {slot, onNavigate, openThread: (id: string) => act(() => openThread(id))};
}

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

describe("Bots and threads", () => {
  it("renders bots first and keeps ordinary groups, nested crew work and selection", async () => {
    const {slot, onNavigate} = await sidebar([card(1), card(2, 1)], "c1/r1");
    expect(slot.getAllByRole("region").map(n => n.getAttribute("aria-label"))).toEqual(["Bots", "Working", "Active", "Archived"]);
    const row = slot.getByRole("link", {name:"Release Lead 1, example"});
    expect(row.getAttribute("aria-current")).toBe("page");
    expect(row.getAttribute("aria-keyshortcuts")).toBe("Meta+1");
    expect(slot.getByText("⌘1").tagName).toBe("KBD");
    const order = () => Array.from(slot.container.querySelectorAll("[data-sidebar-thread-shortcut-target]"),
      n => n.getAttribute("data-sidebar-thread-id"));
    expect(order()).toEqual(["thr_bot_1", "thr_bot_2", "thr_work", "thr_active"]);
    fireEvent.click(slot.getByText("Bots"));
    expect(order()).toEqual(["thr_work", "thr_active"]);
    fireEvent.click(slot.getByText("Bots"));
    expect(slot.queryByText("Raw bot thread")).toBeNull();
    expect(slot.getByText("1 pending")).toBeTruthy();
    expect(slot.getAllByText("Checked the build")).toHaveLength(2);
    expect(slot.container.querySelector('[data-thread-row-id="thr_work"]')).toBeTruthy();
    expect(slot.container.querySelector('[data-thread-row-id="thr_active"]')).toBeTruthy();
    fireEvent.click(slot.getByText("Release Lead 2"));
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({path:"chat",options:{subPath:"c2"}});
    fireEvent.click(slot.getByLabelText("Open Release Lead 1 thread"));
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({threadId:"thr_bot_1"});
    fireEvent.click(slot.getByLabelText("New bot"));
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({path:"chat",options:{subPath:"new"}});
    expect(onNavigate).toHaveBeenCalledTimes(3);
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
    fireEvent.pointerDown(slot.getByLabelText("Open Release Lead 2 thread"));
    openThread("thr_bot_2");
    expect(slot.inspection.navigateCalls).toHaveLength(1);
    fireEvent.click(slot.getByText("Bots"));
    fireEvent.keyDown(window, {metaKey:true,key:"1",code:"Digit1"});
    openThread("thr_bot_1");
    expect(slot.inspection.navigateCalls).toHaveLength(1);
  });

  it("keeps the list short, includes pending and selected bots, and saves collapse separately", async () => {
    const cards = Array.from({length:8}, (_, i) => card(i + 1, i === 7 ? 2 : 0));
    const {slot} = await sidebar(cards,"c7");
    expect(slot.queryByText("Release Lead 6")).toBeNull();
    expect(slot.getByText("Release Lead 7")).toBeTruthy();
    expect(slot.getByText("Release Lead 8")).toBeTruthy();
    fireEvent.click(slot.getByText("All bots"));
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({path:"chat",options:{subPath:"all"}});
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
});
