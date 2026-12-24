# Add Live Dictation to your plugin

Your plugin can let people dictate into its own text fields. The speech runs on the user's own computer. You do not add a dependency. If Live Dictation is not installed, nothing changes in your plugin.

This works in the desktop app, where Paseo is a web page. On a phone, Live Dictation stays hidden.

There are two ways. Most plugins need only the first.

## 1. Mark a field

Add one prop to a `TextInput`:

```tsx
<TextInput
  multiline
  value={text}
  onChangeText={setText}
  {...({ dataSet: { liveDictation: "on" } } as object)}
/>
```

The spread is only for TypeScript, because React Native's types do not include `dataSet`. In plain HTML, write `data-live-dictation="on"`. You can also put the mark on a parent element. It then covers every text field inside it.

When the user clicks into the field, a small button appears at its top right corner. The user presses it, speaks, and presses it again to stop. The words arrive through `onChangeText`, the same as typing. When your plugin clears the field after sending, dictation stops.

- The mark works on a `TextInput` or an HTML `input` or `textarea`. It does not work on `contenteditable` or inside a shadow root.
- Password fields never get the button.
- Use `"off"` to keep the button away from a field.
- The user can turn all marked fields off in Live Dictation's settings. They are on by default.

## 2. Use your own button

Live Dictation shares an object on the page. Look for it each time you need it, because the user can turn the plugin on or off.

```ts
type Phase = "idle" | "loading" | "listening" | "finishing";

interface LiveDictation {
  version: number;
  getState(): { phase: Phase; preview: string; error: string | null };
  subscribe(listener: () => void): () => void;
  start(sink: Sink, owner: object): Promise<void>;
  stop(): Promise<void>;
  cancel(): void;
}

interface Sink {
  readonly prompt: string;
  insertText(text: string): void;
  setPrompt(text: string): void;
  gone(): boolean;
  sent?(): boolean;
}

const live = (globalThis as any)[Symbol.for("june-oh.live-dictation")] as LiveDictation | undefined;
```

Start it with a sink that reads and writes your text:

```ts
await live.start(
  {
    get prompt() { return textRef.current; },
    insertText: (text) => write(textRef.current + text),
    setPrompt: (text) => write(text),
    gone: () => closedRef.current,
  },
  {},
);
```

`write` must change `textRef.current` at once and not wait for the next render. Live Dictation reads `prompt` again before it adds more words.

| Member | What it does |
|---|---|
| `start` | Resolves when the microphone is open. Rejects with the reason when it cannot start, for example when another dictation runs. |
| `stop` | Closes the microphone and adds the last words. The phase then goes from `finishing` to `idle`. |
| `cancel` | Closes the microphone and drops the words that are not in the text yet. |
| `getState().preview` | A guess at the words being spoken. They are not in the text yet. |
| `gone` | Return `true` when your field closes. Dictation then stops. |
| `sent` | Optional. Return `true` when the user sent the text. Dictation then cancels, so no late words arrive in an empty field. |

One dictation runs at a time. Check that `getState().phase` is `"idle"` before you start, and call `stop` or `cancel` only for a dictation that you started. The microphone is the one on the computer that runs the Paseo daemon.

The object has more state than this page lists. Use only what is listed here. `version` is 1. New members can appear, and `version` goes up when they do.

[Mira](https://github.com/june-oh/paseo-mira) uses this for its side question box. See its `client/dictate.ts`.

## Get a switch in the settings

Live Dictation also has a list of plugins that work without any change on their side. To add one, open an issue with the plugin's id at https://github.com/june-oh/paseo-live-dictation/issues, or add a line to [`shared/plugins.ts`](../shared/plugins.ts) and open a pull request.
