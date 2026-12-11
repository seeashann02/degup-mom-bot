# Degup MOM

Discord bot that records voice meetings and posts minutes to `#minutes-of-meeting`.

**Pipeline:** Discord voice (DAVE E2EE) → per-speaker Opus → ffmpeg (`/tmp/meetings/<session>/<userId>.ogg`, mono 16 kHz Opus) → Groq Whisper (`whisper-large-v3-turbo`) → merged, speaker-labelled transcript → Gemini 3.5 Flash-Lite (`gemini-3.5-flash-lite`) JSON minutes → embed + transcript thread.

## Usage

- `/join` — record the voice channel you're in.
- `/leave` — stop and generate minutes. The bot won't auto-rejoin that channel until it empties.
- `AUTO_JOIN=true` — joins automatically when 2+ people are in a voice channel, and stops when everyone leaves.

The bot posts a "Recording started" notice in the voice channel's chat so everyone knows they're being recorded.

## Discord setup

1. Create an app at <https://discord.com/developers/applications>, add a bot, copy the token and the application (client) ID.
2. No privileged intents are needed.
3. Invite it with scopes `bot applications.commands` and permissions: View Channels, Connect, Speak, Send Messages, Embed Links, Create Public Threads, Send Messages in Threads.
4. Enable Developer Mode in Discord to copy the server ID and the `#minutes-of-meeting` channel ID.

API keys: Groq — <https://console.groq.com/keys>, Gemini — <https://aistudio.google.com/apikey>.

## Deploy on Coolify

1. New Resource → your Git repo → Build Pack: **Dockerfile** (repo root).
2. Add the variables from `.env.example` under **Environment Variables**.
3. **No ports, domain or health check needed** — the bot only makes outbound connections. Remove any default port mapping/domain Coolify adds.
4. Deploy. Logs should show `Logged in as …` and `Slash commands registered`.

Audio lives in `/tmp` inside the container and is deleted after minutes are posted, so no volume is needed. A redeploy in the middle of a meeting loses that recording; the bot rejoins the channel on startup if people are still there.

## Local run

```bash
cp .env.example .env   # fill it in
npm install
npm start              # needs ffmpeg on PATH
```

## Limits

- Groq free tier: 20 requests/min (the bot waits 3.5 s between calls), and a 25 MB upload limit per file — about 2 hours of one person's speech. Only speech is uploaded, not silence.
- Speaker files under 5 KB are skipped.
- Groq free tier also caps audio-seconds per hour and per day; very long or back-to-back meetings may hit it. The bot retries on 429 and posts a warning naming anyone it couldn't transcribe.
- If Gemini fails, the transcript is still posted with a warning in place of the summary.
