import type { PluginServerContext } from "@getpaseo/plugin/server";
import { setUpPython } from "./server/setup";
import { downloadModel, WorkerHost } from "./server/worker-host";
import {
  dictationSettings,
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
    return state.values;
  }

  // After the chosen idle time the worker quits, which frees the model's GPU memory and RAM.
  async function unloadLater() {
    const { unloadAfter } = await current();
    worker.unloadAfter(unloadAfter === "never" ? null : Number(unloadAfter) * 60_000);
  }

  server.handle(statusRpc, async () => {
    const { python } = await current();
    // Checking the status should not start a worker that stays in memory.
    const wasRunning = worker.running;
    const s = await worker.status(python);
    if (wasRunning) void unloadLater().catch(() => undefined);
    else worker.quitIfIdle(30_000);
    if (!s.package) return { ok: false, message: String(s.message ?? "The speech worker is not available.") };
    return {
      ok: true,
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
    const { python, model } = await current();
    worker.warm(python, model === "nano" ? ["nano"] : ["nano", model]);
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
    const { python, model, language, latency } = await current();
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
          python,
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
    const { python } = await current();
    try {
      await downloadModel(python, model, signal);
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
      const python = await setUpPython(log, signal);
      worker.dispose(); // the next press starts a worker with the new Python
      await sent;
      await push({ type: "done", python });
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
