(() => {
  'use strict';

  const state = {
    mode: 'local',
    file: null,
    capabilities: null,
    cloudFormats: null,
    pendingQuote: null,
    history: [],
  };

  const els = {
    versionBadge: document.getElementById('versionBadge'),
    themeToggle: document.getElementById('themeToggle'),
    modeLocalBtn: document.getElementById('modeLocalBtn'),
    modeCloudBtn: document.getElementById('modeCloudBtn'),
    modeSummary: document.getElementById('modeSummary'),
    cloudDisclosure: document.getElementById('cloudDisclosure'),
    cloudPanel: document.getElementById('cloudPanel'),
    apiKeyInput: document.getElementById('apiKeyInput'),
    maxCreditsInput: document.getElementById('maxCreditsInput'),
    checkCreditsBtn: document.getElementById('checkCreditsBtn'),
    accountBox: document.getElementById('accountBox'),
    dropzone: document.getElementById('dropzone'),
    fileInput: document.getElementById('fileInput'),
    selectedFileMeta: document.getElementById('selectedFileMeta'),
    sourceFormatInput: document.getElementById('sourceFormatInput'),
    targetFormatSelect: document.getElementById('targetFormatSelect'),
    cloudOcrField: document.getElementById('cloudOcrField'),
    ocrSelect: document.getElementById('ocrSelect'),
    cloudQualityField: document.getElementById('cloudQualityField'),
    qualitySelect: document.getElementById('qualitySelect'),
    statusText: document.getElementById('statusText'),
    convertBtn: document.getElementById('convertBtn'),
    feedbackBanner: document.getElementById('feedbackBanner'),
    quoteBox: document.getElementById('quoteBox'),
    quoteMessage: document.getElementById('quoteMessage'),
    confirmQuoteBtn: document.getElementById('confirmQuoteBtn'),
    toolsList: document.getElementById('toolsList'),
    watcherStatus: document.getElementById('watcherStatus'),
    historyList: document.getElementById('historyList'),
  };

  // --- Theme handling ---
  function initTheme() {
    const saved = window.localStorage.getItem('csw-theme');
    const prefersDark =
      window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    const theme = saved === 'dark' || saved === 'light' ? saved : prefersDark ? 'dark' : 'light';
    applyTheme(theme);
  }

  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    els.themeToggle.textContent = theme === 'dark' ? 'Light Theme' : 'Dark Theme';
  }

  els.themeToggle.addEventListener('click', () => {
    const current = document.documentElement.getAttribute('data-theme') || 'light';
    const next = current === 'dark' ? 'light' : 'dark';
    window.localStorage.setItem('csw-theme', next);
    applyTheme(next);
  });

  // --- Helpers ---
  function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  function detectExt(fileName) {
    const idx = fileName.lastIndexOf('.');
    if (idx <= 0 || idx === fileName.length - 1) return '';
    return fileName.slice(idx + 1).toLowerCase().replace(/[^a-z0-9]/g, '');
  }

  function showFeedback(type, message) {
    els.feedbackBanner.className = `banner banner-${type}`;
    els.feedbackBanner.textContent = message;
  }

  function clearFeedback() {
    els.feedbackBanner.className = 'banner hidden';
    els.feedbackBanner.textContent = '';
    els.quoteBox.classList.add('hidden');
    state.pendingQuote = null;
  }

  function getApiKeyHeader() {
    const key = els.apiKeyInput.value.trim();
    return key ? { 'X-Api-Key': key } : {};
  }

  function renderTools(tools) {
    els.toolsList.textContent = '';
    if (!tools) return;
    for (const [name, info] of Object.entries(tools)) {
      const badge = document.createElement('span');
      badge.className = info.available ? 'badge badge-ok' : 'badge';
      badge.textContent = `${name}: ${info.available ? 'ready' : 'not installed'}`;
      if (info.version) badge.title = info.version;
      els.toolsList.appendChild(badge);
    }
  }

  function renderWatcher(watcher) {
    if (!watcher || !watcher.enabled) {
      els.watcherStatus.textContent =
        'Disabled. Mount /data/input and /data/output and set WATCH_INPUT_DIR + WATCH_OUTPUT_DIR to enable auto-conversion.';
      return;
    }
    const rules = Object.entries(watcher.rules || {})
      .map(([k, v]) => `${k}->${v}`)
      .join(', ');
    els.watcherStatus.textContent = `Active (${watcher.useCloud ? 'Local + Cloud' : 'Local only'}) | Rules: ${rules || 'none'} | Converted: ${watcher.stats?.converted ?? 0}`;
  }

  function populateTargetFormats() {
    const src = els.sourceFormatInput.value.trim().toLowerCase();
    const list =
      state.mode === 'local'
        ? state.capabilities?.localFormats || []
        : state.cloudFormats || [];

    const targets = new Set();
    const exact = list.find((f) => f.id === src);
    if (exact && Array.isArray(exact.to)) {
      for (const t of exact.to) targets.add(t);
    } else {
      for (const item of list) {
        if (Array.isArray(item.to)) {
          for (const t of item.to) targets.add(t);
        }
      }
    }

    if (targets.size === 0 && state.mode === 'cloud') {
      for (const fallback of ['pdf', 'docx', 'xlsx', 'pptx', 'jpg', 'png', 'webp', 'mp4', 'mp3', 'txt', 'json', 'csv']) {
        targets.add(fallback);
      }
    }

    const previous = els.targetFormatSelect.value;
    els.targetFormatSelect.textContent = '';
    for (const fmt of [...targets].sort()) {
      const opt = document.createElement('option');
      opt.value = fmt;
      opt.textContent = fmt.toUpperCase();
      els.targetFormatSelect.appendChild(opt);
    }
    if (previous && targets.has(previous)) {
      els.targetFormatSelect.value = previous;
    }
    els.convertBtn.disabled = !state.file || els.targetFormatSelect.options.length === 0;
  }

  function renderHistory() {
    els.historyList.textContent = '';
    if (state.history.length === 0) {
      const empty = document.createElement('li');
      empty.className = 'muted';
      empty.textContent = 'No files converted yet.';
      els.historyList.appendChild(empty);
      return;
    }
    for (const item of state.history) {
      const li = document.createElement('li');
      li.className = 'history-item';

      const info = document.createElement('span');
      const creditsText = item.credits !== null ? ` (${item.credits} cr)` : '';
      info.textContent = `${item.outputName} - ${formatBytes(item.size)} [${item.engine}${creditsText}]`;

      const dl = document.createElement('a');
      dl.className = 'btn';
      dl.href = item.url;
      dl.download = item.outputName;
      dl.textContent = 'Download';

      li.appendChild(info);
      li.appendChild(dl);
      els.historyList.appendChild(li);
    }
  }

  function triggerDownload(blob, outputName, engine, credits) {
    const url = URL.createObjectURL(blob);
    state.history.unshift({ outputName, size: blob.size, engine, credits, url });
    if (state.history.length > 10) {
      const removed = state.history.pop();
      URL.revokeObjectURL(removed.url);
    }
    renderHistory();

    const link = document.createElement('a');
    link.href = url;
    link.download = outputName;
    document.body.appendChild(link);
    link.click();
    link.remove();
  }

  async function loadCapabilities() {
    try {
      const res = await fetch('/api/capabilities');
      const data = await res.json();
      state.capabilities = data;
      els.versionBadge.textContent = `v${data.version}`;
      renderTools(data.localTools);
      renderWatcher(data.watcher);
      if (data.cloudConfigured) {
        els.apiKeyInput.placeholder = 'Configured on server (leave empty to use server key)';
      }
      populateTargetFormats();
    } catch {
      showFeedback('error', 'Could not load workbench capabilities.');
    }
  }

  async function loadCloudFormats() {
    if (state.cloudFormats !== null) return;
    els.statusText.textContent = 'Loading Cloud format catalog...';
    try {
      const res = await fetch('/api/cloud/formats', { headers: getApiKeyHeader() });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      state.cloudFormats = Array.isArray(data.formats) ? data.formats : [];
      els.statusText.textContent = `Loaded ${state.cloudFormats.length} Cloud source formats.`;
    } catch {
      state.cloudFormats = [];
      els.statusText.textContent = 'Using standard Cloud format list (could not reach /v1/formats).';
    }
    populateTargetFormats();
  }

  function setMode(nextMode) {
    state.mode = nextMode;
    const isCloud = nextMode === 'cloud';
    els.modeLocalBtn.setAttribute('aria-pressed', String(!isCloud));
    els.modeCloudBtn.setAttribute('aria-pressed', String(isCloud));
    els.cloudDisclosure.classList.toggle('hidden', !isCloud);
    els.cloudPanel.classList.toggle('hidden', !isCloud);
    els.cloudOcrField.classList.toggle('hidden', !isCloud);
    els.cloudQualityField.classList.toggle('hidden', !isCloud);
    els.modeSummary.textContent = isCloud
      ? 'Uses Converter Studio Cloud API via server proxy.'
      : 'Runs 100% locally. No API key or internet required.';
    clearFeedback();
    if (isCloud) {
      loadCloudFormats();
    } else {
      populateTargetFormats();
    }
  }

  els.modeLocalBtn.addEventListener('click', () => setMode('local'));
  els.modeCloudBtn.addEventListener('click', () => setMode('cloud'));

  function handleSelectedFile(file) {
    if (!file) return;
    state.file = file;
    els.selectedFileMeta.textContent = `${file.name} (${formatBytes(file.size)})`;
    els.selectedFileMeta.classList.remove('hidden');
    els.sourceFormatInput.value = detectExt(file.name);
    clearFeedback();
    populateTargetFormats();
  }

  els.dropzone.addEventListener('click', () => els.fileInput.click());
  els.dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      els.fileInput.click();
    }
  });
  els.fileInput.addEventListener('change', () => {
    if (els.fileInput.files?.[0]) handleSelectedFile(els.fileInput.files[0]);
  });
  els.dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    els.dropzone.classList.add('drag-over');
  });
  els.dropzone.addEventListener('dragleave', () => {
    els.dropzone.classList.remove('drag-over');
  });
  els.dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    els.dropzone.classList.remove('drag-over');
    if (e.dataTransfer?.files?.[0]) handleSelectedFile(e.dataTransfer.files[0]);
  });
  els.sourceFormatInput.addEventListener('input', populateTargetFormats);

  els.checkCreditsBtn.addEventListener('click', async () => {
    els.accountBox.classList.remove('hidden');
    els.accountBox.textContent = 'Checking Converter Studio account...';
    try {
      const res = await fetch('/api/cloud/account', { headers: getApiKeyHeader() });
      const data = await res.json();
      if (!res.ok) {
        els.accountBox.textContent = data?.error?.message || `Error HTTP ${res.status}`;
        return;
      }
      const acct = data.account || {};
      els.accountBox.textContent = `Plan: ${acct.plan || 'unknown'} | Credits remaining: ${acct.credits ?? 'n/a'}`;
    } catch {
      els.accountBox.textContent = 'Could not reach account endpoint.';
    }
  });

  async function runConversion() {
    if (!state.file) return;
    const to = els.targetFormatSelect.value;
    const from = els.sourceFormatInput.value.trim().toLowerCase();
    if (!to) return;

    clearFeedback();
    els.convertBtn.disabled = true;
    els.statusText.textContent =
      state.mode === 'cloud'
        ? `Uploading to Converter Studio Cloud API (${to.toUpperCase()})...`
        : `Converting locally to ${to.toUpperCase()}...`;

    try {
      const params = new URLSearchParams({
        to,
        fileName: state.file.name,
      });
      if (from) params.set('from', from);

      let endpoint = `/api/local/convert?${params.toString()}`;
      const headers = { 'Content-Type': 'application/octet-stream' };

      if (state.mode === 'cloud') {
        const maxCredits = els.maxCreditsInput.value.trim();
        if (maxCredits !== '') params.set('maxCredits', maxCredits);
        if (els.ocrSelect.value) params.set('ocr', els.ocrSelect.value);
        if (els.qualitySelect.value) params.set('quality', els.qualitySelect.value);
        endpoint = `/api/cloud/convert?${params.toString()}`;
        Object.assign(headers, getApiKeyHeader());
      }

      const res = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: state.file,
      });

      if (res.ok) {
        const blob = await res.blob();
        const outputName = res.headers.get('X-Output-Name') || `converted.${to}`;
        const engine = res.headers.get('X-Conversion-Engine') || state.mode;
        const creditsRaw = res.headers.get('X-Credits');
        const credits = creditsRaw !== null ? Number(creditsRaw) : null;
        triggerDownload(blob, outputName, engine, credits);
        showFeedback('success', `Converted to ${outputName} (${formatBytes(blob.size)}) via ${engine}.`);
        els.statusText.textContent = 'Conversion complete.';
        return;
      }

      const errData = await res.json().catch(() => ({}));
      const errObj = errData.error || {};
      if (res.status === 409 && errObj.conversionId) {
        state.pendingQuote = {
          conversionId: errObj.conversionId,
          outputName: `${state.file.name.replace(/\.[^.]+$/, '')}.${to}`,
        };
        els.quoteMessage.textContent =
          errObj.message ||
          `This conversion requires ${errObj.credits ?? '?'} credits (above your maxCredits guard).`;
        els.quoteBox.classList.remove('hidden');
        els.statusText.textContent = 'Waiting for credit confirmation.';
        return;
      }

      showFeedback('error', errObj.message || `Conversion failed (HTTP ${res.status}).`);
      els.statusText.textContent = 'Conversion failed.';
    } catch {
      showFeedback('error', 'Network error while converting file.');
      els.statusText.textContent = 'Error.';
    } finally {
      els.convertBtn.disabled = !state.file;
    }
  }

  els.convertBtn.addEventListener('click', runConversion);

  els.confirmQuoteBtn.addEventListener('click', async () => {
    if (!state.pendingQuote) return;
    const { conversionId, outputName } = state.pendingQuote;
    els.confirmQuoteBtn.disabled = true;
    els.statusText.textContent = 'Confirming conversion with Converter Studio Cloud...';
    try {
      const params = new URLSearchParams({ outputName });
      const res = await fetch(
        `/api/cloud/conversions/${encodeURIComponent(conversionId)}/confirm?${params.toString()}`,
        {
          method: 'POST',
          headers: getApiKeyHeader(),
        },
      );
      if (res.ok) {
        const blob = await res.blob();
        const finalName = res.headers.get('X-Output-Name') || outputName;
        const engine = res.headers.get('X-Conversion-Engine') || 'cloud:converter-studio';
        const creditsRaw = res.headers.get('X-Credits');
        const credits = creditsRaw !== null ? Number(creditsRaw) : null;
        clearFeedback();
        triggerDownload(blob, finalName, engine, credits);
        showFeedback('success', `Confirmed and converted to ${finalName}.`);
        els.statusText.textContent = 'Conversion complete.';
      } else {
        const errData = await res.json().catch(() => ({}));
        showFeedback('error', errData?.error?.message || `Confirmation failed (HTTP ${res.status}).`);
      }
    } catch {
      showFeedback('error', 'Could not confirm quoted conversion.');
    } finally {
      els.confirmQuoteBtn.disabled = false;
    }
  });

  initTheme();
  loadCapabilities();
})();
