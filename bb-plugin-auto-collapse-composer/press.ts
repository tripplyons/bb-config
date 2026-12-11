export const EXPANDED_FOCUS_REGION = ":is([data-promptbox-editor-content], [data-promptbox-expanded-only], [data-follow-up-composer-footer])";
export const PRESS_ATTRIBUTE = "data-bb-composer-press";

// A button can take focus from the editor before its click opens a menu.
// Preserve an expanded composer through that click without expanding a
// collapsed one when the user presses Stop.
export function installComposerPressGuard(): () => void {
  let pressed: Element | null = null;
  let timer: number | undefined;

  function clear() {
    window.clearTimeout(timer);
    pressed?.removeAttribute(PRESS_ATTRIBUTE);
    pressed = null;
  }

  function onPointerDown(event: PointerEvent) {
    if (!event.isPrimary || event.button !== 0) return;
    clear();
    if (!(event.target instanceof Element)) return;
    const control = event.target.closest("button, [role=button], [aria-haspopup]");
    const composer = control?.closest("[data-follow-up-composer]");
    if (!composer?.contains(document.activeElement)) return;
    if (!document.activeElement?.closest(EXPANDED_FOCUS_REGION)) return;
    pressed = composer;
    pressed.setAttribute(PRESS_ATTRIBUTE, "");
  }

  function onPointerUp(event: PointerEvent) {
    if (pressed && event.isPrimary) timer = window.setTimeout(clear, 0);
  }

  window.addEventListener("pointerdown", onPointerDown, true);
  window.addEventListener("pointerup", onPointerUp, true);
  window.addEventListener("pointercancel", clear, true);
  window.addEventListener("blur", clear);
  return () => {
    clear();
    window.removeEventListener("pointerdown", onPointerDown, true);
    window.removeEventListener("pointerup", onPointerUp, true);
    window.removeEventListener("pointercancel", clear, true);
    window.removeEventListener("blur", clear);
  };
}
