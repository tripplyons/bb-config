import { describe, expect, it, vi } from "vitest";
import { ago, cap, costOf, intentTimes, minutes, source, span, table, tokenCount } from "./format.js";
import type { NodeView } from "./rpc.js";

/** A minimal node standing in for a board fact. */
function node(data: Record<string, unknown>): NodeView {
  return {
    id: 1,
    kind: "fact",
    status: "open",
    summary: "x",
    detail: null,
    data,
    origin: "test",
    threadId: null,
    createdAt: 0,
    updatedAt: 0,
  };
}

describe("minutes", () => {
  it("calls durations below a minute 'under a minute'", () => {
    expect(minutes(0)).toBe("under a minute");
    expect(minutes(20_000)).toBe("under a minute");
  });

  it("formats whole minutes", () => {
    expect(minutes(60_000)).toBe("1 min");
    expect(minutes(5 * 60_000)).toBe("5 min");
  });

  it("formats a whole number of hours without minutes", () => {
    expect(minutes(60 * 60_000)).toBe("1 h");
    expect(minutes(3 * 60 * 60_000)).toBe("3 h");
  });

  it("formats hours plus minutes", () => {
    expect(minutes(90 * 60_000)).toBe("1 h 30 min");
    expect(minutes(2 * 60 * 60_000 + 5 * 60_000)).toBe("2 h 5 min");
  });
});

describe("ago", () => {
  it("says 'Just now' for a timestamp less than a minute old", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T12:00:00Z"));
    try {
      expect(ago(Date.now())).toBe("Just now");
      expect(ago(Date.now() - 59_000)).toBe("Just now");
    } finally {
      vi.useRealTimers();
    }
  });

  it("says how long ago an older timestamp was", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T12:00:00Z"));
    try {
      expect(ago(Date.now() - 5 * 60_000)).toBe("5 min ago");
      expect(ago(Date.now() - 90 * 60_000)).toBe("1 h 30 min ago");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("cap", () => {
  it("uppercases the first letter of a lowercase string", () => {
    expect(cap("tool")).toBe("Tool");
  });

  it("leaves the rest of the string alone", () => {
    expect(cap("tOOL output")).toBe("TOOL output");
  });
});

describe("source", () => {
  it("turns underscores into spaces and capitalizes", () => {
    expect(source(node({ source: "tool_output" }))).toBe("Tool output");
    expect(source(node({ source: "user_input" }))).toBe("User input");
  });

  it("handles a single-word source", () => {
    expect(source(node({ source: "message" }))).toBe("Message");
  });
});

describe("span", () => {
  it("uses seconds below two minutes, then minutes, then hours", () => {
    expect(span(0)).toBe("0 s");
    expect(span(119_400)).toBe("119 s");
    expect(span(120_000)).toBe("2 min");
    expect(span(119 * 60_000)).toBe("119 min");
    expect(span(125 * 60_000)).toBe("2 h 5 min");
  });
});

describe("tokenCount", () => {
  it("shortens thousands and millions", () => {
    expect(tokenCount(950)).toBe("950");
    expect(tokenCount(9_040)).toBe("9.0k");
    expect(tokenCount(48_500)).toBe("49k");
    expect(tokenCount(1_250_000)).toBe("1.25M");
    expect(tokenCount(12_340_000)).toBe("12.3M");
  });
});

describe("intentTimes", () => {
  it("gives no times before the intent starts", () => {
    expect(intentTimes({ createdAt: 1000, data: {} })).toEqual({ queued: null, worked: null, merge: null });
    expect(costOf({ createdAt: 1000, data: {} })).toBe("");
  });

  it("counts queue time from the first start, and work up to the merge queue", () => {
    const intent = {
      createdAt: 1000,
      // A retry overwrote startedAt; the merge queue took the patch at 61 s and it landed at 81 s.
      data: { firstStartedAt: 5000, startedAt: 30_000, mergingAt: 65_000, finishedAt: 85_000, integratedAt: 85_000, usage: { total: 12_000 } },
    };
    expect(intentTimes(intent)).toEqual({ queued: 4000, worked: 60_000, merge: 20_000 });
    expect(costOf(intent)).toBe("queued 4 s, worked 60 s, merge 20 s, 12k tokens");
  });

  it("measures an intent that ended without a patch in the checkout", () => {
    expect(intentTimes({ createdAt: 0, data: { startedAt: 2000, finishedAt: 9000 } })).toEqual({ queued: 2000, worked: 7000, merge: null });
  });
});

describe("table", () => {
  it("pads each column to its widest cell and right-aligns the columns named", () => {
    expect(table(["run", "wall", "intents"], [["r1", "5 min", "12"], ["r12", "2 h 4 min", "3"]], [2])).toBe(
      ["run  wall       intents", "r1   5 min           12", "r12  2 h 4 min        3"].join("\n"),
    );
  });
});
