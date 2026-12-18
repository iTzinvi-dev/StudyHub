import Groq from 'groq-sdk';
import { QUIZ_MODEL, allowRequest, clientKey, gradeQuizQuestions, parseQuizRequest } from '../lib/aiRequest';

const groq = new Groq({
  apiKey: process.env.GROQ_API_KEY || ''
});

export async function POST(req: Request) {
  const ip = clientKey(req.headers.get('x-forwarded-for') || req.headers.get('x-real-ip'));
  if (!allowRequest(`quiz:${ip}`, 30, 15 * 60 * 1000)) {
    return Response.json({ error: 'AI request limit reached. Please wait before trying again.' }, { status: 429 });
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: 'Topic must be a string of at most 200 characters' }, { status: 400 });
  }

  const parsed = parseQuizRequest(body);
  if (!parsed.ok) {
    return Response.json({ error: parsed.error }, { status: parsed.status });
  }

  const prompt = `Generate exactly ${parsed.count} active recall multiple-choice quiz questions on the topic: "${parsed.topic}".
Output a JSON object with a "questions" array. Each item has question, options (array of strings), correctAnswer (exactly equal to one option), and explanation.
Use KaTeX $...$ for formulas. Do not change the topic.`;

  try {
    const completion = await groq.chat.completions.create({
      model: QUIZ_MODEL,
      messages: [
        {
          role: 'system',
          content: 'You are an Active Recall Quiz Engine. Output strict JSON. correctAnswer must exactly match one option.'
        },
        { role: 'user', content: prompt }
      ],
      response_format: { type: 'json_object' },
      temperature: 0.2
    });

    const content = completion.choices[0]?.message?.content || '{}';
    let payload: unknown;
    try {
      payload = JSON.parse(content);
    } catch {
      const cleaned = content.replace(/```json/g, '').replace(/```/g, '').trim();
      payload = JSON.parse(cleaned);
    }
    const record = payload as { questions?: unknown; quiz?: unknown };
    const list = Array.isArray(payload) ? payload : (record.questions || record.quiz || []);
    const questions = gradeQuizQuestions(list);
    if (questions.length === 0) {
      return Response.json({ error: 'The quiz could not be graded reliably. Try again.' }, { status: 502 });
    }
    return Response.json({ topic: parsed.topic, questions });
  } catch (error) {
    console.warn('[Quiz Engine] generation error');
    return Response.json({ error: 'Could not generate a quiz.' }, { status: 502 });
  }
}
