const FOLLOW_UP_COMPOSER_SELECTOR = "[data-follow-up-composer]";

/** Attribute set on `[data-follow-up-composer]` while hover-expanded. */
export const HOVER_EXPANDED_ATTR = "data-bb-auto-collapse-hover";

/** Grace period (in ms) after the pointer leaves before collapsing again. */
export const HOVER_COLLAPSE_DELAY_MS = 200;

export interface ComposerHoverExpandOptions {
  /** Override for the pointer-leave collapse delay in milliseconds. */
  collapseDelayMs?: number;
}

function getFollowUpComposer(node: EventTarget | null): HTMLElement | null {
  if (!(node instanceof Element)) return null;
  return node.closest<HTMLElement>(FOLLOW_UP_COMPOSER_SELECTOR);
}

/**
 * Expands any follow-up composer immediately on pointer hover and holds it
 * open briefly after pointer leave to prevent flicker.
 */
export function installComposerHoverExpand(
  signal: AbortSignal,
  options: ComposerHoverExpandOptions = {},
): () => void {
  if (signal.aborted) return () => {};

  const collapseDelayMs = options.collapseDelayMs ?? HOVER_COLLAPSE_DELAY_MS;
  let disposed = false;
  const hovered = new Set<HTMLElement>();
  const timers = new Map<HTMLElement, ReturnType<typeof setTimeout>>();

  const cancelTimer = (composer: HTMLElement) => {
    const timer = timers.get(composer);
    if (timer !== undefined) {
      clearTimeout(timer);
      timers.delete(composer);
    }
  };

  const clearHover = (composer: HTMLElement) => {
    cancelTimer(composer);
    hovered.delete(composer);
    composer.removeAttribute(HOVER_EXPANDED_ATTR);
  };

  const expand = (composer: HTMLElement) => {
    if (disposed) return;
    cancelTimer(composer);
    hovered.add(composer);
    composer.setAttribute(HOVER_EXPANDED_ATTR, "true");
  };

  const scheduleCollapse = (composer: HTMLElement) => {
    if (disposed || !hovered.has(composer)) return;
    cancelTimer(composer);
    if (collapseDelayMs <= 0) {
      clearHover(composer);
      return;
    }
    const timer = setTimeout(() => {
      timers.delete(composer);
      hovered.delete(composer);
      composer.removeAttribute(HOVER_EXPANDED_ATTR);
    }, collapseDelayMs);
    timers.set(composer, timer);
  };

  const onPointerOver = (event: PointerEvent) => {
    if (disposed || event.pointerType === "touch") return;
    const composer = getFollowUpComposer(event.target);
    if (!composer) return;
    expand(composer);
  };

  const onPointerOut = (event: PointerEvent) => {
    if (disposed || event.pointerType === "touch") return;
    const composer = getFollowUpComposer(event.target);
    if (!composer) return;
    if (event.relatedTarget instanceof Node && composer.contains(event.relatedTarget)) {
      return;
    }
    scheduleCollapse(composer);
  };

  const onWindowBlur = () => {
    if (disposed) return;
    for (const composer of Array.from(hovered)) {
      scheduleCollapse(composer);
    }
  };

  document.addEventListener("pointerover", onPointerOver, true);
  document.addEventListener("pointerout", onPointerOut, true);
  window.addEventListener("blur", onWindowBlur);

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    signal.removeEventListener("abort", dispose);
    document.removeEventListener("pointerover", onPointerOver, true);
    document.removeEventListener("pointerout", onPointerOut, true);
    window.removeEventListener("blur", onWindowBlur);
    for (const timer of timers.values()) {
      clearTimeout(timer);
    }
    timers.clear();
    for (const composer of hovered) {
      composer.removeAttribute(HOVER_EXPANDED_ATTR);
    }
    hovered.clear();
  };

  signal.addEventListener("abort", dispose, { once: true });
  return dispose;
}
