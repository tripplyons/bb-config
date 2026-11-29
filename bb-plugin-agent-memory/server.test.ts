import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost, makePluginAgentConfigurationContext } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import plugin from "./server.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function memoryDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agent-memory-server-"));
  dirs.push(dir);
  mkdirSync(join(dir, "projects"));
  writeFileSync(join(dir, "MEMORY.md"), "# Memory index\n\n- [demo](projects/demo.md): demo facts.\n");
  writeFileSync(join(dir, "projects", "demo.md"), "- fact\n");
  return dir;
}

async function load(settings: Record<string, string | boolean>) {
  const host = createFakePluginHost({ pluginId: "agent-memory", agentSkillIds: ["memory"], settings });
  await plugin(host.bb);
  return (parentThreadId: string | null) =>
    host.harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: { id: "thr_1", parentThreadId },
        project: { id: "proj_1", kind: "standard", name: "demo", gitRemoteUrl: null },
      }),
    );
}

describe("configure", () => {
  it("gives a top-level thread the skill, the index, and its project page", async () => {
    const resolve = await load({ directory: memoryDir() });
    const result = await resolve(null);
    expect(result.skills).toEqual(["memory"]);
    expect(result.instructions).toContain("<memory-index");
    expect(result.instructions).toContain("This project's page is `projects/demo.md`");
  });

  it("gives a child thread only a pointer", async () => {
    const resolve = await load({ directory: memoryDir() });
    const result = await resolve("thr_parent");
    expect(result.skills).toEqual(["memory"]);
    expect(result.instructions).toContain("not loaded in this thread");
    expect(result.instructions).not.toContain("<memory-index");
  });

  it("gives a child thread the index when the setting allows it", async () => {
    const resolve = await load({ directory: memoryDir(), childThreads: true });
    expect((await resolve("thr_parent")).instructions).toContain("<memory-index");
  });

  it("gives only a pointer when injection is off", async () => {
    const resolve = await load({ directory: memoryDir(), injectIndex: false });
    expect((await resolve(null)).instructions).not.toContain("<memory-index");
  });
});
