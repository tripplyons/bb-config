// @vitest-environment jsdom
import { makeThread } from "../shared/auto-sidebar/fixture";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { cleanup, fireEvent, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

describe("auto-sidebar thread list slot", () => {
  it("registers the experimental_threadList slot with id auto-sidebar", async () => {
    const app = await loadPluginApp(() => import("./app"));
    expect(app.threadLists).toHaveLength(1);
    expect(app.threadLists[0]?.id).toBe("auto-sidebar");
    expect(app.threadLists[0]?.title).toBe("Auto Sidebar");
  });

  it("renders Working, Active, and Archived sections, hides empty ones, keeps Archived collapsed by default, and loads every archived page", async () => {
    const app = await loadPluginApp(() => import("./app"));
    const fetchNextPage = vi.fn(async () => {});
    const onNavigate = vi.fn();

    const working = makeThread({
      id: "thr_work",
      title: "Working thread",
      status: "active",
      updatedAt: 3000,
    });
    const active = makeThread({
      id: "thr_act",
      title: "Active thread",
      updatedAt: 2000,
    });
    const archived = makeThread({
      id: "thr_arch",
      title: "Archived thread",
      isArchived: true,
      archivedAt: 1000,
    });

    const slot = renderSlot(
      app.threadLists[0]!,
      {
        activeThreadId: null,
        activeProjectId: null,
        isCompactViewport: false,
        onNavigate,
        experimental_scrollElement: document.createElement("div"),
      },
      {
        pluginId: "auto-sidebar",
        sidebarThreads: {
          status: "ready",
          threads: [working, active, archived],
          experimental_archived: {
            status: "ready",
            hasNextPage: true,
            isFetchingNextPage: false,
            isFetchNextPageError: false,
            fetchNextPage,
          },
        },
      },
    );

    expect(slot.getByText("Working thread")).toBeTruthy();
    expect(slot.getByText("Active thread")).toBeTruthy();
    expect(slot.queryByText("Archived thread")).toBeNull();

    const archivedHeader = slot.getByRole("button", { name: /Archived/i });
    expect(archivedHeader.getAttribute("aria-expanded")).toBe("false");
    // More pages exist, so the count waits instead of guessing.
    expect(within(archivedHeader).getByText("…")).toBeTruthy();
    expect(fetchNextPage).toHaveBeenCalledTimes(1);

    fireEvent.click(archivedHeader);
    expect(archivedHeader.getAttribute("aria-expanded")).toBe("true");
    expect(slot.getByText("Archived thread")).toBeTruthy();

    const persisted = JSON.parse(
      window.localStorage.getItem("bb-plugin:auto-sidebar:collapse-v1") ?? "{}",
    ) as { collapsedSections?: string[] };
    expect(persisted.collapsedSections).toEqual([]);
    expect(slot.queryByRole("button", { name: "Show more" })).toBeNull();
  });

  it("shows the exact archived count once loaded and reveals archived threads 50 at a time", async () => {
    const app = await loadPluginApp(() => import("./app"));
    const archived = Array.from({ length: 51 }, (_, index) =>
      makeThread({
        id: `thr_arch_${index}`,
        title: `Archived ${index}`,
        isArchived: true,
        archivedAt: 10_000 - index,
      }),
    );

    const slot = renderSlot(
      app.threadLists[0]!,
      {
        activeThreadId: null,
        activeProjectId: null,
        isCompactViewport: false,
        onNavigate: () => {},
        experimental_scrollElement: document.createElement("div"),
      },
      {
        pluginId: "auto-sidebar",
        sidebarThreads: {
          status: "ready",
          threads: archived,
          experimental_archived: {
            status: "ready",
            hasNextPage: false,
            isFetchingNextPage: false,
            isFetchNextPageError: false,
            fetchNextPage: async () => {},
          },
        },
      },
    );

    const archivedHeader = slot.getByRole("button", { name: /Archived/i });
    expect(within(archivedHeader).getByText("51")).toBeTruthy();
    fireEvent.click(archivedHeader);
    expect(slot.getByText("Archived 49")).toBeTruthy();
    expect(slot.queryByText("Archived 50")).toBeNull();
    fireEvent.click(slot.getByRole("button", { name: "Show more" }));
    expect(slot.getByText("Archived 50")).toBeTruthy();
    expect(slot.queryByRole("button", { name: "Show more" })).toBeNull();
  });

  it("draws idle archived rows without an archive icon", async () => {
    const app = await loadPluginApp(() => import("./app"));
    const archived = makeThread({
      id: "thr_arch",
      title: "Archived thread",
      isArchived: true,
      archivedAt: 1000,
    });
    const slot = renderSlot(
      app.threadLists[0]!,
      {
        activeThreadId: null,
        activeProjectId: null,
        isCompactViewport: false,
        onNavigate: () => {},
        experimental_scrollElement: document.createElement("div"),
      },
      { pluginId: "auto-sidebar", sidebarThreads: { status: "ready", threads: [archived] } },
    );
    fireEvent.click(slot.getByRole("button", { name: /Archived/i }));
    const link = slot.getByText("Archived thread").closest("a")!;
    // Only the title column: no glyph before it.
    expect(link.children).toHaveLength(1);
  });

  it("shows the latest reply under non-archived threads only", async () => {
    const app = await loadPluginApp(() => import("./app"));
    const timeline = vi.fn(async ({ threadId }: { threadId: string }) => ({
      rows: [
        {
          kind: "turn",
          children: [
            {
              kind: "system",
              operationKind: "reasoning",
              detail: `**Reading ${threadId}****Planning edits**`,
            },
          ],
        },
      ],
      activeThinking: null,
      activeBackgroundCommands: [],
    }));
    const active = makeThread({ id: "thr_act", title: "Active thread" });
    const archived = makeThread({
      id: "thr_arch",
      title: "Archived thread",
      isArchived: true,
      archivedAt: 1000,
    });

    const slot = renderSlot(
      app.threadLists[0]!,
      {
        activeThreadId: null,
        activeProjectId: null,
        isCompactViewport: false,
        onNavigate: () => {},
        experimental_scrollElement: document.createElement("div"),
      },
      {
        pluginId: "auto-sidebar",
        sidebarThreads: { status: "ready", threads: [active, archived] },
        sdk: { threads: { timeline } } as never,
      },
    );

    fireEvent.click(slot.getByRole("button", { name: /Archived/i }));
    const preview = await slot.findByText(/Reading thr_act/);
    expect(preview.textContent).toBe("Reading thr_act\nPlanning edits");
    expect(timeline.mock.calls.map(([args]) => args.threadId)).toEqual(["thr_act"]);
    expect(slot.queryByText(/Reading thr_arch/)).toBeNull();
  });

  it("keeps New thread available when Working is empty and collapsed", async () => {
    const app = await loadPluginApp(() => import("./app"));

    const onNavigate = vi.fn();
    const emptySlot = renderSlot(
      app.threadLists[0]!,
      {
        activeThreadId: null,
        activeProjectId: null,
        isCompactViewport: false,
        onNavigate,
        experimental_scrollElement: document.createElement("div"),
      },
      {
        pluginId: "auto-sidebar",
        sidebarThreads: {
          status: "ready",
          threads: [],
        },
      },
    );
    const toggle = emptySlot.getByRole("button", { name: "Working 0" });
    fireEvent.click(toggle);
    const create = emptySlot.getByRole("button", { name: "New thread" });
    fireEvent.click(create);
    fireEvent.click(create, { metaKey: true });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(emptySlot.inspection.navigateCalls).toEqual([
      { method: "toCompose", options: { focusPrompt: true, split: false } },
      { method: "toCompose", options: { focusPrompt: true, split: true } },
    ]);
    expect(onNavigate).toHaveBeenCalledTimes(2);
    expect(emptySlot.queryByRole("region", { name: "Active" })).toBeNull();
    expect(emptySlot.queryByRole("region", { name: "Archived" })).toBeNull();
  });

  it("transiently reveals an active archived thread without modifying localStorage", async () => {
    const app = await loadPluginApp(() => import("./app"));
    const archived = makeThread({
      id: "thr_arch_open",
      title: "Open archived",
      isArchived: true,
      archivedAt: 1500,
    });

    const slot = renderSlot(
      app.threadLists[0]!,
      {
        activeThreadId: "thr_arch_open",
        activeProjectId: null,
        isCompactViewport: false,
        onNavigate: () => {},
        experimental_scrollElement: document.createElement("div"),
      },
      {
        pluginId: "auto-sidebar",
        sidebarThreads: {
          status: "ready",
          threads: [archived],
        },
      },
    );

    expect(slot.getByText("Open archived")).toBeTruthy();
    expect(window.localStorage.getItem("bb-plugin:auto-sidebar:collapse-v1")).toBeNull();
  });

  it("supports shortcut targets, click and Cmd+click navigation, hover Archive action, menu trigger, and inline rename", async () => {
    const app = await loadPluginApp(() => import("./app"));
    const onNavigate = vi.fn();
    const archiveRun = vi.fn(async () => {});
    const updateThread = vi.fn(async () => ({}));

    const thread = makeThread({
      id: "thr_nav",
      title: "Original title",
      updatedAt: 5000,
    });

    const slot = renderSlot(
      app.threadLists[0]!,
      {
        activeThreadId: null,
        activeProjectId: null,
        isCompactViewport: false,
        onNavigate,
        experimental_scrollElement: document.createElement("div"),
      },
      {
        pluginId: "auto-sidebar",
        sidebarThreads: {
          status: "ready",
          threads: [thread],
        },
        sdk: {
          threads: {
            update: updateThread as never,
          },
        },
        threadActions: (_target, { requestRename }) => [
          {
            key: "bb--core/archive",
            pluginId: "bb--core",
            group: "4_lifecycle",
            action: {
              label: "Archive",
              icon: "Archive",
              run: archiveRun,
            },
          },
          {
            key: "bb--core/rename",
            pluginId: "bb--core",
            group: "2_organize",
            action: {
              label: "Rename",
              icon: "Pencil",
              run: async () => requestRename("thr_nav"),
            },
          },
        ],
      },
    );

    const link = slot.getByRole("link", { name: "Original title" });
    expect(link.hasAttribute("data-sidebar-thread-shortcut-target")).toBe(true);
    expect(link.getAttribute("data-sidebar-thread-id")).toBe("thr_nav");

    fireEvent.click(link);
    fireEvent.click(link, { metaKey: true });

    expect(slot.inspection.navigateCalls).toEqual([
      { method: "toThread", threadId: "thr_nav", options: undefined },
      { method: "toThread", threadId: "thr_nav", options: { split: true } },
    ]);
    expect(onNavigate).toHaveBeenCalledTimes(2);

    const archiveButton = slot.getByRole("button", { name: "Archive" });
    fireEvent.click(archiveButton);
    expect(archiveRun).toHaveBeenCalledTimes(1);

    const menuTrigger = slot.getByRole("button", { name: "Thread actions for Original title" });
    fireEvent.click(menuTrigger);
    const renameItem = slot.getByRole("menuitem", { name: "Rename" });
    fireEvent.click(renameItem);

    const renameInput = slot.getByRole("textbox", { name: "Rename Original title" });
    fireEvent.change(renameInput, { target: { value: "Updated title" } });
    fireEvent.keyDown(renameInput, { key: "Enter" });

    expect(updateThread).toHaveBeenCalledWith({
      threadId: "thr_nav",
      title: "Updated title",
    });

    // Re-open rename and cancel with Escape (must not call update again)
    fireEvent.click(slot.getByRole("button", { name: "Thread actions for Original title" }));
    fireEvent.click(slot.getByRole("menuitem", { name: "Rename" }));
    const renameInput2 = slot.getByRole("textbox", { name: "Rename Original title" });
    fireEvent.change(renameInput2, { target: { value: "Discarded title" } });
    fireEvent.keyDown(renameInput2, { key: "Escape" });

    expect(updateThread).toHaveBeenCalledTimes(1);
    expect(slot.queryByRole("textbox", { name: "Rename Original title" })).toBeNull();
  });

  it("renders indented tree line connectors for nested subagent threads", async () => {
    const app = await loadPluginApp(() => import("./app"));
    const root = makeThread({ id: "thr_root", title: "Planner", updatedAt: 1000 });
    const worker1 = makeThread({ id: "thr_w1", title: "Worker 1", parentThreadId: "thr_root", updatedAt: 3000 });
    const sub1 = makeThread({ id: "thr_s1", title: "Sub 1", parentThreadId: "thr_w1", updatedAt: 5000 });
    const sub2 = makeThread({ id: "thr_s2", title: "Sub 2", parentThreadId: "thr_w1", updatedAt: 4000 });
    const worker2 = makeThread({ id: "thr_w2", title: "Worker 2", parentThreadId: "thr_root", updatedAt: 2000 });

    const slot = renderSlot(
      app.threadLists[0]!,
      {
        activeThreadId: "thr_s1",
        activeProjectId: null,
        isCompactViewport: false,
        onNavigate: () => {},
        experimental_scrollElement: document.createElement("div"),
      },
      {
        pluginId: "auto-sidebar",
        sidebarThreads: {
          status: "ready",
          threads: [root, worker1, sub1, sub2, worker2],
        },
      },
    );

    const rowOf = (id: string) => {
      const el = slot.container.querySelector(`[data-thread-row-id="${id}"]`);
      expect(el).toBeTruthy();
      return el!;
    };

    const lines = (id: string, kind: string) =>
      rowOf(id).querySelectorAll(`[data-tree-line="${kind}"]`).length;
    const elbowWidth = (id: string) =>
      (rowOf(id).querySelector('[data-tree-line="elbow"]') as HTMLElement).style.width;

    // Root has no left gutter, but shows a parent-stem down to its expanded children.
    expect(rowOf("thr_root").querySelector("[data-tree-gutter]")).toBeNull();
    expect(lines("thr_root", "parent-stem")).toBe(1);
    expect(lines("thr_root", "elbow")).toBe(0);

    // A middle sibling has an elbow, a trunk that continues, and a stem for its own children.
    expect(lines("thr_w1", "elbow")).toBe(1);
    expect(lines("thr_w1", "trunk")).toBe(1);
    expect(lines("thr_w1", "parent-stem")).toBe(1);
    // Its chevron takes the slot, so its arm ends at the gutter and it has no spacer.
    expect(elbowWidth("thr_w1")).toBe("0.375rem");
    expect(rowOf("thr_w1").querySelector("[data-tree-spacer]")).toBeNull();

    // Grandchildren under the middle sibling carry the ancestor guide line.
    expect(lines("thr_s1", "guide")).toBe(1);
    expect(lines("thr_s1", "trunk")).toBe(1);
    expect(lines("thr_s2", "guide")).toBe(1);
    expect(lines("thr_s2", "elbow")).toBe(1);
    expect(lines("thr_s2", "trunk")).toBe(0);

    // Nested rows without children reserve the chevron slot and extend the arm across it.
    expect(elbowWidth("thr_s1")).toBe("1.625rem");
    expect(rowOf("thr_s1").querySelector("[data-tree-spacer]")).toBeTruthy();

    // Fills and borders round to different widths at a fractional zoom, so use only borders.
    for (const line of slot.container.querySelectorAll("[data-tree-line]")) {
      expect(line.className).toMatch(/\bborder-l\b/);
      expect(line.className).not.toMatch(/\bbg-|\bw-px\b|\bh-px\b/);
    }

    // The last child ends the trunk and has no parent-stem (no children).
    expect(lines("thr_w2", "elbow")).toBe(1);
    expect(lines("thr_w2", "trunk")).toBe(0);
    expect(lines("thr_w2", "parent-stem")).toBe(0);

    // Collapsing a parent removes its stem.
    fireEvent.click(slot.getByRole("button", { name: "Collapse child threads for Worker 1" }));
    expect(lines("thr_w1", "parent-stem")).toBe(0);
    expect(slot.container.querySelector('[data-thread-row-id="thr_s1"]')).toBeNull();
  });

  it("keeps rows past the indent limit on one continuous trunk", async () => {
    const app = await loadPluginApp(() => import("./app"));
    // A chain d0 > d1 > ... > d6, plus d4b, a second child of d3 that follows the chain.
    const chain = Array.from({ length: 7 }, (_, depth) =>
      makeThread({
        id: `thr_d${depth}`,
        title: `Depth ${depth}`,
        parentThreadId: depth === 0 ? null : `thr_d${depth - 1}`,
        updatedAt: 9000,
      }),
    );
    const late = makeThread({
      id: "thr_d4b",
      title: "Depth 4 b",
      parentThreadId: "thr_d3",
      updatedAt: 1000,
    });

    const slot = renderSlot(
      app.threadLists[0]!,
      {
        activeThreadId: null,
        activeProjectId: null,
        isCompactViewport: false,
        onNavigate: () => {},
        experimental_scrollElement: document.createElement("div"),
      },
      {
        pluginId: "auto-sidebar",
        sidebarThreads: { status: "ready", threads: [...chain, late] },
      },
    );

    const rowOf = (id: string) => slot.container.querySelector(`[data-thread-row-id="${id}"]`)!;
    const gutterWidth = (id: string) =>
      (rowOf(id).querySelector("[data-tree-gutter]") as HTMLElement).style.width;

    // Depths 4, 5, and 6 share one indent and one trunk, which runs on to d4b.
    expect(gutterWidth("thr_d5")).toBe(gutterWidth("thr_d4"));
    expect(gutterWidth("thr_d6")).toBe(gutterWidth("thr_d4"));
    expect(gutterWidth("thr_d4b")).toBe(gutterWidth("thr_d4"));
    for (const id of ["thr_d4", "thr_d5", "thr_d6"]) {
      expect(rowOf(id).querySelector('[data-tree-line="trunk"]')).toBeTruthy();
      // No stem: the children are not indented under this row's chevron.
      expect(rowOf(id).querySelector('[data-tree-line="parent-stem"]')).toBeNull();
    }
    expect(rowOf("thr_d4b").querySelector('[data-tree-line="trunk"]')).toBeNull();
    expect(rowOf("thr_d3").querySelector('[data-tree-line="parent-stem"]')).toBeTruthy();
  });
});
