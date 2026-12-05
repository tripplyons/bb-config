import { describe, expect, it, vi } from "vitest";
import { createUsageReader, parseUsageRun, shortGroupName } from "./usage.js";

// Trimmed from a real `agy -p /usage --output-format json` run (agy 1.5.19).
const sample = {
  conversation_id: "",
  status: "SUCCESS",
  response: "Gemini Models\tWeekly Limit Remaining\t100%\t2026-12-08T16:13:55Z\n",
  command: {
    name: "usage",
    data: {
      description: "Within each group, models share a weekly limit and a 5-hour limit.",
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.9985894560813904,
              reset_time: "2026-12-08T16:13:55Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.75,
              reset_time: "2026-12-01T21:13:55Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
          ],
        },
      ],
    },
  },
};

const ok = (body: unknown) => ({ code: 0, stdout: JSON.stringify(body), stderr: "" });

describe("parseUsageRun", () => {
  it("maps each bucket to a window", () => {
    expect(parseUsageRun(ok(sample))).toEqual({
      status: "ok",
      accountEmail: null,
      planLabel: null,
      windows: [
        {
          kind: "weekly",
          model: "Gemini",
          label: "Gemini weekly",
          usedPercent: 0.1,
          resetsAt: "2026-12-08T16:13:55.000Z",
        },
        {
          kind: "five-hour",
          model: "Gemini",
          label: "Gemini 5-hour",
          usedPercent: 25,
          resetsAt: "2026-12-01T21:13:55.000Z",
        },
        {
          kind: "weekly",
          model: "Claude and GPT",
          label: "Claude and GPT weekly",
          usedPercent: 0,
          resetsAt: null,
        },
        {
          kind: "five-hour",
          model: "Claude and GPT",
          label: "Claude and GPT 5-hour",
          usedPercent: 0,
          resetsAt: null,
        },
      ],
    });
  });

  it("reports a missing CLI as not installed", () => {
    expect(parseUsageRun({ code: null, stdout: "", stderr: "", missing: true })).toEqual({
      status: "not_installed",
    });
  });

  it("reports a signed-out CLI as unauthenticated", () => {
    expect(
      parseUsageRun({
        code: 1,
        stdout: JSON.stringify({ status: "ERROR", error: "You are not logged into Antigravity." }),
        stderr: "",
      }),
    ).toEqual({ status: "unauthenticated" });
  });

  it("reports other failures as errors with the first line of the message", () => {
    expect(
      parseUsageRun({ code: 2, stdout: "", stderr: "usage is unavailable\nmore detail" }),
    ).toEqual({
      status: "error",
      accountEmail: null,
      planLabel: null,
      message: "usage is unavailable",
    });
    expect(parseUsageRun({ code: 3, stdout: "", stderr: "" })).toMatchObject({
      status: "error",
      message: "agy /usage exited with code 3.",
    });
  });

  it("treats a success without buckets as an error", () => {
    expect(
      parseUsageRun(ok({ status: "SUCCESS", command: { data: { groups: [] } } })),
    ).toMatchObject({ status: "error", message: "agy /usage returned no limits." });
  });

  it("clamps fractions outside 0..1", () => {
    const body = structuredClone(sample);
    body.command.data.groups[0]!.buckets[0]!.remaining_fraction = -0.2;
    const usage = parseUsageRun(ok(body));
    expect(usage.status === "ok" && usage.windows[0]!.usedPercent).toBe(100);
  });
});

describe("shortGroupName", () => {
  it("drops a trailing models word", () => {
    expect(shortGroupName("Gemini Models")).toBe("Gemini");
    expect(shortGroupName("Claude and GPT models")).toBe("Claude and GPT");
    expect(shortGroupName("Models")).toBe("Models");
  });
});

describe("createUsageReader", () => {
  it("shares one run and caches the result for 30 s", async () => {
    const run = vi.fn(async () => ok(sample));
    const read = createUsageReader(run);
    let now = 1_000;
    const clock = () => now;
    const [a, b] = await Promise.all([read({ now: clock }), read({ now: clock })]);
    expect(a).toBe(b);
    expect(run).toHaveBeenCalledTimes(1);
    now += 29_000;
    await read({ now: clock });
    expect(run).toHaveBeenCalledTimes(1);
    now += 2_000;
    await read({ now: clock });
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("skips the cache on refresh", async () => {
    const run = vi.fn(async () => ok(sample));
    const read = createUsageReader(run);
    const clock = () => 1_000;
    await read({ now: clock });
    await read({ now: clock, refresh: true });
    expect(run).toHaveBeenCalledTimes(2);
  });
});
