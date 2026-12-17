import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const SAFE_FORMAT_RE = /^[a-z0-9]{1,10}$/;
const UNSAFE_FILENAME_RE = /[\\/\0\r\n\t<>:"|?*`$;]/;

export const TABULAR_FORMATS = new Set(['csv', 'tsv', 'json', 'jsonl']);

export const FFMPEG_AUDIO_FORMATS = new Set(['mp3', 'wav', 'flac', 'ogg', 'aac', 'm4a']);
export const FFMPEG_VIDEO_FORMATS = new Set(['mp4', 'webm', 'mkv', 'mov', 'avi']);
export const FFMPEG_FORMATS = new Set([...FFMPEG_AUDIO_FORMATS, ...FFMPEG_VIDEO_FORMATS]);

export const IMAGEMAGICK_FORMATS = new Set([
  'png',
  'jpg',
  'jpeg',
  'webp',
  'gif',
  'bmp',
  'tiff',
  'tif',
  'ico',
  'avif',
]);

export const PANDOC_INPUT_MAP = {
  md: 'markdown',
  markdown: 'markdown',
  html: 'html',
  htm: 'html',
  docx: 'docx',
  rst: 'rst',
};

export const PANDOC_OUTPUT_MAP = {
  md: 'gfm',
  markdown: 'gfm',
  html: 'html5',
  docx: 'docx',
  rst: 'rst',
  txt: 'plain',
};

export const MIME_BY_FORMAT = {
  csv: 'text/csv; charset=utf-8',
  tsv: 'text/tab-separated-values; charset=utf-8',
  json: 'application/json; charset=utf-8',
  jsonl: 'application/x-ndjson; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  html: 'text/html; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  markdown: 'text/markdown; charset=utf-8',
  rst: 'text/x-rst; charset=utf-8',
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
  tiff: 'image/tiff',
  tif: 'image/tiff',
  ico: 'image/x-icon',
  avif: 'image/avif',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  flac: 'audio/flac',
  ogg: 'audio/ogg',
  aac: 'audio/aac',
  m4a: 'audio/mp4',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  mov: 'video/quicktime',
  avi: 'video/x-msvideo',
};

export class LocalConversionError extends Error {
  constructor(status, code, message, details = null) {
    super(message);
    this.name = 'LocalConversionError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function normalizeFormat(value) {
  if (typeof value !== 'string') return '';
  return value.trim().toLowerCase().replace(/^\.+/, '');
}

export function assertSafeFormat(value, label = 'format') {
  const fmt = normalizeFormat(value);
  if (!fmt || !SAFE_FORMAT_RE.test(fmt)) {
    throw new LocalConversionError(
      400,
      'invalid_format',
      `Invalid ${label}: must contain only 1-10 lowercase letters or digits.`,
    );
  }
  return fmt;
}

export function assertSafeFileName(rawName) {
  if (typeof rawName !== 'string') {
    throw new LocalConversionError(400, 'invalid_filename', 'A valid fileName is required.');
  }
  const trimmed = rawName.trim();
  if (!trimmed || trimmed.length > 255) {
    throw new LocalConversionError(
      400,
      'invalid_filename',
      'fileName must be between 1 and 255 characters.',
    );
  }
  if (
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('..') ||
    trimmed.startsWith('-') ||
    UNSAFE_FILENAME_RE.test(trimmed) ||
    /[\x00-\x1f\x7f]/.test(trimmed)
  ) {
    throw new LocalConversionError(
      400,
      'invalid_filename',
      'fileName contains forbidden path or shell characters.',
    );
  }
  return trimmed;
}

export function buildOutputFileName(inputFileName, targetFormat) {
  const safeInput = assertSafeFileName(inputFileName);
  const safeTarget = assertSafeFormat(targetFormat, 'target format');
  const ext = extname(safeInput);
  const stem = (ext ? safeInput.slice(0, -ext.length) : safeInput)
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 180);
  const base = stem || 'converted';
  if (ext.toLowerCase() === `.${safeTarget}`) {
    return `${base}-optimized.${safeTarget}`;
  }
  return `${base}.${safeTarget}`;
}

export function inferFormatFromFileName(fileName) {
  const safe = assertSafeFileName(fileName);
  const ext = extname(safe);
  if (!ext) return '';
  return normalizeFormat(ext);
}

// ---------------------------------------------------------------------------
// Pure JS RFC-4180 Tabular Converter (CSV <-> TSV <-> JSON <-> JSONL)
// ---------------------------------------------------------------------------

/**
 * Parse RFC-4180 delimited text (CSV with ',' or TSV with '\t') into a 2D array of strings.
 * Handles UTF-8 BOM, quoted delimiters, embedded LF/CRLF newlines, and escaped "" quotes.
 */
export function parseDelimitedRows(input, delimiter = ',') {
  let text = typeof input === 'string' ? input : Buffer.from(input).toString('utf8');
  if (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1);
  }
  if (text.length === 0) return [];

  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let fieldStarted = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];

    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && !fieldStarted) {
      inQuotes = true;
      fieldStarted = true;
      continue;
    }

    if (ch === delimiter) {
      row.push(field);
      field = '';
      fieldStarted = false;
      continue;
    }

    if (ch === '\r') {
      if (text[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      fieldStarted = false;
      continue;
    }

    if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      fieldStarted = false;
      continue;
    }

    field += ch;
    fieldStarted = true;
  }

  if (inQuotes) {
    throw new LocalConversionError(
      422,
      'malformed_tabular',
      'Malformed delimited input: unterminated quoted field.',
    );
  }

  // Push trailing row unless the file ended right after a newline
  if (fieldStarted || field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows;
}

