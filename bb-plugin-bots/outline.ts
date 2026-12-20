import { z } from "zod";

export const OUTLINE_RETENTION_MS = 86_400_000;

const id = z.number().int().positive();
const version = z.number().int().nonnegative();
const text = z.string().trim().min(1).max(2000);
const location = { parent: id.nullable(), before: id.optional() };
export const outlineEdit = z.discriminatedUnion("op", [
  z.object({ op: z.literal("add"), text, ...location }),
  z.object({ op: z.literal("edit"), id, text }),
  z.object({ op: z.literal("check"), id, done: z.boolean() }),
  z.object({ op: z.literal("move"), id, ...location }),
  z.object({ op: z.literal("remove"), id }),
]);
export type OutlineEdit = z.infer<typeof outlineEdit>;
const topic = z.object({ id, parent: id.nullable(), text, done: z.boolean(), completedAt: z.number().int().nonnegative().optional(), by: z.enum(["user", "bot"]) });
export type Topic = z.infer<typeof topic>;
const topics = z.array(topic).max(2000);
export const outlineView = z.object({ version, items: topics, pending: z.array(id) });
export type OutlineView = z.infer<typeof outlineView>;

// The bot sees only published items and revisions. The editor's version also
// advances for private changes, so another window can't overwrite a draft.
export const outlineState = z.object({
  version, revision: version, next: id, published: topics, draft: topics.nullable(),
  history: z.array(z.object({ revision: version, ids: z.array(id) })).max(32),
});
export type OutlineState = z.infer<typeof outlineState>;
export function emptyOutline(): OutlineState {
  return { version: 0, revision: 0, next: 1, published: [], draft: null, history: [] };
}

export class OutlineError extends Error {}

function apply(items: Topic[], edit: OutlineEdit, next: number, by: Topic["by"], now: number): Topic[] {
  const rows = [...items];
  const index = edit.op === "add" ? -1 : rows.findIndex(t => t.id === edit.id);
  const item = rows[index];
  if (edit.op !== "add" && !item) throw new OutlineError("Topic no longer exists.");
  switch (edit.op) {
    case "edit": rows[index] = { ...item, by, text: edit.text }; break;
    case "check": {
      const updated = { ...item, by, done: edit.done };
      if (!edit.done) delete updated.completedAt;
      else if (!item.done) updated.completedAt = now;
      rows[index] = updated;
      break;
    }
    case "remove":
      if (rows.some(t => t.parent === item.id)) throw new OutlineError("Move or remove child topics first.");
      rows.splice(index, 1);
      break;
    case "move":
    case "add": {
      const { parent, before } = edit;
      if (item) rows.splice(index, 1);
      const row = edit.op === "add" ? { id: next, parent, text: edit.text, done: false, by } : { ...item, parent, by };
      const at = before === undefined ? rows.length : rows.findIndex(t => t.id === before && t.parent === parent);
      if (at < 0) throw new OutlineError("Choose a sibling as the insertion point.");
      rows.splice(at, 0, row);
      break;
    }
  }
  // Canonical preorder also detects cycles and missing parents.
  const children = new Map<number | null, Topic[]>();
  for (const t of rows) {
    if (!children.has(t.parent)) children.set(t.parent, []);
    children.get(t.parent)!.push(t);
  }
  const ordered: Topic[] = [];
  function visit(parent: number | null) {
    for (const t of children.get(parent) ?? []) { ordered.push(t); visit(t.id); }
  }
  visit(null);
  if (ordered.length !== rows.length) throw new OutlineError("Choose a parent outside this branch.");
  if (ordered.length > 2000 || JSON.stringify(ordered).length > 500000) {
    throw new OutlineError("Outline full. Shorten or remove some topics.");
  }
  return ordered;
}

function positioned(items: Topic[]) {
  const previous = new Map<number | null, number>();
  return items.map(t => {
    const after = previous.get(t.parent) ?? null;
    previous.set(t.parent, t.id);
    return { ...t, after };
  });
}

function changed(old: Topic[], items: Topic[]) {
  const saved = new Map(positioned(old).map(t => [t.id, t]));
  const ids: number[] = [];
  for (const t of positioned(items)) {
    const was = saved.get(t.id);
    if (!was || t.text !== was.text || t.done !== was.done || t.completedAt !== was.completedAt || t.parent !== was.parent || t.after !== was.after) ids.push(t.id);
    saved.delete(t.id);
  }
  return [...ids, ...saved.keys()];
}

export function editorView(state: OutlineState): OutlineView {
  const { version, draft, published } = state;
  return { version, items: draft ?? published, pending: draft ? changed(published, draft) : [] };
}

function publish(state: OutlineState, items: Topic[], draft: Topic[] | null) {
  const revision = state.revision + 1;
  const ids = changed(state.published, items);
  const history = [...state.history.slice(-31), { revision, ids }];
  return { ...state, published: items, revision, history, draft, version: state.version + 1 };
}

export function editOutline(state: OutlineState, edit: OutlineEdit, by: "user" | "bot"): OutlineState {
  const now = Date.now();
  const next = state.next + Number(edit.op === "add");
  const { published, draft } = state;
  if (by === "user") {
    const items = apply(draft ?? published, edit, state.next, by, now);
    return { ...state, version: state.version + 1, next, draft: changed(published, items).length ? items : null };
  }
  const items = apply(published, edit, state.next, by, now);
  // Apply unrelated bot updates to both copies. Never leak private text or
  // silently discard it when a competing edit reaches the same topic.
  if (draft && edit.op !== "add" && changed(published, draft).includes(edit.id)) {
    throw new OutlineError("This topic has pending edits. Leave it for the user.");
  }
  const merged = draft && apply(draft, edit, state.next, by, now);
  return publish({ ...state, next }, items, merged);
}

export function shareOutline(state: OutlineState) {
  if (!state.draft) throw new OutlineError("There are no changes to send.");
  return publish(state, state.draft, null);
}

// Return the net state of changed topics, including moves and deletions.
// Fall back to a full snapshot when the caller's cursor has aged out.
export function readOutline(state: OutlineState, since?: number) {
  const { revision, published, history } = state;
  if (since === undefined || since > revision || since < revision - history.length) {
    return { revision, full: true, items: published };
  }
  const ids = new Set(history.filter(h => h.revision > since).flatMap(h => h.ids));
  const items = positioned(published).filter(t => ids.delete(t.id));
  if (ids.size > 500) return { revision, full: true, items: published };
  return { revision, full: false, items, removed: [...ids] };
}
