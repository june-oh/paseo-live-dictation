import type { TextSink } from "./controller";

// The plugin SDK writes only into a composer. When an agent asks a question, Paseo shows a card
// above the composer with its own answer field ("Other"), which the SDK cannot reach. On desktop
// the app is a web page, so dictation writes into that field directly: it is found by the card's
// test id, and text goes in with the browser's insertText command, which updates the field the
// way typing does. If Paseo changes the card, this finds nothing and dictation uses the composer.

type Field = HTMLInputElement | HTMLTextAreaElement;

const CARD = '[data-testid="question-form-card"]';
const doc: Document | undefined = (globalThis as { document?: Document }).document;

function isQuestionField(el: unknown): el is Field {
  if (!el || typeof (el as Element).closest !== "function") return false;
  const tag = (el as Element).tagName;
  if (tag !== "TEXTAREA" && tag !== "INPUT") return false;
  return Boolean((el as Element).closest(CARD));
}

// Pressing the composer button takes focus from the field first, so remember which field lost it.
let lastBlur: { field: Field; at: number } | null = null;
doc?.addEventListener(
  "focusout",
  (event) => {
    if (isQuestionField(event.target)) lastBlur = { field: event.target, at: Date.now() };
  },
  true,
);

/** The question card's answer field the user is typing in, or just left to press the button. */
export function activeQuestionField(): Field | null {
  if (!doc) return null;
  if (isQuestionField(doc.activeElement)) return doc.activeElement;
  if (lastBlur && Date.now() - lastBlur.at < 1500 && lastBlur.field.isConnected) return lastBlur.field;
  return null;
}

/** Dictation into a question card's answer field. `gone` turns true when the card closes. */
export function questionFieldSink(field: Field): TextSink & { gone(): boolean } {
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
      if (!field.isConnected) throw new Error("The question was answered.");
      field.focus();
      if (options?.selection) field.setSelectionRange(options.selection.start, options.selection.end);
    },
    gone: () => !field.isConnected,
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