function rowsToRecords(rows) {
  if (!rows.length) return [];
  const rawHeaders = rows[0];
  const seen = new Map();
  const headers = rawHeaders.map((raw, idx) => {
    const base = String(raw ?? '').trim() || `column_${idx + 1}`;
    const count = seen.get(base) || 0;
    seen.set(base, count + 1);
    return count === 0 ? base : `${base}_${count + 1}`;
  });

  const records = [];
  for (let r = 1; r < rows.length; r++) {
    const cells = rows[r];
    if (cells.length === 1 && cells[0] === '' && headers.length > 1) {
      continue;
    }
    const obj = {};
    const width = Math.max(headers.length, cells.length);
    for (let c = 0; c < width; c++) {
      const key = c < headers.length ? headers[c] : `column_${c + 1}`;
      obj[key] = c < cells.length ? cells[c] : '';
    }
    records.push(obj);
  }
  return records;
}

function cellToString(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
}

function escapeDelimitedCell(text, delimiter) {
  if (
    text.includes(delimiter) ||
    text.includes('"') ||
    text.includes('\n') ||
    text.includes('\r')
  ) {
    return `"${text.replaceAll('"', '""')}"`;
  }
  return text;
}

export function serializeDelimitedRecords(records, delimiter = ',') {
  if (!Array.isArray(records) || records.length === 0) return '';
  const headerSet = new Set();
  for (const rec of records) {
    if (rec && typeof rec === 'object' && !Array.isArray(rec)) {
      for (const key of Object.keys(rec)) headerSet.add(key);
    }
  }
  const headers = [...headerSet];
  if (headers.length === 0) return '';

  const lines = [headers.map((h) => escapeDelimitedCell(h, delimiter)).join(delimiter)];
  for (const rec of records) {
    const row = headers.map((h) => escapeDelimitedCell(cellToString(rec?.[h]), delimiter));
    lines.push(row.join(delimiter));
  }
  return `${lines.join('\n')}\n`;
}

function parseJsonRecords(text) {
  const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  let parsed;
  try {
    parsed = JSON.parse(clean);
  } catch (err) {
    throw new LocalConversionError(422, 'invalid_json', `Invalid JSON input: ${err.message}`);
  }

  if (Array.isArray(parsed)) {
    if (parsed.length === 0) return [];
    if (Array.isArray(parsed[0])) {
      return rowsToRecords(parsed.map((row) => (Array.isArray(row) ? row.map(cellToString) : [cellToString(row)])));
    }
    return parsed.map((item) =>
      item && typeof item === 'object' && !Array.isArray(item) ? item : { value: item },
    );
  }

  if (parsed && typeof parsed === 'object') {
    return [parsed];
  }

  return [{ value: parsed }];
}

