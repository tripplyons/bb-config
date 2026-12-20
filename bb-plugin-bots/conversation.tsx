import {
  experimental_FollowUpComposer as Composer,
  experimental_useRpcQuery as useRpcQuery,
  useBbNavigate, useRpc,
} from "@get-bb/plugin-sdk/app";
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Outline } from "./outline-panel";
import { Feed } from "./feed";
import { Settings } from "./profile";
import { Decisions } from "./questions";
import { rpcContract, type NodeView, type Room } from "./rpc";
import { Avatar, Button, Problem, ThreadLink, directory, errorText, remember, stored, useBotArchive, wire } from "./ui";

function Stop({ runId, close }: { runId: string; close: () => void }) {
  const rpc = useRpc<typeof rpcContract>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return <div className="bots-stop" role="alert">
    <p>Stop work? Changes already applied stay in your checkout.</p>
    {error && <Problem message={error}/>}
    <Button disabled={busy} onClick={close}>Keep working</Button>
    <Button disabled={busy} className="text-destructive" onClick={async () => {
      setBusy(true);
      try { await rpc.call("cancel", { runId }); close(); }
      catch (cause) { setBusy(false); setError(errorText(cause)); }
    }}>{busy ? "Stopping…" : "Stop work"}</Button>
  </div>;
}

// Observe the natural height inside the animated frame so the animation
// cannot trigger more measurements of itself.
function ComposerFrame({ placeholder, children }: { placeholder: string; children: ReactNode }) {
  const inner = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const content = inner.current;
    const frame = content?.parentElement;
    if (!content || !frame || typeof ResizeObserver === "undefined") return;
    let height = content.getBoundingClientRect().height;
    let animation: Animation | undefined;
    const observer = new ResizeObserver(() => {
      const next = content.getBoundingClientRect().height;
      if (next === height) return;
      const from = animation?.playState === "running" ? frame.getBoundingClientRect().height : height;
      height = next;
      animation?.cancel();
      if (!from || !next || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
      animation = frame.animate(
        { height: [`${from}px`, `${next}px`], overflow: ["clip", "clip"] },
        { duration: 180, easing: "cubic-bezier(0.16, 1, 0.3, 1)" },
      );
    });
    observer.observe(content);
    return () => {
      observer.disconnect();
      animation?.cancel();
    };
  }, []);
  return <div>
    <div ref={inner} data-follow-up-composer="" style={{ "--promptbox-container-compact-placeholder": JSON.stringify(placeholder) } as CSSProperties}>
      {children}
    </div>
  </div>;
}

