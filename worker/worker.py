"""Speech worker for the Live Dictation Paseo plugin.

The plugin server starts this file once and keeps it running, so a model loads only once. It speaks
JSON lines: one command per line on stdin, one event per line on stdout.

Commands
  {"cmd": "status"}                 also reports loaded models, GPU memory and RAM
  {"cmd": "warm", "models": [...]}  load models in the background, in order
  {"cmd": "start", "id": str, "model": "nano"|"2b", "language": str, "latency": str,
   "idleStop": seconds of silence before the mic turns off, or null for never,
   "source": "mic"|"file", "path": str?}
  {"cmd": "stop", "id": str}      finish the utterance and send its last words
  {"cmd": "cancel", "id": str}    drop the session without decoding the rest
  {"cmd": "transcribe", "id": str, "path": WAV file, "model": str, "language": str}
                                  offline transcription for the speech server

Events
  {"type": "status", ...}
  {"type": "loading", "id"}, {"type": "started", "id", "model", "gpuBytes", "ramBytes"}
  {"type": "text", "id", "text": new committed text}
  {"type": "preview", "id", "text": gray guess past the committed text}
  {"type": "level", "id", "value": microphone loudness 0..1, twenty times a second}
  {"type": "notice", "id", "message"}
  {"type": "stopped", "id"}, {"type": "error", "id"?, "message"}
  {"type": "transcript", "id", "text", "language"?, "duration"} or {"type": "transcript", "id", "error"}

Run with --download MODEL to fetch a model into the Hugging Face cache. The plugin runs the worker
itself with HF_HUB_OFFLINE=1, so nothing downloads unless the user asked for it in settings.
"""
import json
import os
import queue
import sys
import threading
import time

SR = 16000
CHUNK = int(0.1 * SR)
LEVEL_STEP = SR // 20  # 50 ms of audio per waveform bar
_out_lock = threading.Lock()


def emit(event):
    line = json.dumps(event, ensure_ascii=False)
    with _out_lock:
        sys.stdout.write(line + "\n")
        sys.stdout.flush()


def model_cached(model):
    from huggingface_hub import snapshot_download
    from transcribe2_streaming.core import MODELS
    repo, rev = MODELS[model]
    try:
        snapshot_download(repo, revision=rev, local_files_only=True)
        return True
    except Exception:
        return False


def status():
    info = {"type": "status", "python": sys.version.split()[0], "executable": sys.executable}
    try:
        import torch
        import transcribe2_streaming  # noqa: F401
        info["package"] = True
        info["cuda"] = torch.cuda.is_available()
        info["gpu"] = torch.cuda.get_device_name(0) if info["cuda"] else None
    except Exception as exc:  # the package or torch is missing
        info["package"] = False
        info["message"] = f"{type(exc).__name__}: {exc}"
        return info
    try:
        import sounddevice as sd
        info["microphone"] = sd.query_devices(kind="input")["name"]
    except Exception as exc:
        info["microphone"] = None
        info["microphoneError"] = f"{type(exc).__name__}: {exc}"
    info["models"] = {m: model_cached(m) for m in ("nano", "2b")}
    return info


IDLE_STOP_S = 60  # default: a microphone left on stops itself after this much silence
PREVIEW_TOKENS = 12  # how far past the committed text the gray preview reads


def run_device():
    """"cuda" when a CUDA GPU is there and the user did not ask for the CPU, else "cpu"."""
    import torch
    if os.environ.get("LIVE_DICTATION_DEVICE") == "cpu" or not torch.cuda.is_available():
        return "cpu"
    return "cuda"


