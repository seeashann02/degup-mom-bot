import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

const GROQ_URL = 'https://api.groq.com/openai/v1/audio/transcriptions';
const MIN_BYTES = 5 * 1024;
const REQUEST_GAP_MS = 3500; // keeps us under Groq's 20 requests/minute free tier
const MAX_ATTEMPTS = 4;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Global sequential queue: every Groq call waits for the previous one + 3.5s.
let queue = Promise.resolve();
function enqueue(task) {
  const run = queue.then(task);
  queue = run.catch(() => {}).then(() => sleep(REQUEST_GAP_MS));
  return run;
}

async function groqTranscribe(file) {
  const form = new FormData();
  form.append('file', new Blob([await readFile(file)], { type: 'audio/ogg' }), path.basename(file));
  form.append('model', 'whisper-large-v3-turbo');
  form.append('response_format', 'verbose_json');

  for (let attempt = 1; ; attempt++) {
    const res = await fetch(GROQ_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.GROQ_API_KEY}` },
      body: form,
    });
    if (res.ok) return res.json();

    const body = await res.text();
    const retryable = res.status === 429 || res.status >= 500;
    if (!retryable || attempt >= MAX_ATTEMPTS) {
      throw new Error(`Groq ${res.status}: ${body.slice(0, 300)}`);
    }
    const retryAfter = Number(res.headers.get('retry-after')) || 10 * attempt;
    console.warn(`[groq] ${res.status}, retrying in ${retryAfter}s`);
    await sleep(retryAfter * 1000);
  }
}

export function formatTime(sec) {
  const s = Math.max(0, Math.floor(sec));
  const hh = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return hh ? `${hh}:${mm}:${ss}` : `${mm}:${ss}`;
}

/**
 * @param {{ name: string, file: string, toMeetingSec: (s: number) => number }[]} speakers
 * @returns {Promise<{ transcript: string, failed: string[] }>}
 */
export async function transcribe(speakers) {
  const lines = [];
  const failed = [];

  for (const speaker of speakers) {
    const size = await stat(speaker.file).then((s) => s.size, () => 0);
    if (size < MIN_BYTES) continue;

    try {
      const result = await enqueue(() => groqTranscribe(speaker.file));
      for (const seg of result.segments ?? []) {
        const text = seg.text?.trim();
        if (!text || seg.no_speech_prob > 0.8) continue; // drop Whisper hallucinations on silence
        lines.push({ at: speaker.toMeetingSec(seg.start), name: speaker.name, text });
      }
    } catch (err) {
      console.error(`[groq] transcription failed for ${speaker.name}:`, err.message);
      failed.push(speaker.name);
    }
  }

  lines.sort((a, b) => a.at - b.at);
  return {
    transcript: lines.map((l) => `[${formatTime(l.at)}] ${l.name}: ${l.text}`).join('\n'),
    failed,
  };
}
