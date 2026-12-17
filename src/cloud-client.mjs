import { randomUUID } from 'node:crypto';
import { assertSafeFileName, assertSafeFormat, buildOutputFileName } from './local-converter.mjs';

export const WORKBENCH_VERSION = '1.0.0';
export const CLIENT_HEADER_NAME = 'X-Converter-Studio-Client';
export const CLIENT_HEADER_VALUE = `self-hosted-workbench/${WORKBENCH_VERSION}`;
export const DEFAULT_CLOUD_BASE_URL = 'https://converter.studio/api';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const API_KEY_RE = /^[\x21-\x7e]{4,512}$/;
const CONVERSION_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

const ALLOWED_CONVERSION_OPTION_KEYS = new Set([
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
]);

export class CloudApiError extends Error {
  constructor(status, code, message, details = null) {
    super(message);
    this.name = 'CloudApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/**
 * Validates the Converter Studio API base URL.
 * HTTPS is strictly enforced except for loopback addresses (127.0.0.1, localhost, [::1]) used in tests.
 */
export function validateBaseUrl(rawUrl) {
  const value = (rawUrl || DEFAULT_CLOUD_BASE_URL).trim().replace(/\/+$/, '');
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new CloudApiError(400, 'invalid_base_url', 'Converter Studio API base URL is invalid.');
  }

  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new CloudApiError(
      400,
      'invalid_base_url',
      'Converter Studio API base URL must not contain credentials, query parameters, or fragments.',
    );
  }

  if (parsed.protocol === 'https:') {
    return value;
  }

  if (parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return value;
  }

  throw new CloudApiError(
    400,
    'insecure_base_url',
    'Converter Studio API base URL must use https:// (http:// is allowed only for localhost/127.0.0.1).',
  );
}

export function validateApiKey(rawKey) {
  const key = typeof rawKey === 'string' ? rawKey.trim() : '';
  if (!key) return null;
  if (!API_KEY_RE.test(key)) {
    throw new CloudApiError(
      400,
      'invalid_api_key_format',
      'API key contains invalid characters or length.',
    );
  }
  return key;
}

function parseJsonSafe(text) {
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function extractApiError(status, bodyText, headers) {
  const parsed = parseJsonSafe(bodyText);
  const errField = parsed?.error;
  let code = null;
  let message = null;

  if (typeof errField === 'string') {
    code = errField;
  } else if (errField && typeof errField === 'object') {
    code = typeof errField.code === 'string' ? errField.code : null;
    message = typeof errField.message === 'string' ? errField.message : null;
  }

  if (!message && typeof parsed?.message === 'string') {
    message = parsed.message;
  }

  const retryAfterHeader = headers?.get?.('retry-after');
  const retryAfter =
    retryAfterHeader && Number.isFinite(Number(retryAfterHeader))
      ? Math.max(0, Number(retryAfterHeader))
      : null;

  if (status === 409) {
    const conversionId =
      parsed?.id || parsed?.conversionId || parsed?.conversion?.id || headers?.get?.('x-conversion-id') || null;
    const credits =
      typeof parsed?.credits === 'number'
        ? parsed.credits
        : typeof parsed?.conversion?.credits === 'number'
          ? parsed.conversion.credits
          : null;
    const maxCredits =
      typeof parsed?.maxCredits === 'number'
        ? parsed.maxCredits
        : typeof parsed?.conversion?.maxCredits === 'number'
          ? parsed.conversion.maxCredits
          : null;
    return new CloudApiError(
      409,
      code || 'confirmation_required',
      message ||
        `Conversion requires confirmation${credits !== null ? ` (${credits} credits)` : ''}.`,
      {
        status: 'quoted',
        conversionId,
        credits,
        maxCredits,
        raw: parsed,
      },
    );
  }

  if (status === 422) {
    return new CloudApiError(
      422,
      code || 'conversion_failed',
      message || 'Cloud conversion failed.',
      {
        conversionId: parsed?.id || parsed?.conversionId || headers?.get?.('x-conversion-id') || null,
        raw: parsed,
      },
    );
  }

  if (status === 401) {
    return new CloudApiError(
      401,
      code || 'authentication_error',
      message || 'Invalid or missing Converter Studio API key.',
    );
  }

  if (status === 402) {
    return new CloudApiError(
      402,
      code || 'insufficient_credits',
      message || 'Insufficient Converter Studio credits for this conversion.',
      { raw: parsed },
    );
  }

  if (status === 413) {
    return new CloudApiError(
      413,
      code || 'file_too_large',
      message || 'File exceeds the maximum size accepted by the Converter Studio API.',
    );
  }

  return new CloudApiError(
    status || 502,
    code || `http_${status || 502}`,
    message || `Converter Studio API returned HTTP ${status}.`,
    retryAfter !== null ? { retryAfter } : parsed ? { raw: parsed } : null,
  );
}

function parseOutputNameFromHeaders(headers, fallbackName) {
  const xOutputName = headers.get('x-output-name');
  if (xOutputName) {
    try {
      return assertSafeFileName(xOutputName);
    } catch {
      // fall through to content-disposition or fallback
    }
  }
  const cd = headers.get('content-disposition') || '';
  const match = cd.match(/filename\*?=(?:UTF-8'')?"?([^";\r\n]+)"?/i);
  if (match && match[1]) {
    try {
      return assertSafeFileName(decodeURIComponent(match[1].trim()));
    } catch {
      // fall through
    }
  }
  return fallbackName;
}

