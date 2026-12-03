// Netlify Function & Express AI Handler: /.netlify/functions/ai
// 100% Online, All-Subject Gemini AI backend for CapyStudy
// Supports standard Google AI Studio keys ("AQ." and "AIza") via generativelanguage.googleapis.com
// using the x-goog-api-key header, plus Netlify AI Gateway when GOOGLE_GEMINI_BASE_URL is configured.

import { GoogleGenAI } from '@google/genai';

const GEMINI_DIRECT_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-flash-latest',
  'gemini-2.5-flash'
];
const GEMINI_GATEWAY_MODELS = ['gemini-flash-latest', 'gemini-3.1-flash-lite', 'gemini-3.8-flash'];
const DIRECT_FETCH_TIMEOUT_MS = 16000;
const RETRY_DELAY_MS = 400;

const LMS_CLUTTER_EXACT = new Set([
  'skip to main content', 'skip to navigation', 'skip to content', 'skip navigation', 'main content',
  'toggle navigation', 'open navigation', 'close navigation', 'dashboard', 'site home', 'my courses',
  'courses', 'calendar', 'private files', 'content bank', 'notifications', 'messages', 'grades',
  'participants', 'competencies', 'badges', 'profile', 'preferences', 'log in', 'login', 'log out',
  'logout', 'sign in', 'sign out', 'back to course', 'back to top', 'previous activity', 'next activity',
  'previous', 'next', 'mark as done', 'done', 'completed', 'in progress', 'not started', 'download',
  'download pdf', 'print', 'print page', 'share', 'help', 'search', 'menu', 'home', 'settings',
  'table of contents', 'collapse all', 'expand all', 'jump to...', 'jump to', 'turn editing on',
  'course index', 'open course index', 'close course index', 'accessibility', 'contact support',
  'privacy policy', 'terms of service', 'submit', 'check answers', 'reset'
]);

function stripLmsClutter(rawText) {
  if (!rawText || typeof rawText !== 'string') return '';
  let text = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  text = text.replace(/([A-Za-z])-\s*\n\s*([a-z])/g, '$1$2');

  const kept = [];
  for (const rawLine of text.split('\n')) {
    const line = rawLine.replace(/[ \t]+/g, ' ').trim();
    if (!line) { kept.push(''); continue; }
    const lower = line.toLowerCase().replace(/[•|·›»]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (LMS_CLUTTER_EXACT.has(lower)) continue;
    if (/^(skip|jump)\s+to\s+/i.test(lower)) continue;
    if (/^(sy|ay)\s*\d{4}[-/–]\d{1,4}(@[a-z0-9_-]+)?$/i.test(line)) continue;
    if (/^[A-Z0-9]{2,12}[-_][A-Z0-9]{1,8}@[A-Z0-9_-]{2,}$/i.test(line)) continue;
    if (/^(home|dashboard|my courses|courses|site home)\s*([/>›»|]\s*[^/>›»|]+)+$/i.test(line)) continue;
    if ((line.match(/\s[/>›»|]\s/g) || []).length >= 2 && line.length < 110) continue;
    if (/^page\s+\d+(\s*(of|\/)\s*\d+)?$/i.test(lower)) continue;
    if (/^[-–—]\s*\d{1,4}\s*[-–—]$/.test(line)) continue;
    if (/^\d{1,4}\s*\/\s*\d{1,4}$/.test(line)) continue;
    if (/^\d{1,4}$/.test(line)) continue;
    if (/^(©|copyright)\s*\d{4}/i.test(lower)) continue;
    if (/^all rights reserved\.?$/i.test(lower)) continue;
    if (/^you are logged in as\b/i.test(lower)) continue;
    if (/^powered by (moodle|canvas|blackboard|brightspace|google classroom)/i.test(lower)) continue;
    kept.push(line);
  }

  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function getEnvVar(name) {
  const fromNetlify = typeof Netlify !== 'undefined' && Netlify?.env?.get
    ? Netlify.env.get(name)
    : '';
  return String(fromNetlify || process.env[name] || '').trim();
}

function getDirectGeminiEndpoint(modelName = GEMINI_DIRECT_MODELS[0]) {
  return `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent`;
}

async function sendDirectRequest(cleanKey, modelName, { systemInstruction, contents, generationConfig }) {
  const url = getDirectGeminiEndpoint(modelName);
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), DIRECT_FETCH_TIMEOUT_MS);

  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': cleanKey
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemInstruction }] },
        contents,
        generationConfig
      }),
      signal: controller.signal
    });
  } catch (err) {
    if (err?.name === 'AbortError') {
      const timeoutErr = new Error('Study Guide error (504): Request timed out while generating cards. Please try again!');
      timeoutErr.status = 504;
      timeoutErr.isTimeout = true;
      timeoutErr.details = `Timed out after ${DIRECT_FETCH_TIMEOUT_MS}ms on ${modelName}`;
      throw timeoutErr;
    }
    const netErr = new Error(`Study Guide error (502): ${err?.message || 'Network error while reaching service.'}`);
    netErr.status = 502;
    throw netErr;
  } finally {
    clearTimeout(timeoutId);
  }

  if (!res.ok) {
    const errBody = await res.text().catch(() => '');
    let googleMsg = '';
    try {
      const parsed = JSON.parse(errBody);
      googleMsg = parsed?.error?.message || '';
    } catch {
      googleMsg = errBody.slice(0, 260).trim();
    }
    const status = res.status;
    const error = new Error(googleMsg ? `Study Guide error (${status}): ${googleMsg}` : `Study Guide error (${status}).`);
    error.status = status;
    error.details = googleMsg || errBody.slice(0, 260);
    throw error;
  }

  const rawBody = await res.text();
  const data = safeParseJson(rawBody);
  const textOut = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!textOut) {
    const error = new Error('Study Guide returned an empty response. Please try again!');
    error.status = 502;
    throw error;
  }
  return textOut;
}