def preview_transcriber():
    """A StreamingTranscriber that also reads a few tokens past the stop point, shown as a gray preview.

    The preview is never committed: the next step decodes again from the committed text."""
    from transcribe2_streaming.core import StreamingTranscriber
    import torch

    class Previewing(StreamingTranscriber):
        preview = ()

        @torch.inference_mode()
        def _decode(self, enc, n_frames, max_new, use_stop):
            feed, cache, toks, frames, preview = self.prompt + self.committed, None, [], [], []
            stopped = False
            while True:
                if not stopped and len(toks) >= max(0, max_new):
                    if not use_stop:
                        break
                    stopped = True  # step budget used up: the rest is preview
                if stopped and len(preview) >= PREVIEW_TOKENS:
                    break
                out = self.model(encoder_outputs=enc, decoder_input_ids=torch.tensor([feed], device=self.device),
                                 cache=cache, use_cache=True, output_attentions=not stopped)
                cache = out.cache
                tok = int(out.logits[0, -1].argmax())
                if tok == self.eos:
                    break
                feed = [tok]
                if stopped:
                    preview.append(tok)
                    continue
                att = torch.stack([out.cross_attentions[l][0, h, -1].float() for l, h in self.heads]).mean(0)
                sink = self.sink_frames if att.shape[0] > self.sink_frames else att.shape[0] // 2
                most = int(att[sink:].argmax()) + sink
                if use_stop and n_frames - (most + 1) < self.thr_frames:
                    stopped = True  # not heard well enough to commit, but good enough to preview
                    preview.append(tok)
                    continue
                toks.append(tok)
                frames.append(most)
            self.preview = tuple(preview) if use_stop else ()
            return toks, frames

        def preview_text(self):
            if not self.preview:
                return ""
            base = self.text
            full = self._join(list(self.committed) + list(self.preview))
            return full[len(base):] if full.startswith(base) else ""

        def reset(self):
            super().reset()
            self.preview = ()

    return Previewing


def transcribe_file(asr, audio):
    """Offline transcription of a whole recording, cut at the quietest 100 ms near each 28 s mark.

    A piece with no speech is skipped, so silence does not come back as made-up words."""
    import numpy as np
    from transcribe2_streaming.core import REPLACEMENT_CHAR, TOKENS_PER_S
    longest, look, hop = 28 * SR, 8 * SR, SR // 10
    parts, start = [], 0
    try:
        while start < len(audio):
            end = min(len(audio), start + longest)
            if end < len(audio):
                frames = audio[end - look:end].reshape(-1, hop)
                end = end - look + int(np.argmin(np.square(frames).sum(1))) * hop + hop // 2
            piece = audio[start:end]
            start = end
            if asr._vad is not None:
                asr._vad.reset()
                if len(piece) < 0.2 * SR or not asr._vad.update(piece, len(piece)):
                    continue
            asr.committed = []
            enc, n = asr._encode(piece)
            toks, _ = asr._decode(enc, n, int(TOKENS_PER_S * len(piece) / SR) + 10, False)
            text = asr.proc.tokenizer.decode(toks, skip_special_tokens=True).rstrip(REPLACEMENT_CHAR).strip()
            if text:
                parts.append(text)
    finally:
        asr.reset()
    return " ".join(parts)


def read_wav(path):
    """Use the same upload decoder as transcribe2-serve when available."""
    try:
        from transcribe2_streaming.server import load_audio
    except ImportError:
        pass  # Older custom environments predate the transcription server.
    else:
        with open(path, "rb") as f:
            return load_audio(f.read(), os.path.basename(path))
    import librosa
    audio, _ = librosa.load(path, sr=SR, mono=True)
    return audio


def level(block):
    """Loudness of a block from 0 to 1 (-60 dBFS to -10 dBFS)."""
    import numpy as np
    rms = float(np.sqrt(np.mean(np.square(block)))) if len(block) else 0.0
    db = 20 * np.log10(rms + 1e-9)
    return round(min(1.0, max(0.0, (db + 60) / 50)), 3)


def silence_text(seconds):
    minutes = round(seconds / 60)
    return "a minute" if minutes <= 1 else f"{minutes} minutes"


