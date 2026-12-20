import {
  experimental_NewThreadComposer as NewThreadComposer,
  experimental_ProviderModelPicker as ModelPicker,
  experimental_useProviders as useProviders,
  experimental_useRpcQuery as useRpcQuery,
  useBbNavigate, useRpc, useSdk,
} from "@get-bb/plugin-sdk/app";
import { useState } from "react";
import { z } from "zod";
import { rpcContract, type Draft, type Model, type Room } from "./rpc";
import { configureSchema, MAX_PARALLEL, permissionSchema, type Configure, type TargetInput } from "./schemas";
import { Avatar, Button, Problem, errorText, useDraft, wire } from "./ui";

type Profile = Omit<Configure, "allowCommit" | "freshThread" | "permissionMode">;
type Defaults = { draft: Draft | null; parallel: number; reviewers: number; hostId: string | null; providerId: string | null };

function fromModel(model: Model): TargetInput {
  return {
    provider: model.provider ?? undefined, model: model.model ?? undefined,
    reasoningLevel: model.reasoningLevel || undefined, serviceTier: model.serviceTier || undefined,
  };
}

function fromRoom(r: Room): Profile {
  const s = r.board.run.settings;
  return {
    name: r.name, instructions: r.instructions, bot: fromModel(r.bot),
    workers: r.workersFollow ? undefined : s.workers.map(fromModel),
    reviewer: r.reviewerFollows ? undefined : fromModel(s.reviewer),
    parallel: s.parallel, reviewers: s.reviewParts, setup: s.setup ?? "", smokeCheck: s.smokeCheck ?? "",
  };
}

function Count({ label, max, value, onChange }: { label: string; max: number; value: number; onChange: (x: number) => void }) {
  return <div className="bots-count">
    <span>{label}</span>
    <div className="bots-stepper">
      <Button icon="Minus" label={`Decrease ${label.toLowerCase()}`} disabled={value <= 1} onClick={() => onChange(value - 1)}/>
      <output aria-label={label}>{value}</output>
      <Button icon="Plus" label={`Increase ${label.toLowerCase()}`} disabled={value >= max} onClick={() => onChange(value + 1)}/>
    </div>
  </div>;
}

function Models({ profile, set, hostId, environmentId, providerId, bot }: {
  profile: Profile; set: (v: Profile) => void; hostId?: string | null; environmentId?: string | null;
  providerId?: string | null; bot: boolean;
}) {
  const sdk = useSdk();
  const [loading, setLoading] = useState<string>();
  const [error, setError] = useState("");
  const routing = environmentId ? { kind: "environment" as const, environmentId } : hostId ? { kind: "host" as const, hostId } : undefined;
  const picker = (t: TargetInput, choose: (v: TargetInput) => void) =>
    <ModelPicker value={{ providerId: t.provider ?? providerId ?? "", model: t.model ?? "", reasoningLevel: t.reasoningLevel ?? "", serviceTier: t.serviceTier }}
      routing={routing} onChange={v => choose({ provider: v.providerId, model: v.model, reasoningLevel: v.reasoningLevel || undefined, serviceTier: v.serviceTier })} />;
  const choose = async (role: string, change: (v: TargetInput) => void) => {
    setLoading(role);
    setError("");
    try {
      const base = profile.bot;
      if (base?.model && base.provider) { change(base); return; }
      const route = environmentId ? { environmentId } : hostId ? { hostId } : {};
      const provider = base?.provider ?? providerId ?? (await sdk.providers.list(route)).find(p => p.available)?.id;
      if (!provider) throw new Error("No model provider is available on this machine.");
      const { models, modelLoadError } = await sdk.providers.models({ ...route, providerId: provider, preferCached: true });
      const model = models.find(m => m.isDefault) ?? models[0];
      if (!model) throw new Error(modelLoadError?.detail || "BB could not load models for this machine.");
      change({ provider, model: model.model || model.id, reasoningLevel: model.defaultReasoningEffort || undefined });
    } catch (err) {
      setError(errorText(err));
    } finally {
      setLoading(undefined);
    }
  };
  const row = (name: string, value: TargetInput | undefined, change: (v?: TargetInput) => void, reset: string) =>
    <div key={name} className="bots-model">
      <span>{name}</span>
      {value ? <>
        <div className="min-w-0">{picker(value, change)}</div>
        <Button icon={reset === "Remove model" ? "X" : "RotateCcw"} className="bots-quiet" label={`${name} · ${reset}`} onClick={() => change(undefined)} />
      </> : <Button className="bots-quiet" label={`Choose a model for ${name.toLowerCase()}`} icon="ChevronDown" disabled={!!loading}
        onClick={() => void choose(name, change)}>{loading === name ? "Loading models…" : "Same as bot"}</Button>}
    </div>;
  return <div className="bots-models">
    {bot && <div className="bots-model"><span>Bot</span>{picker(profile.bot ?? {}, v => set({ bot: v }))}</div>}
    {profile.workers?.length ? profile.workers.map((w, i, all) =>
      row(all.length === 1 ? "Workers" : `Worker model ${i + 1}`, w, v => set({
        workers: v ? all.map((item, j) => i === j ? v : item) : all.length === 1 ? undefined : all.filter((_, j) => i !== j),
      }), all.length === 1 ? "Use bot model" : "Remove model")
    ) : row("Workers", undefined, v => set({ workers: v && [v] }), "")}
    {!!profile.workers?.length && profile.workers.length < 8 &&
      <Button className="bots-quiet" icon="Plus" onClick={() => set({ workers: [...profile.workers!, profile.workers![0]!] })}>Rotate worker models</Button>}
    {row("Reviewer", profile.reviewer, v => set({ reviewer: v }), "Use bot model")}
    {error && <Problem message={error}/>}
  </div>;
}