function parseJsonlRecords(text) {
  const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const lines = clean.split(/\r?\n/);
  const records = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      throw new LocalConversionError(
        422,
        'invalid_jsonl',
        `Invalid JSONL on line ${i + 1}: ${err.message}`,
      );
    }
    records.push(
      parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { value: parsed },
    );
  }
  return records;
}

export function convertTabular(buffer, fromFormat, toFormat) {
  const from = assertSafeFormat(fromFormat, 'source format');
  const to = assertSafeFormat(toFormat, 'target format');
  if (!TABULAR_FORMATS.has(from) || !TABULAR_FORMATS.has(to)) {
    throw new LocalConversionError(
      400,
      'unsupported_local_conversion',
      `Tabular converter does not support ${from} -> ${to}.`,
    );
  }

  const text = Buffer.isBuffer(buffer) ? buffer.toString('utf8') : String(buffer);
  let records;
  if (from === 'csv') {
    records = rowsToRecords(parseDelimitedRows(text, ','));
  } else if (from === 'tsv') {
    records = rowsToRecords(parseDelimitedRows(text, '\t'));
  } else if (from === 'json') {
    records = parseJsonRecords(text);
  } else {
    records = parseJsonlRecords(text);
  }

  let outputText;
  if (to === 'csv') {
    outputText = serializeDelimitedRecords(records, ',');
  } else if (to === 'tsv') {
    outputText = serializeDelimitedRecords(records, '\t');
  } else if (to === 'json') {
    outputText = `${JSON.stringify(records, null, 2)}\n`;
  } else {
    outputText = records.length ? `${records.map((r) => JSON.stringify(r)).join('\n')}\n` : '';
  }

  return Buffer.from(outputText, 'utf8');
}

// ---------------------------------------------------------------------------
// Optional Standard Open-Source OS CLI Tool Detection & Sandboxed Execution
// ---------------------------------------------------------------------------

async function probeBinary(binary, args, verifyFn = null) {
  if (!binary) return { available: false, binary: null, version: null };
  try {
    const { stdout, stderr } = await execFileAsync(binary, args, {
      timeout: 5_000,
      maxBuffer: 256 * 1024,
      windowsHide: true,
    });
    const combined = `${stdout || ''}\n${stderr || ''}`.trim();
    if (verifyFn && !verifyFn(combined)) {
      return { available: false, binary: null, version: null };
    }
    const firstLine = combined.split(/\r?\n/).find((l) => l.trim().length > 0) || 'detected';
    return { available: true, binary, version: firstLine.slice(0, 120) };
  } catch {
    return { available: false, binary: null, version: null };
  }
}

export async function detectLocalTools(overrides = {}) {
  const [ffmpeg, magick, legacyConvert, qpdf, pdftotext, pandoc] = await Promise.all([
    probeBinary(overrides.ffmpeg ?? 'ffmpeg', ['-version'], (out) => /ffmpeg version/i.test(out)),
    probeBinary(overrides.magick ?? 'magick', ['-version'], (out) => /ImageMagick/i.test(out)),
    probeBinary(overrides.convert ?? 'convert', ['-version'], (out) => /ImageMagick/i.test(out)),
    probeBinary(overrides.qpdf ?? 'qpdf', ['--version'], (out) => /qpdf/i.test(out)),
    probeBinary(overrides.pdftotext ?? 'pdftotext', ['-v'], (out) => /pdftotext|poppler/i.test(out)),
    probeBinary(overrides.pandoc ?? 'pandoc', ['--version'], (out) => /pandoc/i.test(out)),
  ]);

  const imagemagick = magick.available ? magick : legacyConvert;

  return {
    tabular: {
      available: true,
      binary: 'builtin',
      version: 'RFC-4180 pure JS (CSV/TSV/JSON/JSONL)',
    },
    ffmpeg,
    imagemagick,
    qpdf,
    pdftotext,
    pandoc,
  };
}

