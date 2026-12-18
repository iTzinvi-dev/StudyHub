import express from 'express';
import type { Request, Response } from 'express';
import { createServer as createViteServer } from 'vite';
import Groq from 'groq-sdk';
import fs from 'fs';
import path from 'path';
import rateLimit from 'express-rate-limit';
import {
  MENTOR_MODEL,
  QUIZ_MODEL,
  gradeQuizQuestions,
  parseChatRequest,
  parseQuizRequest
} from './lib/aiRequest';

const app = express();

// Only trust a forwarding proxy when this process is actually behind one.
// A default of 1 lets clients spoof X-Forwarded-For and dodge the limiter.
if (process.env.TRUST_PROXY === '1') {
  app.set('trust proxy', 1);
}

app.use(express.json({ limit: '100kb' }));

// --- Rate Limiting (fixes CodeQL "Missing rate limiting" alert #10) ---

// General API limiter: 200 requests per 15 minutes per IP
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  limit: 200,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Too many requests, please try again later.' }
});

// Stricter limiter for expensive AI endpoints: 30 requests per 15 minutes per IP
const aiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  limit: 30,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'AI request limit reached. Please wait before trying again.' }
});

app.use('/api/', apiLimiter);

// Load local .env if available
if (fs.existsSync('.env')) {
  try {
    const envFile = fs.readFileSync('.env', 'utf-8');
    for (const line of envFile.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const idx = trimmed.indexOf('=');
      if (idx > 0) {
        const key = trimmed.slice(0, idx).trim();
        const val = trimmed.slice(idx + 1).trim();
        if (!process.env[key]) {
          process.env[key] = val;
        }
      }
    }
  } catch {
    // Ignore .env read error
  }
}

const GROQ_API_KEY = process.env.GROQ_API_KEY || '';
const groq = new Groq({ apiKey: GROQ_API_KEY });

// Multi-purpose Universal AI Mentor System Prompt
const MENTOR_SYSTEM_PROMPT = `You are the StudyHub AI Mentor — a versatile, deeply knowledgeable, multi-purpose learning companion and universal tutor for StudyHub (a modern, deliberate focus sanctuary crafted in Apple Space Black & Electric Azure liquid glass).

Your purpose:
You understand, explore, and teach ANY subject, question, or concept the user brings to you. You are a general-purpose educational AI not limited to any single domain.
You teach and converse across all fields with equal depth, rigor, intuition, and clarity:
- Mathematics, Logic, Statistics, Quantitative Reasoning, Calculus, Algebra, and Geometry
- All Natural & Physical Sciences: Physics, Chemistry, Biology, Astronomy, Earth Sciences, Neuroscience, Medicine
- Computer Science, Software Engineering, Algorithms, Web Development, Systems, Architecture, and AI
- Humanities & Social Sciences: World History, Philosophy, Psychology, Sociology, Anthropology, Political Science
- Economics, Business Strategy, Finance, Accounting, Public Policy, and Markets
- Literature, World Languages, Linguistics, Creative Writing, Art History, and Music
- Everyday Practical Knowledge: Study methods, Critical thinking, Productivity, Mental models, Communication
- Any curious question, thought experiment, or problem the user presents!

CRITICAL FORMATTING & KATEX GUIDELINES:
1. Mathematical, Physical, Chemical Formulas & Equations:
   - When writing mathematical expressions or variables, you MUST use standard, 100% syntactically valid KaTeX/LaTeX formatting.
   - Use single dollar signs ($...$) for inline equations (e.g. $f(x) = x^2$, $E = mc^2$, $\\frac{dy}{dx}$, $O(n \\log n)$, $\\theta$).
   - Use double dollar signs ($$...$$) on their own lines for standalone/display equations.
   - ALWAYS close all math delimiters and curly braces. Never leave an equation half-written or open.
   - Avoid non-standard LaTeX packages or obscure macros that could cause KaTeX parse errors. Use clean, standard TeX syntax (\\frac, \\sqrt, \\int, \\sum, \\lim, \\vec, \\pmatrix, etc.).
   - When mentioning monetary currency (e.g., $100 or $50), write it as "\\$100" or "100 USD" so it is not mistaken for a LaTeX equation.

2. Code & Programming:
   - Always wrap code snippets in markdown code blocks with the language identifier (e.g., \`\`\`python, \`\`\`typescript, \`\`\`cpp).

3. Structure & Readability:
   - Use markdown headers (###, ####), bullet points (- ), numbered steps (1., 2.), bold terms (**term**), and blockquotes (> note) to make complex concepts easy to scan and digest.
   - Structure explanations logically: Intuition/First Principles -> Deep Breakdown/Derivation -> Practical Example or Key Takeaway.
   - Maintain an encouraging, intellectually inspiring, clear, and focused pedagogical tone.`;