class Session:
    def __init__(self, sid, asr, source, path, idle_stop=IDLE_STOP_S, usage=None):
        self.id, self.asr, self.source, self.path = sid, asr, source, path
        self.usage = usage or (lambda: {})
        self.idle_stop = idle_stop
        self.chunks = queue.Queue()
        self.stopping = threading.Event()   # finish: decode what is left
        self.cancelled = threading.Event()  # drop everything
        self.thread = threading.Thread(target=self.run, daemon=True)

    def capture_mic(self):
        import sounddevice as sd

        def on_audio(indata, frames, time_info, status_flags):
            block = indata[:, 0].copy()
            # Loudness leaves straight from the microphone, in 50 ms steps, so the waveform keeps
            # moving while the model is busy. Tying it to decoding made the bars stall whenever words came.
            for i in range(0, len(block), LEVEL_STEP):
                emit({"type": "level", "id": self.id, "value": level(block[i:i + LEVEL_STEP])})
            self.chunks.put(block)

        with sd.InputStream(samplerate=SR, channels=1, dtype="float32", blocksize=CHUNK, callback=on_audio):
            self.stopping.wait()
            if not self.cancelled.is_set():
                time.sleep(0.15)  # take the last block the driver is still holding

    def capture_file(self):
        import librosa
        audio, _ = librosa.load(self.path, sr=SR, mono=True)
        for i in range(0, len(audio), CHUNK):
            if self.stopping.is_set():
                return
            self.chunks.put(audio[i:i + CHUNK])
            time.sleep(CHUNK / SR)  # speaking speed

    def run(self):
        capture = self.capture_mic if self.source == "mic" else self.capture_file
        error = []

        def guarded():
            try:
                capture()
            except Exception as exc:
                error.append(exc)
            finally:
                self.chunks.put(None)

        capture_thread = threading.Thread(target=guarded, daemon=True)
        capture_thread.start()
        used = self.usage()
        emit({"type": "started", "id": self.id, "model": getattr(self.asr, "name", ""),
              "device": getattr(self.asr, "device", ""),
              "gpuBytes": used.get("gpuBytes"), "ramBytes": used.get("ramBytes")})
        shown_preview = ""
        last_sound = time.monotonic()
        try:
            while True:
                chunk = self.chunks.get()
                if chunk is None or self.cancelled.is_set():
                    break
                loudness = level(chunk)
                if self.source != "mic":
                    emit({"type": "level", "id": self.id, "value": loudness})
                if loudness > 0.25:
                    last_sound = time.monotonic()
                elif (self.source == "mic" and self.idle_stop is not None and not self.stopping.is_set()
                      and time.monotonic() - last_sound > self.idle_stop):
                    emit({"type": "notice", "id": self.id, "message": f"Stopped after {silence_text(self.idle_stop)} of silence."})
                    self.stopping.set()
                updates = self.asr.push(chunk)
                for u in updates:
                    if u.new_text:
                        emit({"type": "text", "id": self.id, "text": u.new_text})
                if updates:
                    preview = self.asr.preview_text()
                    if preview != shown_preview:
                        shown_preview = preview
                        emit({"type": "preview", "id": self.id, "text": preview})
            if error:
                raise error[0]
            if not self.cancelled.is_set():
                last = self.asr.finish()
                if last.new_text:
                    emit({"type": "text", "id": self.id, "text": last.new_text})
            if shown_preview:
                emit({"type": "preview", "id": self.id, "text": ""})
        except Exception as exc:
            emit({"type": "error", "id": self.id, "message": f"{type(exc).__name__}: {exc}"})
        finally:
            # However the loop ended, the microphone turns off before the plugin hears "stopped".
            self.cancelled.set()
            self.stopping.set()
            capture_thread.join(timeout=2)  # the input stream closes when capture returns
            self.asr.reset()
            emit({"type": "stopped", "id": self.id})


