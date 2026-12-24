import type { TextSink } from "./controller";
import { findPlugin } from "../shared/plugins";

// The plugin SDK writes only into a composer. On desktop the app is a web page, so dictation can also
// write into other fields directly, with the browser's insertText command, which updates a field the
// way typing does. Three kinds of field count:
// 1. The "Other" answer on Paseo's question card, found by the card's test id.
// 2. A field whose plugin asks for it with data-live-dictation="on" (docs/for-plugins.md).
// 3. A field of a plugin that the user turned on in settings, found by the plugin id that Paseo keeps
//    on the React tree above it. If Paseo changes that, this finds nothing and the button stays away.

export type Field = HTMLInputElement | HTMLTextAreaElement;
export type Allowed = { marked: boolean; plugins: readonly string[] };

const CARD = '[data-testid="question-form-card"]';
const MARK = "data-live-dictation";
const doc: Document | undefined = (globalThis as { document?: Document }).document;

/** What the user allows. index.client.tsx keeps it in step with the settings. */
let allowed: Allowed = { marked: true, plugins: [] };
export function setAllowed(next: Allowed) {
  allowed = next;
}

function writable(el: unknown): el is Field {
  if (!el || typeof (el as Element).closest !== "function") return false;
  const { tagName, type, readOnly, disabled } = el as HTMLInputElement;
  if (readOnly || disabled) return false;
  return tagName === "TEXTAREA" || (tagName === "INPUT" && (type === "text" || type === ""));
}

type Fiber = { memoizedProps?: Record<string, unknown> | null; return?: Fiber | null };
type Installation = { id?: unknown; invoke?: unknown } | null | undefined;

/** The id of the plugin that drew this element, or null for Paseo's own. */
export function pluginOf(el: Element): string | null {
  const key = Object.keys(el).find((name) => name.startsWith("__reactFiber$"));
  let fiber = key ? (el as unknown as Record<string, Fiber | null>)[key] : null;
  for (let steps = 0; fiber && steps < 2000; steps++, fiber = fiber.return ?? null) {
    const props = fiber.memoizedProps;
    if (!props || typeof props !== "object") continue;
    const environment = props.environment as { installation?: Installation } | null | undefined;
    for (const found of [props.plugin, props.installation, environment?.installation] as Installation[]) {
      if (found && typeof found === "object" && typeof found.id === "string" && typeof found.invoke === "function") return found.id;
    }
  }
  return null;
}

/** Why dictation may write into this element, or null when it may not. */
export function fieldKind(el: unknown): "question" | "marked" | "plugin" | null {
  if (!writable(el)) return null;
  if (el.closest(CARD)) return "question";
  const mark = el.closest(`[${MARK}]`)?.getAttribute(MARK);
  // A plugin can also refuse with "off".
  if (mark) return mark === "off" || !allowed.marked ? null : "marked";
  if (!allowed.plugins.length) return null;
  const plugin = findPlugin(pluginOf(el), el);
  if (!plugin || !allowed.plugins.includes(plugin.id)) return null;
  return el.tagName === "TEXTAREA" || plugin.oneLine ? "plugin" : null;
}

// Pressing the composer button takes focus from the field first, so remember which field lost it.
let lastBlur: { field: Field; at: number } | null = null;

/** Remembers the field that lost focus. Returns the cleanup. */
export function watchFields() {
  const blurred = (event: Event) => {
    if (fieldKind(event.target)) lastBlur = { field: event.target as Field, at: Date.now() };
  };
  doc?.addEventListener("focusout", blurred, true);
  return () => doc?.removeEventListener("focusout", blurred, true);
}

/** The supported field the user is typing in, or just left to press the button. */
export function activeField(): Field | null {
  if (!doc) return null;
  if (fieldKind(doc.activeElement)) return doc.activeElement as Field;
  if (lastBlur && Date.now() - lastBlur.at < 1500 && lastBlur.field.isConnected) return lastBlur.field;
  return null;
}

/**
 * Dictation into a field. `gone` turns true when the field closes or hides, and `sent` when text was there and
 * the field empties, as it does after sending.
 */
export function fieldSink(field: Field): TextSink & { gone(): boolean; sent(): boolean } {
  let filled = false;
  const insert = (text: string) => {
    if (!field.isConnected) return;
    field.focus();
    doc?.execCommand("insertText", false, text);
  };
  return {
    get prompt() {
      return field.value;
    },
    insertText: insert,
    setPrompt(text: string) {
      if (!field.isConnected || field.value === text) return;
      const { start, end, delta } = diff(field.value, text);
      field.focus();
      field.setSelectionRange(start, end);
      doc?.execCommand("insertText", false, text.slice(start, end + delta));
    },
    async focus(options) {
      if (!field.isConnected) throw new Error("The field is closed.");
      field.focus();
      if (options?.selection) field.setSelectionRange(options.selection.start, options.selection.end);
    },
    gone: () => !field.isConnected || !field.getClientRects().length,
    sent() {
      if (field.value.trim()) filled = true;
      return filled && !field.value;
    },
  };
}

/** The range of `prev` that differs from `next`, so only that part is retyped. */
function diff(prev: string, next: string) {
  let start = 0;
  const max = Math.min(prev.length, next.length);
  while (start < max && prev[start] === next[start]) start++;
  let tail = 0;
  while (tail < max - start && prev[prev.length - 1 - tail] === next[next.length - 1 - tail]) tail++;
  return { start, end: prev.length - tail, delta: next.length - prev.length };
}
