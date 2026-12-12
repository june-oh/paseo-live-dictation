<p align="center"><img src="assets/icon.png" width="96" alt="Live Dictation icon: five sound bars and an orange text caret"></p>

<h1 align="center">Live Dictation for Paseo</h1>

<p align="center"><b>Talk to your agent. The words land in the prompt while you are still speaking.</b></p>

Live Dictation is a [Paseo](https://paseo.sh) plugin. Press its button in the composer and speak. Each word goes into the prompt as soon as it is final, so you can read along and stop when the prompt says what you meant. Recognition runs on your own GPU with [Cohere Transcribe 2](https://huggingface.co/CohereLabs/cohere-transcribe-2.0), made streaming by [transcribe2-streaming](https://github.com/june-oh/transcribe2-streaming). Audio never leaves your computer.

## Why not Paseo's built-in dictation

Paseo's built-in dictation shows only a waveform while you speak. You see the text after you finish.

Its local recognizer is Parakeet. The default model is English only, and the multilingual one covers 25 European languages. For Korean, Japanese, Chinese or Arabic, its local choice is whisper-base.

Live Dictation uses Transcribe 2 instead, which covers 14 languages including those four. On FLEURS with the 2B model, transcribe2-streaming measured 2.14% CER in Korean at 0.26 s delay and 7.02% WER in English at 0.69 s. Its settings were chosen on Korean and used unchanged for English. The [results page](https://june-oh.github.io/transcribe2-streaming/) has the method and the comparisons.

## What you see

- **The button.** A waveform icon in the composer toolbar, next to Paseo's own buttons. It is not a microphone, so you can tell it apart from built-in dictation. Press it to start. While it records, it turns into a red stop icon. Press it again to stop.
- **The listening row.** While the microphone is open, a red row above the composer shows a recording dot, a live waveform, the state (Starting, Listening, Finishing), the model in use and the memory it holds (for example `Nano · GPU 1.0 GB · RAM 0.9 GB`). The words themselves go into the prompt, not into this row.
- **The model chip.** Click the model name in that row to switch between **Nano · Fast** and **2B · Accurate**. The choice applies from the next dictation.
- **Sending stops it.** You can press stop and then send, or just send. Sending closes the microphone too, and drops any words that are not in the prompt yet. Press the button again for the next prompt.
- **Clicking elsewhere is safe.** If you click into the prompt or edit it while you speak, the next words still go where the dictation started, not to the cursor.

If Nano mishears you, switch to 2B. It makes fewer mistakes, especially when you mix languages, and needs about 5 GB of GPU memory.

## The first press, and freeing memory

The first press starts a Python worker and loads the model into GPU memory. On an RTX 4090 with an NVMe disk, Nano is ready about 7 s after the press, and 2B is ready about 6 s after that. A slower disk or GPU, or the first run after a reboot, can take 20 to 30 s. The listening row shows Starting until the model is ready. Later presses start at once, because the model stays loaded.

A loaded model holds memory even when you do not dictate. On that machine, Nano uses about 1.0 GB of GPU memory and 0.9 GB of RAM. Nano and 2B together use about 5.6 GB of GPU memory. Settings → Status shows what is loaded right now and how much memory it uses.

To give that memory back, the worker quits after **Free memory** time without dictation: 10 minutes by default, or 20 minutes, 1 hour, or never. The next press loads the model again and takes the first-press time.

Separately, the microphone closes by itself after a minute of silence, so a forgotten dictation does not keep recording.

## How it works

1. The first press starts one Python worker on the Paseo daemon's computer. Nano loads first, so you can talk right away. If you chose 2B, it loads in the background, and the next dictation uses it.
2. The worker records the microphone in 0.1 s blocks and feeds them to transcribe2-streaming. Every 0.5 s it decodes the audio so far. The worker commits a word only after the model has moved past it, so text in the prompt never changes.
3. The plugin sends each committed piece to the app. The first piece goes in at the cursor. Later pieces go right after the earlier ones, even if you moved the cursor.
4. Pressing the button again decodes the last words and inserts them before the microphone closes.

The worker runs with `HF_HUB_OFFLINE=1`. The plugin downloads model files only when you press Download in the settings.

## Requirements

- The Paseo daemon runs on the computer you speak to. The button records that computer's microphone, so it is hidden in the iOS and Android apps.
- Python 3.11 or newer with `transcribe2-streaming` and `sounddevice`. Use a CUDA GPU if you can.

```bash
python -m venv t2env
t2env/bin/pip install transcribe2-streaming sounddevice   # Windows: t2env\Scripts\pip
```

If pip installs a CPU build of PyTorch, install a CUDA build first (see pytorch.org).

## Install

```bash
paseo plugin add git:june-oh/paseo-live-dictation
```

Then open Settings → Plugins → Live Dictation:

1. Enter the Python executable, for example `C:\t2env\Scripts\python.exe`, and press Check.
2. Choose the model, language and latency. Language can stay on Detect automatically.
3. Press Download. Files come from Hugging Face (CohereLabs, Apache-2.0) at a pinned revision: about 0.9 GB for Nano and 4.3 GB for 2B.
4. Use Try it to check the microphone without touching a prompt.

## Settings

| Setting | Choices |
|---|---|
| Model | Nano · Fast, or 2B · Accurate |
| Language | Detect automatically, or one of English, Korean, Japanese, Chinese, Vietnamese, French, German, Spanish, Italian, Portuguese, Dutch, Polish, Greek, Arabic |
| Latency | Low (0.32 s), Balanced (0.64 s), Accurate (1.28 s): how long the model waits before it commits a word |
| Free memory | After 10 minutes unused (default), 20 minutes, 1 hour, or never |

## Limits

- One dictation at a time per daemon.
- The plugin cannot lock or gray out the prompt box while you dictate, because Paseo's plugin API has no such control. You can still type during dictation. The dictated words stay together where they started.
- Automatic language detection decides from the first words. If the first words come out in the wrong language, pick the language in the settings.
- The plugin uses only the microphone of the daemon's computer. A remote daemon records the remote machine.

## Development

```bash
npm install
npm run embed-worker   # writes server/worker-source.ts from worker/worker.py
npm run typecheck
paseo plugin add /path/to/this/folder
paseo plugin logs live-dictation
```

Paseo bundles the server code and cannot read files beside it. So the plugin embeds `worker/worker.py` as a string and writes it to a cache folder at run time.

## License

Apache-2.0