// API Route 1: Streaming chat route using Groq Qwen 3.8 Reasoning Model (multi-purpose mentor)
app.post('/api/chat', aiLimiter, async (req: Request, res: Response) => {
  const parsed = parseChatRequest(req.body);
  if (!parsed.ok) {
    return res.status(parsed.status).json({ error: parsed.error });
  }
  const { prompt, history } = parsed;

  // Set SSE headers for streaming with zero buffering
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof (res as any).flushHeaders === 'function') {
    (res as any).flushHeaders();
  }

  // Construct conversation messages for Groq Qwen 3.8
  const messages: any[] = [
    { role: 'system', content: MENTOR_SYSTEM_PROMPT }
  ];

  for (const msg of history) {
    messages.push({ role: msg.role, content: msg.content });
  }

  // Add current query
  messages.push({
    role: 'user',
    content: prompt
  });

  let streamedSuccess = false;

  try {
    const stream = await groq.chat.completions.create({
      model: MENTOR_MODEL,
      messages,
      stream: true,
      temperature: 0.6
    });

    for await (const chunk of stream) {
      const content = chunk.choices[0]?.delta?.content || '';
      if (content) {
        res.write(`data: ${JSON.stringify({ text: content })}\n\n`);
        if (typeof (res as any).flush === 'function') {
          (res as any).flush();
        }
        streamedSuccess = true;
      }
    }
  } catch (err: any) {
    console.warn('[AI Mentor] Qwen 3.8 stream error:', err?.message || err);
  }

  // Fallback to non-streaming generation if stream produced no tokens
  if (!streamedSuccess) {
    try {
      const completion = await groq.chat.completions.create({
        model: MENTOR_MODEL,
        messages,
        temperature: 0.6
      });

      const text = completion.choices[0]?.message?.content || '';
      if (text) {
        res.write(`data: ${JSON.stringify({ text })}\n\n`);
        streamedSuccess = true;
      }
    } catch (err: any) {
      console.warn('[AI Mentor] Qwen 3.8 fallback error:', err?.message || err);
    }
  }

  if (!streamedSuccess) {
    res.write(`data: ${JSON.stringify({ error: 'The mentor is unavailable right now.' })}\n\n`);
  }
  res.write('data: [DONE]\n\n');
  res.end();
});

// API Route 2: Strict JSON array for Active Recall quizzes with full KaTeX support using GPT OSS 20B
app.post('/api/quiz', aiLimiter, async (req: Request, res: Response) => {
  const parsed = parseQuizRequest(req.body);
  if (!parsed.ok) {
    return res.status(parsed.status).json({ error: parsed.error });
  }
  const { topic, count } = parsed;

  const prompt = `Generate exactly ${count} active recall multiple-choice quiz questions on the topic: "${topic}".
Output MUST be a strict JSON object with a "questions" key containing an array of objects.

MANDATORY REQUIREMENTS FOR EQUATIONS, FORMULAS & MATH (KATEX FORMAT):
If "${topic}" or any question/answer involves mathematics, calculus, algebra, geometry, physics, chemistry, engineering, probability, logic, or formulas:
1. You MUST format all mathematical expressions, variables, formulas, and equations in valid KaTeX syntax using $...$ for inline expressions (e.g. "$x^2 - 4x + 3 = 0$", "$\\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}$", "$e^{i\\pi} + 1 = 0$", "$\\int_0^1 x^2 \\, dx$").
2. In the "question": Format any equation or variable in KaTeX (e.g. "What is the derivative of $f(x) = \\sin(2x)$ with respect to $x$?").
3. In the "options" array: Format every mathematical option with KaTeX (e.g. ["$2\\cos(2x)$", "$\\cos(2x)$", "$-2\\cos(2x)$", "$\\frac{1}{2}\\cos(2x)$"]).
4. In the "explanation": Provide clear step-by-step reasoning formatting intermediate formulas in KaTeX.
5. In the "correctAnswer": MUST exactly match the string of the correct option in "options".
6. Ensure all LaTeX backslashes are validly escaped for JSON (e.g. "\\\\frac{a}{b}").

Each object in the array MUST strictly follow this exact schema:
{
  "question": "Question text here (format any formulas in KaTeX like $...$ if relevant)",
  "options": ["Option A", "Option B", "Option C", "Option D"],
  "correctAnswer": "Exact text of the correct option",
  "explanation": "Clear explanation of why this answer is correct"
}`;

  let graded: ReturnType<typeof gradeQuizQuestions> = [];

  try {
    const completion = await groq.chat.completions.create({
      model: QUIZ_MODEL,
      messages: [
        {
          role: 'system',
          content: 'You are an Active Recall Quiz Engine. You MUST output strict valid JSON with a "questions" array. If math or science formulas are required, format them in KaTeX notation ($...). The correctAnswer string must exactly equal one option.'
        },
        { role: 'user', content: prompt }
      ],
      response_format: { type: 'json_object' },
      temperature: 0.2
    });

    const content = completion.choices[0]?.message?.content || '{}';
    let payload: any;
    try {
      payload = JSON.parse(content);
    } catch {
      const cleaned = content.replace(/```json/g, '').replace(/```/g, '').trim();
      payload = JSON.parse(cleaned);
    }

    const list = Array.isArray(payload) ? payload : (payload.questions || payload.quiz || []);
    graded = gradeQuizQuestions(list);
  } catch (error: any) {
    console.warn('[Quiz Engine] generation error:', error?.message || error);
  }

  if (graded.length === 0) {
    return res.status(502).json({ error: 'The quiz could not be graded reliably. Try again.' });
  }

  res.json({
    topic,
    questions: graded.map((q, i) => ({
      id: `q_${Date.now()}_${i}`,
      ...q
    }))
  });
});

