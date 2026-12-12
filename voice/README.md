# Sentinel voice service

Runs on the laptop next to Ollama. Whisper turns speech into text and Piper turns answers into speech. Both run locally, and after the one time downloads in setup they work offline.

## Setup (Windows)

1. Install Python 3.11 or 3.12 from https://www.python.org/downloads/ and tick "Add python.exe to PATH".
2. Copy this `voice` folder to the laptop, for example `C:\Sentinel\voice`.
3. Open PowerShell as administrator in that folder and run:

   ```
   powershell -ExecutionPolicy Bypass -File .\setup.ps1
   ```

   This creates a Python environment, installs Whisper and Piper, downloads the British English voice and the Whisper model, and allows port 8765 from Tailscale only.
4. Start it with `.\start.ps1`, or run `.\install-autostart.ps1` once so it starts when you sign in.
5. On the NAS, set `VOICE_URL=http://<laptop Tailscale address>:8765` in `.env`, then run `docker compose up -d`.

Check: on your phone with Tailscale on, open `http://<laptop address>:8765/health`. It should show `"ok": true` and `"found": true` for the Piper voice.

## Settings

Set these as environment variables before starting, if you want to change them:

| Variable | Default | Notes |
| --- | --- | --- |
| `WHISPER_MODEL` | `small` | `base` is faster, `medium` is more accurate |
| `WHISPER_DEVICE` | `cpu` | `cuda` uses the graphics card, but competes with Ollama for its 6 GB |
| `WHISPER_LANGUAGE` | `en` | Blank to detect the language automatically |
| `PIPER_VOICE` | `voices/en_GB-alba-medium.onnx` | Any Piper voice from https://huggingface.co/rhasspy/piper-voices |
| `PORT` | `8765` | |

## Using the microphone in the app

Phones only allow the microphone on secure (HTTPS) pages. Run `tailscale serve --bg 8080` on the NAS once, then open Sentinel at the `https://` address it prints. The microphone button appears when voice is set up and the page is secure. Telegram voice notes work either way.
