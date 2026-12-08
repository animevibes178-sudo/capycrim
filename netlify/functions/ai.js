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

function isLmsWrapperLine(line) {
  const trimmed = String(line || '').replace(/[ \t]+/g, ' ').trim();
  if (!trimmed) return true;
  const lower = trimmed.toLowerCase().replace(/[•|·›»]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (LMS_CLUTTER_EXACT.has(lower)) return true;
  if (/^(skip|jump)\s+to\s+/i.test(lower)) return true;
  if (/^https?:\/\/\S+$/i.test(trimmed) || /^www\.\S+$/i.test(trimmed)) return true;
  // School-year / campus / course-section banners (e.g., "1. # SY2026-1@MAIN: BSCRIM1-A3 | CRIM 111: INTRODUCTION TO CRIMINOLOGY")
  if (/\b(?:sy|ay)\s*\d{4}[-/–]\d{1,4}\s*@[a-z0-9_-]+/i.test(trimmed)) return true;
  if (/^(?:\d+[.)]\s*)?(?:#\s*)?(?:sy|ay)\s*\d{4}[-/–]\d{1,4}\b/i.test(trimmed)) return true;
  if (/^[A-Z0-9]{2,12}[-_][A-Z0-9]{1,8}@[A-Z0-9_-]{2,}$/i.test(trimmed)) return true;
  if (/^(?:\d+[.)]\s*)?(?:#\s*)?[A-Z]{2,8}\d{1,2}[-_][A-Z0-9]{1,6}\s*\|\s*[A-Z]{2,8}\s*\d{2,4}\b/i.test(trimmed)) return true;
  // Broad syllabus outline / learning module wrapper headers (e.g., "2. LM 1: INTRODUCTION TO CRIMINOLOGY")
  if (/^(?:\d+[.)]\s*)?(?:#\s*)?(?:lm|learning\s+module|course\s+module|syllabus\s+unit)\s*\d+(?:\.\d+)*\s*[:–—-]/i.test(trimmed)) return true;
  // Breadcrumbs & navigation trails
  if (/^(home|dashboard|my courses|courses|site home|modules)\s*([/>›»|]\s*[^/>›»|]+)+$/i.test(trimmed)) return true;
  if ((trimmed.match(/\s[/>›»|]\s/g) || []).length >= 2 && trimmed.length < 120) return true;
  // Page numbers, standalone numbers, footers, login status
  if (/^page\s+\d+(\s*(of|\/)\s*\d+)?$/i.test(lower)) return true;
  if (/^[-–—]\s*\d{1,4}\s*[-–—]$/.test(trimmed)) return true;
  if (/^\d{1,4}\s*\/\s*\d{1,4}$/.test(trimmed)) return true;
  if (/^\d{1,4}$/.test(trimmed)) return true;
  if (/^(©|copyright)\s*\d{4}/i.test(lower)) return true;
  if (/^all rights reserved\.?$/i.test(lower)) return true;
  if (/^you are logged in as\b/i.test(lower)) return true;
  if (/^powered by (moodle|canvas|blackboard|brightspace|google classroom)/i.test(lower)) return true;
  // Timestamps & LMS post metadata
  if (/^(?:posted|updated|last\s+modified|created|modified|uploaded|due|opened|closed)\s*(?:on|:)\s*/i.test(lower)) return true;
  if (/^(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday),?\s+\d{1,2}\s+[a-z]{3,9}\s+\d{4}/i.test(lower)) return true;
  if (/^(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{1,2},?\s+\d{4}(?:,?\s+\d{1,2}:\d{2}(?:\s*[ap]m)?)?$/i.test(lower)) return true;
  if (/^\d{1,4}[-/]\d{1,2}[-/]\d{1,4}(?:[,\sT]+\d{1,2}:\d{2}(?::\d{2})?(?:\s*[ap]m)?)?$/i.test(lower)) return true;
  return false;
}

function stripLmsClutter(rawText) {
  if (!rawText || typeof rawText !== 'string') return '';
  let text = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  text = text.replace(/([A-Za-z])-\s*\n\s*([a-z])/g, '$1$2');

  const kept = [];
  let prevNorm = '';
  for (const rawLine of text.split('\n')) {
    let line = rawLine.replace(/[ \t]+/g, ' ').trim();
    if (!line) {
      if (kept.length && kept[kept.length - 1] !== '') kept.push('');
      continue;
    }
    if (isLmsWrapperLine(line)) continue;

    // Strip duplicate LMS prefix labels like "Reading Material 1.1: General Concept of Criminology"
    const readingLabel = line.match(/^(?:\d+[.)]\s*)?(?:reading\s+material|lecture\s+notes?|lesson\s+handout|study\s+material|handout|topic\s+overview)\s*(?:\d+(?:\.\d+)*)?\s*[:–—-]\s*(.*)$/i);
    if (readingLabel) {
      const remainder = (readingLabel[1] || '').trim();
      if (!remainder) continue;
      line = remainder;
    }

    // Deduplicate immediately repeated heading lines (e.g. "General Concept of Criminology" followed by "GENERAL CONCEPT OF CRIMINOLOGY")
    const norm = line.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (norm && norm === prevNorm && line.length < 110) continue;
    prevNorm = norm;

    kept.push(line);
  }

  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function toCleanTitleCase(str) {
  const s = String(str || '').trim();
  if (!s) return '';
  if (s !== s.toUpperCase() || s.length < 6) return s;
  const minor = new Set(['a','an','and','as','at','by','for','in','of','on','or','the','to','vs','via','with']);
  return s.toLowerCase().split(/\s+/).map((w, idx) => {
    if (idx > 0 && minor.has(w)) return w;
    return w.charAt(0).toUpperCase() + w.slice(1);
  }).join(' ');
}

function detectLessonTitle(cleanedText, fallbackTitle = 'Study Guide') {
  const lines = String(cleanedText || '').split('\n').map(l => l.trim()).filter(Boolean);
  for (const line of lines.slice(0, 12)) {
    if (line.length < 4 || line.length > 96) continue;
    if (isLmsWrapperLine(line)) continue;
    if (/^(?:knowledge check|practice questions?|review questions?|references?|table of contents)\b/i.test(line)) continue;
    if (/^[•●◦▪\-*]/.test(line)) continue;
    if (/[.!]$/.test(line) && line.split(/\s+/).length > 9) continue;
    const candidate = line
      .replace(/^#{1,6}\s+/, '')
      .replace(/^(?:lesson|chapter|unit|topic)\s*\d+(?:\.\d+)*\s*[:–—-]\s*/i, '')
      .replace(/[:]+$/, '')
      .trim();
    if (candidate.length >= 4 && candidate.split(/\s+/).length <= 12) {
      return toCleanTitleCase(candidate);
    }
  }
  return fallbackTitle;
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

  // Preserve intentional \n\n mini-paragraph breaks while tidying horizontal spaces
  return out
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]+([.,!?;:])/g, '$1')
    .trim();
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
  return out.slice(0, 40);
}

function splitSentencesSafe(text) {
  const s = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!s) return [];
  const abbrevRx = /\b(?:No|Nos|Art|Sec|s|al|et|Dr|Mr|Mrs|Ms|Prof|St|Vol|p|pp|Ch|Fig|Inc|Ltd|Jr|Sr|vs|v|cf|e\.g|i\.e|R\.A|C\.M\.O|U\.S|Ph\.D|Rev|Pres|Rep|Dept|Gov|Sen|Hon)\.$/i;
  const sentences = [];
  let start = 0;

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\n') {
      const piece = s.slice(start, i).trim();
      if (piece) sentences.push(piece);
      start = i + 1;
      continue;
    }
    if ((ch === '.' || ch === '!' || ch === '?') && (i + 1 === s.length || /\s/.test(s[i + 1]))) {
      const prefix = s.slice(Math.max(0, i - 18), i + 1);
      if (ch === '.' && (abbrevRx.test(prefix) || /(?:^|[\s(])[A-Z]\.$/.test(prefix))) {
        continue;
      }
      const piece = s.slice(start, i + 1).trim();
      if (piece) sentences.push(piece);
      start = i + 1;
    }
  }
  const tail = s.slice(start).trim();
  if (tail) sentences.push(tail);
  return sentences;
}

function extractPurposeHighlight(meaningText) {
  const s = String(meaningText || '').trim();
  if (!s) return '';
  const m = s.match(/\b((?:integrates?|protects?|mandates?|requires?|ensures?|guarantees?|establishes?|promotes?|recognizes?|defines?|emphasizes?|highlights?|states?\s+that|provides?\s+for|aims?\s+to|focuses?\s+on|right\s+to|purpose\s+is\s+to)\s+[^.;!?]{6,78}\b)/i);
  return m ? m[1].trim() : '';
}

function extractSourceEntities(cleanedText) {
  const sentences = splitSentencesSafe(cleanedText);
  const found = [];
  const seen = new Set();

  const addEntity = (term, sentenceText) => {
    let cleanTerm = String(term || '').replace(/\s+/g, ' ').trim();
    if (!/\bet\s+al\.$/i.test(cleanTerm)) {
      cleanTerm = cleanTerm.replace(/[.,;:]+$/, '').trim();
    }
    const cleanMeaning = String(sentenceText || '').replace(/\s+/g, ' ').trim();
    if (!cleanTerm || cleanTerm.length < 3) return;
    const normKey = cleanTerm.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (!normKey || seen.has(normKey)) return;
    // Avoid adding a shorter duplicate substring of an already-captured entity (e.g. "CHED (2019)" vs "CHED Memorandum Order No. 02, Series of 2019")
    for (const existing of found) {
      const exKey = existing.term.toLowerCase().replace(/[^a-z0-9]/g, '');
      if (exKey.includes(normKey) || (normKey.includes(exKey) && existing.meaning === cleanMeaning)) {
        if (cleanTerm.length > existing.term.length) {
          existing.term = cleanTerm;
          existing.word = cleanTerm;
        }
        return;
      }
    }
    seen.add(normKey);
    found.push({
      term: cleanTerm,
      word: cleanTerm,
      meaning: cleanMeaning,
      highlightPhrase: extractPurposeHighlight(cleanMeaning)
    });
  };

  const entityPatterns = [
    /\bCHED\s+Memorandum\s+Order(?:\s+No\.?)?\s*\d+(?:,?\s*(?:Series\s+of|s\.?)\s*\d{4})?(?:\s*\([^)]{2,40}\))?/gi,
    /\bCMO(?:\s+No\.?)?\s*\d+(?:,?\s*(?:Series\s+of|s\.?)\s*\d{4})?/gi,
    /\bCHED\s*\(\d{4}\)/gi,
    /\bRepublic\s+Act(?:\s+No\.?)?\s*\d+(?:\s*\([^)]{2,60}\))?/gi,
    /\bR\.?A\.?\s*(?:No\.?\s*)?\d+(?:\s*\([^)]{2,60}\))?/gi,
    /\b(?:Executive\s+Order|Presidential\s+Decree|Batas\s+Pambansa|Department\s+Order)(?:\s+No\.?)?\s*\d+(?:,?\s*(?:Series\s+of|s\.?)\s*\d{4})?(?:\s*\([^)]{2,50}\))?/gi,
    /\b[A-Z][a-z]+(?:\s+(?:&|and)\s+[A-Z][a-z]+)?\s+et\s+al\.?(?:\s*\(\d{4}[a-z]?\))?/g,
    /\b[A-Z][a-z]+(?:\s+(?:&|and)\s+[A-Z][a-z]+)\s*\(\d{4}[a-z]?\)/g,
    /\b[A-Z][a-z]{2,}(?:\s+[A-Z][a-z]{2,})?\s*\((?:18|19|20)\d{2}[a-z]?\)/g
  ];

  for (const sent of sentences) {
    // 1. Check explicit Term → Definition or Term: Definition line
    if (sent.includes('→') || sent.includes('->')) {
      for (const parsed of splitTermString(sent)) {
        addEntity(parsed.term, parsed.meaning);
      }
    }
    // 2. Extract every Law, Memorandum Order, Republic Act, and Scholar/Author citation
    for (const rx of entityPatterns) {
      rx.lastIndex = 0;
      let m;
      while ((m = rx.exec(sent)) !== null) {
        addEntity(m[0], sent);
      }
    }
  }

  return found;
}

