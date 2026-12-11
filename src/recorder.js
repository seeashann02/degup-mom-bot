import { spawn } from 'node:child_process';
import { EndBehaviorType } from '@discordjs/voice';
import prism from 'prism-media';

const BYTES_PER_MS = (48000 * 2 * 2) / 1000; // 48kHz, stereo, s16le
const GAP_MS = 1000; // silence inserted between utterances in the file
const GAP_SILENCE = Buffer.alloc(GAP_MS * BYTES_PER_MS);

/**
 * Records one user's voice to a compressed mono 16kHz Ogg/Opus file.
 *
 * Only speech is written (plus 1s of silence between utterances), so a 1h meeting
 * where someone talks for 5 min yields ~5 min of audio — this keeps Groq usage low.
 * `marks` maps file positions back to wall-clock meeting time for the transcript.
 */
export class SpeakerRecorder {
  constructor(receiver, userId, file, sessionStart) {
    this.userId = userId;
    this.file = file;
    this.sessionStart = sessionStart;
    this.fileMs = 0;
    this.lastPacketAt = 0;
    this.marks = [];

    this.ffmpeg = spawn(
      'ffmpeg',
      ['-hide_banner', '-loglevel', 'error', '-f', 's16le', '-ar', '48000', '-ac', '2', '-i', 'pipe:0',
        '-ac', '1', '-ar', '16000', '-c:a', 'libopus', '-b:a', '24k', '-y', file],
      { stdio: ['pipe', 'ignore', 'pipe'] },
    );
    this.closed = new Promise((resolve) => this.ffmpeg.on('close', resolve));
    this.ffmpeg.on('error', (err) => console.error(`[ffmpeg ${userId}]`, err.message));
    this.ffmpeg.stderr.on('data', (d) => console.error(`[ffmpeg ${userId}]`, d.toString().trim()));
    this.ffmpeg.stdin.on('error', () => {}); // EPIPE if ffmpeg exits early; logged above

    this.opus = receiver.subscribe(userId, { end: { behavior: EndBehaviorType.Manual } });
    this.opus.on('error', (err) => console.error(`[opus ${userId}]`, err.message));
    this.decoder = null;
    this.attachDecoder();
  }

  // prism's Decoder destroys itself on a bad packet (e.g. a DAVE frame that failed to
  // decrypt), so rebuild it rather than lose the rest of this speaker's audio.
  attachDecoder() {
    const decoder = new prism.opus.Decoder({ rate: 48000, channels: 2, frameSize: 960 });
    decoder.on('data', (pcm) => this.onPcm(pcm));
    decoder.on('error', (err) => {
      console.warn(`[decoder ${this.userId}] ${err.message}; resetting`);
      this.opus.unpipe(decoder);
      if (!this.stopped) this.attachDecoder();
    });
    this.opus.pipe(decoder);
    this.decoder = decoder;
  }

  onPcm(pcm) {
    const now = Date.now();
    if (now - this.lastPacketAt > GAP_MS) {
      if (this.fileMs > 0) this.write(GAP_SILENCE, GAP_MS);
      this.marks.push({ fileMs: this.fileMs, wallMs: now - this.sessionStart });
    }
    this.lastPacketAt = now;
    this.write(pcm, pcm.length / BYTES_PER_MS);
  }

  write(buf, ms) {
    if (!this.ffmpeg.stdin.writable) return;
    this.ffmpeg.stdin.write(buf);
    this.fileMs += ms;
  }

  /** Convert a timestamp in this file (seconds) to seconds since the meeting started. */
  toMeetingSec(fileSec) {
    const ms = fileSec * 1000;
    let mark = this.marks[0] ?? { fileMs: 0, wallMs: 0 };
    for (const m of this.marks) {
      if (m.fileMs > ms) break;
      mark = m;
    }
    return (mark.wallMs + (ms - mark.fileMs)) / 1000;
  }

  async stop() {
    this.stopped = true;
    this.opus.unpipe(this.decoder);
    this.opus.destroy();
    this.decoder.end();
    this.ffmpeg.stdin.end();
    await this.closed;
  }
}
