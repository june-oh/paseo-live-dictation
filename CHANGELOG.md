# Changelog

## 0.6.0 (2026-12-24)

- Dictate into the message boxes of other plugins on desktop: Progress, Generative UI, Side Chat, Bots, Doc Viewer, Design Canvas, Annotations and Workboard. Turn each one on in settings. They are off by default. A small button then appears at the corner of the field you click into.
- Let other plugins add support themselves. One prop on a text field is enough. See [docs/for-plugins.md](docs/for-plugins.md).
- Mira always works and needs no switch. It has its own microphone button.
- Stop dictation when the text in a plugin's field is sent or the field closes.

## 0.5.0 (not released on its own)

- Let other plugins dictate into their own fields on desktop. Mira uses this for its side question box.

## 0.4.0 (2026-12-21)

- Follow the Paseo interface language in settings and dictation controls. The plugin listing and settings now cover English, Korean, Japanese and Simplified Chinese.
- Show phone setup, the configured base URL and a recording retention notice in mobile settings. Use Paseo’s own microphone on iOS and Android. Text appears after recording stops. Live desktop dictation still uses the host microphone.
- Accept compressed recordings such as M4A, WebM, AAC and AMR through the optional local speech server. The built-in engine reads standard PCM WAV directly and uses FFmpeg from PATH for conversion. The plugin never installs FFmpeg.
- Support an optional Windows companion bridge to reuse an ONNX worker. Releasing one client leaves the other active. Standalone operation remains the default.
- Pin transcribe2-streaming 0.2.1 for new Python setups and use its server decoder for uploaded recordings.

## 0.3.0 (2026-12-20)

- Add the optional loopback OpenAI-compatible speech server and separate opt-in recording logs.
- Add the desktop shortcut and dictation into question cards.
