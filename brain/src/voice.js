// Client for the voice service on the laptop (Whisper for listening, Piper for speaking).
import { config } from './config.js';

export class VoiceUnavailable extends Error {}

function need() {
  if (!config.voiceUrl) throw new VoiceUnavailable('Voice is not set up. Put the laptop voice service address in VOICE_URL.');
}

export async function transcribe(buffer, filename = 'audio.webm', mime = 'application/octet-stream') {
  need();
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: mime }), filename);
  let res;
  try {
    res = await fetch(`${config.voiceUrl}/stt`, { method: 'POST', body: form, signal: AbortSignal.timeout(180000) });
  } catch (err) {
    throw new VoiceUnavailable(`Can't reach the voice service at ${config.voiceUrl} (${err.cause?.code || err.message}).`);
  }
  if (!res.ok) throw new Error(`Voice service returned ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const json = await res.json();
  return String(json.text || '').trim();
}

// Returns a WAV buffer.
export async function speak(text) {
  need();
  const clean = text
    .replace(/\[\d{1,2}\]/g, '')
    .replace(/[*_`#>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 2500);
  let res;
  try {
    res = await fetch(`${config.voiceUrl}/tts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: clean }),
      signal: AbortSignal.timeout(120000),
    });
  } catch (err) {
    throw new VoiceUnavailable(`Can't reach the voice service at ${config.voiceUrl} (${err.cause?.code || err.message}).`);
  }
  if (!res.ok) throw new Error(`Voice service returned ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

export async function voiceStatus() {
  if (!config.voiceUrl) return { configured: false };
  try {
    const res = await fetch(`${config.voiceUrl}/health`, { signal: AbortSignal.timeout(3000) });
    return { configured: true, online: res.ok, ...(await res.json()) };
  } catch (err) {
    return { configured: true, online: false, error: err.cause?.code || err.message };
  }
}