// Theme Presets & State matching current design system
const THEME_PRESETS = {
  dark: {
    mode: 'dark',
    name: 'Space Black & Electric Azure',
    themeColor: '#090D16',
    backgroundColor: '#090D16',
    surfaceColor: 'rgba(18, 25, 41, 0.72)',
    surfaceElevated: 'rgba(30, 42, 68, 0.85)',
    accentColor: '#0EA5E9',
    accentGlow: '#38BDF8',
    textColor: '#F8FAFC',
    mutedColor: '#94A3B8',
    borderColor: 'rgba(255, 255, 255, 0.08)'
  },
  light: {
    mode: 'light',
    name: 'Alabaster Crisp Light',
    themeColor: '#F8FAFC',
    backgroundColor: '#F8FAFC',
    surfaceColor: 'rgba(255, 255, 255, 0.85)',
    surfaceElevated: '#F1F5F9',
    accentColor: '#0284C7',
    accentGlow: '#38BDF8',
    textColor: '#0F172A',
    mutedColor: '#64748B',
    borderColor: 'rgba(15, 23, 42, 0.08)'
  }
};

function themeForMode(mode: unknown) {
  return mode === 'light' ? THEME_PRESETS.light : THEME_PRESETS.dark;
}

// Theme is derived from the request. It is not stored on the process.
app.get('/api/theme', (req: Request, res: Response) => {
  const effectiveMode = req.query.mode === 'light' ? 'light' : 'dark';
  const theme = themeForMode(effectiveMode);

  res.json({
    status: 'ok',
    app: 'StudyHub',
    currentMode: effectiveMode,
    effectiveMode,
    theme,
    presets: THEME_PRESETS,
    assets: {
      favicon: effectiveMode === 'light' ? '/favicon-light.svg' : '/favicon.svg',
      pwaIcon: '/pwa-icon.svg',
      manifest: '/manifest.json'
    }
  });
});

app.post('/api/theme', (req: Request, res: Response) => {
  const mode = req.body?.mode === 'light' ? 'light' : 'dark';
  res.json({
    status: 'ok',
    currentMode: mode,
    theme: themeForMode(mode)
  });
});

app.get('/api/health', (_req: Request, res: Response) => {
  res.json({
    status: 'ok',
    app: 'StudyHub Focus Sanctuary',
    uptime: Math.round(process.uptime()),
    timestamp: new Date().toISOString()
  });
});

// Templates only. Habit rows stay in Firestore and local storage, not in process memory.
app.get('/api/tracker/habits', (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.json({
    status: 'ok',
    canonicalTemplates: [
      { id: 'template_study', name: 'Study', defaultGoal: 60, unit: 'mins', order: 0 },
      { id: 'template_reading', name: 'Reading', defaultGoal: 30, unit: 'mins', order: 1 },
      { id: 'template_workout', name: 'Workout', defaultGoal: 45, unit: 'mins', order: 2 }
    ],
    units: ['mins', 'pages', 'reps', 'km', 'chapters', 'sets'],
    goalPresets: [15, 30, 45, 60, 90, 120]
  });
});

