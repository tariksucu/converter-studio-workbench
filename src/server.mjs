import { existsSync } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, extname, normalize, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  CloudApiError,
  ConverterStudioCloudClient,
  WORKBENCH_VERSION,
} from './cloud-client.mjs';
import {
  LocalConversionError,
  assertSafeFileName,
  convertLocally,
  detectLocalTools,
  listLocalCapabilities,
} from './local-converter.mjs';
import { createWatcherFromEnv } from './watcher.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = resolve(HERE, 'public');

export const STRICT_CSP =
  "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; font-src 'self'; frame-ancestors 'none'";

const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

const CLOUD_OPTION_QUERY_KEYS = [
  'quality',
  'ocr',
  'ocrLang',
  'dpi',
  'pages',
  'width',
  'height',
  'fps',
  'bitrate',
  'targetSizeMb',
  'compress',
  'preset',
  'stripMetadata',
  'pageSize',
  'orientation',
];

function runningInContainer() {
  return (
    process.env.CONTAINER === '1' ||
    existsSync('/.dockerenv') ||
    existsSync('/run/.containerenv')
  );
}

function applySecurityHeaders(res, isApi = false) {
  res.setHeader('Content-Security-Policy', STRICT_CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (isApi) {
    res.setHeader('Cache-Control', 'no-store');
  }
}

function sendJson(res, status, payload) {
  applySecurityHeaders(res, true);
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
  });
  res.end(body);
}

function sendError(res, err) {
  if (err instanceof LocalConversionError || err instanceof CloudApiError) {
    const errorPayload = {
      code: err.code,
      message: err.message,
    };
    if (err.details && typeof err.details === 'object') {
      const { raw: _ignoredRaw, ...safeDetails } = err.details;
      Object.assign(errorPayload, safeDetails);
    }
    sendJson(res, err.status || 500, { error: errorPayload });
    return;
  }
  sendJson(res, 500, {
    error: {
      code: 'internal_error',
      message: 'An unexpected server error occurred.',
    },
  });
}

function sendBinaryResult(res, result) {
  applySecurityHeaders(res, true);
  const safeOutName = assertSafeFileName(result.outputName || 'converted.bin');
  const headers = {
    'Content-Type': result.contentType || 'application/octet-stream',
    'Content-Length': result.buffer.length,
    'Content-Disposition': `attachment; filename="${safeOutName}"`,
    'X-Output-Name': safeOutName,
    'X-Conversion-Engine': result.engine || 'local',
  };
  if (result.conversionId) {
    headers['X-Conversion-Id'] = String(result.conversionId);
  }
  if (result.credits !== undefined && result.credits !== null) {
    headers['X-Credits'] = String(result.credits);
  }
  res.writeHead(200, headers);
  res.end(result.buffer);
}

