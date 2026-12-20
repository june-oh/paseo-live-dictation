// Speech worker for the Live Dictation built-in engine: the same JSON-lines protocol as worker.py,
// but with ONNX Runtime in Node, so it needs no Python. The plugin runs it with Paseo's own runtime
// (ELECTRON_RUN_AS_NODE=1) from <cache>/node, where Set up put onnxruntime-node and pvrecorder-node.
//
// Commands and events: see worker/worker.py. Models live in LIVE_DICTATION_MODELS:
//   common/.complete, nano-fp16/.complete, ... written by the plugin after every file's hash matched.
import { readFileSync, writeFileSync, writeSync } from "node:fs";
import { createRequire } from "node:module";
import { createInterface } from "node:readline";
import { Worker as Thread } from "node:worker_threads";
import { loadModel, SR, StreamingTranscriber } from "./engine.mjs";

const CHUNK = SR / 10;
const LEVEL_STEP = SR / 20; // 50 ms of audio per waveform bar
const IDLE_STOP_S = 60;
const ROOT = process.env.LIVE_DICTATION_MODELS;

// The language auto sessions were last spoken in ("ko", "ja" or "zh"), kept next to the models so
// the next run starts with it. See StreamingTranscriber.usual.
const USUAL_FILE = `${ROOT}/../usual-language.txt`;
let usual = null;
try {
  const v = readFileSync(USUAL_FILE, "utf8").trim();
  if (["ko", "ja", "zh"].includes(v)) usual = v;
} catch {}
function rememberUsual(lang) {
  if (!lang || lang === usual) return;
  usual = lang;
  try {
    writeFileSync(USUAL_FILE, lang);
  } catch {}
}

// Whole lines go out with one synchronous write each. The capture thread writes waveform levels to
// the same stdout on its own, so lines from the two threads must never split each other.
function writeLine(line) {
  const bytes = Buffer.from(line + "\n", "utf8");
  for (let off = 0; off < bytes.length; ) {
    try {
      off += writeSync(1, bytes, off);
    } catch (err) {
      if (err.code !== "EAGAIN") throw err;
    }
  }
}

function emit(event) {
  writeLine(JSON.stringify(event));
}

/** "dml" (DirectML) on Windows unless the user asked for the CPU; "cpu" elsewhere. */
function runEp() {
  // The same rule as the installer (server/onnx.ts), which downloads fp16 weights only for DirectML.
  if (process.env.LIVE_DICTATION_DEVICE === "cpu" || process.platform !== "win32" || process.arch !== "x64") return "cpu";
  return "dml";
}
const precision = (ep) => (ep === "dml" ? "fp16" : "fp32");
// The plugin passes what each finished folder's .complete must say (revision and file list), so the
// worker and the settings agree on which models are ready.
const STAMPS = JSON.parse(process.env.LIVE_DICTATION_STAMPS || "{}");
function groupReady(group) {
  try {
    return Boolean(ROOT) && Boolean(STAMPS[group]) && readFileSync(`${ROOT}/${group}/.complete`, "utf8").trim() === STAMPS[group];
  } catch {
    return false;
  }
}
const modelReady = (name, ep = runEp()) => groupReady("common") && groupReady(`${name}-${precision(ep)}`);

async function recorderModule() {
  return (await import("@picovoice/pvrecorder-node")).PvRecorder;
}

async function status() {
  const ep = runEp();
  const info = {
    type: "status",
    python: `Node ${process.versions.node}, ONNX Runtime`,
    executable: process.execPath,
    package: true,
    cuda: ep === "dml",
    gpu: ep === "dml" ? "DirectML" : null,
  };
  try {
    await import("onnxruntime-node");
  } catch (err) {
    return { ...info, package: false, message: `ONNX Runtime is missing. Press Set up. (${err.message})` };
  }
  try {
    const PvRecorder = await recorderModule();
    const devices = PvRecorder.getAvailableDevices();
    info.microphone = devices.length ? devices[0] : null;
    if (!devices.length) info.microphoneError = "No microphone found.";
  } catch (err) {
    info.microphone = null;
    info.microphoneError = String(err.message ?? err);
  }
  info.models = { nano: modelReady("nano", ep), "2b": ep === "dml" && modelReady("2b", ep) };
  return info;
}

