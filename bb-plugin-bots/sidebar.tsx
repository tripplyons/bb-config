import {
  experimental_Icon as Icon,
  experimental_ThreadStatusGlyph as Status,
  experimental_usePluginId,
  experimental_useRpcQuery as useRpcQuery,
  type PluginThreadListProps,
  useBbContext,
  useBbNavigate,
  useSidebarThreadShortcut,
} from "@get-bb/plugin-sdk/app";
import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  AutoSidebarThreadList, PREVIEW_CLASS, ROW_CLASS, ROW_HOVER_CLASS,
  SECTION_CLASS, SECTION_HEADER_CLASS, SECTION_ACTION_CLASS as action, SHOW_MORE_CLASS,
} from "../shared/auto-sidebar/thread-list";
import { plainPreviewText } from "../shared/thread-preview/preview-text";
import { type Card, rpcContract } from "./rpc";
import { Avatar, Button, Problem, directory, remember, stored, useBotArchive, useDraft } from "./ui";

export const chat = "chat";
export const useBots = () => useRpcQuery({ contract: rpcContract, method: "bots", input: {} });
function subscribeSeen(update: () => void) {
  window.addEventListener("bb-bots-seen", update);
  window.addEventListener("storage", update);
  return () => {
    window.removeEventListener("bb-bots-seen", update);
    window.removeEventListener("storage", update);
  };
}

function parseOrder(value: unknown): string[] {
  return Array.isArray(value) && value.every(id => typeof id === "string") ? value : [];
}

function Tile({ card, current, onNavigate, dragging, target, setDragging, setTarget, move }: {
  dragging: string | null; target: string | null;
  setDragging: (id: string | null) => void; setTarget: (id: string | null) => void;
  move: (from: string, to: string) => void;
  card: Card; current: boolean; onNavigate: () => void;
}) {
  const nav = useBbNavigate();
  const pluginId = experimental_usePluginId();
  const shortcut = useSidebarThreadShortcut(card.threadId);
  const unread = useSyncExternalStore(subscribeSeen,
    () => card.lastReplyAt > Number(stored(`seen.${card.id}`)));
  const state = card.needs ? "waiting-for-input" : card.working ? "runtime" : undefined;
  const label = [card.name, directory(card.checkout), card.needs ? `${card.needs} need you` :
    card.working ? "working" : "", unread && "unread"].filter(Boolean).join(", ");
  function endDrag() {
    setDragging(null);
    setTarget(null);
  }
  return <a className="bots-tile" data-bot-row={card.id} draggable
    data-dragging={dragging === card.id || undefined}
    data-drop-target={target === card.id || undefined}
    onDragStart={e => {
      e.stopPropagation();
      e.dataTransfer.clearData?.();
      e.dataTransfer.setData("application/x-bb-bot", card.id);
      e.dataTransfer.effectAllowed = "move";
      setDragging(card.id);
    }}
    onDragOver={e => {
      if (!dragging) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = "move";
      setTarget(dragging === card.id ? null : card.id);
    }}
    onDragLeave={() => { if (target === card.id) setTarget(null); }}
    onDragEnd={endDrag}
    onDrop={e => {
      if (!dragging) return;
      e.preventDefault();
      e.stopPropagation();
      endDrag();
      if (dragging !== card.id) move(dragging, card.id);
    }}
    href={`/plugins/${pluginId}/${chat}/${card.id}`} aria-current={current ? "page" : undefined}
    data-sidebar-thread-shortcut-target="" data-sidebar-thread-id={card.threadId}
    aria-keyshortcuts={shortcut?.ariaKeyshortcuts} aria-label={label}
    title={shortcut ? `${label} (${shortcut.label})` : label}
    onClick={e => {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      nav.toPluginPanel(chat, { subPath: card.id });
      onNavigate();
    }}>
    <Avatar name={card.name} size="82cqi"/>
    <span className="bots-tile-name">{card.name}</span>
    {state && <span className="bots-tile-state" aria-hidden="true"><Status indicator={state} size="compact"/></span>}
    {unread && <span className="bots-tile-unread" aria-hidden="true"/>}
  </a>;
}

