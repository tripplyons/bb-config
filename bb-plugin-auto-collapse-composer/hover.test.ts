// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HOVER_COLLAPSE_DELAY_MS,
  HOVER_EXPANDED_ATTR,
  installComposerHoverExpand,
} from "./hover";

function createComposer(): {
  composer: HTMLDivElement;
  editor: HTMLDivElement;
  footerBtn: HTMLButtonElement;
  outside: HTMLDivElement;
} {
  const outside = document.createElement("div");
  const composer = document.createElement("div");
  composer.setAttribute("data-follow-up-composer", "");
  const editor = document.createElement("div");
  editor.setAttribute("data-promptbox-editor-content", "");
  const footerBtn = document.createElement("button");
  footerBtn.textContent = "Model";
  composer.append(editor, footerBtn);
  document.body.append(outside, composer);
  return { composer, editor, footerBtn, outside };
}

function firePointer(
  target: Element,
  type: "pointerover" | "pointerout",
  options: { relatedTarget?: EventTarget | null; pointerType?: string } = {},
) {
  const event = new MouseEvent(type, {
    bubbles: true,
    relatedTarget: options.relatedTarget ?? null,
  });
  Object.defineProperty(event, "pointerType", {
    value: options.pointerType ?? "mouse",
  });
  target.dispatchEvent(event);
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "";
});

describe("installComposerHoverExpand", () => {
  it("expands immediately on hover and collapses after the leave delay", () => {
    const controller = new AbortController();
    installComposerHoverExpand(controller.signal);
    const { composer, editor, outside } = createComposer();

    firePointer(editor, "pointerover");
    expect(composer.getAttribute(HOVER_EXPANDED_ATTR)).toBe("true");

    firePointer(editor, "pointerout", { relatedTarget: outside });
    vi.advanceTimersByTime(HOVER_COLLAPSE_DELAY_MS - 1);
    expect(composer.getAttribute(HOVER_EXPANDED_ATTR)).toBe("true");

    vi.advanceTimersByTime(1);
    expect(composer.hasAttribute(HOVER_EXPANDED_ATTR)).toBe(false);

    controller.abort();
  });

  it("stays expanded when moving between elements inside the composer or re-entering during the delay", () => {
    const controller = new AbortController();
    installComposerHoverExpand(controller.signal);
    const { composer, editor, footerBtn, outside } = createComposer();

    firePointer(editor, "pointerover");
    firePointer(editor, "pointerout", { relatedTarget: footerBtn });
    vi.advanceTimersByTime(HOVER_COLLAPSE_DELAY_MS * 2);
    expect(composer.getAttribute(HOVER_EXPANDED_ATTR)).toBe("true");

    firePointer(footerBtn, "pointerout", { relatedTarget: outside });
    vi.advanceTimersByTime(HOVER_COLLAPSE_DELAY_MS - 50);
    firePointer(footerBtn, "pointerover");
    vi.advanceTimersByTime(HOVER_COLLAPSE_DELAY_MS * 2);
    expect(composer.getAttribute(HOVER_EXPANDED_ATTR)).toBe("true");

    controller.abort();
  });

  it("ignores touch pointer events", () => {
    const controller = new AbortController();
    installComposerHoverExpand(controller.signal);
    const { composer, editor } = createComposer();

    firePointer(editor, "pointerover", { pointerType: "touch" });
    expect(composer.hasAttribute(HOVER_EXPANDED_ATTR)).toBe(false);

    controller.abort();
  });

  it("clears hover state on window blur after delay and immediately on dispose", () => {
    const controller = new AbortController();
    installComposerHoverExpand(controller.signal);
    const { composer, editor } = createComposer();

    firePointer(editor, "pointerover");
    window.dispatchEvent(new Event("blur"));
    vi.advanceTimersByTime(HOVER_COLLAPSE_DELAY_MS);
    expect(composer.hasAttribute(HOVER_EXPANDED_ATTR)).toBe(false);

    firePointer(editor, "pointerover");
    expect(composer.getAttribute(HOVER_EXPANDED_ATTR)).toBe("true");
    controller.abort();
    expect(composer.hasAttribute(HOVER_EXPANDED_ATTR)).toBe(false);
  });
});
