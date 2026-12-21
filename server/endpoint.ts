import { execCommand } from "@getpaseo/plugin/server";
import { stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LANGUAGES, MODELS } from "../shared/dictation";
import { cacheDir } from "./setup";

/**
 * An OpenAI-compatible speech-to-text server on 127.0.0.1: POST /v1/audio/transcriptions with a
 * multipart form (file, model, language, prompt, response_format), the request the OpenAI SDK sends.
 * Paseo's own dictation can point its OpenAI provider here, so dictation from the phone app, which
 * the daemon transcribes, uses Cohere Transcribe 2 on this computer. Each file is decoded offline.
 */

const MAX_BYTES = 50 * 1024 * 1024;
const LANGUAGE_CODES = new Set<string>(LANGUAGES.map((l) => l.value));
// Clients send ISO codes, but Paseo's settings also accept a language name ("Korean", "한국어").
const LANGUAGE_NAMES: Record<string, string> = Object.fromEntries([
  ...LANGUAGES.map((l) => [l.label.toLowerCase(), l.value]),
  ["한국어", "ko"], ["日本語", "ja"], ["中文", "zh"], ["tiếng việt", "vi"], ["français", "fr"], ["deutsch", "de"],
  ["español", "es"], ["italiano", "it"], ["português", "pt"], ["nederlands", "nl"], ["polski", "pl"], ["ελληνικά", "el"], ["العربية", "ar"],
]);
/** An ISO code the model knows, or undefined for anything else (the settings decide then). */
function languageCode(value: string | undefined): string | undefined {
  const v = value?.trim().toLowerCase().split(/[-_]/)[0];
  if (!v) return undefined;
  const code = LANGUAGE_CODES.has(v) ? v : LANGUAGE_NAMES[value!.trim().toLowerCase()];
  return code && code !== "auto" ? code : undefined;
}

export type Transcribe = (job: { path: string; model?: string; language?: string }) => Promise<{ text: string; language?: string; duration?: number }>;

type Part = { name: string; filename?: string; data: Buffer };

function parseMultipart(body: Buffer, contentType: string): Part[] {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  if (!m) throw new HttpError(400, "Expected multipart/form-data with a boundary.");
  const boundary = Buffer.from(`--${m[1] ?? m[2]}`);
  const parts: Part[] = [];
  let at = body.indexOf(boundary);
  while (at !== -1) {
    at += boundary.length;
    if (body.subarray(at, at + 2).toString() === "--") break;
    const headEnd = body.indexOf("\r\n\r\n", at);
    if (headEnd === -1) break;
    const head = body.subarray(at, headEnd).toString("utf8");
    const next = body.indexOf(boundary, headEnd + 4);
    if (next === -1) break;
    const data = body.subarray(headEnd + 4, next - 2); // the CRLF before the boundary
    const name = /name="([^"]*)"/i.exec(head)?.[1];
    const filename = /filename="([^"]*)"/i.exec(head)?.[1];
    if (name) parts.push({ name, ...(filename !== undefined ? { filename } : {}), data });
    at = next;
  }
  return parts;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BYTES) {
        reject(new HttpError(413, "The file is larger than 50 MB."));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function send(res: ServerResponse, status: number, body: unknown, type = "application/json") {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, { "content-type": `${type}; charset=utf-8` });
  res.end(text);
}

