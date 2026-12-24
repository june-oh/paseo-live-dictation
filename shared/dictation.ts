import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const MODELS = ["nano", "2b"] as const;
export type Model = (typeof MODELS)[number];
export const LATENCIES = ["low", "balanced", "accurate"] as const;
// Minutes without dictation before the speech worker quits and frees its GPU memory and RAM.
// The next press loads the model again. "never" keeps it loaded until Paseo closes.
// Where the model runs. "auto" uses a CUDA GPU when there is one; "cpu" is for Macs and small GPUs.
export const DEVICES = ["auto", "cpu"] as const;
// "builtin" runs ONNX Runtime inside Paseo's own runtime; "python" runs the PyTorch worker.
export const ENGINES = ["builtin", "python"] as const;
export type Engine = (typeof ENGINES)[number];
export const UNLOAD_AFTER = ["10", "20", "60", "never"] as const;
export const SPEECH_SERVER = ["off", "on"] as const;

export const MODEL_LABELS: Record<Model, { label: string; short: string; description: string }> = {
  nano: { label: "Nano · Fast", short: "Nano", description: "Starts in seconds and uses little GPU memory." },
  "2b": { label: "2B · Accurate", short: "2B", description: "Fewer mistakes, especially in mixed languages. Needs about 5 GB of GPU memory." },
};

// The 14 languages Cohere Transcribe 2 supports. "auto" lets the model detect the language.
export const LANGUAGES = [
  { value: "auto", label: "Detect automatically" },
  { value: "en", label: "English" },
  { value: "ko", label: "Korean" },
  { value: "ja", label: "Japanese" },
  { value: "zh", label: "Chinese" },
  { value: "vi", label: "Vietnamese" },
  { value: "fr", label: "French" },
  { value: "de", label: "German" },
  { value: "es", label: "Spanish" },
  { value: "it", label: "Italian" },
  { value: "pt", label: "Portuguese" },
  { value: "nl", label: "Dutch" },
  { value: "pl", label: "Polish" },
  { value: "el", label: "Greek" },
  { value: "ar", label: "Arabic" },
] as const;

export const dictationSettings = defineSettings({
  id: "dictation",
  scope: "host",
  version: 1,
  schema: z.object({
    // Unset until the user picks one: then a Python already configured keeps working, and a new
    // install starts on the built-in engine. See resolveEngine.
    engine: z.enum(ENGINES).optional(),
    python: z.string().default("python"),
    model: z.enum(MODELS).default("nano"),
    language: z.enum(LANGUAGES.map((l) => l.value) as [string, ...string[]]).catch("auto").default("auto"),
    latency: z.enum(LATENCIES).default("balanced"),
    unloadAfter: z.enum(UNLOAD_AFTER).default("10"),
    device: z.enum(DEVICES).default("auto"),
    // OpenAI-compatible speech-to-text on 127.0.0.1 (server/endpoint.ts). Off until turned on.
    speechServer: z.enum(SPEECH_SERVER).catch("off").default("off"),
    speechServerPort: z.number().int().min(1024).max(65535).catch(8791).default(8791),
    // Keeps each transcript in a local file (speech-server.log in the plugin cache). Off by default.
    speechServerLog: z.enum(SPEECH_SERVER).catch("off").default("off"),
    // Plugins whose fields show the microphone button (shared/plugins.ts). None until the user picks.
    fieldPlugins: z.array(z.string().max(80)).max(100).catch([]).default([]),
    // Fields that their own plugin marked for dictation.
    markedFields: z.enum(SPEECH_SERVER).catch("on").default("on"),
  }),
});

export function resolveEngine(values: { engine?: Engine; python: string }): Engine {
  return values.engine ?? (values.python !== "python" ? "python" : "builtin");
}

/** Which fields outside the composer may show the button. Read when the user enters one. */
export const fieldsRpc = defineRpc({
  name: "dictation.fields",
  input: z.object({}),
  output: z.object({ marked: z.boolean(), plugins: z.array(z.string()) }),
});

export const statusRpc = defineRpc({
  name: "dictation.status",
  input: z.object({}),
  output: z.object({
    ok: z.boolean(),
    message: z.string().optional(),
    python: z.string().optional(),
    engine: z.enum(ENGINES).optional(),
    // False when the built-in engine still needs ONNX Runtime; the first download installs it.
    engineReady: z.boolean().optional(),
    cuda: z.boolean().optional(),
    gpu: z.string().nullable().optional(),
    microphone: z.string().nullable().optional(),
    models: z.record(z.string(), z.boolean()).optional(),
    // What the speech worker holds now. `loaded` is empty when nothing is in memory.
    loaded: z.array(z.string()).optional(),
    device: z.string().nullable().optional(),
    gpuBytes: z.number().nullable().optional(),
    ramBytes: z.number().nullable().optional(),
    // Why the speech server could not start (a port in use), or null.
    speechServerError: z.string().nullable().optional(),
  }),
});

export const stopRpc = defineRpc({
  name: "dictation.stop",
  input: z.object({ id: z.string().min(1).max(100) }),
  output: z.object({ ok: z.boolean() }),
});

export const listenSubscription = defineSubscription({
  name: "dictation.listen",
  input: z.object({ id: z.string().min(1).max(100) }),
  event: z.discriminatedUnion("type", [
    z.object({ type: z.literal("loading") }),
    // `model` is the model actually listening: Nano while a bigger one is still loading.
    z.object({
      type: z.literal("started"),
      model: z.string().optional(),
      // "cuda" or "cpu": where the listening model runs.
      device: z.string().optional(),
      // Memory the speech worker holds once the model is ready, in bytes.
      gpuBytes: z.number().optional(),
      ramBytes: z.number().optional(),
    }),
    z.object({ type: z.literal("text"), text: z.string() }),
    // A finished sentence decoded again on its own: replace `old`, inserted earlier, with `text`.
    z.object({ type: z.literal("revise"), old: z.string(), text: z.string() }),
    // A guess at the words past the committed text, shown in gray; replaced on every step.
    z.object({ type: z.literal("preview"), text: z.string() }),
    // Microphone loudness from 0 to 1, twenty times a second.
    z.object({ type: z.literal("level"), value: z.number() }),
    z.object({ type: z.literal("notice"), message: z.string() }),
    z.object({ type: z.literal("error"), message: z.string() }),
  ]),
});

/** Loads Nano, then the chosen model, in the background so the first press starts quickly. */
export const warmRpc = defineRpc({
  name: "dictation.warm",
  input: z.object({}),
  output: z.object({ ok: z.boolean() }),
});

export const downloadSubscription = defineSubscription({
  name: "dictation.download",
  input: z.object({ model: z.enum(MODELS) }),
  event: z.discriminatedUnion("type", [
    z.object({ type: z.literal("progress"), line: z.string() }),
    z.object({ type: z.literal("done") }),
    z.object({ type: z.literal("error"), message: z.string() }),
  ]),
});

/**
 * Installs what the chosen engine needs, only on request: ONNX Runtime for the built-in engine, or a
 * Python environment for the Python engine, both in the plugin's cache folder.
 */
export const setupSubscription = defineSubscription({
  name: "dictation.setup",
  // `force` installs the built-in engine's packages again even when their version matches.
  input: z.object({ force: z.boolean().optional() }),
  event: z.discriminatedUnion("type", [
    z.object({ type: z.literal("log"), line: z.string() }),
    // `python` is the new environment's executable, which the client saves; absent for the built-in engine.
    z.object({ type: z.literal("done"), python: z.string().optional() }),
    z.object({ type: z.literal("error"), message: z.string() }),
  ]),
});