function CommitChoice({ value, change }: { value: boolean; change: (v: boolean) => void }) {
  return <label className="bots-grant">
    <input type="checkbox" checked={value} onChange={e => change(e.target.checked)} />
    <span>Allow commits after review</span>
  </label>;
}

function Fields({ value: v, update, defaults, room }: {
  value: Profile; update: (v: Profile) => void; defaults?: Defaults; room?: Room;
}) {
  const set = (patch: Profile) => update({ ...v, ...patch });
  const limit = v.parallel ?? 1;
  return <>
    <div className="bots-id">
      <Avatar name={v.name || "Bot"} size={46} />
      <label className="bots-field min-w-0 flex-1">Job title
        <input className="bots-input" value={v.name ?? ""} maxLength={48} placeholder="e.g. Release Engineer"
          onChange={e => set({ name: e.target.value })} />
      </label>
    </div>
    <label className="bots-field">Standing instructions <span className="bots-light">Optional</span>
      <textarea rows={2} className="bots-input" maxLength={8000} value={v.instructions ?? ""}
        placeholder="What should this bot remember?" onChange={e => set({ instructions: e.target.value })}/>
    </label>
    <div className="bots-crew">
      <div className="bots-limits">
        <Count label="Crew cap" max={MAX_PARALLEL} value={limit} onChange={parallel => set({ parallel, reviewers: Math.min(v.reviewers ?? 1, parallel) })}/>
        <Count label="Reviewers" max={Math.min(10, limit)} value={Math.min(v.reviewers ?? 1, limit)} onChange={reviewers => set({ reviewers })} />
      </div>
      <p className="bots-light">The cap counts active workers and reviewers. Each gets a separate Git worktree.</p>
      <Models profile={v} set={set} bot={!!room} providerId={defaults?.providerId}
        environmentId={room?.environmentId} hostId={defaults?.hostId}/>
    </div>
    <details className="bots-commands" open={defaults && (defaults.draft?.request.setup || defaults.draft?.request.smokeCheck) ? true : undefined}>
      <summary>Setup and checks</summary>
      <label className="bots-field">Worktree setup
        <input className="bots-input font-mono" value={v.setup ?? ""} maxLength={1000} onChange={e => set({ setup: e.target.value })} placeholder="e.g. npm ci" />
      </label>
      <label className="bots-field">Smoke check
        <input className="bots-input font-mono" value={v.smokeCheck ?? ""} maxLength={1000} onChange={e => set({ smokeCheck: e.target.value })} placeholder="e.g. npm test" />
      </label>
      <p className="bots-light">Leave these blank for the bot to choose commands from the project.</p>
    </details>
  </>;
}