export function listLocalCapabilities(tools) {
  const formats = [
    { id: 'csv', name: 'CSV', category: 'data', to: ['tsv', 'json', 'jsonl'], engine: 'tabular' },
    { id: 'tsv', name: 'TSV', category: 'data', to: ['csv', 'json', 'jsonl'], engine: 'tabular' },
    { id: 'json', name: 'JSON', category: 'data', to: ['csv', 'tsv', 'jsonl'], engine: 'tabular' },
    { id: 'jsonl', name: 'JSONL', category: 'data', to: ['csv', 'tsv', 'json'], engine: 'tabular' },
  ];

  const pdfTargets = [];
  if (tools?.qpdf?.available) pdfTargets.push('pdf');
  if (tools?.pdftotext?.available) pdfTargets.push('txt');
  if (pdfTargets.length > 0) {
    formats.push({
      id: 'pdf',
      name: 'PDF',
      category: 'document',
      to: pdfTargets,
      engine: [tools?.qpdf?.available ? 'qpdf' : null, tools?.pdftotext?.available ? 'pdftotext' : null]
        .filter(Boolean)
        .join('+'),
    });
  }

  if (tools?.pandoc?.available) {
    const pandocTargets = ['html', 'md', 'docx', 'rst', 'txt'];
    for (const id of ['md', 'html', 'docx', 'rst']) {
      formats.push({
        id,
        name: id.toUpperCase(),
        category: 'document',
        to: pandocTargets.filter((t) => t !== id),
        engine: 'pandoc',
      });
    }
  }

  if (tools?.imagemagick?.available) {
    const imageList = ['png', 'jpg', 'webp', 'gif', 'bmp', 'tiff', 'ico', 'avif'];
    for (const id of imageList) {
      formats.push({
        id,
        name: id.toUpperCase(),
        category: 'image',
        to: imageList.filter((t) => t !== id),
        engine: 'imagemagick',
      });
    }
  }

  if (tools?.ffmpeg?.available) {
    const audioList = [...FFMPEG_AUDIO_FORMATS];
    const videoList = [...FFMPEG_VIDEO_FORMATS];
    for (const id of audioList) {
      formats.push({
        id,
        name: id.toUpperCase(),
        category: 'audio',
        to: audioList.filter((t) => t !== id),
        engine: 'ffmpeg',
      });
    }
    for (const id of videoList) {
      formats.push({
        id,
        name: id.toUpperCase(),
        category: 'video',
        to: [...videoList.filter((t) => t !== id), ...audioList],
        engine: 'ffmpeg',
      });
    }
  }

  return formats;
}

export function selectLocalAdapter(fromFormat, toFormat, tools) {
  const from = normalizeFormat(fromFormat);
  const to = normalizeFormat(toFormat);
  if (!SAFE_FORMAT_RE.test(from) || !SAFE_FORMAT_RE.test(to)) return null;

  if (TABULAR_FORMATS.has(from) && TABULAR_FORMATS.has(to)) {
    return 'tabular';
  }
  if (from === 'pdf' && to === 'pdf' && tools?.qpdf?.available) {
    return 'qpdf';
  }
  if (from === 'pdf' && to === 'txt' && tools?.pdftotext?.available) {
    return 'pdftotext';
  }
  if (PANDOC_INPUT_MAP[from] && PANDOC_OUTPUT_MAP[to] && from !== to && tools?.pandoc?.available) {
    return 'pandoc';
  }
  if (IMAGEMAGICK_FORMATS.has(from) && IMAGEMAGICK_FORMATS.has(to) && tools?.imagemagick?.available) {
    return 'imagemagick';
  }
  if (FFMPEG_FORMATS.has(from) && FFMPEG_FORMATS.has(to) && tools?.ffmpeg?.available) {
    // Allow audio->audio, video->video, video->audio (disallow audio->video since no video stream)
    if (FFMPEG_AUDIO_FORMATS.has(from) && FFMPEG_VIDEO_FORMATS.has(to)) {
      return null;
    }
    return 'ffmpeg';
  }
  return null;
}

