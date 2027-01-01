import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CLIENT_HEADER_VALUE,
  CloudApiError,
  ConverterStudioCloudClient,
  validateBaseUrl,
} from '../src/cloud-client.mjs';
import {
  LocalConversionError,
  assertSafeFileName,
  assertSafeFormat,
  convertLocally,
  convertTabular,
  detectLocalTools,
} from '../src/local-converter.mjs';
import { STRICT_CSP, createWorkbenchServer } from '../src/server.mjs';
import { FolderWatcher } from '../src/watcher.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');

/**
 * Build a minimal standards-compliant PDF 1.4 document with real text content and valid xref table.
 */
function buildMinimalPdf(text) {
  const safeText = text.replace(/([()\\])/g, '\\$1');
  const streamContent = `BT\n/F1 14 Tf\n72 720 Td\n(${safeText}) Tj\nET\n`;
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    `4 0 obj\n<< /Length ${Buffer.byteLength(streamContent, 'utf8')} >>\nstream\n${streamContent}endstream\nendobj\n`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ];

  let out = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(out, 'utf8'));
    out += obj;
  }
  const xrefPos = Buffer.byteLength(out, 'utf8');
  out += `xref\n0 ${objects.length + 1}\n`;
  out += '0000000000 65535 f \n';
  for (let i = 1; i < offsets.length; i++) {
    out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(out, 'utf8');
}

async function listenEphemeral(server) {
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const addr = server.address();
  return `http://127.0.0.1:${addr.port}`;
}

async function closeServer(server) {
  if (!server) return;
  await new Promise((resolveClose) => server.close(resolveClose));
}