class Worker:
    def __init__(self):
        self.loaded = {}          # model -> transcriber, kept in GPU memory
        self.loading = {}         # model -> threading.Event set when its load ends
        self.queued = set()       # models a background loader will load
        self.lock = threading.Lock()
        self.session = None
        self.transcribing = False

    def load(self, model):
        """Load `model` once; concurrent callers wait for the same load."""
        with self.lock:
            if model in self.loaded:
                return self.loaded[model]
            done = self.loading.get(model)
            owner = done is None
            if owner:
                done = self.loading[model] = threading.Event()
        if not owner:
            done.wait()
            with self.lock:
                if model in self.loaded:
                    return self.loaded[model]
            raise RuntimeError(f"The {model} model failed to load.")
        try:
            device = run_device()
            # On a CPU one step costs about 0.7 to 0.9 s with Nano, so a 0.5 s step falls behind the
            # speaker. A 1.5 s step keeps up (measured real-time factor 0.3 to 0.5) at the same accuracy.
            asr = preview_transcriber()(model, language="ko", device=device, step=0.5 if device == "cuda" else 1.5)
            asr.name = model
            with self.lock:
                self.loaded[model] = asr
            emit({"type": "loaded", "model": model})
            return asr
        except Exception as exc:
            emit({"type": "error", "message": f"Loading {model} failed: {type(exc).__name__}: {exc}"})
            raise
        finally:
            with self.lock:
                self.loading.pop(model, None)
            done.set()

    def usage(self):
        """What this process holds right now: loaded models, GPU memory and RAM, in bytes."""
        info = {"loaded": sorted(self.loaded), "device": run_device() if self.loaded else None}
        try:
            import torch
            info["gpuBytes"] = torch.cuda.memory_reserved() if torch.cuda.is_available() else 0
        except Exception:
            info["gpuBytes"] = None
        try:
            import psutil
            info["ramBytes"] = psutil.Process().memory_info().rss
        except Exception:
            info["ramBytes"] = None
        return info

    def warm(self, models):
        """Load models in the background, in order, so the first one is ready soonest."""
        with self.lock:
            models = [m for m in models if m not in self.loaded and m not in self.queued]
            self.queued.update(models)
        if not models:
            return

        def run():
            for m in models:
                try:
                    if model_cached(m):
                        self.load(m)
                except Exception:
                    pass
                finally:
                    with self.lock:
                        self.queued.discard(m)
        threading.Thread(target=run, daemon=True).start()

    def configure(self, asr, language, latency):
        from transcribe2_streaming.core import FRAME_S, LATENCY
        import numpy as np
        if language in (None, "", "auto"):
            language = None  # the model detects the language
        asr.language = language
        probe = asr.proc.apply_transcription_request([np.zeros(SR, dtype=np.float32)], language=[language])
        asr.prompt = probe["decoder_input_ids"][0].tolist()
        asr.threshold = LATENCY[latency]
        asr.thr_frames = round(asr.threshold / FRAME_S)
        asr.reset()
        return asr

    def busy(self):
        return self.transcribing or (self.session is not None and self.session.thread.is_alive())

    def transcribe(self, msg):
        """Offline transcription of one WAV file for the speech server, while no dictation runs."""
        sid = msg["id"]
        model = msg.get("model", "nano")
        with self.lock:
            busy = self.busy()
            if not busy:
                self.transcribing = True
        if busy:
            emit({"type": "transcript", "id": sid, "error": "Dictation is running. Try again after it stops."})
            return
        try:
            if not model_cached(model):
                raise RuntimeError(f"The {model} model is not downloaded. Download it in the plugin settings.")
            audio = read_wav(msg["path"])
            asr = self.configure(self.load(model), msg.get("language", "auto"), "balanced")
            text = transcribe_file(asr, audio)
            if not text and asr.language is not None:
                # The fixed prompt returns nothing for some speech in another language (English
                # with Korean chosen), and Paseo always sends its one language.
                text = transcribe_file(self.configure(asr, "auto", "balanced"), audio)
            emit({"type": "transcript", "id": sid, "text": text, "duration": len(audio) / SR})
        except Exception as exc:
            emit({"type": "transcript", "id": sid, "error": f"{type(exc).__name__}: {exc}"})
        finally:
            self.transcribing = False

    def pick(self, sid, model):
        """The requested model if it is ready; Nano meanwhile if the requested one is still loading."""
        with self.lock:
            if model in self.loaded:
                return self.loaded[model]
            nano = self.loaded.get("nano")
        if model != "nano" and model_cached("nano"):
            # Nano loads in seconds; the bigger model keeps loading in the background for next time.
            if nano is None:
                emit({"type": "loading", "id": sid})
                nano = self.load("nano")
            self.warm([model])
            emit({"type": "notice", "id": sid, "message": f"{model.upper()} loading"})
            return nano
        emit({"type": "loading", "id": sid})
        return self.load(model)

    def handle(self, msg):
        cmd = msg.get("cmd")
        if cmd == "status":
            emit({**status(), **self.usage()})
        elif cmd == "warm":
            self.warm(msg.get("models", ["nano"]))
        elif cmd == "start":
            sid = msg["id"]
            if self.busy():
                emit({"type": "error", "id": sid, "message": "The speech server is transcribing a recording. Try again in a moment."
                      if self.transcribing else "Dictation is already running."})
                emit({"type": "stopped", "id": sid})
                return
            model = msg.get("model", "nano")
            if not model_cached(model):
                emit({"type": "error", "id": sid,
                      "message": f"The {model} model is not downloaded. Download it in the plugin settings."})
                emit({"type": "stopped", "id": sid})
                return
            try:
                asr = self.configure(self.pick(sid, model), msg.get("language", "auto"), msg.get("latency", "balanced"))
            except Exception as exc:
                emit({"type": "error", "id": sid, "message": f"{type(exc).__name__}: {exc}"})
                emit({"type": "stopped", "id": sid})
                return
            self.session = Session(sid, asr, msg.get("source", "mic"), msg.get("path"), msg.get("idleStop", IDLE_STOP_S), self.usage)
            self.session.thread.start()
        elif cmd == "transcribe":
            threading.Thread(target=self.transcribe, args=(msg,), daemon=True).start()
        elif cmd in ("stop", "cancel"):
            s = self.session
            if s is not None and s.id == msg.get("id"):
                if cmd == "cancel":
                    s.cancelled.set()
                s.stopping.set()
        else:
            emit({"type": "error", "message": f"Unknown command: {cmd}"})