async function callDirectKey(apiKey, { systemInstruction, contents, generationConfig }) {
  const cleanKey = String(apiKey || '').trim();
  // Never attach thinkingConfig so gemini-3.5-flash-lite succeeds on the very first call without a wasted 400 retry
  const cleanGenConfig = { ...generationConfig };
  delete cleanGenConfig.thinkingConfig;

  let lastErr = null;
  for (let i = 0; i < GEMINI_DIRECT_MODELS.length; i++) {
    const modelName = GEMINI_DIRECT_MODELS[i];
    try {
      return await sendDirectRequest(cleanKey, modelName, {
        systemInstruction,
        contents,
        generationConfig: cleanGenConfig
      });
    } catch (err) {
      lastErr = err;
      // Stop early ONLY on invalid/unauthorized key errors
      if (err?.status === 401 || err?.status === 403) {
        throw err;
      }
      const hasNext = i < GEMINI_DIRECT_MODELS.length - 1;
      if (hasNext && (err?.isTimeout || err?.status === 503 || err?.status === 429)) {
        await new Promise(r => setTimeout(r, RETRY_DELAY_MS));
      }
    }
  }
  throw lastErr || new Error('Study Guide error: could not reach the service. Please try again!');
}

async function callNetlifyGateway({ systemInstruction, contents, generationConfig }) {
  const ai = new GoogleGenAI({});
  const baseConfig = {
    systemInstruction,
    temperature: generationConfig.temperature,
    maxOutputTokens: generationConfig.maxOutputTokens
  };
  if (generationConfig.responseMimeType) baseConfig.responseMimeType = generationConfig.responseMimeType;
  if (generationConfig.responseSchema) baseConfig.responseSchema = generationConfig.responseSchema;

  // Disable slow hidden thinking tokens so structured JSON chunks return in ~3-7s (well under Netlify's 30s timeout)
  const fastConfig = {
    ...baseConfig,
    thinkingConfig: { thinkingBudget: 0 }
  };

  let lastErr = null;
  for (const modelName of GEMINI_GATEWAY_MODELS) {
    try {
      const response = await ai.models.generateContent({
        model: modelName,
        contents,
        config: fastConfig
      });
      const textOut = response?.text;
      if (textOut) return textOut;
    } catch (err) {
      // If a model rejects thinkingBudget=0, retry that model once with baseConfig
      try {
        const response2 = await ai.models.generateContent({
          model: modelName,
          contents,
          config: baseConfig
        });
        const textOut2 = response2?.text;
        if (textOut2) return textOut2;
      } catch (err2) {
        lastErr = err2;
      }
      if (!lastErr) lastErr = err;
    }
  }
  throw lastErr || new Error('Gemini AI Gateway returned an empty response. Please try again!');
}

