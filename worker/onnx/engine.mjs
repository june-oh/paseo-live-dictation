// Streaming Cohere Transcribe 2 in Node with ONNX Runtime, for the Live Dictation built-in engine: a port of transcribe2_streaming.core.StreamingTranscriber
// (AlignAtt with silence padding) plus the plugin worker's gray preview.
import ort from "onnxruntime-node";
import { readFileSync } from "node:fs";

// Node 24 (Paseo's runtime) has Float16Array. onnxruntime-common then wraps float16 data in it, but the
// 1.31 native binding reads such arrays as 0 bytes ("not enough space"). Without it, float16 tensors
// stay Uint16Array, which the binding reads. onnxruntime-common checks lazily, so this runs in time.
delete globalThis.Float16Array;
ort.env.logLevel = "error";

export const SR = 16000;
const FRAME_S = 0.08;
const SINK_S = 0.64;
const TOKENS_PER_S = 15;
const TOKENS_PER_STEP_S = 10;
const PREVIEW_TOKENS = 12;
// Feature frames the encoder always gets: 31 s at 10 ms, room for the 30 s window and its padding.
const ENCODER_FRAMES = 3101;
// With language detection, the model picks the language from the first sound. A short "um" alone
// was read as Chinese or Japanese (飲, ど), and committed text is never rewritten. So nothing is
// committed until this much speech has been heard; the words show as a preview meanwhile.
const AUTO_HOLD_S = 1.5;
// A sentence is decoded again on its own once the model ends it with one of these, and the new
// text replaces the streamed one. Streaming commits each word before the words after it are heard;
// the whole sentence, heard at once, scores like offline decoding.
const SENTENCE_END = /[.?!。？！]/g;
const SENTENCE_TAIL_S = 0.3; // audio kept after the last word of a sentence
export const LATENCY = { low: 0.32, balanced: 0.64, accurate: 1.28 };
const REPLACEMENT = "�";
// A revision decodes one sentence with no text before it, so in auto language a breath or an "um"
// can come back as Chinese or Japanese. It decodes in the language most of the session is written in
// instead, which also turns a sentence that streaming got in the wrong script back into that language.
const SCRIPTS = { ko: /[\uac00-\ud7a3]/g, ja: /[\u3040-\u30ff]/g, zh: /[\u4e00-\u9fff]/g };
function count(text, lang) {
  return (text.match(SCRIPTS[lang]) || []).length;
}
/** "ko", "ja" or "zh" when that script makes up most of the CJK text, else null. */
function sessionLanguage(text) {
  const ko = count(text, "ko"), ja = count(text, "ja"), zh = count(text, "zh");
  if (ko > ja + zh) return "ko";
  if (ja && ja + zh > ko) return "ja"; // Japanese mixes kana with Chinese characters
  if (zh > ko) return "zh";
  return null;
}
/** True when the new text brings in a CJK script that neither the old text nor the session uses. */
function addsScript(old, fresh, lang) {
  const allowed = new Set(Object.keys(SCRIPTS).filter((k) => count(old, k) > 0));
  if (lang) allowed.add(lang);
  if (lang === "ja") allowed.add("zh");
  return Object.keys(SCRIPTS).some((k) => count(fresh, k) > 0 && !allowed.has(k));
}

/** SentencePiece decode: ▁ is a space, <0xNN> pieces are UTF-8 bytes, special tokens are skipped. */
export class Tokenizer {
  constructor(vocab, special) {
    this.vocab = vocab;
    this.special = new Set(special);
    this.utf8 = new TextDecoder("utf-8");
  }
  /**
   * For each token, the script it writes: 0 Latin, digits, punctuation and special tokens; 1 Hangul;
   * 2 kana; 3 Chinese characters; 4 other scripts (Cyrillic, Greek, Arabic, Thai...); 5 a UTF-8 lead
   * byte of the U+3000 block (CJK punctuation and kana). Byte tokens count by their lead byte.
   */
  scripts() {
    if (this._scripts) return this._scripts;
    const out = new Uint8Array(this.vocab.length);
    this.vocab.forEach((piece, id) => {
      if (this.special.has(id)) return;
      const m = /^<0x([0-9A-F]{2})>$/.exec(piece);
      if (m) {
        const b = parseInt(m[1], 16);
        if (b >= 0xea && b <= 0xed) out[id] = 1;
        else if (b === 0xe3) out[id] = 5;
        else if (b >= 0xe4 && b <= 0xe9) out[id] = 3;
        else if ((b >= 0xce && b <= 0xdf) || b === 0xe0) out[id] = 4;
        return;
      }
      if (/[\uac00-\ud7a3\u1100-\u11ff\u3130-\u318f]/.test(piece)) out[id] = 1;
      else if (/[\u3040-\u30ff]/.test(piece)) out[id] = 2;
      else if (/[\u3400-\u9fff\uf900-\ufaff]/.test(piece)) out[id] = 3;
      else if (/[\u0370-\u03ff\u0400-\u04ff\u0590-\u06ff\u0900-\u0dff\u0e00-\u0e7f]/.test(piece)) out[id] = 4;
    });
    return (this._scripts = out);
  }

