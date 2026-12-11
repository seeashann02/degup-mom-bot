import 'dotenv/config';
import { mkdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import {
  ChannelType, Client, Events, GatewayIntentBits, MessageFlags, REST, Routes, SlashCommandBuilder,
} from 'discord.js';
import { entersState, joinVoiceChannel, VoiceConnectionStatus } from '@discordjs/voice';
import { SpeakerRecorder } from './recorder.js';
import { transcribe } from './transcribe.js';
import { summarize } from './summarize.js';
import { postMinutes } from './post.js';

const REQUIRED = ['DISCORD_TOKEN', 'DISCORD_CLIENT_ID', 'DISCORD_GUILD_ID', 'MINUTES_CHANNEL_ID', 'GROQ_API_KEY', 'GEMINI_API_KEY'];
const missing = REQUIRED.filter((k) => !process.env[k]);
if (missing.length) {
  console.error(`Missing env vars: ${missing.join(', ')}`);
  process.exit(1);
}

const { DISCORD_TOKEN, DISCORD_CLIENT_ID, DISCORD_GUILD_ID, MINUTES_CHANNEL_ID } = process.env;
const AUTO_JOIN = process.env.AUTO_JOIN === 'true';
const MEETINGS_DIR = '/tmp/meetings';

const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates] });

/** The single active recording (this bot serves one guild, one meeting at a time). */
let session = null;
/** Channel the bot was told to /leave; auto-join skips it until it empties. */
let pausedChannelId = null;

const humanCount = (channel) => channel?.members.filter((m) => !m.user.bot).size ?? 0;

function startSession(channel) {
  const id = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = path.join(MEETINGS_DIR, id);
  mkdirSync(dir, { recursive: true });

  const connection = joinVoiceChannel({
    channelId: channel.id,
    guildId: channel.guild.id,
    adapterCreator: channel.guild.voiceAdapterCreator,
    selfDeaf: false,
    selfMute: true,
  });
  const s = { id, dir, channel, connection, startedAt: Date.now(), recorders: new Map() };
  session = s; // set synchronously so concurrent voice events can't start a second session

  connection.receiver.speaking.on('start', (userId) => {
    if (session !== s || s.recorders.has(userId) || client.users.cache.get(userId)?.bot) return;
    const file = path.join(dir, `${userId}.ogg`);
    s.recorders.set(userId, new SpeakerRecorder(connection.receiver, userId, file, s.startedAt));
  });

  connection.on(VoiceConnectionStatus.Disconnected, async () => {
    try {
      await Promise.race([
        entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
        entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
      ]);
    } catch {
      if (session === s) endSession('disconnected from voice');
    }
  });

  return entersState(connection, VoiceConnectionStatus.Ready, 20_000).then(
    () => {
      console.log(`[session ${id}] recording #${channel.name}`);
      channel.send('🔴 **Recording started** — minutes will be posted when the meeting ends.').catch(() => {});
    },
    async (err) => {
      if (session === s) session = null;
      connection.destroy();
      await rm(dir, { recursive: true, force: true });
      throw new Error(`Could not connect to voice: ${err.message}`);
    },
  );
}

async function endSession(reason) {
  const s = session;
  if (!s) return;
  session = null;
  console.log(`[session ${s.id}] ending (${reason})`);

  await Promise.all([...s.recorders.values()].map((r) => r.stop()));
  s.connection.destroy();
  s.channel.send('⏹️ **Recording stopped** — generating minutes…').catch(() => {});

  try {
    await processMeeting(s, Date.now());
  } catch (err) {
    console.error(`[session ${s.id}] pipeline failed:`, err);
    const channel = await client.channels.fetch(MINUTES_CHANNEL_ID).catch(() => null);
    channel?.send(`⚠️ Failed to generate minutes for **${s.channel.name}**: ${err.message}`).catch(() => {});
  } finally {
    await rm(s.dir, { recursive: true, force: true });
  }
}