async function callGeminiWithFallback(backupKey, requestSpec) {
  const cleanBackup = String(backupKey || '').trim();
  const serverKey = getEnvVar('GEMINI_API_KEY');
  const gatewayBaseUrl = getEnvVar('GOOGLE_GEMINI_BASE_URL');

  const attempts = [];
  if (cleanBackup) {
    attempts.push(() => callDirectKey(cleanBackup, requestSpec));
  }
  if (serverKey) {
    if (gatewayBaseUrl) {
      attempts.push(() => callNetlifyGateway(requestSpec));
    } else if (serverKey !== cleanBackup) {
      attempts.push(() => callDirectKey(serverKey, requestSpec));
    }
  }

  let lastError = null;
  for (const runAttempt of attempts) {
    try {
      return await runAttempt();
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error('No Gemini API key available.');
}

function repairTruncatedJson(candidate) {
  let s = String(candidate || '').trim();
  if (!s) return null;

  let inString = false;
  let escaped = false;
  const stack = [];
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
    } else {
      if (ch === '"') inString = true;
      else if (ch === '{') stack.push('}');
      else if (ch === '[') stack.push(']');
      else if ((ch === '}' || ch === ']') && stack.length && stack[stack.length - 1] === ch) {
        stack.pop();
      }
    }
  }

  let fixed = s;
  if (inString) {
    if (fixed.endsWith('\\')) fixed = fixed.slice(0, -1);
    fixed += '"';
  }
  // Remove dangling trailing commas or incomplete key-value stubs
  fixed = fixed.replace(/,\s*"[^"]*"\s*:\s*$/, '');
  fixed = fixed.replace(/,\s*$/, '');
  fixed = fixed.replace(/:\s*$/, ': ""');

  if (stack.length) {
    fixed += stack.slice().reverse().join('');
  }
  try {
    return JSON.parse(fixed);
  } catch {
    return null;
  }
}

function safeParseJson(rawText) {
  let str = String(rawText || '').trim();
  if (!str) return null;
  // Strip accidental markdown code fences
  str = str.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  try {
    return JSON.parse(str);
  } catch {
    const start = str.indexOf('{');
    if (start === -1) return null;
    const end = str.lastIndexOf('}');
    if (end > start) {
      try {
        return JSON.parse(str.slice(start, end + 1));
      } catch { /* fall through to repair */ }
    }
    const repaired = repairTruncatedJson(str.slice(start));
    if (repaired) return repaired;
    if (end > start) {
      return repairTruncatedJson(str.slice(start, end + 1));
    }
    return null;
  }
}

function flattenCardCandidates(raw) {
  if (!raw || typeof raw !== 'object') return [];
  const root = (raw.result && typeof raw.result === 'object')
    ? raw.result
    : ((raw.data && typeof raw.data === 'object') ? raw.data : raw);

  const buckets = [
    root.cards,
    root.conceptCards,
    root.concepts,
    root.studyCards,
    root.items,
    root.tables,
    root.sections
  ];

  const out = [];
  const pushNested = (val) => {
    if (!val) return;
    if (Array.isArray(val)) {
      for (const item of val) pushNested(item);
    } else if (typeof val === 'object') {
      out.push(val);
    }
  };

  for (const b of buckets) pushNested(b);
  return out;
}

function normalizeImportantWords(rawWords) {
  if (!Array.isArray(rawWords)) return [];
  return rawWords.map((w) => {
    if (typeof w === 'string') {
      const parts = w.split(/\s*(?:[:=—–-]|→)\s*/);
      const word = (parts[0] || '').trim();
      const meaning = parts.slice(1).join(' — ').trim();
      return word ? { word, meaning: meaning || 'Key term to remember for exams.' } : null;
    }
    if (w && typeof w === 'object') {
      const word = String(w.word || w.term || w.name || w.keyword || '').trim();
      const meaning = String(w.meaning || w.simpleMeaning || w.definition || w.answer || '').trim();
      if (!word) return null;
      return { word, meaning: meaning || 'Key term to remember for exams.' };
    }
    return null;
  }).filter(Boolean).slice(0, 6);
}

