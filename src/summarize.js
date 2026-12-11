import { GoogleGenAI, Type } from '@google/genai';

const MODEL = 'gemini-3.5-flash-lite';

const stringList = { type: Type.ARRAY, items: { type: Type.STRING } };

const schema = {
  type: Type.OBJECT,
  properties: {
    title: { type: Type.STRING, description: 'Short, specific meeting title (max 8 words)' },
    tldr: { type: Type.STRING, description: '1–3 sentence summary' },
    topics: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: { title: { type: Type.STRING }, points: stringList },
        required: ['title', 'points'],
      },
    },
    decisions: stringList,
    openQuestions: stringList,
    actionItems: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: { assignee: { type: Type.STRING }, task: { type: Type.STRING } },
        required: ['assignee', 'task'],
      },
    },
  },
  required: ['title', 'tldr', 'topics', 'decisions', 'openQuestions', 'actionItems'],
};

const PROMPT = `You write minutes of meeting for Degup, a startup team.
Below is an automatic, speaker-labelled transcript of a Discord voice meeting. It may contain
transcription errors and a mix of languages; write the minutes in English.

Rules:
- Only include what is supported by the transcript. Do not invent facts, owners or dates.
- Group discussion into a few topics with concise bullet points.
- "decisions" are things the group agreed on. "openQuestions" are unresolved items.
- Each action item's assignee must be a speaker name from the transcript, or "Unassigned".
- Use empty arrays when there is nothing for a field.

Transcript:
`;

let ai;

/** @returns {Promise<{title, tldr, topics, decisions, openQuestions, actionItems}>} */
export async function summarize(transcript) {
  ai ??= new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  const res = await ai.models.generateContent({
    model: MODEL,
    contents: PROMPT + transcript,
    config: { responseMimeType: 'application/json', responseSchema: schema, temperature: 0.2 },
  });
  return JSON.parse(res.text);
}