function PreparedContext({ request }: { request: Draft["request"] }) {
  const items = [
    ...(request.goals ?? []),
    ...(request.constraints ?? []).map(c => `${c.type === "allow" ? "Allow" : "Avoid"} · ${c.text}`),
    request.context,
    ...(request.sources ?? []).map(s => `Source · ${s}`),
    ...(request.inputs ?? []).map(s => `Read-only input · ${s}`),
    request.deadlineMinutes && `Time limit · ${request.deadlineMinutes} min`,
    request.checks && `Checks · ${request.checks}`,
    request.mergeGate !== undefined && (request.mergeGate ? "Check patches before applying" : "Apply patches without a pre-check"),
  ].filter(Boolean);
  return items.length ? <details className="bots-commands">
    <summary>From your project thread</summary>
    <ul className="list-disc pl-5 break-words">{items.map((text, i) => <li key={i}>{text}</li>)}</ul>
  </details> : null;
}

function Setup({ defaults, draftId }: { defaults: Defaults; draftId?: string }) {
  const { draft, hostId } = defaults;
  const request = draft?.request;
  const nav = useBbNavigate();
  const rpc = useRpc<typeof rpcContract>();
  const [error, setError] = useState("");
  const [allowCommit, setAllowCommit] = useState(false);
  const [profile, update, clear] = useDraft<Profile>(`setup.${draftId ?? "new"}`, {
    name: request?.name, instructions: request?.instructions, parallel: request?.parallel ?? defaults.parallel,
    reviewers: Math.min(request?.reviewers ?? defaults.reviewers, request?.parallel ?? defaults.parallel),
    bot: request?.bot ?? draft?.target, workers: request?.workers, reviewer: request?.reviewer,
    setup: request?.setup, smokeCheck: request?.smokeCheck,
  }, v => configureSchema.omit({ allowCommit: true, freshThread: true, permissionMode: true }).extend({ name: z.string().max(48).optional() }).parse(v));
  const seed = request?.bot ?? draft?.target;
  return <div className="bots-setup-scroll">
    <div className="bots-setup">
      <h1>New bot</h1>
      <Fields value={profile} update={update} defaults={defaults} />
      <CommitChoice value={allowCommit} change={setAllowCommit}/>
      {request && <PreparedContext request={request}/>}
      <div className="bots-first">
        <p className="bots-light">Choose a model and a local Git checkout.</p>
        {error && <Problem message={error}/>}
        <NewThreadComposer
          layout="contained" defaultProjectId={draft?.projectId} defaultProviderId={seed?.provider}
          defaultModel={seed?.model} defaultReasoningLevel={seed?.reasoningLevel} defaultServiceTier={seed?.serviceTier}
          defaultEnvironment={draft?.environmentId ? { type: "reuse", environmentId: draft.environmentId }
            : hostId ? { type: "host", hostId, workspace: { type: "unmanaged", path: null } } : undefined}
          draftKey={`bots.first.${draftId ?? "new"}`} initialPrompt={request?.request}
          placeholder={profile.name?.trim() ? `Message ${profile.name.trim()}…` : "Send a message…"}
          onSubmit={async composer => {
            setError("");
            try {
              if (!profile.name?.trim()) throw new Error("Give this bot a job title before sending.");
              const settings = { ...request, ...profile, allowCommit };
              const result = await rpc.call("launch", wire({ composer, settings, draftId }));
              clear();
              nav.toPluginPanel("chat", { subPath: result.botId, replace: true });
            } catch (cause) {
              setError(errorText(cause));
              throw cause;
            }
          }} />
      </div>
    </div>
  </div>;
}

export function NewBot({ draftId }: { draftId?: string }) {
  const q = useRpcQuery({ contract: rpcContract, method: "defaults", input: draftId ? { draftId } : {} });
  const nav = useBbNavigate();
  if (q.error) return <Problem message={q.error.message} retry={q.refetch} />;
  if (!q.data) return <p className="bots-empty" role="status">Loading setup…</p>;
  if (draftId && !q.data.draft) return <div className="bots-empty">
    <p>This setup link has already been used or is no longer available.</p>
    <Button onClick={() => nav.toPluginPanel("chat")}>Back to Bots</Button>
  </div>;
  return <Setup defaults={q.data} draftId={draftId}/>;
}