/** Loudness from 0 to 1 (-60 dBFS to -10 dBFS) for a mean square. */
function loudness(meanSquare) {
  const db = 20 * Math.log10(Math.sqrt(meanSquare) + 1e-9);
  return Math.round(Math.min(1, Math.max(0, (db + 60) / 50)) * 1000) / 1000;
}

function level(block) {
  let s = 0;
  for (const x of block) s += x * x;
  return loudness(block.length ? s / block.length : 0);
}

const silenceText = (s) => (Math.round(s / 60) <= 1 ? "a minute" : `${Math.round(s / 60)} minutes`);

/** A 16 kHz mono float WAV reader for the test path; other formats need the Python engine. */
function readWav(path) {
  const b = readFileSync(path);
  if (b.toString("ascii", 0, 4) !== "RIFF" || b.toString("ascii", 8, 12) !== "WAVE") throw new Error("Only WAV files can be played with the built-in engine.");
  let p = 12, fmt = 1, channels = 1, rate = SR, bits = 16;
  while (p + 8 <= b.length) {
    const id = b.toString("ascii", p, p + 4), size = b.readUInt32LE(p + 4);
    if (id === "fmt ") {
      fmt = b.readUInt16LE(p + 8);
      channels = b.readUInt16LE(p + 10);
      rate = b.readUInt32LE(p + 12);
      bits = b.readUInt16LE(p + 22);
    }
    if (id === "data") {
      const d = b.subarray(p + 8, p + 8 + size);
      const n = Math.floor(d.length / (bits / 8) / channels);
      const mono = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        let v = 0;
        for (let c = 0; c < channels; c++) {
          const o = (i * channels + c) * (bits / 8);
          v += fmt === 3 ? d.readFloatLE(o) : bits === 16 ? d.readInt16LE(o) / 32768 : d.readInt32LE(o) / 2147483648;
        }
        mono[i] = v / channels;
      }
      if (rate === SR) return mono;
      const out = new Float32Array(Math.floor((n * SR) / rate));
      for (let i = 0; i < out.length; i++) {
        const x = (i * rate) / SR, j = Math.floor(x), f = x - j;
        out[i] = mono[j] * (1 - f) + (mono[Math.min(j + 1, n - 1)] ?? 0) * f;
      }
      return out;
    }
    p += 8 + size + (size % 2);
  }
  throw new Error("The WAV file has no audio data.");
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The microphone is read on its own thread. pvrecorder keeps only a short ring buffer, and a long
// decoding step or loading 2B can hold the main thread for seconds; read there, audio was dropped.
// Frames wait in the message queue instead until the main thread takes them.
//
// The waveform levels are measured and written here too. The main thread's decoding steps block its
// event loop (ONNX Runtime runs each step synchronously), so levels sent from there came in bursts.
const CAPTURE_THREAD = `
const { parentPort, workerData } = require("node:worker_threads");
const { writeSync } = require("node:fs");
const { PvRecorder } = require(workerData.mod);
const rec = new PvRecorder(512, -1, 200);
const STEP = workerData.levelStep;
let sum = 0;
let count = 0;
function level(meanSquare) {
  const db = 20 * Math.log10(Math.sqrt(meanSquare) + 1e-9);
  return Math.round(Math.min(1, Math.max(0, (db + 60) / 50)) * 1000) / 1000;
}
function writeLine(line) {
  const bytes = Buffer.from(line + "\\n", "utf8");
  for (let off = 0; off < bytes.length; ) {
    try { off += writeSync(1, bytes, off); } catch (err) { if (err.code !== "EAGAIN") throw err; }
  }
}
let running = true;
parentPort.on("message", (m) => { if (m === "stop") running = false; });
(async () => {
  rec.start();
  try {
    while (running) {
      const frame = await rec.read();
      for (let i = 0; i < frame.length; i++) {
        const x = frame[i] / 32768;
        sum += x * x;
        if (++count >= STEP) {
          writeLine(JSON.stringify({ type: "level", id: workerData.id, value: level(sum / count) }));
          sum = 0;
          count = 0;
        }
      }
      parentPort.postMessage(frame, [frame.buffer]);
    }
  } finally {
    rec.stop();
    rec.release();
  }
  parentPort.postMessage("done");
})().catch((err) => { throw err; });
`;

