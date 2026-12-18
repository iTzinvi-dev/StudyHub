export const MENTOR_MODEL = 'qwen/qwen3.8-27b';
export const QUIZ_MODEL = 'openai/gpt-oss-20b';

const PROMPT_MAX = 8_000;
const HISTORY_MAX = 20;
const MESSAGE_MAX = 8_000;
const TOTAL_MAX = 30_000;

export type ChatTurn = { role: 'user' | 'assistant'; content: string };

export type ChatParse =
  | { ok: true; prompt: string; history: ChatTurn[] }
  | { ok: false; status: number; error: string };

export type QuizParse =
  | { ok: true; topic: string; count: number }
  | { ok: false; status: number; error: string };

export function parseChatRequest(body: unknown): ChatParse {
  if (!body || typeof body !== 'object') {
    return { ok: false, status: 400, error: 'Prompt is required' };
  }
  const record = body as { prompt?: unknown; history?: unknown };
  const prompt = record.prompt;
  if (typeof prompt !== 'string' || !prompt.trim()) {
    return { ok: false, status: 400, error: 'Prompt is required' };
  }
  if (prompt.length > PROMPT_MAX) {
    return { ok: false, status: 413, error: 'Prompt is too long' };
  }
  if (record.history !== undefined && !Array.isArray(record.history)) {
    return { ok: false, status: 400, error: 'History must be an array of valid messages' };
  }
  const rawHistory = Array.isArray(record.history) ? record.history : [];
  if (rawHistory.length > HISTORY_MAX) {
    return { ok: false, status: 400, error: 'History must be an array of valid messages' };
  }

  const history: ChatTurn[] = [];
  let total = prompt.length;
  for (const message of rawHistory) {
    if (!message || typeof message !== 'object') {
      return { ok: false, status: 400, error: 'History must be an array of valid messages' };
    }
    const entry = message as { role?: unknown; text?: unknown; content?: unknown };
    const text = entry.text ?? entry.content ?? '';
    if (typeof text !== 'string') {
      return { ok: false, status: 400, error: 'History must be an array of valid messages' };
    }
    if (text.length > MESSAGE_MAX) {
      return { ok: false, status: 413, error: 'A history message is too long' };
    }
    const trimmed = text.trim();
    if (!trimmed) continue;
    total += trimmed.length;
    if (total > TOTAL_MAX) {
      return { ok: false, status: 413, error: 'Conversation is too long' };
    }
    const role = entry.role === 'assistant' || entry.role === 'model' ? 'assistant' : 'user';
    history.push({ role, content: trimmed });
  }

  return { ok: true, prompt: prompt.trim(), history };
}

export function parseQuizRequest(body: unknown): QuizParse {
  if (!body || typeof body !== 'object') {
    return { ok: false, status: 400, error: 'Topic must be a string of at most 200 characters' };
  }
  const record = body as { topic?: unknown; count?: unknown };
  const topic = typeof record.topic === 'string' && record.topic.trim()
    ? record.topic.trim()
    : 'General Knowledge and Science';
  if (topic.length > 200) {
    return { ok: false, status: 400, error: 'Topic must be a string of at most 200 characters' };
  }
  const count = record.count === undefined ? 4 : record.count;
  if (!Number.isInteger(count) || (count as number) < 1 || (count as number) > 10) {
    return { ok: false, status: 400, error: 'Count must be an integer from 1 to 10' };
  }
  return { ok: true, topic, count: count as number };
}

export type GradedQuestion = {
  question: string;
  options: string[];
  correctAnswer: string;
  correctIndex: number;
  explanation: string;
};

/** Drop any question whose answer key is not exactly one of the options. */
export function gradeQuizQuestions(list: unknown): GradedQuestion[] {
  if (!Array.isArray(list)) return [];
  const graded: GradedQuestion[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const raw = entry as {
      question?: unknown;
      options?: unknown;
      correctAnswer?: unknown;
      explanation?: unknown;
    };
    if (typeof raw.question !== 'string' || !raw.question.trim()) continue;
    if (!Array.isArray(raw.options) || raw.options.length < 2) continue;
    if (!raw.options.every((option) => typeof option === 'string' && option.trim())) continue;
    const options = raw.options.map((option) => (option as string).trim());
    if (typeof raw.correctAnswer !== 'string') continue;
    const correctIndex = options.findIndex((option) => option === raw.correctAnswer.trim());
    if (correctIndex < 0) continue;
    graded.push({
      question: raw.question.trim(),
      options,
      correctAnswer: options[correctIndex],
      correctIndex,
      explanation: typeof raw.explanation === 'string' && raw.explanation.trim()
        ? raw.explanation.trim()
        : 'Verified concept.'
    });
  }
  return graded;
}

const hits = new Map<string, { count: number; resetAt: number }>();

/** Best-effort per-instance limiter for serverless handlers. */
export function allowRequest(key: string, limit: number, windowMs: number): boolean {
  const now = Date.now();
  const current = hits.get(key);
  if (!current || now >= current.resetAt) {
    hits.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (current.count >= limit) return false;
  current.count += 1;
  return true;
}

export function clientKey(header: string | null): string {
  if (!header) return 'unknown';
  return header.split(',')[0]?.trim().slice(0, 80) || 'unknown';
}
