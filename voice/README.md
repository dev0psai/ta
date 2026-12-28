# voice

Local speech-to-text for tim-agent: ffmpeg records the microphone, whisper.cpp transcribes it.
No cloud API, works offline.

| File | What |
|---|---|
| `ta-dictate.sh` | recorder for macOS / Linux (ffmpeg + whisper.cpp) |
| `ta-dictate.cmd` + `clean.ps1` | the same for Windows (ffmpeg dshow + whisper.cpp; `clean.ps1` tidies the transcript) |
| `voice-input.ts` | pi extension: push-to-talk dictation into the editor (`/dictate`, `/voice-*`, key chords) |

Used by the voice plugin (`/plugins on voice-input.ts`) and by the `transcribe_audio` tool.

Which recorder runs: `PI_DICTATE_BIN` if set, else pi's `~/.pi/agent/bin/pi-dictate.sh` / `.cmd`
when pi is set up on the machine, else the bundled `ta-dictate.*` here. The settings keep pi's
names, so one setup serves both: `PI_DICTATE_MODEL` (ggml model path, default
`~/.cache/whisper/ggml-large-v3-turbo-q5_0.bin`), `PI_DICTATE_LANG` (`auto` or e.g. `en`),
`PI_DICTATE_PROMPT` (vocabulary hint), `PI_DICTATE_DEVICE` / `PI_DICTATE_MIC` (input device).

Needs `ffmpeg` and whisper.cpp (`whisper-cli`) on PATH, and a ggml model:

```bash
brew install ffmpeg whisper-cpp
mkdir -p ~/.cache/whisper
curl -L -o ~/.cache/whisper/ggml-large-v3-turbo-q5_0.bin \
  https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin
voice/ta-dictate.sh doctor    # checks microphone, whisper and model
```
