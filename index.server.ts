import type { PluginServerContext } from "@getpaseo/plugin/server";
import { downloadOnnxModel, onnxEp, onnxModelReady, onnxRuntimeReady, setUpOnnx } from "./server/onnx";
import { SpeechServer } from "./server/endpoint";
import { cacheDir, setUpPython } from "./server/setup";
import { appendFile, copyFile, mkdir, readdir, rm } from "node:fs/promises";
import { extname, join } from "node:path";
import { downloadModel, type Engine, WorkerHost } from "./server/worker-host";
import {
  dictationSettings,
  resolveEngine,
  downloadSubscription,
  listenSubscription,
  setupSubscription,
  fieldsRpc,
  statusRpc,
  stopRpc,
  warmRpc,
} from "./shared/dictation";

const KEEP_AUDIO = 200; // newest recordings kept in speech-server-audio

/** Copies a received recording into speech-server-audio and drops the oldest past KEEP_AUDIO. */
async function keepAudio(path: string): Promise<string | null> {
  try {
    const dir = join(cacheDir(), "speech-server-audio");
    await mkdir(dir, { recursive: true });
    const name = `${new Date().toISOString().replace(/[:.]/g, "-")}${extname(path) || ".wav"}`;
    await copyFile(path, join(dir, name));
    const files = (await readdir(dir)).sort();
    for (const old of files.slice(0, Math.max(0, files.length - KEEP_AUDIO))) await rm(join(dir, old), { force: true });
    return name;
  } catch {
    return null;
  }
}

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(dictationSettings);
  const worker = new WorkerHost();

  // Setup and downloads write into the same cache folder, so only one runs at a time.
  let installing: string | null = null;
  async function exclusive<T>(what: string, run: () => Promise<T>): Promise<T> {
    if (installing) throw new Error(`Wait until the ${installing} in progress has finished.`);
    installing = what;
    try {
      return await run();
    } finally {
      installing = null;
    }
  }

  async function current() {
    const state = await settings.read();
    if (state.status !== "ready") throw new Error(`Invalid settings: ${state.error}`);
    worker.setDevice(state.values.device);
    const kind = resolveEngine(state.values);
    const engine: Engine = kind === "python" ? { kind, python: state.values.python } : { kind };
    return { ...state.values, kind, engine };
  }

  // Release our connection after inactivity. Other clients may still need the model.
  function unloadLater(unloadAfter: string) {
    worker.unloadAfter(unloadAfter === "never" ? null : Number(unloadAfter) * 60_000);
  }

  let speechError: string | null = null;
  server.handle(fieldsRpc, async () => {
    const state = await settings.read();
    return state.status === "ready"
      ? { marked: state.values.markedFields === "on", plugins: state.values.fieldPlugins }
      : { marked: true, plugins: [] };
  });
  server.handle(statusRpc, async () => ({ ...(await readStatus()), speechServerError: speechError }));
  async function readStatus() {
    const { engine, kind, device } = await current();
    if (kind === "builtin" && !onnxRuntimeReady()) {
      // `cuda` says whether a GPU will be used, so the settings show the right download size.
      return { ok: false, engine: kind, engineReady: false, cuda: onnxEp(device) === "dml", message: "Not set up yet. Press Set up and download under Speech model." };
    }
    // Checking the status should not start a worker that stays in memory.
    const wasRunning = worker.running;
    const s = await worker.status(engine);
    // Polling the settings screen is not dictation activity.
    if (!wasRunning) worker.quitIfIdle(30_000);
    if (!s.package) return { ok: false, engine: kind, message: String(s.message ?? "The speech worker is not available.") };
    return {
      ok: true,
      engine: kind,
      engineReady: true,
      python: `${s.python} (${s.executable})`,
      cuda: Boolean(s.cuda),
      gpu: (s.gpu as string | null) ?? null,
      microphone: (s.microphone as string | null) ?? null,
      // For the built-in engine the plugin knows which model files passed their hash check.
      models: kind === "builtin" ? { nano: onnxModelReady("nano", device), "2b": onnxEp(device) === "dml" && onnxModelReady("2b", device) } : (s.models as Record<string, boolean>),
      loaded: (s.loaded as string[] | undefined) ?? [],
      device: (s.device as string | null | undefined) ?? null,
      gpuBytes: (s.gpuBytes as number | null | undefined) ?? null,
      ramBytes: (s.ramBytes as number | null | undefined) ?? null,
    };
  }

  server.handle(stopRpc, ({ id }) => ({ ok: worker.stop(id) }));

  const warm = async () => {
    const { engine, model, unloadAfter } = await current();
    // Before setup there is nothing to load, and the worker would only fail to start.
    if (engine.kind === "builtin" && !onnxRuntimeReady()) return;
    worker.warm(engine, model === "nano" ? ["nano"] : ["nano", model]);
    unloadLater(unloadAfter);
  };
  server.handle(warmRpc, async () => {
    await warm();
    return { ok: true };
  });
  // OpenAI-compatible speech-to-text for Paseo's own dictation (the phone app) and other clients.
  let jobs = 0;
  const speech = new SpeechServer(
    async ({ path, model, language }) => {
      const s = await current();
      if (s.engine.kind === "builtin" && !onnxRuntimeReady()) throw new Error("Not set up yet. Press Set up and download under Speech model.");
      const id = `http-${++jobs}`;
      const used = { model: model ?? s.model, language: language ?? s.language };
      const t0 = Date.now();
      // With Log transcripts on, the received audio is kept too, to check what the client sent.
      const audio = s.speechServerLog === "on" ? await keepAudio(path) : null;
      unloadLater(s.unloadAfter);
      try {
        const out = await worker.transcribe(s.engine, { id, path, ...used });
        // The daemon log gets one line without the text; the text goes to a local file only when asked.
        if (s.speechServerLog === "on") {
          const line = { time: new Date().toISOString(), ...used, duration: out.duration ?? null, seconds: (Date.now() - t0) / 1000, detected: out.language ?? null, text: out.text, ...(audio ? { audio } : {}) };
          appendFile(join(cacheDir(), "speech-server.log"), JSON.stringify(line) + "\n", "utf8").catch(() => undefined);
        }
        console.log(`live-dictation: speech server ${used.model} ${used.language}: ${(out.duration ?? 0).toFixed(1)} s of audio in ${((Date.now() - t0) / 1000).toFixed(2)} s, ${out.text.length} characters${out.language ? `, ${out.language}` : ""}`);
        return out;
      } catch (err) {
        console.log(`live-dictation: speech server ${used.model} failed after ${((Date.now() - t0) / 1000).toFixed(2)} s: ${err instanceof Error ? err.message : String(err)}`);
        throw err;
      }
    },
    async () => (await current()).kind === "builtin",
  );
  const applySpeechServer = async () => {
    const { speechServer, speechServerPort } = await current();
    try {
      await speech.set(speechServer === "on" ? speechServerPort : null);
      speechError = null;
    } catch (err) {
      speechError = err instanceof Error ? err.message : String(err);
      console.error(`live-dictation: speech server: ${speechError}`);
    }
  };
  void applySpeechServer().catch(() => undefined);

  // A newly chosen model starts loading right away, not on the next press.
  const stopWatching = settings.subscribe((state) => {
    if (state.status !== "ready") return;
    if (worker.running) void warm().catch(() => undefined);
    void applySpeechServer().catch(() => undefined);
  });

  // The subscription stays open until the worker reports `stopped`, so the words decoded after
  // the user presses stop still reach the composer. Releasing the subscription cancels instead.
  server.handle(listenSubscription, async ({ id }, { push, signal }) => {
    const { engine, model, language, latency, device, unloadAfter } = await current();
    // Released while the settings were read: never turn the microphone on.
    if (signal.aborted) return;
    // 2B on the CPU gets its own message from the worker.
    if (engine.kind === "builtin" && !(model === "2b" && onnxEp(device) !== "dml") && !onnxModelReady(model, device)) {
      await push({ type: "error", message: "The model files are not downloaded. Download them in the plugin settings." });
      return;
    }
    await new Promise<void>((resolve) => {
      // Events leave in order, and the subscription closes only after the last one has left.
      let sent: Promise<unknown> = Promise.resolve();
      const send = (event: Parameters<typeof push>[0]) => {
        sent = sent.then(() => push(event)).catch(() => undefined);
      };
      // Loudness goes out on its own path, so it never waits behind text. Only the newest value
      // matters: while one level is in flight, the next one waits and newer ones replace it.
      let levelInFlight = false;
      let pendingLevel: number | null = null;
      let closed = false;
      const sendLevel = (value: number) => {
        if (closed) return;
        if (levelInFlight) {
          pendingLevel = value;
          return;
        }
        levelInFlight = true;
        void Promise.resolve()
          .then(() => push({ type: "level", value }))
          .catch(() => undefined)
          .then(() => {
            levelInFlight = false;
            const next = pendingLevel;
            pendingLevel = null;
            if (next !== null) sendLevel(next);
          });
      };
      const onAbort = () => {
        worker.stop(id, true);
        resolve();
      };
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        unloadLater(unloadAfter);
        worker.listen(
          engine,
          { id, model, language, latency, source: "mic" },
          (event) => {
            if (event.type === "stopped") {
              closed = true;
              signal.removeEventListener("abort", onAbort);
              void sent.then(() => resolve());
            } else if (event.type === "text") {
              send({ type: "text", text: String(event.text) });
            } else if (event.type === "revise") {
              send({ type: "revise", old: String(event.old), text: String(event.text) });
            } else if (event.type === "preview") {
              send({ type: "preview", text: String(event.text) });
            } else if (event.type === "level") {
              sendLevel(Number(event.value));
            } else if (event.type === "notice") {
              send({ type: "notice", message: String(event.message) });
            } else if (event.type === "error") {
              send({ type: "error", message: String(event.message) });
            } else if (event.type === "started") {
              send({
                type: "started",
                ...(event.model ? { model: String(event.model) } : {}),
                ...(event.device ? { device: String(event.device) } : {}),
                ...(typeof event.gpuBytes === "number" ? { gpuBytes: event.gpuBytes } : {}),
                ...(typeof event.ramBytes === "number" ? { ramBytes: event.ramBytes } : {}),
              });
            } else if (event.type === "loading") {
              send({ type: "loading" });
            }
          },
        );
      } catch (err) {
        signal.removeEventListener("abort", onAbort);
        send({ type: "error", message: err instanceof Error ? err.message : String(err) });
        void sent.then(() => resolve());
      }
    });
  });

  server.handle(downloadSubscription, async ({ model }, { push, signal }) => {
    try {
      await exclusive("download", async () => {
        // Read once: changing the engine or device mid-download does not move where files go.
        const { engine, device } = await current();
        if (engine.kind === "python") await downloadModel(engine.python, model, signal);
        else {
          let sent: Promise<unknown> = Promise.resolve();
          const log = (line: string) => {
            sent = sent.then(() => push({ type: "progress", line })).catch(() => undefined);
          };
          await downloadOnnxModel(model, device, log, signal);
          await sent;
        }
      });
      await push({ type: "done" });
    } catch (err) {
      await push({ type: "error", message: err instanceof Error ? err.message : String(err) });
    }
  });

  server.handle(setupSubscription, async ({ force }, { push, signal }) => {
    // Lines arrive faster than the client needs them; keep the order and drop nothing.
    let sent: Promise<unknown> = Promise.resolve();
    const log = (line: string) => {
      sent = sent.then(() => push({ type: "log", line: line.slice(0, 300) })).catch(() => undefined);
    };
    try {
      // Replacing the engine under a running dictation would cut it off and lose its last words.
      if (worker.recording) throw new Error("Stop dictating first, then set up again.");
      const python = await exclusive("setup", async () => {
        // A running worker holds the engine's files open, which stops Windows from replacing them.
        worker.dispose();
        const { kind } = await current();
        return kind === "python" ? await setUpPython(log, signal) : (await setUpOnnx(log, signal, force === true), undefined);
      });
      worker.dispose(); // the next press starts a worker with what was just installed
      await sent;
      await push({ type: "done", ...(python ? { python } : {}) });
    } catch (err) {
      await sent;
      await push({ type: "error", message: err instanceof Error ? err.message : String(err) });
    }
  });

  return () => {
    stopWatching();
    void speech.close();
    worker.dispose();
  };
}