  /** Tokens to leave out when the speech is in `lang` and English: the other languages' scripts. */
  banned(lang) {
    this._banned ??= {};
    if (this._banned[lang]) return this._banned[lang];
    const off = { ko: [2, 3, 4, 5], ja: [1, 4], zh: [1, 2, 4] }[lang];
    if (!off) return null;
    const sc = this.scripts();
    const ids = [];
    sc.forEach((k, id) => off.includes(k) && ids.push(id));
    return (this._banned[lang] = Int32Array.from(ids));
  }

  isWordStart(id) {
    return this.vocab[id].startsWith("▁");
  }
  decode(ids) {
    const bytes = [];
    for (const id of ids) {
      if (this.special.has(id)) continue;
      const piece = this.vocab[id];
      const m = /^<0x([0-9A-F]{2})>$/.exec(piece);
      if (m) bytes.push(parseInt(m[1], 16));
      else bytes.push(...Buffer.from(piece.replaceAll("▁", " "), "utf8"));
    }
    let text = this.utf8.decode(Uint8Array.from(bytes));
    if (text.startsWith(" ")) text = text.slice(1);
    return text;
  }
}

/** Causal Silero VAD gate: opens at the first 32 ms frame with speech, and stays open. */
class Vad {
  constructor(session) {
    this.s = session;
    this.reset();
  }
  reset() {
    this.state = new Float32Array(2 * 128);
    this.context = new Float32Array(64);
    this.pos = 0;
    this.open = false;
  }
  async update(audio, upto) {
    while (!this.open && this.pos + 512 <= upto) {
      const x = new Float32Array(576);
      x.set(this.context, 0);
      x.set(audio.subarray(this.pos, this.pos + 512), 64);
      const out = await this.s.run({
        input: new ort.Tensor("float32", x, [1, 576]),
        state: new ort.Tensor("float32", this.state, [2, 1, 128]),
        sr: new ort.Tensor("int64", BigInt64Array.from([16000n]), []),
      });
      this.state = Float32Array.from(out.stateN.data);
      this.context = x.slice(512);
      if (out.output.data[0] >= 0.5) this.open = true;
      this.pos += 512;
    }
    return this.open;
  }
}

