import { Markdown, useRpc, useSdk, type MarkdownProps } from "@get-bb/plugin-sdk/app";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { rpcContract, type NodeView, type Room, type Timeline } from "./rpc";
import { Decision } from "./questions";
import { Button, Problem, ThreadLink, errorText, remember, stored } from "./ui";

export function markSeen(marker: string, latest: number) {
  if (Number(stored(marker)) >= latest) return;
  remember(marker, String(latest));
  window.dispatchEvent(new Event("bb-bots-seen"));
}

function Bubble({ name, time, self, children, actions, reference }: {
  name: string; time: number; self?: boolean; children: ReactNode; actions?: ReactNode; reference?: string;
}) {
  const date = new Date(time);
  return <article aria-label={name} tabIndex={-1} data-post={reference} className={self ? "bots-message bots-self" : "bots-message"}>
    <div className="bots-bubble-wrap">
      <header>
        <time title={date.toLocaleString()} dateTime={date.toISOString()}>{date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</time>
      </header>
      {children}
      {actions}
    </div>
  </article>;
}

function MessageMarkdown({ content, threadId }: { content: string; threadId: string | null }) {
  const sdk = useSdk();
  const [location, setLocation] = useState<{ threadId: string; document: MarkdownProps["experimental_document"] }>();
  const source = content.includes("![") ? threadId : null;
  useEffect(() => {
    if (!source) return;
    let active = true;
    void sdk.threads.storageLocation({ threadId: source }).then(({ hostId, storageRootPath }) => {
      // A host document confines images to this thread and leaves links alone.
      // Messages have no file, so anchor relative paths at the storage root.
      if (active) setLocation({ threadId: source, document: {
        threadId: null, rootPath: storageRootPath,
        target: { kind: "host", hostId, path: `${storageRootPath}/message.md` },
      } });
    }).catch(() => {
      // Deleted threads can still show the original Markdown.
    });
    return () => { active = false; };
  }, [sdk, source]);
  return <Markdown content={content} experimental_document={location && location.threadId === source ? location.document : undefined}/>;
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
  return <Bubble name={author(n)} self={self} time={n.createdAt} reference={String(n.id)}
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
    <div className="bots-bubble"><MessageMarkdown content={n.summary} threadId={n.threadId}/></div>
    {versions && <details className="bots-edits"><summary>Edited</summary>
      {versions.map((text, i) => <p key={i}>{text}</p>)}
    </details>}
    {error && <Problem message={error}/>}
  </Bubble>;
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
  const posts = nodes.filter(p => p.kind === "post" && (p.origin === "user" || p.origin === "bot" || (p.origin === "system" && (p.data.previousThread || p.data.warning))));
  const visiblePosts = new Map(posts.map(p => [p.id, p]));
  const previousHeight = useRef<number | undefined>(undefined);
  const feed = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const lastTop = useRef(0);
  const align = (panel: HTMLDivElement) => {
    panel.scrollTop = panel.scrollHeight;
    lastTop.current = panel.scrollTop;
  };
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
  const author = (n: NodeView) => n.origin === "user" ? "You" : room.name;
  const sender = (n: NodeView) => n.origin === "user" ? "user" : `bot:${n.threadId ?? ""}`;
  const messages: { id: number; at: number; by?: string; body: ReactNode }[] = [];
  if (start.first) messages.push({ id: 0, at: start.first.at, by: "user", body:
    <Bubble name="You" time={start.first.at} self>
      <div className="bots-bubble"><Markdown content={start.first.text}/></div>
    </Bubble>
  });
  for (const p of posts) {
    messages.push({ id: p.id, at: p.createdAt, by: p.origin === "system" ? undefined : sender(p), body: <Post botId={run.botId} n={p} quote={visiblePosts.get(Number(p.data.replyTo))} author={author} reply={quote}/> });
  }
  for (const n of nodes) {
    if (n.kind === "question" && n.origin === "bot" && n.data.audience === "user") {
      messages.push({ id: n.id, at: n.createdAt, body:
        <Bubble name={author(n)} time={n.createdAt}>
          <Decision q={n} choose={choose && run.status === "running" ? () => choose(n.id) : undefined}/>
        </Bubble> });
    }
  }
  // A summary is a fallback when BB has no final assistant message.
  if (run.summary && run.finishedAt && !posts.some(p => p.createdAt >= run.finishedAt! && (p.data.final || p.summary === run.summary))
      && (!start.before || (nodes[0]?.createdAt ?? 0) <= run.finishedAt)) {
    messages.push({ id: -1, at: run.finishedAt, by: `bot:${run.botThreadId ?? ""}`, body: <Bubble name={room.name} time={run.finishedAt}>
      <div className="bots-bubble"><MessageMarkdown content={run.summary} threadId={run.botThreadId}/></div>
    </Bubble> });
  }
  messages.sort((a,b) => a.at - b.at || a.id - b.id);
  const unread = seen ? messages.find(m => m.at > seen && m.at <= opened)?.id : undefined;
  const latest = messages.at(-1)?.at ?? run.createdAt;
  const reopen = useRef<() => void>(() => {});
  const bottom = () => {
    const panel = feed.current;
    if (panel) align(panel);
    pinned.current = true;
    setBelow(false);
    markSeen(marker, latest);
  };
  useLayoutEffect(() => { reopen.current = bottom; });
  useLayoutEffect(() => {
    if (pinned.current) bottom();
    else setBelow(true);
  }, [latest, messages.at(-1)?.id]);
  useLayoutEffect(() => {
    const panel = feed.current;
    if (panel && previousHeight.current != null) {
      panel.scrollTop += panel.scrollHeight - previousHeight.current;
      lastTop.current = panel.scrollTop;
      previousHeight.current = undefined;
    }
  }, [older]);
  useLayoutEffect(() => {
    const panel = feed.current;
    if (!panel) return;
    // A cached panel can become visible again without mounting or changing messages.
    let hidden = false;
    const follow = () => {
      if (!panel.clientHeight) {
        hidden = true;
        return;
      }
      if (hidden) {
        hidden = false;
        reopen.current();
      } else if (pinned.current) align(panel);
    };
    const resize = typeof ResizeObserver !== "undefined" ? new ResizeObserver(follow) : undefined;
    resize?.observe(panel);
    if (panel.firstElementChild) resize?.observe(panel.firstElementChild);
    const visibility = typeof IntersectionObserver !== "undefined" ? new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) hidden = true;
        else follow();
      }
    }) : undefined;
    visibility?.observe(panel);
    const frame = requestAnimationFrame(follow);
    return () => {
      cancelAnimationFrame(frame);
      resize?.disconnect();
      visibility?.disconnect();
    };
  }, []);
  const last = posts.at(-1);
  const day = (at: number) => new Date(at).toLocaleDateString([], {weekday:"long", month:"short", day:"numeric"});
  const follows = (i: number) => {
    const m = messages[i]!, before = messages[i - 1];
    return !!m.by && before?.by === m.by && m.at - before.at < 300_000 && day(before.at) === day(m.at) && unread !== m.id;
  };
  return <div className="bots-feed-container">
    <div className="bots-feed" role="log" aria-label={`Conversation with ${room.name}`} ref={feed} onScroll={e => {
      const panel = e.currentTarget;
      // A scroll event from align can arrive after content grows, before resize.
      if (!panel.clientHeight || (pinned.current && panel.scrollTop === lastTop.current)) return;
      lastTop.current = panel.scrollTop;
      pinned.current = panel.scrollHeight - panel.scrollTop - panel.clientHeight <= 1;
      if (pinned.current) {
        markSeen(marker, latest);
        setBelow(false);
      }
    }}>
      <div className="bots-stream">
        {start.before && <div className="bots-date">
          <Button className="bots-quiet" disabled={loading} onClick={() => void earlier()}>{loading ? "Loading…" : "Earlier messages"}</Button>
          {error && <Problem message={error}/>}
        </div>}
        {messages.map((m, i) => <div key={m.id} className={follows(i) ? "bots-follow" : undefined}>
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