function buildCliCommand(adapter, tools, from, to, inputPath, outputPath) {
  if (adapter === 'qpdf') {
    return {
      binary: tools.qpdf.binary,
      args: ['--linearize', '--object-streams=generate', inputPath, outputPath],
      allowedExitCodes: new Set([0, 3]),
    };
  }
  if (adapter === 'pdftotext') {
    return {
      binary: tools.pdftotext.binary,
      args: ['-enc', 'UTF-8', inputPath, outputPath],
      allowedExitCodes: new Set([0]),
    };
  }
  if (adapter === 'pandoc') {
    return {
      binary: tools.pandoc.binary,
      args: [
        '--from',
        PANDOC_INPUT_MAP[from],
        '--to',
        PANDOC_OUTPUT_MAP[to],
        '--standalone',
        '--output',
        outputPath,
        inputPath,
      ],
      allowedExitCodes: new Set([0]),
    };
  }
  if (adapter === 'imagemagick') {
    return {
      binary: tools.imagemagick.binary,
      args: [inputPath, '-auto-orient', outputPath],
      allowedExitCodes: new Set([0]),
    };
  }
  if (adapter === 'ffmpeg') {
    const args = ['-y', '-nostdin', '-hide_banner', '-loglevel', 'error', '-i', inputPath];
    if (FFMPEG_AUDIO_FORMATS.has(to)) {
      args.push('-vn');
    }
    args.push(outputPath);
    return {
      binary: tools.ffmpeg.binary,
      args,
      allowedExitCodes: new Set([0]),
    };
  }
  throw new LocalConversionError(
    400,
    'unsupported_local_conversion',
    `No local adapter available for ${from} -> ${to}.`,
  );
}

/**
 * Convert a file buffer locally using either the built-in RFC-4180 tabular engine
 * or a detected open-source CLI tool executed in an isolated temp directory.
 */
export async function convertLocally({
  buffer,
  fileName,
  from,
  to,
  tools,
  timeoutMs = 120_000,
}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new LocalConversionError(400, 'empty_file', 'Input file must not be empty.');
  }
  const safeName = assertSafeFileName(fileName);
  const targetFormat = assertSafeFormat(to, 'target format');
  const sourceFormat = assertSafeFormat(
    from || inferFormatFromFileName(safeName),
    'source format',
  );

  const detectedTools = tools || (await detectLocalTools());
  const adapter = selectLocalAdapter(sourceFormat, targetFormat, detectedTools);
  if (!adapter) {
    throw new LocalConversionError(
      400,
      'unsupported_local_conversion',
      `Local conversion ${sourceFormat} -> ${targetFormat} is not available. Switch to Converter Studio Cloud API mode for 615 formats.`,
    );
  }

  const outputName = buildOutputFileName(safeName, targetFormat);
  const contentType = MIME_BY_FORMAT[targetFormat] || 'application/octet-stream';

  if (adapter === 'tabular') {
    const outBuffer = convertTabular(buffer, sourceFormat, targetFormat);
    return {
      buffer: outBuffer,
      outputName,
      contentType,
      engine: 'local:tabular',
      from: sourceFormat,
      to: targetFormat,
    };
  }

  // CLI conversion in an isolated per-job temp directory with fixed safe filenames.
  // User filenames are NEVER passed to child_process.execFile.
  const jobDir = await mkdtemp(join(tmpdir(), 'csw-job-'));
  try {
    const inputPath = join(jobDir, `input.${sourceFormat}`);
    const outputPath = join(jobDir, `output.${targetFormat}`);
    await writeFile(inputPath, buffer, { mode: 0o600 });

    const { binary, args, allowedExitCodes } = buildCliCommand(
      adapter,
      detectedTools,
      sourceFormat,
      targetFormat,
      inputPath,
      outputPath,
    );

    try {
      await execFileAsync(binary, args, {
        cwd: jobDir,
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      });
    } catch (err) {
      const code = typeof err?.code === 'number' ? err.code : null;
      if (!allowedExitCodes.has(code)) {
        const stderr = typeof err?.stderr === 'string' ? err.stderr.trim().slice(0, 300) : '';
        throw new LocalConversionError(
          422,
          'local_tool_failed',
          `Local ${adapter} conversion failed${stderr ? `: ${stderr}` : '.'}`,
        );
      }
    }

    const outInfo = await stat(outputPath).catch(() => null);
    if (!outInfo || !outInfo.isFile()) {
      throw new LocalConversionError(
        422,
        'local_tool_no_output',
        `Local ${adapter} completed without producing an output file.`,
      );
    }

    const outBuffer = await readFile(outputPath);
    return {
      buffer: outBuffer,
      outputName,
      contentType,
      engine: `local:${adapter}`,
      from: sourceFormat,
      to: targetFormat,
    };
  } finally {
    await rm(jobDir, { recursive: true, force: true });
  }
}