function ensureAllSourceEntitiesCaptured(cleanedText, cards) {
  if (!cleanedText || !Array.isArray(cards) || !cards.length) return cards;
  const sourceEntities = extractSourceEntities(cleanedText);
  if (!sourceEntities.length) return cards;

  // Check everything already captured inside importantWords across all cards
  const capturedTerms = [];
  for (const c of cards) {
    if (c.kind === 'concept' && Array.isArray(c.importantWords)) {
      for (const w of c.importantWords) {
        capturedTerms.push(`${w.term || w.word || ''} ${w.meaning || ''}`.toLowerCase());
      }
    } else if (c.kind === 'table' && Array.isArray(c.rows)) {
      for (const r of c.rows) {
        capturedTerms.push(`${r.item || ''} ${r.simpleMeaning || ''}`.toLowerCase());
      }
    }
  }
  const capturedHaystack = capturedTerms.join(' ');

  const missingEntities = sourceEntities.filter((ent) => {
    const low = ent.term.toLowerCase();
    if (capturedHaystack.includes(low)) return false;
    // Also check core number/name match (e.g. "10908", "8371", "jacob", "02")
    const numMatch = low.match(/\b\d{2,5}\b/);
    if (numMatch && capturedHaystack.includes(numMatch[0]) && (
      (low.includes('republic') && /republic|r\.?a\.?/.test(capturedHaystack)) ||
      (low.includes('ched') && /ched|cmo/.test(capturedHaystack))
    )) {
      return false;
    }
    if (low.includes('et al')) {
      const surname = low.split(/\s+/)[0];
      if (surname && capturedHaystack.includes(surname)) return false;
    }
    return true;
  });

  if (!missingEntities.length) return cards;

  // Attach any missed source laws/orders/authors to the most relevant concept card (or first concept card)
  const conceptCards = cards.filter(c => c.kind === 'concept');
  if (conceptCards.length > 0) {
    const targetCard = conceptCards[0];
    targetCard.importantWords = Array.isArray(targetCard.importantWords) ? targetCard.importantWords : [];
    for (const ent of missingEntities) {
      targetCard.importantWords.push(ent);
    }
  } else {
    cards.push({
      kind: 'concept',
      type: 'concept',
      cardTitle: 'Key Laws, Orders & Authors',
      title: 'Key Laws, Orders & Authors',
      cardType: 'Law / Rule',
      whyItMatters: 'Every law, order, and scholar mentioned in your notes is preserved here for exam recall.',
      simpleMeaning: missingEntities.map(e => e.meaning).join('\n\n'),
      meaning: missingEntities.map(e => e.meaning).join('\n\n'),
      memoryTrick: '',
      importantWords: missingEntities,
      simpleExample: '',
      example: '',
      examKeywords: missingEntities.map(e => e.term).slice(0, 6),
      keywords: missingEntities.map(e => e.term).slice(0, 6),
      whoAndWhat: '',
      examQuestion: 'What key laws, orders, and authors are covered in this lesson?',
      examAnswer: missingEntities.map(e => e.term).join(', '),
      examCue: `If asked: "What key laws, orders, and authors are covered?" → Answer: ${missingEntities.map(e => e.term).join(', ')}`
    });
  }

  return cards;
}