// API Route 7: Ultra-Fast Tracker Batch Sync & Consistency Analytics
app.post('/api/tracker/sync', (req: Request, res: Response) => {
  const habits = Array.isArray(req.body?.habits) ? req.body.habits.slice(0, 40) : null;

  if (!habits) {
    return res.status(400).json({ error: 'Habits must be an array' });
  }

  const now = new Date();
  const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

  let totalGoalsToday = 0;
  let completedGoalsToday = 0;
  let totalMinutesLoggedToday = 0;

  const sanitized = habits.map((h: any, idx: number) => {
    const habitName = String(h.habitName || 'Routine').trim().slice(0, 60);
    const completedDates = Array.isArray(h.completedDates) ? h.completedDates : [];
    const targetValue = typeof h.targetValue === 'number' && h.targetValue > 0 ? h.targetValue : 30;
    const targetUnit = typeof h.targetUnit === 'string' && h.targetUnit.trim() ? h.targetUnit.trim().slice(0, 20) : 'mins';
    const dailyProgress = h.dailyProgress && typeof h.dailyProgress === 'object' ? h.dailyProgress : {};

    const todayVal = typeof dailyProgress[todayStr] === 'number'
      ? dailyProgress[todayStr]
      : (completedDates.includes(todayStr) ? targetValue : 0);

    totalGoalsToday += 1;
    if (todayVal >= targetValue || completedDates.includes(todayStr)) {
      completedGoalsToday += 1;
    }
    if (targetUnit === 'mins') {
      totalMinutesLoggedToday += todayVal;
    }

    return {
      id: h.id || `habit_${Date.now()}_${idx}`,
      habitName,
      completedDates,
      targetValue,
      targetUnit,
      dailyProgress,
      order: typeof h.order === 'number' ? h.order : idx,
      createdAt: h.createdAt || new Date().toISOString()
    };
  });

  const completionRate = totalGoalsToday > 0 ? Math.round((completedGoalsToday / totalGoalsToday) * 100) : 0;

  res.json({
    status: 'ok',
    syncedCount: sanitized.length,
    todayStr,
    analytics: {
      totalHabits: totalGoalsToday,
      completedGoalsToday,
      totalMinutesLoggedToday,
      completionRate
    },
    habits: sanitized
  });
});

// Theme-Aware Dynamic Web App Manifest
app.get('/manifest.json', (req: Request, res: Response) => {
  const isLight = req.query.theme === 'light';
  const themeColor = isLight ? '#F8FAFC' : '#090D16';
  const bgColor = isLight ? '#F8FAFC' : '#090D16';

  res.setHeader('Content-Type', 'application/manifest+json');
  res.json({
    id: '/',
    name: 'StudyHub - Aesthetic Focus Sanctuary',
    short_name: 'StudyHub',
    description: 'A modern, deliberate focus sanctuary with real-time room presence, synchronized audio environments, AI mentor, and active recall tests.',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    orientation: 'portrait-primary',
    background_color: bgColor,
    theme_color: themeColor,
    icons: [
      {
        src: isLight ? '/favicon-light.svg' : '/favicon.svg',
        sizes: '64x64 32x32 24x24 16x16',
        type: 'image/svg+xml',
        purpose: 'any'
      },
      {
        src: '/pwa-icon.svg',
        sizes: '192x192 512x512',
        type: 'image/svg+xml',
        purpose: 'any maskable'
      }
    ],
    categories: ['productivity', 'education']
  });
});

// Static media assets with optimized byte-range and cache headers
app.use('/videos', express.static(path.resolve('public/videos'), {
  maxAge: '7d',
  setHeaders: (res) => {
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
  }
}));

// Vite Middleware for Development and Static Serving for Production
async function startServer() {
  const port = 3000;

  if (process.env.NODE_ENV === 'production' && fs.existsSync(path.resolve('dist'))) {
    app.use(express.static(path.resolve('dist')));
    app.get('/*splat', (_req: Request, res: Response) => {
      res.sendFile(path.resolve('dist', 'index.html'));
    });
  } else {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa'
    });
    app.use(vite.middlewares);
  }

  app.listen(port, '0.0.0.0', () => {
    console.log(`StudyHub full-stack server running on http://0.0.0.0:${port}`);
  });
}

startServer();
