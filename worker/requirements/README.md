# Hashed requirement locks

The Set up button installs one of these files with `uv pip sync --require-hashes`, so every package
has an exact version and SHA-256 hash.

| File | Used on | PyTorch build |
|---|---|---|
| windows-cuda.txt | Windows x64 with an NVIDIA GPU | CUDA 12.8 |
| windows-cpu.txt | Windows x64 without one | CPU |
| linux-cuda.txt | Linux x64 with an NVIDIA GPU | CUDA 12.8 |
| linux-cpu.txt | Linux x64 without one | CPU |
| macos.txt | macOS on Apple silicon | CPU |

Regenerate them from `requirements.in` with uv, then run `npm run embed-worker`:

```
uv pip compile requirements.in --python-version 3.12 --python-platform x86_64-pc-windows-msvc --torch-backend cu128 --generate-hashes --no-header --no-annotate -o windows-cuda.txt
```

Change `--python-platform` and `--torch-backend` for the other files (`x86_64-unknown-linux-gnu`, `aarch64-apple-darwin`; `cpu`).