function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason || new DOMException('Aborted', 'AbortError'));
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

export class ConverterStudioCloudClient {
  #apiKey;

  constructor(options = {}) {
    this.baseUrl = validateBaseUrl(options.baseUrl ?? process.env.CONVERTER_STUDIO_BASE_URL);
    this.baseOrigin = new URL(this.baseUrl).origin;
    this.#apiKey = validateApiKey(options.apiKey ?? process.env.CONVERTER_STUDIO_API_KEY);
    this.timeoutMs = Number(options.timeoutMs ?? 60_000);
    this.pollWaitSeconds = Number(options.pollWaitSeconds ?? 10);
    this.maxPollAttempts = Number(options.maxPollAttempts ?? 60);
    this.defaultPollIntervalMs = Number(options.pollIntervalMs ?? 500);
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  get isConfigured() {
    return this.#apiKey !== null;
  }

  #resolveKey(overrideKey, required = true) {
    const candidate = overrideKey !== undefined && overrideKey !== null && String(overrideKey).trim() !== ''
      ? validateApiKey(overrideKey)
      : this.#apiKey;
    if (required && !candidate) {
      throw new CloudApiError(
        401,
        'missing_api_key',
        'A Converter Studio API key is required for Cloud API calls. Set CONVERTER_STUDIO_API_KEY or pass X-Api-Key.',
      );
    }
    return candidate;
  }

