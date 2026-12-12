# Transcribe 2 dictation for Paseo

A [Paseo](https://paseo.sh) plugin that adds a microphone button to the composer. Speech is transcribed live on your own computer by [transcribe2-streaming](https://github.com/june-oh/transcribe2-streaming) (Cohere Transcribe 2, no fine-tuning), and each word is inserted into the prompt as soon as it is final.

## Requirements

- The Paseo daemon runs on the computer with the microphone.
- Python 3.11+ with the speech packages. A CUDA GPU is strongly recommended.

```bash
python -m venv t2env
t2env/bin/pip install transcribe2-streaming sounddevice   # Windows: t2env\Scripts\pip
```

Install a CUDA build of PyTorch first if pip picks a CPU build (see pytorch.org).

## Install

From GitHub:

```bash
paseo plugin add git:june-oh/paseo-transcribe2
```

Once the plugin is approved in the Paseo registry, `paseo plugin add june-oh/<slug>` works too.

Then open Settings → Plugins → Transcribe 2 dictation:

1. Enter the Python executable, for example `C:\t2env\Scripts\python.exe`, and press Check.
2. Choose the model, language and latency.
3. Press Download. This is the only step that downloads model files.
4. Use Try it to check the microphone.

## How it works

- `index.server.ts` keeps one Python worker (`worker/worker.py`) alive so the model loads once.
  They talk in JSON lines over stdin and stdout.
- The composer button opens a subscription. The worker records the microphone in 0.1 s blocks,
  and every newly committed piece of text is pushed to the app and inserted at the cursor.
- Pressing the button again sends `stop`. The worker decodes the rest of the utterance and
  sends the last words before the subscription closes.
- The worker always runs with `HF_HUB_OFFLINE=1`. Only the settings button downloads models.

`server/worker-source.ts` is generated from `worker/worker.py` by `npm run embed-worker`,
because Paseo bundles server code and cannot read files beside it.

## Development

```bash
npm install
npm run embed-worker
npm run typecheck
paseo plugin add /path/to/this/folder
paseo plugin logs transcribe2-dictation
```

## License

Apache-2.0