async function processMeeting(s, endedAt) {
  const speakers = [];
  for (const [userId, rec] of s.recorders) {
    const member = await s.channel.guild.members.fetch(userId).catch(() => null);
    const name = member?.displayName ?? (await client.users.fetch(userId)).username;
    speakers.push({ name, file: rec.file, toMeetingSec: (sec) => rec.toMeetingSec(sec) });
  }

  const channel = await client.channels.fetch(MINUTES_CHANNEL_ID);
  const { transcript, failed } = await transcribe(speakers);
  if (!transcript) {
    const note = failed.length ? ` (transcription failed for ${failed.join(', ')})` : '';
    await channel.send(`🔇 No speech captured in **${s.channel.name}**${note}.`);
    return;
  }

  let minutes;
  try {
    minutes = await summarize(transcript);
  } catch (err) {
    // Still post the transcript so the meeting isn't lost.
    console.error(`[session ${s.id}] Gemini failed:`, err);
    minutes = { title: `Meeting in ${s.channel.name}`, tldr: `⚠️ Summary unavailable (${err.message}). Full transcript in the thread.` };
  }

  await postMinutes(channel, minutes, transcript, {
    channelName: s.channel.name,
    startedAt: s.startedAt,
    durationSec: (endedAt - s.startedAt) / 1000,
    participants: speakers.map((sp) => sp.name),
    failed,
  });
  console.log(`[session ${s.id}] minutes posted`);
}

function maybeAutoJoin(channel) {
  if (!AUTO_JOIN || session || !channel || channel.id === pausedChannelId) return;
  if (channel.type !== ChannelType.GuildVoice || !channel.joinable || humanCount(channel) < 2) return;
  startSession(channel).catch((err) => console.error('[auto-join]', err.message));
}

client.on(Events.VoiceStateUpdate, (oldState, newState) => {
  if (newState.guild.id !== DISCORD_GUILD_ID) return;

  if (session) {
    if (humanCount(session.channel) === 0) endSession('everyone left');
    return;
  }
  if (pausedChannelId && humanCount(newState.guild.channels.cache.get(pausedChannelId)) === 0) {
    pausedChannelId = null;
  }
  maybeAutoJoin(newState.channel);
});

const commands = [
  new SlashCommandBuilder().setName('join').setDescription('Start recording your voice channel for meeting minutes'),
  new SlashCommandBuilder().setName('leave').setDescription('Stop recording and post the meeting minutes'),
].map((c) => c.toJSON());

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand()) return;

  if (interaction.commandName === 'join') {
    const channel = interaction.guild?.voiceStates.cache.get(interaction.user.id)?.channel;
    if (!channel) {
      return interaction.reply({ content: 'Join a voice channel first.', flags: MessageFlags.Ephemeral });
    }
    if (session) {
      return interaction.reply({ content: `Already recording in ${session.channel}.`, flags: MessageFlags.Ephemeral });
    }
    await interaction.deferReply();
    pausedChannelId = null;
    try {
      await startSession(channel);
      await interaction.editReply(`🔴 Recording ${channel}. Use \`/leave\` to stop.`);
    } catch (err) {
      await interaction.editReply(`⚠️ ${err.message}`);
    }
  }

  if (interaction.commandName === 'leave') {
    if (!session) {
      return interaction.reply({ content: 'Not recording right now.', flags: MessageFlags.Ephemeral });
    }
    pausedChannelId = session.channel.id;
    await interaction.reply(`⏹️ Stopped. Minutes will be posted in <#${MINUTES_CHANNEL_ID}> shortly.`);
    endSession('/leave');
  }
});

client.once(Events.ClientReady, async (c) => {
  console.log(`Logged in as ${c.user.tag}`);
  const rest = new REST().setToken(DISCORD_TOKEN);
  await rest.put(Routes.applicationGuildCommands(DISCORD_CLIENT_ID, DISCORD_GUILD_ID), { body: commands });
  console.log('Slash commands registered');

  // Pick up a meeting already in progress (e.g. after a redeploy).
  const guild = c.guilds.cache.get(DISCORD_GUILD_ID);
  guild?.channels.cache.filter((ch) => ch.type === ChannelType.GuildVoice).forEach(maybeAutoJoin);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    session?.connection.destroy();
    client.destroy().finally(() => process.exit(0));
  });
}

client.login(DISCORD_TOKEN);
