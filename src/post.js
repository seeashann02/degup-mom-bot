import { EmbedBuilder, ThreadAutoArchiveDuration } from 'discord.js';
import { formatTime } from './transcribe.js';

const NO_MENTIONS = { parse: [] }; // transcript text must never ping @everyone/roles

const truncate = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const bullets = (items, mark = '•') => items.map((i) => `${mark} ${i}`).join('\n');

function chunkLines(text, max = 1900) {
  const chunks = [];
  let current = '';
  const flush = () => {
    if (current) chunks.push(current);
    current = '';
  };
  for (let line of text.split('\n')) {
    while (line.length > max) {
      flush();
      chunks.push(line.slice(0, max));
      line = line.slice(max);
    }
    if (current.length + line.length + 1 > max) flush();
    current += (current ? '\n' : '') + line;
  }
  if (current) chunks.push(current);
  return chunks;
}

/**
 * Posts the minutes embed to the channel and the full transcript in a thread under it.
 * @param {import('discord.js').TextChannel} channel
 */
export async function postMinutes(channel, minutes, transcript, meta) {
  const m = minutes;
  const parts = [`**TL;DR** — ${m.tldr}`];
  for (const t of m.topics ?? []) parts.push(`**${t.title}**\n${bullets(t.points)}`);
  if (m.decisions?.length) parts.push(`**✅ Decisions**\n${bullets(m.decisions)}`);
  if (m.actionItems?.length) {
    parts.push(`**📌 Action items**\n${m.actionItems.map((a) => `☐ **${a.assignee}** — ${a.task}`).join('\n')}`);
  }
  if (m.openQuestions?.length) parts.push(`**❓ Open questions**\n${bullets(m.openQuestions)}`);
  if (meta.failed.length) parts.push(`⚠️ Could not transcribe: ${meta.failed.join(', ')}`);

  const embed = new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle(truncate(m.title || 'Meeting minutes', 256))
    .setDescription(truncate(parts.join('\n\n'), 4096))
    .addFields(
      { name: 'Channel', value: `🔊 ${meta.channelName}`, inline: true },
      { name: 'Duration', value: formatTime(meta.durationSec), inline: true },
      { name: 'Participants', value: truncate(meta.participants.join(', ') || '—', 1024) },
    )
    .setTimestamp(meta.startedAt);

  const message = await channel.send({ embeds: [embed], allowedMentions: NO_MENTIONS });
  const thread = await message.startThread({
    name: truncate(`Transcript — ${m.title || 'meeting'}`, 100),
    autoArchiveDuration: ThreadAutoArchiveDuration.OneWeek,
  });
  for (const chunk of chunkLines(transcript)) {
    await thread.send({ content: chunk, allowedMentions: NO_MENTIONS });
  }
}
