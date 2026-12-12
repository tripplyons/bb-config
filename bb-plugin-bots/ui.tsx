import { experimental_Icon as Icon, useBbNavigate } from "@get-bb/plugin-sdk/app";
import { useState, type ButtonHTMLAttributes, type ReactNode } from "react";
export { jobTitle as threadName } from "./titles";

// BB validates the JSON tree before it validates the RPC contract. Omit
// unset optional keys, including those inside picker values and draft fields.
export function wire<T>(input: T): T {
  return JSON.parse(JSON.stringify(input)) as T;
}

export function errorText(cause: unknown) {
  return cause instanceof Error ? cause.message : String(cause);
}

export function Problem({ message, retry }: { message: string; retry?: () => void }) {
  return <div className="bots-error" role="alert">
    <span>{message}</span>
    {retry && <Button onClick={retry} icon="RotateCw">Retry</Button>}
  </div>;
}

// BB substitutes a lightning bolt for unknown icon names. Draw the controls
// that are absent from its shared set so all clients show distinct actions.
const glyphs: Record<string, string> = {
  History: "M3 5v5h5 M3.5 10A9 9 0 1 1 5 18 M12 7v5l3.5 2.5",
  ListChecks: "M2.5 6.5l1.8 1.8L7.8 4.7M11 6.5h10M2.5 12.5l1.8 1.8L7.8 10.7M11 12.5h10M3 18.5h4M11 18.5h10",
  Settings2: "M9.5 3l.6-1h3.8l.8 2.6 2 .9L19 4.3 21.7 7l-1.2 2.2.9 2.1 1.6.6v3.2l-2.5.8-.9 1.9.9 2-2.7 2.4-2.2-1.2-2 .8-.7 2.2h-3.5l-.7-2.5-2-.9L4.4 22l-2.6-2.8L3 17l-.8-2-2.2-.8v-3.5l2.6-.8.9-2-1.1-2.2L5 3.2l2.1 1.2 2.1-.6z M15 12.5a3.5 3.5 0 1 0-7 0 3.5 3.5 0 1 0 7 0",
  Users: "M3 20v-1a5 5 0 0 1 5-5h3a5 5 0 0 1 5 5v1M13 7a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0M16 4a3.5 3.5 0 0 1 0 6.5M17 14a5 5 0 0 1 4 5v1",
  List: "M3 6h1m4 0h13M3 12h1m4 0h13M3 18h1m4 0h13",
  Reply: "M10 5 3 11l7 6v-4c5 0 9 1.5 11 6-.1-7.6-4-10-11-10z",
  RotateCcw: "M3 5v5h5 M3.5 10A9 9 0 1 1 5 18",
  RotateCw: "M21 5v5h-5 M20.5 10A9 9 0 1 0 19 18",
  CircleHelp: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0 M9 9a3 3 0 1 1 5 2.1c-1 1-2 1-2 2.4M12 17h.01",
  Circle: "M20 12a8 8 0 1 1-16 0 8 8 0 1 1 16 0",
  ThumbsUp: "M7 10v11H3V10zm0 0 4-4 1-4c3 0 3 3 2.5 6H19c2 0 2.5 1.5 2 3.5l-1.7 7.3Q19 21 17 21H7",
};

function Glyph({ name }: { name: string }) {
  const path = glyphs[name];
  return path ? <svg className="size-4 shrink-0" aria-hidden="true" viewBox="-1 -1 26 26" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d={path}/></svg>
    : <Icon name={name} className="size-4 shrink-0" />;
}

export function Button({ label, icon, children, className = "", ...props }: ButtonHTMLAttributes<HTMLButtonElement> & {
  label?: string; icon?: string;
}) {
  return <button type="button" title={label} aria-label={label}
    className={`bots-btn ${children ? "" : "bots-icon"} ${className}`} {...props}>
    {icon && <Glyph name={icon}/>}
    {children}
  </button>;
}

// Small, stable portraits. The silhouette and face vary as well as the color.
export function Avatar({ name, size = 32 }: { name: string; size?: number }) {
  let seed = 79;
  for (const c of name) seed = (Math.imul(seed, 31) + c.charCodeAt(0)) >>> 0;
  const palette = ["#5777c5", "#8e68c7", "#278271", "#ae6246", "#b25f87", "#2b829c", "#6c833b"];
  const color = palette[seed % palette.length];
  const ears = seed & 8;
  const eye = seed & 1;
  return <svg width={size} height={size} viewBox="0 0 40 40" aria-hidden="true" className="shrink-0" style={{color}}>
    <rect width="40" height="40" rx="12" fill="currentColor" fillOpacity=".18"/>
    <g fill="currentColor" stroke="currentColor" strokeWidth="2" strokeLinejoin="round">
      {ears ? <path d="M9 17V8l7 6m15 3V8l-7 6" /> : <>
        <path d="M20 14V9" strokeWidth="2.5" /><circle cx="20" cy="8" r="1.5"/>
      </>}
      <rect x="5" y="19" width="30" height="6" rx="2" />
      <rect x="8" y="13" width="24" height="17" rx={seed & 2 ? 5 : 8} />
    </g>
    <rect x="10" y="16" width="20" height="11" rx={seed & 4 ? 5 : 3} fill="white" fillOpacity=".94"/>
    <g fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round">
      <path d={eye ? "M15 22v-2m10 2v-2" : "M14 21h2m8 0h2"} />
      <path d={seed & 16 ? "M18.5 23q1.5 1.5 3 0" : "M19 23h2"} strokeWidth="1.35"/>
    </g>
  </svg>;
}

export function ThreadLink({ id, title, children, className }: { id: string | null; title?: string; children: ReactNode; className?: string }) {
  const nav = useBbNavigate();
  if (!id) return <span className={className}>{children}</span>;
  return <button type="button" className={`bots-link ${className ?? ""}`} onClick={() => nav.toThread(id)} title={title ?? "Open BB thread"}>{children}</button>;
}

export function directory(path: string) {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

export function stored(key: string) {
  try { return window.localStorage.getItem(`bb.bots.${key}`); } catch { return null; }
}
export function remember(key: string, value: string | null) {
  try {
    if (value === null) window.localStorage.removeItem(`bb.bots.${key}`);
    else window.localStorage.setItem(`bb.bots.${key}`, value);
  } catch { /* The in-memory draft remains usable in a private window. */ }
}

/** Remount the caller for each draft key. Save synchronously before navigation. */
export function useDraft<T>(key: string, initial: T, parse: (v: unknown) => T) {
  const [value, setValue] = useState<T>(() => {
    const raw = stored(key);
    if (raw) try { return parse(JSON.parse(raw)); } catch { /* Incompatible saved draft. */ }
    return initial;
  });
  return [value, (v: T) => { setValue(v); remember(key, JSON.stringify(v)); }, () => remember(key, null)] as const;
}
