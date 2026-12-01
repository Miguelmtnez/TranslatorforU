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
    let parsedGlossary = [];
    try {
      parsedGlossary = JSON.parse(glossary);
    } catch {
      parsedGlossary = [];
    }

    const parsedDoc = await parseDocument(req.file.buffer, req.file.originalname);
    const defaultKey = engine === 'deepl' ? process.env.DEEPL_API_KEY : process.env.GEMINI_API_KEY;
    const translated = await translateSegments({
      segments: parsedDoc.segments,
      sourceLang,
      targetLang,
      domain,
      glossary: parsedGlossary,
      engine,
      apiKey: apiKey || defaultKey,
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