class Session {
  constructor(id, asr, source, path, idleStop, usage) {
    Object.assign(this, { id, asr, source, path, idleStop, usage });
    this.chunks = [];
    this.wake = null;
    this.stopping = false;
    this.cancelled = false;
    this.done = this.run();
  }

  put(chunk) {
    this.chunks.push(chunk);
    this.wake?.();
  }

  /** The next block. From the microphone, every block waiting in the queue comes back joined. */
  async take() {
    while (!this.chunks.length) await new Promise((r) => (this.wake = r));
    this.wake = null;
    const first = this.chunks.shift();
    if (first === null || this.source !== "mic") return first;
    let n = 0;
    while (n < this.chunks.length && this.chunks[n] !== null) n++;
    if (!n) return first;
    const parts = [first, ...this.chunks.splice(0, n)];
    const out = new Float32Array(parts.reduce((s, p) => s + p.length, 0));
    let at = 0;
    for (const p of parts) {
      out.set(p, at);
      at += p.length;
    }
    return out;
  }

  stop(cancel) {
    if (cancel) this.cancelled = true;
    this.stopping = true;
    this.wake?.();
    if (cancel) this.put(null);
  }

  async captureMic() {
    const mod = createRequire(import.meta.url).resolve("@picovoice/pvrecorder-node");
    const thread = new Thread(CAPTURE_THREAD, { eval: true, workerData: { mod, id: this.id, levelStep: LEVEL_STEP } });
    let buf = new Float32Array(0);
    let tick;
    try {
      await new Promise((resolve, reject) => {
        thread.on("message", (frame) => {
          if (frame === "done") return resolve();
          if (this.cancelled) return;
          const next = new Float32Array(buf.length + frame.length);
          next.set(buf);
          for (let i = 0; i < frame.length; i++) {
            next[buf.length + i] = frame[i] / 32768;
          }
          buf = next;
          while (buf.length >= CHUNK) {
            this.put(buf.slice(0, CHUNK));
            buf = buf.slice(CHUNK);
          }
        });
        thread.on("error", reject);
        thread.on("exit", () => resolve());
        tick = setInterval(() => {
          if (!this.stopping) return;
          if (!this.stopAt) this.stopAt = Date.now() + 150; // the last block the driver holds
          if (this.cancelled || this.stopAt <= Date.now()) {
            clearInterval(tick);
            thread.postMessage("stop");
            // A read that never returns (a microphone unplugged mid-read) must not hold the session.
            // Ending the thread skips the recorder's own cleanup, so the worker process quits after
            // this session and the operating system releases the device.
            setTimeout(() => {
              this.forcedStop = true;
              void thread.terminate();
            }, 1000).unref();
          }
        }, 20);
      });
      if (buf.length && !this.cancelled) this.put(buf);
    } finally {
      clearInterval(tick);
      void thread.terminate();
    }
  }

  async captureFile() {
    const audio = readWav(this.path);
    for (let i = 0; i < audio.length; i += CHUNK) {
      if (this.stopping) return;
      this.put(audio.slice(i, i + CHUNK));
      await sleep((CHUNK / SR) * 1000);
    }
  }