function normalizeImportantWords(rawWords) {
  return splitTermEntries(rawWords);
}

function trimToSentences(text, maxSentences = 2, maxChars = 260) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const sents = splitSentencesSafe(clean);
  if (!sents.length) return clean.slice(0, maxChars).trim();
  let out = sents.slice(0, maxSentences).join(' ').trim();
  if (out.length > maxChars && sents.length > 1) {
    out = sents[0].trim();
  }
  return out;
}

function isMeaningJustTitle(meaning, title) {
  const m = String(meaning || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const t = String(title || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!m) return true;
  if (!t) return false;
  return m === t || (m.length <= t.length + 10 && (m.includes(t) || t.includes(m)));
}

function isSameSentenceNorm(a, b) {
  const na = String(a || '').toLowerCase().replace(/\*\*|==/g, '').replace(/[^a-z0-9]/g, '');
  const nb = String(b || '').toLowerCase().replace(/\*\*|==/g, '').replace(/[^a-z0-9]/g, '');
  if (!na || !nb) return false;
  return na === nb || (na.length >= 24 && (nb.startsWith(na) || na.startsWith(nb)));
}

function cleanExampleText(rawExample, peeled) {
  let ex = String(rawExample || '').trim();
  if (!ex) return '';
  // Peel out leaked Exam Question / Exam Answer / Exam Keywords / WhoAndWhat / Memory Trick tails
  const mTrick = ex.match(/(?:🧠\s*)?Memory\s+Trick\s*:\s*([\s\S]+?)(?=(?:🎯|Exam\s+Question\s*:|Exam\s+Answer\s*:|Exam\s+Keywords?\s*:|WhoAndWhat\s*:|If\s+asked\s*:|$))/i);
  if (mTrick && mTrick[1]) {
    if (!peeled.trick) peeled.trick = mTrick[1].trim();
    ex = ex.replace(mTrick[0], ' ').trim();
  }
  const mEq = ex.match(/(?:🎯\s*)?Exam\s+Question\s*:\s*([\s\S]+?)(?=(?:Exam\s+Answer\s*:|Exam\s+Keywords?\s*:|WhoAndWhat\s*:|$))/i);
  if (mEq && mEq[1]) {
    if (!peeled.examQ) peeled.examQ = mEq[1].trim();
    ex = ex.replace(mEq[0], ' ').trim();
  }
  const mEa = ex.match(/Exam\s+Answer\s*:\s*([\s\S]+?)(?=(?:Exam\s+Keywords?\s*:|WhoAndWhat\s*:|$))/i);
  if (mEa && mEa[1]) {
    if (!peeled.examA) peeled.examA = mEa[1].trim();
    ex = ex.replace(mEa[0], ' ').trim();
  }
  ex = ex.replace(/(?:🎯\s*)?(?:Exam\s+Cue\s*:\s*)?If\s+asked\s*:\s*[\s\S]*$/i, '').trim();
  ex = ex.replace(/(?:✨\s*)?(?:Exam\s+)?Keywords?\s*:\s*[\s\S]*$/i, '').trim();
  ex = ex.replace(/WhoAndWhat\s*:\s*[\s\S]*$/i, '').trim();
  // Collapse repeated "For example:" / "Everyday Example:" prefixes
  ex = ex.replace(/^(?:🌟\s*)?(?:Everyday\s+Example\s*:\s*)+/i, '').trim();
  ex = ex.replace(/^(?:For\s+example\s*:\s*){2,}/i, 'For example: ').trim();
  if (ex && !/^For\s+example\s*:/i.test(ex)) {
    ex = `For example: ${ex}`;
  }
  return ex;
}

function repairCardFieldMapping(card, sourceText = '') {
  if (!card || card.kind !== 'concept') return card;

  let why = String(card.whyItMatters || '').trim();
  let meaning = String(card.simpleMeaning || card.meaning || '').trim();
  let trick = String(card.memoryTrick || '').trim();
  let example = String(card.simpleExample || card.example || '').trim();
  let examQ = String(card.examQuestion || '').trim();
  let examA = String(card.examAnswer || '').trim();
  const title = String(card.cardTitle || card.title || '').trim();

  // 1. If Gemini accidentally dumped memory tricks, examples, or exam Q&As inside whyItMatters, peel them out cleanly!
  if (why) {
    const extractAndStrip = (rx, targetSetter) => {
      const m = why.match(rx);
      if (m && m[1]) {
        targetSetter(m[1].trim());
        why = why.replace(m[0], ' ').trim();
      }
    };
    extractAndStrip(/(?:🧠\s*)?Memory\s+Trick\s*:\s*([\s\S]+?)(?=(?:🌟|For\s+example\s*:|🎯|Exam\s+Cue\s*:|If\s+asked\s*:|🔑|Important\s+Words\s*:|$))/i, (v) => { if (!trick) trick = v; });
    extractAndStrip(/(?:🌟\s*)?(?:Everyday\s+Example\s*:\s*)?(For\s+example\s*:[\s\S]+?)(?=(?:🧠|Memory\s+Trick\s*:|🎯|Exam\s+Cue\s*:|If\s+asked\s*:|🔑|Important\s+Words\s*:|$))/i, (v) => { if (!example) example = v; });
    const fullExamMatch = why.match(/(?:🎯\s*)?(?:Exam\s+Cue\s*:\s*)?If\s+asked\s*:\s*["“]?([^"”→\n]+)["”]?\s*(?:→|->)\s*(?:Answer\s*:\s*)?([\s\S]+?)(?=(?:✨|Keywords?\s*:|$))/i);
    if (fullExamMatch) {
      if (!examQ || examQ === `What is ${title}?`) examQ = fullExamMatch[1].trim();
      if (!examA || isMeaningJustTitle(examA, title)) examA = fullExamMatch[2].trim();
      why = why.replace(fullExamMatch[0], ' ').trim();
    }
    why = why.replace(/(?:✨\s*)?(?:Exam\s+)?Keywords?\s*:\s*[\s\S]*$/i, '').trim();
    why = why.replace(/WhoAndWhat\s*:\s*[\s\S]*$/i, '').trim();

    // If simpleMeaning was empty or just repeated the title, rescue the rich body from whyItMatters!
    if (isMeaningJustTitle(meaning, title) && why.length > title.length + 25) {
      meaning = why;
    }

    // Keep whyItMatters strictly to 1 crisp exam-relevance sentence!
    why = trimToSentences(why, 1, 210);
  }

  // 2. Clean simpleExample of any leaked labels (Exam Question/Answer/Keywords/WhoAndWhat/duplicate For example:)
  const peeled = { trick, examQ: examQ === `What is ${title}?` ? '' : examQ, examA: isMeaningJustTitle(examA, title) ? '' : examA };
  example = cleanExampleText(example, peeled);
  if (peeled.trick) trick = peeled.trick;
  if (peeled.examQ) examQ = peeled.examQ;
  if (peeled.examA) examA = peeled.examA;

  // 3. Guard: simpleMeaning can NEVER equal cardTitle!
  if (isMeaningJustTitle(meaning, title)) {
    const wordsMeanings = (card.importantWords || [])
      .filter(w => w && w.meaning && !/^key term to remember/i.test(w.meaning))
      .map(w => `**${w.term || w.word}**: ${w.meaning}`);
    if (wordsMeanings.length) {
      meaning = wordsMeanings.join('\n\n');
    } else if (sourceText) {
      const sents = splitSentencesSafe(sourceText);
      const paras = [];
      for (let i = 0; i < sents.length; i += 2) {
        paras.push(sents.slice(i, i + 2).join(' '));
      }
      meaning = paras.join('\n\n') || sourceText;
    } else if (example && !isMeaningJustTitle(example, title)) {
      meaning = example;
    }
  }

  // 4. Guard: whyItMatters must NEVER duplicate simpleMeaning verbatim!
  const firstMeaningSent = splitSentencesSafe(meaning)[0] || '';
  if (!why || isSameSentenceNorm(why, firstMeaningSent) || isSameSentenceNorm(why, meaning)) {
    why = `Knowing **${title}** helps you spot its exact rule, terms, and distinctions quickly on exams.`;
  }

  // 5. Guard: never leave just the card title as a bogus Important Words entry — and ALWAYS populate at least 1 real item!
  let cleanedWords = (Array.isArray(card.importantWords) ? card.importantWords : []).filter((w) => {
    const t = String(w?.term || w?.word || '').trim();
    const m = String(w?.meaning || '').trim();
    if (!t) return false;
    if (isMeaningJustTitle(t, title) && (!m || /^key term to remember/i.test(m) || isMeaningJustTitle(m, title))) {
      return false;
    }
    return true;
  });

  if (cleanedWords.length === 0) {
    const extracted = extractSourceEntities(meaning);
    if (extracted.length) {
      cleanedWords = extracted.slice(0, 6);
    } else {
      const kws = (Array.isArray(card.examKeywords) ? card.examKeywords : (Array.isArray(card.keywords) ? card.keywords : []))
        .map(k => String(k || '').trim())
        .filter(k => k && !isMeaningJustTitle(k, title));
      const sents = splitSentencesSafe(meaning);
      cleanedWords = kws.slice(0, 4).map(k => {
        const matchSent = sents.find(s => s.toLowerCase().includes(k.toLowerCase())) || firstMeaningSent || meaning;
        return { term: k, word: k, meaning: trimToSentences(matchSent, 1, 200), highlightPhrase: '' };
      });
    }
  }

  if (!examA || isMeaningJustTitle(examA, title)) {
    examA = trimToSentences(meaning, 1, 200) || meaning;
  }

  return {
    ...card,
    whyItMatters: why,
    simpleMeaning: meaning,
    meaning,
    memoryTrick: trick,
    importantWords: cleanedWords,
    simpleExample: example,
    example,
    examQuestion: examQ || `What is ${title}?`,
    examAnswer: examA,
    examCue: `If asked: "${examQ || `What is ${title}?`}" → Answer: ${examA}`
  };
}

function normalizeAiCard(c, idx, sourceText = '') {
  if (!c || typeof c !== 'object') return null;

  const rawRows = Array.isArray(c.rows) ? c.rows : (Array.isArray(c.tableRows) ? c.tableRows : []);
  const rawType = String(c.type || c.kind || '').toLowerCase().trim();
  const isTable = rawType === 'table' || rawRows.length > 0;
  const whyItMatters = trimToSentences(String(c.whyItMatters || c.mainTakeaway || '').trim(), 2, 260);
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
      whyItMatters: whyItMatters || `Master all ${rows.length} items in **${title}** so you can distinguish each one on exams.`,
      memoryAcronym: acronym,
      acronym,
      memoryTrick: memoryTrick || acronym,
      rows
    };
  }

  const title = String(c.title || c.cardTitle || c.sectionTitle || c.heading || c.term || c.name || '').trim();
  const meaning = String(c.simpleMeaning || c.meaning || c.easyExplanation || c.explanation || c.definition || '').trim();
  const example = String(c.simpleExample || c.example || c.everydayExample || c.realLifeExample || '').trim();
  if (!title && !meaning && !c.whyItMatters) return null;

  const finalTitle = title || `Concept ${idx + 1}`;
  const rawKeywords = Array.isArray(c.keywords)
    ? c.keywords
    : (Array.isArray(c.examKeywords) ? c.examKeywords : []);
  const keywords = rawKeywords.map(k => String(k || '').trim()).filter(Boolean).slice(0, 6);

  const importantWords = normalizeImportantWords(c.importantWords || c.keyTerms || c.terms);
  const examQuestion = String(c.examQuestion || `What is ${finalTitle}?`).trim();
  const examAnswer = String(c.examAnswer || '').trim();
  const whoAndWhat = String(c.whoAndWhat || '').trim();

  const rawCard = {
    kind: 'concept',
    type: 'concept',
    cardTitle: finalTitle,
    title: finalTitle,
    cardType: String(c.cardType || 'Concept').trim(),
    whyItMatters: String(c.whyItMatters || c.mainTakeaway || '').trim(),
    simpleMeaning: meaning,
    meaning,
    memoryTrick,
    importantWords,
    simpleExample: example,
    example,
    examKeywords: keywords.length ? keywords : [finalTitle],
    keywords: keywords.length ? keywords : [finalTitle],
    whoAndWhat,
    examQuestion,
    examAnswer
  };

  return repairCardFieldMapping(rawCard, sourceText);
}

