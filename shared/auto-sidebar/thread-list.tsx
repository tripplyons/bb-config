import {
  ThreadTitle,
  experimental_Icon as BbIcon,
  experimental_ThreadActionsContextMenu as ThreadActionsContextMenu,
  experimental_ThreadActionsMenu as ThreadActionsMenu,
  experimental_ThreadStatusGlyph as ThreadStatusGlyph,
  experimental_resolveThreadStatus,
  experimental_useEnvironment,
  experimental_usePluginId,
  experimental_useSidebarThreadSplit,
  experimental_useSidebarThreads,
  experimental_useThreadActions,
  useBbNavigate,
  useSdk,
  useSidebarThreadDraft,
  useSidebarThreadDraftIds,
  useSidebarThreadRowStatus,
  useSidebarThreadRowStatuses,
  useSidebarThreadShortcut,
  type PluginSidebarThread,
  type PluginSidebarThreadRowStatus,
  type PluginThreadListProps,
} from "@get-bb/plugin-sdk/app";
import { type ClassValue, clsx } from "clsx";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import { twMerge } from "tailwind-merge";
import {
  buildAutoSections,
  collectSectionThreads,
  findActiveRevealTargets,
  flattenVisibleNodes,
  getTreeConnector,
  parsePersistedCollapseState,
  toThreadActionTarget,
  type AutoSectionId,
  type PersistedCollapseState,
  type ThreadNode,
} from "./sidebar-logic";
import { useThreadDetails } from "../thread-preview/thread-details";

function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}

const SECTION_META: readonly { id: AutoSectionId; label: string }[] = [
  { id: "working", label: "Working" },
  { id: "active", label: "Active" },
  { id: "archived", label: "Archived" },
];

/** Top-level archived threads shown before each "Show more". */
const ARCHIVED_PAGE_SIZE = 50;

/*
 * Tree connector geometry, in rem so it scales with the root font size. All lines are 1px
 * wide. Apply opacity once to the gutter so the curved elbow and trunk blend as one line.
 */
/** Horizontal indent per nesting level. */
const TREE_STEP_REM = 1.25;
/** Horizontal center of a row's chevron (pl-1.5 = 0.375rem + half of size-4 = 0.5rem). */
const TRUNK_OFFSET_REM = 0.875;
/**
 * Vertical center of a row's chevron slot (mt-1.5 = 0.375rem + half of size-4 = 0.5rem). It
 * is also the center of a row without a preview, which is min-h-7 = 1.75rem tall.
 */
const TITLE_CENTER_REM = 0.875;
/** Radius of the curve that joins a trunk to a row. It equals the gutter part of the arm. */
const ELBOW_RADIUS_REM = TREE_STEP_REM - TRUNK_OFFSET_REM;
/**
 * Width of the slot that a nested row without a chevron keeps left of its highlight box: the
 * chevron (size-4 = 1rem) plus the gap after it (gap-1 = 0.25rem). Its title lines up with
 * the titles of sibling rows that have a chevron. The arm runs across the slot.
 */
const LEAF_SLOT_REM = 1.25;
/** The vertical gap between rows (gap-0.5), which lines must bridge. */
const ROW_GAP_REM = 0.125;
const TREE_LINE_BG = "bg-muted-foreground/40";

export const SECTION_ACTION_CLASS = "inline-flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";
export const SECTION_CLASS = "flex flex-col gap-0.5";
export const SECTION_HEADER_CLASS =
  "flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-xs font-medium text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";
export const ROW_CLASS = "group/row relative flex min-h-7 min-w-0 flex-1 gap-1 rounded-md pl-1.5 pr-1 text-sm transition-colors";
export const ROW_ACTIVE_CLASS = "bg-accent font-medium text-accent-foreground";
export const ROW_HOVER_CLASS = "text-foreground hover:bg-accent focus-within:bg-accent";
export const PREVIEW_CLASS = "line-clamp-3 break-words whitespace-pre-line text-xs font-normal text-muted-foreground";
export const SHORTCUT_CLASS =
  "shrink-0 rounded border border-border bg-background px-1 py-0.5 font-mono text-[10px] leading-none text-muted-foreground";