function crewProviders(profile: Profile) {
  const providers = [profile.bot, ...(profile.workers ?? []), profile.reviewer].map(t => t?.provider ?? profile.bot?.provider);
  return [...new Set(providers)].filter(Boolean);
}

export function Settings({ room, close }: { room: Room; close: () => void }) {
  const rpc = useRpc<typeof rpcContract>();
  const [base] = useState(() => fromRoom(room));
  const [v, update] = useState(base);
  const [grant, setAllowCommit] = useState<boolean>();
  const allowCommit = grant ?? room.allowCommit;
  const [fresh, setFresh] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const run = room.board.run;
  const directory = useProviders();
  const [choice, setChoice] = useState<z.infer<typeof permissionSchema>>();
  const providers = crewProviders(v);
  const capabilities = providers.map(id => directory.providers.find(p => p.id === id)?.capabilities.permissionModes);
  const known = directory.status === "ready" && providers.length > 0 && capabilities.every(modes => modes);
  const modes = known ? permissionSchema.options.filter(mode => capabilities.every(list => list?.includes(mode))) : [];
  const selected = choice ?? room.permissionMode;
  const mode = selected && modes.includes(selected) ? selected : "";
  const modeChanged = mode !== "" && mode !== room.permissionMode;
  const nextThread = fresh || modeChanged || JSON.stringify(v.bot) !== JSON.stringify(base.bot);
  const providersChanged = JSON.stringify(providers) !== JSON.stringify(crewProviders(base));
  const needsMode = !mode && (providersChanged || !!choice || (nextThread && known && !!room.permissionMode));
  const apply = async () => {
    const changes: Configure = Object.fromEntries(Object.entries(v).filter(([key, value]) =>
      JSON.stringify(value) !== JSON.stringify(base[key as keyof Profile])));
    if ("workers" in changes && !v.workers) changes.workers = [{}];
    if ("reviewer" in changes && !v.reviewer) changes.reviewer = {};
    if (allowCommit !== room.allowCommit) changes.allowCommit = allowCommit;
    if (modeChanged) changes.permissionMode = mode;
    if (fresh) changes.freshThread = true;
    setBusy(true);
    setError("");
    try {
      if (!v.name?.trim()) throw new Error("Enter a job title for this bot.");
      if (Object.keys(changes).length) await rpc.call("configure", wire({ runId: run.id, changes }));
      close();
    } catch (cause) {
      setError(errorText(cause));
      setBusy(false);
    }
  };
  return <div className="bots-settings">
    <div className="bots-settings-fields">
      <p className="bots-light bots-path">{room.checkout}</p>
      <Fields value={v} update={update} room={room}/>
      <label className="bots-field">Permission mode
        <select className="bots-input" disabled={!modes.length} value={mode}
          onChange={e => setChoice(permissionSchema.parse(e.target.value))}>
          {!mode && <option disabled value="">{directory.status === "loading" ? "Loading permissions…"
            : !known ? "Permissions unavailable" : !modes.length ? "No shared permission mode" : "Choose a permission mode"}</option>}
          {modes.map(m => <option key={m} value={m}>{m}</option>)}
        </select>
      </label>
      <p className="bots-light">{known && !modes.length
        ? "Choose providers that support a common permission mode."
        : "Applies to the new bot thread and future workers and reviewers."}</p>
      <label className="bots-grant">
        <input type="checkbox" checked={fresh} onChange={e => setFresh(e.target.checked)} />
        Start a fresh bot thread
      </label>
      <p className="bots-light">{nextThread
        ? "The new thread takes over this conversation. The crew, decisions and checkout stay in place."
        : "Changing the bot model or permission mode starts a new thread. Active workers keep their current models."}</p>
      <CommitChoice value={allowCommit} change={setAllowCommit} />
    </div>
    <footer>
      {error && <Problem message={error} />}
      <div className="flex flex-wrap justify-end gap-2">
        <Button disabled={busy} onClick={close}>Cancel</Button>
        <Button className="bots-primary" disabled={busy || needsMode} onClick={() => void apply()}>{busy ? "Saving…" : nextThread ? "Save and switch" : "Save settings"}</Button>
      </div>
    </footer>
  </div>;
}
