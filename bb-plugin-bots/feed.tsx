import { Markdown, useRpc } from "@get-bb/plugin-sdk/app";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { rpcContract, type NodeView, type Room, type Timeline } from "./rpc";
import { Decision } from "./questions";
import { Avatar, Button, Problem, ThreadLink, errorText, remember, stored, threadName } from "./ui";
import { cap } from "./format";

function Bubble({ name, threadId, time, self, children, actions, reference }: {
  name: string; threadId?: string | null; time: number; self?: boolean; children: ReactNode; actions?: ReactNode; reference?: string;
}) {
  const date = new Date(time);
  return <article tabIndex={-1} data-post={reference} className={self ? "bots-message bots-self" : "bots-message"}>
    {!self && <Avatar name={name} size={29} />}
    <div className="bots-bubble-wrap">
      <header>
        {!self && <ThreadLink id={threadId ?? null}>{name}</ThreadLink>}
        <time title={date.toLocaleString()} dateTime={date.toISOString()}>{date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</time>
      </header>
      {children}
      {actions}
    </div>
  </article>;
}

function Post({ botId, n, author, reply, quote }: {
  botId: string; quote?: NodeView; n: NodeView; author: (p: NodeView) => string; reply?: (n: NodeView) => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const versions = n.data.versions as string[] | undefined;
  const react = async (kind: "helpful" | "revisit") => {
    setBusy(true);
    setError("");
    try {
      await rpc.call("react", { botId, postId: n.id, reaction: n.data.reaction === kind ? null : kind });
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };
  if (n.origin === "system") return <p className="bots-event" data-post={n.id} tabIndex={-1}>{n.summary}
    {typeof n.data.previousThread === "string" && <> <ThreadLink id={n.data.previousThread}>Previous thread</ThreadLink></>}
  </p>;
  const self = n.origin === "user";
  return <Bubble name={author(n)} self={self} threadId={n.threadId} time={n.createdAt} reference={String(n.id)}
    actions={reply && <div className="bots-actions">
      <Button className="bots-quiet" icon="Reply" label="Reply with quote" onClick={() => reply(n)}/>
      {!self && <>
        <Button className="bots-quiet" disabled={busy} icon="ThumbsUp" label="Tell the bot this helped"
          aria-pressed={n.data.reaction === "helpful"} onClick={() => void react("helpful")}/>
        <Button className="bots-quiet" disabled={busy} icon="RotateCcw" label="Ask the bot to revisit this"
          aria-pressed={n.data.reaction === "revisit"} onClick={() => void react("revisit")}/>
      </>}
    </div>}>
    {quote && <button type="button" className="bots-quote" onClick={event => {
      const target = event.currentTarget.closest(".bots-feed")?.querySelector<HTMLElement>(`[data-post="${quote.id}"]`);
      target?.focus({ preventScroll: true });
      target?.scrollIntoView?.({ block: "center" });
    }}>↩ {author(quote)} · {quote.summary}</button>}
    <div className="bots-bubble"><Markdown content={n.summary}/></div>
    {versions && <details className="bots-edits"><summary>Edited</summary>
      {versions.map((text, i) => <p key={i}>{text}</p>)}
    </details>}
    {error && <Problem message={error}/>}
  </Bubble>;
}

function Report({ n }: { n: NodeView }) {
  const review = n.kind === "review";
  const pass = n.status === "complete";
  const status = review ? pass ? "Review passed" : n.status === "revise" ? "Changes requested" : "Review failed"
    : n.status === "done" ? n.data.integrated ? "Integrated" : "Done" : cap(n.status);
  const report = String(n.data.feedback || n.data.report || n.data.error || "");
  return <div className="bots-report">
    <Avatar name={threadName(n)} size={24} />
    <div>
      <ThreadLink id={n.threadId}>{threadName(n)}</ThreadLink>
      <span className={pass ? "bots-pass" : ""}> · {status}</span>
      {report ? <details>
        <summary>{review ? report : n.summary}</summary>
        <Markdown content={report} />
      </details> : <p>{n.summary}</p>}
    </div>
  </div>;
}

export function Feed({ room, quote, choose }: {
  room: Room; quote?: (p: NodeView) => void; choose?: (id: number) => void;
}) {
  const { run } = room.board;
  const rpc = useRpc<typeof rpcContract>();
  const [older, setOlder] = useState<Timeline>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const start = older ?? room.timeline;
  const items = new Map([...(older?.items ?? []), ...room.timeline.items].map(n => [n.id, n]));
  const nodes = [...items.values()];
  // Routine settings edits are already visible in the header and drawer.
  const posts = nodes.filter(p => p.kind === "post" && (p.origin !== "system" || p.data.previousThread || p.data.warning));
  const previousHeight = useRef<number | undefined>(undefined);
  const feed = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const [below, setBelow] = useState(false);
  const marker = `seen.${run.botId}`;
  const earlier = async () => {
    if (loading || !start.before) return;
    setLoading(true);
    setError("");
    try {
      const page = await rpc.call("earlier", {botId:run.botId, before:start.before});
      previousHeight.current = feed.current?.scrollHeight;
      // Retain this page while the live end of the conversation advances.
      setOlder({ ...page, items:[...page.items, ...nodes] });
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setLoading(false);
    }
  };
  const [seen] = useState(() => Number(stored(marker)) || 0);
  const [opened] = useState(Date.now);
  const members = new Map(nodes.filter(n => n.kind === "intent" || n.kind === "review").map(n => [n.id, n]));
  const member = (id: unknown) => members.get(Number(id));
  const name = (id: unknown) => { const n = member(id); return n ? threadName(n) : room.name; };
  const author = (n: NodeView) => n.origin === "user" ? "You" : String(n.data.author ?? name(n.data.intentId));
  const messages: { id: number; at: number; body: ReactNode }[] = [];
  if (start.first) messages.push({ id: 0, at: start.first.at, body:
    <Bubble name="You" time={start.first.at} self>
      <div className="bots-bubble"><Markdown content={start.first.text}/></div>
    </Bubble>
  });
  for (const p of posts) {
    messages.push({ id: p.id, at: p.createdAt, body: <Post botId={run.botId} n={p} quote={items.get(Number(p.data.replyTo))} author={author} reply={quote}/> });
  }
  for (const n of nodes) {
    if (n.kind === "question" && n.data.audience === "user") {
      messages.push({ id: n.id, at: n.createdAt, body:
        <Bubble name={author(n)} threadId={member(n.data.intentId)?.threadId ?? run.botThreadId} time={n.createdAt}>
          <Decision q={n} choose={choose && run.status === "running" ? () => choose(n.id) : undefined}/>
        </Bubble> });
    }
    if ((n.kind === "intent" || n.kind === "review") && !["running","waiting","merging","queued","skipped"].includes(n.status)) {
      messages.push({ id: n.id, at: Number(n.data.finishedAt ?? n.updatedAt), body: <Report n={n}/> });
    }
    if (n.kind === "message") {
      const paths = n.data.paths as string[] | undefined;
      messages.push({ id: n.id, at: n.createdAt, body:
        <details className="bots-peer">
          <summary>{name(n.data.fromIntent)} → {name(n.data.toIntent)} · {paths ? `Handoff ${n.status} · ${paths.join(", ")}` : n.status === "failed" ? "Message failed" : "Peer message"}</summary>
          <p>{n.summary}</p>
        </details> });
    }
  }
  // A summary is a fallback when BB has no final assistant message.
  if (run.summary && run.finishedAt && !posts.some(p => p.createdAt >= run.finishedAt! && (p.data.final || p.summary === run.summary))
      && (!start.before || (nodes[0]?.createdAt ?? 0) <= run.finishedAt)) {
    messages.push({ id: -1, at: run.finishedAt, body: <Bubble name={room.name} time={run.finishedAt} threadId={run.botThreadId}>
      <div className="bots-bubble"><Markdown content={run.summary}/></div>
    </Bubble> });
  }
  messages.sort((a,b) => a.at - b.at || a.id - b.id);
  const unread = seen ? messages.find(m => m.at > seen && m.at <= opened)?.id : undefined;
  const latest = messages.at(-1)?.at ?? run.createdAt;
  const bottom = () => {
    const panel = feed.current;
    if (panel) panel.scrollTop = panel.scrollHeight;
    pinned.current = true;
    setBelow(false);
    remember(marker, String(latest));
  };
  useLayoutEffect(() => {
    if (pinned.current) bottom();
    else setBelow(true);
  }, [latest, room.timeline.items.at(-1)?.id]);
  useLayoutEffect(() => {
    const panel = feed.current;
    if (panel && previousHeight.current != null) {
      panel.scrollTop += panel.scrollHeight - previousHeight.current;
      previousHeight.current = undefined;
    }
  }, [older]);
  useLayoutEffect(() => {
    const panel = feed.current;
    if (!panel || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (pinned.current) panel.scrollTop = panel.scrollHeight;
    });
    observer.observe(panel);
    if (panel.firstElementChild) observer.observe(panel.firstElementChild);
    return () => observer.disconnect();
  }, []);
  const last = posts.at(-1);
  const day = (at: number) => new Date(at).toLocaleDateString([], {weekday:"long", month:"short", day:"numeric"});
  return <div className="bots-feed-container">
    <div className="bots-feed" role="log" aria-label={`Conversation with ${room.name}`} ref={feed} onScroll={e => {
      const panel = e.currentTarget;
      pinned.current = panel.scrollHeight - panel.scrollTop - panel.clientHeight < 44;
      if (pinned.current) {
        remember(marker, String(latest));
        setBelow(false);
      }
    }}>
      <div className="bots-stream">
        {start.before && <div className="bots-date">
          <Button className="bots-quiet" disabled={loading} onClick={() => void earlier()}>{loading ? "Loading…" : "Earlier messages"}</Button>
          {error && <Problem message={error}/>}
        </div>}
        {messages.map((m, i) => <div key={m.id}>
          {(!i || day(messages[i - 1]!.at) !== day(m.at)) && <div className="bots-date">{day(m.at)}</div>}
          {unread === m.id && <div className="bots-divider">New</div>}
          {m.body}
        </div>)}
        {last?.origin !== "bot" && room.threads[0]?.status === "active" && <p className="bots-event bots-presence">{room.name} is working</p>}
      </div>
    </div>
    {below && <Button className="bots-below" icon="ArrowDown" onClick={bottom}>New messages</Button>}
  </div>;
}