export const SHOW_MORE_CLASS =
  "mt-0.5 flex w-full items-center justify-center rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground disabled:pointer-events-none disabled:opacity-50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

function getCollapseStorageKey(pluginId: string): string {
  return `bb-plugin:${pluginId}:collapse-v1`;
}

function readPersistedCollapseState(storageKey: string): PersistedCollapseState {
  try {
    return parsePersistedCollapseState(window.localStorage.getItem(storageKey));
  } catch {
    return parsePersistedCollapseState(null);
  }
}

function writePersistedCollapseState(
  storageKey: string,
  state: PersistedCollapseState,
): void {
  try {
    window.localStorage.setItem(storageKey, JSON.stringify(state));
  } catch {
    // Ignore storage quota or private-browsing failures.
  }
}

interface ThreadRowProps {
  thread: PluginSidebarThread;
  depth: number;
  hasChildren: boolean;
  isCollapsed: boolean;
  /** Indent levels, already limited to the maximum. Connector fields: see getTreeConnector. */
  visualDepth: number;
  /** One character for each ancestor gutter column: "1" draws a guide line, "0" does not. */
  treeGuides: string;
  trunkContinues: boolean;
  showParentStem: boolean;
  descendantThreads: readonly PluginSidebarThread[];
  hasDescendantDraft: boolean;
  descendantRowStatus: PluginSidebarThreadRowStatus | null;
  /** The latest assistant reply or thinking, shown under the title; null for none. */
  preview: string | null;
  isActive: boolean;
  isCompactViewport: boolean;
  isRenaming: boolean;
  onToggleThreadCollapse: (threadId: string) => void;
  onRequestRename: (threadId: string) => void;
  onFinishRename: () => void;
  onNavigate: () => void;
}

