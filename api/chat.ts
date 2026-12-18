import Groq from 'groq-sdk';
import { MENTOR_MODEL, allowRequest, clientKey, parseChatRequest } from '../lib/aiRequest';

const groq = new Groq({
  apiKey: process.env.GROQ_API_KEY || ''
});

const MENTOR_SYSTEM_PROMPT = `You are the StudyHub AI Mentor — a versatile learning companion.
Teach the subject the user asks about. Use valid KaTeX ($...$ and $$...$$) for math.
Wrap code in fenced blocks. Do not invent a different topic than the one asked.`;

export async function POST(req: Request) {
  const ip = clientKey(req.headers.get('x-forwarded-for') || req.headers.get('x-real-ip'));
  if (!allowRequest(`chat:${ip}`, 30, 15 * 60 * 1000)) {
    return Response.json({ error: 'AI request limit reached. Please wait before trying again.' }, { status: 429 });
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: 'Prompt is required' }, { status: 400 });
  }

  const parsed = parseChatRequest(body);
  if (!parsed.ok) {
    return Response.json({ error: parsed.error }, { status: parsed.status });
  }

  try {
    const responseStream = await groq.chat.completions.create({
      model: MENTOR_MODEL,
      messages: [
        { role: 'system', content: MENTOR_SYSTEM_PROMPT },
        ...parsed.history,
        { role: 'user', content: parsed.prompt }
      ],
      stream: true,
      temperature: 0.3
    });

    const encoder = new TextEncoder();
    let sent = false;
    const customReadable = new ReadableStream({
      async start(controller) {
        try {
          for await (const chunk of responseStream) {
            const content = chunk.choices[0]?.delta?.content || '';
            if (content) {
              sent = true;
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({ text: content })}\n\n`));
            }
          }
          if (!sent) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ error: 'The mentor is unavailable right now.' })}\n\n`));
          }
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        } catch (error) {
          console.warn('[AI Mentor] stream error');
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ error: 'The mentor is unavailable right now.' })}\n\n`));
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        }
      }
    });

    return new Response(customReadable, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive'
      }
    });
  } catch (error) {
    console.warn('[AI Mentor] request error');
    return Response.json({ error: 'The mentor is unavailable right now.' }, { status: 502 });
  }
}