  async run() {
    let error = null;
    const capture = (this.source === "mic" ? this.captureMic() : this.captureFile())
      .catch((err) => (error = err))
      .finally(() => this.put(null));
    const used = this.usage();
    emit({ type: "started", id: this.id, model: this.asr.m.name, device: this.asr.m.device, gpuBytes: used.gpuBytes, ramBytes: used.ramBytes });
    let shown = "";
    let lastSound = Date.now();
    try {
      for (;;) {
        const chunk = await this.take();
        if (chunk === null || this.cancelled) break;
        const loud = level(chunk);
        if (this.source !== "mic") emit({ type: "level", id: this.id, value: loud });
        if (loud > 0.25) lastSound = Date.now();
        else if (this.source === "mic" && this.idleStop != null && !this.stopping && Date.now() - lastSound > this.idleStop * 1000) {
          emit({ type: "notice", id: this.id, message: `Stopped after ${silenceText(this.idleStop)} of silence.` });
          this.stopping = true;
        }
        // A late step leaves audio queued; it goes in at once and only the last step boundary runs.
        const updates = await this.asr.push(chunk, { catchUp: this.source === "mic" });
        for (const u of updates) {
          if (u.new) emit({ type: "text", id: this.id, text: u.new });
          if (u.revise) emit({ type: "revise", id: this.id, old: u.revise.old, text: u.revise.new });
        }
        if (updates.length) {
          const preview = this.asr.previewText();
          if (preview !== shown) {
            shown = preview;
            emit({ type: "preview", id: this.id, text: preview });
          }
        }
      }
      await capture;
      if (error) throw error;
      if (!this.cancelled) {
        const last = await this.asr.finish();
        rememberUsual(this.asr.usual);
        if (last.new) emit({ type: "text", id: this.id, text: last.new });
        if (last.revise) emit({ type: "revise", id: this.id, old: last.revise.old, text: last.revise.new });
      }
      if (shown) emit({ type: "preview", id: this.id, text: "" });
    } catch (err) {
      emit({ type: "error", id: this.id, message: `${err.name ?? "Error"}: ${err.message ?? err}` });
      // A decoding error leaves the loop early: turn the microphone off before saying stopped.
      this.stop(true);
      await capture;
    } finally {
      this.asr.reset();
      emit({ type: "stopped", id: this.id });
    }
  }
}

class Worker {
  loaded = new Map(); // name -> StreamingTranscriber
  loading = new Map(); // name -> Promise
  session = null;

  load(name) {
    if (this.loaded.has(name)) return Promise.resolve(this.loaded.get(name));
    if (!this.loading.has(name)) {
      const ep = runEp();
      const p = loadModel(ROOT, name, ep)
        .then((model) => {
          // On a CPU one step costs about a second with Nano, so a 1.5 s step keeps up with the speaker.
          const asr = new StreamingTranscriber(model, { step: ep === "dml" ? 0.5 : 1.5 });
          return asr.warm().then(() => asr);
        })
        .then((asr) => {
          this.loaded.set(name, asr);
          emit({ type: "loaded", model: name });
          return asr;
        })
        .catch((err) => {
          emit({ type: "error", message: `Loading ${name} failed: ${err.message ?? err}` });
          throw err;
        })
        .finally(() => this.loading.delete(name));
      this.loading.set(name, p);
    }
    return this.loading.get(name);
  }

  usage() {
    return {
      loaded: [...this.loaded.keys()].sort(),
      device: this.loaded.size ? (runEp() === "dml" ? "gpu" : "cpu") : null,
      gpuBytes: null,
      ramBytes: process.memoryUsage().rss,
    };
  }

  async warm(models) {
    for (const m of models) {
      if (!modelReady(m)) continue;
      await this.load(m).catch(() => undefined);
    }
  }

  async pick(id, model) {
    if (this.loaded.has(model)) return this.loaded.get(model);
    if (model !== "nano" && modelReady("nano")) {
      // Nano loads in seconds; the bigger model keeps loading for next time.
      let nano = this.loaded.get("nano");
      if (!nano) {
        emit({ type: "loading", id });
        nano = await this.load("nano");
      }
      void this.warm([model]);
      emit({ type: "notice", id, message: `${model.toUpperCase()} loading` });
      return nano;
    }
    emit({ type: "loading", id });
    return this.load(model);
  }

  busy() {
    return this.session !== null;
  }

