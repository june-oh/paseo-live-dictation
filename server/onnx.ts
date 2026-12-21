import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { execCommand } from "@getpaseo/plugin/server";
import { cacheDir } from "./setup";
import { ONNX_ENGINE, ONNX_MODELS, ONNX_WORKER } from "./worker-source";

/**
 * The built-in engine: ONNX Runtime in Paseo's own Node runtime, so no Python is needed.
 *
 * Set up downloads three pinned npm packages from registry.npmjs.org and checks each tarball against
 * its npm integrity hash. Install scripts never run; the packages already contain their native
 * binaries (CPU and DirectML for ONNX Runtime). Model files come from one pinned Hugging Face
 * revision, and every file must match the size and SHA-256 in worker/onnx/models.json.
 */

const PACKAGES = [
  {
    name: "onnxruntime-node",
    version: "1.31.1",
    integrity: "sha512-ijnSghbDHVWaQ2nDPmVccPlCHI8kH1Mx1aJ4a/qzRP16bBcVs4E3EqZQKZCkhWnbqN1tuQWxagimFtDpbPYYQw==",
    url: "https://registry.npmjs.org/onnxruntime-node/-/onnxruntime-node-1.31.1.tgz",
  },
  {
    name: "onnxruntime-common",
    version: "1.31.1",
    integrity: "sha512-F+nnYNiQtmNJ95V6R/isBJqiVpdANCrsMEg1OaF+Bkbl3GAtzWLR7Ng17Ld0QtYtYJyotOHPJzOQn1Y6PLZjpg==",
    url: "https://registry.npmjs.org/onnxruntime-common/-/onnxruntime-common-1.31.1.tgz",
  },
  {
    name: "@picovoice/pvrecorder-node",
    version: "1.2.9",
    integrity: "sha512-e398ue4G8YihrnnyTpnVePvOiBEM5+R4D+ChoyyeC8J8KFBMuhGrZwrdmpIPqDqCjCA+YqO2mFaicHstVhEpcg==",
    url: "https://registry.npmjs.org/@picovoice/pvrecorder-node/-/pvrecorder-node-1.2.9.tgz",
  },
];

/** Where the model files come from. LIVE_DICTATION_ONNX_SOURCE (a URL or a folder) overrides it. */
const MODEL_REPO = "june-oh/transcribe2-onnx";
const MODEL_REVISION = "89d4ab892d6276334cedf69a97b818a434fad776";
function modelSource(): string {
  return process.env.LIVE_DICTATION_ONNX_SOURCE || `https://huggingface.co/${MODEL_REPO}/resolve/${MODEL_REVISION}`;
}

type Manifest = Record<string, Record<string, { size: number; sha256: string }>>;
const MANIFEST = JSON.parse(ONNX_MODELS) as Manifest;

/**
 * What a finished folder's .complete file holds: the revision and that folder's file list. A plugin
 * update that changes the model files no longer matches, so the folder is checked and filled again.
 */
function completeStamp(group: string): string {
  return createHash("sha256").update(`${MODEL_REVISION}\n${JSON.stringify(MANIFEST[group] ?? {})}`).digest("hex");
}
/** The stamp every model folder's .complete must hold; the worker gets the same list. */
export function modelStamps(): Record<string, string> {
  return Object.fromEntries(Object.keys(MANIFEST).map((g) => [g, completeStamp(g)]));
}
function groupComplete(group: string): boolean {
  try {
    return readFileSync(join(modelsDir(), group, ".complete"), "utf8").trim() === completeStamp(group);
  } catch {
    return false;
  }
}

export const nodeDir = () => join(cacheDir(), "node");
export const modelsDir = () => join(cacheDir(), "onnx");

/** "dml" (DirectML on any Windows GPU) or "cpu". */
export function onnxEp(device: string): "dml" | "cpu" {
  return device !== "cpu" && process.platform === "win32" && process.arch === "x64" ? "dml" : "cpu";
}

/** The folders a model needs: the shared files, then the weights for this device. */
export function modelGroups(model: string, device: string): string[] {
  return ["common", `${model}-${onnxEp(device) === "dml" ? "fp16" : "fp32"}`];
}

export function onnxModelReady(model: string, device: string): boolean {
  return modelGroups(model, device).every(groupComplete);
}

function installedVersion(name: string): string | null {
  try {
    return JSON.parse(readFileSync(join(nodeDir(), "node_modules", name, "package.json"), "utf8")).version;
  } catch {
    return null;
  }
}

