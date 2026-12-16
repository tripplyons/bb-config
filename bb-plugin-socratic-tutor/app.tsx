import { useState } from "react";
import { definePluginApp, useComposers, type ExperimentalCodeFenceRendererProps } from "@get-bb/plugin-sdk/app";
import { parseLesson, threadComposer } from "./lesson";

const levels = ["New", "Recognize", "Explain", "Apply", "Transfer", "Mastered"];
const button = "rounded-md border border-border px-3 py-1.5 text-sm text-left hover:bg-accent disabled:opacity-50";

function Tutor({ code, status, message, Original }: ExperimentalCodeFenceRendererProps) {
  const composer = threadComposer(useComposers(), message.threadId);
  const [shown, setShown] = useState(0);
  if (status === "streaming") return <small>Preparing exercise…</small>;
  const card = status === "closed" && parseLesson(code);
  if (!card) return <Original />;
  const { topic, phase, skills, focus, question, choices, hints = [] } = card;
  function draft(text: string) {
    composer?.insert(text, { at: "end", block: true });
    composer?.focus();
  }
  return <section aria-label={topic} className="my-3 grid gap-3 rounded-xl border border-border bg-card p-4 text-card-foreground">
    <div className="flex flex-wrap items-baseline justify-between gap-2">
      <strong>{topic}</strong>
      <span className="text-xs text-muted-foreground">{phase} · {skills.filter(s => s.level === 5).length}/{skills.length} mastered</span>
    </div>
    <div className="grid gap-2">
      {skills.map(({ name, level, evidence, due }) => <div key={name}>
        <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
          <span className={name === focus ? "font-semibold text-brand" : ""}>
            {name}{name === focus && " · current"}{due && " · review due"}
          </span>
          <span className="flex items-center gap-2 text-xs text-muted-foreground">
            {level === null ? "Untested" : levels[level] + " " + level + "/5"}
            <span className="flex gap-1" aria-hidden>
              {[1,2,3,4,5].map(n => <span key={n} className="h-2 w-3 rounded-sm"
                style={{ background: n <= (level ?? 0) ? "var(--brand)" : "var(--border)" }} />)}
            </span>
          </span>
        </div>
        {evidence && <div className="text-xs text-muted-foreground">{evidence}</div>}
      </div>)}
    </div>
    {question && <strong className="whitespace-pre-wrap border-t border-border pt-3">{question}</strong>}
    {choices?.map((choice, i) => <button key={i} className={button} disabled={!composer}
      onClick={() => draft("My prediction is " + choice + " because ")}>
      {String.fromCharCode(65+i)}. {choice}
    </button>)}
    <div aria-live="polite">{hints.slice(0, shown).map((hint, i) =>
      <div key={i} className="border-l-2 border-border pl-3 text-sm">Hint {i+1}. {hint}</div>)}</div>
    <div className="flex flex-wrap gap-2">
      {shown < hints.length && <button className={button} onClick={() => setShown(shown+1)}>Reveal hint {shown+1}</button>}
      {question && <button className={button} disabled={!composer} onClick={() => composer?.focus()}>Write answer</button>}
      <button className={button} disabled={!composer} onClick={() => draft(question
        ? "Walk me through a simpler example for " + (focus ?? topic) + "."
        : "Resume " + topic + " with a fresh review question.")}>
        {question ? "Simpler example" : "Review again"}
      </button>
    </div>
    <small className="text-muted-foreground">{composer ? "Edit your reply in chat before sending." : "Open this thread to reply."}</small>
  </section>;
}

export default definePluginApp(app => {
  app.slots.experimental_codeFenceRenderer({ id: "lesson", languages: ["tutor"], component: Tutor });
});
