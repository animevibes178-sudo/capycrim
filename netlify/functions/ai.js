// Netlify Function & Express AI Handler: /.netlify/functions/ai
// 100% Online, All-Subject Gemini AI backend for CapyStudy
// Supports standard Google AI Studio keys ("AQ." and "AIza") via generativelanguage.googleapis.com
// using the x-goog-api-key header, plus Netlify AI Gateway when GOOGLE_GEMINI_BASE_URL is configured.

import { GoogleGenAI } from '@google/genai';

const GEMINI_DIRECT_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.5-flash',
  'gemini-flash-latest'
];
const GEMINI_GATEWAY_MODELS = ['gemini-flash-latest', 'gemini-3.1-flash-lite', 'gemini-3.8-flash'];
const DIRECT_FETCH_TIMEOUT_MS = 15000;
const RETRY_DELAY_MS = 350;

const LMS_CLUTTER_EXACT = new Set([
  'skip to main content', 'skip to navigation', 'skip to content', 'skip navigation', 'main content',
  'toggle navigation', 'open navigation', 'close navigation', 'dashboard', 'site home', 'my courses',
  'courses', 'modules', 'assignments', 'announcements', 'syllabus', 'discussions', 'quizzes',
  'people', 'files', 'pages', 'outcomes', 'rubrics', 'attendance', 'zoom', 'library', 'inbox',
  'account', 'calendar', 'private files', 'content bank', 'notifications', 'messages', 'grades',
  'participants', 'competencies', 'badges', 'profile', 'preferences', 'log in', 'login', 'log out',
  'logout', 'sign in', 'sign out', 'back to course', 'back to top', 'previous activity', 'next activity',
  'previous', 'next', 'mark as done', 'done', 'completed', 'in progress', 'not started', 'download',
  'download pdf', 'print', 'print page', 'share', 'help', 'search', 'menu', 'home', 'settings',
  'table of contents', 'collapse all', 'expand all', 'jump to...', 'jump to', 'turn editing on',
  'course index', 'open course index', 'close course index', 'accessibility', 'contact support',
  'privacy policy', 'terms of service', 'submit', 'check answers', 'reset', 'close', 'open', 'cancel',
  'save', 'edit', 'view all', 'load more', 'show more', 'show less'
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
    if (/^https?:\/\/\S+$/i.test(line) || /^www\.\S+$/i.test(line)) continue;
    if (/^(sy|ay)\s*\d{4}[-/–]\d{1,4}(@[a-z0-9_-]+)?$/i.test(line)) continue;
    if (/^[A-Z0-9]{2,12}[-_][A-Z0-9]{1,8}@[A-Z0-9_-]{2,}$/i.test(line)) continue;
    if (/^(home|dashboard|my courses|courses|site home|modules)\s*([/>›»|]\s*[^/>›»|]+)+$/i.test(line)) continue;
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

function cleanGeneratedText(str) {
  if (typeof str !== 'string') return '';
  let out = str;

  // 1. Cut off any 3+ consecutive emoji/pictograph spam run and anything trailing it
  out = out.replace(/(?:[\p{Extended_Pictographic}\uFE0F\u200D]\s*){3,}[\s\S]*$/u, '');

  // 2. Strip leaked pep-talk / cheerleading sentences and nicknames
  const pepPatterns = [
    /\b(?:hey\s+)?babyyy+\b[!,.~]*/gi,
    /\b(?:you['’]?ve\s+got\s+this|you\s+got\s+this)\b[^.!?]*[.!?]?/gi,
    /\blet['’]?s\s+make\s+sure\s+we\s+ace\b[^.!?]*[.!?]?/gi,
    /\blet['’]?s\s+keep\s+going\s+strong\b[^.!?]*[.!?]?/gi,
    /\byou['’]?re\s+doing\s+amazing\b[^.!?]*[.!?]?/gi,
    /\blet['’]?s\s+review\s+the\s+remaining\s+concepts\b[^.!?]*[.!?]?/gi,
    /\bkeep\s+up\s+the\s+great\s+work\b[^.!?]*[.!?]?/gi,
    /\byou['’]?re\s+going\s+to\s+ace\s+this\b[^.!?]*[.!?]?/gi
  ];
  for (const rx of pepPatterns) {
    out = out.replace(rx, '');
  }

  // 3. Collapse repeated phrase loops (3+ words repeated 3+ times in a row)
  out = out.replace(/\b((?:\S+\s+){2,}\S+)(?:\s*[.,;!?-]?\s*\1){2,}/gi, '$1');

  return out.replace(/\s{2,}/g, ' ').replace(/\s+([.,!?;:])/g, '$1').trim();
}

function sanitizeResultStrings(value) {
  if (typeof value === 'string') return cleanGeneratedText(value);
  if (Array.isArray(value)) return value.map(sanitizeResultStrings);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = sanitizeResultStrings(v);
    }
    return out;
  }
  return value;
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

function findLastSentenceSplit(betweenText) {
  const abbrevRx = /\b(?:No|Nos|Art|Sec|s|al|et|Dr|Mr|Mrs|Ms|Prof|St|Vol|p|pp|Ch|Fig|Inc|Ltd|Jr|Sr|vs|v|cf|e\.g|i\.e|R\.A|C\.M\.O|U\.S|Ph\.D)\.$/i;
  let bestIdx = -1;
  for (let i = 0; i < betweenText.length; i++) {
    const ch = betweenText[i];
    if (ch === '\n') {
      bestIdx = i + 1;
      continue;
    }
    if ((ch === '.' || ch === ';' || ch === '!' || ch === '?') && i + 1 < betweenText.length && /\s/.test(betweenText[i + 1])) {
      const prefix = betweenText.slice(Math.max(0, i - 16), i + 1);
      if (ch === '.' && (abbrevRx.test(prefix) || /(?:^|[\s(])[A-Z]\.$/.test(prefix))) {
        continue;
      }
      bestIdx = i + 1;
    }
  }
  return bestIdx;
}

function splitTermString(rawStr) {
  const text = String(rawStr || '').trim();
  if (!text) return [];

  const normalized = text.replace(/\s*-->?\s*/g, ' → ').replace(/\s*→\s*/g, ' → ');

  if (normalized.includes('→')) {
    const parts = normalized.split(' → ');
    if (parts.length >= 2) {
      const entries = [];
      let currentTerm = parts[0].replace(/^[•●◦▪\-*]\s*/, '').trim();

      for (let i = 1; i < parts.length; i++) {
        const seg = parts[i];
        let currentMeaning = '';
        let nextTerm = '';

        if (i === parts.length - 1) {
          currentMeaning = seg.trim();
        } else {
          const splitAt = findLastSentenceSplit(seg);
          if (splitAt !== -1) {
            currentMeaning = seg.slice(0, splitAt).trim();
            nextTerm = seg.slice(splitAt).replace(/^[•●◦▪\-*]\s*/, '').trim();
          } else {
            const m = seg.match(/^([\s\S]+?)\s+([A-Z][A-Za-z0-9\s.,'&/()-]{1,65})$/);
            if (m) {
              currentMeaning = m[1].trim();
              nextTerm = m[2].trim();
            } else {
              currentMeaning = seg.trim();
              nextTerm = '';
            }
          }
        }

        const cleanTerm = currentTerm.replace(/^\*\*|\*\*$/g, '').trim();
        if (cleanTerm) {
          entries.push({
            term: cleanTerm,
            word: cleanTerm,
            meaning: currentMeaning || 'Key term to remember for exams.',
            highlightPhrase: ''
          });
        }
        currentTerm = nextTerm;
      }
      return entries;
    }
  }

  const entries = [];
  for (const seg of normalized.split(/\r?\n+/)) {
    const cleanSeg = seg.replace(/^[•●◦▪\-*]\s*/, '').trim();
    if (!cleanSeg) continue;
    const match = cleanSeg.match(/^([A-Za-z0-9\s.,'&/()-]{2,80}?)\s*(?::|—|–|\s-\s)\s+(.+)$/);
    const term = (match ? match[1] : cleanSeg).replace(/^\*\*|\*\*$/g, '').trim();
    const meaning = (match ? match[2] : 'Key term to remember for exams.').trim();
    if (!term) continue;
    entries.push({ term, word: term, meaning, highlightPhrase: '' });
  }
  return entries;
}

function splitTermEntries(raw) {
  if (!raw) return [];
  const items = Array.isArray(raw) ? raw : [raw];
  const out = [];
  const seen = new Set();

  const pushEntry = (term, meaning, highlightPhrase = '') => {
    const cleanTerm = String(term || '').replace(/^\*\*|\*\*$/g, '').trim();
    const cleanMeaning = String(meaning || '').trim();
    const cleanHl = String(highlightPhrase || '').trim();
    if (!cleanTerm) return;
    const key = cleanTerm.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push({
      term: cleanTerm,
      word: cleanTerm,
      meaning: cleanMeaning || 'Key term to remember for exams.',
      highlightPhrase: cleanHl
    });
  };

  for (const item of items) {
    if (typeof item === 'string') {
      for (const parsed of splitTermString(item)) {
        pushEntry(parsed.term, parsed.meaning, parsed.highlightPhrase);
      }
    } else if (item && typeof item === 'object') {
      const term = String(item.term || item.word || item.name || item.keyword || '').trim();
      const meaning = String(item.meaning || item.simpleMeaning || item.definition || item.answer || '').trim();
      const highlightPhrase = String(item.highlightPhrase || item.highlight || '').trim();
      if (!term && !meaning) continue;
      // If meaning itself accidentally contains extra merged "Term → Definition" entries, split them cleanly!
      if (meaning && /(?:\r?\n+|(?<=[.;!?])\s+)[A-Z0-9][A-Za-z0-9\s.,'&/()-]{1,88}?\s*(?:→|->)\s*/.test(meaning)) {
        const combined = splitTermString(`${term} → ${meaning}`);
        if (combined.length) {
          combined.forEach((entry, idx) => pushEntry(entry.term, entry.meaning, idx === 0 ? highlightPhrase : ''));
          continue;
        }
      }
      pushEntry(term || meaning, meaning || 'Key term to remember for exams.', highlightPhrase);
    }
  }
  return out.slice(0, 12);
}

function normalizeImportantWords(rawWords) {
  return splitTermEntries(rawWords);
}

function normalizeAiCard(c, idx) {
  if (!c || typeof c !== 'object') return null;

  const rawRows = Array.isArray(c.rows) ? c.rows : (Array.isArray(c.tableRows) ? c.tableRows : []);
  const rawType = String(c.type || c.kind || '').toLowerCase().trim();
  const isTable = rawType === 'table' || rawRows.length > 0;
  const whyItMatters = String(c.whyItMatters || c.mainTakeaway || '').trim();
  const memoryTrick = String(c.memoryTrick || c.memoryAcronym || c.acronym || '').trim();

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
    const acronym = String(c.acronym || c.memoryAcronym || memoryTrick || '').trim();
    return {
      kind: 'table',
      type: 'table',
      cardTitle: title,
      title,
      cardType: 'Comparison Table',
      whyItMatters,
      memoryAcronym: acronym,
      acronym,
      memoryTrick: memoryTrick || acronym,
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
    whyItMatters,
    simpleMeaning: finalMeaning,
    meaning: finalMeaning,
    memoryTrick,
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

  const systemInstruction = `You are a clear, friendly, top-student study guide writer for ANY academic subject.
NEVER dump raw pasted textbook paragraphs or stiff academic wording onto cards!

CRITICAL RULES:
1. AUTO-IGNORE "COPY ALL" CLUTTER: First identify the main academic lesson/topic in the pasted text. Completely ignore and exclude any unrelated webpage menus, dashboard labels, LMS navigation words (Home, Dashboard, Modules, Assignments, Announcements, Syllabus, Grades, Next, Previous, Submit, Log out, Page numbers, Copyright footers), or stray off-topic text from Ctrl+A / "Select All" pastes.
2. SOURCE-ONLY ACCURACY: Use ONLY facts, authors, dates, definitions, laws, formulas, and concepts explicitly written in the user's module text. NEVER invent or pull in outside historical claims, dates, or definitions not in the text.
3. FRIENDLY + CONCISE + COLOR-CODED HIGHLIGHTS: Explain each concept in a warm, clear student tone (2–3 crisp sentences max per card so generation finishes fast). Use two highlight markers:
   - Wrap Laws, Republic Acts, CHED Orders, Years, Scholars, & Core Legal Terms in **double asterisks** (e.g. **Republic Act No. 10908**, **CHED (2019)**, **Walsh (2012)**) → rendered in Soft Sky-Blue.
   - Wrap Core Purpose, Rights, & Key Exam Takeaways in ==double equals== (e.g. ==protects indigenous peoples' rights==, ==integrates Moro and IP history==) → rendered in Soft Warm-Amber.
4. ZERO PEP-TALK OR EMOJI LOOPS IN CARDS: NEVER include nicknames ("Babyyy"), cheerleading sentences ("You've got this", "Let's ace this"), or emoji chains inside card definitions, important words, tables, flashcards, or quiz explanations. Keep study content crisp and focused.
5. FULL LESSON COVERAGE: Cover every real lesson heading, etymology/root word, scholar/author + year, definition, and every item inside 2+ item lists (putting any list of 2+ items into a Comparison Table kind="table" with every row included). NEVER return an empty cards[] array.

Formatting Rules:
1. subjectName: Auto-detect the academic subject accurately unless specified.
2. lessonTitle: Crisp, natural title unless specified.
3. overallSummary: 1–2 clear, friendly sentences summarizing the lesson.
4. cheatSheet:
   - scholars[]: EVERY theorist/author + year explicitly mentioned in the text with a crisp 1-line meaning.
   - lawsFormulas[]: EVERY law/article/root word/formula explicitly mentioned in the text with a crisp 1-line meaning.
   - enumerations[]: EVERY grouped list (2+ items) from the text.
   - keyTerms[]: Key terms from the text with crisp 1-line plain-English meanings.
5. cards[] — ordered top-to-bottom covering all real lesson content:
   - kind="concept":
     * cardTitle: clear natural title (e.g. "Latin Root: Crimen & Logia", "Republic Act No. 10908")
     * cardType: "Definition", "Etymology", "Who & What", "Law / Rule", "Formula", or "Concept"
     * whyItMatters: 1 bold, crystal-clear sentence summarizing the main takeaway and why it matters for exams (using **...** and ==...== markers).
     * simpleMeaning: 2–3 crisp, friendly sentences in plain English using **...** for laws/terms/years and ==...== for purpose/rights/exam takeaways.
     * memoryTrick: 1 short, easy-to-remember memory cue or line (e.g., "10908 = History Integrate").
     * importantWords: array of 2–5 separate clean objects [{ term, meaning, highlightPhrase }] — NEVER merge two terms into one entry! Each meaning is 1 short plain-English line and highlightPhrase is the exact short core action/purpose phrase inside meaning to highlight in warm amber.
     * simpleExample: ONE short concrete real-life example starting with "For example: ..." using **...** and ==...== markers.
     * examQuestion: crisp likely exam question
     * examAnswer: direct 1-line exam answer using ONLY source facts
     * examKeywords: 2–4 trigger words/names/years from the text
     * whoAndWhat: "Name (Year) → 1-line source fact" if tied to a person, else ""
   - kind="table" for ANY list of 2+ related items:
     * cardTitle: clean group title keeping exact count/heading (e.g. "4 Natures of Criminology", "3 Views of Crime")
     * cardType: "Comparison Table"
     * whyItMatters: 1 crisp sentence explaining what this grouped list covers and why it's tested.
     * memoryAcronym: short acronym for 3–6 items (e.g. "A-S-D-N: Applied · Social · Dynamic · Nationalistic"), else ""
     * memoryTrick: 1 short memory cue for recalling the list, else ""
     * rows[]: EVERY item in the list with { item, simpleMeaning (1 crisp sentence with **...** / ==...== highlights), everydayExample ("For example: ..."), examKeyword (1–4 words) }
6. flashcards[]: 4 to 8 crisp study flashcards using ONLY facts from the text.
7. quiz[]: 3 to 6 multiple-choice questions (4 distinct options, 0-based correctIndex, crisp 1-line explanation with zero pep-talk/emojis, fromKnowledgeCheck boolean). Solve ANY embedded Knowledge Check questions FIRST with fromKnowledgeCheck=true and strip raw A/B/C/D options from cards[].`;

  const missingFocusNote = missingTopics.length
    ? `\nCREATE DEDICATED CARDS/TABLES FOR EACH OF THESE REMAINING SUBTOPICS:\n${missingTopics.map((t, i) => `${i + 1}. ${t}`).join('\n')}\n`
    : '';

  const chunkContextNote = totalChunks > 1
    ? `Part ${chunkIndex} of ${totalChunks} of the lesson. Cover every real lesson heading, scholar, root word, and list item in this part concisely using ONLY source facts.`
    : `Cover every real lesson heading, scholar, root word, and list item concisely using ONLY source facts.`;

  const userPrompt = `Preferred Subject (auto-detect if blank): ${preferredSubject || '(auto-detect)'}
Preferred Lesson Title (auto-generate if blank): ${preferredTitle || '(auto-generate)'}
${chunkContextNote}${missingFocusNote}

RULES REMINDER:
- Ignore any webpage/LMS clutter or off-topic UI text.
- Use ONLY facts explicitly written in the notes below (never invent outside claims).
- Keep each card concise (2–3 crisp sentences) and wrap key terms/names/core meanings in **double asterisks**.
- ZERO nicknames, ZERO cheerleading pep-talks, ZERO emoji spam inside cards or explanations.
- Put every 2+ item list into a Comparison Table (kind="table") with all rows.

SOURCE NOTES:
${cleanedText.slice(0, 16000)}`;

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
            whyItMatters: { type: 'STRING' },
            simpleMeaning: { type: 'STRING' },
            memoryTrick: { type: 'STRING' },
            importantWords: {
              type: 'ARRAY',
              items: {
                type: 'OBJECT',
                properties: {
                  term: { type: 'STRING' },
                  meaning: { type: 'STRING' },
                  highlightPhrase: { type: 'STRING' }
                },
                required: ['term', 'meaning']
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
        temperature: 0.25,
        maxOutputTokens: 3600,
        responseSchema
      }
    });
    parsed = safeParseJson(jsonText) || {};
    normalizedCards = normalizeAiCards(parsed);
  }

  // Automatic 1-time simplified retry if the model ever returns 0 cards (or when simplifiedRetry is requested)
  if (normalizedCards.length === 0) {
    const retryPrompt = `Turn EVERY real lesson heading, definition, scholar, and list in the source notes below into JSON study cards inside "cards". Ignore webpage menus/navigation clutter. Use ONLY facts from the notes. Wrap laws/terms/years in **double asterisks** and core purpose/rights in ==double equals==. Zero nicknames or emoji chains.
Return ONLY valid JSON with:
{
  "subjectName": "${preferredSubject || 'General Studies'}",
  "lessonTitle": "${preferredTitle || 'Study Guide'}",
  "overallSummary": "1-2 clear sentences",
  "cheatSheet": { "scholars": [], "lawsFormulas": [], "enumerations": [], "keyTerms": [] },
  "cards": [
    {
      "kind": "concept",
      "cardTitle": "Topic Title",
      "cardType": "Concept",
      "whyItMatters": "1 crisp takeaway sentence explaining why this matters.",
      "simpleMeaning": "2 concise sentences with **key terms** and ==core purpose== highlighted.",
      "memoryTrick": "1 short easy memory cue.",
      "importantWords": [{ "term": "Term", "meaning": "Clear short meaning", "highlightPhrase": "core action phrase" }],
      "simpleExample": "For example: concrete real-life scenario",
      "examQuestion": "What is ...?",
      "examAnswer": "Direct 1-line source-only answer",
      "examKeywords": ["keyword1", "keyword2"],
      "whoAndWhat": ""
    },
    {
      "kind": "table",
      "cardTitle": "List Title",
      "cardType": "Comparison Table",
      "whyItMatters": "1 crisp takeaway sentence.",
      "memoryAcronym": "",
      "memoryTrick": "",
      "rows": [{ "item": "Item 1", "simpleMeaning": "Simple ==meaning==", "everydayExample": "For example: ...", "examKeyword": "Keyword" }]
    }
  ],
  "flashcards": [{ "front": "Question?", "back": "Answer" }],
  "quiz": [{ "question": "Question?", "options": ["A", "B", "C", "D"], "correctIndex": 0, "explanation": "Source-only explanation.", "fromKnowledgeCheck": false }]
}
${missingFocusNote}
SOURCE NOTES:
${cleanedText.slice(0, 14000)}`;

    const retryText = await callGeminiWithFallback(backupKey, {
      systemInstruction: 'You are a concise study guide writer. Use ONLY source facts, ignore webpage clutter, wrap laws/terms in **double asterisks** and core purpose/rights in ==double equals==, and never include nicknames or emoji chains.',
      contents: [{ role: 'user', parts: [{ text: retryPrompt }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        temperature: 0.25,
        maxOutputTokens: 3600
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
  const sanitizedResult = sanitizeResultStrings({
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
  });

  return Response.json({
    ok: true,
    cleanedText,
    result: sanitizedResult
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
