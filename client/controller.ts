import type { PluginClientContext } from "@getpaseo/plugin/client";
import { listenSubscription, stopRpc, warmRpc } from "../shared/dictation";

export type Phase = "idle" | "loading" | "listening" | "finishing";

/** Where dictated text goes: a composer, or the preview in settings. */
export interface TextSink {
  readonly prompt: string;
  insertText(text: string): void;
  /** Replaces the whole prompt. With it, dictated text stays where it started even if the cursor moves. */
  setPrompt?(text: string): void;
  /** Puts the cursor in the composer; with `at`, the cursor goes to that offset. */
  focus?(options?: { selection?: { start: number; end: number } }): Promise<void>;
  /** A field outside the composer (a question card's answer): true once it is gone. */
  gone?(): boolean;
  /** The same kind of field: true once its text was sent, so nothing more goes in. */
  sent?(): boolean;
}

/** Where `next` differs from `prev`: the changed range in `prev` and how much longer `next` is. */
function changedRange(prev: string, next: string) {
  let start = 0;
  const max = Math.min(prev.length, next.length);
  while (start < max && prev[start] === next[start]) start++;
  let tail = 0;
  while (tail < max - start && prev[prev.length - 1 - tail] === next[next.length - 1 - tail]) tail++;
  return { start, end: prev.length - tail, delta: next.length - prev.length };
}

export interface DictationState {
  phase: Phase;
  /** Text inserted during this dictation. */
  committed: string;
  /** Gray guess at the words being spoken, not inserted yet. */
  preview: string;
  /** Recent loudness values, oldest first, from 0 to 1. */
  levels: readonly number[];
  /** Bars started so far; the waveform slides one bar to the left each time it grows. */
  bars: number;
  /** The model actually listening, once started. */
  model: string | null;
  /** Seconds the last model load took in this app session, shown as the expected wait. */
  lastLoadSeconds: number | null;
  /** "cuda" or "cpu", once started. */
  device: string | null;
  /** GPU memory and RAM the speech worker holds, in bytes, once started. */
  gpuBytes: number | null;
  ramBytes: number | null;
  notice: string | null;
  error: string | null;
}

const LEVELS = 40;
// Levels arrive 20 times a second. One bar per level scrolled 24 bars past in 1.2 s, too fast to
// read. A bar now holds the loudest of two levels (100 ms, about half a syllable), so the row shows
// the last 2.4 s; the newest bar still moves with every level, so the reaction stays immediate.
const LEVELS_PER_BAR = 2;
const IDLE: DictationState = {
  phase: "idle",
  committed: "",
  preview: "",
  levels: new Array(LEVELS).fill(0),
  bars: 0,
  model: null,
  lastLoadSeconds: null,
  device: null,
  gpuBytes: null,
  ramBytes: null,
  notice: null,
  error: null,
};

/**
 * One dictation at a time, owned by the plugin installation rather than by a composer item:
 * Paseo can mount an item twice (toolbar and overflow sheet) and unmounts it with the sheet.
 */
export class DictationController {
  private state: DictationState = IDLE;
  private id: string | null = null;
  private owner: object | null = null;
  private sawPrompt = false;
  /**
   * Dictated text is anchored: after the first piece goes in at the cursor, later pieces are
   * placed right after the earlier ones with setPrompt, so clicking elsewhere does not move them.
   * `expected` is the prompt as this controller last wrote or saw it; `written` holds prompts it
   * wrote that the composer may still report late.
   */
  private anchor: number | null = null;
  private expected: string | null = null;
  private written = new Set<string>();
  private queued: string[] = [];
  private sink: TextSink | null = null;
  private listeners = new Set<() => void>();
  private warmed = false;

  constructor(private client: PluginClientContext) {}

