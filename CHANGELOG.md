# Changelog

## 0.5.0 (2026-12-24)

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
