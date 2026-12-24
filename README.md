<p align="center"><img src="assets/icon.png" width="96" alt="Live Dictation icon: five sound bars and an orange text caret"></p>

<h1 align="center">Live Dictation for Paseo</h1>

<p align="center"><b>See your prompt as you speak.</b><br>Talk to your agent, and the words land in the prompt while you are still talking.</p>

<p align="center">
  <a href="https://github.com/june-oh/paseo-live-dictation/releases"><img alt="Release" src="https://img.shields.io/github/v/release/june-oh/paseo-live-dictation"></a>
  <a href="https://paseo.sh/plugins/june-oh/live-dictation"><img alt="Paseo 0.20.2 or newer" src="https://img.shields.io/badge/paseo-%E2%89%A50.20.2-orange"></a>
  <a href="https://github.com/june-oh/paseo-live-dictation/blob/main/LICENSE"><img alt="License: Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-green"></a>
  <a href="https://github.com/sponsors/june-oh"><img alt="Sponsor" src="https://img.shields.io/badge/sponsor-%E2%99%A5-ea4aaa?logo=githubsponsors&logoColor=white"></a>
</p>

<p align="center"><img src="assets/screenshot.png" width="760" alt="Paseo composer with Live Dictation listening: a red listening row above the prompt and dictated words already in it"></p>