const ThreadRow = memo(function ThreadRow({
  thread,
  depth,
  hasChildren,
  isCollapsed,
  visualDepth,
  treeGuides,
  trunkContinues,
  showParentStem,
  descendantThreads,
  hasDescendantDraft,
  descendantRowStatus,
  preview,
  isActive,
  isCompactViewport,
  isRenaming,
  onToggleThreadCollapse,
  onRequestRename,
  onFinishRename,
  onNavigate,
}: ThreadRowProps) {
  const sdk = useSdk();
  const navigate = useBbNavigate();
  const { hasUnsubmittedDraft } = useSidebarThreadDraft(thread.id);
  const rowStatus = useSidebarThreadRowStatus(thread.id);
  const shortcut = useSidebarThreadShortcut(thread.id);
  const split = experimental_useSidebarThreadSplit(thread.id);

  const [menuOpen, setMenuOpen] = useState(false);
  const [draftTitle, setDraftTitle] = useState(() => thread.title ?? thread.displayTitle);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const cancelledRenameRef = useRef(false);

  useEffect(() => {
    if (!isRenaming) return;
    cancelledRenameRef.current = false;
    setDraftTitle(thread.title ?? thread.displayTitle);
    const input = renameInputRef.current;
    if (input !== null) {
      input.focus();
      input.select();
    }
  }, [isRenaming, thread.displayTitle, thread.title]);

  // The SDK's row has no environment lifecycle. Resolve it only when the user
  // approaches a row's actions, instead of loading every archived workspace.
  const [inspect, setInspect] = useState(false);
  const { environment } = experimental_useEnvironment(inspect ? thread.environment?.id ?? "" : "");
  const actionTarget = useMemo(() => toThreadActionTarget(thread, environment), [thread, environment]);
  const quickActions = experimental_useThreadActions(actionTarget, {
    keys: ["bb--core/archive"],
    requestRename: onRequestRename,
  });
  const archiveAction = quickActions[0]?.action ?? null;

  const resolvedStatus = experimental_resolveThreadStatus({
    thread,
    hiddenThreads: isCollapsed ? descendantThreads : [],
    hasUnsubmittedDraft: hasUnsubmittedDraft || hasDescendantDraft,
    rowStatus: rowStatus ?? descendantRowStatus,
  });

  // Archived rows get no archive icon; like other rows, they show a glyph only for a status.
  const showGlyph = resolvedStatus.indicator !== "none" || resolvedStatus.rowStatus !== null;

  const isInSplit = split.layout !== null;
  const isFocusedSplit =
    split.layout?.panes.some((pane) => pane.isMe && pane.isFocused) ?? false;
  const highlighted = isActive || isFocusedSplit || menuOpen;

  const commitRename = () => {
    if (cancelledRenameRef.current) return;
    const trimmed = draftTitle.trim();
    const current = (thread.title ?? thread.displayTitle).trim();
    onFinishRename();
    if (trimmed.length > 0 && trimmed !== current) {
      void sdk.threads.update({ threadId: thread.id, title: trimmed }).catch(() => {
        // Host surfaces errors and handles optimistic rollback.
      });
    }
  };

  const handleRenameKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      cancelledRenameRef.current = true;
      onFinishRename();
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      commitRename();
    }
  };

  const handleAnchorClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.button !== 0) return;
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) {
      if (split.isAvailable) {
        event.preventDefault();
        navigate.toThread(thread.id, { split: true });
        onNavigate();
      }
      return;
    }
    if (event.altKey || event.shiftKey) return;
    event.preventDefault();
    navigate.toThread(thread.id);
    onNavigate();
  };

  const trunkLeftRem = (visualDepth - 1) * TREE_STEP_REM + TRUNK_OFFSET_REM;

  return (
    <ThreadActionsContextMenu
      thread={actionTarget}
      requestRename={onRequestRename}
      disabled={isRenaming}
    >
      <div
        data-thread-row-id={thread.id}
        onPointerEnter={() => setInspect(true)}
        onPointerDown={() => setInspect(true)}
        onFocus={() => setInspect(true)}
        data-thread-depth={depth}
        data-menu-open={menuOpen ? "true" : undefined}
        className="relative flex items-stretch"
      >
        {visualDepth > 0 ? (
          <div
            aria-hidden="true"
            data-tree-gutter=""
            style={{ width: `${visualDepth * TREE_STEP_REM}rem` }}
            className="pointer-events-none relative shrink-0 self-stretch text-muted-foreground opacity-40 select-none"
          >
            {Array.from(treeGuides, (guide, column) =>
              guide === "1" ? (
                <span
                  key={column}
                  data-tree-line="guide"
                  style={{
                    left: `${column * TREE_STEP_REM + TRUNK_OFFSET_REM}rem`,
                    top: `-${ROW_GAP_REM}rem`,
                  }}
                  className="absolute bottom-0 w-px bg-current"
                />
              ) : null,
            )}
            {/* The trunk from the row above, curving into this row at its title line. */}
            <span
              data-tree-line="elbow"
              style={{
                left: `${trunkLeftRem}rem`,
                top: `-${ROW_GAP_REM}rem`,
                width: `${ELBOW_RADIUS_REM}rem`,
                height: `calc(${ROW_GAP_REM + TITLE_CENTER_REM}rem + 1px)`,
                borderBottomLeftRadius: `${ELBOW_RADIUS_REM}rem`,
              }}
              className="absolute border-b border-l border-current"
            />
            {trunkContinues ? (
              <span
                data-tree-line="trunk"
                style={{
                  left: `${trunkLeftRem}rem`,
                  top: `-${ROW_GAP_REM}rem`,
                }}
                className="absolute bottom-0 w-px bg-current"
              />
            ) : null}
          </div>
        ) : null}

        {visualDepth > 0 && !hasChildren ? (
          // Every connector ends at the left edge of a row's highlight box. A row with a
          // chevron starts its box at the gutter. A row without one starts it after this
          // slot, so the arm that crosses the slot never enters the box.
          <span
            aria-hidden="true"
            data-tree-spacer=""
            style={{ width: `${LEAF_SLOT_REM}rem` }}
            className="pointer-events-none relative shrink-0 self-stretch select-none"
          >
            <span
              data-tree-line="leaf-arm"
              style={{ top: `${TITLE_CENTER_REM}rem` }}
              className={cn("absolute inset-x-0 h-px", TREE_LINE_BG)}
            />
          </span>
        ) : null}

        <div
          className={cn(
            ROW_CLASS,
            // Keyboard focus on the thread link rings the whole box.
            "has-[a:focus-visible]:ring-1 has-[a:focus-visible]:ring-ring has-[a:focus-visible]:ring-inset",
            preview ? "items-start" : "items-center",
            highlighted
              ? ROW_ACTIVE_CLASS
              : isInSplit
                ? "bg-accent/40 text-foreground hover:bg-accent focus-within:bg-accent"
                : ROW_HOVER_CLASS,
          )}
        >
          {showParentStem ? (
            <span
              aria-hidden="true"
              data-tree-line="parent-stem"
              style={{ left: `${TRUNK_OFFSET_REM}rem` }}
              className={cn(
                "pointer-events-none absolute top-[1.375rem] bottom-0 w-px",
                TREE_LINE_BG,
              )}
            />
          ) : null}
        {hasChildren ? (
          <button
            type="button"
            aria-label={
              isCollapsed
                ? `Expand child threads for ${thread.displayTitle}`
                : `Collapse child threads for ${thread.displayTitle}`
            }
            aria-expanded={!isCollapsed}
            onClick={(event) => {
              event.stopPropagation();
              onToggleThreadCollapse(thread.id);
            }}
            className={cn(
              "inline-flex size-4 shrink-0 items-center justify-center rounded text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
              // Center on the title line, which has py-1 and a 1.25rem line height.
              preview && "mt-1.5",
            )}
          >
            <BbIcon
              name={isCollapsed ? "ChevronRight" : "ChevronDown"}
              className="size-3"
            />
          </button>
        ) : null}

        {isRenaming ? (
          <div className="flex min-w-0 flex-1 items-center gap-1.5 py-0.5 pr-1">
            {showGlyph ? (
              <span className="inline-flex shrink-0 items-center">
                <ThreadStatusGlyph
                  indicator={resolvedStatus.indicator}
                  rowStatus={resolvedStatus.rowStatus}
                  size="default"
                />
              </span>
            ) : null}
            <input
              ref={renameInputRef}
              type="text"
              aria-label={`Rename ${thread.displayTitle}`}
              value={draftTitle}
              onChange={(event) => setDraftTitle(event.currentTarget.value)}
              onKeyDown={handleRenameKeyDown}
              onBlur={commitRename}
              className="h-6 min-w-0 flex-1 rounded border border-border bg-background px-1.5 text-sm text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring"
            />
          </div>
        ) : (
          <a
            href={thread.href}
            data-sidebar-thread-shortcut-target=""
            data-sidebar-thread-id={thread.id}
            aria-current={isActive ? "page" : undefined}
            aria-keyshortcuts={shortcut?.ariaKeyshortcuts}
            title={thread.displayTitle}
            {...split.splitProps}
            onClick={handleAnchorClick}
            className={cn(
              "flex min-w-0 flex-1 gap-1.5 py-1 pr-1 text-inherit no-underline outline-none",
              preview ? "items-start" : "items-center",
            )}
          >
            {showGlyph ? (
              <span className="inline-flex h-5 shrink-0 items-center">
                <ThreadStatusGlyph
                  indicator={resolvedStatus.indicator}
                  rowStatus={resolvedStatus.rowStatus}
                  size="default"
                />
              </span>
            ) : null}
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="min-w-0 truncate">
                <ThreadTitle threadId={thread.id} />
              </span>
              {preview ? (
                // pre-line keeps the breaks plainPreviewText puts between reasoning headings.
                <span className={PREVIEW_CLASS}>
                  {preview}
                </span>
              ) : null}
            </span>
          </a>
        )}

        {!isRenaming && shortcut !== null ? (
          <kbd
            className={cn(
              SHORTCUT_CLASS,
              preview && "mt-1.5",
              !isCompactViewport && "group-hover/row:opacity-0 group-focus-within/row:opacity-0",
              menuOpen && !isCompactViewport && "opacity-0",
            )}
          >
            {shortcut.label}
          </kbd>
        ) : null}

        {!isRenaming ? (
          <div
            className={cn(
              "flex shrink-0 items-center gap-0.5",
              isCompactViewport
                ? "opacity-100"
                : cn(
                    "absolute right-1 z-10 rounded-md bg-accent pl-1 transition-opacity",
                    // With a preview, stay on the title line.
                    preview ? "top-0.5" : "top-1/2 -translate-y-1/2",
                    menuOpen
                      ? "pointer-events-auto opacity-100"
                      : "pointer-events-none opacity-0 group-hover/row:pointer-events-auto group-hover/row:opacity-100 group-focus-within/row:pointer-events-auto group-focus-within/row:opacity-100",
                  ),
            )}
          >
            {archiveAction !== null ? (
              <button
                type="button"
                aria-label={archiveAction.label}
                title={archiveAction.label}
                disabled={archiveAction.disabled}
                onClick={(event) => {
                  event.stopPropagation();
                  void archiveAction.run();
                }}
                className="inline-flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:text-foreground disabled:opacity-50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              >
                <BbIcon name={archiveAction.icon} className="size-3.5" />
              </button>
            ) : null}

            <ThreadActionsMenu
              thread={actionTarget}
              requestRename={onRequestRename}
              onOpenChange={setMenuOpen}
              side="bottom"
              align="end"
              trigger={(triggerProps) => (
                <button
                  {...triggerProps}
                  type="button"
                  aria-label={`Thread actions for ${thread.displayTitle}`}
                  title="Thread actions"
                  onClick={(event) => {
                    event.stopPropagation();
                    triggerProps.onClick?.(event);
                  }}
                  className={cn(
                    triggerProps.className,
                    "inline-flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                  )}
                >
                  <BbIcon
                    name="MoreHorizontal"
                    fallback="Ellipsis"
                    className="size-3.5"
                  />
                </button>
              )}
            />
          </div>
        ) : null}
        </div>
      </div>
    </ThreadActionsContextMenu>
  );
});

