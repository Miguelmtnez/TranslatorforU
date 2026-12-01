import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDocument } from '../src/parsers.js';
import { translateSegments } from '../src/translator.js';

test('parseDocument handles TXT and rebuilds', async () => {
  const input = Buffer.from('Hello world\nSecond line', 'utf-8');
  const parsed = await parseDocument(input, 'sample.txt');
  assert.deepEqual(parsed.segments, ['Hello world', 'Second line']);

  const rebuilt = await parsed.rebuild(['Hola mundo', 'Segunda línea']);
  assert.equal(rebuilt.ext, '.txt');
  assert.equal(rebuilt.buffer.toString('utf-8'), 'Hola mundo\nSegunda línea');
});

test('parseDocument handles JSON and preserves keys', async () => {
  const input = Buffer.from(JSON.stringify({ title: 'Welcome', nested: { ok: 'Yes' } }), 'utf-8');
  const parsed = await parseDocument(input, 'data.json');
  assert.deepEqual(parsed.segments, ['Welcome', 'Yes']);

  const rebuilt = await parsed.rebuild(['Bienvenido', 'Sí']);
  const out = JSON.parse(rebuilt.buffer.toString('utf-8'));
  assert.deepEqual(out, { title: 'Bienvenido', nested: { ok: 'Sí' } });
});

test('translateSegments works in demo mode without API key', async () => {
  const result = await translateSegments({
    segments: ['Hello', '', 'World'],
    targetLang: 'es',
    apiKey: '',
  });
  assert.equal(result[0], '[ES DEMO] Hello');
  assert.equal(result[1], '');
  assert.equal(result[2], '[ES DEMO] World');
});
