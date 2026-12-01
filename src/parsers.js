import path from 'node:path';
import JSZip from 'jszip';
import * as XLSX from 'xlsx';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import pdfParse from 'pdf-parse/lib/pdf-parse.js';

/**
 * Extracts translatable text segments from a file buffer based on its extension.
 * Returns { segments: string[], rebuild: (translatedSegments: string[]) => Promise<{ buffer: Buffer, ext: string, mime: string }> }
 */
export async function parseDocument(buffer, originalName) {
  const ext = path.extname(originalName).toLowerCase();

  if (['.txt', '.md', '.csv', '.html', '.htm', '.srt'].includes(ext)) {
    const text = buffer.toString('utf-8');
    const segments = text.split(/\r?\n/);
    return {
      segments,
      async rebuild(translated) {
        const mimeMap = {
          '.txt': 'text/plain; charset=utf-8',
          '.md': 'text/markdown; charset=utf-8',
          '.csv': 'text/csv; charset=utf-8',
          '.html': 'text/html; charset=utf-8',
          '.htm': 'text/html; charset=utf-8',
          '.srt': 'text/plain; charset=utf-8',
        };
        return {
          buffer: Buffer.from(translated.join('\n'), 'utf-8'),
          ext,
          mime: mimeMap[ext] || 'text/plain; charset=utf-8',
        };
      },
    };
  }

  if (ext === '.json') {
    const data = JSON.parse(buffer.toString('utf-8'));
    const segments = [];
    const paths = [];

    function walk(node, currentPath) {
      if (typeof node === 'string') {
        segments.push(node);
        paths.push(currentPath);
      } else if (Array.isArray(node)) {
        node.forEach((item, idx) => walk(item, [...currentPath, idx]));
      } else if (node && typeof node === 'object') {
        Object.keys(node).forEach((key) => walk(node[key], [...currentPath, key]));
      }
    }
    walk(data, []);

    return {
      segments,
      async rebuild(translated) {
        const cloned = structuredClone(data);
        paths.forEach((p, idx) => {
          let target = cloned;
          for (let i = 0; i < p.length - 1; i++) {
            target = target[p[i]];
          }
          if (p.length > 0) {
            target[p[p.length - 1]] = translated[idx];
          }
        });
        return {
          buffer: Buffer.from(JSON.stringify(cloned, null, 2), 'utf-8'),
          ext: '.json',
          mime: 'application/json; charset=utf-8',
        };
      },
    };
  }

  if (ext === '.docx') {
    const zip = await JSZip.loadAsync(buffer);
    const docFile = zip.file('word/document.xml');
    if (!docFile) {
      throw new Error('Invalid DOCX: missing word/document.xml');
    }
    const xml = await docFile.async('string');

    // Match <w:t ...>content</w:t>
    const regex = /(<w:t(?:\s[^>]*)?>)([\s\S]*?)(<\/w:t>)/g;
    const matches = [];
    const segments = [];
    let match;
    while ((match = regex.exec(xml)) !== null) {
      matches.push({
        full: match[0],
        open: match[1],
        text: match[2],
        close: match[3],
        index: match.index,
      });
      segments.push(decodeXmlEntities(match[2]));
    }

    return {
      segments,
      async rebuild(translated) {
        let newXml = '';
        let lastIndex = 0;
        matches.forEach((m, idx) => {
          newXml += xml.slice(lastIndex, m.index);
          const escaped = encodeXmlEntities(translated[idx] ?? m.text);
          newXml += `${m.open}${escaped}${m.close}`;
          lastIndex = m.index + m.full.length;
        });
        newXml += xml.slice(lastIndex);

        zip.file('word/document.xml', newXml);
        const outBuffer = await zip.generateAsync({ type: 'nodebuffer' });
        return {
          buffer: outBuffer,
          ext: '.docx',
          mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        };
      },
    };
  }

  if (ext === '.xlsx') {
    const workbook = XLSX.read(buffer, { type: 'buffer' });
    const segments = [];
    const cellRefs = [];

    workbook.SheetNames.forEach((sheetName) => {
      const sheet = workbook.Sheets[sheetName];
      Object.keys(sheet).forEach((cellAddr) => {
        if (cellAddr.startsWith('!')) return;
        const cell = sheet[cellAddr];
        if (cell && cell.t === 's' && typeof cell.v === 'string') {
          segments.push(cell.v);
          cellRefs.push({ sheetName, cellAddr });
        }
      });
    });

    return {
      segments,
      async rebuild(translated) {
        cellRefs.forEach((ref, idx) => {
          const cell = workbook.Sheets[ref.sheetName][ref.cellAddr];
          cell.v = translated[idx];
          delete cell.w;
          delete cell.h;
        });
        const outBuffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
        return {
          buffer: outBuffer,
          ext: '.xlsx',
          mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        };
      },
    };
  }

  if (ext === '.pdf') {
    const data = await pdfParse(buffer);
    const segments = data.text.split(/\r?\n/);
    return {
      segments,
      async rebuild(translated) {
        const pdfDoc = await PDFDocument.create();
        const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
        const fontSize = 11;
        const lineHeight = 15;
        const margin = 50;
        let page = pdfDoc.addPage([595.28, 841.89]); // A4
        let y = page.getHeight() - margin;
        const maxWidth = page.getWidth() - margin * 2;

        for (const rawLine of translated) {
          const line = (rawLine || '').replace(/[^\x20-\xFF]/g, ' ');
          const words = line.split(' ');
          let current = '';

          for (const word of words) {
            const test = current ? `${current} ${word}` : word;
            if (font.widthOfTextAtSize(test, fontSize) > maxWidth && current) {
              if (y < margin + lineHeight) {
                page = pdfDoc.addPage([595.28, 841.89]);
                y = page.getHeight() - margin;
              }
              page.drawText(current, { x: margin, y, size: fontSize, font, color: rgb(0, 0, 0) });
              y -= lineHeight;
              current = word;
            } else {
              current = test;
            }
          }

          if (y < margin + lineHeight) {
            page = pdfDoc.addPage([595.28, 841.89]);
            y = page.getHeight() - margin;
          }
          if (current) {
            page.drawText(current, { x: margin, y, size: fontSize, font, color: rgb(0, 0, 0) });
          }
          y -= lineHeight;
        }

        const pdfBytes = await pdfDoc.save();
        return {
          buffer: Buffer.from(pdfBytes),
          ext: '.pdf',
          mime: 'application/pdf',
        };
      },
    };
  }

  throw new Error(`Unsupported file format: ${ext}`);
}

function decodeXmlEntities(str) {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function encodeXmlEntities(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}
