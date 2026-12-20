import { useRpc } from "@get-bb/plugin-sdk/app";
import { useEffect, useReducer, useRef, useState } from "react";
import { z } from "zod";
import { CrewDetails } from "./details";
import { OUTLINE_RETENTION_MS, type OutlineEdit, type OutlineView, type Topic } from "./outline";
import { Decision, Decisions } from "./questions";
import { rpcContract, type Room } from "./rpc";
import { Button, Problem, errorText, useDraft, wire } from "./ui";

const editor = z.object({
  version: z.number(), id: z.number().nullable(), parent: z.number().nullable(),
  before: z.number().optional(), text: z.string().max(2000),
});
type Editor = z.infer<typeof editor>;
const folded = z.array(z.number().int().positive());

export function Outline({ room }: { room: Room }) {
  const rpc = useRpc<typeof rpcContract>();
  const { run, nodes } = room.board;
  const botId = run.botId;
  const archived = room.archivedAt !== null;
  const [saved, setSaved] = useState<OutlineView>();
  const { items: allItems, pending, version } = saved && saved.version > room.outline.version ? saved : room.outline;
  const [collapsed, fold] = useDraft<number[]>(`fold.${botId}`, [], v => folded.parse(v));
  const [draft, write] = useDraft<Editor | null>(`topic.${botId}`, null, v => editor.nullable().parse(v));
  const [zoom, focus] = useState<number | null>(null);
  const [manual, setManual] = useState(false);
  const [search, find] = useState("");
  const [decision, select] = useState<number | null>(null);
  const pendingIds = new Set(pending);
  const [error, report] = useState("");
  const [busy, wait] = useState(false);
  const [confirm, remove] = useState<number>();
  const [discard, confirmDiscard] = useState<number>();
  const now = Date.now();
  let nextExpiry = Infinity;
  function recent(time: number) {
    const expiry = time + OUTLINE_RETENTION_MS;
    if (expiry <= now) return false;
    nextExpiry = Math.min(nextExpiry, expiry);
    return true;
  }
  const current = (q: typeof nodes[number]) => {
    if (q.kind !== "question" || q.status !== "answered") return true;
    const at = q.data.answeredAt;
    return recent(typeof at === "number" && Number.isFinite(at) ? at : q.updatedAt);
  };
  const outlineNodes = nodes.filter(current);
  const questions = [...room.earlierDecisions.filter(current),
    ...outlineNodes.filter(n => n.kind === "question" && n.data.audience === "user")];
  const open = questions.filter(n => n.status === "open");
  const answered = questions.filter(n => n.status === "answered");
  const editing = !archived && draft;
  const retained = new Set(pending);
  for (const q of [...open, ...answered]) if (typeof q.data.topicId === "number") retained.add(q.data.topicId);
  if (editing) {
    if (draft.id) retained.add(draft.id);
    if (draft.parent) retained.add(draft.parent);
    if (draft.before) retained.add(draft.before);
  }

  // In reverse preorder each visible child can keep its ancestors in the tree.
  const parents = new Set<number>();
  for (const t of [...allItems].reverse()) {
    if (t.parent) parents.add(t.parent);
    if (t.done && !retained.has(t.id)) {
      // Legacy completions without a timestamp are already expired.
      if (t.completedAt === undefined || !recent(t.completedAt)) continue;
    }
    retained.add(t.id);
    if (t.parent) retained.add(t.parent);
  }
  const [tick, refresh] = useReducer(n => n + 1, 0);
  useEffect(() => {
    if (!Number.isFinite(nextExpiry)) return;
    const timer = setTimeout(refresh, Math.min(OUTLINE_RETENTION_MS, Math.max(0, nextExpiry - Date.now())));
    return () => clearTimeout(timer);
  }, [nextExpiry, tick]);

  const items = allItems.filter(t => retained.has(t.id));
  const index = new Map(items.map(t => [t.id, t]));
  const children = new Map<number | null, Topic[]>();
  for (const t of items) {
    if (!children.has(t.parent)) children.set(t.parent, []);
    children.get(t.parent)!.push(t);
  }
  // IDs increase on creation. Keep stored preorder intact for ancestry and manual moves.
  if (!manual) for (const group of children.values()) group.sort((a, b) => b.id - a.id);
  const root = zoom && index.has(zoom) ? zoom : null;
  const path: Topic[] = [];
  for (let t = root ? index.get(root) : undefined; t; t = t.parent ? index.get(t.parent) : undefined) path.unshift(t);
  const query = search.trim().toLowerCase();
  const matches = new Set<number>();
  if (query) for (const t of [...items].reverse()) {
    if (matches.has(t.id) || t.text.toLowerCase().includes(query)) {
      matches.add(t.id);
      if (t.parent) matches.add(t.parent);
    }
  }
  const active = open.find(n => n.id === decision);
  const panel = useRef<HTMLDivElement>(null);
  const visible = (id: number) => {
    let t = index.get(id);
    if (!t || (query && !matches.has(id))) return false;
    while (t.id !== root) {
      if (!t.parent) return !root;
      if (!query && collapsed.includes(t.parent)) return false;
      t = index.get(t.parent);
      if (!t) return false;
    }
    return true;
  };
  const inline = active && typeof active.data.topicId === "number" && visible(active.data.topicId);
  useEffect(() => {
    if (decision) panel.current?.scrollIntoView?.({ block: "nearest" });
  }, [decision, inline]);
  const decisions = !archived && open.length > 0 && <div ref={panel}>
    <Decisions key={run.id} questions={open} focus={active?.id ?? null} runId={run.id} select={select} done={() => select(null)}/>
  </div>;
  const stale = editing && draft.version !== version;
  function zoomTo(id: number | null) {
    find("");
    focus(id);
    if (id) fold(collapsed.filter(c => c !== id));
  }

  async function change(edit: OutlineEdit | { op: "discard" }, another = false) {
    if (busy || archived) return;
    wait(true);
    report("");
    try {
      const updated = await rpc.call("editOutline", wire({ botId, version, edit }));
      setSaved(updated);
      remove(undefined);
      if (another && edit.op === "add") write({ ...edit, id: null, text: "", version: updated.version });
      else write(null);
      if (edit.op === "move" && edit.parent) fold(collapsed.filter(c => c !== edit.parent));
    } catch (cause) { report(errorText(cause)); }
    finally { wait(false); }
  }

  const [requested, setRequested] = useState(false);
  async function send(kind: "share" | "organize") {
    wait(true);
    report("");
    try {
      const text = kind === "organize" ? "Organize the outline from our chat."
        : "Share these outline changes and flag any remaining open questions.";
      await rpc.call("say", { botId, ...(kind === "share" ? { outlineVersion: version } : {}), request: {
        mode: "queue-if-active", input: [{ type: "text", text, mentions: [] }],
      } });
      if (kind === "organize") setRequested(true);
      else {
        setSaved({ items: allItems, pending: [], version: version + 1 });
        write(null);
      }
    } catch (cause) { report(errorText(cause)); }
    finally { wait(false); }
  }

  function add(parent: number | null, before?: number) {
    find("");
    if (parent) fold(collapsed.filter(c => c !== parent));
    write({ id: null, parent, before, version, text: "" });
  }

  function renderEditor(d: Editor) {
    const save = (another = false) => {
      if (!d.text.trim() && !d.id) { write(null); return; }
      if (stale || !d.text.trim()) return;
      if (d.id) void change({ op: "edit", id: d.id, text: d.text });
      else void change({ op: "add", parent: d.parent, before: d.before, text: d.text }, another);
    };
    const siblings = (children.get(d.parent) ?? []).filter(t => visible(t.id));
    const i = siblings.findIndex(t => t.id === (d.id ?? d.before));
    // Enter leaves a fresh draft. Tab nests it under the most recent addition.
    const previous = !manual && !d.id ? siblings[0] : siblings[(i < 0 ? siblings.length : i) - 1];
    const parent = d.parent && index.get(d.parent);
    // The RPC insertion point always refers to manual order.
    const peers = parent ? items.filter(t => t.parent === parent.parent) : [];
    function indent(out: boolean) {
      if (stale || (d.id && index.get(d.id)?.text !== d.text)) return;
      const target = out ? parent && { parent: parent.parent, before: peers[peers.indexOf(parent) + 1]?.id }
        : previous && { parent: previous.id, before: undefined };
      if (!target) return;
      if (d.id) void change({ op: "move", id: d.id, ...target });
      else write({ ...d, ...target });
    }
    return <div className="bots-topic-editor">
      {!d.id && parent && <p className="bots-light truncate">Under {parent.text}</p>}
      <textarea autoFocus aria-label="Topic text" className="bots-input" rows={2} maxLength={2000}
        placeholder="Write a topic…" value={d.text} readOnly={busy} onChange={e => write({ ...d, text: e.target.value })}
        onKeyDown={e => {
          if (busy || e.nativeEvent.isComposing) return;
          if (e.key === "Escape") { e.preventDefault(); write(null); }
          if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); save(true); }
          if (e.key === "Tab" && (!d.id || index.get(d.id)?.text === d.text) &&
            (e.shiftKey ? parent : previous) && !stale) { e.preventDefault(); indent(e.shiftKey); }
        }}/>
      {stale && <p role="alert">The outline changed. Check the latest text before saving.
        {d.id && <span> Current topic: {index.get(d.id)?.text ?? "Removed"}</span>}
        <Button disabled={!!d.id && !index.has(d.id)} onClick={() => write({ ...d, version })}>Keep my draft</Button>
      </p>}
      <div className="bots-topic-actions">
        <Button disabled={busy || !!stale || !d.text.trim()} className="bots-primary" onClick={() => save()}>Save</Button>
        <Button disabled={busy} onClick={() => write(null)}>Cancel</Button>
        {(!d.id || index.get(d.id)?.text === d.text) && <>
          {previous && <Button disabled={busy || !!stale} onClick={() => indent(false)}>Indent</Button>}
          {parent && <Button disabled={busy || !!stale} onClick={() => indent(true)}>Outdent</Button>}
        </>}
      </div>
    </div>;
  }

  function branch(t: Topic, depth: number) {
    if (query && !matches.has(t.id)) return null;
    const kids = children.get(t.id) ?? [];
    const siblings = children.get(t.parent)!;
    const i = siblings.indexOf(t);
    const closed = !query && collapsed.includes(t.id);
    const disabled = busy || !!editing;
    const canMove = manual && !query && root !== t.id;
    const move = (before?: number) => change({ op: "move", id: t.id, parent: t.parent, before });
    const attached = questions.filter(q => q.data.topicId === t.id);
    return <li key={t.id}>
      <div className="bots-topic">
        {kids.length ? <Button className="bots-quiet" icon={closed ? "ChevronRight" : "ChevronDown"}
          disabled={!!query} aria-expanded={!closed} label={closed ? "Expand topic" : "Collapse topic"}
          onClick={() => fold(closed ? collapsed.filter(c => c !== t.id) : [...collapsed, t.id])}/>
          : <span className="w-7 shrink-0"/>}
        <button type="button" className="bots-dot" title="Zoom into topic" aria-label={`Zoom into ${t.text}`}
          onClick={() => zoomTo(t.id)}>•</button>
        <button type="button" className={`bots-topic-text ${t.done ? "line-through bots-light" : ""}`}
          onClick={() => { remove(undefined); if (!disabled && !archived) write({ ...t, version }); }}
          disabled={disabled || archived}>{t.text}</button>
        <small className="bots-light">{pendingIds.has(t.id) ? "Unsent" : t.by === "bot" ? "Bot" : "You"}</small>
        {!archived && <Button label="Add child" className="bots-quiet" icon="Plus" disabled={disabled} onClick={() => add(t.id)}/>}
      </div>
      {editing && draft.id === t.id && <>
        {renderEditor(draft)}
        {!stale && draft.text === t.text && <div className="bots-topic-actions">
          <Button disabled={busy} onClick={() => change({ op: "check", id: t.id, done: !t.done })}>{t.done ? "Reopen" : "Complete"}</Button>
          {canMove && i > 0 && <Button disabled={busy} onClick={() => move(siblings[i-1].id)}>Move up</Button>}
          {canMove && i < siblings.length - 1 && <Button disabled={busy} onClick={() => move(siblings[i+2]?.id)}>Move down</Button>}
          {!parents.has(t.id) && <Button disabled={busy} className="text-destructive" onClick={() => confirm === t.id ?
            change({ op: "remove", id: t.id }) : remove(t.id)}>{confirm === t.id ? "Confirm removal" : "Remove"}</Button>}
        </div>}
      </>}
      {inline && active.data.topicId === t.id && decisions}
      {attached.filter(q => q.id !== active?.id).map(q => <Decision key={q.id} q={q} showAnswer choose={archived ? undefined : () => select(q.id)}/>)}
      {!closed && kids.length > 0 && <ul className={depth < 6 ? "bots-indent" : ""}>{kids.map(k => branch(k, depth+1))}</ul>}
    </li>;
  }

  return <div className="bots-outline">
    <div className="bots-outline-bar">
      <div className="flex items-center gap-1">
        <input aria-label="Search outline" type="search" className="bots-input min-w-0" placeholder="Find a topic or #tag"
          value={search} disabled={!!editing} onChange={e => find(e.target.value)}/>
        <select aria-label="Outline order" title="Choose manual order to move topics up or down"
          className="shrink-0 bg-transparent" value={manual ? "manual" : "newest"}
          disabled={busy} onChange={e => setManual(e.target.value === "manual")}>
          <option value="newest">Newest first</option>
          <option value="manual">Manual order</option>
        </select>
        {!archived && <Button className="shrink-0" disabled={busy || !!editing} onClick={() => add(root)}>Add topic</Button>}
      </div>
      {pending.length > 0 && !archived && <div className="flex flex-wrap gap-1 items-center">
        <span className="bots-light mr-auto">Saved for your next message</span>
        {discard === version ? <>
          <Button disabled={busy} onClick={() => confirmDiscard(undefined)}>Cancel</Button>
          <Button className="text-destructive" disabled={busy} onClick={() => change({ op: "discard" })}>Discard all edits</Button>
        </> : <Button className="bots-quiet" disabled={busy || !!editing} onClick={() => confirmDiscard(version)}>Discard</Button>}
        {discard !== version && <Button className="bots-primary shrink-0" disabled={busy || (!!editing && !!draft.text.trim())} onClick={() => send("share")}>Send changes</Button>}
      </div>}
      {error && <Problem message={error}/>}
      {editing && (!draft.id || !visible(draft.id)) && renderEditor(draft)}
    </div>
    <div className="bots-branches">
      {!inline && decisions}
      {answered.filter(q => typeof q.data.topicId !== "number" || !index.has(q.data.topicId))
        .map(q => <Decision key={q.id} q={q} showAnswer/>)}
      {root && <nav aria-label="Topic path">
        <button onClick={() => zoomTo(null)}>All topics</button>
        {path.slice(0,-1).map(t => <button key={t.id} onClick={() => zoomTo(t.id)}>{t.text}</button>)}
      </nav>}
      {!allItems.length && <div className="space-y-2">
        <p className="bots-light">{room.name} updates priorities, decisions and open questions here as work progresses.</p>
        {!archived && !pending.length && (requested ? <p role="status">Asked {room.name} to organize the outline.</p> :
          <Button disabled={busy || !!editing} onClick={() => send("organize")}>Organize from chat</Button>)}
      </div>}
      {!query && !!allItems.length && !items.length && <p className="bots-light">No active or recently completed topics.</p>}
      {query && !(root ? matches.has(root) : matches.size) && <p className="bots-light">No matching topics.</p>}
      <ul>{(root ? [index.get(root)!] : children.get(null) ?? []).map(t => branch(t, 0))}</ul>
      <details className="bots-crew-details">
        <summary><span>Crew details</span> <span className="bots-light">· {run.status}</span>
          <span className="block bots-light truncate">{run.title}</span>
        </summary>
        <CrewDetails data={{ ...room.board, nodes: outlineNodes }}/>
      </details>
    </div>
  </div>;
}
