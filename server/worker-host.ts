import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import { modelsDir, onnxWorkerPath } from "./onnx";
import { WORKER_SOURCE } from "./worker-source";

export type WorkerEvent = { type: string; id?: string; [key: string]: unknown };

/** How to start a worker: the Python one, or the built-in ONNX one in Paseo's own Node runtime. */
export type Engine = { kind: "python"; python: string } | { kind: "builtin" };

function engineKey(engine: Engine): string {
  return engine.kind === "python" ? `python:${engine.python}` : "builtin";
}

function workerPath(): string {
  const dir = join(homedir(), ".cache", "paseo-live-dictation");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "worker.py");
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

/** One long-lived Python process, so a model loads into GPU memory once. */
export class WorkerHost {
  private child: ChildProcessWithoutNullStreams | null = null;
  private key = "";
  private device = "auto";

  /** "auto" or "cpu". A change takes effect with the next worker, so a running one quits. */
  setDevice(device: string) {
    if (device === this.device) return;
    this.device = device;
    if (this.sessions.size === 0) this.dispose();
  }
  private stderrTail: string[] = [];
  private sessions = new Map<string, (event: WorkerEvent) => void>();
  private statusWaiters: ((event: WorkerEvent) => void)[] = [];
  private unloadTimer: ReturnType<typeof setTimeout> | null = null;
  private idleMs: number | null = null;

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
    if (this.unloadTimer || !this.child || this.sessions.size > 0) return;
    this.unloadTimer = setTimeout(() => {
      this.unloadTimer = null;
      if (this.sessions.size === 0) this.dispose();
    }, ms);
    this.unloadTimer.unref?.();
  }

  private armUnload() {
    if (this.unloadTimer) clearTimeout(this.unloadTimer);
    this.unloadTimer = null;
    if (this.idleMs === null || !this.child || this.sessions.size > 0) return;
    this.unloadTimer = setTimeout(() => {
      this.unloadTimer = null;
      if (this.sessions.size === 0) this.dispose();
    }, this.idleMs);
    this.unloadTimer.unref?.();
  }

  private start(engine: Engine): ChildProcessWithoutNullStreams {
    const key = engineKey(engine);
    if (this.child && this.key === key) return this.child;
    // A different engine replaces the worker: answer whatever the old one still owed.
    this.failPending("The speech worker restarted with a different engine.");
    this.dispose();
    const [command, args, env] =
      engine.kind === "python"
        ? [engine.python, ["-u", workerPath()], pythonEnv(true, this.device)]
        : [
            // Paseo's own runtime: Electron acts as plain Node with ELECTRON_RUN_AS_NODE.
            process.execPath,
            [onnxWorkerPath()],
            { ...process.env, ELECTRON_RUN_AS_NODE: "1", LIVE_DICTATION_DEVICE: this.device, LIVE_DICTATION_MODELS: modelsDir() },
          ];
    const child = spawnProcess(command, args, { stdio: "pipe", env, shell: false });
    this.child = child;
    this.key = key;
    this.stderrTail = [];
    createInterface({ input: child.stdout }).on("line", (line) => this.onLine(line));
    createInterface({ input: child.stderr }).on("line", (line) => {
      this.stderrTail.push(line);
      if (this.stderrTail.length > 20) this.stderrTail.shift();
    });
    const fail = (message: string) => {
      if (this.child !== child) return;
      this.child = null;
      const detail = this.stderrTail.filter((l) => l.trim()).slice(-3).join("\n");
      this.failPending(detail ? `${message}\n${detail}` : message);
    };
    child.on("error", (err) => fail(`Could not start ${command}: ${err.message}`));
    child.on("exit", (code) => fail(`The speech worker exited (code ${code}).`));
    return child;
  }

  private failPending(message: string) {
    for (const deliver of [...this.sessions.values()]) {
      deliver({ type: "error", message });
      deliver({ type: "stopped" });
    }
    this.sessions.clear();
    for (const resolve of this.statusWaiters.splice(0)) resolve({ type: "status", package: false, message });
  }

  private onLine(line: string) {
    let event: WorkerEvent;
    try {
      event = JSON.parse(line) as WorkerEvent;
    } catch {
      return; // a library printed to stdout
    }
    if (event.type === "status") {
      this.statusWaiters.shift()?.(event);
      return;
    }
    if (event.id) this.sessions.get(event.id)?.(event);
  }

  private send(engine: Engine, command: Record<string, unknown>) {
    this.start(engine).stdin.write(JSON.stringify(command) + "\n");
  }

  status(engine: Engine): Promise<WorkerEvent> {
    return new Promise((resolve) => {
      try {
        const child = this.start(engine); // may replace the worker, so wait to queue until after
        this.statusWaiters.push(resolve);
        child.stdin.write(JSON.stringify({ cmd: "status" }) + "\n");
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
        this.armUnload();
      }
      onEvent(event);
    });
    child.stdin.write(JSON.stringify({ cmd: "start", ...command }) + "\n");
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
    this.child.stdin.write(JSON.stringify({ cmd: cancel ? "cancel" : "stop", id }) + "\n");
    return true;
  }

  dispose() {
    if (this.unloadTimer) clearTimeout(this.unloadTimer);
    this.unloadTimer = null;
    const child = this.child;
    this.child = null;
    if (child) void terminateProcess(child);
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
    const onAbort = () => void terminateProcess(child);
    signal.addEventListener("abort", onAbort, { once: true });
    child.on("error", (err) => reject(new Error(`Could not start ${python}: ${err.message}`)));
    child.on("exit", (code) => {
      signal.removeEventListener("abort", onAbort);
      if (code === 0) resolve();
      else reject(new Error(tail.filter((l) => l.trim()).slice(-2).join("\n") || `Download failed (code ${code}).`));
    });
  });
}