  /**
   * Offline transcription of one WAV file for the speech server. It holds the dictation slot, so
   * the two never share the model's state; the plugin sends one file at a time.
   */
  async transcribe({ id, path, model = "nano", language = "auto" }) {
    const fail = (message) => emit({ type: "transcript", id, error: message });
    if (this.busy()) return fail(this.session.transcribing ? "Another recording is being transcribed." : "Dictation is running. Try again after it stops.");
    if (model === "2b" && runEp() !== "dml") return fail("2B needs a GPU. Use Nano.");
    if (!modelReady(model)) return fail(`The ${model} model is not downloaded. Download it in the plugin settings.`);
    const slot = { id, transcribing: true };
    this.session = slot;
    try {
      const audio = readWav(path);
      const asr = await this.load(model);
      // Korean, Japanese or Chinese is decoded with the auto prompt and that language's script lock.
      // The fixed prompt returns nothing for some English speech, and Paseo always sends its one
      // language. On FLEURS dev Korean the lock scores like the fixed prompt (1.61% vs 1.58% CER).
      const cjk = ["ko", "ja", "zh"].includes(language);
      asr.usual = cjk ? language : usual;
      asr.configure(cjk ? "auto" : language, "balanced");
      let out = await asr.transcribeFile(audio);
      if (!out.text && language !== "auto" && !cjk) {
        asr.configure("auto", "balanced"); // speech in another language than the one asked for
        out = await asr.transcribeFile(audio);
      }
      emit({ type: "transcript", id, text: out.text, language: out.language, duration: audio.length / SR });
    } catch (err) {
      fail(String(err.message ?? err));
    } finally {
      if (this.session === slot) this.session = null;
    }
  }

  async handle(msg) {
    const { cmd } = msg;
    if (cmd === "status") emit({ ...(await status()), ...this.usage() });
    else if (cmd === "warm") void this.warm(msg.models ?? ["nano"]);
    else if (cmd === "start") {
      const id = msg.id;
      const fail = (message) => {
        emit({ type: "error", id, message });
        emit({ type: "stopped", id });
      };
      if (this.busy()) return fail(this.session.transcribing ? "The speech server is transcribing a recording. Try again in a moment." : "Dictation is already running.");
      const model = msg.model ?? "nano";
      if (model === "2b" && runEp() !== "dml") return fail("2B needs a GPU. Choose Nano, or set Device to Auto on a Windows PC with a GPU.");
      if (!modelReady(model)) return fail(`The ${model} model is not downloaded. Download it in the plugin settings.`);
      const session = { id, stop: () => undefined }; // holds the slot while the model loads
      this.session = session;
      let asr;
      try {
        asr = await this.pick(id, model);
      } catch (err) {
        if (this.session !== session) return; // cancelled while loading; already answered
        this.session = null;
        return fail(String(err.message ?? err));
      }
      // Cancelled while loading: already answered, and a newer session may own the slot now.
      if (this.session !== session) return;
      asr.usual = usual;
      asr.configure(msg.language ?? "auto", msg.latency ?? "balanced");
      const s = new Session(id, asr, msg.source ?? "mic", msg.path, msg.idleStop === undefined ? IDLE_STOP_S : msg.idleStop, () => this.usage());
      this.session = s;
      if (session.stopped) s.stop(session.cancel);
      s.done.finally(() => {
        if (this.session === s) this.session = null;
        // The capture thread was ended by force: quit so the device is released.
        if (s.forcedStop) setTimeout(() => process.exit(0), 100);
      });
    } else if (cmd === "transcribe") {
      await this.transcribe(msg);
    } else if (cmd === "stop" || cmd === "cancel") {
      const s = this.session;
      if (!s || s.id !== msg.id || s.transcribing) return;
      if (s instanceof Session) s.stop(cmd === "cancel");
      else {
        // still loading: remember, and answer now so the plugin is not left waiting
        s.stopped = true;
        s.cancel = cmd === "cancel";
        if (s.cancel) {
          this.session = null;
          emit({ type: "stopped", id: s.id });
        }
      }
    } else emit({ type: "error", message: `Unknown command: ${cmd}` });
  }
}

const worker = new Worker();
emit({ type: "ready" });
const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  line = line.trim();
  if (!line) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch (err) {
    return emit({ type: "error", message: `Bad command: ${err.message}` });
  }
  worker.handle(msg).catch((err) => emit({ type: "error", message: String(err.message ?? err) }));
});
// The plugin closed the pipe: Paseo quit or replaced the worker.
lines.on("close", () => process.exit(0));
