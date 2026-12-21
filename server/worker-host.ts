import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import { modelStamps, modelsDir, onnxWorkerPath } from "./onnx";
import { cacheDir } from "./setup";
import { WORKER_SOURCE } from "./worker-source";

export type WorkerEvent = { type: string; id?: string; [key: string]: unknown };

/** How to start a worker: the Python one, or the built-in ONNX one in Paseo's own Node runtime. */
export type Engine = { kind: "python"; python: string } | { kind: "builtin" };

function engineKey(engine: Engine): string {
  return engine.kind === "python" ? `python:${engine.python}` : "builtin";
}

function workerPath(): string {
  const file = join(cacheDir(), "worker.py");
  writeFileSync(file, WORKER_SOURCE, "utf8");
  return file;
}

function pythonEnv(offline: boolean, device = "auto"): NodeJS.ProcessEnv {
  return {
    ...process.env,
    LIVE_DICTATION_DEVICE: device,
    PYTHONIOENCODING: "utf-8",
    PYTHONUNBUFFERED: "1",
    // The worker never downloads a model by itself; only the settings action does.
    ...(offline ? { HF_HUB_OFFLINE: "1" } : {}),
  };
}

// The companion app registers a per-user path. Never search PATH or the current directory.
function bridgePath(): string | undefined {
  if (process.platform !== "win32") return;
  let file = process.env.LIVE_DICTATION_BRIDGE;
  if (file === undefined) {
    try {
      file = readFileSync(join(cacheDir(), "bridge.path"), "utf8").trim();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
  }
  if (!file) return;
  if (!isAbsolute(file) || !/^[A-Za-z]:[\\/].+\.mjs$/i.test(file))
    throw new Error("Expected a local absolute .mjs path for the speech bridge.");
  if (existsSync(file)) return file;
  if (process.env.LIVE_DICTATION_BRIDGE) throw new Error("The configured speech bridge is missing.");
  return; // Companion uninstalled. Standalone ONNX still works.
}

/** Own one worker or one connection to the shared worker. */
export class WorkerHost {
  private child: ChildProcessWithoutNullStreams | null = null;
  private bridged = false;
  private key = "";
  private device = "auto";

  /** "auto" or "cpu". A change takes effect with the next worker, so a running one quits. */
  setDevice(device: string) {
    if (device === this.device) return;
    this.device = device;
    // During dictation the worker quits when the session ends instead, unless the device is
    // changed back to the one the worker runs on.
    if (!this.busy) this.dispose();
    else this.restartWhenIdle = this.device !== this.childDevice;
  }
  private childDevice = "auto";
  private restartWhenIdle = false;
  private stderrTail: string[] = [];
  private sessions = new Map<string, (event: WorkerEvent) => void>();
  private jobs = new Map<string, (event: WorkerEvent) => void>();
  private jobQueue: Promise<unknown> = Promise.resolve();
  private statusWaiters: ((event: WorkerEvent) => void)[] = [];
  private unloadTimer: ReturnType<typeof setTimeout> | null = null;
  private idleMs: number | null = null;

  private get busy() {
    return this.sessions.size > 0 || this.jobs.size > 0;
  }

  /**
   * Quits the worker after `ms` with no dictation, freeing its GPU memory and RAM. Null keeps it.
   * The clock restarts after every session; the next press starts a new worker.
   */
  unloadAfter(ms: number | null) {
    this.idleMs = ms;
    this.armUnload();
  }

  /** Quits after `ms` unless something uses the worker first; leaves the idle setting alone. */
  quitIfIdle(ms: number) {
    if (this.unloadTimer || !this.child || this.busy) return;
    this.unloadTimer = setTimeout(() => {
      this.unloadTimer = null;
      if (!this.busy) this.dispose();
    }, ms);
    this.unloadTimer.unref?.();
  }

  private armUnload() {
    if (this.unloadTimer) clearTimeout(this.unloadTimer);
    this.unloadTimer = null;
    if (this.idleMs !== null) this.quitIfIdle(this.idleMs);
  }

  private start(engine: Engine): ChildProcessWithoutNullStreams {
    const key = engineKey(engine);
    if (this.child && this.key === key) return this.child;
    // A different engine replaces the worker: answer whatever the old one still owed.
    this.dispose("The speech worker restarted with a different engine.");
    const bridge = engine.kind === "builtin" ? bridgePath() : undefined;
    const worker = engine.kind === "builtin" ? onnxWorkerPath() : "";
    const [command, args, env] =
      engine.kind === "python"
        ? [engine.python, ["-u", workerPath()], pythonEnv(true, this.device)]
        : [
            // Paseo's own runtime: Electron acts as plain Node with ELECTRON_RUN_AS_NODE.
            process.execPath,
            [bridge ?? worker],
            {
              ...process.env,
              ...(bridge ? { LIVE_DICTATION_WORKER: worker } : {}),
              ELECTRON_RUN_AS_NODE: "1",
              LIVE_DICTATION_DEVICE: this.device,
              LIVE_DICTATION_MODELS: modelsDir(),
              LIVE_DICTATION_STAMPS: JSON.stringify(modelStamps()),
            },
          ];
    const child = spawnProcess(command, args, { stdio: "pipe", env, shell: false });
    this.bridged = !!bridge;
    this.child = child;
    this.childDevice = this.device;
    this.key = key;
    this.stderrTail = [];
    // A replaced worker may still print while it quits: only the current one is heard.
    createInterface({ input: child.stdout }).on("line", (line) => {
      if (this.child === child) this.onLine(line);
    });
    createInterface({ input: child.stderr }).on("line", (line) => {
      if (this.child !== child) return;
      this.stderrTail.push(line);
      if (this.stderrTail.length > 20) this.stderrTail.shift();
    });
    const fail = (message: string) => {
      if (this.child !== child) return;
      const detail = this.stderrTail.filter((l) => l.trim()).slice(-3).join("\n");
      this.dispose(detail ? `${message}\n${detail}` : message);
    };
    child.on("error", (err) => fail(`Could not start ${command}: ${err.message}`));
    child.stdin.on("error", (err) => fail(`Speech worker disconnected: ${err.message}`));
    // The relay can pass stderr down to a long-lived broker. Once stdout ends
    // all JSON events have been consumed, even if "close" is still pending.
    if (bridge) child.stdout.on("end", () => fail("The speech bridge exited."));
    child.on("close", (code) => fail(`The speech worker exited (code ${code}).`));
    return child;
  }

  private failPending(message: string) {
    for (const deliver of [...this.sessions.values()]) {
      deliver({ type: "error", message });
      deliver({ type: "stopped" });
    }
    this.sessions.clear();
    for (const deliver of [...this.jobs.values()]) deliver({ type: "transcript", error: message });
    this.jobs.clear();
    for (const resolve of this.statusWaiters.splice(0)) resolve({ type: "status", package: false, message });
  }

  private onLine(line: string) {
    let event: WorkerEvent;
    try {
      event = JSON.parse(line) as WorkerEvent;
    } catch {
      return; // a library printed to stdout
    }
    if (!event || typeof event !== "object" || typeof event.type !== "string") return;
    if (event.type === "status") {
      this.statusWaiters.shift()?.(event);
      return;
    }
    if (event.type === "transcript" && event.id) this.jobs.get(event.id)?.(event);
    else if (event.id) this.sessions.get(event.id)?.(event);
  }

  private send(engine: Engine, command: Record<string, unknown>) {
    this.write(this.start(engine), command);
  }

  /** If the worker died, stdin reports an error; the exit handler already tells the user. */
  private write(child: ChildProcessWithoutNullStreams, command: Record<string, unknown>) {
    child.stdin.write(JSON.stringify(command) + "\n");
  }

  status(engine: Engine): Promise<WorkerEvent> {
    return new Promise((resolve) => {
      try {
        const child = this.start(engine); // may replace the worker, so wait to queue until after
        // A failed relay can leave the pipes open without answering. Keep its
        // slot in FIFO order if a recording prevents us from closing it.
        const timer = setTimeout(() => {
          resolve({ type: "status", package: false, message: "Speech worker status timed out." });
          if (this.child === child && !this.busy) this.dispose("Speech worker status timed out.");
        }, 60_000);
        timer.unref?.();
        this.statusWaiters.push((event) => {
          clearTimeout(timer);
          resolve(event);
        });
        this.write(child, { cmd: "status" });
      } catch (err) {
        resolve({ type: "status", package: false, message: String(err) });
      }
    });
  }

  /** Starts a session; `onEvent` receives its events until `stopped`. */
  listen(engine: Engine, command: Record<string, unknown> & { id: string }, onEvent: (event: WorkerEvent) => void) {
    if (this.sessions.size > 0) throw new Error("Dictation is already running.");
    const child = this.start(engine); // may replace the worker, so register the session after
    if (this.unloadTimer) clearTimeout(this.unloadTimer);
    this.unloadTimer = null;
    this.sessions.set(command.id, (event) => {
      if (event.type === "stopped") {
        this.sessions.delete(command.id);
        if (this.restartWhenIdle && !this.busy) this.dispose();
        else this.armUnload();
      }
      onEvent(event);
    });
    this.write(child, { cmd: "start", ...command });
  }

  /**
   * Offline transcription of one WAV file, for the speech server. Files go to the worker one at a
   * time; the worker refuses while dictation runs. Gives up after `timeoutMs`.
   */
  transcribe(engine: Engine, command: { id: string; path: string; model: string; language: string }, timeoutMs = 300_000): Promise<{ text: string; language?: string; duration?: number }> {
    const run = () =>
      new Promise<{ text: string; language?: string; duration?: number }>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const done = (event: WorkerEvent) => {
          clearTimeout(timer);
          this.jobs.delete(command.id);
          if (this.restartWhenIdle && !this.busy) this.dispose();
          else this.armUnload();
          if (typeof event.error === "string") reject(new Error(event.error));
          else resolve({ text: String(event.text ?? ""), ...(typeof event.language === "string" ? { language: event.language } : {}), ...(typeof event.duration === "number" ? { duration: event.duration } : {}) });
        };
        try {
          const child = this.start(engine); // may replace the worker, so register after
          if (this.unloadTimer) clearTimeout(this.unloadTimer);
          this.unloadTimer = null;
          this.jobs.set(command.id, done);
          timer = setTimeout(() => done({ type: "transcript", error: "The speech worker did not answer in time." }), timeoutMs);
          timer.unref?.();
          this.write(child, { cmd: "transcribe", ...command });
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    const result = this.jobQueue.then(run, run);
    this.jobQueue = result.catch(() => undefined);
    return result;
  }

  get running(): boolean {
    return this.child !== null;
  }

  /** Loads models in the background, in order. */
  warm(engine: Engine, models: string[]) {
    this.send(engine, { cmd: "warm", models });
  }

  stop(id: string, cancel = false): boolean {
    if (!this.child || !this.sessions.has(id)) return false;
    const child = this.child;
    this.write(child, { cmd: cancel ? "cancel" : "stop", id });
    // The microphone must turn off even if the worker stops answering (a model still loading in the
    // Python worker, a stuck driver). Stopping decodes the words left, which takes longer on a CPU.
    const timer = setTimeout(() => {
      if (this.child === child && this.sessions.has(id)) this.dispose("The speech worker did not stop in time, so it was closed.");
    }, cancel ? 5_000 : 60_000);
    timer.unref?.();
    return true;
  }

  /** True while a dictation session is open. */
  get recording(): boolean {
    return this.sessions.size > 0;
  }

  dispose(reason = "The speech worker was stopped.") {
    if (this.unloadTimer) clearTimeout(this.unloadTimer);
    this.unloadTimer = null;
    this.restartWhenIdle = false;
    const child = this.child;
    const bridged = this.bridged;
    this.child = null;
    // The exit handler ignores a worker that is no longer current, so answer what it owed here.
    this.failPending(reason);
    if (child) {
      // terminateProcess uses taskkill /T on Windows. A broker started by this
      // bridge may still have other clients, so only close our own process.
      if (bridged) {
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
        if (child.exitCode === null && child.signalCode === null) child.kill();
        return;
      }
      void terminateProcess(child).catch((err: unknown) => {
        // Taskkill failed: the process, and so the microphone, may still be running. Say so in the log.
        console.error(`live-dictation: could not stop the speech worker (pid ${child.pid}): ${err instanceof Error ? err.message : String(err)}`);
      });
    }
  }
}

/** Downloads a model into the Hugging Face cache in its own process. */
export function downloadModel(python: string, model: string, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawnProcess(python, ["-u", workerPath(), "--download", model], {
      stdio: "pipe",
      env: pythonEnv(false),
      shell: false,
    });
    const tail: string[] = [];
    createInterface({ input: child.stderr }).on("line", (line) => {
      tail.push(line);
      if (tail.length > 5) tail.shift();
    });
    const onAbort = () => void terminateProcess(child).catch(() => undefined);
    signal.addEventListener("abort", onAbort, { once: true });
    child.on("error", (err) => reject(new Error(`Could not start ${python}: ${err.message}`)));
    child.on("exit", (code) => {
      signal.removeEventListener("abort", onAbort);
      if (code === 0) resolve();
      else reject(new Error(tail.filter((l) => l.trim()).slice(-2).join("\n") || `Download failed (code ${code}).`));
    });
  });
}
