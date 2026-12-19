import { Markdown, useRpc, useSdk } from "@get-bb/plugin-sdk/app";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { rpcContract, type ChatParts, type NodeView, type Room, type Timeline } from "./rpc";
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

// BB allows one root per host document. Keep a single Markdown document
// whenever possible, splitting standalone images only for mixed roots.
function imageDocuments(content: string, storage: string, worktrees: string[], workerRoots: string[], recovered: NodeView["recoveredImages"]) {
  // Mask code while preserving offsets into the original Markdown.
  let fence = "";
  const prose = content.replace(/^[^\r\n]+/gm, line => {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!fence) {
      if (!marker || (marker[1]![0] === "`" && marker[2]!.includes("`"))) return line;
      fence = marker[1]!;
    } else if (marker && marker[1]!.startsWith(fence) && !marker[2]!.trim()) {
      fence = "";
    }
    return " ".repeat(line.length);
  });
  const images = [...prose.matchAll(/!\[[^\]\n]*\]\((?:<([^>\n]+)>|([^\s)]+))[^)\n]*\)/g)].map(match => {
    const path = match[1] ?? match[2]!;
    const workerRoot = workerRoots.find(dir => path.startsWith(dir + "/") && !path.split("/").includes(".."));
    const root = workerRoot ?? worktrees.find(dir => path.startsWith(dir + "/")) ?? storage;
    const replacement = recovered?.find(image => image.source === path);
    return { replacement, workerRoot, root, index: match.index, text: match[0] };
  });
  const root = images[0]?.root ?? storage;
  if (!images.some(image => image.workerRoot || image.replacement) && images.every(image => image.root === root)) return [{ content, root }];

  const parts = [];
  let start = 0;
  for (const image of images) {
    if (image.root === storage) continue;
    const end = image.index + image.text.length;
    if ((image.index && content[image.index - 1] !== "\n") || (end < content.length && content[end] !== "\n")) continue;
    const before = content.slice(start, image.index);
    if (before.trim()) parts.push({ content: before, root: storage });
    // Give the checkout root only to a single validated image, never surrounding Markdown.
    const asset = image.replacement;
    const alt = /^!\[([\w .-]*)\]\(/.exec(image.text);
    if (asset && alt) parts.push({ content: `![${alt[1]}](<${asset.path}>)`, root: asset.root });
    else parts.push({ content: image.text, root: image.root });
    start = end;
  }
  if (content.slice(start).trim()) parts.push({ content: content.slice(start), root: storage });
  return parts;
}

function MessageMarkdown({ content, threadId, worktrees, recovered, messageId, imageWorkerIds }: { imageWorkerIds?: string[]; recovered?: NodeView["recoveredImages"]; messageId?: string; content: string; threadId: string | null; worktrees: string[] }) {
  const sdk = useSdk();
  const [location, setLocation] = useState<{ key: string; hostId: string; storageRootPath: string; workerRoots: string[] }>();
  const source = content.includes("![") ? threadId : null;
  const key = JSON.stringify([source, imageWorkerIds]);
  useEffect(() => {
    if (!source) return;
    let active = true;
    void sdk.threads.storageLocation({ threadId: source }).then(async ({ hostId, storageRootPath }) => {
      const workers = await Promise.allSettled((imageWorkerIds ?? []).map(threadId =>
        sdk.threads.storageLocation({ threadId })));
      const workerRoots = workers.flatMap(result =>
        result.status === "fulfilled" && result.value.hostId === hostId && result.value.storageRootPath.startsWith("/") &&
        result.value.storageRootPath !== "/" ? [result.value.storageRootPath] : []);
      if (active) setLocation({ key, hostId, storageRootPath, workerRoots });
    }).catch(() => {
      // Deleted threads can still show the original Markdown.
    });
    return () => { active = false; };
  }, [sdk, source, key]);
  // BB owns fence parsing, file resolution and the isolated preview frame.
  const message = messageId && threadId
    ? { id: messageId, threadId, turnId: null, projectId: null }
    : undefined;
  if (!location || location.key !== key) return <Markdown content={content} experimental_message={message}/>;
  return imageDocuments(content, location.storageRootPath, worktrees, location.workerRoots, recovered).map(({ content, root }, index) =>
    <Markdown key={index} content={content} experimental_message={message} experimental_document={{
      threadId: null, rootPath: root,
      target: { kind: "host", hostId: location.hostId, path: `${root}/message.md` },
    }}/>);
}