  #buildHeaders(apiKey, extra = {}) {
    const headers = {
      [CLIENT_HEADER_NAME]: CLIENT_HEADER_VALUE,
      ...extra,
    };
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }
    return headers;
  }

  async #fetchWithTimeout(url, init, timeoutMs = this.timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Request timed out')), timeoutMs);
    const onOuterAbort = () => controller.abort(init?.signal?.reason);

    if (init?.signal) {
      if (init.signal.aborted) {
        clearTimeout(timer);
        throw new CloudApiError(499, 'aborted', 'Request was aborted.');
      }
      init.signal.addEventListener('abort', onOuterAbort, { once: true });
    }

    try {
      return await this.fetchImpl(url, {
        ...init,
        signal: controller.signal,
        redirect: 'manual',
      });
    } catch (err) {
      if (err instanceof CloudApiError) throw err;
      throw new CloudApiError(
        502,
        'upstream_connection_error',
        `Could not reach Converter Studio API (${this.baseOrigin}): ${err?.message || 'network error'}`,
      );
    } finally {
      clearTimeout(timer);
      init?.signal?.removeEventListener('abort', onOuterAbort);
    }
  }

  #resolveSameOriginPollUrl(locationHeader, conversionId, waitSeconds) {
    let target;
    if (locationHeader) {
      try {
        target = new URL(locationHeader, `${this.baseUrl}/`);
      } catch {
        throw new CloudApiError(502, 'invalid_location', 'API returned an invalid Location header.');
      }
      if (target.origin !== this.baseOrigin) {
        throw new CloudApiError(
          502,
          'cross_origin_location',
          'Refused to follow a cross-origin Location redirect from the API.',
        );
      }
    } else if (conversionId) {
      if (!CONVERSION_ID_RE.test(conversionId)) {
        throw new CloudApiError(502, 'invalid_conversion_id', 'API returned an invalid conversion id.');
      }
      target = new URL(`${this.baseUrl}/v1/conversions/${encodeURIComponent(conversionId)}/result`);
    } else {
      throw new CloudApiError(
        502,
        'missing_poll_location',
        'API returned 202 Accepted without a Location header or conversion id.',
      );
    }

    if (waitSeconds !== undefined && waitSeconds !== null && !target.searchParams.has('wait')) {
      target.searchParams.set('wait', String(waitSeconds));
    }
    return target.toString();
  }

  async listFormats({ from, apiKey, signal } = {}) {
    const key = this.#resolveKey(apiKey, false);
    const url = new URL(`${this.baseUrl}/v1/formats`);
    if (from) {
      url.searchParams.set('from', assertSafeFormat(from, 'source format'));
    }

    const res = await this.#fetchWithTimeout(url.toString(), {
      method: 'GET',
      headers: this.#buildHeaders(key, { Accept: 'application/json' }),
      signal,
    });

    const text = await res.text();
    if (!res.ok) {
      throw extractApiError(res.status, text, res.headers);
    }
    const parsed = parseJsonSafe(text) || {};
    return {
      formats: Array.isArray(parsed.formats) ? parsed.formats : [],
      raw: parsed,
    };
  }

  async getAccount({ apiKey, signal } = {}) {
    const key = this.#resolveKey(apiKey, true);
    const url = `${this.baseUrl}/v1/account`;

    const res = await this.#fetchWithTimeout(url, {
      method: 'GET',
      headers: this.#buildHeaders(key, { Accept: 'application/json' }),
      signal,
    });

    const text = await res.text();
    if (!res.ok) {
      throw extractApiError(res.status, text, res.headers);
    }
    return parseJsonSafe(text) || {};
  }

  async #pollResult({ pollUrl, conversionId, apiKey, fallbackOutputName, waitSeconds, maxAttempts, pollIntervalMs, signal }) {
    let currentUrl = pollUrl;
    let lastConversionId = conversionId || null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const res = await this.#fetchWithTimeout(
        currentUrl,
        {
          method: 'GET',
          headers: this.#buildHeaders(apiKey),
          signal,
        },
        Math.max(this.timeoutMs, (waitSeconds + 15) * 1000),
      );

      if (res.status === 200) {
        const arrayBuf = await res.arrayBuffer();
        const creditsHeader = res.headers.get('x-credits');
        return {
          buffer: Buffer.from(arrayBuf),
          contentType: res.headers.get('content-type') || 'application/octet-stream',
          outputName: parseOutputNameFromHeaders(res.headers, fallbackOutputName),
          conversionId: res.headers.get('x-conversion-id') || lastConversionId,
          credits: creditsHeader !== null && Number.isFinite(Number(creditsHeader)) ? Number(creditsHeader) : null,
          engine: 'cloud:converter-studio',
        };
      }

      if (res.status === 202) {
        const bodyText = await res.text();
        const bodyJson = parseJsonSafe(bodyText);
        if (bodyJson?.id) lastConversionId = String(bodyJson.id);
        const nextLocation = res.headers.get('location');
        if (nextLocation) {
          currentUrl = this.#resolveSameOriginPollUrl(nextLocation, lastConversionId, waitSeconds);
        }
        const retryAfterRaw = res.headers.get('retry-after');
        const retrySec =
          retryAfterRaw !== null && Number.isFinite(Number(retryAfterRaw))
            ? Math.min(Math.max(0, Number(retryAfterRaw)), 10)
            : null;
        const delayMs = retrySec !== null ? retrySec * 1000 : pollIntervalMs;
        if (attempt < maxAttempts) {
          await sleep(delayMs, signal);
        }
        continue;
      }

      const errorText = await res.text();
      throw extractApiError(res.status, errorText, res.headers);
    }

    throw new CloudApiError(
      504,
      'conversion_timeout',
      'Timed out waiting for Converter Studio Cloud conversion result.',
      { conversionId: lastConversionId },
    );
  }

  /**
   * Converts a file buffer via POST /v1/convert (raw binary body, NOT multipart)
   * and polls GET /v1/conversions/:id/result?wait=10 until the converted file is ready.
   */
  async convertBuffer({
    buffer,
    fileName,
    to,
    maxCredits,
    options = {},
    idempotencyKey,
    apiKey,
    pollWaitSeconds,
    maxPollAttempts,
    pollIntervalMs,
    signal,
  }) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      throw new CloudApiError(400, 'empty_file', 'Input file must not be empty.');
    }

    const key = this.#resolveKey(apiKey, true);
    const safeName = assertSafeFileName(fileName);
    const targetFormat = assertSafeFormat(to, 'target format');
    const fallbackOutputName = buildOutputFileName(safeName, targetFormat);

    const url = new URL(`${this.baseUrl}/v1/convert`);
    url.searchParams.set('to', targetFormat);
    url.searchParams.set('fileName', safeName);

    if (maxCredits !== undefined && maxCredits !== null && maxCredits !== '') {
      const parsedCredits = Number(maxCredits);
      if (!Number.isInteger(parsedCredits) || parsedCredits < 0 || parsedCredits > 100_000) {
        throw new CloudApiError(
          400,
          'invalid_max_credits',
          'maxCredits must be a non-negative integer.',
        );
      }
      url.searchParams.set('maxCredits', String(parsedCredits));
    }

    if (options && typeof options === 'object') {
      for (const [optKey, optVal] of Object.entries(options)) {
        if (!ALLOWED_CONVERSION_OPTION_KEYS.has(optKey)) continue;
        if (optVal === undefined || optVal === null || optVal === '') continue;
        url.searchParams.set(optKey, String(optVal));
      }
    }

    const idemKey = idempotencyKey || `csw-${randomUUID().replaceAll('-', '')}`;
    const res = await this.#fetchWithTimeout(url.toString(), {
      method: 'POST',
      headers: this.#buildHeaders(key, {
        'Content-Type': 'application/octet-stream',
        'Idempotency-Key': idemKey,
      }),
      body: buffer,
      signal,
    });

    if (res.status === 200) {
      const arrayBuf = await res.arrayBuffer();
      const creditsHeader = res.headers.get('x-credits');
      return {
        buffer: Buffer.from(arrayBuf),
        contentType: res.headers.get('content-type') || 'application/octet-stream',
        outputName: parseOutputNameFromHeaders(res.headers, fallbackOutputName),
        conversionId: res.headers.get('x-conversion-id') || null,
        credits: creditsHeader !== null && Number.isFinite(Number(creditsHeader)) ? Number(creditsHeader) : null,
        engine: 'cloud:converter-studio',
      };
    }

    if (res.status === 202) {
      const acceptedText = await res.text();
      const acceptedJson = parseJsonSafe(acceptedText);
      const conversionId = acceptedJson?.id ? String(acceptedJson.id) : res.headers.get('x-conversion-id');
      const waitSec = pollWaitSeconds ?? this.pollWaitSeconds;
      const pollUrl = this.#resolveSameOriginPollUrl(
        res.headers.get('location'),
        conversionId,
        waitSec,
      );
      return await this.#pollResult({
        pollUrl,
        conversionId,
        apiKey: key,
        fallbackOutputName,
        waitSeconds: waitSec,
        maxAttempts: maxPollAttempts ?? this.maxPollAttempts,
        pollIntervalMs: pollIntervalMs ?? this.defaultPollIntervalMs,
        signal,
      });
    }

    const errorText = await res.text();
    throw extractApiError(res.status, errorText, res.headers);
  }

  async confirmAndWait({
    conversionId,
    fallbackOutputName = 'converted.bin',
    apiKey,
    pollWaitSeconds,
    maxPollAttempts,
    pollIntervalMs,
    signal,
  }) {
    if (typeof conversionId !== 'string' || !CONVERSION_ID_RE.test(conversionId)) {
      throw new CloudApiError(400, 'invalid_conversion_id', 'Invalid conversionId.');
    }
    const key = this.#resolveKey(apiKey, true);
    const confirmUrl = `${this.baseUrl}/v1/conversions/${encodeURIComponent(conversionId)}/confirm`;
    const confirmRes = await this.#fetchWithTimeout(confirmUrl, {
      method: 'POST',
      headers: this.#buildHeaders(key, { Accept: 'application/json' }),
      signal,
    });
    const confirmText = await confirmRes.text();
    if (!confirmRes.ok) {
      throw extractApiError(confirmRes.status, confirmText, confirmRes.headers);
    }

    const waitSec = pollWaitSeconds ?? this.pollWaitSeconds;
    const pollUrl = this.#resolveSameOriginPollUrl(null, conversionId, waitSec);
    return await this.#pollResult({
      pollUrl,
      conversionId,
      apiKey: key,
      fallbackOutputName,
      waitSeconds: waitSec,
      maxAttempts: maxPollAttempts ?? this.maxPollAttempts,
      pollIntervalMs: pollIntervalMs ?? this.defaultPollIntervalMs,
      signal,
    });
  }
}
