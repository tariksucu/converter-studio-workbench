import { randomBytes } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import {
  assertSafeFileName,
  assertSafeFormat,
  buildOutputFileName,
  convertLocally,
  detectLocalTools,
  normalizeFormat,
  selectLocalAdapter,
} from './local-converter.mjs';

const TEMP_FILE_SUFFIXES = ['.tmp', '.part', '.crdownload', '.swp', '.swo', '.lock', '~'];

export function parseWatchRules(rawRules) {
  if (!rawRules) {
    return { csv: 'json', tsv: 'csv' };
  }
  let parsed = rawRules;
  if (typeof rawRules === 'string') {
    try {
      parsed = JSON.parse(rawRules);
    } catch (err) {
      throw new Error(`Invalid WATCH_RULES JSON: ${err.message}`);
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('WATCH_RULES must be a JSON object mapping source formats to target formats.');
  }
  const clean = {};
  for (const [rawFrom, rawTo] of Object.entries(parsed)) {
    const from = assertSafeFormat(rawFrom, 'WATCH_RULES source format');
    const to = assertSafeFormat(rawTo, 'WATCH_RULES target format');
    clean[from] = to;
  }
  return clean;
}

function isIgnoredEntryName(name) {
  if (!name || name.startsWith('.')) return true;
  const lower = name.toLowerCase();
  return TEMP_FILE_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

function isPathInsideRoot(candidatePath, rootRealPath) {
  const normalizedRoot = rootRealPath.endsWith(sep) ? rootRealPath : `${rootRealPath}${sep}`;
  return candidatePath.startsWith(normalizedRoot);
}

export class FolderWatcher {
  #timer = null;
  #scanning = false;
  #processed = new Map();

  constructor(options = {}) {
    if (!options.inputDir || !options.outputDir) {
      throw new Error('FolderWatcher requires both inputDir and outputDir.');
    }
    this.inputDir = resolve(options.inputDir);
    this.outputDir = resolve(options.outputDir);
    this.rules = parseWatchRules(options.rules);
    this.useCloud = Boolean(options.useCloud);
    this.maxCredits = options.maxCredits !== undefined ? Number(options.maxCredits) : 20;
    this.pollIntervalMs = Math.max(200, Number(options.pollIntervalMs ?? 3_000));
    this.maxFileBytes = Number(options.maxFileBytes ?? 95 * 1024 * 1024);
    this.cloudClient = options.cloudClient ?? null;
    this.tools = options.tools ?? null;
    this.logger = options.logger ?? console;
    this.stats = {
      running: false,
      scans: 0,
      converted: 0,
      skipped: 0,
      rejectedSymlinks: 0,
      errors: 0,
      lastScanAt: null,
    };
  }

  getStatus() {
    return {
      enabled: true,
      running: this.stats.running,
      rules: { ...this.rules },
      useCloud: this.useCloud,
      stats: { ...this.stats },
    };
  }

  async #ensureRoots() {
    await mkdir(this.inputDir, { recursive: true });
    await mkdir(this.outputDir, { recursive: true });
    const [realIn, realOut] = await Promise.all([
      realpath(this.inputDir),
      realpath(this.outputDir),
    ]);
    if (realIn === realOut) {
      throw new Error('WATCH_INPUT_DIR and WATCH_OUTPUT_DIR must be different directories.');
    }
    return { realIn, realOut };
  }

  async #writeAtomicOutput(realOut, outputName, buffer) {
    const safeOutputName = assertSafeFileName(outputName);
    const finalPath = resolve(realOut, safeOutputName);
    if (!isPathInsideRoot(finalPath, realOut)) {
      throw new Error(`Refused to write output outside outputDir: ${safeOutputName}`);
    }

    // Never overwrite an already-converted file
    const existing = await lstat(finalPath).catch(() => null);
    if (existing) {
      return { written: false, path: finalPath, reason: 'already_exists' };
    }

    const tmpName = `.csw-tmp-${randomBytes(8).toString('hex')}`;
    const tmpPath = join(realOut, tmpName);
    try {
      await writeFile(tmpPath, buffer, { mode: 0o644, flag: 'wx' });
      await rename(tmpPath, finalPath);
      return { written: true, path: finalPath };
    } catch (err) {
      await rm(tmpPath, { force: true }).catch(() => {});
      throw err;
    }
  }

  async scanOnce() {
    if (this.#scanning) {
      return { converted: [], skipped: [], rejected: [], errors: [] };
    }
    this.#scanning = true;
    const report = { converted: [], skipped: [], rejected: [], errors: [] };

    try {
      const { realIn, realOut } = await this.#ensureRoots();
      if (!this.tools) {
        this.tools = await detectLocalTools();
      }

      const entries = await readdir(realIn);
      this.stats.scans += 1;
      this.stats.lastScanAt = new Date().toISOString();

      for (const entryName of entries) {
        if (isIgnoredEntryName(entryName)) {
          report.skipped.push({ file: entryName, reason: 'ignored_name' });
          this.stats.skipped += 1;
          continue;
        }

        const candidatePath = join(realIn, entryName);
        let lstatInfo;
        try {
          lstatInfo = await lstat(candidatePath);
        } catch {
          continue;
        }

        // Security check: inspect symlinks and reject any symlink escaping realIn
        let fileInfo = lstatInfo;
        if (lstatInfo.isSymbolicLink()) {
          let resolvedTarget;
          try {
            resolvedTarget = await realpath(candidatePath);
          } catch {
            report.rejected.push({ file: entryName, reason: 'broken_symlink' });
            this.stats.rejectedSymlinks += 1;
            continue;
          }
          if (!isPathInsideRoot(resolvedTarget, realIn)) {
            this.logger.warn?.(
              `[watcher] Rejected symlink escaping WATCH_INPUT_DIR: ${entryName}`,
            );
            report.rejected.push({ file: entryName, reason: 'escaping_symlink' });
            this.stats.rejectedSymlinks += 1;
            continue;
          }
          try {
            fileInfo = await stat(resolvedTarget);
          } catch {
            continue;
          }
        }

        if (!fileInfo.isFile()) {
          report.skipped.push({ file: entryName, reason: 'not_a_file' });
          this.stats.skipped += 1;
          continue;
        }

        if (fileInfo.size === 0 || fileInfo.size > this.maxFileBytes) {
          report.skipped.push({ file: entryName, reason: 'invalid_size' });
          this.stats.skipped += 1;
          continue;
        }

        let safeName;
        try {
          safeName = assertSafeFileName(entryName);
        } catch {
          report.rejected.push({ file: entryName, reason: 'unsafe_filename' });
          continue;
        }

        const ext = normalizeFormat(extname(safeName));
        const targetFormat = this.rules[ext];
        if (!targetFormat) {
          report.skipped.push({ file: safeName, reason: 'no_matching_rule' });
          this.stats.skipped += 1;
          continue;
        }

        const expectedOutputName = buildOutputFileName(safeName, targetFormat);
        const fingerprint = `${fileInfo.size}:${Math.trunc(fileInfo.mtimeMs)}`;
        if (this.#processed.get(safeName) === fingerprint) {
          report.skipped.push({ file: safeName, reason: 'already_processed' });
          this.stats.skipped += 1;
          continue;
        }

        const expectedOutputPath = resolve(realOut, expectedOutputName);
        const existingOutput = await lstat(expectedOutputPath).catch(() => null);
        if (existingOutput) {
          this.#processed.set(safeName, fingerprint);
          report.skipped.push({ file: safeName, reason: 'output_exists' });
          this.stats.skipped += 1;
          continue;
        }

        // Route conversion: local adapter first, optional Cloud API fallback
        const localAdapter = selectLocalAdapter(ext, targetFormat, this.tools);
        const canUseCloud = this.useCloud && Boolean(this.cloudClient?.isConfigured);

        if (!localAdapter && !canUseCloud) {
          report.skipped.push({ file: safeName, reason: 'no_available_engine' });
          this.stats.skipped += 1;
          continue;
        }

        try {
          const inputBuffer = await readFile(candidatePath);
          let converted;
          if (localAdapter) {
            converted = await convertLocally({
              buffer: inputBuffer,
              fileName: safeName,
              from: ext,
              to: targetFormat,
              tools: this.tools,
            });
          } else {
            converted = await this.cloudClient.convertBuffer({
              buffer: inputBuffer,
              fileName: safeName,
              to: targetFormat,
              maxCredits: this.maxCredits,
            });
          }

          const finalOutputName = expectedOutputName;
          const writeResult = await this.#writeAtomicOutput(
            realOut,
            finalOutputName,
            converted.buffer,
          );
          this.#processed.set(safeName, fingerprint);

          if (writeResult.written) {
            this.stats.converted += 1;
            report.converted.push({
              input: safeName,
              output: finalOutputName,
              engine: converted.engine,
              bytes: converted.buffer.length,
            });
          } else {
            this.stats.skipped += 1;
            report.skipped.push({ file: safeName, reason: writeResult.reason });
          }
        } catch (err) {
          this.stats.errors += 1;
          report.errors.push({ file: safeName, error: err.message });
          this.logger.error?.(`[watcher] Failed converting ${safeName}: ${err.message}`);
        }
      }
    } finally {
      this.#scanning = false;
    }

    return report;
  }

  async start() {
    await this.#ensureRoots();
    if (this.stats.running) return;
    this.stats.running = true;
    await this.scanOnce();
    this.#timer = setInterval(() => {
      this.scanOnce().catch((err) => {
        this.logger.error?.(`[watcher] Scan error: ${err.message}`);
      });
    }, this.pollIntervalMs);
    this.#timer.unref?.();
  }

  stop() {
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    this.stats.running = false;
  }
}

export function createWatcherFromEnv({ cloudClient, tools, logger } = {}) {
  const inputDir = (process.env.WATCH_INPUT_DIR || '').trim();
  const outputDir = (process.env.WATCH_OUTPUT_DIR || '').trim();
  if (!inputDir || !outputDir) return null;

  return new FolderWatcher({
    inputDir,
    outputDir,
    rules: process.env.WATCH_RULES || undefined,
    useCloud: /^(1|true|yes)$/i.test(process.env.WATCH_USE_CLOUD || ''),
    maxCredits: process.env.WATCH_MAX_CREDITS ? Number(process.env.WATCH_MAX_CREDITS) : 20,
    pollIntervalMs: process.env.WATCH_POLL_INTERVAL_MS
      ? Number(process.env.WATCH_POLL_INTERVAL_MS)
      : 3_000,
    cloudClient,
    tools,
    logger,
  });
}