/** Python's round(): halves go to the even neighbour. */
function pyRound(x) {
  const f = Math.floor(x), d = x - f;
  if (d > 0.5) return f + 1;
  if (d < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}

function concat(a, b) {
  const out = new Float32Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

function argmax(data, from = 0, to = data.length) {
  let best = from;
  for (let i = from + 1; i < to; i++) if (data[i] > data[best]) best = i;
  return best;
}

/**
 * Loads one model from the plugin's model folder:
 *   common/              features.onnx, silero_vad.onnx, vocab.json, prompts.json
 *   <name>-<precision>/  <name>_encoder, <name>_first and <name>_step graphs (+ .data files)
 * `ep` is "dml" (DirectML, Windows GPUs, fp16 weights) or "cpu" (fp32 weights).
 */
export async function loadModel(root, name, ep) {
  const precision = ep === "dml" ? "fp16" : "fp32";
  const tag = precision === "fp16" ? "_fp16" : "";
  const dir = `${root}/${name}-${precision}`;
  // ONNX Runtime's CPU threads spin while they wait for work, which kept about nine cores busy
  // between decoding steps. Without spinning they sleep. On a GPU, the few ops left on the CPU are
  // small, so two threads are enough.
  const noSpin = { session: { intra_op: { allow_spinning: "0" }, inter_op: { allow_spinning: "0" } } };
  const opts = {
    executionProviders: [ep],
    graphOptimizationLevel: "all",
    enableMemPattern: ep !== "dml",
    executionMode: "sequential",
    extra: noSpin,
    ...(ep === "dml" ? { intraOpNumThreads: 2 } : {}),
  };
  const cpu = { executionProviders: ["cpu"], graphOptimizationLevel: "all", extra: noSpin, ...(ep === "dml" ? { intraOpNumThreads: 2 } : {}) };
  const meta = JSON.parse(readFileSync(`${root}/common/prompts.json`, "utf8"))[name];
  return {
    name,
    device: ep === "dml" ? "gpu" : "cpu",
    features: await ort.InferenceSession.create(`${root}/common/features.onnx`, cpu),
    encoder: await ort.InferenceSession.create(`${dir}/${name}_encoder${tag}.onnx`, opts),
    decoder: null,
    first: await ort.InferenceSession.create(`${dir}/${name}_first${tag}.onnx`, opts),
    step: await ort.InferenceSession.create(`${dir}/${name}_step${tag}.onnx`, opts),
    vad: await ort.InferenceSession.create(`${root}/common/silero_vad.onnx`, { ...cpu, intraOpNumThreads: 1, interOpNumThreads: 1 }),
    tokenizer: new Tokenizer(JSON.parse(readFileSync(`${root}/common/vocab.json`, "utf8")), meta.special),
    prompts: meta.prompts,
    eos: meta.eos,
    async release() {
      for (const s of [this.features, this.encoder, this.first, this.step, this.vad]) await s?.release?.();
    },
  };
}

export class StreamingTranscriber {
  /** Changes language and latency for the next stream. */
  configure(language, latency) {
    this.language = language;
    this.prompt = this.m.prompts[language] ?? this.m.prompts.auto;
    this.autoLanguage = !this.m.prompts[language] || language === "auto";
    this.threshold = LATENCY[latency] ?? LATENCY.balanced;
    this.thrFrames = pyRound(this.threshold / FRAME_S);
    this.reset();
  }

  constructor(model, { language = "auto", latency = "balanced", step = 0.5, pad = 0.32, waitSteps = 2, maxWindow = 30, preview = true, revise = true } = {}) {
    this.m = model;
    this.tok = model.tokenizer;
    this.language = language;
    this.prompt = model.prompts[language] ?? model.prompts.auto;
    this.autoLanguage = !model.prompts[language] || language === "auto";
    this.threshold = LATENCY[latency];
    this.thrFrames = pyRound(this.threshold / FRAME_S);
    this.sinkFrames = pyRound(SINK_S / FRAME_S);
    this.stepS = step;
    this.pad = pad;
    this.waitSteps = waitSteps;
    this.maxWindow = maxWindow;
    this.withPreview = preview;
    this.revise = revise;
    this.vad = new Vad(model.vad);
    this.usual = null; // "ko", "ja" or "zh": the language earlier auto sessions were spoken in
    this.reset();
  }

  reset() {
    this.audio = new Float32Array(0);
    this.offset = 0;
    this.nextStep = 1;
    this.speechSteps = 0;
    this.committed = [];
    this.frames = [];
    this.doneText = [];
    this.shown = "";
    this.preview = [];
    this.sentStart = 0; // absolute sample where the open sentence starts
    this.sentText = 0; // where it starts in this.shown
    // Only one language's script and English can be written: someone speaking Korean may say
    // "useEffect" but not a Chinese word, which is what a breath or an "um" came out as. A chosen
    // language locks from the start. In auto language the lock is the language of earlier sessions
    // (`usual`): the first words of a session are too short to tell the language from, and a wrong
    // lock (Japanese on Korean speech) turns everything after it into nonsense.
    this.lock = ["ko", "ja", "zh"].includes(this.language) ? this.language : this.autoLanguage ? this.usual ?? null : null;
    this.vad.reset();
  }

  get text() {
    return this.join(this.committed);
  }

  join(tokens) {
    let tail = this.tok.decode(tokens);
    while (tail.endsWith(REPLACEMENT)) tail = tail.slice(0, -1);
    tail = tail.trim();
    return [...this.doneText, tail].filter(Boolean).join(" ");
  }

  previewText() {
    if (!this.preview.length) return "";
    const base = this.text;
    const full = this.join([...this.committed, ...this.preview]);
    return full.startsWith(base) ? full.slice(base.length) : "";
  }

  async encode(audio) {
    const f = await this.m.features.run({ waveform: new ort.Tensor("float32", audio, [1, audio.length]) });
    const { input_features: feats, attention_mask: mask } = f;
    const t = feats.dims[1];
    // DirectML prepares its kernels for the input shape of a session's first run and keeps them only
    // for that shape. The window grows every step, so each step rebuilt every kernel (about 0.35 s for
    // 2B). The features are padded to one fixed length instead, with the padding masked out, the way
    // the model's own feature extractor pads a batch; the output is cut back to the real frames.
    // On the CPU the cost follows the length, so padding would only add work there.
    if (this.m.device !== "gpu" || t > ENCODER_FRAMES) {
      const { encoder_hidden: h } = await this.m.encoder.run({ input_features: feats, attention_mask: mask });
      return [h, h.dims[1]];
    }
    const bins = feats.dims[2];
    const data = new Float32Array(ENCODER_FRAMES * bins);
    data.set(feats.data);
    const keep = new Uint8Array(ENCODER_FRAMES);
    keep.set(mask.data);
    const { encoder_hidden: hp } = await this.m.encoder.run({
      input_features: new ort.Tensor("float32", data, [1, ENCODER_FRAMES, bins]),
      attention_mask: new ort.Tensor("bool", keep, [1, ENCODER_FRAMES]),
    });
    const frames = Math.floor((t - 1) / 8) + 1;
    const h = new ort.Tensor(hp.type, hp.data.slice(0, frames * hp.dims[2]), [1, frames, hp.dims[2]]);
    return [h, frames];
  }

  /** One encoder run at the fixed length, so the first real step does not pay for preparing it. */
  async warm() {
    if (this.m.device === "gpu") await this.encode(new Float32Array(SR));
  }

  /** One decoder call: the whole prefix the first time, then one token with the cached K/V. */
  async next(feed, enc, state) {
    if (!this.m.first) {
      const out = await this.m.decoder.run({
        decoder_input_ids: new ort.Tensor("int64", BigInt64Array.from(feed.map(BigInt)), [1, feed.length]),
        encoder_hidden: enc,
      });
      return out;
    }
    if (!state.kv) {
      const out = await this.m.first.run({
        decoder_input_ids: new ort.Tensor("int64", BigInt64Array.from(feed.map(BigInt)), [1, feed.length]),
        encoder_hidden: enc,
      });
      state.kv = {};
      for (const [k, v] of Object.entries(out)) {
        if (k.startsWith("present_")) state.kv[k.replace("present_", "past_")] = v;
        else if (k.startsWith("cross_")) state.kv[k] = v;
      }
      return out;
    }
    const out = await this.m.step.run({
      decoder_input_ids: new ort.Tensor("int64", BigInt64Array.from([BigInt(feed[feed.length - 1])]), [1, 1]),
      // the step graph reads only the cached cross K/V; a 2-frame placeholder saves the projection
      encoder_hidden: new ort.Tensor(enc.type, enc.type === "float16" ? new Uint16Array(2 * enc.dims[2]) : new Float32Array(2 * enc.dims[2]), [1, 2, enc.dims[2]]),
      ...state.kv,
    });
    for (const [k, v] of Object.entries(out)) if (k.startsWith("present_")) state.kv[k.replace("present_", "past_")] = v;
    return out;
  }

  async decode(enc, nFrames, maxNew, useStop) {
    const feed = [...this.prompt, ...this.committed];
    const toks = [], frames = [], preview = [];
    const state = {};
    let stopped = false;
    for (;;) {
      if (!stopped && toks.length >= Math.max(0, maxNew)) {
        if (!useStop || !this.withPreview) break;
        stopped = true;
      }
      if (stopped && preview.length >= PREVIEW_TOKENS) break;
      const out = await this.next(feed, enc, state);
      const logits = out.logits.data;
      const ban = this.lock && logits instanceof Float32Array ? this.tok.banned(this.lock) : null;
      if (ban) for (const id of ban) logits[id] = -Infinity;
      const tok = argmax(logits);
      if (tok === this.m.eos) break;
      feed.push(tok);
      if (stopped) {
        preview.push(tok);
        continue;
      }
      const att = out.attention.data;
      const sink = att.length > this.sinkFrames ? this.sinkFrames : Math.floor(att.length / 2);
      const most = argmax(att, sink);
      if (useStop && nFrames - (most + 1) < this.thrFrames) {
        if (!this.withPreview) break;
        stopped = true;
        preview.push(tok);
        continue;
      }
      toks.push(tok);
      frames.push(most);
    }
    this.preview = useStop ? preview : [];
    return [toks, frames];
  }

  slide() {
    const starts = [];
    this.committed.forEach((t, i) => this.tok.isWordStart(t) && starts.push(i));
    const i = starts.length ? starts[starts.length - 1] : 0;
    let cut, keep;
    if (i > 0) {
      cut = Math.max(0, this.frames[i] * FRAME_S - 0.32);
      keep = [this.committed.slice(i), this.frames.slice(i)];
      this.doneText.push(this.tok.decode(this.committed.slice(0, i)).trim());
    } else if (this.committed.length) {
      cut = (this.frames[this.frames.length - 1] + 1) * FRAME_S;
      keep = [[], []];
      this.doneText.push(this.tok.decode(this.committed).trim());
    } else {
      cut = this.audio.length / SR - 5.0;
      keep = [[], []];
    }
    const n = Math.min(this.audio.length, Math.max(0, Math.trunc(cut * SR)));
    const shift = pyRound(n / SR / FRAME_S);
    this.audio = this.audio.slice(n);
    this.offset += n;
    this.committed = keep[0];
    this.frames = keep[1].map((f) => Math.max(0, f - shift));
  }

  /**
   * One decoding step. `covered` is how many steps of audio arrived since the last one: a late step
   * may commit that many steps' worth of words, so the text catches up instead of trailing behind.
   */
  async run(final, covered = 1) {
    const t0 = performance.now();
    let x = this.audio;
    if (this.pad && !final) x = concat(x, new Float32Array(Math.trunc(this.pad * SR)));
    let [enc, n] = await this.encode(x);
    if (this.pad && !final) n = Math.min(n, pyRound(this.audio.length / SR / FRAME_S));
    const dur = this.audio.length / SR;
    const budget = Math.trunc(TOKENS_PER_S * dur) + 10 - this.committed.length;
    const hold = !final && this.autoLanguage && !this.committed.length && !this.doneText.length && this.speechSteps * this.stepS < AUTO_HOLD_S;
    const [toks, frames] = final
      ? await this.decode(enc, n, budget, false)
      : await this.decode(enc, n, hold ? 0 : Math.min(budget, Math.max(1, Math.trunc(TOKENS_PER_STEP_S * this.stepS * covered))), true);
    this.committed.push(...toks);
    this.frames.push(...frames);
    let text = this.text;
    if (!final && !text.startsWith(this.shown)) text = this.shown;
    const added = text.startsWith(this.shown) ? text.slice(this.shown.length) : text;
    this.shown = text;
    let revise = null;
    if (this.revise) {
      if (final) revise = await this.reviseSentence(this.offset + this.audio.length, text.length);
      else {
        const ends = [...added.matchAll(SENTENCE_END)];
        if (ends.length && this.frames.length) {
          const endText = text.length - added.length + ends[ends.length - 1].index + 1;
          const endSample = this.offset + Math.round(((this.frames[this.frames.length - 1] + 1) * FRAME_S + SENTENCE_TAIL_S) * SR);
          revise = await this.reviseSentence(endSample, endText);
        }
      }
    }
    return { time: (this.offset + this.audio.length) / SR, text, new: added, final, revise, compute: (performance.now() - t0) / 1000 };
  }

  /**
   * Decodes the open sentence again from its audio alone and starts the next sentence after it.
   * Returns { old, new } when the text changed, or null. A sentence whose start already slid out of
   * the window, or whose new text is far shorter or longer, is left as it is.
   */
  async reviseSentence(endSample, endText) {
    const before = this.shown.slice(0, this.sentText);
    const a0 = this.sentStart - this.offset;
    const a1 = Math.min(this.audio.length, endSample - this.offset);
    const old = this.shown.slice(this.sentText, endText);
    this.sentStart = endSample;
    this.sentText = endText;
    if (a0 < 0 || a1 - a0 < 0.5 * SR || !old.trim()) return null;
    const was = old.trim();
    // An English sentence in a Korean session stays in auto language, or it would come back in Hangul.
    const cjk = Object.keys(SCRIPTS).some((k) => count(was, k) > 0);
    const lang = this.autoLanguage && cjk ? (sessionLanguage(before) ?? sessionLanguage(this.shown)) : null;
    const fresh = await this.transcribeAlone(this.audio.subarray(a0, a1), lang && this.m.prompts[lang]);
    if (!fresh || addsScript(was, fresh, lang) || fresh === was || fresh.length < was.length / 2 || fresh.length > was.length * 2) return null;
    const lead = old.match(/^\s*/)[0];
    const tail = old.match(/\s*$/)[0];
    return { old, new: lead + fresh + tail };
  }

  /** Offline decoding of one stretch of audio, with no committed text as a prefix. */
  async transcribeAlone(audio, prompt = null) {
    const [enc, n] = await this.encode(audio);
    const keep = [this.committed, this.preview, this.prompt];
    this.committed = [];
    if (prompt) this.prompt = prompt;
    try {
      const [toks] = await this.decode(enc, n, Math.trunc(TOKENS_PER_S * (audio.length / SR)) + 10, false);
      let text = this.tok.decode(toks);
      while (text.endsWith(REPLACEMENT)) text = text.slice(0, -1);
      return text.trim();
    } finally {
      [this.committed, this.preview, this.prompt] = keep;
    }
  }

  /**
   * Offline transcription of a whole recording, for the speech server. Audio longer than the
   * encoder window is cut at the quietest 100 ms in the last 8 s of each window. A piece with no
   * speech is skipped, so silence does not come back as made-up words. Call configure() first.
   * Returns the text and, when the text is Korean, Japanese or Chinese, that language.
   */
  async transcribeFile(audio) {
    const max = 28 * SR, look = 8 * SR, hop = SR / 10;
    const parts = [];
    for (let start = 0; start < audio.length; ) {
      let end = Math.min(audio.length, start + max);
      if (end < audio.length) {
        let best = end, quiet = Infinity;
        for (let at = end - look; at + hop <= end; at += hop) {
          let e = 0;
          for (let i = at; i < at + hop; i++) e += audio[i] * audio[i];
          if (e < quiet) [quiet, best] = [e, at + hop / 2];
        }
        end = best;
      }
      const piece = audio.subarray(start, end);
      start = end;
      this.vad.reset();
      if (piece.length < 0.2 * SR || !(await this.vad.update(piece, piece.length))) continue;
      const text = await this.transcribeAlone(piece);
      if (text) parts.push(text);
    }
    this.vad.reset();
    const text = parts.join(" ");
    return { text, language: sessionLanguage(text) };
  }

  /**
   * Adds audio and runs one step at every step boundary it crosses. With `catchUp`, only the last
   * boundary runs: when the decoder fell behind, the queued audio goes in at once and one step covers
   * it, so the delay stops growing instead of every missed step running late.
   */
  async push(audio, { catchUp = false } = {}) {
    const updates = [];
    let start = 0;
    let skipped = 0;
    while (start < audio.length) {
      const boundary = pyRound(this.nextStep * this.stepS * SR) - this.offset;
      const take = Math.min(audio.length - start, Math.max(0, boundary - this.audio.length));
      this.audio = concat(this.audio, audio.subarray(start, start + take));
      start += take;
      if (this.audio.length < boundary) break;
      this.nextStep += 1;
      if (catchUp && audio.length - start >= pyRound(this.stepS * SR)) {
        skipped += 1;
        continue;
      }
      // The steps skipped while catching up count too: their audio is in this step.
      const covered = 1 + skipped;
      skipped = 0;
      if (!(await this.vad.update(this.audio, this.audio.length))) continue;
      this.speechSteps += covered;
      if (this.speechSteps < this.waitSteps) continue;
      if (this.audio.length / SR > this.maxWindow) this.slide();
      updates.push(await this.run(false, covered));
    }
    return updates;
  }

  async finish() {
    let upd;
    if (this.audio.length === 0 && !this.committed.length) upd = { time: this.offset / SR, text: this.text, new: "", final: true, compute: 0 };
    else {
      if (this.audio.length / SR > this.maxWindow) this.slide();
      upd = await this.run(true);
    }
    // A session with enough text in one script sets the language later auto sessions lock to.
    if (this.autoLanguage) {
      const lang = sessionLanguage(upd.text);
      if (lang && count(upd.text, lang) >= 10) this.usual = lang;
    }
    this.reset();
    return upd;
  }
}
