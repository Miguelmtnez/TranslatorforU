import { GoogleGenAI } from '@google/genai';

/**
 * Translates an array of text segments using Gemini API with glossary and domain context.
 * Falls back to a clear demo/mock translation if no API key is configured.
 */
export async function translateSegments({
  segments,
  sourceLang = 'auto',
  targetLang = 'es',
  domain = 'general',
  glossary = [],
  engine = 'gemini',
  apiKey = process.env.GEMINI_API_KEY,
}) {
  if (!segments || segments.length === 0) {
    return [];
  }

  // Filter out empty/whitespace-only segments while preserving indices
  const nonEmptyIndices = [];
  const nonEmptyTexts = [];
  segments.forEach((seg, idx) => {
    if (seg && seg.trim().length > 0) {
      nonEmptyIndices.push(idx);
      nonEmptyTexts.push(seg);
    }
  });

  if (nonEmptyTexts.length === 0) {
    return segments;
  }

  if (!apiKey || apiKey === 'your_gemini_api_key_here') {
    // Demo mode when no API key is provided
    const result = [...segments];
    nonEmptyIndices.forEach((origIdx, i) => {
      result[origIdx] = `[${targetLang.toUpperCase()} DEMO] ${nonEmptyTexts[i]}`;
    });
    return result;
  }

  if (engine === 'deepl') {
    return translateWithDeepL({ segments, nonEmptyIndices, nonEmptyTexts, sourceLang, targetLang, apiKey });
  }

  const ai = new GoogleGenAI({ apiKey });

  const glossaryText =
    glossary.length > 0
      ? `\nStrictly enforce these terminology translations:\n${glossary
          .map((g) => `- "${g.source}" -> "${g.target}"`)
          .join('\n')}`
      : '';

  const systemInstruction = `You are a professional, high-precision document translator.
Translate the provided JSON array of text segments from ${sourceLang === 'auto' ? 'the detected source language' : sourceLang} into ${targetLang}.
Domain/Tone: ${domain}.
Rules:
1. Preserve all formatting markers, placeholders, numbers, URLs, and line breaks.
2. Return ONLY a valid JSON array of strings with the exact same length and order as the input array.
3. Do not add explanations, markdown fences, or extra text.${glossaryText}`;

  // Batch segments in chunks of 25 to avoid token limits and maximize reliability
  const BATCH_SIZE = 25;
  const translatedNonEmpty = [];

  for (let i = 0; i < nonEmptyTexts.length; i += BATCH_SIZE) {
    const batch = nonEmptyTexts.slice(i, i + BATCH_SIZE);
    const response = await generateWithRetry(ai, {
      model: 'gemini-3.8-flash',
      contents: JSON.stringify(batch),
      config: {
        systemInstruction,
        temperature: 0.1,
        responseMimeType: 'application/json',
      },
    });

    const rawText = response.text?.trim() || '[]';
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      throw new Error('Translation engine returned invalid JSON.');
    }

    if (!Array.isArray(parsed) || parsed.length !== batch.length) {
      throw new Error(
        `Translation batch length mismatch: expected ${batch.length}, got ${Array.isArray(parsed) ? parsed.length : 'non-array'}`
      );
    }

    translatedNonEmpty.push(...parsed);
  }

  const finalSegments = [...segments];
  nonEmptyIndices.forEach((origIdx, i) => {
    finalSegments[origIdx] = translatedNonEmpty[i];
  });

  return finalSegments;
}

async function translateWithDeepL({ segments, nonEmptyIndices, nonEmptyTexts, sourceLang, targetLang, apiKey }) {
  const endpoint = apiKey.endsWith(':fx')
    ? 'https://api-free.deepl.com/v2/translate'
    : 'https://api.deepl.com/v2/translate';

  const BATCH_SIZE = 40;
  const translatedNonEmpty = [];

  for (let i = 0; i < nonEmptyTexts.length; i += BATCH_SIZE) {
    const batch = nonEmptyTexts.slice(i, i + BATCH_SIZE);
    const body = {
      text: batch,
      target_lang: targetLang.toUpperCase(),
    };
    if (sourceLang !== 'auto') {
      body.source_lang = sourceLang.toUpperCase();
    }

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `DeepL-Auth-Key ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`DeepL API error (${res.status}): ${errText}`);
    }

    const data = await res.json();
    translatedNonEmpty.push(...data.translations.map((t) => t.text));
  }

  const finalSegments = [...segments];
  nonEmptyIndices.forEach((origIdx, i) => {
    finalSegments[origIdx] = translatedNonEmpty[i];
  });
  return finalSegments;
}

async function generateWithRetry(ai, params, maxRetries = 2) {
  const fallbackModels = ['gemini-3.8-flash', 'gemini-3.8-flash-lite'];
  let lastErr;

  for (const model of fallbackModels) {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        return await ai.models.generateContent({ ...params, model });
      } catch (err) {
        lastErr = err;
        const status = err?.status || err?.code;
        const msg = String(err?.message || '');
        const isTransient = status === 503 || status === 429 || msg.includes('503') || msg.includes('429');
        const isNotFound = status === 404 || msg.includes('404');
        if (isNotFound) break; // try next model immediately
        if (!isTransient) throw err;
        if (attempt < maxRetries) {
          await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
        }
      }
    }
  }
  throw lastErr;
}