  getState = (): DictationState => this.state;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private update(patch: Partial<DictationState>) {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  /** Loads the models in the background once per app session, so the first press is quick. */
  warm() {
    if (this.warmed) return;
    this.warmed = true;
    this.client.rpc(warmRpc, {}).catch(() => {
      this.warmed = false; // not configured yet; try again next time
    });
  }

  isOwner(owner: object) {
    return this.owner === owner;
  }

  /**
   * The owner's composer reports its prompt. When text was there and the prompt empties, the
   * message was sent or cleared: stop listening and drop what has not been inserted.
   */
  observePrompt(owner: object, prompt: string) {
    if (this.owner !== owner || this.state.phase === "idle" || this.sink?.gone) return;
    if (prompt.trim()) this.sawPrompt = true;
    else if (this.sawPrompt) return this.cancel();
    this.follow(prompt);
  }

  /** Keeps the anchor on the dictated text when the prompt changes. */
  private follow(prompt: string) {
    if (this.expected === null || prompt === this.expected) return;
    if (this.anchor === null) {
      // The first piece went in with insertText; find where it landed.
      const { start, delta } = changedRange(this.expected, prompt);
      this.anchor = start + delta;
      this.expected = prompt;
      const rest = this.queued.join("");
      this.queued = [];
      if (rest) this.place(rest);
      return;
    }
    if (this.written.has(prompt)) return; // an older prompt of ours, reported late
    // The user edited the prompt while speaking: move the anchor with the text before it.
    const { start, end, delta } = changedRange(this.expected, prompt);
    if (end <= this.anchor) this.anchor += delta;
    else if (start < this.anchor) this.anchor = Math.max(start, Math.min(prompt.length, this.anchor + delta));
    this.anchor = Math.min(this.anchor, prompt.length);
    this.expected = prompt;
  }

  /**
   * Replaces a finished sentence with its second decoding. Only text this dictation inserted and
   * the user has not touched is replaced: the last match of `old` that ends at or before the anchor.
   */
  private revise(old: string, text: string) {
    const sink = this.sink;
    const committed = this.state.committed;
    const at = committed.lastIndexOf(old);
    if (!sink || at < 0 || !old) return;
    if (sink.gone) this.follow(sink.prompt);
    const nextCommitted = committed.slice(0, at) + text + committed.slice(at + old.length);
    if (!sink.setPrompt || this.anchor === null || this.expected === null) {
      this.update({ committed: nextCommitted });
      return;
    }
    const start = this.expected.lastIndexOf(old, this.anchor - old.length);
    if (start < 0 || start + old.length > this.anchor) return;
    const next = this.expected.slice(0, start) + text + this.expected.slice(start + old.length);
    this.anchor += text.length - old.length;
    this.expected = next;
    this.written.add(next);
    sink.setPrompt(next);
    this.update({ committed: nextCommitted });
  }

  /** Inserts dictated text at the anchor, or at the cursor before the anchor is known. */
  private place(text: string) {
    const sink = this.sink;
    if (!sink) return;
    if (sink.gone) this.follow(sink.prompt); // a field has no prompt reports; read it here
    if (!sink.setPrompt) return sink.insertText(text);
    if (this.expected === null) {
      // First piece: at the cursor, where the user chose to start.
      this.expected = sink.prompt;
      if (sink.focus) {
        // Focus first so the text lands in this composer even if the user clicked elsewhere.
        void sink.focus().catch(() => undefined).then(() => sink.insertText(text));
        return;
      }
      sink.insertText(text);
      return;
    }
    if (this.anchor === null) {
      this.queued.push(text);
      return;
    }
    const next = this.expected.slice(0, this.anchor) + text + this.expected.slice(this.anchor);
    this.anchor += text.length;
    this.expected = next;
    this.written.add(next);
    if (this.written.size > 50) this.written.delete(this.written.values().next().value as string);
    sink.setPrompt(next);
    // Keep the cursor right after the dictated words, so the prompt keeps focus while speaking.
    const at = this.anchor;
    void sink.focus?.({ selection: { start: at, end: at } }).catch(() => undefined);
  }

  /** Resolves when the microphone is live; rejects with the reason it could not start. */
  start(sink: TextSink, owner: object): Promise<void> {
    if (this.state.phase !== "idle") return Promise.reject(new Error("Dictation is already running."));
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    this.id = id;
    this.owner = owner;
    this.sawPrompt = Boolean(sink.prompt.trim());
    this.sink = sink;
    this.anchor = null;
    this.expected = null;
    this.written.clear();
    this.queued = [];
    // Dictation writes into this composer, so give it focus now: the first words go in at its cursor.
    void sink.focus?.().catch(() => undefined);
    this.update({ ...IDLE, phase: "loading", lastLoadSeconds: this.state.lastLoadSeconds });
    // A question card closes when it is answered: stop, rather than write into nothing.
    const watch = sink.gone
      ? setInterval(() => {
          if (this.id !== id) return;
          if (sink.gone?.()) void this.stop();
          else if (sink.sent?.()) this.cancel();
        }, 300)
      : null;
    let first = true;
    let barFill = 0; // levels received in this dictation, to group them into bars
    const pressedAt = Date.now();
    let loadedModel = false; // the worker loaded a model for this press, rather than reusing one
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (error?: Error) => {
        if (settled) return;
        settled = true;
        if (error) reject(error);
        else resolve();
      };
      const finish = (error?: Error) => {
        if (this.id !== id) return;
        if (watch) clearInterval(watch);
        this.id = null;
        this.owner = null;
        // Words still waiting for the anchor go in at the cursor rather than being lost.
        if (this.queued.length && this.sink) this.sink.insertText(this.queued.join(""));
        this.queued = [];
        this.sink = null;
        this.expected = null;
        this.update({ ...IDLE, lastLoadSeconds: this.state.lastLoadSeconds, error: error?.message ?? this.state.error });
        // A cancel the user chose is not an error, even before the microphone opened.
        const chose = this.userCancelled;
        this.userCancelled = false;
        done(error ?? (chose ? undefined : new Error("Dictation stopped before the microphone opened.")));
      };
      const handle = this.client.subscribe(
        listenSubscription,
        { id },
        (event) => {
          if (this.id !== id) return;
          switch (event.type) {
            case "loading":
              loadedModel = true;
              this.update({ phase: "loading" });
              break;
            case "started":
              this.update({
                phase: this.state.phase === "finishing" ? "finishing" : "listening",
                model: event.model ?? null,
                device: event.device ?? null,
                ...(loadedModel ? { lastLoadSeconds: Math.round((Date.now() - pressedAt) / 1000) } : {}),
                gpuBytes: event.gpuBytes ?? null,
                ramBytes: event.ramBytes ?? null,
              });
              done();
              break;
            case "text": {
              let text = event.text;
              // Keep a space between earlier prompt text and the first dictated word.
              if (first) {
                const before = sink.prompt;
                if (before && !/\s$/.test(before) && !/^\s/.test(text)) text = " " + text;
                if (!before) text = text.replace(/^\s+/, "");
                first = false;
              }
              this.place(text);
              this.update({ committed: this.state.committed + text });
              break;
            }
            case "revise":
              this.revise(event.old, event.text);
              break;
            case "preview":
              this.update({ preview: event.text });
              break;
            case "level":
              if (barFill % LEVELS_PER_BAR === 0) {
                this.update({ levels: [...this.state.levels.slice(1), event.value], bars: this.state.bars + 1 });
              } else {
                const levels = [...this.state.levels];
                levels[levels.length - 1] = Math.max(levels[levels.length - 1], event.value);
                this.update({ levels });
              }
              barFill += 1;
              break;
            case "notice":
              this.update({ notice: event.message });
              break;
            case "error":
              this.update({ error: event.message });
              done(new Error(event.message));
              break;
          }
        },
        { onClosed: ({ error }) => finish(error) },
      );
      handle.ready.catch((error: unknown) => finish(error instanceof Error ? error : new Error(String(error))));
      this.release = () => {
        handle();
        finish();
      };
    });
  }

  private release: (() => void) | null = null;
  private userCancelled = false;

  /** Stops listening; the last words still arrive before the subscription closes. */
  async stop(): Promise<void> {
    const id = this.id;
    if (!id || this.state.phase === "finishing") return;
    this.update({ phase: "finishing", preview: "" });
    let ok = false;
    let failure: string | null = null;
    try {
      ({ ok } = await this.client.rpc(stopRpc, { id }));
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    if (ok) return;
    // The daemon no longer knows this session: it may have just ended by itself, with its last words
    // still on the way. Give the subscription a moment to close, then close it here.
    setTimeout(() => {
      if (this.id !== id) return;
      if (failure) this.update({ error: `Stopping failed: ${failure}` });
      this.cancel();
    }, 3_000);
  }

  /** Stops at once and drops words not inserted yet (the daemon cancels on release). */
  cancel() {
    this.userCancelled = this.release !== null;
    const release = this.release;
    this.release = null;
    release?.();
  }
}