function Row({ card, busy, onArchiveChange }: {
  card: Card; busy: boolean; onArchiveChange: (id: string, archive: boolean) => void;
}) {
  const nav = useBbNavigate();
  const pluginId = experimental_usePluginId();
  const preview = plainPreviewText(card.lastMessage);
  const running = card.working;
  const archived = card.archivedAt !== null;
  const archiveBlocked = card.needs > 0 ? "Answer pending requests before archiving" : running ? "Stop active work before archiving" : undefined;
  return <div className="flex min-w-0" data-bot-row={card.id}>
    <div className={`${ROW_CLASS} items-start ${ROW_HOVER_CLASS} has-[:focus-visible]:ring-1 has-[:focus-visible]:ring-ring has-[:focus-visible]:ring-inset`}>
      <a href={`/plugins/${pluginId}/${chat}/${card.id}`}
        aria-label={`${card.name}, ${directory(card.checkout)}${archived ? ", archived" : card.needs ? `, ${card.needs} need you` : running ? ", working" : ""}`}
        title={`${card.checkout}\n${preview}`}
        className="flex min-w-0 flex-1 items-start gap-1.5 py-1 pr-1 text-left text-inherit no-underline outline-none"
        onClick={e => {
          if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
          e.preventDefault();
          nav.toPluginPanel(chat, { subPath: card.id });
        }}>
        <span className="inline-flex h-5 shrink-0 items-center">
          {!archived && (card.needs || running) ? <Status indicator={card.needs ? "waiting-for-input" : "runtime"}/> : <Avatar name={card.name} size={18}/>}
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="max-w-full shrink-0 truncate">{card.name}</span>
            {!archived && card.needs > 0 && <span className="shrink-0 text-xs font-medium text-primary">{card.needs} pending</span>}
            <span className="ml-auto min-w-0 max-w-[50%] truncate text-xs font-normal text-muted-foreground">{directory(card.checkout)}</span>
          </span>
          {preview && <span className={PREVIEW_CLASS}>{preview}</span>}
        </span>
      </a>
      <div className="mt-0.5 flex shrink-0 items-center gap-0.5">
        <button type="button" aria-label={`Open ${card.name} thread`} title="Open thread"
          className={action}
          onClick={() => { nav.toThread(card.threadId); }}>
          <Icon name="MessageSquare" className="size-3.5"/>
        </button>
        {!archived && <button type="button" aria-label={`Archive ${card.name}`}
          title={archiveBlocked ?? "Archive bot"} disabled={busy || Boolean(archiveBlocked)}
          className={`${action} disabled:opacity-40`}
          onClick={() => onArchiveChange(card.id, true)}>
          <Icon name="Archive" className="size-3.5"/>
        </button>}
        {archived && <Button icon="RotateCcw" label={`Restore ${card.name}`}
          className="bots-quiet" disabled={busy}
          onClick={() => onArchiveChange(card.id, false)}/>}
      </div>
    </div>
  </div>;
}

type List = ReturnType<typeof useBots>;
type Tab = "active" | "archived";
function Bots({ list, selected, all = false, tab = "active", onNavigate = () => {} }: {
  list: List; selected?: string; all?: boolean; tab?: Tab; onNavigate?: () => void;
}) {
  const { data, error, refetch } = list;
  const nav = useBbNavigate();
  const archive = useBotArchive();
  const [collapsed, setCollapsed] = useState(() => !all && stored("collapsed") === "true");
  const [search, filter] = useState("");
  const [order, saveOrder] = useDraft<string[]>("sidebarOrder", [], parseOrder);
  const [dragging, setDragging] = useState<string | null>(null);
  const [target, setTarget] = useState<string | null>(null);
  const active = useMemo(() => {
    const cards = data?.filter(b => b.archivedAt === null);
    if (all || !order.length) return cards;
    const rank = new Map(order.map((id, i) => [id, i]));
    return cards?.sort((a, b) => (rank.get(a.id) ?? order.length) - (rank.get(b.id) ?? order.length));
  }, [data, order, all]);
  function move(from: string, to: string) {
    const ids = active?.map(card => card.id);
    if (!ids) return;
    const start = ids.indexOf(from);
    const end = ids.indexOf(to);
    if (start < 0 || end < 0) return;
    ids.splice(start, 1);
    ids.splice(end, 0, from);
    saveOrder(ids);
  }
  const archived = useMemo(() => data?.filter(b => b.archivedAt !== null).sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0)), [data]);
  const needs = active?.reduce((sum, b) => sum + b.needs, 0) ?? 0;
  const source = tab === "archived" ? archived : active;
  const query = search.trim().toLowerCase();
  const rows = all && query ? source?.filter(b =>
    `${b.name} ${b.checkout} ${b.lastMessage}`.toLowerCase().includes(query)) : source;

  return <section aria-label="Bots" className={SECTION_CLASS}>
    <div className="flex items-center gap-0.5">
      {all ? <div className="bots-filters" role="group" aria-label="Bot status">
        <Button className="bots-quiet" aria-pressed={tab === "active"} onClick={() => nav.toPluginPanel(chat, {subPath: "all"})}>
          Active{active ? ` (${active.length})` : ""}
        </Button>
        <Button className="bots-quiet" aria-pressed={tab === "archived"} onClick={() => nav.toPluginPanel(chat, {subPath: "all/archived"})}>
          Archived{archived ? ` (${archived.length})` : ""}
        </Button>
      </div> :
        <button type="button" aria-expanded={!collapsed} className={SECTION_HEADER_CLASS} onClick={() => {
          setCollapsed(!collapsed);
          remember("collapsed", String(!collapsed));
        }}>
          <Icon name={collapsed ? "ChevronRight" : "ChevronDown"} className="size-3 shrink-0"/>
          <span className="truncate">Bots</span>
          <span className="tabular-nums text-[11px] opacity-80">{active?.length ?? "…"}</span>
          {collapsed && needs > 0 && <span className="ml-auto inline-flex shrink-0 items-center">
            <Status indicator="waiting-for-input" size="compact"/>
          </span>}
        </button>}
      <button type="button" className={action} aria-label="New bot" title="New bot"
        onClick={() => { nav.toPluginPanel(chat, { subPath: "new" }); onNavigate(); }}>
        <Icon name="Plus" className="size-3.5"/>
      </button>
    </div>
    {!collapsed && <>
      {all && <input type="search" aria-label="Find a bot" placeholder={tab === "archived" ? "Search archived bots" : "Search bots"} value={search} className="bots-input" onChange={e => filter(e.target.value)}/>}
      {error && <button className={SHOW_MORE_CLASS} title={error.message} onClick={() => void refetch()}>Retry loading bots</button>}
      {archive.error && <Problem message={archive.error}/>}
      {all ? rows?.map(card => <Row key={card.id} card={card}
        busy={archive.busy} onArchiveChange={archive.setArchived}/>) :
        !!rows?.length && <div className="bots-grid">
          {rows.map(card => <Tile key={card.id} card={card} current={card.id === selected} onNavigate={onNavigate}
            dragging={dragging} target={target} setDragging={setDragging} setTarget={setTarget} move={move}/>)}
        </div>}
      {all && rows?.length === 0 && <p className="p-2 text-xs text-muted-foreground">
        {query ? (tab === "archived" ? "No matching archived bots" : "No matching bots")
          : tab === "archived" ? "No archived bots."
          : archived?.length ? "No active bots. Use + to create a bot or check Archived." : "Use + to create a bot."}
      </p>}
      {!all && archived && archived.length > 0 &&
        <button type="button" className={SHOW_MORE_CLASS} onClick={() => { nav.toPluginPanel(chat, { subPath: "all/archived" }); onNavigate(); }}>Archived ({archived.length})</button>}
    </>}
  </section>;
}