Live Dictation is a [Paseo](https://paseo.sh) plugin, listed on the [Paseo plugin page](https://paseo.sh/plugins/june-oh/live-dictation). It does speech recognition (ASR) for voice prompts. Press its button in the composer and speak. Each word goes into the prompt as soon as it is final, so you can read along and send when the prompt says what you meant.

- **Words appear while you speak.** Paseo's built-in dictation shows only a waveform until you finish.
- **Runs on your own computer.** A GPU is fastest, and a CPU works too. [Cohere Transcribe 2](https://huggingface.co/CohereLabs/cohere-transcribe-2.0), made streaming by [transcribe2-streaming](https://github.com/june-oh/transcribe2-streaming). Audio never leaves your computer.
- **English, Korean and 12 more languages, detected automatically.** English and Korean are tested. The model also covers Japanese, Chinese, Arabic, Vietnamese and eight European languages.
- **Works in other plugins too.** On desktop, dictate into [Mira](https://github.com/june-oh/paseo-mira), Progress, Side Chat, Bots and [five more](#what-you-see). A plugin author can [add support with one prop](docs/for-plugins.md).
- **Your words stay in place.** Click elsewhere or edit the prompt while you talk, and the next words still follow the earlier ones.

[iPhone and Android](#iphone-and-android) · [한국어](OVERVIEW.ko.md) · [日本語](OVERVIEW.ja.md) · [简体中文](OVERVIEW.zh-CN.md)

## Windows worker sharing

The built-in engine runs on its own by default. On Windows, a separately installed companion can register an absolute local path to a trusted Node bridge in the plugin cache file `bridge.path`. The `LIVE_DICTATION_BRIDGE` environment variable takes precedence. The bridge runs as the current user. Only use a bridge you trust. This plugin does not download it.

With the companion connected, both apps can reuse one model worker. One dictation runs at a time. An idle client releases its connection without stopping the other app. Without the companion, leave the path unset. CPU and GPU workers stay separate.

See the [changelog](CHANGELOG.md) for release notes.

## Install

1. Add the plugin:

   ```bash
   paseo plugin add git:june-oh/paseo-live-dictation
   ```

   This copies only the plugin's own code. Nothing large downloads yet.
2. Open Settings → Plugins → Live Dictation and press **Set up and download** under Speech model. One press does two things:
   - It downloads ONNX Runtime and a microphone library from npm, about 115 MB. It then deletes the ONNX Runtime files for other operating systems, which leaves about 75 MB on disk.
   - It downloads the Nano model from Hugging Face: about 1.0 GB on a GPU, or 2.1 GB on a CPU.
3. Press the waveform button in the composer and speak.

The built-in engine needs no Python. Every file goes into the plugin's own folder, `~/.cache/paseo-live-dictation`, and every download is pinned and checked against a hash. The plugin deletes files only inside that folder.

On Windows, the built-in engine uses any GPU through DirectML. On Linux and on Macs with Apple silicon it runs Nano on the CPU. ONNX Runtime has no build for Intel Macs, so use the Python engine there. So far only Windows is tested.

To remove everything, run `paseo plugin remove live-dictation`, then delete `~/.cache/paseo-live-dictation` (engine and model files) and `~/.paseo/plugin-settings/live-dictation` (settings). The Python engine also keeps its model files in the Hugging Face cache.

<details>
<summary>Use the Python engine instead</summary>

The Python engine runs PyTorch, which is fastest with an NVIDIA GPU, and also runs 2B on Linux. Choose **Python** under Engine and press **Set up**. The plugin creates a Python environment in `~/.cache/paseo-live-dictation/env` and installs PyTorch, transcribe2-streaming and sounddevice. It takes about a minute on a fast connection and downloads about 3 GB with an NVIDIA GPU. Then press Download: Nano is about 0.9 GB. On Linux, sounddevice needs the system PortAudio library (for example `libportaudio2` on Ubuntu).

To use your own environment, you need Python 3.11 or newer:

```bash
python -m venv t2env
t2env/bin/pip install transcribe2-streaming sounddevice   # Windows: t2env\Scripts\pip
```

Enter the Python executable in the settings, for example `C:\t2env\Scripts\python.exe`, and press Check. If pip installs a CPU build of PyTorch, install a CUDA build first (see pytorch.org).

</details>

If Nano mishears you, switch to 2B · Accurate. It makes fewer mistakes, especially when you mix languages, and needs about 5 GB of GPU memory.

---

## Details

### Why not Paseo's built-in dictation

I wrote this plugin because Paseo's built-in dictation did not work well for me. Some of what I said never reached the prompt, and I could not check the words until I stopped talking. Live Dictation puts each word in the prompt as soon as it is final, so you can catch a mistake while you are still speaking.

Paseo's built-in dictation shows only a waveform while you speak. You see the text after you finish.

Its local recognizer is Parakeet. The default model is English only, and the multilingual one covers 25 European languages. For Korean, Japanese, Chinese or Arabic, its local choice is whisper-base.

Live Dictation uses Transcribe 2 instead, which covers 14 languages including those four. On FLEURS with the 2B model, transcribe2-streaming measured 2.14% CER in Korean at 0.26 s delay and 7.02% WER in English at 0.69 s. Its settings were chosen on Korean and used unchanged for English. The [results page](https://june-oh.github.io/transcribe2-streaming/) has the method and the comparisons.

## iPhone and Android

Use Paseo’s microphone button on your phone. The plugin button records the computer’s microphone, so it stays hidden on phones. Your words appear after you stop recording.

1. Download Nano or 2B in Live Dictation settings and turn on **Speech server**.
2. In Paseo’s Voice settings, choose **OpenAI** for dictation. Set the base URL to `http://127.0.0.1:8791/v1`. If you changed the port, copy the URL shown in the plugin settings.
3. Enter `local` as the API key and `nano` or `2b` as the model.

OpenAI refers to the API format. With this URL, the connected computer transcribes the audio locally. You do not need an OpenAI account or paid key. Keep the server on loopback. The built-in engine reads WAV directly and uses FFmpeg on the host for compressed audio. The interface follows Paseo’s language. You can choose the spoken language separately.

## 한국어

Live Dictation은 컴퓨터 마이크에 대고 말하는 동안 Paseo 입력창에 글을 입력합니다. Cohere Transcribe 2로 실시간 받아쓰기가 가능하도록 스트리밍 방식을 직접 구현했습니다.

### iPhone과 Android에서 쓰는 법

휴대폰에서는 Paseo 입력창의 기본 마이크 버튼을 누르세요. 녹음을 멈추면 연결된 컴퓨터에서 음성을 인식하고 입력창에 글이 나타납니다. 플러그인의 실시간 받아쓰기 버튼은 컴퓨터 마이크를 사용하므로 휴대폰에서는 보이지 않습니다.

1. 연결한 컴퓨터에서 Live Dictation 설정을 열고 Nano나 2B를 내려받은 뒤 음성 서버를 켜세요.
2. Paseo 음성 설정에서 받아쓰기 제공자로 OpenAI를 선택하세요. 기본 URL은 `http://127.0.0.1:8791/v1`입니다. 포트를 바꿨다면 설정에 표시된 주소를 쓰세요.
3. API 키에는 `local`을 입력하고 모델에는 `nano` 또는 `2b`를 입력하세요.

여기서 OpenAI는 API 형식을 가리킵니다. 위 주소를 쓰면 녹음은 연결한 컴퓨터에서 처리하며 OpenAI 계정이나 유료 키가 필요 없습니다. 음성 서버에는 같은 컴퓨터에서만 접속할 수 있습니다.

일반 PCM WAV는 그대로 인식합니다. M4A, AAC, MP3, Ogg, WebM, 3GP, AMR, FLAC 등은 연결한 컴퓨터에 FFmpeg가 필요합니다. 화면 언어는 Paseo 설정을 따릅니다. 받아쓰기 언어는 따로 선택할 수 있습니다.

### 다른 플러그인에서 쓰는 법

컴퓨터에서는 Progress, Generative UI, Side Chat, Bots, Doc Viewer, Design Canvas, Annotations, Workboard의 입력칸에도 받아쓸 수 있습니다. 설정의 다른 플러그인에서 쓰는 것만 켜세요. 입력칸을 누르면 모서리에 작은 버튼이 나타납니다. Mira는 자체 버튼이 있어 항상 됩니다.

### What you see

<p align="center"><img src="assets/demo.gif" width="760" alt="Dictated English words appearing in the Paseo prompt one phrase at a time"></p>

- **Keyboard shortcut.** Press `Ctrl+Alt+D` on Windows or Linux, or `Cmd+Option+D` on macOS, to start or stop dictation. To dictate an answer to an agent, click the text field in the question card first. Otherwise, text goes into the composer.
- **The button.** A waveform icon in the composer toolbar, next to Paseo's own buttons. It is not a microphone, so you can tell it apart from built-in dictation. Press it to start. While it records, it turns into a red stop icon. Press it again to stop.
- **The listening row.** While the microphone is open, a red row appears above the composer. It shows a recording dot, a live waveform and the state (Starting, Listening, Finishing). It also shows the model in use and the memory it holds, for example `Nano · GPU 1.0 GB · RAM 0.9 GB`. The words themselves go into the prompt, not into this row.
- **Other plugins.** Live Dictation can also write into the message boxes of Progress, Generative UI, Side Chat, Bots, Doc Viewer, Design Canvas, Annotations and Workboard. Turn on the ones you use under **Other plugins** in settings. Click into a field, and a small button appears at its corner. [Mira](https://github.com/june-oh/paseo-mira) has its own button and always works. This is for the desktop app.
- **The model chip.** Click the model name in that row to switch between **Nano · Fast** and **2B · Accurate**. The choice applies from the next dictation.
- **Stop or send.** Press Stop to insert the last words and close the microphone. Sending the message also closes it, but drops words that are not in the prompt yet.

### Speed on a GPU and on a CPU

Nano on an RTX 4090, and the same model on that machine's CPU, dictating one 11 s English sentence:

| | First words | Last word | How the text arrives |
|---|---|---|---|
| GPU, Nano | 3.4 s | 10.5 s | a word or two every 0.5 s |
| CPU, Nano | 3.8 s | 11.9 s | a phrase every 1.5 s, about 1 to 1.5 s behind the GPU |
| CPU, 2B | 6.0 s | 23.7 s | falls further behind the longer you speak |

All three typed the same sentence. On 20 Korean and 20 English FLEURS sentences, Nano scored the same on both: 5.5% CER in Korean, and 7.7% WER in English on the GPU against 7.2% on the CPU.

On the CPU, one decoding step takes 0.7 to 0.9 s, longer than the GPU's 0.5 s step. So the worker decodes every 1.5 s there, which keeps up with speech. A Mac would also run on the CPU, because the plugin does not use Apple's GPU (MPS) yet. Nobody has tested the plugin on a Mac so far. A CPU slower than this desktop's can fall behind.

On the GPU, the built-in engine takes about 0.18 s per step with 2B and 0.10 s with Nano (RTX 4090, FLEURS Korean dev, median), so both keep up with speech.

Use Nano on a CPU. Set **Run on** to CPU to keep a small GPU free.

### The first press, and freeing memory

The first press starts the speech worker and loads the model into GPU memory. With the Python engine on an RTX 4090 and an NVMe disk, Nano is ready about 7 s after the press, and 2B about 6 s after that. A slower disk or GPU, or the first run after a reboot, takes longer. The built-in engine loads Nano in about 3 s. The listening row shows Starting until the model is ready. Later presses start at once, because the model stays loaded.

A loaded model holds memory even when you do not dictate. On that machine, Nano uses about 1.0 GB of GPU memory and 0.9 GB of RAM. Nano and 2B together use about 5.6 GB of GPU memory. Settings → Status shows what is loaded now.

To give that memory back, the worker quits after the **Free memory** time without dictation: 10 minutes by default, or 20 minutes, 1 hour, or never. The next press loads the model again.

The microphone also closes by itself after a minute of silence, so a forgotten dictation does not keep recording.

### How it works

1. The first press starts one speech worker on the Paseo daemon's computer. Nano loads first, so you can talk right away. If you chose 2B, it loads in the background, and the next dictation uses it.
2. The worker records the microphone in 0.1 s blocks and feeds them to transcribe2-streaming. Every 0.5 s it decodes the audio so far. The worker commits a word only after the model has moved past it, so text in the prompt never changes.
3. The plugin sends each committed piece to the app. The first piece goes in at the cursor. Later pieces go right after the earlier ones, even if you moved the cursor.
4. Stop decodes the last words and inserts them before the microphone closes.

### The built-in engine

The built-in engine runs the same streaming method as transcribe2-streaming, ported to JavaScript, with ONNX Runtime inside Paseo's own runtime. It needs no Python. The model files are Cohere Transcribe 2 exported to ONNX: half precision (fp16) for DirectML on Windows GPUs, full precision (fp32) for CPUs. The decoder keeps a key-value cache, so each new word costs one small step.

On the first 40 FLEURS dev clips per language, the ONNX export scored like PyTorch:

| | Korean CER | English WER |
|---|---|---|
| Nano, PyTorch (CUDA) | 7.02% | 5.56% |
| Nano, built-in (DirectML) | 7.07% | 5.43% |
| 2B, PyTorch (CUDA) | 6.47% | 3.70% |
| 2B, built-in (DirectML) | 6.47% | 3.83% |

DirectML is slower than CUDA. On an RTX 4090, Nano decoded 498 s of Korean speech in 242 s, about twice as fast as speech. 2B took 469 s, close to the speed of speech, so its words can come a little later. With an NVIDIA GPU, the Python engine is faster for 2B. The tables in [Speed on a GPU and on a CPU](#speed-on-a-gpu-and-on-a-cpu) were measured with the Python engine.

### Settings

| Setting | Choices |
|---|---|
| Engine | Built-in (ONNX Runtime, no Python), or Python (PyTorch) |
| Model | Nano · Fast, or 2B · Accurate (2B needs a GPU with the built-in engine) |
| Language | Detect automatically, or one of English, Korean, Japanese, Chinese, Vietnamese, French, German, Spanish, Italian, Portuguese, Dutch, Polish, Greek, Arabic |
| Latency | Low (0.32 s), Balanced (0.64 s), Accurate (1.28 s): how long the model waits before it commits a word |
| Run on | Auto (the GPU when there is one: DirectML on Windows for the built-in engine, CUDA for Python), or CPU |
| Free memory | After 10 minutes unused (default), 20 minutes, 1 hour, or never |
| Other plugins | A switch for each supported plugin, off by default, and one for plugins that mark their own fields, on by default |
| Speech server | Off (default), or On: an OpenAI-compatible endpoint on 127.0.0.1, port 8791 by default |

Settings also has **Try it**, which checks the microphone without touching a prompt.

### Speech server

With **Speech server** on, the plugin answers `POST http://127.0.0.1:8791/v1/audio/transcriptions` in the format of the OpenAI transcription API. It decodes each recording offline with the model and language from the settings. The `model` field can name `nano` or `2b` for one request.

See [iPhone and Android](#iphone-and-android) to connect Paseo’s built-in microphone.

- It listens on 127.0.0.1 only. Requests from web pages are refused, and requests need an Authorization header (any key).
- Each request adds one line to the daemon log: model, audio length and time taken, never the text. With **Log transcripts** on, the text also goes to `~/.cache/paseo-live-dictation/speech-server.log`, one JSON line per request, and the received audio to `speech-server-audio` next to it (the newest 200 files).
- The built-in engine reads WAV directly and converts compressed recordings with FFmpeg from PATH. The Python engine also reads mp3 and other formats.
- While a dictation runs here, it answers 503. Recordings are decoded one at a time.
- To run the same endpoint on another computer, such as a GPU server, use `transcribe2-serve` from the [transcribe2-streaming](https://github.com/june-oh/transcribe2-streaming#openai-compatible-server) package.

### What the plugin runs and stores

- Nothing installs until you press **Set up and download** (built-in engine) or **Set up** (Python engine), and only what the chosen engine needs.
- Built-in engine: the button downloads three pinned npm packages from registry.npmjs.org: onnxruntime-node 1.31.1 and onnxruntime-common 1.31.1 (MIT), and @picovoice/pvrecorder-node 1.2.9 (Apache-2.0) for the microphone. Each tarball must match its npm integrity hash. No install scripts run. They go into `~/.cache/paseo-live-dictation/node`. onnxruntime-node ships native files for every operating system, so the plugin then deletes all but the ones for this computer, inside that folder only. The worker runs with Paseo's own executable (`ELECTRON_RUN_AS_NODE=1`). The same press then fetches the ONNX model files from one pinned Hugging Face revision of [june-oh/transcribe2-onnx](https://huggingface.co/june-oh/transcribe2-onnx). Every file must match the size and SHA-256 in [`worker/onnx/models.json`](worker/onnx/models.json).
- Python engine: Set up uses `uv` from your PATH. Without one, it downloads uv 0.11.17 from GitHub (astral-sh/uv) and checks its SHA-256. uv then downloads Python 3.12 if needed and installs one hashed package lock from [`worker/requirements`](worker/requirements) with `--require-hashes`: a CUDA 12.8 build of PyTorch when `nvidia-smi` finds a GPU, a CPU build otherwise. Everything goes into `~/.cache/paseo-live-dictation`.
- If a download stops, files that already passed their check are kept, and the next press checks them again before using them. Setup and downloads run one at a time.
- Only the environment that Set up creates is hash-locked. A Python environment you set up yourself uses whatever transcribe2-streaming version it has, and that version decides the model revision.
- The Python engine runs the Python executable in the settings, with a worker script it writes to `~/.cache/paseo-live-dictation/worker.py`.
- It records the default microphone of the computer where the Paseo daemon runs. Any Paseo app connected to that daemon can start it, the same apps that can already run agents there.
- The Python worker runs with `HF_HUB_OFFLINE=1`. With either engine, model files download only when you press the download button. The Python engine fetches them from Hugging Face (CohereLabs, Apache-2.0) at a pinned revision, into the Hugging Face cache.
- The speech server, when you turn it on, listens on 127.0.0.1 and writes each uploaded recording to `~/.cache/paseo-live-dictation` only while it decodes it.
- It sends nothing to a speech service. The recognized text goes to the Paseo app you dictate from, which is another computer only if that app is connected to a remote daemon.

### Limits

- One dictation at a time per daemon.
- The plugin cannot lock or gray out the prompt box while you dictate, because Paseo's plugin API has no such control. You can still type during dictation. The dictated words stay together where they started.
- Automatic language detection decides from the first words. If they come out in the wrong language, pick the language in the settings.
- The listening row appears above existing agent chats. In a new-agent draft, Paseo shows no plugin row, so only the red button shows that it records.
- The desktop plugin button uses the daemon computer’s microphone. A remote daemon records the remote machine, so the button is hidden in the iOS and Android apps.

### For plugin authors

Add one prop to a text field, and people can dictate into it:

```tsx
<TextInput {...({ dataSet: { liveDictation: "on" } } as object)} />
```

You can also start dictation from your own button. [docs/for-plugins.md](docs/for-plugins.md) describes both ways.

### Development

```bash
npm install
npm run embed-worker   # writes server/worker-source.ts from worker/
npm run typecheck
paseo plugin add /path/to/this/folder
paseo plugin logs live-dictation
```

Paseo bundles the server code and cannot read files beside it. So the plugin embeds `worker/worker.py`, the built-in engine in `worker/onnx/` and the package locks as strings, and writes them to a cache folder at run time.

## Feedback

For a bug or a feature you need, open an issue at https://github.com/june-oh/paseo-live-dictation/issues.

If the plugin helps you, you can support its work through [GitHub Sponsors](https://github.com/sponsors/june-oh).

## License

Apache-2.0
