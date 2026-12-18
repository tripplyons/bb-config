import { experimental_VoiceInputTextarea as VoiceInput, useRpc } from "@get-bb/plugin-sdk/app";
import { useState } from "react";
import { z } from "zod";
import { rpcContract, type NodeView } from "./rpc";
import { ago } from "./format";
import { Button, Problem, errorText, useDraft } from "./ui";

const draftsSchema = z.record(z.string(), z.string().max(4000));
const key = (q: NodeView) => `${q.id}.${q.data.revision}`;
const label = (q: NodeView) => String(q.data.title || q.summary);
type Option = { label: string; recommended?: boolean; detail?: string };

export function Decision({ q, choose, showAnswer }: { q: NodeView; choose?: () => void; showAnswer?: boolean }) {
  if (q.status === "open" && choose) return <Button icon="ChevronRight" className="bots-decision" onClick={choose}>{q.summary}</Button>;
  return <details className="bots-answer">
    <summary><span className={q.status === "dismissed" ? "line-through" : ""}>{label(q)}</span>
      <strong>{q.status === "answered" ? q.data.answerPostId && !showAnswer ? "Answered in chat" : String(q.data.answer) : q.status === "dismissed" ? "Dismissed" : "Closed"}</strong>
    </summary>
    {q.data.title && q.summary !== label(q) ? <p>{q.summary}</p> : null}
    {q.detail && <p>{q.detail}</p>}
    {q.data.answeredAt ? <span className="bots-light">{ago(Number(q.data.answeredAt))}</span> : null}
  </details>;
}

export function Decisions({ questions, runId, focus, select, done }: {
  questions: NodeView[]; runId: string; focus: number | null; select: (id: number) => void; done: () => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [drafts, store, clear] = useDraft<Record<string, string>>(`answers.${runId}`, {}, v => draftsSchema.parse(v));
  const [busy, setBusy] = useState(false);
  const [recording, setRecording] = useState(false);
  const [error, setError] = useState("");
  const [list, setList] = useState(false);
  const total = questions.length;
  const index = Math.max(questions.findIndex(q => q.id === focus), 0);
  const q = questions[index];
  if (!q) return null;
  const options = (q.data.choices ?? []) as Option[];
  const response = (n: NodeView) => drafts[key(n)] ?? "";
  const value = response(q);
  const update = (value: string) => store({ ...drafts, [key(q)]: value });
  const prepared = questions.filter(n => response(n).trim());
  const jump = (i: number) => {
    setList(false);
    select(questions[(i + total) % total]!.id);
  };
  const blocked = busy || recording;
  const send = async (chosen: NodeView[], dismiss = false) => {
    if (blocked || !chosen.length) return;
    setError("");
    setBusy(true);
    try {
      const result = await rpc.call("answer", { runId, answers: chosen.map(n => ({
        questionId: n.id, revision: Number(n.data.revision), answer: dismiss ? null : response(n).trim(),
      })) });
      const remaining = questions.filter(n => !result.sent.includes(n.id));
      if (result.sent.length) {
        if (remaining.length) {
          store(Object.fromEntries(remaining.map(n => [key(n), response(n)])));
          select(remaining[index % remaining.length]!.id);
        } else {
          clear();
          done();
        }
      }
      setError(result.errors.join("\n"));
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };
  const next = () => {
    for (let n = 1; n < total; n++) {
      if (!response(questions[(index + n) % total]!).trim()) return jump(index + n);
    }
    jump(index + 1);
  };
  if (focus === null) return <Button icon="CircleHelp" className="bots-decision" onClick={() => jump(index)}>
    Needs you · {total}{prepared.length ? ` · ${prepared.length} drafted` : ""}
  </Button>;

  return <section aria-label="Needs you" className="bots-questions" onKeyDown={e => {
    if (e.key === "Escape" && !blocked) { e.preventDefault(); list ? setList(false) : done(); }
    if (e.target instanceof HTMLTextAreaElement || e.ctrlKey || e.altKey || e.metaKey || blocked || list) return;
    const option = options[Number(e.key) - 1];
    if (option) { e.preventDefault(); update(option.label); }
  }}>
    <header>
      <span className="mr-auto">Needs you{total > 1 ? `   ${index + 1} of ${total}` : ""}</span>
      {total > 1 && <>
        <Button className="bots-quiet" icon="List" label="All decisions" aria-pressed={list} disabled={blocked} onClick={() => setList(!list)}/>
        <Button className="bots-quiet" icon="ChevronLeft" label="Previous decision" disabled={blocked} onClick={() => jump(index - 1)}/>
        <Button className="bots-quiet" icon="ChevronRight" label="Next decision" disabled={blocked} onClick={next}/>
      </>}
      <Button className="bots-quiet" icon="X" label="Minimize decisions" disabled={blocked} onClick={done}/>
    </header>
    {list ? <div className="bots-question-list">
      {questions.map((n, i) => <Button key={n.id} className="bots-quiet" icon={response(n).trim() ? "Check" : "Circle"} onClick={() => jump(i)}>{label(n)}</Button>)}
    </div> : <>
      <div className="bots-question-body" key={key(q)}>
        <h3>{label(q)}</h3>
        <p className="bots-light">{ago(q.updatedAt)}</p>
        {q.data.title && q.summary !== label(q) ? <p>{q.summary}</p> : null}
        {q.detail && <p className="bots-light">{q.detail}</p>}
        <div className="bots-options" role="group" aria-label="Suggested answers">
          {options.map((o,i) => <button key={i} type="button" aria-pressed={value === o.label}
            disabled={blocked} className="bots-option" onClick={() => update(value === o.label ? "" : o.label)}>
            <kbd>{i + 1}</kbd>
            <span>{o.label}{o.recommended && <small>Recommended</small>}{o.detail && <span className="bots-light">{o.detail}</span>}</span>
          </button>)}
        </div>
        <VoiceInput value={options.some(o => o.label === value) ? "" : value}
          aria-label="Custom answer" onValueChange={update} onVoiceInputActiveChange={setRecording}
          placeholder={options.length ? "Or type your own answer" : "Write your answer"} className="bots-input" rows={1}
          maxLength={4000} disabled={busy}
          onKeyDown={event => {
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing || blocked || !value.trim()) return;
            event.preventDefault();
            if (total === 1) void send([q]);
            else next();
          }} />
      </div>
      {error && <Problem message={error}/>}
      <footer>
        <Button className="bots-quiet mr-auto" title="Close this decision without giving permission" disabled={blocked}
          onClick={() => void send([q], true)}>Dismiss</Button>
        {total > 1 && <>
          <Button disabled={blocked || !value.trim()} onClick={() => void send([q])}>Send this one</Button>
          <Button disabled={blocked || !value.trim()} onClick={next}>Save &amp; next</Button>
        </>}
        <Button className="bots-primary" disabled={blocked || !prepared.length} onClick={() => void send(prepared)}>
          {busy ? "Sending…" : total === 1 ? "Send answer" : `Send ${prepared.length} ${prepared.length === 1 ? "answer" : "answers"}`}
        </Button>
      </footer>
    </>}
  </section>;
}
