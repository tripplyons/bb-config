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
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  AutoSidebarThreadList, PREVIEW_CLASS, ROW_ACTIVE_CLASS, ROW_CLASS, ROW_HOVER_CLASS,
  SECTION_CLASS, SECTION_HEADER_CLASS, SHORTCUT_CLASS, SHOW_MORE_CLASS,
} from "../shared/auto-sidebar/thread-list";
import { plainPreviewText } from "../shared/thread-preview/preview-text";
import { type Card, rpcContract } from "./rpc";
import { Avatar, directory, remember, stored } from "./ui";

export const chat = "chat";
export const useBots = () => useRpcQuery({ contract: rpcContract, method: "bots", input: {} });
const limit = 5;
const action = "inline-flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

function Row({ card, current, compact, numbered, onNavigate }: {
  card: Card; current: boolean; compact: boolean; numbered: boolean; onNavigate: () => void;
}) {
  const nav = useBbNavigate();
  const pluginId = experimental_usePluginId();
  const assigned = useSidebarThreadShortcut(card.threadId);
  const shortcut = numbered ? assigned : null;
  const preview = plainPreviewText(card.lastMessage);
  const running = card.working;
  return <div className="flex min-w-0" data-bot-row={card.id}>
    <div className={`${ROW_CLASS} items-start ${current ? ROW_ACTIVE_CLASS : ROW_HOVER_CLASS} has-[:focus-visible]:ring-1 has-[:focus-visible]:ring-ring has-[:focus-visible]:ring-inset`}>
      <a href={`/plugins/${pluginId}/${chat}/${card.id}`} aria-current={current ? "page" : undefined}
        data-sidebar-thread-shortcut-target={numbered ? "" : undefined}
        data-sidebar-thread-id={numbered ? card.threadId : undefined}
        aria-keyshortcuts={shortcut?.ariaKeyshortcuts}
        aria-label={`${card.name}, ${directory(card.checkout)}${card.needs ? `, ${card.needs} need you` : running ? ", working" : ""}`}
        title={`${card.checkout}\n${preview}`}
        className="flex min-w-0 flex-1 items-start gap-1.5 py-1 pr-1 text-left text-inherit no-underline outline-none"
        onClick={e => {
          if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
          e.preventDefault();
          nav.toPluginPanel(chat, { subPath: card.id });
          onNavigate();
        }}>
        <span className="inline-flex h-5 shrink-0 items-center">
          {card.needs || running ? <Status indicator={card.needs ? "waiting-for-input" : "runtime"}/> : <Avatar name={card.name} size={18}/>}
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="max-w-full shrink-0 truncate">{card.name}</span>
            {card.needs > 0 && <span className="shrink-0 text-xs font-medium text-primary">{card.needs} pending</span>}
            <span className="ml-auto min-w-0 max-w-[50%] truncate text-xs font-normal text-muted-foreground">{directory(card.checkout)}</span>
          </span>
          {preview && <span className={PREVIEW_CLASS}>{preview}</span>}
        </span>
      </a>
      {shortcut && <kbd className={`${SHORTCUT_CLASS} mt-1.5 group-hover/row:opacity-0 group-focus-within/row:opacity-0`}>{shortcut.label}</kbd>}
      <button type="button" aria-label={`Open ${card.name} thread`} title="Open thread"
        className={`${action} mt-0.5 ${compact ? "" : "pointer-events-none absolute right-1 bg-accent opacity-0 transition-opacity group-hover/row:pointer-events-auto group-hover/row:opacity-100 group-focus-within/row:pointer-events-auto group-focus-within/row:opacity-100"}`}
        onClick={() => { nav.toThread(card.threadId); onNavigate(); }}>
        <Icon name="MessageSquare" className="size-3.5"/>
      </button>
    </div>
  </div>;
}

type List = ReturnType<typeof useBots>;
function Bots({ list, selected, all = false, compact = false, onNavigate = () => {} }: {
  list: List; selected?: string; all?: boolean; compact?: boolean; onNavigate?: () => void;
}) {
  const { data, error, refetch } = list;
  const nav = useBbNavigate();
  const [collapsed, setCollapsed] = useState(() => !all && stored("collapsed") === "true");
  const [search, filter] = useState("");
  const needs = data?.reduce((sum, b) => sum + b.needs, 0) ?? 0;
  const rows = data?.filter((b, i) => all
    ? `${b.name} ${b.checkout} ${b.lastMessage}`.toLowerCase().includes(search.trim().toLowerCase())
    : i < limit || b.needs > 0 || b.id === selected);
  return <section aria-label="Bots" className={SECTION_CLASS}>
    <div className="flex items-center gap-0.5">
      {all ? <h2 className="flex-1 px-1.5">All bots</h2> :
        <button type="button" aria-expanded={!collapsed} className={SECTION_HEADER_CLASS} onClick={() => {
          setCollapsed(!collapsed);
          remember("collapsed", String(!collapsed));
        }}>
          <Icon name={collapsed ? "ChevronRight" : "ChevronDown"} className="size-3 shrink-0"/>
          <span className="truncate">Bots</span>
          <span className="tabular-nums text-[11px] opacity-80">{data?.length ?? "…"}</span>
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
      {all && <input type="search" aria-label="Find a bot" placeholder="Search bots" value={search} className="bots-input" onChange={e => filter(e.target.value)}/>}
      {error && <button className={SHOW_MORE_CLASS} title={error.message} onClick={() => void refetch()}>Retry loading bots</button>}
      {rows?.map(card => <Row key={card.id} numbered={!all} card={card} current={card.id === selected} compact={compact} onNavigate={onNavigate}/>)}
      {all && rows?.length === 0 && <p className="p-2 text-xs text-muted-foreground">{search ? "No matching bots" : "Use + to create a bot."}</p>}
      {data && rows && rows.length < data.length && !all &&
        <button type="button" className={SHOW_MORE_CLASS} onClick={() => { nav.toPluginPanel(chat, { subPath: "all" }); onNavigate(); }}>All bots</button>}
    </>}
  </section>;
}

export function AllBots() {
  const list = useBots();
  return <div className="bots-directory"><Bots list={list} all compact/></div>;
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
      <Bots list={list} compact={props.isCompactViewport} selected={selected} onNavigate={props.onNavigate}/>
    </div>
    <AutoSidebarThreadList {...props} reserved={reserved} collapseGroup="auto-sidebar"/>
  </>;
}