function Chat({ room, settings, busy, onRestore, outlining, showChat }: {
  room: Room; outlining: boolean; showChat: () => void; settings: () => void; busy: boolean; onRestore: () => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const run = room.board.run;
  const archived = room.archivedAt !== null;
  const [focus, setFocus] = useState<number | null>(null);
  const [reply, quote] = useState<NodeView>();
  const [error, setError] = useState("");
  const open = archived ? [] : room.board.nodes.filter(n => n.kind === "question" && n.data.audience === "user" && n.status === "open");
  const decision = !outlining && open.some(q => q.id === focus) ? focus : null;
  const id = run.botThreadId;
  const placeholder = `Message ${room.name}…`;
  const unavailable = !id || ["unavailable", "failed"].includes(room.threads[0]?.status ?? "");
  return <div className="bots-chat">
    <Feed room={room} quote={archived ? undefined : n => { quote(n); setFocus(null); }} choose={archived ? undefined : id => { if (outlining) showChat(); setFocus(id); }}/>
    <div className="bots-dock">
      {archived ? <div className="bots-unavailable" role="status">
        <span>Restore this bot to send messages.</span>
        <Button icon="RotateCcw" className="bots-primary" disabled={busy} onClick={onRestore}>
          {busy ? "Restoring…" : "Restore"}
        </Button>
      </div> : <>
        {room.threads.filter(t => t.pending).map(t =>
          <ThreadLink key={t.id} className="bots-attention" id={t.id}>Open pending request in BB</ThreadLink>
        )}
        {!outlining && open.length > 0 && <Decisions key={run.id} questions={open} runId={run.id} focus={decision} select={setFocus} done={() => setFocus(null)}/>}
        {unavailable ? <div className="bots-unavailable">Bot thread unavailable
          <Button onClick={settings}>Switch thread</Button>
        </div> : decision === null && <>
          {reply && <div className="bots-replying">
            <span className="truncate">Replying to {reply.summary}</span>
            <Button icon="X" label="Cancel reply" className="bots-quiet" onClick={() => quote(undefined)}/>
          </div>}
          {room.outline.pending.length > 0 && <div className="bots-light">Your next message will include saved outline changes.</div>}
          {error && <Problem message={error}/>}
          <ComposerFrame placeholder={placeholder}>
            <Composer threadIds={[id]} projectId={room.projectId} environmentId={room.environmentId}
              providerId={room.bot.provider} steerable={room.threads[0]?.status === "active"}
              draftKey={`bots.${run.botId}.message`} placeholder={placeholder} submitLabel="Send message"
              onSubmit={async request => {
                setError("");
                try {
                  const seenQuestions = open.length ? Object.fromEntries(open.map(q => [q.id, Number(q.data.revision)])) : undefined;
                  await rpc.call("say", wire({ botId: run.botId, request, replyTo: reply?.id, seenQuestions }));
                  quote(undefined);
                } catch (cause) {
                  setError(errorText(cause));
                  throw cause;
                }
              }}/>
          </ComposerFrame>
        </>}
      </>}
    </div>
  </div>;
}

type Drawer = "Outline" | "Settings";
function Conversation({ room }: { room: Room }) {
  const nav = useBbNavigate();
  const archive = useBotArchive();
  const outlineKey = `outline.open.${room.board.run.botId}`;
  const [drawer, setDrawer] = useState<Drawer | undefined>(() => stored(outlineKey) === "1" ? "Outline" : undefined);
  function open(next: Drawer | undefined) {
    remember(outlineKey, next === "Outline" ? "1" : null);
    setDrawer(next);
  }
  const [stop, confirm] = useState<string>();
  const run = room.board.run;
  const archived = room.archivedAt !== null;
  const openQuestions = room.board.nodes.some(n => n.kind === "question" && n.data.audience === "user" && n.status === "open");
  const hasPending = !archived && (openQuestions || room.threads.some(t => t.pending));
  const botBusy = ["active", "pending", "starting", "stopping"].includes(room.threads[0]?.status ?? "");
  const working = !archived && run.status === "running" && (botBusy ||
    room.board.nodes.some(n => n.kind === "goal" || n.kind === "intent" || n.kind === "question" && n.status === "open"));
  const toggle = (d: Drawer) => open(drawer === d ? undefined : d);

  useEffect(() => {
    if (archived) {
      setDrawer(d => d === "Settings" ? undefined : d);
      confirm(undefined);
    }
  }, [archived]);

  const archiveTitle = hasPending ? "Answer or clear pending requests before archiving"
    : working || botBusy ? "Wait for work to finish before archiving" : "Archive bot";

  return <div className="bots-conversation" onKeyDown={e => {
    if (e.key === "Escape" && !e.defaultPrevented && (drawer || stop)) { e.preventDefault(); open(undefined); confirm(undefined); }
  }}>
    <div className="bots-top">
      <Button icon="Users" label="All bots" className="bots-quiet bots-all" onClick={() => nav.toPluginPanel("chat", {subPath:"all"})}/>
      <Avatar name={room.name} size={36}/>
      <div className="bots-title">
        <h2><ThreadLink id={run.botThreadId} title="Open bot thread">{room.name}</ThreadLink></h2>
        <p title={room.checkout}>{directory(room.checkout)}{archived && " · Archived"}</p>
      </div>
      <div className="bots-tools">
        {working && <Button icon="Square" label="Stop work" className="bots-quiet" onClick={() => confirm(stop ? undefined : run.id)}/>}
        <Button icon="List" label="Outline" className="bots-quiet" aria-pressed={drawer === "Outline"} onClick={() => toggle("Outline")}/>
        {!archived && <>
          <Button icon="Settings2" label="Settings" className="bots-quiet" aria-pressed={drawer === "Settings"} onClick={() => toggle("Settings")}/>
          <Button icon="Archive" label="Archive bot" title={archiveTitle} className="bots-quiet" disabled={archive.busy || working || botBusy || hasPending} onClick={() => void archive.setArchived(run.botId, true, run.id)}/>
        </>}
      </div>
    </div>
    {archive.error && <div className="px-3 pt-2"><Problem message={archive.error}/></div>}
    {working && stop === run.id && <Stop runId={run.id} close={() => confirm(undefined)} />}
    <div className="bots-main">
      <Chat room={room} showChat={() => open(undefined)} outlining={drawer === "Outline"} settings={() => open("Settings")} busy={archive.busy} onRestore={() => void archive.setArchived(run.botId, false)}/>
      {drawer && <aside aria-label={drawer} className="bots-drawer">
        <header><h2>{drawer}</h2><Button label="Close panel" className="bots-quiet" icon="X" onClick={() => open(undefined)}/></header>
        {drawer === "Settings" && !archived && <Settings key={run.botThreadId} room={room} close={() => open(undefined)}/>}
        {drawer === "Outline" && <Outline room={room} />}
      </aside>}
    </div>
  </div>;
}

export function Bot({ botId }: { botId: string }) {
  const query = useRpcQuery({contract: rpcContract, method: "room", input: {botId}});
  if (!query.data && !query.error) return <p className="bots-empty" role="status">Opening conversation…</p>;
  return <>
    {query.error && <Problem message={query.error.message} retry={query.refetch}/>}
    {query.data && <Conversation room={query.data}/>}
  </>;
}
