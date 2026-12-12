// Shared by the chat, agent briefs, and BB thread titles.
export const defaultBotTitle = "Engineering Lead";
export const reviewTitle = "Code Reviewer";

type Member = { id: number; kind: string; data: Record<string, unknown> };

export function jobTitle(member: Member) {
  const { name, part, parts, check, resolves, writes, shares } = member.data;
  if (typeof name === "string" && name.trim()) return name.trim();
  if (member.kind === "review") return Number(parts) > 1 ? `${reviewTitle} ${part}` : reviewTitle;
  const paths = [writes, shares].flatMap(value => Array.isArray(value) ? value.map(String) : []);
  if (check) return "Test Engineer";
  if (Array.isArray(resolves) && resolves.length) return "Integration Engineer";
  if (!paths.length) return "Research Analyst";
  if (paths.every(path => /(^|\/)docs?(\/|$)|\.(?:mdx?|rst)$/i.test(path))) return "Technical Writer";
  if (paths.every(path => /(^|\/)(?:tests?|specs?)(\/|$)|\.(?:test|spec)\./i.test(path))) return "Test Engineer";
  if (paths.every(path => /\.(?:css|scss|tsx|jsx|vue|svelte)$/i.test(path))) return "Frontend Engineer";
  return "Software Engineer";
}