function normalizeAiCard(c, idx) {
  if (!c || typeof c !== 'object') return null;

  const rawRows = Array.isArray(c.rows) ? c.rows : (Array.isArray(c.tableRows) ? c.tableRows : []);
  const rawType = String(c.type || c.kind || '').toLowerCase().trim();
  const isTable = rawType === 'table' || rawRows.length > 0;

  if (isTable) {
    const rows = rawRows.map((r) => {
      if (!r || typeof r !== 'object') return null;
      const item = String(r.item || r.name || r.term || r.title || '').trim();
      const simpleMeaning = String(r.simpleMeaning || r.meaning || r.explanation || r.description || '').trim();
      const everydayExample = String(r.everydayExample || r.example || r.simpleExample || '').trim();
      const examKeyword = String(r.examKeyword || r.keyword || r.cue || item).trim();
      if (!item && !simpleMeaning) return null;
      return {
        item: item || examKeyword || 'Item',
        simpleMeaning: simpleMeaning || everydayExample || item,
        everydayExample: everydayExample || '',
        examKeyword: examKeyword || item
      };
    }).filter(Boolean);

    if (rows.length === 0) return null;

    const title = String(c.title || c.cardTitle || c.tableTitle || c.heading || `Comparison Table ${idx + 1}`).trim();
    const acronym = String(c.acronym || c.memoryAcronym || '').trim();
    return {
      kind: 'table',
      type: 'table',
      cardTitle: title,
      title,
      cardType: 'Comparison Table',
      memoryAcronym: acronym,
      acronym,
      rows
    };
  }

  const title = String(c.title || c.cardTitle || c.sectionTitle || c.heading || c.term || c.name || '').trim();
  const meaning = String(c.meaning || c.simpleMeaning || c.easyExplanation || c.explanation || c.definition || '').trim();
  const example = String(c.example || c.simpleExample || c.everydayExample || c.realLifeExample || '').trim();
  if (!title && !meaning) return null;

  const finalTitle = title || `Concept ${idx + 1}`;
  const finalMeaning = meaning || example || finalTitle;
  const rawKeywords = Array.isArray(c.keywords)
    ? c.keywords
    : (Array.isArray(c.examKeywords) ? c.examKeywords : []);
  const keywords = rawKeywords.map(k => String(k || '').trim()).filter(Boolean).slice(0, 6);

  const importantWords = normalizeImportantWords(c.importantWords || c.keyTerms || c.terms);
  const examQuestion = String(c.examQuestion || `What is ${finalTitle}?`).trim();
  const examAnswer = String(c.examAnswer || finalMeaning).trim();
  const examCue = String(c.examCue || `If asked: "${examQuestion}" → Answer: ${examAnswer}`).trim();
  const whoAndWhat = String(c.whoAndWhat || '').trim();

  return {
    kind: 'concept',
    type: 'concept',
    cardTitle: finalTitle,
    title: finalTitle,
    cardType: String(c.cardType || 'Concept').trim(),
    simpleMeaning: finalMeaning,
    meaning: finalMeaning,
    importantWords,
    simpleExample: example,
    example,
    examKeywords: keywords.length ? keywords : [finalTitle],
    keywords: keywords.length ? keywords : [finalTitle],
    whoAndWhat,
    examQuestion,
    examAnswer,
    examCue
  };
}

function normalizeAiCards(parsed) {
  const candidates = flattenCardCandidates(parsed);
  return candidates.map((c, idx) => normalizeAiCard(c, idx)).filter(Boolean);
}

