import { QuizQuestion } from '../types';

export async function askMentor(
  prompt: string,
  history: { role: string; text: string }[] = [],
  onChunk?: (token: string) => void
): Promise<string> {
  const res = await fetch('/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt, history })
  });

  if (!res.ok) {
    let message = 'The mentor is unavailable right now.';
    try {
      const data = await res.json();
      if (typeof data?.error === 'string') message = data.error;
    } catch {
      // The failed response was not JSON.
    }
    throw new Error(message);
  }

  if (!res.body) {
    throw new Error('The mentor is unavailable right now.');
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let fullText = '';
  let buffer = '';

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';

    for (const line of lines) {
      if (!line.startsWith('data: ')) continue;
      const dataStr = line.slice(6).trim();
      if (dataStr === '[DONE]') continue;
      let parsed: { text?: string; error?: string };
      try {
        parsed = JSON.parse(dataStr) as { text?: string; error?: string };
      } catch {
        continue;
      }
      if (parsed.error) throw new Error(parsed.error);
      if (parsed.text) {
        fullText += parsed.text;
        if (onChunk) onChunk(parsed.text);
      }
    }
  }

  if (!fullText.trim()) {
    throw new Error('The mentor is unavailable right now.');
  }
  return fullText;
}

export async function generateQuizQuestions(topic: string, count: number = 4): Promise<QuizQuestion[]> {
  const res = await fetch('/api/quiz', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ topic, count })
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(typeof data?.error === 'string' ? data.error : 'Could not generate a quiz.');
  }

  const list = Array.isArray(data) ? data : (data.questions || []);
  const questions: QuizQuestion[] = [];
  for (const [index, entry] of list.entries()) {
    if (!entry || typeof entry.question !== 'string') continue;
    if (!Array.isArray(entry.options) || entry.options.length < 2) continue;
    const options = entry.options.filter((option: unknown) => typeof option === 'string') as string[];
    const correctIndex = typeof entry.correctIndex === 'number'
      ? entry.correctIndex
      : options.findIndex((option) => option === entry.correctAnswer);
    if (!Number.isInteger(correctIndex) || correctIndex < 0 || correctIndex >= options.length) continue;
    questions.push({
      id: entry.id || `quiz_${Date.now()}_${index}`,
      question: entry.question,
      options,
      correctIndex,
      explanation: typeof entry.explanation === 'string' ? entry.explanation : 'Verified principle.'
    });
  }

  if (questions.length === 0) {
    throw new Error('The quiz could not be graded reliably. Try again.');
  }
  return questions;
}
