import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { execCommand, spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import { REQUIREMENTS } from "./worker-source";

/**
 * Sets up the Python environment for the speech worker, only when the user presses Set up.
 *
 * 1. Finds uv on PATH. Without it, downloads one pinned uv release from GitHub and checks its SHA-256.
 * 2. Creates a virtual environment in the plugin's cache folder. uv downloads Python 3.12 if needed.
 * 3. Installs one hashed lock from worker/requirements with `--require-hashes`: a CUDA build of PyTorch
 *    when there is an NVIDIA GPU, a CPU build otherwise.
 */

export const UV_VERSION = "0.11.17";
const UV_SHA256: Record<string, string> = {
  "x86_64-pc-windows-msvc.zip": "35fc29e03e62f3cda769bc12773f3cb70ce305d0d36c0d8bd0c117dd0b3fcd14",
  "aarch64-pc-windows-msvc.zip": "f4463aa9671c6d153d32f2a9b272389675a711a9bca806c4ab4a3c7559b045c2",
  "x86_64-apple-darwin.tar.gz": "6c66e41eaf4d15abeda58d3f268161b6e3f742d98390341b174a7cfc1b48841d",
  "aarch64-apple-darwin.tar.gz": "2a162f6b90ff3691a2f9cae1622e066a3ce592e110f66670cdcc841324b28226",
  "x86_64-unknown-linux-gnu.tar.gz": "0017ccecaeb4d431d7f93b583ebff0c5c38e00eb734fcf13d05f72ca419125fe",
  "aarch64-unknown-linux-gnu.tar.gz": "de008880a903ac2c5654647dc19a75c0d6652313c977a2bc5ce05e1e3a93429e",
};
const PYTHON_VERSION = "3.12";

const isWindows = process.platform === "win32";

/**
 * The plugin's own folder. Everything it installs, and everything it ever deletes, is inside it.
 * LIVE_DICTATION_HOME moves it; it must be an absolute path and is used as a parent folder, so the
 * plugin never mixes its files with files already in the folder you name.
 */
export function cacheDir(): string {
  const home = process.env.LIVE_DICTATION_HOME;
  if (home && !isAbsolute(home)) throw new Error(`LIVE_DICTATION_HOME must be an absolute path, not "${home}".`);
  const dir = home ? join(home, "paseo-live-dictation") : join(homedir(), ".cache", "paseo-live-dictation");
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function envPython(): string {
  return isWindows ? join(cacheDir(), "env", "Scripts", "python.exe") : join(cacheDir(), "env", "bin", "python");
}

function uvAsset(): string {
  const arch = process.arch === "arm64" ? "aarch64" : process.arch === "x64" ? "x86_64" : null;
  const os = isWindows ? "pc-windows-msvc.zip" : process.platform === "darwin" ? "apple-darwin.tar.gz" : process.platform === "linux" ? "unknown-linux-gnu.tar.gz" : null;
  if (!arch || !os) throw new Error(`No uv build for ${process.platform} ${process.arch}. Install uv or Python yourself.`);
  return `${arch}-${os}`;
}

function findFile(dir: string, name: string): string | null {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) {
      const found = findFile(path, name);
      if (found) return found;
    } else if (entry === name) {
      return path;
    }
  }
  return null;
}

async function hasNvidiaGpu(): Promise<boolean> {
  try {
    const { stdout } = await execCommand("nvidia-smi", ["--query-gpu=name", "--format=csv,noheader"], { timeout: 15_000 });
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

/** The lock for this computer and the PyTorch index it needs. */
async function pickLock(): Promise<{ name: string; backend: string }> {
  const x64 = process.arch === "x64";
  if (process.platform === "darwin" && process.arch === "arm64") return { name: "macos", backend: "cpu" };
  if ((isWindows || process.platform === "linux") && x64) {
    const os = isWindows ? "windows" : "linux";
    return (await hasNvidiaGpu()) ? { name: `${os}-cuda`, backend: "cu128" } : { name: `${os}-cpu`, backend: "cpu" };
  }
  throw new Error(`Set up supports Windows and Linux on x64, and Macs with Apple silicon. On ${process.platform} ${process.arch}, set up Python yourself (see the README).`);
}

async function uvOnPath(): Promise<boolean> {
  try {
    await execCommand("uv", ["--version"], { timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

async function downloadUv(log: (line: string) => void, signal: AbortSignal): Promise<string> {
  const exe = isWindows ? "uv.exe" : "uv";
  const dir = join(cacheDir(), `uv-${UV_VERSION}`);
  const existing = existsSync(dir) ? findFile(dir, exe) : null;
  if (existing) return existing;

  const asset = uvAsset();
  const url = `https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-${asset}`;
  log(`Downloading uv ${UV_VERSION} from GitHub…`);
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`Could not download uv (HTTP ${res.status}).`);
  const bytes = Buffer.from(await res.arrayBuffer());
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== UV_SHA256[asset]) throw new Error("The uv download failed its SHA-256 check, so it was not used.");

  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const archive = join(dir, `uv-${asset}`);
  writeFileSync(archive, bytes);
  // Windows 10 and later ship bsdtar as tar.exe, which also reads zip files.
  const tar = isWindows ? join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "tar";
  await execCommand(tar, ["-xf", archive, "-C", dir], { timeout: 60_000 });
  rmSync(archive, { force: true });
  const found = findFile(dir, exe);
  if (!found) throw new Error("The uv archive did not contain uv.");
  return found;
}

function run(command: string, args: string[], log: (line: string) => void, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawnProcess(command, args, {
      stdio: "pipe",
      shell: false,
      env: { ...process.env, UV_PYTHON_PREFERENCE: "managed", NO_COLOR: "1" },
    });
    const tail: string[] = [];
    const onLine = (line: string) => {
      if (!line.trim()) return;
      tail.push(line);
      if (tail.length > 5) tail.shift();
      log(line);
    };
    createInterface({ input: child.stdout }).on("line", onLine);
    createInterface({ input: child.stderr }).on("line", onLine);
    const onAbort = () => void terminateProcess(child).catch(() => undefined);
    signal.addEventListener("abort", onAbort, { once: true });
    child.on("error", (err) => {
      signal.removeEventListener("abort", onAbort);
      reject(new Error(`Could not start ${command}: ${err.message}`));
    });
    child.on("exit", (code) => {
      signal.removeEventListener("abort", onAbort);
      if (signal.aborted) reject(new Error("Setup was cancelled."));
      else if (code === 0) resolve();
      else reject(new Error(tail.slice(-2).join("\n") || `${command} failed (code ${code}).`));
    });
  });
}

/** Creates the environment and returns its Python executable. */
export async function setUpPython(log: (line: string) => void, signal: AbortSignal): Promise<string> {
  const uv = (await uvOnPath()) ? "uv" : await downloadUv(log, signal);
  const env = join(cacheDir(), "env");
  log(`Creating a Python ${PYTHON_VERSION} environment in ${env}…`);
  await run(uv, ["venv", "--allow-existing", "--python", PYTHON_VERSION, env], log, signal);
  const python = envPython();
  const lock = await pickLock();
  const file = join(cacheDir(), `requirements-${lock.name}.txt`);
  writeFileSync(file, REQUIREMENTS[lock.name], "utf8");
  log(`Installing the ${lock.name} package lock (PyTorch ${lock.backend}). With a GPU this downloads about 3 GB…`);
  await run(uv, ["pip", "sync", "--python", python, "--require-hashes", "--torch-backend", lock.backend, file], log, signal);
  return python;
}
