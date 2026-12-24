import type { DictationController, DictationState } from "./controller";
import { type Field, fieldKind, fieldSink } from "./fields";
import { messages } from "./i18n";

// A small button at the corner of a supported field, only while the user is in that field. The SDK has
// no slot inside another plugin's screen, so this draws it on the page. It never moves the field.

/** Every dictation into a field outside the composer belongs to this. */
export const FIELD_OWNER = {};
const doc: Document | undefined = (globalThis as { document?: Document }).document;

let look = { accent: "#3b82f6", locale: "" };
export function setLook(next: typeof look) {
  look = next;
}
type Key = keyof (typeof messages.resources)["en"];
function label(key: Key): string {
  const wanted = (look.locale || globalThis.navigator?.language || "en").toLowerCase();
  const catalogs = messages.resources as unknown as Record<string, Record<Key, string>>;
  const found = Object.keys(catalogs).find((name) => wanted.startsWith(name.toLowerCase().split("-")[0]));
  return catalogs[found ?? "en"][key];
}

/** Starts in this field, or stops the dictation that runs in a field. */
export function toggleField(controller: DictationController, field: Field) {
  const { phase } = controller.getState();
  if (phase === "idle") {
    dictating = field;
    return void controller.start(fieldSink(field), FIELD_OWNER).catch(() => undefined);
  }
  if (!controller.isOwner(FIELD_OWNER)) return;
  if (phase === "listening") void controller.stop();
  else controller.cancel();
}
let dictating: Field | null = null;

const LOGO = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke-linecap="round" stroke-width="1.6" aria-hidden="true"><path stroke="currentColor" d="M1.6 6v4M4.3 3.6v8.8M7 5v6M9.7 4v8"/><path stroke="var(--accent)" d="M12 2.4h2.8M13.4 2.4v11.2M12 13.6h2.8"/></svg>';
const STOP = '<svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="7" fill="none" stroke="var(--accent)" stroke-width="1.6"/><rect x="5.2" y="5.2" width="5.6" height="5.6" rx="1.2" fill="var(--accent)"/></svg>';

function surface(field: Element): { background: string; color: string } {
  let background = "Canvas";
  for (let el: Element | null = field; el; el = el.parentElement) {
    const found = getComputedStyle(el).backgroundColor;
    if (found && !/^(transparent|rgba\(.*, 0\))$/.test(found)) { background = found; break; }
  }
  return { background, color: getComputedStyle(field).color };
}