// ============================================================================
// 1. Server Health, CSP Headers & Zero-External-URL Static Assets
// ============================================================================
describe('HTTP server, /health, CSP headers, and static UI', () => {
  let workbench;
  let baseUrl;

  before(async () => {
    workbench = await createWorkbenchServer({ cloudApiKey: '' });
    baseUrl = await listenEphemeral(workbench.server);
  });

  after(async () => {
    await closeServer(workbench.server);
  });

  it('returns healthy status payload and strict security headers on GET /health', async () => {
    const res = await fetch(`${baseUrl}/health`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-security-policy'), STRICT_CSP);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(res.headers.get('cache-control'), 'no-store');

    const body = await res.json();
    assert.equal(body.status, 'ok');
    assert.equal(body.version, '1.0.0');
    assert.equal(body.cloudConfigured, false);
    assert.equal(body.localTools.tabular.available, true);
  });

  it('serves static assets with strict CSP and ZERO external URLs in HTML/CSS/JS', async () => {
    const assets = [
      { path: '/', mime: 'text/html' },
      { path: '/app.js', mime: 'application/javascript' },
      { path: '/styles.css', mime: 'text/css' },
      { path: '/icon.svg', mime: 'image/svg+xml' },
    ];

    for (const asset of assets) {
      const res = await fetch(`${baseUrl}${asset.path}`);
      assert.equal(res.status, 200, `Expected 200 for ${asset.path}`);
      assert.ok(
        (res.headers.get('content-type') || '').includes(asset.mime),
        `Unexpected MIME for ${asset.path}`,
      );
      assert.equal(res.headers.get('content-security-policy'), STRICT_CSP);
      const text = await res.text();
      assert.ok(text.length > 50, `Empty asset ${asset.path}`);

      if (asset.path !== '/icon.svg') {
        assert.equal(
          /https?:\/\//i.test(text),
          false,
          `Found external URL in ${asset.path}`,
        );
      }
      if (asset.path === '/') {
        assert.ok(
          text.includes('Sends file to converter.studio API (uses credits)'),
          'Missing explicit Cloud credit disclosure in index.html',
        );
      }
    }
  });

  it('blocks path traversal on static routes', async () => {
    for (const badPath of ['/../package.json', '/%2e%2e/package.json', '/..%5cpackage.json']) {
      const res = await fetch(`${baseUrl}${badPath}`);
      assert.ok(
        res.status === 403 || res.status === 404,
        `Expected 403/404 for ${badPath}, got ${res.status}`,
      );
    }
  });
});

// ============================================================================
// 2. Local RFC-4180 Tabular Converter (CSV <-> TSV <-> JSON <-> JSONL)
// ============================================================================
describe('Pure JS RFC-4180 tabular converter', () => {
  const trickyCsv = [
    'id,name,notes,city',
    '1,"Ada, Lovelace","Line 1\nLine 2 with ""quotes""","İstanbul"',
    '2,"山田 太郎","Comma, tab\tand emoji 🚀","東京"',
    '3,"Plain User","Simple note","Warszawa"',
  ].join('\r\n') + '\r\n';

  it('round-trips CSV -> JSON -> TSV -> JSONL -> CSV losslessly with quotes, newlines, and Unicode', () => {
    const asJsonBuf = convertTabular(Buffer.from(trickyCsv, 'utf8'), 'csv', 'json');
    const records = JSON.parse(asJsonBuf.toString('utf8'));
    assert.equal(records.length, 3);
    assert.equal(records[0].name, 'Ada, Lovelace');
    assert.equal(records[0].notes, 'Line 1\nLine 2 with "quotes"');
    assert.equal(records[0].city, 'İstanbul');
    assert.equal(records[1].name, '山田 太郎');
    assert.equal(records[1].notes, 'Comma, tab\tand emoji 🚀');

    const asTsvBuf = convertTabular(asJsonBuf, 'json', 'tsv');
    const asJsonlBuf = convertTabular(asTsvBuf, 'tsv', 'jsonl');
    const jsonlLines = asJsonlBuf.toString('utf8').trim().split('\n');
    assert.equal(jsonlLines.length, 3);

    const backToCsvBuf = convertTabular(asJsonlBuf, 'jsonl', 'csv');
    const roundTripped = JSON.parse(
      convertTabular(backToCsvBuf, 'csv', 'json').toString('utf8'),
    );
    assert.deepEqual(roundTripped, records);
  });

  it('rejects malformed unterminated CSV quotes with 422', () => {
    assert.throws(
      () => convertTabular(Buffer.from('a,b\n1,"unterminated', 'utf8'), 'csv', 'json'),
      (err) => err instanceof LocalConversionError && err.status === 422,
    );
  });

  it('converts CSV -> JSON over HTTP POST /api/local/convert with zero API key', async () => {
    const wb = await createWorkbenchServer({ cloudApiKey: '' });
    const url = await listenEphemeral(wb.server);
    try {
      const res = await fetch(`${url}/api/local/convert?to=json&fileName=data.csv`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: Buffer.from(trickyCsv, 'utf8'),
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('x-output-name'), 'data.json');
      assert.equal(res.headers.get('x-conversion-engine'), 'local:tabular');
      const parsed = await res.json();
      assert.equal(parsed.length, 3);
      assert.equal(parsed[0].city, 'İstanbul');
    } finally {
      await closeServer(wb.server);
    }
  });
});

// ============================================================================
// 3. Local OS CLI Adapters & Path Traversal / Command Injection Security
// ============================================================================
describe('Local OS CLI adapters and security validation', () => {
  it('rejects path traversal, null bytes, leading hyphens, and shell injection payloads', () => {
    const badNames = [
      '../../etc/passwd',
      '..\\windows\\win.ini',
      'doc.pdf; touch /tmp/injected',
      'doc$(id).csv',
      'doc`whoami`.csv',
      '-rf.pdf',
      'bad\0name.csv',
      'dir/sub.csv',
    ];
    for (const bad of badNames) {
      assert.throws(
        () => assertSafeFileName(bad),
        (err) => err instanceof LocalConversionError && err.code === 'invalid_filename',
        `Should reject unsafe filename: ${bad}`,
      );
    }

    for (const badFmt of ['pdf;id', '../txt', 'a b', 'toolongformatname']) {
      assert.throws(
        () => assertSafeFormat(badFmt),
        (err) => err instanceof LocalConversionError && err.code === 'invalid_format',
        `Should reject unsafe format: ${badFmt}`,
      );
    }
  });

  it('executes detected host CLI tools (pdftotext, qpdf, pandoc) safely when installed', async () => {
    const tools = await detectLocalTools();
    const pdfBuf = buildMinimalPdf('Hello Converter Studio Workbench');

    if (tools.pdftotext.available) {
      const txtRes = await convertLocally({
        buffer: pdfBuf,
        fileName: 'invoice.pdf',
        to: 'txt',
        tools,
      });
      assert.equal(txtRes.engine, 'local:pdftotext');
      assert.equal(txtRes.outputName, 'invoice.txt');
      assert.ok(
        txtRes.buffer.toString('utf8').includes('Hello Converter Studio Workbench'),
        'Expected pdftotext to extract PDF text',
      );
    }

    if (tools.qpdf.available) {
      const optRes = await convertLocally({
        buffer: pdfBuf,
        fileName: 'invoice.pdf',
        to: 'pdf',
        tools,
      });
      assert.equal(optRes.engine, 'local:qpdf');
      assert.equal(optRes.outputName, 'invoice-optimized.pdf');
      assert.ok(optRes.buffer.subarray(0, 5).toString('ascii').startsWith('%PDF-'));
    }

    if (tools.pandoc.available) {
      const mdRes = await convertLocally({
        buffer: Buffer.from('# Workbench Heading\n\nHello **world**.\n', 'utf8'),
        fileName: 'notes.md',
        to: 'html',
        tools,
      });
      assert.equal(mdRes.engine, 'local:pandoc');
      assert.equal(mdRes.outputName, 'notes.html');
      assert.ok(mdRes.buffer.toString('utf8').includes('Workbench Heading'));
    }
  });

  it('executes a stubbed CLI binary safely with isolated temp dir cleanup', async () => {
    const stubDir = await mkdtemp(join(tmpdir(), 'csw-stub-'));
    try {
      const stubBin = join(stubDir, 'fake-pdftotext');
      await writeFile(
        stubBin,
        `#!/bin/sh
if [ "$1" = "-v" ]; then
  echo "pdftotext version 24.02.0 (poppler stub)" >&2
  exit 0
fi
# Args: -enc UTF-8 <input> <output>
printf "Stub extracted from %s\\n" "$(basename "$3")" > "$4"
`,
        'utf8',
      );
      await chmod(stubBin, 0o755);

      const tools = await detectLocalTools({ pdftotext: stubBin });
      assert.equal(tools.pdftotext.available, true);

      const beforeJobs = (await readdir(tmpdir())).filter((n) => n.startsWith('csw-job-'));
      const res = await convertLocally({
        buffer: Buffer.from('%PDF-1.4\n%%EOF\n', 'utf8'),
        fileName: 'report.pdf',
        to: 'txt',
        tools,
      });
      const afterJobs = (await readdir(tmpdir())).filter((n) => n.startsWith('csw-job-'));

      assert.equal(res.engine, 'local:pdftotext');
      assert.equal(res.outputName, 'report.txt');
      // Verify the stub saw the fixed safe internal filename input.pdf, NEVER the user filename
      assert.equal(res.buffer.toString('utf8').trim(), 'Stub extracted from input.pdf');
      assert.equal(afterJobs.length, beforeJobs.length, 'Expected per-job temp dir to be cleaned up');
    } finally {
      await rm(stubDir, { recursive: true, force: true });
    }
  });
});

// ============================================================================
// 4. Cloud API Client & Workbench Cloud Proxy vs Local Mock HTTP Server
// ============================================================================
describe('Converter Studio Cloud API end-to-end against local mock server', () => {
  let mockServer;
  let mockBaseUrl;
  let workbench;
  let wbUrl;
  const recordedRequests = [];

  before(async () => {
    const pollCounts = new Map();

    mockServer = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const rawBody = Buffer.concat(chunks);

      recordedRequests.push({
        method: req.method,
        url: req.url,
        client: req.headers['x-converter-studio-client'],
        authorization: req.headers.authorization,
        contentType: req.headers['content-type'],
        bodyLength: rawBody.length,
        bodyUtf8: rawBody.toString('utf8'),
      });

      const parsed = new URL(req.url, 'http://127.0.0.1');
      const auth = req.headers.authorization || '';

      if (req.method === 'GET' && parsed.pathname === '/v1/formats') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            formats: [
              { id: 'pdf', name: 'PDF', category: 'document', extensions: ['pdf'], to: ['docx', 'xlsx', 'txt'] },
              { id: 'heic', name: 'HEIC', category: 'image', extensions: ['heic'], to: ['jpg', 'png'] },
            ],
          }),
        );
        return;
      }

      if (auth === 'Bearer cvs_test_invalid') {
        res.writeHead(401, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({ error: { code: 'invalidApiKey', message: 'Invalid API key.' } }),
        );
        return;
      }

      if (req.method === 'GET' && parsed.pathname === '/v1/account') {
        if (!auth.startsWith('Bearer ')) {
          res.writeHead(401, { 'Content-Type': 'application/json' }).end(
            JSON.stringify({ error: { code: 'missingApiKey', message: 'Missing key.' } }),
          );
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({ plan: 'pro', credits: 482, packs: 0 }),
        );
        return;
      }

      if (req.method === 'POST' && parsed.pathname === '/v1/convert') {
        const fileName = parsed.searchParams.get('fileName') || '';
        const to = parsed.searchParams.get('to') || '';
        const maxCredits = parsed.searchParams.get('maxCredits');

        if (fileName === 'nocredits.pdf') {
          res.writeHead(402, { 'Content-Type': 'application/json' }).end(
            JSON.stringify({ error: { code: 'insufficientCredits', message: 'Not enough credits.' } }),
          );
          return;
        }
        if (fileName === 'huge.mov') {
          res.writeHead(413, { 'Content-Type': 'application/json' }).end(
            JSON.stringify({ error: { code: 'fileTooLarge', message: 'File exceeds 95 MB.' } }),
          );
          return;
        }
        if (fileName === 'corrupt.pdf') {
          res.writeHead(202, {
            'Content-Type': 'application/json',
            Location: `${mockBaseUrl}/v1/conversions/conv_fail/result`,
          }).end(JSON.stringify({ id: 'conv_fail', status: 'queued' }));
          return;
        }
        if (fileName === 'evilredirect.pdf') {
          res.writeHead(202, {
            'Content-Type': 'application/json',
            Location: 'https://evil.example/steal-key',
          }).end(JSON.stringify({ id: 'conv_evil', status: 'queued' }));
          return;
        }
        if (fileName === 'clip.mov' && maxCredits === '1') {
          res.writeHead(202, {
            'Content-Type': 'application/json',
            Location: `${mockBaseUrl}/v1/conversions/conv_quote/result`,
          }).end(JSON.stringify({ id: 'conv_quote', status: 'measuring' }));
          return;
        }
        if (to === 'jpg' && fileName === 'photo.heic') {
          res.writeHead(202, {
            'Content-Type': 'application/json',
            Location: `/v1/conversions/conv_heic/result`,
          }).end(JSON.stringify({ id: 'conv_heic', status: 'queued' }));
          return;
        }

        pollCounts.set('conv_ok', 0);
        res.writeHead(202, {
          'Content-Type': 'application/json',
          Location: `${mockBaseUrl}/v1/conversions/conv_ok/result`,
        }).end(JSON.stringify({ id: 'conv_ok', status: 'queued' }));
        return;
      }

      if (req.method === 'POST' && parsed.pathname === '/v1/conversions/conv_quote/confirm') {
        pollCounts.set('conv_quote_confirmed', 1);
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({ id: 'conv_quote', status: 'queued' }),
        );
        return;
      }

      if (req.method === 'GET' && parsed.pathname === '/v1/conversions/conv_ok/result') {
        const count = (pollCounts.get('conv_ok') || 0) + 1;
        pollCounts.set('conv_ok', count);
        if (count < 2) {
          res.writeHead(202, {
            'Content-Type': 'application/json',
            Location: `${mockBaseUrl}/v1/conversions/conv_ok/result`,
            'Retry-After': '0',
          }).end(JSON.stringify({ id: 'conv_ok', status: 'processing' }));
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          'X-Output-Name': 'scan.docx',
          'X-Conversion-Id': 'conv_ok',
          'X-Credits': '2',
        }).end(Buffer.from('PK-MOCK-DOCX-CONTENT', 'utf8'));
        return;
      }

      if (req.method === 'GET' && parsed.pathname === '/v1/conversions/conv_heic/result') {
        res.writeHead(200, {
          'Content-Type': 'image/jpeg',
          'X-Output-Name': 'photo.jpg',
          'X-Conversion-Id': 'conv_heic',
          'X-Credits': '1',
        }).end(Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
        return;
      }

      if (req.method === 'GET' && parsed.pathname === '/v1/conversions/conv_quote/result') {
        if (pollCounts.get('conv_quote_confirmed') === 1) {
          res.writeHead(200, {
            'Content-Type': 'video/mp4',
            'X-Output-Name': 'clip.mp4',
            'X-Conversion-Id': 'conv_quote',
            'X-Credits': '8',
          }).end(Buffer.from('MOCK-MP4-BYTES', 'utf8'));
          return;
        }
        res.writeHead(409, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            id: 'conv_quote',
            status: 'quoted',
            credits: 8,
            maxCredits: 1,
            error: {
              code: 'confirmationRequired',
              message: 'Conversion costs 8 credits, above maxCredits=1.',
            },
          }),
        );
        return;
      }

      if (req.method === 'GET' && parsed.pathname === '/v1/conversions/conv_fail/result') {
        res.writeHead(422, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            id: 'conv_fail',
            status: 'failed',
            error: { code: 'conversionFailed', message: 'Corrupt PDF structure.' },
          }),
        );
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({ error: { code: 'notFound', message: 'Unknown route' } }),
      );
    });

    mockBaseUrl = await listenEphemeral(mockServer);
    workbench = await createWorkbenchServer({
      cloudBaseUrl: mockBaseUrl,
      cloudApiKey: '',
      pollWaitSeconds: 10,
      pollIntervalMs: 10,
    });
    wbUrl = await listenEphemeral(workbench.server);
  });

  after(async () => {
    await closeServer(workbench.server);
    await closeServer(mockServer);
  });

  it('enforces HTTPS on non-loopback base URLs while allowing loopback for tests', () => {
    assert.equal(validateBaseUrl('https://converter.studio/api'), 'https://converter.studio/api');
    assert.equal(validateBaseUrl('http://127.0.0.1:9999'), 'http://127.0.0.1:9999');
    assert.equal(validateBaseUrl('http://localhost:9999'), 'http://localhost:9999');
    assert.throws(
      () => validateBaseUrl('http://converter.studio/api'),
      (err) => err instanceof CloudApiError && err.code === 'insecure_base_url',
    );
    assert.throws(
      () => validateBaseUrl('https://user:pass@converter.studio/api'),
      (err) => err instanceof CloudApiError && err.code === 'invalid_base_url',
    );
  });

  it('lists Cloud formats and checks account credits with X-Converter-Studio-Client header', async () => {
    const fmtRes = await fetch(`${wbUrl}/api/cloud/formats`);
    assert.equal(fmtRes.status, 200);
    const fmtJson = await fmtRes.json();
    assert.equal(fmtJson.formats.length, 2);

    const acctRes = await fetch(`${wbUrl}/api/cloud/account`, {
      headers: { 'X-Api-Key': 'cvs_test_valid_key' },
    });
    assert.equal(acctRes.status, 200);
    const acctJson = await acctRes.json();
    assert.equal(acctJson.account.plan, 'pro');
    assert.equal(acctJson.account.credits, 482);

    assert.ok(
      recordedRequests.every((r) => r.client === CLIENT_HEADER_VALUE),
      `Every upstream request must carry ${CLIENT_HEADER_VALUE}`,
    );
  });

  it('converts via POST /v1/convert (202) -> GET /v1/conversions/:id/result?wait=10 (200)', async () => {
    const startIdx = recordedRequests.length;
    const res = await fetch(
      `${wbUrl}/api/cloud/convert?to=docx&fileName=scan.pdf&maxCredits=20&ocr=true`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Api-Key': 'cvs_test_valid_key',
        },
        body: Buffer.from('RAW-PDF-BINARY', 'utf8'),
      },
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-output-name'), 'scan.docx');
    assert.equal(res.headers.get('x-conversion-id'), 'conv_ok');
    assert.equal(res.headers.get('x-credits'), '2');
    assert.equal(await res.text(), 'PK-MOCK-DOCX-CONTENT');

    const callSlice = recordedRequests.slice(startIdx);
    assert.equal(callSlice.length, 3); // POST /v1/convert + 2 polls on /result?wait=10
    assert.equal(callSlice[0].method, 'POST');
    assert.ok(callSlice[0].url.startsWith('/v1/convert?'));
    assert.equal(callSlice[0].contentType, 'application/octet-stream');
    assert.equal(callSlice[0].bodyUtf8, 'RAW-PDF-BINARY');
    assert.equal(callSlice[1].url, '/v1/conversions/conv_ok/result?wait=10');
    assert.equal(callSlice[2].url, '/v1/conversions/conv_ok/result?wait=10');
    assert.ok(callSlice.every((r) => r.client === CLIENT_HEADER_VALUE));
  });

  it('handles 409 quoted conversions and confirms them end-to-end', async () => {
    const quoteRes = await fetch(
      `${wbUrl}/api/cloud/convert?to=mp4&fileName=clip.mov&maxCredits=1`,
      {
        method: 'POST',
        headers: { 'X-Api-Key': 'cvs_test_valid_key' },
        body: Buffer.from('RAW-MOV-BYTES', 'utf8'),
      },
    );
    assert.equal(quoteRes.status, 409);
    const quoteBody = await quoteRes.json();
    assert.equal(quoteBody.error.conversionId, 'conv_quote');
    assert.equal(quoteBody.error.credits, 8);
    assert.equal(quoteBody.error.maxCredits, 1);

    const confirmRes = await fetch(
      `${wbUrl}/api/cloud/conversions/conv_quote/confirm?outputName=clip.mp4`,
      {
        method: 'POST',
        headers: { 'X-Api-Key': 'cvs_test_valid_key' },
      },
    );
    assert.equal(confirmRes.status, 200);
    assert.equal(confirmRes.headers.get('x-output-name'), 'clip.mp4');
    assert.equal(confirmRes.headers.get('x-credits'), '8');
    assert.equal(await confirmRes.text(), 'MOCK-MP4-BYTES');
  });

  it('propagates 422 failed, 401 auth, 402 credits, 413 too-large, and blocks cross-origin Location', async () => {
    const failedRes = await fetch(`${wbUrl}/api/cloud/convert?to=docx&fileName=corrupt.pdf`, {
      method: 'POST',
      headers: { 'X-Api-Key': 'cvs_test_valid_key' },
      body: Buffer.from('BAD', 'utf8'),
    });
    assert.equal(failedRes.status, 422);
    const failedBody = await failedRes.json();
    assert.equal(failedBody.error.code, 'conversionFailed');

    const authRes = await fetch(`${wbUrl}/api/cloud/account`, {
      headers: { 'X-Api-Key': 'cvs_test_invalid' },
    });
    assert.equal(authRes.status, 401);

    const creditsRes = await fetch(`${wbUrl}/api/cloud/convert?to=docx&fileName=nocredits.pdf`, {
      method: 'POST',
      headers: { 'X-Api-Key': 'cvs_test_valid_key' },
      body: Buffer.from('PDF', 'utf8'),
    });
    assert.equal(creditsRes.status, 402);

    const largeRes = await fetch(`${wbUrl}/api/cloud/convert?to=mp4&fileName=huge.mov`, {
      method: 'POST',
      headers: { 'X-Api-Key': 'cvs_test_valid_key' },
      body: Buffer.from('MOV', 'utf8'),
    });
    assert.equal(largeRes.status, 413);

    const evilRes = await fetch(`${wbUrl}/api/cloud/convert?to=docx&fileName=evilredirect.pdf`, {
      method: 'POST',
      headers: { 'X-Api-Key': 'cvs_test_valid_key' },
      body: Buffer.from('PDF', 'utf8'),
    });
    assert.equal(evilRes.status, 502);
    const evilBody = await evilRes.json();
    assert.equal(evilBody.error.code, 'cross_origin_location');
  });

  it('watcher.mjs auto-converts local & Cloud files and rejects escaping symlinks', async () => {
    const sandbox = await mkdtemp(join(tmpdir(), 'csw-watch-'));
    const inputDir = join(sandbox, 'input');
    const outputDir = join(sandbox, 'output');
    const outsideDir = join(sandbox, 'outside');
    await Promise.all([
      mkdir(inputDir, { recursive: true }),
      mkdir(outputDir, { recursive: true }),
      mkdir(outsideDir, { recursive: true }),
    ]);

    try {
      await writeFile(join(inputDir, 'sales.csv'), 'item,qty\nWidget,5\nGadget,12\n', 'utf8');
      await writeFile(join(inputDir, '.hidden.csv'), 'a,b\n1,2\n', 'utf8');
      await writeFile(join(inputDir, 'pending.csv.part'), 'a,b\n1,2\n', 'utf8');
      await writeFile(join(inputDir, 'photo.heic'), Buffer.from('MOCK-HEIC-BYTES', 'utf8'));
      await writeFile(join(outsideDir, 'secret.csv'), 'secret,val\ntoken,123\n', 'utf8');
      await symlink(join(outsideDir, 'secret.csv'), join(inputDir, 'escape.csv'));

      const cloudClient = new ConverterStudioCloudClient({
        baseUrl: mockBaseUrl,
        apiKey: 'cvs_test_watcher_key',
        pollWaitSeconds: 10,
        pollIntervalMs: 10,
      });

      const watcher = new FolderWatcher({
        inputDir,
        outputDir,
        rules: { csv: 'json', heic: 'jpg' },
        useCloud: true,
        cloudClient,
        logger: { warn() {}, error() {}, log() {} },
      });

      const firstRun = await watcher.scanOnce();
      assert.equal(firstRun.errors.length, 0);
      assert.equal(firstRun.converted.length, 2);

      // Verify local CSV->JSON conversion worked and kept original intact
      const salesJson = JSON.parse(await readFile(join(outputDir, 'sales.json'), 'utf8'));
      assert.deepEqual(salesJson, [
        { item: 'Widget', qty: '5' },
        { item: 'Gadget', qty: '12' },
      ]);
      const origCsv = await readFile(join(inputDir, 'sales.csv'), 'utf8');
      assert.ok(origCsv.includes('Widget,5'));

      // Verify Cloud HEIC->JPG fallback conversion worked
      const jpgOut = await readFile(join(outputDir, 'photo.jpg'));
      assert.deepEqual([...jpgOut], [0xff, 0xd8, 0xff, 0xe0]);

      // Verify escaping symlink was rejected and never written
      const rejectedEscape = firstRun.rejected.find((r) => r.file === 'escape.csv');
      assert.ok(rejectedEscape, 'Expected escaping symlink to be rejected');
      assert.equal(rejectedEscape.reason, 'escaping_symlink');
      const outputFiles = await readdir(outputDir);
      assert.deepEqual(outputFiles.sort(), ['photo.jpg', 'sales.json']);

      // Second scan must skip already converted files without overwriting
      const secondRun = await watcher.scanOnce();
      assert.equal(secondRun.converted.length, 0);
      assert.ok(secondRun.skipped.some((s) => s.file === 'sales.csv'));
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });
});