/** This computer's ONNX Runtime binding, which antivirus or a manual cleanup can remove. */
function nativeBinding(): string {
  return join(nodeDir(), "node_modules", "onnxruntime-node", "bin", "napi-v6", process.platform, process.arch, "onnxruntime_binding.node");
}

export function onnxRuntimeReady(): boolean {
  return PACKAGES.every((p) => installedVersion(p.name) === p.version) && existsSync(nativeBinding());
}

// VoiceInput can start the same worker while Paseo is opening its connection.
// Publish complete files so a concurrent import cannot read a truncated module.
function publishModule(file: string, source: string) {
  if (existsSync(file) && readFileSync(file, "utf8") === source) return;
  const tmp = file + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(tmp, source, { flag: "wx" });
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Writes the worker next to its node_modules, so Node finds the packages, and returns its path. */
export function onnxWorkerPath(): string {
  const dir = nodeDir();
  mkdirSync(dir, { recursive: true });
  publishModule(join(dir, "engine.mjs"), ONNX_ENGINE);
  const file = join(dir, "worker.mjs");
  publishModule(file, ONNX_WORKER);
  return file;
}

const tar = () => (process.platform === "win32" ? join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "tar");

/**
 * Installs the pinned packages into <cache>/node/node_modules. `force` installs them again even when
 * the version matches, which repairs a package whose files were removed.
 */
export async function setUpOnnx(log: (line: string) => void, signal: AbortSignal, force = false): Promise<void> {
  const modules = join(nodeDir(), "node_modules");
  mkdirSync(modules, { recursive: true });
  for (const p of PACKAGES) {
    const dest = join(modules, p.name);
    if (!force && installedVersion(p.name) === p.version && (p.name !== "onnxruntime-node" || existsSync(nativeBinding()))) {
      log(`${p.name} ${p.version} is already installed.`);
      continue;
    }
    log(`Downloading ${p.name} ${p.version} from npm…`);
    const res = await fetch(p.url, { signal });
    if (!res.ok) throw new Error(`Could not download ${p.name} (HTTP ${res.status}).`);
    const bytes = Buffer.from(await res.arrayBuffer());
    const [algo, expected] = p.integrity.split("-", 2) as [string, string];
    if (createHash(algo).update(bytes).digest("base64") !== expected) {
      throw new Error(`The ${p.name} download failed its integrity check, so it was not used.`);
    }
    const archive = join(nodeDir(), `${p.name.replace("/", "-")}.tgz`);
    writeFileSync(archive, bytes);
    // Unpack into a new folder and move it into place only when tar succeeded, so an interrupted
    // install never leaves a package.json without its native files. The previous copy stays until
    // the new one is in place.
    const stamp = `${process.pid}-${Date.now()}`;
    const staging = `${dest}.installing-${stamp}`;
    const previous = `${dest}.previous-${stamp}`;
    mkdirSync(staging, { recursive: true });
    try {
      // npm tarballs keep everything under package/.
      await execCommand(tar(), ["-xzf", archive, "-C", staging, "--strip-components=1"], { timeout: 300_000 });
      // Trim the folder this install just unpacked, never one that was already there.
      if (p.name === "onnxruntime-node") pruneOtherPlatforms(join(staging, "bin", "napi-v6"), log);
      const hadPrevious = existsSync(dest);
      if (hadPrevious) renameSync(dest, previous);
      try {
        renameSync(staging, dest);
      } catch (err) {
        if (hadPrevious) renameSync(previous, dest);
        throw err;
      }
      rmSync(previous, { recursive: true, force: true, maxRetries: 3 });
    } finally {
      rmSync(staging, { recursive: true, force: true, maxRetries: 3 });
      rmSync(archive, { force: true });
    }
    log(`Installed ${p.name} ${p.version}.`);
  }
  onnxWorkerPath();
}

/**
 * onnxruntime-node ships native binaries for every platform (about 290 MB unpacked). This keeps
 * only the one for this computer. It runs only on the folder an install has just unpacked from the
 * checked tarball, inside the plugin's cache folder; nothing that was already there is touched.
 */
function pruneOtherPlatforms(bin: string, log: (line: string) => void): void {
  // Never prune if this computer's own binary is missing: the engine would not run either way.
  if (!existsSync(join(bin, process.platform, process.arch))) return;
  // The real path must still be inside the cache folder: a redirected parent folder stops the prune.
  const inside = relative(realpathSync(cacheDir()), realpathSync(bin));
  if (!inside || inside.startsWith("..") || isAbsolute(inside)) return;
  let removed = 0;
  // Folders only: a link is never followed or removed.
  const isDir = (path: string) => lstatSync(path).isDirectory();
  for (const platform of readdirSync(bin)) {
    const platformDir = join(bin, platform);
    if (!isDir(platformDir)) continue;
    if (platform !== process.platform) {
      rmSync(platformDir, { recursive: true, force: true });
      removed++;
      continue;
    }
    for (const arch of readdirSync(platformDir)) {
      if (arch === process.arch || !isDir(join(platformDir, arch))) continue;
      rmSync(join(platformDir, arch), { recursive: true, force: true });
      removed++;
    }
  }
  if (removed) log(`Removed ONNX Runtime files for other platforms (kept ${process.platform}/${process.arch}).`);
}

function sha256File(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash("sha256");
    createReadStream(path)
      .on("data", (b) => h.update(b))
      .on("end", () => resolve(h.digest("hex")))
      .on("error", reject);
  });
}

