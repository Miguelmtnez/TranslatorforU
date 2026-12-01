import 'dotenv/config';
import express from 'express';
import multer from 'multer';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDocument } from './src/parsers.js';
import { translateSegments } from './src/translator.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });

app.use(express.json({ limit: '25mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// In-memory store for active translation sessions (allows side-by-side editing before download)
const sessions = new Map();

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    hasApiKey: Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== 'your_gemini_api_key_here'),
  });
});

app.post('/api/translate', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No se recibió ningún archivo.' });
    }

    const { sourceLang = 'auto', targetLang = 'es', domain = 'general', engine = 'gemini', glossary = '[]', apiKey } = req.body;
    const defaultKey = engine === 'deepl' ? process.env.DEEPL_API_KEY : process.env.GEMINI_API_KEY;
    const activeKey = apiKey || defaultKey;
    const ext = path.extname(req.file.originalname).toLowerCase();

    // Use DeepL Document Translation API for layout-preserving PDF/DOCX/PPTX/XLSX (DeepL limit: 10 MB)
    const DEEPL_DOC_MAX_BYTES = 10 * 1024 * 1024;
    if (
      engine === 'deepl' &&
      activeKey &&
      req.file.size <= DEEPL_DOC_MAX_BYTES &&
      ['.pdf', '.docx', '.pptx', '.xlsx'].includes(ext)
    ) {
      const resultBuffer = await translateDocumentWithDeepL({
        buffer: req.file.buffer,
        filename: req.file.originalname,
        sourceLang,
        targetLang,
        apiKey: activeKey,
      });
      const sessionId = crypto.randomUUID();
      sessions.set(sessionId, {
        originalName: req.file.originalname,
        rebuild: async () => ({
          buffer: resultBuffer,
          ext,
          mime: req.file.mimetype || 'application/octet-stream',
        }),
      });
      setTimeout(() => sessions.delete(sessionId), 30 * 60 * 1000).unref();

      return res.json({
        sessionId,
        originalName: req.file.originalname,
        directDownload: true,
        segments: [],
        translated: [],
        demoMode: false,
      });
    }

    let parsedGlossary = [];
    try {
      parsedGlossary = JSON.parse(glossary);
    } catch {
      parsedGlossary = [];
    }

    const parsedDoc = await parseDocument(req.file.buffer, req.file.originalname);
    const translated = await translateSegments({
      segments: parsedDoc.segments,
      sourceLang,
      targetLang,
      domain,
      glossary: parsedGlossary,
      engine,
      apiKey: activeKey,
    });

    const sessionId = crypto.randomUUID();
    sessions.set(sessionId, {
      originalName: req.file.originalname,
      rebuild: parsedDoc.rebuild,
    });

    // Clean up old sessions after 30 minutes
    setTimeout(() => sessions.delete(sessionId), 30 * 60 * 1000).unref();

    res.json({
      sessionId,
      originalName: req.file.originalname,
      segments: parsedDoc.segments,
      translated,
      demoMode: !(apiKey || (process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== 'your_gemini_api_key_here')),
    });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Error al procesar el documento.' });
  }
});

app.post('/api/download/:sessionId', async (req, res) => {
  try {
    const session = sessions.get(req.params.sessionId);
    if (!session) {
      return res.status(404).json({ error: 'Sesión expirada o no encontrada.' });
    }

    const { translated } = req.body;
    if (!Array.isArray(translated)) {
      return res.status(400).json({ error: 'Formato de segmentos inválido.' });
    }

    const { buffer, ext, mime } = await session.rebuild(translated);
    const baseName = path.basename(session.originalName, path.extname(session.originalName));
    const downloadName = `${baseName}_translated${ext}`;

    res.setHeader('Content-Type', mime);
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(downloadName)}"`);
    res.send(buffer);
  } catch (err) {
    res.status(500).json({ error: err.message || 'Error al reconstruir el documento.' });
  }
});

const PORT = process.env.PORT || 3000;
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  app.listen(PORT, () => {
    console.log(`TranslatorforU running at http://localhost:${PORT}`);
  });
}

export default app;

async function translateDocumentWithDeepL({ buffer, filename, sourceLang, targetLang, apiKey }) {
  const baseUrl = apiKey.endsWith(':fx') ? 'https://api-free.deepl.com/v2' : 'https://api.deepl.com/v2';

  const form = new FormData();
  form.append('file', new Blob([buffer]), filename);
  form.append('target_lang', targetLang.toUpperCase());
  if (sourceLang !== 'auto') {
    form.append('source_lang', sourceLang.toUpperCase());
  }

  const uploadRes = await fetch(`${baseUrl}/document`, {
    method: 'POST',
    headers: { Authorization: `DeepL-Auth-Key ${apiKey}` },
    body: form,
  });
  if (!uploadRes.ok) {
    throw new Error(`DeepL Document upload error (${uploadRes.status}): ${await uploadRes.text()}`);
  }
  const { document_id, document_key } = await uploadRes.json();

  // Poll until translation is done
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    const statusRes = await fetch(`${baseUrl}/document/${document_id}`, {
      method: 'POST',
      headers: {
        Authorization: `DeepL-Auth-Key ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ document_key }),
    });
    if (!statusRes.ok) {
      throw new Error(`DeepL status error (${statusRes.status}): ${await statusRes.text()}`);
    }
    const statusData = await statusRes.json();
    if (statusData.status === 'done') break;
    if (statusData.status === 'error') {
      throw new Error(statusData.error_message || 'DeepL failed to translate document.');
    }
  }

  const resultRes = await fetch(`${baseUrl}/document/${document_id}/result`, {
    method: 'POST',
    headers: {
      Authorization: `DeepL-Auth-Key ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ document_key }),
  });
  if (!resultRes.ok) {
    throw new Error(`DeepL download error (${resultRes.status}): ${await resultRes.text()}`);
  }
  return Buffer.from(await resultRes.arrayBuffer());
}