/** Shows the button in fields that `fieldKind` allows. `refresh` reads the settings again. Returns the cleanup. */
export function fieldButton(controller: DictationController, refresh: () => Promise<void>) {
  if (!doc) return () => undefined;
  const page = doc;
  let field: Field | null = null;
  let error: string | null = null;
  let errorTimer: ReturnType<typeof setTimeout> | undefined;
  let last: DictationState = controller.getState();
  let placer: ReturnType<typeof setInterval> | undefined;

  const button = page.createElement("button");
  const icon = page.createElement("span");
  const words = page.createElement("span");
  button.type = "button";
  button.dataset.liveDictationButton = "";
  button.append(icon, words);
  Object.assign(button.style, {
    position: "fixed", zIndex: "2147483001", display: "none", alignItems: "center", gap: "6px", height: "24px", minWidth: "24px",
    boxSizing: "border-box", padding: "0 4px", borderRadius: "12px", border: "1px solid color-mix(in srgb, currentColor 22%, transparent)",
    font: "12px/1 system-ui, sans-serif", cursor: "pointer", pointerEvents: "auto", boxShadow: "0 1px 3px rgba(0,0,0,.14)",
  });
  icon.style.display = "flex";
  Object.assign(words.style, { maxWidth: "220px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", direction: "ltr" });

  const mine = () => controller.isOwner(FIELD_OWNER) && last.phase !== "idle";

  function place() {
    if (!field) return;
    if (!field.isConnected) return leave();
    const box = field.getBoundingClientRect();
    // Hide while the field is scrolled away or covered.
    const hit = page.elementFromPoint(box.left + box.width / 2, box.top + Math.min(box.height / 2, 14));
    const seen = box.width > 60 && !!hit && (hit === field || button.contains(hit) || !!field.parentElement?.contains(hit));
    button.style.display = seen ? "inline-flex" : "none";
    if (!seen) return;
    button.style.left = Math.max(4, box.right - 8 - button.offsetWidth) + "px";
    button.style.top = Math.max(4, box.top - (box.height < 48 ? 20 : 14)) + "px";
  }

  function draw() {
    if (!field) return;
    const running = mine();
    const other = last.phase !== "idle" && !running;
    const title = label(other ? "other" : running ? "fieldStop" : "fieldStart");
    icon.innerHTML = running ? STOP : LOGO;
    icon.style.opacity = last.phase === "loading" || last.phase === "finishing" ? "0.5" : "1";
    const text = error ?? (!running ? "" : last.phase === "loading" ? label("loading") : last.phase === "finishing" ? label("finishing") : last.preview || label("listen"));
    words.textContent = text;
    words.style.display = text ? "" : "none";
    button.style.paddingRight = text ? "9px" : "4px";
    button.title = title;
    button.setAttribute("aria-label", title);
    button.disabled = other;
    button.style.setProperty("--accent", look.accent);
    Object.assign(button.style, surface(field));
    place();
  }

  function enter(next: Field) {
    field = next;
    if (!button.isConnected) page.body.append(button);
    clearInterval(placer);
    placer = setInterval(place, 250); // the field can grow or move without a scroll event
    draw();
  }
  function leave() {
    field = null;
    clearInterval(placer);
    button.remove();
  }

  let read = 0;
  const focused = (event: Event) => {
    const target = event.target;
    const show = () => {
      if (mine()) return; // the button stays with the field being filled
      const kind = fieldKind(target);
      // The question card uses the composer's button right under it.
      if (kind === "marked" || kind === "plugin") enter(target as Field);
      else if (field) leave();
    };
    if (button.contains(target as Node)) return;
    show();
    if (Date.now() - read < 5_000) return;
    read = Date.now();
    refresh().then(() => { if (page.activeElement === target) show(); }, () => { read = 0; });
  };
  const blurred = () => setTimeout(() => {
    if (field && !mine() && page.activeElement !== field && page.activeElement !== button) leave();
  }, 150);
  // Keep the cursor in the field, and hide the press from the page: some plugins close the field when it
  // loses focus or on a press outside their window. This runs on window, before any listener on document.
  const hold = (event: Event) => {
    if (!button.contains(event.target as Node)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  const press = (event: Event) => {
    event.stopPropagation();
    if (field) toggleField(controller, field);
  };
  const unsubscribe = controller.subscribe(() => {
    const before = last;
    last = controller.getState();
    if (mine() && dictating && dictating !== field && fieldKind(dictating) !== "question") enter(dictating);
    if (field && last.error && last.error !== before.error && dictating === field) {
      error = `${label("fieldFailed")} ${last.error}`;
      clearTimeout(errorTimer);
      errorTimer = setTimeout(() => { error = null; draw(); }, 5_000);
    }
    if (last.phase === "loading") error = null;
    if (before.phase !== last.phase || before.preview !== last.preview || before.error !== last.error) draw();
    if (before.phase !== "idle" && last.phase === "idle") blurred();
  });
  page.addEventListener("focusin", focused, true);
  page.addEventListener("focusout", blurred, true);
  page.addEventListener("scroll", place, true);
  globalThis.addEventListener?.("resize", place);
  globalThis.addEventListener?.("pointerdown", hold, true);
  globalThis.addEventListener?.("mousedown", hold, true);
  button.addEventListener("click", press);

  return () => {
    unsubscribe();
    clearTimeout(errorTimer);
    page.removeEventListener("focusin", focused, true);
    page.removeEventListener("focusout", blurred, true);
    page.removeEventListener("scroll", place, true);
    globalThis.removeEventListener?.("resize", place);
    globalThis.removeEventListener?.("pointerdown", hold, true);
    globalThis.removeEventListener?.("mousedown", hold, true);
    leave();
  };
}