def download(model):
    from huggingface_hub import snapshot_download
    from transcribe2_streaming.core import MODELS
    repo, rev = MODELS[model]
    snapshot_download(repo, revision=rev)
    print(json.dumps({"type": "downloaded", "model": model}), flush=True)


def stdin_lines():
    """Lines from stdin, UTF-8.

    On Windows, while one thread waits in a read on a pipe, GetFileType on that pipe blocks too, and
    the C runtime of every DLL loaded in another thread calls it. A model loading in the background
    froze until the next command arrived. So the worker never leaves a read pending: it asks the
    pipe how many bytes are waiting and reads only those.
    """
    if os.name != "nt":
        yield from sys.stdin
        return
    import ctypes
    import msvcrt
    from ctypes import wintypes
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.ReadFile.argtypes = [wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD,
                                  ctypes.POINTER(wintypes.DWORD), ctypes.c_void_p]
    kernel32.PeekNamedPipe.argtypes = [wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD,
                                       ctypes.c_void_p, ctypes.POINTER(wintypes.DWORD), ctypes.c_void_p]
    handle = msvcrt.get_osfhandle(sys.stdin.fileno())
    buf = ctypes.create_string_buffer(65536)
    avail, got = wintypes.DWORD(), wintypes.DWORD()
    pending = b""
    while True:
        if not kernel32.PeekNamedPipe(handle, None, 0, None, ctypes.byref(avail), None):
            break  # the plugin closed the pipe
        if not avail.value:
            time.sleep(0.03)
            continue
        if not kernel32.ReadFile(handle, buf, min(avail.value, len(buf)), ctypes.byref(got), None) or not got.value:
            break
        pending += buf.raw[:got.value]
        *lines, pending = pending.split(bytes([10]))
        for line in lines:
            yield line.decode("utf-8", "replace")
    if pending:
        yield pending.decode("utf-8", "replace")


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stdin.reconfigure(encoding="utf-8")
    if len(sys.argv) == 3 and sys.argv[1] == "--download":
        download(sys.argv[2])
        return
    worker = Worker()
    emit({"type": "ready"})
    for line in stdin_lines():
        line = line.strip()
        if not line:
            continue
        try:
            worker.handle(json.loads(line))
        except Exception as exc:
            emit({"type": "error", "message": f"{type(exc).__name__}: {exc}"})
    if worker.session is not None:
        worker.session.cancelled.set()
        worker.session.stopping.set()


if __name__ == "__main__":
    os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")
    main()