function normalizeAiCards(parsed, sourceText = '') {
  const candidates = flattenCardCandidates(parsed);
  return candidates.map((c, idx) => normalizeAiCard(c, idx, sourceText)).filter(Boolean);
}

async function handleSimplify(body, backupKey) {
  const rawText = String(body.rawText || '').trim();
  if (rawText.length < 15) {
    return Response.json({ ok: false, error: 'Please paste or upload a bit more lesson text first!' }, { status: 400 });
  }

  const cleanedText = stripLmsClutter(rawText);
  const detectedTitle = detectLessonTitle(cleanedText, 'Study Guide');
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
1. ZERO INFORMATION LOSS RULE: DO NOT summarize, skip, or omit ANY term, Republic Act, Memorandum Order, author, date, or detail from the pasted text. Include EVERY SINGLE ONE of them.
2. AUTO-IGNORE "COPY ALL" CLUTTER: First identify the main academic lesson/topic in the pasted text. Ignore unrelated webpage menus, dashboard labels, LMS navigation words (Home, Dashboard, Modules, Assignments, Announcements, Syllabus, Grades, Next, Previous, Submit, Log out, Page numbers, Copyright footers), or stray UI buttons.
3. SOURCE-ONLY ACCURACY: Use ONLY facts, authors, dates, definitions, laws, formulas, and concepts explicitly written in the user's module text. NEVER invent or pull in outside historical claims, dates, or definitions not in the text.
4. COMPLETE, SCANNABLE + COLOR-CODED HIGHLIGHTS: Keep every single fact and provision intact in clear plain English, broken into short, readable 2-sentence mini-paragraphs separated by \\n\\n so nothing looks like a wall of text. Use two highlight markers:
   - Wrap Laws, Republic Acts, CHED/Memorandum Orders, Years, Scholars/Authors, & Core Legal Terms in **double asterisks** (e.g. **CHED Memorandum Order No. 02, Series of 2019**, **Republic Act No. 10908**, **Republic Act No. 8371 (IPRA of 1997)**, **Jacob et al.**) → rendered in Soft Sky-Blue (#E0F2FE).
   - Wrap Core Purpose, Rights, & Key Exam Takeaways in ==double equals== (e.g. ==protects indigenous peoples' rights==, ==integrates Moro and IP history==) → rendered in Soft Warm-Amber (#FEF3C7).
5. ZERO PEP-TALK OR EMOJI LOOPS IN CARDS: NEVER include nicknames ("Babyyy"), cheerleading sentences ("You've got this", "Let's ace this"), or emoji chains inside card definitions, important words, tables, flashcards, or quiz explanations.

Formatting Rules:
1. subjectName: Auto-detect the academic subject accurately unless specified.
2. lessonTitle: Crisp, natural title unless specified.
3. overallSummary: 1–2 clear, friendly sentences summarizing the lesson.
4. cheatSheet:
   - scholars[]: EVERY theorist/author + year explicitly mentioned in the text with a crisp 1-line meaning.
   - lawsFormulas[]: EVERY Republic Act, Memorandum Order, law/article, root word, or formula explicitly mentioned in the text with its full 1-line meaning.
   - enumerations[]: EVERY grouped list (2+ items) from the text.
   - keyTerms[]: EVERY key term from the text with a clear plain-English meaning.
5. cards[] — STRICT FIELD SEPARATION (NEVER put explanations, memory tricks, examples, or exam Q&As inside whyItMatters! Every field has ONE dedicated purpose):
   - kind="concept":
     * cardTitle: clear natural title (e.g. "What is Criminology?", "Origin of the Word Criminology")
     * cardType: "Definition", "Etymology", "Who & What", "Law / Rule", "Formula", or "Concept"
     * whyItMatters: STRICTLY 1 crisp sentence explaining why this section matters for exams. NEVER copy simpleMeaning verbatim and NEVER append explanations, memory tricks, examples, exam Q&As, or keywords here!
     * simpleMeaning: REQUIRED! Complete, easy-to-understand plain-English explanation covering 100% of the facts in this section, formatted into short 2-sentence paragraphs separated by \\n\\n with **sky-blue** and ==warm-amber== highlights. NEVER put just the card title here!
     * importantWords: REQUIRED on EVERY concept card! Array of { term, meaning, highlightPhrase } objects containing EVERY SINGLE author, law, Latin/Greek root, legal term, view, division, perspective, or sub-area in this section (e.g. Walsh (2012), Edwin Sutherland & Donald Cressey, Siegel (2016), Dolo, Culpa, Consensus View, Conflict View, Interactionist View, Paul Topinard (1889), Crimen, Logia, Sociology of Law, Criminal Etiology, Penology, etc.). NEVER put just the card title here and NEVER merge multiple terms into one item!
     * memoryTrick: 1 short catchy memory cue ONLY (keep separate from whyItMatters).
     * simpleExample: 1 short concrete everyday example starting with "For example: ..." ONLY — NEVER include Exam Question, Exam Answer, Exam Keywords, WhoAndWhat, or repeated "For example:" labels!
     * examQuestion: crisp likely exam question
     * examAnswer: direct 1-line exam answer using ONLY source facts
     * examKeywords: 2–6 trigger words/names/laws/years from the text
     * whoAndWhat: "Name (Year) → 1-line source fact" if tied to a person, else ""
   - kind="table" for ANY list of 2+ related items (e.g. 3 Views of Crime, 3 Principal Divisions, 4 Natures, 6 Major Perspectives, 6 Criminological Enterprise Sub-areas):
     * cardTitle: clean group title keeping exact count/heading
     * cardType: "Comparison Table"
     * whyItMatters: STRICTLY 1–2 short sentences explaining why this grouped list matters for exams.
     * simpleMeaning: 1–2 clear sentences introducing all items in this table.
     * memoryAcronym: short acronym for 3–6 items (e.g. "A-S-D-N: Applied · Social · Dynamic · Nationalistic"), else ""
     * memoryTrick: 1 short memory cue for recalling the list, else ""
     * rows[]: EVERY item in the list with { item, simpleMeaning (complete plain-English definition including all forces/bullets with **...** / ==...== highlights), everydayExample ("For example: ..."), examKeyword (1–4 words) }
6. flashcards[]: 4 to 10 crisp study flashcards covering EVERY law, order, author, and key term from the text.
7. quiz[]: 3 to 8 multiple-choice questions (4 distinct options, 0-based correctIndex, crisp 1-line explanation with zero pep-talk/emojis, fromKnowledgeCheck boolean). Solve ANY embedded Knowledge Check questions FIRST with fromKnowledgeCheck=true and strip raw A/B/C/D options from cards[].`;

  const missingFocusNote = missingTopics.length
    ? `\nCREATE DEDICATED CARDS/TABLES FOR EACH OF THESE REMAINING SUBTOPICS:\n${missingTopics.map((t, i) => `${i + 1}. ${t}`).join('\n')}\n`
    : '';

  const chunkContextNote = totalChunks > 1
    ? `Part ${chunkIndex} of ${totalChunks} of the lesson. DO NOT summarize, skip, or omit ANY term, Republic Act, Memorandum Order, author, date, or detail in this part.`
    : `DO NOT summarize, skip, or omit ANY term, Republic Act, Memorandum Order, author, date, or detail in these notes.`;

  const userPrompt = `Preferred Subject (auto-detect if blank): ${preferredSubject || '(auto-detect)'}
Preferred Lesson Title (auto-generate if blank): ${preferredTitle || '(auto-generate)'}
${chunkContextNote}${missingFocusNote}

ZERO INFORMATION LOSS REMINDER:
- DO NOT summarize, skip, or omit ANY term, Republic Act, Memorandum Order, author, date, or detail from the pasted text. Include EVERY SINGLE ONE of them!
- In importantWords[], list EVERY single law, order, author/scholar, and key term mentioned in the text as its own separate { term, meaning, highlightPhrase } entry with complete facts—never just 1 item!
- In simpleMeaning, cover ALL topics and laws in short 2-sentence mini-paragraphs separated by \\n\\n.
- Wrap laws/orders/authors/years in **double asterisks** and core purpose/rights in ==double equals==.
- ZERO nicknames, ZERO cheerleading pep-talks, ZERO emoji spam inside cards or explanations.

SOURCE NOTES:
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
            cardTitle: { type: 'STRING', description: 'Short section/concept title only.' },
            cardType: { type: 'STRING' },
            whyItMatters: { type: 'STRING', description: 'STRICTLY 1 crisp exam-relevance sentence ONLY. Never duplicate simpleMeaning verbatim and never include examples, memory tricks, or exam Q&As.' },
            simpleMeaning: { type: 'STRING', description: 'REQUIRED complete plain-English explanation of all facts in this section in short 2-sentence paragraphs separated by \\n\\n. Never just the card title.' },
            importantWords: {
              type: 'ARRAY',
              minItems: 1,
              description: 'REQUIRED on every concept card: every single author, law, root word, legal term, view, division, perspective, or sub-area in this section. Never just the card title.',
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
            memoryTrick: { type: 'STRING', description: '1 short catchy memory cue only.' },
            simpleExample: { type: 'STRING', description: '1 short concrete real-life example starting with For example: only. Never include Exam Question, Exam Answer, Exam Keywords, or WhoAndWhat.' },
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
          required: ['kind', 'cardTitle', 'cardType', 'whyItMatters', 'simpleMeaning']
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
    normalizedCards = normalizeAiCards(parsed, cleanedText);
  }

  // Automatic 1-time simplified retry if the model ever returns 0 cards (or when simplifiedRetry is requested)
  if (normalizedCards.length === 0) {
    const retryPrompt = `DO NOT summarize, skip, or omit ANY term, Republic Act, Memorandum Order, author, date, or detail from the source notes below. Include EVERY SINGLE ONE of them in cards[] and importantWords[]. Ignore webpage menus/navigation clutter. Wrap laws/orders/authors/years in **double asterisks** and core purpose/rights in ==double equals==. Break simpleMeaning into short 2-sentence mini-paragraphs separated by \\n\\n. Zero nicknames or emoji chains.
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
      "simpleMeaning": "2-sentence mini-paragraph 1 covering first facts with **laws/terms** and ==purpose==.\\n\\n2-sentence mini-paragraph 2 covering remaining facts without dropping anything.",
      "memoryTrick": "1 short easy memory cue.",
      "importantWords": [{ "term": "Full Law/Order/Author/Term", "meaning": "Complete plain-English meaning with all facts", "highlightPhrase": "core purpose or right" }],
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
      "rows": [{ "item": "Item 1", "simpleMeaning": "Complete ==meaning==", "everydayExample": "For example: ...", "examKeyword": "Keyword" }]
    }
  ],
  "flashcards": [{ "front": "Question?", "back": "Answer" }],
  "quiz": [{ "question": "Question?", "options": ["A", "B", "C", "D"], "correctIndex": 0, "explanation": "Source-only explanation.", "fromKnowledgeCheck": false }]
}
${missingFocusNote}
SOURCE NOTES:
${cleanedText.slice(0, 16000)}`;

    const retryText = await callGeminiWithFallback(backupKey, {
      systemInstruction: 'You are a zero-loss study guide writer. DO NOT summarize, skip, or omit ANY term, Republic Act, Memorandum Order, author, date, or detail. Include EVERY SINGLE ONE in importantWords[] and simpleMeaning mini-paragraphs.',
      contents: [{ role: 'user', parts: [{ text: retryPrompt }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        temperature: 0.2,
        maxOutputTokens: 8192
      }
    });
    const retryParsed = safeParseJson(retryText) || {};
    const retryCards = normalizeAiCards(retryParsed, cleanedText);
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

  // Zero-Information-Loss safeguard: guarantee EVERY law, Republic Act, Memorandum Order & author in the source text is preserved in importantWords[]
  normalizedCards = ensureAllSourceEntitiesCaptured(cleanedText, normalizedCards);

  const cs = parsed?.cheatSheet && typeof parsed.cheatSheet === 'object' ? parsed.cheatSheet : {};
  const rawAiTitle = String(parsed.lessonTitle || parsed.title || '').trim();
  const safeAiTitle = (rawAiTitle && !isLmsWrapperLine(rawAiTitle) && !/^(?:study guide|reading material|lm\s*\d+)/i.test(rawAiTitle))
    ? rawAiTitle
    : detectedTitle;
  const sanitizedResult = sanitizeResultStrings({
    subject: preferredSubject || parsed.subjectName || parsed.subject || 'General Studies',
    title: preferredTitle || safeAiTitle || detectedTitle || 'Study Guide',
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
