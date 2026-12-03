// Lightweight Express server for Render / free Node.js hosting (zero Netlify credit limits)
// Serves index.html and handles GET/POST /.netlify/functions/ai using process.env.GEMINI_API_KEY
// Supports both "AQ." (Vertex AI Express) and "AIza" (Google AI Studio) keys via netlify/functions/ai.js.

import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import aiHandler from './netlify/functions/ai.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = Number(process.env.PORT) || 3000;

app.disable('x-powered-by');
app.use(express.json({ limit: '10mb' }));

// Health check for Render / uptime monitors
app.get('/health', (_req, res) => {
  res.json({ ok: true, status: 'ready' });
});

// Bridge GET & POST /.netlify/functions/ai directly to netlify/functions/ai.js
app.all('/.netlify/functions/ai', async (req, res) => {
  try {
    const protocol = req.headers['x-forwarded-proto'] || req.protocol || 'http';
    const host = req.headers.host || `localhost:${PORT}`;
    const fullUrl = `${protocol}://${host}${req.originalUrl}`;

    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (v !== undefined) {
        headers.set(k, Array.isArray(v) ? v.join(', ') : String(v));
      }
    }

    const init = { method: req.method, headers };
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      init.body = JSON.stringify(req.body ?? {});
      headers.set('content-type', 'application/json');
    }

    const webReq = new Request(fullUrl, init);
    const webRes = await aiHandler(webReq);

    res.status(webRes.status);
    webRes.headers.forEach((value, key) => {
      if (key.toLowerCase() !== 'content-length') {
        res.setHeader(key, value);
      }
    });

    const text = await webRes.text();
    res.send(text);
  } catch (err) {
    console.error('Server AI route error:', err);
    res.status(500).json({ error: err?.message || 'Internal server error' });
  }
});

// Serve static assets and index.html
app.use(express.static(__dirname, {
  index: 'index.html',
  dotfiles: 'ignore'
}));

app.get('/', (_req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`CapyStudy server running on http://localhost:${PORT}`);
});
