import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MAX_BYTES,
  MAX_LINES,
  buildInstructions,
  checkHealth,
  expandHome,
  indexLinks,
  projectNames,
  projectPage,
  readSnapshot,
  truncateIndex,
} from "./memory.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function store(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "agent-memory-"));
  dirs.push(dir);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

describe("expandHome", () => {
  it("expands a leading ~", () => {
    expect(expandHome("~/.agents/memory", "/home/u")).toBe("/home/u/.agents/memory");
    expect(expandHome("~", "/home/u")).toBe("/home/u");
    expect(expandHome("/abs/~/x", "/home/u")).toBe("/abs/~/x");
  });
});

describe("readSnapshot", () => {
  it("lists Markdown pages and skips dot entries", () => {
    const dir = store({
      "MEMORY.md": "# Memory index\n",
      "user.md": "x",
      "projects/a.md": "x",
      ".git/HEAD.md": "x",
      "notes.txt": "x",
    });
    expect(readSnapshot(dir)).toEqual({
      index: "# Memory index\n",
      pages: ["MEMORY.md", "projects/a.md", "user.md"],
    });
  });

  it("returns an empty snapshot for a missing directory", () => {
    expect(readSnapshot(join(tmpdir(), "agent-memory-missing-xyz"))).toEqual({ index: null, pages: [] });
  });
});

describe("truncateIndex", () => {
  it("keeps a short index whole", () => {
    expect(truncateIndex("a\nb\n")).toMatchObject({ text: "a\nb", lines: 2, truncated: false });
  });

  it("cuts at the line budget", () => {
    const text = Array.from({ length: MAX_LINES + 30 }, (_, i) => `line ${i}`).join("\n");
    const result = truncateIndex(text);
    expect(result.truncated).toBe(true);
    expect(result.lines).toBe(MAX_LINES + 30);
    expect(result.text.split("\n")).toHaveLength(MAX_LINES);
  });

  it("cuts at the byte budget on a line boundary", () => {
    const line = "x".repeat(999);
    const text = Array.from({ length: 40 }, () => line).join("\n");
    const result = truncateIndex(text);
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(MAX_BYTES);
    expect(result.text.split("\n").every((kept) => kept === line)).toBe(true);
  });
});

describe("indexLinks and checkHealth", () => {
  const index = [
    "- [a](projects/a.md): A.",
    "- [b](./b.md#section): B.",
    "- [web](https://example.com/c.md)",
    "- [gone](gone.md)",
  ].join("\n");

  it("collects relative page links", () => {
    expect(indexLinks(index)).toEqual(["b.md", "gone.md", "projects/a.md"]);
  });

  it("reports broken links and unlinked pages", () => {
    const health = checkHealth({ index, pages: ["MEMORY.md", "b.md", "log.md", "orphan.md", "projects/a.md"] });
    expect(health).toEqual({ broken: ["gone.md"], orphans: ["orphan.md"] });
  });
});

describe("projectNames and projectPage", () => {
  it("uses the project name and the remote's repo name", () => {
    expect(
      projectNames({ kind: "standard", name: "site", gitRemoteUrl: "git@github.com:u/tripplyons-com.git" }),
    ).toEqual(["site", "tripplyons-com"]);
    expect(projectNames({ kind: "personal", name: "Personal", gitRemoteUrl: null })).toEqual([]);
  });

  it("matches a page without case", () => {
    const snapshot = { index: "", pages: ["projects/Gamecube.md"] };
    expect(projectPage(snapshot, ["recube", "gamecube"])).toBe("projects/Gamecube.md");
    expect(projectPage(snapshot, ["other"])).toBeNull();
  });
});

describe("buildInstructions", () => {
  const snapshot = {
    index: "# Memory index\n\n- [a](projects/a.md): A.\n- [gone](gone.md)\n",
    pages: ["MEMORY.md", "projects/a.md", "stray.md"],
  };

  it("adds the index, the project page, and upkeep problems", () => {
    const text = buildInstructions({ displayDir: "~/m", snapshot, projectNames: ["a"], pointerOnly: false });
    expect(text).toContain('<memory-index path="~/m/MEMORY.md">\n# Memory index');
    expect(text).toContain("This project's page is `projects/a.md`");
    expect(text).toContain("links to missing pages: gone.md");
    expect(text).toContain("does not link: stray.md");
  });

  it("suggests a page path when the project has none", () => {
    const text = buildInstructions({ displayDir: "~/m", snapshot, projectNames: ["new-repo"], pointerOnly: false });
    expect(text).toContain("`projects/new-repo.md`");
  });

  it("omits the upkeep section for a healthy store", () => {
    const healthy = { index: "- [a](projects/a.md)", pages: ["MEMORY.md", "projects/a.md"] };
    const text = buildInstructions({ displayDir: "~/m", snapshot: healthy, projectNames: [], pointerOnly: false });
    expect(text).not.toContain("upkeep");
  });

  it.each([false, true])("requires recall and updates for every task (pointerOnly=%s)", (pointerOnly) => {
    const text = buildInstructions({ displayDir: "~/m", snapshot, projectNames: ["a"], pointerOnly });
    expect(text).toContain("At the start of every task, including follow-ups, read the `memory` skill");
    expect(text).toContain("Before the final reply for every task, update memory");
  });

  it("gives only a pointer when asked", () => {
    const text = buildInstructions({ displayDir: "~/m", snapshot, projectNames: ["a"], pointerOnly: true });
    expect(text).toContain("not loaded in this thread");
    expect(text).not.toContain("<memory-index");
  });

  it("explains a missing index", () => {
    const text = buildInstructions({
      displayDir: "~/m",
      snapshot: { index: null, pages: [] },
      projectNames: [],
      pointerOnly: false,
    });
    expect(text).toContain("MEMORY.md does not exist yet");
  });
});
