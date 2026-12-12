Transcribe 2 dictation adds a microphone button to the Paseo composer. While you speak, words appear in the prompt as soon as they are final, using Cohere Transcribe 2 running on your own computer.

## How it works

The button starts a Python process on the daemon's computer. It records that computer's default microphone and runs [transcribe2-streaming](https://github.com/june-oh/transcribe2-streaming), which turns the offline Cohere Transcribe 2 model into a streaming recognizer. Text that has been inserted is never rewritten. When you press the button again, the last words are decoded and inserted before it stops.

Audio and text stay on that computer. Nothing is sent to a speech service.

## Setup

- Run the Paseo daemon on the computer you speak to. The button records that computer's microphone, so it is hidden in the iOS and Android apps.
- Install Python 3.11 or newer with `transcribe2-streaming` and `sounddevice`. The README has the commands. A CUDA GPU is strongly recommended; on a CPU, use the Nano model.
- In the plugin settings, enter the path to that Python executable and press Check.
- Download a model with the settings button. Nothing is downloaded until you press it. Files come from Hugging Face (CohereLabs, Apache-2.0) at a pinned revision: about 0.9 GB for Nano and 4.3 GB for 2B.

## Settings

- Model: Nano is faster; 2B is more accurate and needs a GPU.
- Language: Detect automatically, or one of the 14 languages the model supports (English, Korean, Japanese, Chinese, Vietnamese, French, German, Spanish, Italian, Portuguese, Dutch, Polish, Greek and Arabic).
- Latency: Low shows words sooner; Accurate waits longer and makes fewer errors.
- Try it: speak into the microphone and see the transcript in settings, without touching a prompt.

## Limits

- One dictation runs at a time on a daemon.
- The first press after a restart loads the model, which takes a few seconds.
- Only the daemon computer's microphone is used. Remote daemons record the remote machine.
