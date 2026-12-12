import {
  experimental_FollowUpComposer as Composer,
  experimental_useRpcQuery as useRpcQuery,
  useBbNavigate, useRpc,
} from "@get-bb/plugin-sdk/app";
import { useState } from "react";
import { BoardContent } from "./details";
import { Feed } from "./feed";
import { Settings } from "./profile";
import { Decisions } from "./questions";
import { rpcContract, type NodeView, type Room } from "./rpc";
import { Avatar, Button, Problem, ThreadLink, directory, errorText, threadName, wire } from "./ui";

function Crew({ room }: { room: Room }) {
  const { run, nodes } = room.board;
  const crew = nodes.filter(n => (n.kind === "intent" || n.kind === "review") && ["running", "merging", "waiting"].includes(n.status));
  const queued = nodes.filter(n => n.kind === "intent" && n.status === "queued").length;
  return <>
    {room.threads.filter(t => t.pending).map(t => {
      const node = crew.find(n => n.threadId === t.id);
      return <ThreadLink key={t.id} className="bots-attention" id={t.id}>
        {node ? threadName(node) : room.name} needs you · Open request in BB
      </ThreadLink>;
    })}
    {run.status === "running" && !!(crew.length || queued) && <div className="bots-roster" aria-label="Crew">
      {crew.map(n => <ThreadLink key={n.id} id={n.threadId} title={`${threadName(n)} · ${n.summary}`}>
        <span className={`bots-dot ${n.status === "waiting" ? "bots-wait" : "bots-live"}`}/>
        {threadName(n)}{n.status === "waiting" ? " · waiting" : n.status === "merging" ? " · checking" : ""}
      </ThreadLink>)}
      {queued > 0 && <span>{queued} queued</span>}
      <span className="ml-auto" title="Active crew members, excluding the bot">{crew.length}/{run.settings.parallel} crew</span>
    </div>}
  </>;
}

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

function Chat({ room, settings }: { room: Room; settings: () => void }) {
  const rpc = useRpc<typeof rpcContract>();
  const run = room.board.run;
  const [focus, setFocus] = useState<number | null>(null);
  const [reply, quote] = useState<NodeView>();
  const [error, setError] = useState("");
  const open = room.board.nodes.filter(n => n.kind === "question" && n.data.audience === "user" && n.status === "open");
  const decision = open.some(q => q.id === focus) ? focus : null;
  const id = run.botThreadId;
  const unavailable = !id || ["unavailable", "failed"].includes(room.threads[0]?.status ?? "");
  return <div className="bots-chat">
    <Feed room={room} quote={n => { quote(n); setFocus(null); }} choose={setFocus}/>
    <div className="bots-dock">
      <Crew room={room}/>
      {open.length > 0 && <Decisions key={run.id} questions={open} runId={run.id} focus={decision} select={setFocus} done={() => setFocus(null)}/>}
      {unavailable ? <div className="bots-unavailable">Bot thread unavailable
        <Button onClick={settings}>Switch thread</Button>
      </div> : decision === null && <>
        {reply && <div className="bots-replying">
          <span className="truncate">Replying to {reply.summary}</span>
          <Button icon="X" label="Cancel reply" className="bots-quiet" onClick={() => quote(undefined)}/>
        </div>}
        {error && <Problem message={error}/>}
        <Composer threadIds={[id]} projectId={room.projectId} environmentId={room.environmentId}
          providerId={room.bot.provider} steerable={room.threads[0]?.status === "active"}
          draftKey={`bots.${run.botId}.message`} placeholder={`Message ${room.name}…`} submitLabel="Send message"
          executionControls={<Button className="bots-quiet bots-current-model" onClick={settings} icon="SlidersHorizontal" label="Change bot settings">
            <span className="truncate">{room.bot.model || "Model"}{room.bot.reasoningLevel ? ` · ${room.bot.reasoningLevel}` : ""}</span>
          </Button>}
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
      </>}
    </div>
  </div>;
}

type Drawer = "Board" | "Settings";
function Conversation({ room }: { room: Room }) {
  const nav = useBbNavigate();
  const [drawer, open] = useState<Drawer>();
  const [stop, confirm] = useState<string>();
  const run = room.board.run;
  const working = run.status === "running" && (room.threads[0]?.status === "active" ||
    room.board.nodes.some(n => n.kind === "goal" || n.kind === "intent" || n.kind === "question" && n.status === "open"));
  const toggle = (d: Drawer) => open(drawer === d ? undefined : d);
  return <div className="bots-conversation" onKeyDown={e => {
    if (e.key === "Escape" && !e.defaultPrevented && (drawer || stop)) { e.preventDefault(); open(undefined); confirm(undefined); }
  }}>
    <div className="bots-top">
      <Button icon="Users" label="All bots" className="bots-quiet bots-all" onClick={() => nav.toPluginPanel("chat", {subPath:"all"})}/>
      <Avatar name={room.name} size={36}/>
      <div className="bots-title">
        <h2><ThreadLink id={run.botThreadId} title="Open bot thread">{room.name}</ThreadLink></h2>
        <p title={room.checkout}>{directory(room.checkout)}{room.allowCommit ? " · Commit allowed" : ""}</p>
      </div>
      <div className="bots-tools">
        {working && <Button icon="Square" label="Stop work" className="bots-quiet" onClick={() => confirm(stop ? undefined : run.id)}/>}
        <Button icon="ListChecks" label="Board" className="bots-quiet" aria-pressed={drawer === "Board"} onClick={() => toggle("Board")}/>
        <Button icon="Settings2" label="Settings" className="bots-quiet" aria-pressed={drawer === "Settings"} onClick={() => toggle("Settings")}/>
      </div>
    </div>
    {working && stop === run.id && <Stop runId={run.id} close={() => confirm(undefined)} />}
    <div className="bots-main">
      <Chat room={room} settings={() => open("Settings")}/>
      {drawer && <aside aria-label={drawer} className="bots-drawer">
        <header><h2>{drawer}</h2><Button label="Close panel" className="bots-quiet" icon="X" onClick={() => open(undefined)}/></header>
        {drawer === "Settings" && <Settings key={run.botThreadId} room={room} close={() => open(undefined)}/>}
        {drawer === "Board" && <BoardContent data={room.board} />}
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
