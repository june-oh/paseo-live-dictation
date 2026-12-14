Live Dictation adds a button to the Paseo composer. While you speak, each word goes into the prompt as soon as it is final. Recognition runs on your own computer with Cohere Transcribe 2, which covers 14 languages. English and Korean are tested, and the model also covers Japanese, Chinese, Arabic and others.

## Why

Paseo's built-in dictation shows the text only after you stop talking, and in my use some words never reached the prompt. Here you see each word while you speak, so you can fix a mistake right away. Transcribe 2 also covers Korean, Japanese, Chinese and Arabic, where Paseo's local dictation offers only whisper-base.

## How it works

The button starts a speech worker on the daemon's computer. It records that computer's default microphone and runs the streaming method of [transcribe2-streaming](https://github.com/june-oh/transcribe2-streaming), which turns the offline Cohere Transcribe 2 model into a streaming recognizer. The built-in engine runs it with ONNX Runtime inside Paseo, so it needs no Python. The Python engine runs the original PyTorch package. The plugin never rewrites text it has inserted.

Audio stays on that computer. The plugin sends nothing to a speech service. The recognized text goes to the Paseo app you dictate from, which is another computer only if that app is connected to a remote daemon.

While it records, the toolbar button turns into a red stop icon. Above existing agent chats, a red row shows a waveform, the model and the memory it holds. Press stop to insert the last words, or send the message, which also closes the microphone.

## What it runs and stores

- Nothing is installed until you press Set up and download in the plugin settings. Everything goes into `~/.cache/paseo-live-dictation`, and the plugin deletes files only inside that folder.
- Built-in engine: the button downloads onnxruntime-node 1.31.1, onnxruntime-common 1.31.1 and @picovoice/pvrecorder-node 1.2.9 from registry.npmjs.org, about 115 MB. Each tarball must match its npm integrity hash, and no install scripts run. ONNX Runtime ships files for every operating system, so the plugin keeps only this computer's, about 75 MB on disk. The worker runs with Paseo's own executable. Model files come from one pinned Hugging Face revision of june-oh/transcribe2-onnx, and every file must match the SHA-256 listed in the plugin.
- Python engine: it runs the Python executable in the settings, with a worker script it writes to `~/.cache/paseo-live-dictation/worker.py`. Set up uses uv from your PATH, or downloads uv 0.11.17 from GitHub (astral-sh/uv) and checks its SHA-256. uv downloads Python 3.12 if needed, then installs PyTorch, transcribe2-streaming and sounddevice from PyPI and the PyTorch index. Every package has an exact version and SHA-256 hash.
- It records the default microphone of the computer where the Paseo daemon runs.
- The worker runs offline. Model files download only from the settings button.

## Setup

- Run the Paseo daemon on the computer you speak to. The button records that computer's microphone, so it is hidden in the iOS and Android apps.
- In the plugin settings, press Set up and download under Speech model. One press installs the built-in engine (about 115 MB, no Python needed) and downloads the model.
- On Windows, the built-in engine uses any GPU through DirectML. On Linux and on Macs with Apple silicon, or with Run on set to CPU, Nano runs on the CPU. Intel Macs need the Python engine. Words then come a phrase at a time, about 1 to 1.5 s later, with the same accuracy.
- With the built-in engine, Nano is about 1.0 GB on a GPU and 2.1 GB on a CPU, and 2B is about 4.5 GB and needs a GPU. So far only Windows is tested.
- The Python engine is the other choice, for NVIDIA GPUs or your own environment. Choose it under Engine and press Set up, then Download. Its Set up takes about a minute and downloads about 3 GB with an NVIDIA GPU. On Linux it needs the PortAudio library. Its model files come from Hugging Face (CohereLabs, Apache-2.0) at a pinned revision: about 0.9 GB for Nano and 4.3 GB for 2B.

## Settings

- Engine: Built-in (ONNX Runtime, no Python) or Python (PyTorch). Both type the same words.
- Model: Nano is faster. 2B is more accurate, especially with mixed languages, and needs about 5 GB of GPU memory. You can also switch from the model name in the listening row above the composer.
- Language: Detect automatically, or one of the 14 languages the model supports (English, Korean, Japanese, Chinese, Vietnamese, French, German, Spanish, Italian, Portuguese, Dutch, Polish, Greek and Arabic).
- Latency: Low shows words sooner. Accurate waits longer and makes fewer errors.
- Run on: Auto uses the GPU when there is one. CPU keeps the GPU free. Use Nano on a CPU, because 2B falls behind there.
- Free memory: the worker quits and frees the model's memory after 10 minutes without dictation. You can choose 20 minutes, 1 hour or never. Status shows what is loaded and how much memory it uses.
- Try it: speak into the microphone and see the transcript in settings, without touching a prompt.

## Limits

- One dictation runs at a time on a daemon.
- The first press loads the model. Nano takes about 7 s on an RTX 4090 and longer on slower machines. The same wait comes back after the worker frees its memory.
- The microphone closes by itself after a minute of silence.
- Plugins cannot lock the prompt box. You can type while dictating, and the dictated words stay where they started.
- The plugin uses only the microphone of the daemon's computer. A remote daemon records the remote machine.

## What comes next

Nano is small: about 0.9 GB to download and about 1 GB of memory once loaded. I plan to open a pull request to Paseo so that its own dictation, including the iOS and Android apps, can use it.

## Feedback

For a bug or a feature you need, open an issue at https://github.com/june-oh/paseo-live-dictation/issues.
