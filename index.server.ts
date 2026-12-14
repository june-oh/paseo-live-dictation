import type { PluginServerContext } from "@getpaseo/plugin/server";
import { downloadOnnxModel, onnxEp, onnxRuntimeReady, setUpOnnx } from "./server/onnx";
import { setUpPython } from "./server/setup";
import { downloadModel, type Engine, WorkerHost } from "./server/worker-host";
import {
  dictationSettings,
  resolveEngine,
  downloadSubscription,
  listenSubscription,
  setupSubscription,
  statusRpc,
  stopRpc,
  warmRpc,
} from "./shared/dictation";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(dictationSettings);
  const worker = new WorkerHost();

  async function current() {
    const state = await settings.read();
    if (state.status !== "ready") throw new Error(`Invalid settings: ${state.error}`);
    worker.setDevice(state.values.device);
    const kind = resolveEngine(state.values);
    const engine: Engine = kind === "python" ? { kind, python: state.values.python } : { kind };
    return { ...state.values, kind, engine };
  }

  // After the chosen idle time the worker quits, which frees the model's GPU memory and RAM.
  async function unloadLater() {
    const { unloadAfter } = await current();
    worker.unloadAfter(unloadAfter === "never" ? null : Number(unloadAfter) * 60_000);
  }

  server.handle(statusRpc, async () => {
    const { engine, kind, device } = await current();
    if (kind === "builtin" && !onnxRuntimeReady()) {
      // `cuda` says whether a GPU will be used, so the settings show the right download size.
      return { ok: false, engine: kind, engineReady: false, cuda: onnxEp(device) === "dml", message: "Not set up yet. Press Set up and download under Speech model." };
    }
    // Checking the status should not start a worker that stays in memory.
    const wasRunning = worker.running;
    const s = await worker.status(engine);
    if (wasRunning) void unloadLater().catch(() => undefined);
    else worker.quitIfIdle(30_000);
    if (!s.package) return { ok: false, engine: kind, message: String(s.message ?? "The speech worker is not available.") };
    return {
      ok: true,
      engine: kind,
      engineReady: true,
      python: `${s.python} (${s.executable})`,
      cuda: Boolean(s.cuda),
      gpu: (s.gpu as string | null) ?? null,
      microphone: (s.microphone as string | null) ?? null,
      models: s.models as Record<string, boolean>,
      loaded: (s.loaded as string[] | undefined) ?? [],
      device: (s.device as string | null | undefined) ?? null,
      gpuBytes: (s.gpuBytes as number | null | undefined) ?? null,
      ramBytes: (s.ramBytes as number | null | undefined) ?? null,
    };
  });

  server.handle(stopRpc, ({ id }) => ({ ok: worker.stop(id) }));

  const warm = async () => {
    const { engine, model } = await current();
    worker.warm(engine, model === "nano" ? ["nano"] : ["nano", model]);
    await unloadLater();
  };
  server.handle(warmRpc, async () => {
    await warm();
    return { ok: true };
  });
  // A newly chosen model starts loading right away, not on the next press.
  const stopWatching = settings.subscribe((state) => {
    if (state.status === "ready" && worker.running) void warm().catch(() => undefined);
  });

  // The subscription stays open until the worker reports `stopped`, so the words decoded after
  // the user presses stop still reach the composer. Releasing the subscription cancels instead.
  server.handle(listenSubscription, async ({ id, path }, { push, signal }) => {
    const { engine, model, language, latency } = await current();
    await new Promise<void>((resolve) => {
      // Events leave in order, and the subscription closes only after the last one has left.
      let sent: Promise<unknown> = Promise.resolve();
      const send = (event: Parameters<typeof push>[0]) => {
        sent = sent.then(() => push(event)).catch(() => undefined);
      };
      // Loudness is only worth showing when fresh: skip a level while the previous one is in flight.
      let levelInFlight = false;
      const sendLevel = (value: number) => {
        if (levelInFlight) return;
        levelInFlight = true;
        send({ type: "level", value });
        void sent.then(() => (levelInFlight = false));
      };
      const onAbort = () => {
        worker.stop(id, true);
        resolve();
      };
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        worker.listen(
          engine,
          { id, model, language, latency, source: path ? "file" : "mic", ...(path ? { path } : {}) },
          (event) => {
            if (event.type === "stopped") {
              signal.removeEventListener("abort", onAbort);
              void sent.then(() => resolve());
            } else if (event.type === "text") {
              send({ type: "text", text: String(event.text) });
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
    const { engine, device } = await current();
    try {
      if (engine.kind === "python") await downloadModel(engine.python, model, signal);
      else {
        let sent: Promise<unknown> = Promise.resolve();
        const log = (line: string) => {
          sent = sent.then(() => push({ type: "progress", line })).catch(() => undefined);
        };
        await downloadOnnxModel(model, device, log, signal);
        await sent;
      }
      await push({ type: "done" });
    } catch (err) {
      await push({ type: "error", message: err instanceof Error ? err.message : String(err) });
    }
  });

  server.handle(setupSubscription, async (_input, { push, signal }) => {
    // Lines arrive faster than the client needs them; keep the order and drop nothing.
    let sent: Promise<unknown> = Promise.resolve();
    const log = (line: string) => {
      sent = sent.then(() => push({ type: "log", line: line.slice(0, 300) })).catch(() => undefined);
    };
    try {
      const { kind } = await current();
      const python = kind === "python" ? await setUpPython(log, signal) : (await setUpOnnx(log, signal), undefined);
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
    worker.dispose();
  };
}
