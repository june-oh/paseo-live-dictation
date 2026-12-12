import type { PluginClientContext } from "@getpaseo/plugin/client";
import { listenSubscription, stopRpc, warmRpc } from "../shared/dictation";

export type Phase = "idle" | "loading" | "listening" | "finishing";

/** Where dictated text goes: a composer, or the preview in settings. */
export interface TextSink {
  readonly prompt: string;
  insertText(text: string): void;
}

export interface DictationState {
  phase: Phase;
  /** Text inserted during this dictation. */
  committed: string;
  /** Gray guess at the words being spoken, not inserted yet. */
  preview: string;
  /** Recent loudness values, oldest first, from 0 to 1. */
  levels: readonly number[];
  /** The model actually listening, once started. */
  model: string | null;
  notice: string | null;
  error: string | null;
}

const LEVELS = 40;
const IDLE: DictationState = {
  phase: "idle",
  committed: "",
  preview: "",
  levels: new Array(LEVELS).fill(0),
  model: null,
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
    if (this.owner !== owner || this.state.phase === "idle") return;
    if (prompt.trim()) this.sawPrompt = true;
    else if (this.sawPrompt) this.cancel();
  }

  /** Resolves when the microphone is live; rejects with the reason it could not start. */
  start(sink: TextSink, owner: object, path?: string): Promise<void> {
    if (this.state.phase !== "idle") return Promise.reject(new Error("Dictation is already running."));
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    this.id = id;
    this.owner = owner;
    this.sawPrompt = Boolean(sink.prompt.trim());
    this.update({ ...IDLE, phase: "loading" });
    let first = true;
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
        this.id = null;
        this.owner = null;
        this.update({ ...IDLE, error: error?.message ?? this.state.error });
        done(error ?? new Error("Dictation stopped before the microphone opened."));
      };
      const handle = this.client.subscribe(
        listenSubscription,
        { id, ...(path ? { path } : {}) },
        (event) => {
          if (this.id !== id) return;
          switch (event.type) {
            case "loading":
              this.update({ phase: "loading" });
              break;
            case "started":
              this.update({
                phase: this.state.phase === "finishing" ? "finishing" : "listening",
                model: event.model ?? null,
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
              sink.insertText(text);
              this.update({ committed: this.state.committed + text });
              break;
            }
            case "preview":
              this.update({ preview: event.text });
              break;
            case "level":
              this.update({ levels: [...this.state.levels.slice(1), event.value] });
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

  /** Stops listening; the last words still arrive before the subscription closes. */
  async stop(): Promise<void> {
    const id = this.id;
    if (!id || this.state.phase === "finishing") return;
    this.update({ phase: "finishing", preview: "" });
    await this.client.rpc(stopRpc, { id });
  }

  /** Stops at once and drops words not inserted yet (the daemon cancels on release). */
  cancel() {
    const release = this.release;
    this.release = null;
    release?.();
  }
}
