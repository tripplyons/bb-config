// Small, stable portraits. The silhouette and face vary as well as the color.
export function BotAvatar({ name, size = 32 }: { name: string; size?: number | string }) {
  let seed = 79;
  for (const c of name) seed = (Math.imul(seed, 31) + c.charCodeAt(0)) >>> 0;
  const palette = ["#5777c5", "#8e68c7", "#278271", "#ae6246", "#b25f87", "#2b829c", "#6c833b"];
  const color = palette[seed % palette.length];
  const ears = seed & 8;
  const eye = seed & 1;
  return <svg width={size} height={size} viewBox="0 0 40 40" aria-hidden="true" className="bots-avatar shrink-0" style={{color}}>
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