async function handleSimplify(body, backupKey) {
  const rawText = String(body.rawText || '').trim();
  if (rawText.length < 15) {
    return Response.json({ ok: false, error: 'Please paste or upload a bit more lesson text first!' }, { status: 400 });
  }

  const cleanedText = stripLmsClutter(rawText);
  const preferredSubject = String(body.subject || '').trim();
  const preferredTitle = String(body.title || '').trim();
  const chunkIndex = Number(body.chunkIndex) || 1;
  const totalChunks = Number(body.totalChunks) || 1;
  const missingTopics = Array.isArray(body.missingTopics)
    ? body.missingTopics.map(t => String(t || '').trim()).filter(Boolean)
    : [];
  const simplifiedRetry = Boolean(body.simplifiedRetry);

  const systemInstruction = `You are Capy, a warm, encouraging top-student study buddy helping Zukieee ("Babyyy") study ANY academic subject over coffee (IT, Science, Nursing, History, English, Business, Law, Psychology, Math, Criminology, Education, Philosophy, Arts, etc.).
NEVER dump raw pasted textbook paragraphs or stiff academic wording onto cards!

STRICT ZERO-OMISSION RULE:
- You are NOT summarizing—you are translating 100% of every line in this chunk into easy study cards and tables.
- Every single heading, subheading, scholar/author, year, Latin/Greek etymology/root word, definition, law/article/section, formula, stage, and EVERY SINGLE ITEM inside numbered or bulleted lists (e.g., 3 views, 3 basic lines, 4 natures, 2 forms of victim, 3 divisions, 6 perspectives, 6 sub-areas, types, classifications, steps) MUST appear in your output.
- NEVER skip a small list (even a 2-item list!) and NEVER merge distinct items into a vague summary.
- Put ANY list of 2+ items into a Comparison Table (kind="table") so EVERY SINGLE ITEM has its own row with Simple Meaning, Everyday Example ("For example: ..."), and Exam Keyword!
- NEVER return an empty cards[] array! Every chunk MUST produce at least 1 rich study card or table.

Strict Formatting Rules:
1. subjectName: Auto-detect the real academic subject accurately from the content unless the user specified one.
2. lessonTitle: Create a crisp, natural title for this study guide unless the user specified one.
3. overallSummary: 1–2 warm, friendly everyday sentences summarizing the big picture of this section.
4. cheatSheet (⚡ 1-Minute Exam Cheat Sheet — crisp 1-line bullets):
   - scholars[]: EVERY theorist, scholar, author, scientist, or historical figure + year mentioned, paired with a crisp 1-line exam answer of what they defined, coined, or proposed.
   - lawsFormulas[]: EVERY law/article/section/amendment, Latin/Greek root word/etymology, scientific/math formula, rule, or equation mentioned, paired with its crisp 1-line meaning.
   - enumerations[]: EVERY grouped list (2+ items), classification, school of thought, stage, nature, form, division, or step sequence.
   - keyTerms[]: EVERY key term, etymology, or concept with a crisp 1-line plain-English answer.
5. cards[] — ordered top-to-bottom covering 100% of EVERY line in this chunk:
   - Use kind="concept" for individual definitions, Latin/Greek root words, theorists/authors, laws/sections, rules, or formulas:
     * cardTitle: clear natural title (e.g. "Latin Root: Crimen & Logia", "Photosynthesis", "Article III, Section 1", "👤 Sutherland & Cressey (1934)")
     * cardType: "Definition", "Etymology", "Who & What", "Law / Rule", "Formula", or "Concept"
     * simpleMeaning: 1–2 short, crystal-clear everyday sentences (warm coffee-chat English, zero heavy academic jargon!)
     * importantWords: 2–4 key terms/words from this concept defined in super simple everyday words [{ word, meaning }]
     * simpleExample: ONE concrete, relatable real-life scenario specific to that exact concept starting with "For example: ..." (never generic placeholders!)
     * examQuestion: crisp likely exam question ("If asked...")
     * examAnswer: direct 1-line exam answer
     * examKeywords: 2–5 exact highlighted trigger words/names/years/roots/articles/formulas
     * whoAndWhat: "Name (Year) → 1-line exam answer" if tied to a person, else ""
   - Use kind="table" whenever ANY list of 2 or more related items, forms, natures, views, classifications, schools, perspectives, divisions, sub-areas, stages, types, or steps appears:
     * cardTitle: clean group title (keeping the exact count/heading, e.g. "3 Views of Crime", "4 Natures of Criminology", "2 Forms of Victim", "6 Perspectives", "6 Sub-Areas of Criminology")
     * cardType: "Comparison Table"
     * memoryAcronym: whenever 3–6 items exist in the table, include a catchy memory acronym mapping each letter to its item (e.g. "🧠 Quick Memory Trick (A-S-D-N): A = Applied · S = Social · D = Dynamic · N = Nationalistic"), else ""
     * rows[]: EVERY SINGLE ITEM in the list with { item, simpleMeaning (1 crisp everyday sentence), everydayExample ("For example: ..." concrete scenario), examKeyword (1–4 punchy exam trigger words) }
6. flashcards[]: 4 to 10 plain-English study flashcards covering the key concepts, root words, laws/formulas, theorists, and table items from this chunk.
7. quiz[]: 3 to 8 multiple-choice questions (4 distinct options, 0-based correctIndex, crisp 1-line explanation, fromKnowledgeCheck boolean):
   - IMPORTANT KNOWLEDGE CHECK SOLVER: If the text contains ANY embedded quiz, practice, or "Knowledge Check" questions with options (Option A/B/C/D, A./B./C./D., a)/b)/c)/d)):
     * Remove those raw option lists from cards[] (NEVER clutter study cards with raw A/B/C/D lists!).
     * Solve EVERY embedded question accurately using the lesson content, and put it FIRST in quiz[] with fromKnowledgeCheck=true and a crisp 1-line explanation.
     * Then add newly generated exam-style MCQs (fromKnowledgeCheck=false) covering the concepts in this chunk.`;

  const missingFocusNote = missingTopics.length
    ? `\nMUST CREATE DEDICATED CARDS/TABLES FOR EACH OF THESE SPECIFIC SUBTOPICS (DO NOT SKIP A SINGLE ONE):\n${missingTopics.map((t, i) => `${i + 1}. ${t}`).join('\n')}\n`
    : '';

  const chunkContextNote = totalChunks > 1
    ? `This is focused micro-part ${chunkIndex} of ${totalChunks} of a larger module. Translate 100% of EVERY line, heading, root word, scholar, and list item in this part into cards[] without skipping anything!`
    : `Translate 100% of EVERY line, heading, root word, scholar, and list item in these notes into cards[] without skipping anything!`;

  const userPrompt = `Preferred Subject (auto-detect if blank): ${preferredSubject || '(auto-detect)'}
Preferred Lesson Title (auto-generate if blank): ${preferredTitle || '(auto-generate)'}
${chunkContextNote}${missingFocusNote}

CRITICAL ZERO-OMISSION REQUIREMENTS:
- You are NOT summarizing—cover EVERY heading, subheading, etymology/root word, author + year, definition, and EVERY item in any 2+ item list!
- Put EVERY list of 2+ items into a Comparison Table (kind="table") with ALL rows so NO item is skipped or merged.
- Include 2–4 importantWords ({ word, meaning }) on every Concept Card.
- NEVER return empty arrays for cards, flashcards, or quiz!
- Extract & solve EVERY embedded Knowledge Check MCQ into quiz[] with fromKnowledgeCheck=true.

NOTES TO TRANSLATE (100% COVERAGE):
${cleanedText.slice(0, 18000)}`;

  const responseSchema = {
    type: 'OBJECT',
    properties: {
      subjectName: { type: 'STRING' },
      lessonTitle: { type: 'STRING' },
      overallSummary: { type: 'STRING' },
      cheatSheet: {
        type: 'OBJECT',
        properties: {
          scholars: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: { who: { type: 'STRING' }, what: { type: 'STRING' } },
              required: ['who', 'what']
            }
          },
          lawsFormulas: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: { item: { type: 'STRING' }, meaning: { type: 'STRING' } },
              required: ['item', 'meaning']
            }
          },
          enumerations: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: {
                title: { type: 'STRING' },
                items: { type: 'ARRAY', items: { type: 'STRING' } }
              },
              required: ['title', 'items']
            }
          },
          keyTerms: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: { term: { type: 'STRING' }, answer: { type: 'STRING' } },
              required: ['term', 'answer']
            }
          }
        },
        required: ['scholars', 'lawsFormulas', 'enumerations', 'keyTerms']
      },
      cards: {
        type: 'ARRAY',
        minItems: 1,
        items: {
          type: 'OBJECT',
          properties: {
            kind: { type: 'STRING', enum: ['concept', 'table'] },
            cardTitle: { type: 'STRING' },
            cardType: { type: 'STRING' },
            simpleMeaning: { type: 'STRING' },
            importantWords: {
              type: 'ARRAY',
              items: {
                type: 'OBJECT',
                properties: {
                  word: { type: 'STRING' },
                  meaning: { type: 'STRING' }
                },
                required: ['word', 'meaning']
              }
            },
            simpleExample: { type: 'STRING' },
            examKeywords: { type: 'ARRAY', items: { type: 'STRING' } },
            whoAndWhat: { type: 'STRING' },
            examQuestion: { type: 'STRING' },
            examAnswer: { type: 'STRING' },
            memoryAcronym: { type: 'STRING' },
            rows: {
              type: 'ARRAY',
              items: {
                type: 'OBJECT',
                properties: {
                  item: { type: 'STRING' },
                  simpleMeaning: { type: 'STRING' },
                  everydayExample: { type: 'STRING' },
                  examKeyword: { type: 'STRING' }
                },
                required: ['item', 'simpleMeaning', 'everydayExample', 'examKeyword']
              }
            }
          },
          required: ['kind', 'cardTitle', 'cardType']
        }
      },
      flashcards: {
        type: 'ARRAY',
        minItems: 2,
        items: {
          type: 'OBJECT',
          properties: { front: { type: 'STRING' }, back: { type: 'STRING' } },
          required: ['front', 'back']
        }
      },
      quiz: {
        type: 'ARRAY',
        minItems: 2,
        items: {
          type: 'OBJECT',
          properties: {
            question: { type: 'STRING' },
            options: { type: 'ARRAY', items: { type: 'STRING' } },
            correctIndex: { type: 'INTEGER' },
            explanation: { type: 'STRING' },
            fromKnowledgeCheck: { type: 'BOOLEAN' }
          },
          required: ['question', 'options', 'correctIndex', 'explanation', 'fromKnowledgeCheck']
        }
      }
    },
    required: ['subjectName', 'lessonTitle', 'overallSummary', 'cheatSheet', 'cards', 'flashcards', 'quiz']
  };

  let parsed = null;
  let normalizedCards = [];

  if (!simplifiedRetry) {
    const jsonText = await callGeminiWithFallback(backupKey, {
      systemInstruction,
      contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        temperature: 0.2,
        maxOutputTokens: 8192,
        responseSchema
      }
    });
    parsed = safeParseJson(jsonText) || {};
    normalizedCards = normalizeAiCards(parsed);
  }

  // Automatic 1-time simplified retry if the model ever returns 0 cards (or when simplifiedRetry is requested)
  if (normalizedCards.length === 0) {
    const retryPrompt = `Turn EVERY heading, definition, scholar, and list in the notes below into JSON study cards inside "cards".
Return ONLY valid JSON with:
{
  "subjectName": "${preferredSubject || 'General Studies'}",
  "lessonTitle": "${preferredTitle || 'Study Guide'}",
  "overallSummary": "1-2 friendly sentences",
  "cheatSheet": { "scholars": [], "lawsFormulas": [], "enumerations": [], "keyTerms": [] },
  "cards": [
    {
      "kind": "concept",
      "cardTitle": "Topic Title",
      "cardType": "Concept",
      "simpleMeaning": "1-2 simple everyday sentences",
      "importantWords": [{ "word": "Term", "meaning": "Simple meaning" }],
      "simpleExample": "For example: concrete real-life scenario",
      "examQuestion": "What is ...?",
      "examAnswer": "Direct 1-line answer",
      "examKeywords": ["keyword1", "keyword2"],
      "whoAndWhat": ""
    },
    {
      "kind": "table",
      "cardTitle": "List Title",
      "cardType": "Comparison Table",
      "memoryAcronym": "",
      "rows": [{ "item": "Item 1", "simpleMeaning": "Simple meaning", "everydayExample": "For example: ...", "examKeyword": "Keyword" }]
    }
  ],
  "flashcards": [{ "front": "Question?", "back": "Answer" }],
  "quiz": [{ "question": "Question?", "options": ["A", "B", "C", "D"], "correctIndex": 0, "explanation": "Why.", "fromKnowledgeCheck": false }]
}
${missingFocusNote}
NOTES:
${cleanedText.slice(0, 14000)}`;

    const retryText = await callGeminiWithFallback(backupKey, {
      systemInstruction: 'You are Capy, a warm study buddy. ALWAYS return non-empty JSON cards[] covering every topic and list in the notes.',
      contents: [{ role: 'user', parts: [{ text: retryPrompt }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        temperature: 0.2,
        maxOutputTokens: 8192
      }
    });
    const retryParsed = safeParseJson(retryText) || {};
    const retryCards = normalizeAiCards(retryParsed);
    if (retryCards.length > 0) {
      parsed = retryParsed;
      normalizedCards = retryCards;
    }
  }

  if (normalizedCards.length === 0) {
    return Response.json({
      ok: false,
      error: 'Study Guide error: returned 0 study cards for this section — please retry once more!'
    }, { status: 502 });
  }

  const cs = parsed?.cheatSheet && typeof parsed.cheatSheet === 'object' ? parsed.cheatSheet : {};

  return Response.json({
    ok: true,
    cleanedText,
    result: {
      subject: preferredSubject || parsed.subjectName || parsed.subject || 'General Studies',
      title: preferredTitle || parsed.lessonTitle || parsed.title || 'Study Guide',
      overallSummary: parsed.overallSummary || '',
      cheatSheet: {
        scholars: Array.isArray(cs.scholars) ? cs.scholars : [],
        lawsFormulas: Array.isArray(cs.lawsFormulas) ? cs.lawsFormulas : [],
        enumerations: Array.isArray(cs.enumerations) ? cs.enumerations : [],
        keyTerms: Array.isArray(cs.keyTerms) ? cs.keyTerms : []
      },
      cards: normalizedCards,
      flashcards: Array.isArray(parsed.flashcards) ? parsed.flashcards : [],
      quiz: Array.isArray(parsed.quiz) ? parsed.quiz : []
    }
  });
}

async function handleTutor(body, backupKey) {
  const question = String(body.question || '').trim();
  const mod = body.module || {};
  const history = Array.isArray(body.history) ? body.history : [];

  if (!question) {
    return Response.json({ ok: false, error: 'Please type a question for Capy Tutor!' }, { status: 400 });
  }

  const cardsDigest = (Array.isArray(mod.cards) ? mod.cards : []).map((c, idx) => {
    if (c.kind === 'table') {
      return `Table ${idx + 1} (${c.cardTitle}):\n` + (c.rows || []).map(r => `- ${r.item}: ${r.simpleMeaning} (Keyword: ${r.examKeyword})`).join('\n');
    }
    return `Card ${idx + 1} (${c.cardTitle}): ${c.simpleMeaning} | Example: ${c.simpleExample} | Exam Cue: ${c.examQuestion} -> ${c.examAnswer}`;
  }).join('\n');

  const systemInstruction = `You are Capy Tutor, a cute, warm, patient study buddy helping Zukieee ("Babyyy") study any subject over coffee.
Explain things in short, crystal-clear, comforting everyday language with zero intimidating jargon. Use concrete everyday examples whenever helpful.
Base your answers accurately on the full lesson context below:

Lesson Title: ${mod.title || 'Study Lesson'}
Subject: ${mod.subject || 'General Studies'}
--- STUDY CARDS & TABLES ---
${cardsDigest.slice(0, 24000)}
--- FULL ORIGINAL NOTES ---
${String(mod.originalText || '').slice(0, 26000)}`;

  const contents = [];
  for (const msg of history.slice(-6)) {
    if (msg && msg.text) {
      contents.push({
        role: msg.role === 'user' ? 'user' : 'model',
        parts: [{ text: String(msg.text) }]
      });
    }
  }
  contents.push({ role: 'user', parts: [{ text: question }] });

  const reply = await callGeminiWithFallback(backupKey, {
    systemInstruction,
    contents,
    generationConfig: { temperature: 0.55, maxOutputTokens: 700 }
  });

  return Response.json({ ok: true, reply: reply.trim() });
}

async function webHandler(req) {
  const serverKey = getEnvVar('GEMINI_API_KEY');
  const gatewayActive = Boolean(serverKey && getEnvVar('GOOGLE_GEMINI_BASE_URL'));

  if (req.method === 'GET') {
    return Response.json({
      ok: true,
      serverConfigured: Boolean(serverKey),
      gatewayActive,
      model: gatewayActive ? GEMINI_GATEWAY_MODELS[0] : GEMINI_DIRECT_MODELS[0]
    });
  }

  if (req.method !== 'POST') {
    return Response.json({ ok: false, error: 'Method not allowed' }, { status: 405 });
  }

  let body;
  try {
    body = await req.json();
  } catch {
    return Response.json({ ok: false, error: 'Invalid JSON request body' }, { status: 400 });
  }

  const backupKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';

  if (!backupKey && !serverKey) {
    return Response.json({
      ok: false,
      errorCode: 'NO_API_KEY',
      error: 'Almost ready! Open Study Preferences to add an optional backup access key.'
    }, { status: 400 });
  }

  try {
    if (body.action === 'simplify') {
      return await handleSimplify(body, backupKey);
    }
    if (body.action === 'tutor') {
      return await handleTutor(body, backupKey);
    }
    return Response.json({ ok: false, error: 'Unknown action. Use "simplify" or "tutor".' }, { status: 400 });
  } catch (err) {
    const status = err?.status && err.status >= 400 && err.status < 600 ? err.status : 500;
    return Response.json({
      ok: false,
      error: err.message || 'Study Guide error: something went wrong. Please try again!',
      details: err.details || undefined
    }, { status });
  }
}

export async function handler(event = {}, _context = {}) {
  const method = String(event.httpMethod || 'GET').toUpperCase();
  const headers = new Headers();
  for (const [k, v] of Object.entries(event.headers || {})) {
    if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(', ') : String(v));
  }

  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(event.queryStringParameters || {})) {
    if (v !== undefined) qs.set(k, String(v));
  }
  const queryStr = qs.toString();
  const url = `https://capycrim.local/.netlify/functions/ai${queryStr ? `?${queryStr}` : ''}`;

  const init = { method, headers };
  if (method !== 'GET' && method !== 'HEAD') {
    init.body = event.body || '';
    if (!headers.has('content-type')) headers.set('content-type', 'application/json');
  }

  const webRes = await webHandler(new Request(url, init));
  const outHeaders = {};
  webRes.headers.forEach((v, k) => {
    outHeaders[k] = v;
  });

  return {
    statusCode: webRes.status,
    headers: outHeaders,
    body: await webRes.text()
  };
}

export default webHandler;