export function AutoSidebarThreadList({
  activeThreadId,
  isCompactViewport,
  onNavigate,
  reserved,
  collapseGroup,
}: PluginThreadListProps & {
  /** Active threads already represented in an additional section. */
  reserved?: ReadonlySet<string>;
  /** A composed list can keep the original provider's collapse choices. */
  collapseGroup?: string;
}) {
  const pluginId = experimental_usePluginId();
  const storageKey = getCollapseStorageKey(collapseGroup ?? pluginId);

  const { status, threads: allThreads, experimental_archived: archivedState } =
    experimental_useSidebarThreads({
      experimental_lifecycles: ["active", "archived"],
    });
  const threads = useMemo(() => reserved?.size
    ? allThreads.filter(thread => thread.isArchived || !reserved.has(thread.id))
    : allThreads, [allThreads, reserved]);
  const draftIds = useSidebarThreadDraftIds();
  const rowStatuses = useSidebarThreadRowStatuses();

  // Archived rows keep one line, so only the others need previews.
  const previewThreads = useMemo(() => threads.filter((thread) => !thread.isArchived), [threads]);
  const details = useThreadDetails(previewThreads);

  // The server has no archived count, so load every archived page to count them exactly.
  // A failed page waits for the Retry button.
  const archivedHasNextPage = archivedState?.hasNextPage ?? false;
  const archivedFetching = archivedState?.isFetchingNextPage ?? false;
  const archivedFetchError = archivedState?.isFetchNextPageError ?? false;
  const fetchNextArchivedPage = archivedState?.fetchNextPage;
  useEffect(() => {
    if (!archivedHasNextPage || archivedFetching || archivedFetchError || !fetchNextArchivedPage)
      return;
    void fetchNextArchivedPage();
  }, [archivedHasNextPage, archivedFetching, archivedFetchError, fetchNextArchivedPage]);
  const archivedComplete = archivedState === null || !archivedHasNextPage;
  const [archivedLimit, setArchivedLimit] = useState(ARCHIVED_PAGE_SIZE);

  const [persistedCollapse, setPersistedCollapse] = useState<PersistedCollapseState>(() =>
    readPersistedCollapseState(storageKey),
  );
  const [revealedSections, setRevealedSections] = useState<Set<AutoSectionId>>(
    () => new Set(),
  );
  const [revealedThreads, setRevealedThreads] = useState<Set<string>>(() => new Set());
  const [renamingThreadId, setRenamingThreadId] = useState<string | null>(null);
  const lastRevealedActiveThreadRef = useRef<string | null>(null);
  const previousStorageKeyRef = useRef(storageKey);

  useEffect(() => {
    if (previousStorageKeyRef.current !== storageKey) {
      previousStorageKeyRef.current = storageKey;
      setPersistedCollapse(readPersistedCollapseState(storageKey));
    }
  }, [storageKey]);

  const sections = useMemo(
    () => buildAutoSections(threads, rowStatuses),
    [threads, rowStatuses],
  );

  const revealTargets = useMemo(
    () => findActiveRevealTargets(sections, activeThreadId),
    [sections, activeThreadId],
  );

  useEffect(() => {
    if (activeThreadId === null) {
      lastRevealedActiveThreadRef.current = null;
      setRevealedSections((prev) => (prev.size === 0 ? prev : new Set()));
      setRevealedThreads((prev) => (prev.size === 0 ? prev : new Set()));
      return;
    }

    if (revealTargets.sectionId === null) {
      return;
    }

    if (lastRevealedActiveThreadRef.current === activeThreadId) {
      return;
    }

    lastRevealedActiveThreadRef.current = activeThreadId;
    setRevealedSections(new Set([revealTargets.sectionId]));
    setRevealedThreads(new Set(revealTargets.ancestorThreadIds));
  }, [activeThreadId, revealTargets]);

  const persistedCollapsedSections = useMemo(
    () => new Set<AutoSectionId>(persistedCollapse.collapsedSections),
    [persistedCollapse.collapsedSections],
  );
  const persistedCollapsedThreads = useMemo(
    () => new Set<string>(persistedCollapse.collapsedThreads),
    [persistedCollapse.collapsedThreads],
  );

  const effectiveCollapsedThreads = useMemo(() => {
    if (revealedThreads.size === 0) return persistedCollapsedThreads;
    const next = new Set<string>();
    for (const id of persistedCollapsedThreads) {
      if (!revealedThreads.has(id)) {
        next.add(id);
      }
    }
    return next;
  }, [persistedCollapsedThreads, revealedThreads]);

  const toggleSectionCollapse = useCallback(
    (sectionId: AutoSectionId) => {
      const currentlyCollapsed =
        persistedCollapsedSections.has(sectionId) && !revealedSections.has(sectionId);
      const nextCollapsed = !currentlyCollapsed;

      setRevealedSections((prev) => {
        if (!prev.has(sectionId)) return prev;
        const next = new Set(prev);
        next.delete(sectionId);
        return next;
      });

      setPersistedCollapse((prev) => {
        const nextSet = new Set(prev.collapsedSections);
        if (nextCollapsed) {
          nextSet.add(sectionId);
        } else {
          nextSet.delete(sectionId);
        }
        const nextState: PersistedCollapseState = {
          collapsedSections: Array.from(nextSet),
          collapsedThreads: prev.collapsedThreads,
        };
        writePersistedCollapseState(storageKey, nextState);
        return nextState;
      });
    },
    [persistedCollapsedSections, revealedSections, storageKey],
  );

  const toggleThreadCollapse = useCallback(
    (threadId: string) => {
      const currentlyCollapsed =
        persistedCollapsedThreads.has(threadId) && !revealedThreads.has(threadId);
      const nextCollapsed = !currentlyCollapsed;

      setRevealedThreads((prev) => {
        if (!prev.has(threadId)) return prev;
        const next = new Set(prev);
        next.delete(threadId);
        return next;
      });

      setPersistedCollapse((prev) => {
        const nextSet = new Set(prev.collapsedThreads);
        if (nextCollapsed) {
          nextSet.add(threadId);
        } else {
          nextSet.delete(threadId);
        }
        const nextState: PersistedCollapseState = {
          collapsedSections: prev.collapsedSections,
          collapsedThreads: Array.from(nextSet),
        };
        writePersistedCollapseState(storageKey, nextState);
        return nextState;
      });
    },
    [persistedCollapsedThreads, revealedThreads, storageKey],
  );

  const handleRequestRename = useCallback((threadId: string) => {
    setRenamingThreadId(threadId);
  }, []);

  const handleFinishRename = useCallback(() => {
    setRenamingThreadId(null);
  }, []);

  const sectionEntries: readonly {
    id: AutoSectionId;
    label: string;
    nodes: readonly ThreadNode[];
  }[] = SECTION_META.map((meta) => ({
    ...meta,
    nodes: sections[meta.id],
  }));

  const navigate = useBbNavigate();
  const visibleSections = sectionEntries.filter(
    (entry) => entry.id === "working" || entry.nodes.length > 0,
  );

  if (sectionEntries.every((entry) => entry.nodes.length === 0)) {
    if (status === "loading") {
      return (
        <div role="status" className="px-3 py-4 text-xs text-muted-foreground">
          Loading threads…
        </div>
      );
    }
    if (status === "error") {
      return (
        <div role="status" className="px-3 py-4 text-xs text-muted-foreground">
          Could not load threads.
        </div>
      );
    }
  }

  return (
    <div className="flex flex-col gap-3 px-1.5 py-1.5">
      {visibleSections.map((section) => {
        const isCollapsed =
          persistedCollapsedSections.has(section.id) && !revealedSections.has(section.id);
        const allSectionThreads = collectSectionThreads(section.nodes);
        // Until every archived page is in, the count would be short, so show none.
        const countReady = section.id !== "archived" || archivedComplete;
        const totalCount = countReady ? String(allSectionThreads.length) : "…";
        // Archived threads show a page at a time; the limit counts top-level threads.
        const shownNodes =
          section.id === "archived" ? section.nodes.slice(0, archivedLimit) : section.nodes;
        const hasHiddenArchived =
          section.id === "archived" && section.nodes.length > archivedLimit;

        const rollupStatus =
          isCollapsed && section.id !== "archived"
            ? experimental_resolveThreadStatus({
                thread: null,
                hiddenThreads: allSectionThreads,
                hasUnsubmittedDraft: allSectionThreads.some((t) => draftIds.has(t.id)),
                rowStatus:
                  allSectionThreads
                    .map((t) => rowStatuses.get(t.id) ?? null)
                    .find((s) => s !== null) ?? null,
              })
            : null;
        const showRollupGlyph =
          rollupStatus !== null &&
          (rollupStatus.indicator !== "none" || rollupStatus.rowStatus !== null);

        const rows = isCollapsed
          ? []
          : flattenVisibleNodes(shownNodes, effectiveCollapsedThreads);

        return (
          <section key={section.id} aria-label={section.label} className={SECTION_CLASS}>
            <div className="flex items-center gap-0.5">
              <button
                type="button"
                aria-expanded={!isCollapsed}
                onClick={() => toggleSectionCollapse(section.id)}
                className={SECTION_HEADER_CLASS}
              >
                <BbIcon
                  name={isCollapsed ? "ChevronRight" : "ChevronDown"}
                  className="size-3 shrink-0"
                />
                <span className="truncate">{section.label}</span>
                <span
                  className="tabular-nums text-[11px] opacity-80"
                  aria-label={countReady ? undefined : "Counting"}
                >
                  {totalCount}
                </span>
                {showRollupGlyph && rollupStatus !== null ? (
                  <span className="ml-auto inline-flex shrink-0 items-center">
                    <ThreadStatusGlyph
                      indicator={rollupStatus.indicator}
                      rowStatus={rollupStatus.rowStatus}
                      size="compact"
                    />
                  </span>
                ) : null}
              </button>
              {section.id === "working" && (
                <button
                  type="button"
                  className={SECTION_ACTION_CLASS}
                  data-working-new-thread=""
                  aria-label="New thread"
                  title="New thread"
                  onClick={(event) => {
                    navigate.toCompose({ focusPrompt: true, split: event.metaKey || event.ctrlKey });
                    onNavigate();
                  }}
                >
                  <BbIcon name="Plus" className="size-3.5" />
                </button>
              )}
            </div>

            {!isCollapsed ? (
              <div className="flex flex-col gap-0.5">
                {rows.map((row) => {
                  const hasDescendantDraft =
                    row.isCollapsed && row.descendantThreads.some((d) => draftIds.has(d.id));
                  const descendantRowStatus = row.isCollapsed
                    ? (row.descendantThreads
                        .map((d) => rowStatuses.get(d.id) ?? null)
                        .find((s) => s !== null) ?? null)
                    : null;
                  const connector = getTreeConnector(row);

                  return (
                    <ThreadRow
                      key={row.node.thread.id}
                      thread={row.node.thread}
                      depth={row.depth}
                      hasChildren={row.hasChildren}
                      isCollapsed={row.isCollapsed}
                      visualDepth={connector.visualDepth}
                      treeGuides={connector.guides.map((on) => (on ? "1" : "0")).join("")}
                      trunkContinues={connector.trunkContinues}
                      showParentStem={connector.showParentStem}
                      descendantThreads={row.descendantThreads}
                      hasDescendantDraft={hasDescendantDraft}
                      descendantRowStatus={descendantRowStatus}
                      preview={
                        row.node.thread.isArchived
                          ? null
                          : (details.get(row.node.thread.id)?.preview ?? null)
                      }
                      isActive={row.node.thread.id === activeThreadId}
                      isCompactViewport={isCompactViewport}
                      isRenaming={renamingThreadId === row.node.thread.id}
                      onToggleThreadCollapse={toggleThreadCollapse}
                      onRequestRename={handleRequestRename}
                      onFinishRename={handleFinishRename}
                      onNavigate={onNavigate}
                    />
                  );
                })}

                {hasHiddenArchived ? (
                  <button
                    type="button"
                    onClick={() => setArchivedLimit((limit) => limit + ARCHIVED_PAGE_SIZE)}
                    className={SHOW_MORE_CLASS}
                  >
                    Show more
                  </button>
                ) : null}
                {section.id === "archived" && archivedFetchError ? (
                  <button
                    type="button"
                    disabled={archivedFetching}
                    onClick={() => {
                      void fetchNextArchivedPage?.();
                    }}
                    className={SHOW_MORE_CLASS}
                  >
                    {archivedFetching ? "Loading…" : "Retry loading archived"}
                  </button>
                ) : null}
              </div>
            ) : null}
          </section>
        );
      })}
    </div>
  );
}