function srtTime(s: number, sep: string) {
  const ms = Math.round(s * 1000);
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${p(Math.floor(ms / 3_600_000))}:${p(Math.floor(ms / 60_000) % 60)}:${p(Math.floor(ms / 1000) % 60)}${sep}${p(ms % 1000, 3)}`;
}

export class SpeechServer {
  private server: Server | null = null;
  private port = 0;

  constructor(
    private readonly transcribe: Transcribe,
    private readonly builtin: () => Promise<boolean>,
  ) {}

  /** Listens on 127.0.0.1:`port`, or stops with null. Resolves once the change is done. */
  async set(port: number | null): Promise<void> {
    if (port === this.port && this.server) return;
    await this.close();
    if (port === null) return;
    const server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    this.server = server;
    this.port = port;
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.port = 0;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    try {
      // A web page can send a form to 127.0.0.1 but cannot add an Authorization header without a
      // CORS preflight, which this server never answers. So browsers are refused and API clients,
      // which always send a key, get through. The key itself is not checked: the port is local.
      if (req.headers.origin) throw new HttpError(403, "Requests from web pages are not accepted.");
      const path = (req.url ?? "/").split("?")[0]!.replace(/\/+$/, "");
      if (req.method === "GET" && (path === "" || path === "/health")) return send(res, 200, { ok: true });
      if (!req.headers.authorization) throw new HttpError(401, "Send an Authorization header. Any API key works.");
      if (req.method === "GET" && path.endsWith("/models")) {
        return send(res, 200, { object: "list", data: MODELS.map((id) => ({ id, object: "model", owned_by: "live-dictation" })) });
      }
      // Any prefix: a client may be given the base URL with or without /v1.
      if (req.method !== "POST" || !path.endsWith("/audio/transcriptions")) throw new HttpError(404, "Not found. Use POST /v1/audio/transcriptions.");
      const type = req.headers["content-type"] ?? "";
      if (!/multipart\/form-data/i.test(type)) throw new HttpError(400, "Expected multipart/form-data.");
      const parts = parseMultipart(await readBody(req), type);
      const field = (name: string) => parts.find((p) => p.name === name && p.filename === undefined)?.data.toString("utf8").trim();
      const file = parts.find((p) => p.name === "file");
      if (!file || !file.data.length) throw new HttpError(400, "The form has no file.");
      const isWav = file.data.toString("ascii", 0, 4) === "RIFF" && file.data.toString("ascii", 8, 12) === "WAVE";
      const convert = (await this.builtin()) && !(isWav && directWav(file.data));
      const format = field("response_format") || "json";
      if (!["json", "text", "verbose_json", "srt", "vtt"].includes(format)) throw new HttpError(400, `response_format "${format}" is not supported.`);
      const model = field("model");
      const language = languageCode(field("language"));
      const ext = convert ? ".bin" : isWav ? ".wav" : (/\.[a-z0-9]{1,5}$/i.exec(file.filename ?? "")?.[0] ?? ".bin");
      const tmp = join(cacheDir(), `speech-server-${randomUUID()}${ext}`);
      const wav = convert ? tmp + ".wav" : tmp;
      let out;
      try {
        writeFileSync(tmp, file.data, { mode: 0o600, flag: "wx" });
        if (convert) await decodeMobileRecording(tmp, wav);
        out = await this.transcribe({
          path: wav,
          ...(model && (MODELS as readonly string[]).includes(model) ? { model } : {}),
          ...(language ? { language } : {}),
        });
      } finally {
        try { rmSync(tmp, { force: true }); } finally { if (convert) rmSync(wav, { force: true }); }
      }
      const duration = out.duration ?? 0;
      if (format === "text") return send(res, 200, out.text, "text/plain");
      if (format === "srt") return send(res, 200, `1\n${srtTime(0, ",")} --> ${srtTime(duration, ",")}\n${out.text}\n`, "text/plain");
      if (format === "vtt") return send(res, 200, `WEBVTT\n\n${srtTime(0, ".")} --> ${srtTime(duration, ".")}\n${out.text}\n`, "text/vtt");
      if (format === "verbose_json") {
        return send(res, 200, {
          task: "transcribe",
          language: out.language ?? language ?? "",
          duration,
          text: out.text,
          segments: [{ id: 0, start: 0, end: duration, text: out.text }],
        });
      }
      return send(res, 200, { text: out.text, ...(out.language ? { language: out.language } : {}) });
    } catch (err) {
      const status = err instanceof HttpError ? err.status : /Dictation is running|Another recording/.test(String(err)) ? 503 : 500;
      const message = err instanceof Error ? err.message : String(err);
      if (!res.headersSent) send(res, status, { error: { message, type: status < 500 ? "invalid_request_error" : "server_error" } });
    }
  }
}

// Only pass through formats the ONNX WAV reader can decode without conversion.
function directWav(b: Buffer): boolean {
  let stride = 0;
  for (let i = 12; i + 8 <= b.length; ) {
    const tag = b.toString("ascii", i, i + 4);
    const n = b.readUInt32LE(i + 4);
    const start = i + 8;
    if (n > b.length - start) return false;
    if (tag === "fmt ") {
      if (n < 16) return false;
      const codec = b.readUInt16LE(start);
      const channels = b.readUInt16LE(start + 2);
      const rate = b.readUInt32LE(start + 4);
      const bits = b.readUInt16LE(start + 14);
      if (channels < 1 || channels > 8 || rate < 8000 || rate > 192000) return false;
      if (!(codec === 1 && (bits === 16 || bits === 32)) && !(codec === 3 && bits === 32)) return false;
      stride = channels * bits / 8;
    }
    if (tag === "data") return stride > 0 && n > 0 && n % stride === 0;
    i = start + n + (n & 1);
  }
  return false;
}

// Probe the bytes, never the upload name. Do not allow network protocols or playlists.
const formats = "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,ogg,mp3,aac,flac,amr,amrnb,amrwb,wav,caf,aiff,asf,qcp,ac3,eac3,wv,au,avi,flv,mpc,tta";
let decoding = false;
async function decodeMobileRecording(input: string, output: string) {
  if (decoding) throw new HttpError(503, "Another recording is being decoded. Try again shortly.");
  decoding = true;
  try {
    await execCommand("ffmpeg", [
      "-nostdin", "-loglevel", "error", "-protocol_whitelist", "file", "-format_whitelist", formats,
      "-threads", "1", "-i", input, "-map", "0:a:0", "-vn", "-ac", "1", "-ar", "16000",
      "-c:a", "pcm_s16le", "-fs", String(MAX_BYTES), "-f", "wav", "-n", output,
    ], { shell: false, timeout: 30000, maxBuffer: 65536 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new HttpError(503, "Install FFmpeg on the Paseo host or send PCM WAV audio.");
    }
    throw new HttpError(400, "Could not decode this recording. Check FFmpeg on the Paseo host.");
  } finally {
    decoding = false;
  }
  const { size } = await stat(output);
  if (size <= 80) throw new HttpError(400, "No audio in the recording.");
  if (size >= MAX_BYTES) throw new HttpError(413, "Decoded audio exceeds 50 MB.");
}
