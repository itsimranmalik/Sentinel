"""Sentinel voice service. Runs on the laptop, next to Ollama.

POST /stt  (multipart field "file")  -> {"text": "..."}     Whisper (faster-whisper)
POST /tts  {"text": "..."}           -> audio/wav            Piper
GET  /health

Everything runs locally. Models are downloaded once during setup, then it works offline.
"""
import io
import os
import tempfile
import threading
import wave

from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.responses import Response
from pydantic import BaseModel

WHISPER_MODEL = os.environ.get("WHISPER_MODEL", "small")
# "cpu" keeps the GPU free for Ollama on a 6 GB card. Use "cuda" if you have spare video memory.
WHISPER_DEVICE = os.environ.get("WHISPER_DEVICE", "cpu")
WHISPER_COMPUTE = os.environ.get("WHISPER_COMPUTE", "int8")
WHISPER_LANGUAGE = os.environ.get("WHISPER_LANGUAGE", "en") or None
PIPER_VOICE = os.environ.get("PIPER_VOICE", os.path.join(os.path.dirname(__file__), "voices", "en_GB-alba-medium.onnx"))

app = FastAPI(title="Sentinel voice")
_lock = threading.Lock()
_whisper = None
_piper = None


def whisper():
    global _whisper
    if _whisper is None:
        try:
            from faster_whisper import WhisperModel
        except ImportError:
            raise HTTPException(503, "faster-whisper is not installed. Run setup.ps1 again.")

        _whisper = WhisperModel(WHISPER_MODEL, device=WHISPER_DEVICE, compute_type=WHISPER_COMPUTE)
    return _whisper


def piper():
    global _piper
    if _piper is None:
        if not os.path.exists(PIPER_VOICE):
            raise HTTPException(503, f"Piper voice not found at {PIPER_VOICE}. Run setup.ps1 again.")
        try:
            from piper import PiperVoice
        except ImportError:
            raise HTTPException(503, "piper-tts is not installed. Run setup.ps1 again.")
        _piper = PiperVoice.load(PIPER_VOICE)
    return _piper


@app.get("/health")
def health():
    return {
        "ok": True,
        "whisper": {"model": WHISPER_MODEL, "device": WHISPER_DEVICE, "loaded": _whisper is not None},
        "piper": {"voice": os.path.basename(PIPER_VOICE), "found": os.path.exists(PIPER_VOICE), "loaded": _piper is not None},
    }


@app.post("/stt")
async def stt(file: UploadFile = File(...)):
    data = await file.read()
    if not data:
        raise HTTPException(400, "Empty audio")
    if len(data) > 50 * 1024 * 1024:
        raise HTTPException(413, "Audio too long")
    suffix = os.path.splitext(file.filename or "")[1] or ".webm"
    with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as tmp:
        tmp.write(data)
        path = tmp.name
    try:
        with _lock:  # one job at a time keeps memory use predictable
            segments, _info = whisper().transcribe(path, language=WHISPER_LANGUAGE, vad_filter=True, beam_size=5)
            text = " ".join(s.text.strip() for s in segments).strip()
        return {"text": text}
    finally:
        os.unlink(path)


class Speak(BaseModel):
    text: str


@app.post("/tts")
def tts(req: Speak):
    text = req.text.strip()[:2500]
    if not text:
        raise HTTPException(400, "No text")
    buf = io.BytesIO()
    with _lock:
        voice = piper()
        with wave.open(buf, "wb") as wav:
            if hasattr(voice, "synthesize_wav"):  # piper-tts 1.3 and later
                voice.synthesize_wav(text, wav)
            else:  # piper-tts 1.2
                voice.synthesize(text, wav)
    return Response(buf.getvalue(), media_type="audio/wav")


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host=os.environ.get("HOST", "0.0.0.0"), port=int(os.environ.get("PORT", "8765")))