async function fetchFile(url: string, dest: string, size: number, sha256: string, log: (line: string) => void, signal: AbortSignal) {
  const part = `${dest}.part`;
  const h = createHash("sha256");
  let got = 0;
  let shown = -1;
  const name = url.split("/").pop();
  if (!/^https?:/.test(url)) {
    // a local folder, for testing a release before it is uploaded
    copyFileSync(url, part);
    if ((await sha256File(part)) !== sha256) {
      rmSync(part, { force: true });
      throw new Error(`${name} failed its SHA-256 check, so it was not used.`);
    }
    renameSync(part, dest);
    return;
  }
  const res = await fetch(url, { signal });
  if (!res.ok || !res.body) throw new Error(`Could not download ${name} (HTTP ${res.status}).`);
  const count = new Transform({
    transform(chunk: Buffer, _enc, done) {
      h.update(chunk);
      got += chunk.length;
      if (got > size) return done(new Error(`${name} is larger than expected, so it was not used.`));
      const pct = Math.floor((got / size) * 10) * 10;
      if (size > 50e6 && pct !== shown) {
        shown = pct;
        log(`${name}: ${pct}% of ${(size / 1e9).toFixed(1)} GB`);
      }
      done(null, chunk);
    },
  });
  try {
    // pipeline passes on a full disk or a dropped connection as an error, and closes every stream.
    await pipeline(res.body as unknown as NodeJS.ReadableStream, count, createWriteStream(part), { signal });
  } catch (err) {
    try {
      rmSync(part, { force: true });
    } catch {
      // keep the first error: it says what went wrong
    }
    const code = (err as NodeJS.ErrnoException).code;
    const message = (err as Error).message;
    const reason = code === "ENOSPC" ? "the disk is full" : message === "terminated" ? "the connection was lost" : message;
    throw new Error(`Downloading ${name} stopped: ${reason}`);
  }
  if (got !== size || h.digest("hex") !== sha256) {
    rmSync(part, { force: true });
    throw new Error(`${name} failed its SHA-256 check, so it was not used.`);
  }
  renameSync(part, dest);
}

/** Downloads one model's files for this device into <cache>/onnx, checking every hash. */
export async function downloadOnnxModel(model: string, device: string, log: (line: string) => void, signal: AbortSignal) {
  if (model === "2b" && onnxEp(device) !== "dml") throw new Error("2B runs only on a GPU with the built-in engine. Choose Nano.");
  const source = modelSource();
  for (const group of modelGroups(model, device)) {
    const files = MANIFEST[group];
    if (!files) throw new Error(`No ${group} files in this plugin version.`);
    const dir = join(modelsDir(), group);
    if (groupComplete(group)) continue;
    mkdirSync(dir, { recursive: true });
    // The folder is about to change: until it is whole again, nothing may load it.
    rmSync(join(dir, ".complete"), { force: true });
    for (const [file, { size, sha256 }] of Object.entries(files)) {
      const dest = join(dir, file);
      if (existsSync(dest) && statSync(dest).size === size) {
        // A file left by an earlier run or plugin version: use it only if its hash still matches.
        log(`Checking ${group}/${file}…`);
        if ((await sha256File(dest)) === sha256) continue;
        rmSync(dest, { force: true });
      }
      log(`Downloading ${group}/${file}…`);
      await fetchFile(`${source}/${group}/${file}`, dest, size, sha256, log, signal);
    }
    writeFileSync(join(dir, ".complete"), completeStamp(group), "utf8");
  }
}