// ============================================================================
// 5. Validation of All 6 Official Do-Follow Store Templates & IP Boundary
// ============================================================================
describe('Store templates validation (6 official directories) & IP boundary', () => {
  it('enforces clean MIT IP boundary (zero private monorepo imports or runtime deps)', async () => {
    const pkg = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'));
    assert.equal(pkg.license, 'MIT');
    assert.equal(pkg.dependencies, undefined, 'Expected zero npm runtime dependencies');

    const srcFiles = ['server.mjs', 'local-converter.mjs', 'cloud-client.mjs', 'watcher.mjs'];
    for (const file of srcFiles) {
      const code = await readFile(join(ROOT, 'src', file), 'utf8');
      assert.equal(code.includes('@converter/'), false, `Private import in ${file}`);
      assert.equal(code.includes('packages/engines'), false, `Private engine ref in ${file}`);
      assert.equal(code.includes('converters-js'), false, `Private package ref in ${file}`);
    }
  });

  it('validates Dokploy template (Dokploy/templates canary schema)', async () => {
    const base = join(ROOT, 'store-templates', 'dokploy');
    const meta = JSON.parse(
      await readFile(join(base, 'blueprints', 'converter-studio', 'meta.json'), 'utf8'),
    );
    const toml = await readFile(join(base, 'blueprints', 'converter-studio', 'template.toml'), 'utf8');
    const compose = await readFile(
      join(base, 'blueprints', 'converter-studio', 'docker-compose.yml'),
      'utf8',
    );
    const svg = await readFile(
      join(base, 'blueprints', 'converter-studio', 'converter-studio.svg'),
      'utf8',
    );

    assert.equal(meta.id, 'converter-studio');
    assert.equal(meta.version, '1.0.0');
    assert.equal(meta.logo, 'converter-studio.svg');
    assert.equal(meta.links.website, 'https://converter.studio');
    assert.equal(meta.links.github, 'https://github.com/tariksucu/converter-studio-workbench');
    assert.equal(meta.links.docs, 'https://converter.studio/developers');
    assert.ok(Array.isArray(meta.tags) && meta.tags.length >= 3);

    assert.ok(toml.includes('serviceName = "converter-studio"'));
    assert.ok(toml.includes('port = 8080'));
    assert.ok(compose.includes('image: ghcr.io/tariksucu/converter-studio-workbench:1.0.0'));
    assert.ok(compose.includes('expose:'));
    assert.equal(/^\s*ports:/m.test(compose), false, 'Dokploy compose must not bind host ports');
    assert.equal(/container_name:/m.test(compose), false, 'Dokploy compose must not hardcode container_name');
    assert.ok(svg.trim().startsWith('<svg') && svg.includes('</svg>'));
  });

  it('validates TrueNAS SCALE community app template (truenas/apps schema)', async () => {
    const base = join(ROOT, 'store-templates', 'truenas');
    const appYaml = await readFile(join(base, 'app.yaml'), 'utf8');
    const itemYaml = await readFile(join(base, 'item.yaml'), 'utf8');
    const questionsYaml = await readFile(join(base, 'questions.yaml'), 'utf8');
    const composeYaml = await readFile(join(base, 'templates', 'docker-compose.yaml'), 'utf8');

    assert.ok(appYaml.includes('home: https://converter.studio'));
    assert.ok(appYaml.includes('train: community'));
    assert.ok(appYaml.includes('name: converter-studio-workbench'));
    assert.ok(appYaml.includes('version: 1.0.0'));
    assert.ok(itemYaml.includes('categories:'));
    assert.ok(itemYaml.includes('icon_url:'));
    assert.ok(questionsYaml.includes('converter_studio_api_key'));
    assert.ok(questionsYaml.includes('default: 8080'));
    assert.ok(composeYaml.includes('image: converterstudio/workbench:1.0.0'));
    assert.ok(composeYaml.includes('read_only: true'));
    assert.ok(composeYaml.includes('/data/input:ro'));
    assert.ok(composeYaml.includes('/data/output:rw'));
  });

  it('validates Unraid Community Applications XML template', async () => {
    const xml = await readFile(
      join(ROOT, 'store-templates', 'unraid', 'converter-studio-workbench.xml'),
      'utf8',
    );
    assert.ok(xml.startsWith('<?xml version="1.0" encoding="utf-8"?>'));
    assert.ok(xml.includes('<Container version="2">'));
    assert.ok(xml.includes('</Container>'));
    assert.ok(xml.includes('<Repository>ghcr.io/tariksucu/converter-studio-workbench:1.0.0</Repository>'));
    assert.ok(xml.includes('<Project>https://converter.studio</Project>'));
    assert.ok(xml.includes('<Support>https://converter.studio/support</Support>'));
    assert.ok(xml.includes('<WebUI>http://[IP]:[PORT:8080]</WebUI>'));
    assert.ok(xml.includes('<Privileged>false</Privileged>'));
    assert.ok(xml.includes('Target="CONVERTER_STUDIO_API_KEY"') && xml.includes('Mask="true"'));
  });

  it('validates YunoHost packaging_format=2 manifest, configs, and lifecycle scripts', async () => {
    const base = join(ROOT, 'store-templates', 'yunohost');
    const manifest = await readFile(join(base, 'manifest.toml'), 'utf8');
    assert.ok(manifest.includes('packaging_format = 2'));
    assert.ok(manifest.includes('license = "MIT"'));
    assert.ok(manifest.includes('website = "https://converter.studio"'));
    assert.ok(manifest.includes('userdoc = "https://converter.studio/developers"'));
    assert.ok(manifest.includes('demo = "https://converter.studio"'));
    assert.ok(manifest.includes('main.default = 8080'));

    const nginx = await readFile(join(base, 'conf', 'nginx.conf'), 'utf8');
    const systemd = await readFile(join(base, 'conf', 'systemd.service'), 'utf8');
    assert.ok(nginx.includes('proxy_pass http://127.0.0.1:__PORT__/'));
    assert.ok(systemd.includes('src/server.mjs'));
    assert.ok(systemd.includes('NoNewPrivileges=true'));

    for (const script of ['install', 'remove', 'upgrade', 'backup', 'restore']) {
      const content = await readFile(join(base, 'scripts', script), 'utf8');
      assert.ok(content.startsWith('#!/bin/bash'), `${script} must start with #!/bin/bash`);
      assert.ok(
        content.includes('source /usr/share/yunohost/helpers'),
        `${script} must source YunoHost helpers`,
      );
    }
  });

  it('validates Umbrel App Store manifest (manifestVersion 1) and compose', async () => {
    const base = join(ROOT, 'store-templates', 'umbrel');
    const manifest = await readFile(join(base, 'umbrel-app.yml'), 'utf8');
    const compose = await readFile(join(base, 'docker-compose.yml'), 'utf8');

    assert.ok(manifest.includes('manifestVersion: 1'));
    assert.ok(manifest.includes('id: converter-studio-workbench'));
    assert.ok(manifest.includes('website: https://converter.studio'));
    assert.ok(manifest.includes('port: 8080'));
    assert.ok(compose.includes('image: converterstudio/workbench:1.0.0'));
    assert.ok(compose.includes('APP_PORT: 8080'));
    assert.ok(compose.includes('${APP_DATA_DIR}/data/input:/data/input:ro'));
    assert.ok(compose.includes('read_only: true'));
  });

  it('validates DigitalOcean App Platform spec, 1-Click cloud-init, and Marketplace copy', async () => {
    const base = join(ROOT, 'store-templates', 'digitalocean');
    const spec = await readFile(join(base, 'app-spec.yaml'), 'utf8');
    const cloudInit = await readFile(join(base, 'cloud-init.yml'), 'utf8');
    const listing = await readFile(join(base, 'MARKETPLACE-LISTING.md'), 'utf8');

    assert.ok(spec.includes('repository: converterstudio/workbench'));
    assert.ok(spec.includes('tag: "1.0.0"'));
    assert.ok(spec.includes('http_port: 8080'));
    assert.ok(spec.includes('http_path: /health'));

    assert.ok(cloudInit.startsWith('#cloud-config'));
    assert.ok(cloudInit.includes('converterstudio/workbench:1.0.0'));
    assert.ok(cloudInit.includes('--read-only'));
    assert.ok(cloudInit.includes('--cap-drop=ALL'));
    assert.ok(cloudInit.includes('https://converter.studio'));

    assert.ok(listing.includes('https://converter.studio'));
    assert.ok(listing.includes('https://converter.studio/developers'));
  });

  it('verifies all 6 store templates have unique, non-duplicated descriptions', async () => {
    const dokployMeta = JSON.parse(
      await readFile(
        join(ROOT, 'store-templates', 'dokploy', 'blueprints', 'converter-studio', 'meta.json'),
        'utf8',
      ),
    );
    const truenasApp = await readFile(join(ROOT, 'store-templates', 'truenas', 'app.yaml'), 'utf8');
    const unraidXml = await readFile(
      join(ROOT, 'store-templates', 'unraid', 'converter-studio-workbench.xml'),
      'utf8',
    );
    const yunohostToml = await readFile(
      join(ROOT, 'store-templates', 'yunohost', 'manifest.toml'),
      'utf8',
    );
    const umbrelYml = await readFile(
      join(ROOT, 'store-templates', 'umbrel', 'umbrel-app.yml'),
      'utf8',
    );
    const doListing = await readFile(
      join(ROOT, 'store-templates', 'digitalocean', 'MARKETPLACE-LISTING.md'),
      'utf8',
    );

    const snippets = [
      dokployMeta.description.trim(),
      (truenasApp.match(/description: >-\n([\s\S]*?)\nhome:/)?.[1] || '').replace(/\s+/g, ' ').trim(),
      (unraidXml.match(/<Overview>([\s\S]*?)<\/Overview>/)?.[1] || '').trim(),
      (yunohostToml.match(/description\.en = "([^"]+)"/)?.[1] || '').trim(),
      (umbrelYml.match(/description: >-\n([\s\S]*?)\ndeveloper:/)?.[1] || '').replace(/\s+/g, ' ').trim(),
      (doListing.match(/## Short Summary[^\n]*\n([^\n]+)/)?.[1] || '').trim(),
    ];

    assert.equal(snippets.every((s) => s.length >= 40), true, 'All 6 descriptions must be non-empty');
    assert.equal(new Set(snippets).size, 6, 'All 6 store templates must have unique descriptions');
  });
});
