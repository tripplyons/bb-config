// Pure logic for the Agent Memory plugin: read the memory store, check its
// health, and build the instructions bb adds to each thread.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, posix, relative, sep } from "node:path";

// Claude Code auto memory loads the first 200 lines or 25 KB of MEMORY.md.
// The same budget keeps the injected layer small.
export const MAX_LINES = 200;
export const MAX_BYTES = 25_000;
// Pages an index does not need to link.
const UNLINKED_OK = new Set(["MEMORY.md", "log.md"]);
const MAX_PAGES = 500;
const MAX_DEPTH = 4;

export interface Snapshot {
  /** MEMORY.md text, or null when it does not exist. */
  index: string | null;
  /** Markdown pages relative to the memory directory, with "/" separators. */
  pages: string[];
}

export function expandHome(path: string, home = homedir()): string {
  if (path === "~") return home;
  if (path.startsWith("~/")) return join(home, path.slice(2));
  return path;
}

export function readSnapshot(dir: string): Snapshot {
  if (!existsSync(dir)) return { index: null, pages: [] };
  const indexPath = join(dir, "MEMORY.md");
  const index = existsSync(indexPath) ? readFileSync(indexPath, "utf8") : null;
  const pages: string[] = [];
  const walk = (current: string, depth: number) => {
    if (depth > MAX_DEPTH || pages.length >= MAX_PAGES) return;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (entry.isFile() && entry.name.endsWith(".md")) {
        pages.push(relative(dir, full).split(sep).join("/"));
        if (pages.length >= MAX_PAGES) return;
      }
    }
  };
  walk(dir, 0);
  pages.sort();
  return { index, pages };
}

export interface Truncated {
  text: string;
  lines: number;
  bytes: number;
  truncated: boolean;
}

/** Keep the first MAX_LINES lines and at most MAX_BYTES bytes, cut at a line end. */
export function truncateIndex(text: string): Truncated {
  const all = text.replace(/\s+$/, "").split("\n");
  const bytes = Buffer.byteLength(text, "utf8");
  const kept: string[] = [];
  let size = 0;
  for (const line of all.slice(0, MAX_LINES)) {
    const next = Buffer.byteLength(line, "utf8") + 1;
    if (size + next > MAX_BYTES) break;
    kept.push(line);
    size += next;
  }
  return { text: kept.join("\n"), lines: all.length, bytes, truncated: kept.length < all.length };
}

/** Relative Markdown links to .md pages in the index, normalized. */
export function indexLinks(index: string): string[] {
  const links = new Set<string>();
  for (const match of index.matchAll(/\]\(([^)\s#]+\.md)(?:#[^)]*)?\)/g)) {
    const target = match[1];
    if (/^[a-z]+:/i.test(target) || target.startsWith("/")) continue;
    links.add(posix.normalize(target.replace(/^\.\//, "")));
  }
  return [...links].sort();
}

export interface Health {
  broken: string[];
  orphans: string[];
}

export function checkHealth(snapshot: Snapshot): Health {
  if (snapshot.index === null) return { broken: [], orphans: [] };
  const links = indexLinks(snapshot.index);
  const pages = new Set(snapshot.pages);
  const linked = new Set(links);
  return {
    broken: links.filter((link) => !pages.has(link)),
    orphans: snapshot.pages.filter((page) => !linked.has(page) && !UNLINKED_OK.has(page)),
  };
}

/** Names a project's page may use: the bb project name, then the repo name from its remote. */
export function projectNames(project: { kind: string; name: string; gitRemoteUrl: string | null }): string[] {
  if (project.kind !== "standard") return [];
  const names = [project.name];
  const repo = project.gitRemoteUrl?.replace(/\.git$/, "").split(/[/:]/).pop();
  if (repo) names.push(repo);
  return [...new Set(names.filter((name) => /^[\w.-]+$/.test(name)))];
}

/** The first existing projects/<name>.md page, matched without case. */
export function projectPage(snapshot: Snapshot, names: readonly string[]): string | null {
  for (const name of names) {
    const wanted = `projects/${name}.md`.toLowerCase();
    const page = snapshot.pages.find((candidate) => candidate.toLowerCase() === wanted);
    if (page) return page;
  }
  return null;
}

export interface BuildOptions {
  /** Directory as shown to the agent, such as ~/.agents/memory. */
  displayDir: string;
  snapshot: Snapshot;
  /** Candidate project page names, from projectNames. */
  projectNames: readonly string[];
  /** Give only a pointer to memory instead of the index, as in child threads. */
  pointerOnly: boolean;
}

const PURPOSE = (dir: string) =>
  `You have persistent memory in \`${dir}/\`, shared by every agent the user runs. ` +
  "Memory exists so that a later session does not relearn what an earlier one learned: " +
  "the user's preferences and corrections, rules you verified, traps that cost time, " +
  "and why things are the way they are. It is not for facts the repo, docs, or tools already state. " +
  "The `memory` skill explains how to recall, write, and consolidate it.";

export function buildInstructions(options: BuildOptions): string {
  const { displayDir, snapshot, projectNames: names, pointerOnly } = options;
  const parts = ["## Memory", "", PURPOSE(displayDir), ""];

  parts.push(
    "- At the start of every task, including follow-ups, read the `memory` skill before doing other work. Review the index and open the project page and relevant topic pages.",
    "- Before the final reply for every task, update memory with new durable lessons and correct stale notes. If nothing changed, skip the write.",
  );

  if (pointerOnly) {
    parts.push(
      "The memory index is not loaded in this thread. " +
        `Read \`${displayDir}/MEMORY.md\` and the pages it links.`,
    );
    return parts.join("\n");
  }

  parts.push(
    "- Treat a note as a hint. When a note disagrees with what you observe, trust the observation and fix the note.",
  );

  const page = projectPage(snapshot, names);
  if (page) parts.push(`- This project's page is \`${page}\`. Read it before working here.`);
  else if (names.length)
    parts.push(
      `- No page exists for this project yet (\`projects/${names[0]}.md\`). Create one only when you learn something worth keeping.`,
    );

  if (snapshot.index === null) {
    parts.push("", "MEMORY.md does not exist yet. Create it with the skill when you first record something.");
    return parts.join("\n");
  }

  const index = truncateIndex(snapshot.index);
  parts.push("", `<memory-index path="${displayDir}/MEMORY.md">`, index.text, "</memory-index>");

  const problems: string[] = [];
  if (index.truncated)
    problems.push(
      `MEMORY.md has ${index.lines} lines (${index.bytes} bytes), over the budget of ${MAX_LINES} lines or ${MAX_BYTES} bytes, so only the start is shown. Move detail down into pages.`,
    );
  const health = checkHealth(snapshot);
  if (health.broken.length) problems.push(`MEMORY.md links to missing pages: ${health.broken.join(", ")}.`);
  if (health.orphans.length) problems.push(`Pages that MEMORY.md does not link: ${health.orphans.join(", ")}.`);
  if (problems.length)
    parts.push(
      "",
      "Memory needs upkeep. Fix these when you next edit memory, or suggest a dream pass to the user:",
      ...problems.map((problem) => `- ${problem}`),
    );
  return parts.join("\n");
}