async function readRawBody(req, maxBytes) {
  let total = 0;
  const chunks = [];
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new LocalConversionError(
        413,
        'payload_too_large',
        `Upload exceeds the maximum allowed size of ${Math.round(maxBytes / (1024 * 1024))} MB.`,
      );
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function extractRequestApiKey(req) {
  const header = req.headers['x-api-key'];
  if (Array.isArray(header)) return header[0] || undefined;
  return typeof header === 'string' && header.trim() ? header.trim() : undefined;
}

async function serveStatic(pathname, res) {
  const target = pathname === '/' ? '/index.html' : pathname;
  if (target.includes('\0') || target.includes('..') || target.includes('\\')) {
    sendJson(res, 403, { error: { code: 'forbidden_path', message: 'Invalid static path.' } });
    return;
  }

  const normalized = normalize(target).replace(/^[/\\]+/, '');
  if (!normalized || normalized.startsWith('..')) {
    sendJson(res, 403, { error: { code: 'forbidden_path', message: 'Invalid static path.' } });
    return;
  }

  const candidatePath = resolve(PUBLIC_DIR, normalized);
  const publicPrefix = PUBLIC_DIR.endsWith(sep) ? PUBLIC_DIR : `${PUBLIC_DIR}${sep}`;
  if (!candidatePath.startsWith(publicPrefix)) {
    sendJson(res, 403, { error: { code: 'forbidden_path', message: 'Path outside public dir.' } });
    return;
  }

  try {
    const [realPublic, realCandidate] = await Promise.all([
      realpath(PUBLIC_DIR),
      realpath(candidatePath),
    ]);
    const realPrefix = realPublic.endsWith(sep) ? realPublic : `${realPublic}${sep}`;
    if (!realCandidate.startsWith(realPrefix)) {
      sendJson(res, 403, { error: { code: 'forbidden_path', message: 'Path outside public dir.' } });
      return;
    }

    const content = await readFile(realCandidate);
    const mime = STATIC_MIME[extname(realCandidate).toLowerCase()] || 'application/octet-stream';
    applySecurityHeaders(res, false);
    res.writeHead(200, {
      'Content-Type': mime,
      'Content-Length': content.length,
      'Cache-Control': extname(realCandidate) === '.html' ? 'no-cache' : 'public, max-age=3600',
    });
    res.end(content);
  } catch {
    sendJson(res, 404, { error: { code: 'not_found', message: 'Resource not found.' } });
  }
}

export async function createWorkbenchServer(options = {}) {
  const startedAt = Date.now();
  const maxUploadBytes = Number(
    options.maxUploadBytes ?? process.env.MAX_UPLOAD_BYTES ?? 95 * 1024 * 1024,
  );
  const localTools = options.localTools ?? (await detectLocalTools(options.toolOverrides));
  const cloudClient =
    options.cloudClient ??
    new ConverterStudioCloudClient({
      baseUrl: options.cloudBaseUrl,
      apiKey: options.cloudApiKey,
      fetch: options.fetch,
      pollWaitSeconds: options.pollWaitSeconds,
      pollIntervalMs: options.pollIntervalMs,
      maxPollAttempts: options.maxPollAttempts,
    });
  const watcher = options.watcher ?? null;

  const server = createServer(async (req, res) => {
    try {
      const method = (req.method || 'GET').toUpperCase();
      const rawUrl = req.url || '/';
      const qIdx = rawUrl.indexOf('?');
      const rawPath = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
      let pathname;
      try {
        pathname = decodeURIComponent(rawPath);
      } catch {
        sendJson(res, 400, { error: { code: 'invalid_url', message: 'Malformed request URL.' } });
        return;
      }
      const searchParams = new URLSearchParams(qIdx >= 0 ? rawUrl.slice(qIdx + 1) : '');

      // Health endpoint
      if (pathname === '/health' && method === 'GET') {
        sendJson(res, 200, {
          status: 'ok',
          version: WORKBENCH_VERSION,
          localTools,
          cloudConfigured: cloudClient.isConfigured,
          watcher: watcher ? watcher.getStatus() : { enabled: false },
          uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
        });
        return;
      }

      // Capabilities endpoint for the Web UI
      if (pathname === '/api/capabilities' && method === 'GET') {
        sendJson(res, 200, {
          version: WORKBENCH_VERSION,
          localFormats: listLocalCapabilities(localTools),
          localTools,
          cloudConfigured: cloudClient.isConfigured,
          cloudBaseOrigin: cloudClient.baseOrigin,
          maxUploadBytes,
          watcher: watcher ? watcher.getStatus() : { enabled: false },
        });
        return;
      }

      // Local conversion (100% offline, zero API key)
      if (pathname === '/api/local/convert' && method === 'POST') {
        const to = searchParams.get('to') || '';
        const from = searchParams.get('from') || '';
        const fileName = searchParams.get('fileName') || '';
        const buffer = await readRawBody(req, maxUploadBytes);
        const result = await convertLocally({
          buffer,
          fileName,
          from: from || undefined,
          to,
          tools: localTools,
        });
        sendBinaryResult(res, result);
        return;
      }

      // Cloud API: list 615 formats
      if (pathname === '/api/cloud/formats' && method === 'GET') {
        const from = searchParams.get('from') || undefined;
        const data = await cloudClient.listFormats({
          from,
          apiKey: extractRequestApiKey(req),
        });
        sendJson(res, 200, { formats: data.formats });
        return;
      }

      // Cloud API: check account plan & credits
      if (pathname === '/api/cloud/account' && method === 'GET') {
        const account = await cloudClient.getAccount({
          apiKey: extractRequestApiKey(req),
        });
        sendJson(res, 200, { account });
        return;
      }

      // Cloud API: convert file (raw binary body -> POST /v1/convert + poll /result?wait=10)
      if (pathname === '/api/cloud/convert' && method === 'POST') {
        const to = searchParams.get('to') || '';
        const fileName = searchParams.get('fileName') || '';
        const maxCredits = searchParams.get('maxCredits');
        const convOptions = {};
        for (const key of CLOUD_OPTION_QUERY_KEYS) {
          const val = searchParams.get(key);
          if (val !== null && val !== '') convOptions[key] = val;
        }
        const buffer = await readRawBody(req, maxUploadBytes);
        const result = await cloudClient.convertBuffer({
          buffer,
          fileName,
          to,
          maxCredits: maxCredits !== null && maxCredits !== '' ? maxCredits : undefined,
          options: convOptions,
          apiKey: extractRequestApiKey(req),
        });
        sendBinaryResult(res, result);
        return;
      }

      // Cloud API: confirm a quoted (409) conversion and return converted file
      const confirmMatch = pathname.match(/^\/api\/cloud\/conversions\/([^/]+)\/confirm$/);
      if (confirmMatch && method === 'POST') {
        const conversionId = confirmMatch[1];
        const fallbackOutputName = searchParams.get('outputName') || 'converted.bin';
        const result = await cloudClient.confirmAndWait({
          conversionId,
          fallbackOutputName,
          apiKey: extractRequestApiKey(req),
        });
        sendBinaryResult(res, result);
        return;
      }

      // Static UI assets
      if (method === 'GET' || method === 'HEAD') {
        if (pathname.startsWith('/api/')) {
          sendJson(res, 404, { error: { code: 'not_found', message: 'API route not found.' } });
          return;
        }
        await serveStatic(pathname, res);
        return;
      }

      sendJson(res, 405, { error: { code: 'method_not_allowed', message: 'Method not allowed.' } });
    } catch (err) {
      sendError(res, err);
    }
  });

  return {
    server,
    localTools,
    cloudClient,
    watcher,
  };
}

async function main() {
  const host = (process.env.HOST || (runningInContainer() ? '0.0.0.0' : '127.0.0.1')).trim();
  const port = Number(process.env.PORT || 8080);

  const localTools = await detectLocalTools();
  const cloudClient = new ConverterStudioCloudClient();
  const watcher = createWatcherFromEnv({ cloudClient, tools: localTools });

  const { server } = await createWorkbenchServer({
    localTools,
    cloudClient,
    watcher,
  });

  if (watcher) {
    await watcher.start();
    console.log(
      `[workbench] Watched-folder converter enabled (${watcher.inputDir} -> ${watcher.outputDir})`,
    );
  }

  server.listen(port, host, () => {
    const activeTools = Object.entries(localTools)
      .filter(([, info]) => info.available)
      .map(([name]) => name)
      .join(', ');
    console.log(
      `[workbench] Converter Studio Self-Hosted Workbench v${WORKBENCH_VERSION} listening on http://${host}:${port}`,
    );
    console.log(`[workbench] Local tools detected: ${activeTools}`);
    console.log(
      `[workbench] Cloud API configured: ${cloudClient.isConfigured ? 'yes (env key)' : 'no (offline local mode; optional per-request key supported)'}`,
    );
  });

  const shutdown = (signal) => {
    console.log(`[workbench] Received ${signal}, shutting down...`);
    watcher?.stop();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 10_000).unref();
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

const isMain =
  process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  main().catch((err) => {
    console.error(`[workbench] Fatal startup error: ${err.message}`);
    process.exit(1);
  });
}
