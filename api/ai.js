// Vercel Serverless Function bridging (req, res) to netlify/functions/ai.js
// Uses ESM syntax to match "type": "module" in package.json.

import { handler } from '../netlify/functions/ai.js';

export default async function vercelAiHandler(req, res) {
  try {
    if (String(req.method || '').toUpperCase() === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      return res.status(204).end();
    }

    const rawBody = typeof req.body === 'string'
      ? req.body
      : (req.body ? JSON.stringify(req.body) : '');

    const result = await handler(
      {
        httpMethod: req.method,
        headers: req.headers || {},
        queryStringParameters: req.query || {},
        body: rawBody,
        isBase64Encoded: false
      },
      {}
    );

    if (result?.headers && typeof result.headers === 'object') {
      for (const [k, v] of Object.entries(result.headers)) {
        if (k.toLowerCase() !== 'content-length' && v !== undefined) {
          res.setHeader(k, v);
        }
      }
    }

    return res.status(result?.statusCode || 200).send(result?.body ?? '');
  } catch (err) {
    console.error('Vercel api/ai error:', err);
    return res.status(500).json({ ok: false, error: err?.message || 'Study Guide error: internal server error.' });
  }
}