// A link alone never grants file access. Only preview a simple raster filename
// that BB has already shown in this bot thread. Never route the post itself
// through the temporary directory, even when it contains other image syntax.
function ViewedPreview({ threadId, path, postedAt }: { postedAt: number; threadId: string; path: string }) {
  const sdk = useSdk();
  const [host, setHost] = useState<string>();
  useEffect(() => {
    let active = true;
    async function resolve() {
      // Posts store time, not an event cursor. Skip newer completions and
      // bound the history lookup even when the thread has years of events.
      let beforeSeq: number | undefined;
      for (let page = 0; active && page < 3; page++) {
        const events = await sdk.threads.events.list({
          threadId, beforeSeq, types: ["item/completed"], order: "desc", limit: "100",
        });
        if (!active) return;
        if (events.some(event => {
          const item = (event.data as { item?: { type?: unknown; path?: unknown } } | undefined)?.item;
          return event.createdAt <= postedAt && item?.type === "imageView" && item.path === path;
        })) {
          const { hostId } = await sdk.threads.storageLocation({ threadId });
          if (active) setHost(hostId);
          return;
        }
        if (events.length < 100) return;
        beforeSeq = events.at(-1)!.seq;
      }
    }
    void resolve().catch(() => {}); // Keep the original link if history is unavailable.
    return () => { active = false; };
  }, [sdk, threadId, path, postedAt]);
  if (!host) return null;
  const root = path.slice(0, path.lastIndexOf("/"));
  return <Markdown content={`![Image preview](${path})`} experimental_document={{
    threadId: null, rootPath: root, target: { kind: "host", hostId: host, path: `${root}/message.md` },
  }}/>;
}

function ChatImage({ projectId, part }: { projectId: string; part: { path: string } | { url: string } }) {
  const sdk = useSdk();
  const [source, setSource] = useState<string>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    // Resolve only uploaded project attachments. Never turn a path into a
    // filesystem root or fetch a remote URL when opening a conversation.
    if ("url" in part) {
      if (/^data:image\/(png|jpeg|gif|webp|avif);base64,[a-z0-9+/]+=*$/i.test(part.url)) setSource(part.url);
      else setFailed(true);
      return;
    }
    const controller = new AbortController();
    let url: string | undefined;
    void sdk.projects.attachments.read({ projectId, path: part.path, signal: controller.signal }).then(file => {
      if (controller.signal.aborted) return;
      if (!/^image\/(png|jpeg|gif|webp|avif)$/i.test(file.mimeType)) return setFailed(true);
      url = URL.createObjectURL(new Blob([new Uint8Array(file.bytes)], { type: file.mimeType }));
      setSource(url);
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [sdk, projectId, part]);
  if (failed) return <span>Image unavailable</span>;
  return source && <img className="bots-chat-image" src={source} alt="Attached image" onError={() => setFailed(true)}/>;
}

function UserMessage({ botId, projectId, postId, text }: {
  botId: string; projectId: string; postId: number; text: string;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [parts, setParts] = useState<ChatParts | null>(null);
  useEffect(() => {
    if (!text.includes("[Image]")) return;
    let active = true;
    void rpc.call("chatImages", { botId, postId }).then(result => {
      if (active) setParts(result);
    }).catch(() => {}); // Keep the saved text when history is unavailable.
    return () => { active = false; };
  }, [botId, postId, text, rpc]);
  if (!parts) return <Markdown content={text}/>;
  return parts.map((part, index) => "text" in part
    ? part.text && <Markdown key={index} content={part.text}/>
    : <ChatImage key={index} projectId={projectId} part={part}/>);
}

function Post({ projectId, botId, n, author, reply, quote }: {
  projectId: string; botId: string; quote?: NodeView; n: NodeView; author: (p: NodeView) => string; reply?: (n: NodeView) => void;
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
  const preview = !self && /(?<!!)\[[^\]\n]+\]\((\/(?:private\/)?tmp\/[\w-]+\.(?:jpe?g|png|webp|gif))\)/i.exec(n.summary)?.[1];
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
    <div className="bots-bubble">
      {self ? <UserMessage botId={botId} projectId={projectId} postId={n.id} text={n.summary}/> :
        <MessageMarkdown messageId={`bots-post-${n.id}`} imageWorkerIds={n.imageWorkerIds} recovered={n.recoveredImages} worktrees={n.imageRoots ?? []} content={n.summary} threadId={n.threadId}/>}
      {preview && n.threadId && <ViewedPreview postedAt={n.createdAt} key={`${n.threadId}:${preview}`} threadId={n.threadId} path={preview}/>}
    </div>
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
  // bots_begin records verified workspace paths, including completed workers.
  const worktrees = room.board.nodes.flatMap(({ kind, data }) =>
    (kind === "intent" || kind === "review") && data.begun === true &&
    typeof data.worktreePath === "string" && data.worktreePath.startsWith("/") && data.worktreePath !== "/"
      ? [data.worktreePath] : []);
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
      <div className="bots-bubble"><UserMessage botId={run.botId} projectId={room.projectId} postId={0} text={start.first.text}/></div>
    </Bubble>
  });
  for (const p of posts) {
    messages.push({ id: p.id, at: p.createdAt, by: p.origin === "system" ? undefined : sender(p), body: <Post projectId={room.projectId} botId={run.botId} n={p} quote={visiblePosts.get(Number(p.data.replyTo))} author={author} reply={quote}/> });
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
      <div className="bots-bubble"><MessageMarkdown messageId={`bots-summary-${run.id}`} worktrees={worktrees} content={run.summary} threadId={run.botThreadId}/></div>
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
