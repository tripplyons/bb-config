// FNV-1a over code points, followed by xorshift32 for independent design parameters.
function generator(name: string) {
  let seed = 2166136261;
  for (const c of name) seed = Math.imul(seed ^ c.codePointAt(0)!, 16777619);
  if (!seed) seed = 1;
  return () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) / 2 ** 32;
  };
}

type Random = () => number;
const round = (value: number) => Math.round(value * 100) / 100;
function polar(radius: number, angle: number) {
  return `${round(radius * Math.cos(angle))} ${round(radius * Math.sin(angle))}`;
}

function blades(random: Random) {
  const count = 3 + Math.floor(random() * 4);
  const step = 2 * Math.PI / count;
  const reach = step * (0.52 + random() * 0.26);
  const hub = 2 + random() * (count - 2);
  const twist = step * (random() - 0.5) * 0.6;
  const curve = random() > 0.5;
  return Array.from({ length: count }, (_, i) => {
    const angle = step * i;
    const tip = polar(13, angle);
    const edge = polar(11 + random() * 2, angle + reach);
    const corner = curve ? `Q${polar(16, angle + reach / 2)}` : "L";
    return `M${polar(hub, angle + twist + reach / 2)}L${tip}${corner} ${edge}Z`;
  });
}

function bands(random: Random) {
  const count = random() < 0.5 ? 2 : 3;
  const bend = 3 + random() * 7;
  const peak = round(random() * 10 - 5);
  const pitch = (26 - bend) / count;
  const height = round(pitch - 2.5);
  const curved = random() > 0.5;
  return Array.from({ length: count }, (_, i) => {
    const y = round(-11.75 + bend + i * pitch);
    const top = round(y - bend * (curved ? 2 : 1));
    const command = curved ? "Q" : "L";
    return `M-10 ${y}${command}${peak} ${top} 10 ${y}v${height}${command}${peak} ${round(top + height)} -10 ${round(y + height)}Z`;
  });
}

function orbits(random: Random) {
  const sweep = Math.PI * (1.1 + random() * 0.65);
  const inner = 6 + random() * 2;
  const radius = round(inner - 2.5);
  const segments = 1 + Math.floor(random() * 3);
  const arc = (sweep - 0.27 * (segments - 1)) / segments;
  const large = arc > Math.PI ? 1 : 0;
  const paths = Array.from({ length: segments }, (_, i) => {
    const start = i * (arc + 0.27);
    const end = start + arc;
    return `M${polar(13, start)}A13 13 0 ${large} 1 ${polar(13, end)}` +
      `L${polar(inner, end)}A${round(inner)} ${round(inner)} 0 ${large} 0 ${polar(inner, start)}Z`;
  });
  paths.push(`M-${radius} 0a${radius} ${radius} 0 1 0 ${round(2 * radius)} 0a${radius} ${radius} 0 1 0 -${round(2 * radius)} 0`);
  return paths;
}

export function BotAvatar({ name, size = 32 }: { name: string; size?: number | string }) {
  const random = generator(name);
  const hue = random() * 360;
  const shape = random();
  const paths = shape < 0.25 ? orbits(random) : shape < 0.55 ? bands(random) : blades(random);
  const rotation = Math.floor(random() * 360);
  const background = `hsl(${round(hue)} 40% 17%)`;
  const color = `hsl(${round(hue)} 92% ${round(68 + random() * 10)}%)`;
  const accent = `hsl(${round((hue + 60 + random() * 190) % 360)} 98% 74%)`;
  return <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" className="bots-avatar shrink-0" style={{color}}>
    <rect width="32" height="32" rx="9.6" fill={background}/>
    <g transform={`translate(16 16) rotate(${rotation})`}>
      {paths.map((d, i) => <path key={i} d={d} fill={i % 2 ? accent : "currentColor"}/>)}
    </g>
  </svg>;
}