export function AllBots({ tab = "active" }: { tab?: Tab }) {
  const list = useBots();
  return <div className="bots-directory"><Bots list={list} all tab={tab}/></div>;
}

// BB assigns positions and honors user bindings. Its jump opens the raw BB
// thread without clicking the link. Follow only a jump that BB actually made,
// leaving ordinary links, shortcuts to other threads, and modal dialogs alone.
function useNumberedBotJump(activeThreadId: string | null) {
  const nav = useBbNavigate();
  const section = useRef<HTMLDivElement>(null);
  const pending = useRef<{ bot: string; thread: string; until: number } | null>(null);
  useLayoutEffect(() => {
    const clear = () => { pending.current = null; };
    function keydown(e: KeyboardEvent) {
      clear();
      if (!(e.metaKey || e.ctrlKey) || e.isComposing) return;
      const n = Number(/^[1-9]$/.test(e.key) ? e.key : /^Digit([1-9])$/.exec(e.code)?.[1]);
      if (!n) return;
      const rows = section.current?.querySelectorAll<HTMLAnchorElement>("[data-sidebar-thread-shortcut-target]");
      const row = rows?.[n - 1];
      const bot = row?.closest<HTMLElement>("[data-bot-row]")?.dataset.botRow;
      const thread = row?.dataset.sidebarThreadId;
      if (bot && thread) pending.current = { bot, thread, until: performance.now() + 1500 };
    }
    window.addEventListener("keydown", keydown, true);
    window.addEventListener("pointerdown", clear, true);
    return () => {
      window.removeEventListener("keydown", keydown, true);
      window.removeEventListener("pointerdown", clear, true);
    };
  }, []);
  useLayoutEffect(() => {
    const jump = pending.current;
    if (!jump || jump.thread !== activeThreadId || jump.until < performance.now()) return;
    pending.current = null;
    nav.toPluginPanel(chat, { subPath: jump.bot, replace: true });
  }, [activeThreadId, nav]);
  return section;
}

export function ThreadList(props: PluginThreadListProps) {
  const list = useBots();
  const { experimental_pluginPanel: panel } = useBbContext();
  const plugin = experimental_usePluginId();
  const selected = panel?.pluginId === plugin && panel.path === chat ? panel.subPath.split("/")[0] : undefined;
  const section = useNumberedBotJump(props.activeThreadId);
  const reserved = useMemo(() => new Set(list.data?.map(b => b.threadId)), [list.data]);
  return <>
    <div className="px-1.5 py-1.5" ref={section}>
      <Bots list={list} selected={selected} onNavigate={props.onNavigate}/>
    </div>
    <AutoSidebarThreadList {...props} reserved={reserved} collapseGroup="auto-sidebar"/>
  </>;
}
