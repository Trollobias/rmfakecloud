import {
  DEFAULT_CAPTURE_OPTIONS,
  IDLE_PUSH_STATUS,
  applyTheme,
  formatByteSize,
  isCapturableUrl,
  loadPushStatus,
  loadSettings,
  loadThemePreference,
  sanitizePdfFilename,
  saveThemePreference,
  validateAuthConfig,
  validateBaseUrl,
  validateCustomHeaders,
  validateFilename,
  validateFolderPath,
  validateUploadPath,
} from './shared.js';

const els = {
  serverHost: document.getElementById('server-host'),
  themeToggleBtn: document.getElementById('theme-toggle-btn'),
  themeIcon: document.getElementById('theme-icon'),
  openOptionsBtn: document.getElementById('open-options-btn'),
  form: document.getElementById('push-form'),
  tabTitle: document.getElementById('active-tab-title'),
  tabHost: document.getElementById('active-tab-host'),
  preflightBanner: document.getElementById('preflight-banner'),
  preflightTitle: document.getElementById('preflight-title'),
  preflightText: document.getElementById('preflight-text'),
  preflightActions: document.getElementById('preflight-actions'),
  preflightSettingsBtn: document.getElementById('preflight-settings-btn'),
  filenameInput: document.getElementById('pdf-filename'),
  filenameError: document.getElementById('pdf-filename-error'),
  folderInput: document.getElementById('target-folder'),
  folderHelp: document.getElementById('target-folder-help'),
  folderError: document.getElementById('target-folder-error'),
  advancedToggle: document.getElementById('advanced-toggle'),
  advancedSummary: document.getElementById('advanced-summary'),
  advancedChevron: document.getElementById('advanced-chevron'),
  advancedPanel: document.getElementById('advanced-panel'),
  optDeclutter: document.getElementById('opt-declutter'),
  optBackgrounds: document.getElementById('opt-backgrounds'),
  optMedia: document.getElementById('opt-media'),
  optPaper: document.getElementById('opt-paper'),
  optOrientation: document.getElementById('opt-orientation'),
  restoreCaptureBtn: document.getElementById('restore-capture-defaults'),
  statusBanner: document.getElementById('status-banner'),
  statusIcon: document.getElementById('status-icon'),
  statusTitle: document.getElementById('status-title'),
  statusDetail: document.getElementById('status-detail'),
  statusMeta: document.getElementById('status-meta'),
  statusActions: document.getElementById('status-actions'),
  statusSettingsBtn: document.getElementById('status-settings-btn'),
  statusDismissBtn: document.getElementById('status-dismiss-btn'),
  pushBtn: document.getElementById('push-btn'),
};

let currentTab = { id: 0, title: '', url: '' };
let currentSettings = null;
let currentStatus = { ...IDLE_PUSH_STATUS };
let currentThemePref = 'system';
let validationTimers = {};

function scheduleValidation(key, fn) {
  if (validationTimers[key]) clearTimeout(validationTimers[key]);
  validationTimers[key] = setTimeout(() => {
    delete validationTimers[key];
    fn();
  }, 650);
}

function setFieldError(inputEl, errorEl, message) {
  if (message) {
    inputEl.setAttribute('aria-invalid', 'true');
    errorEl.textContent = message;
    errorEl.classList.remove('hidden');
  } else {
    inputEl.removeAttribute('aria-invalid');
    errorEl.textContent = '';
    errorEl.classList.add('hidden');
  }
}

function updateThemeUI(pref) {
  currentThemePref = pref;
  const resolved = applyTheme(pref);
  els.themeIcon.textContent = resolved === 'dark' ? '☀' : '☾';
  els.themeToggleBtn.setAttribute(
    'aria-label',
    resolved === 'dark' ? 'Switch to light theme' : 'Switch to dark theme',
  );
}

function getCaptureOptions() {
  return {
    declutter: Boolean(els.optDeclutter.checked),
    printBackground: Boolean(els.optBackgrounds.checked),
    mediaMode: els.optMedia.value || 'default',
    paperFormat: els.optPaper.value || 'a4',
    landscape: els.optOrientation.value === 'landscape',
  };
}

function updateAdvancedSummary() {
  const opts = getCaptureOptions();
  const customized =
    opts.declutter ||
    !opts.printBackground ||
    opts.mediaMode !== 'default' ||
    opts.paperFormat !== 'a4' ||
    opts.landscape;
  els.advancedSummary.textContent = customized ? '· Custom' : '· Full page · Auto-fit';
  els.restoreCaptureBtn.classList.toggle('hidden', !customized);
}

function getConfigError(settings) {
  if (!settings) return 'Loading settings...';
  const baseErr = validateBaseUrl(settings.baseUrl);
  if (baseErr) return 'Configure your rmfakecloud server URL in Settings before pushing.';
  const pathErr = validateUploadPath(settings.uploadPath);
  if (pathErr) return pathErr;
  const headerErr = validateCustomHeaders(settings.customHeaders);
  if (headerErr) return headerErr;
  const authErrs = validateAuthConfig(settings);
  if (authErrs.authHeaderName) return authErrs.authHeaderName;
  if (authErrs.authToken) return authErrs.authToken;
  return null;
}

function updatePreflightAndButton() {
  const tabCheck = isCapturableUrl(currentTab.url);
  const configErr = getConfigError(currentSettings);
  const isBusy = currentStatus.phase === 'capturing' || currentStatus.phase === 'uploading';

  if (!tabCheck.ok) {
    els.preflightTitle.textContent = 'Page cannot be captured';
    els.preflightText.textContent = tabCheck.reason;
    els.preflightActions.classList.add('hidden');
    els.preflightBanner.classList.remove('hidden');
  } else if (configErr) {
    els.preflightTitle.textContent = 'Server setup required';
    els.preflightText.textContent = configErr;
    els.preflightActions.classList.remove('hidden');
    els.preflightBanner.classList.remove('hidden');
  } else {
    els.preflightBanner.classList.add('hidden');
  }

  els.filenameInput.disabled = isBusy;
  els.folderInput.disabled = isBusy;
  els.optDeclutter.disabled = isBusy;
  els.optBackgrounds.disabled = isBusy;
  els.optMedia.disabled = isBusy;
  els.optPaper.disabled = isBusy;
  els.optOrientation.disabled = isBusy;

  els.pushBtn.disabled = !tabCheck.ok || Boolean(configErr) || isBusy;
  if (currentStatus.phase === 'capturing') {
    els.pushBtn.textContent = 'Capturing PDF...';
  } else if (currentStatus.phase === 'uploading') {
    els.pushBtn.textContent = 'Uploading...';
  } else {
    els.pushBtn.textContent = 'Push PDF';
  }
}

function renderStatus(status) {
  currentStatus = status || { ...IDLE_PUSH_STATUS };
  updatePreflightAndButton();

  if (currentStatus.phase === 'idle') {
    els.statusBanner.classList.add('hidden');
    return;
  }

  els.statusBanner.classList.remove('hidden', 'info', 'success', 'error');
  els.statusMeta.classList.add('hidden');
  els.statusActions.classList.add('hidden');
  els.statusSettingsBtn.classList.add('hidden');
  els.statusIcon.classList.remove('spin');

  if (currentStatus.phase === 'capturing') {
    els.statusBanner.classList.add('info');
    els.statusBanner.setAttribute('role', 'status');
    els.statusIcon.textContent = '◌';
    els.statusIcon.classList.add('spin');
    els.statusTitle.textContent = 'Capturing PDF...';
    els.statusDetail.textContent =
      'Rendering page via Chrome debugger (protocol 1.3). Debugger will detach automatically.';
  } else if (currentStatus.phase === 'uploading') {
    els.statusBanner.classList.add('info');
    els.statusBanner.setAttribute('role', 'status');
    els.statusIcon.textContent = '◌';
    els.statusIcon.classList.add('spin');
    els.statusTitle.textContent = 'Uploading...';
    const sizeText = currentStatus.sizeBytes ? ` (${formatByteSize(currentStatus.sizeBytes)})` : '';
    const folderText = currentStatus.folder ? ` to ${currentStatus.folder}` : '';
    els.statusDetail.textContent = `Sending ${currentStatus.filename || 'document.pdf'}${sizeText}${folderText}.`;
  } else if (currentStatus.phase === 'uploaded') {
    els.statusBanner.classList.add('success');
    els.statusBanner.setAttribute('role', 'status');
    els.statusIcon.textContent = '✓';
    els.statusTitle.textContent = 'Uploaded';
    const dest = currentStatus.folder ? `-> ${currentStatus.folder}` : '-> Root library';
    els.statusDetail.textContent = `${currentStatus.filename || 'document.pdf'} ${dest}`;
    const parts = [];
    if (currentStatus.sizeBytes) parts.push(formatByteSize(currentStatus.sizeBytes));
    if (currentStatus.durationMs) parts.push(`${(currentStatus.durationMs / 1000).toFixed(1)}s`);
    if (currentStatus.debuggerDetached) parts.push('Debugger detached');
    if (parts.length > 0) {
      els.statusMeta.textContent = parts.join(' · ');
      els.statusMeta.classList.remove('hidden');
    }
    els.statusActions.classList.remove('hidden');
  } else if (currentStatus.phase === 'error') {
    els.statusBanner.classList.add('error');
    els.statusBanner.setAttribute('role', 'alert');
    els.statusIcon.textContent = '!';
    els.statusTitle.textContent = 'Upload failed';
    els.statusDetail.textContent = currentStatus.message || 'An error occurred.';
    if (currentStatus.actionHint) {
      els.statusMeta.textContent = currentStatus.actionHint;
      els.statusMeta.classList.remove('hidden');
    }
    els.statusActions.classList.remove('hidden');
    if ([401, 403, 404, 405].includes(currentStatus.httpStatus)) {
      els.statusSettingsBtn.classList.remove('hidden');
    }
  }
}

async function resetStatus() {
  renderStatus(IDLE_PUSH_STATUS);
  try {
    await chrome.runtime.sendMessage({ type: 'RESET_JOB_STATUS' });
  } catch {}
}

function openOptions() {
  chrome.runtime.openOptionsPage();
}

/* ---------------- Event Wiring ---------------- */

els.themeToggleBtn.addEventListener('click', async () => {
  const isDark = document.documentElement.classList.contains('dark');
  const next = isDark ? 'light' : 'dark';
  await saveThemePreference(next);
  updateThemeUI(next);
});

els.openOptionsBtn.addEventListener('click', openOptions);
els.preflightSettingsBtn.addEventListener('click', openOptions);
els.statusSettingsBtn.addEventListener('click', openOptions);
els.statusDismissBtn.addEventListener('click', resetStatus);

els.filenameInput.addEventListener('input', () => {
  setFieldError(els.filenameInput, els.filenameError, null);
  if (currentStatus.phase === 'uploaded' || currentStatus.phase === 'error') {
    resetStatus();
  }
  const val = els.filenameInput.value;
  scheduleValidation('filename', () => {
    setFieldError(els.filenameInput, els.filenameError, validateFilename(val));
  });
});

els.filenameInput.addEventListener('blur', () => {
  if (validationTimers.filename) clearTimeout(validationTimers.filename);
  const val = els.filenameInput.value;
  const err = validateFilename(val);
  setFieldError(els.filenameInput, els.filenameError, err);
  if (!err && val.trim() && !val.trim().toLowerCase().endsWith('.pdf')) {
    els.filenameInput.value = `${val.trim()}.pdf`;
  }
});

els.folderInput.addEventListener('input', () => {
  setFieldError(els.folderInput, els.folderError, null);
  if (currentStatus.phase === 'uploaded' || currentStatus.phase === 'error') {
    resetStatus();
  }
  const val = els.folderInput.value;
  scheduleValidation('folder', () => {
    setFieldError(els.folderInput, els.folderError, validateFolderPath(val));
  });
});

els.folderInput.addEventListener('blur', () => {
  if (validationTimers.folder) clearTimeout(validationTimers.folder);
  setFieldError(els.folderInput, els.folderError, validateFolderPath(els.folderInput.value));
});

els.advancedToggle.addEventListener('click', () => {
  const expanded = els.advancedToggle.getAttribute('aria-expanded') === 'true';
  els.advancedToggle.setAttribute('aria-expanded', String(!expanded));
  els.advancedPanel.classList.toggle('hidden', expanded);
  els.advancedChevron.textContent = expanded ? '▾' : '▴';
});

[els.optDeclutter, els.optBackgrounds, els.optMedia, els.optPaper, els.optOrientation].forEach(
  (control) => control.addEventListener('change', updateAdvancedSummary),
);

els.restoreCaptureBtn.addEventListener('click', () => {
  els.optDeclutter.checked = DEFAULT_CAPTURE_OPTIONS.declutter;
  els.optBackgrounds.checked = DEFAULT_CAPTURE_OPTIONS.printBackground;
  els.optMedia.value = DEFAULT_CAPTURE_OPTIONS.mediaMode;
  els.optPaper.value = DEFAULT_CAPTURE_OPTIONS.paperFormat;
  els.optOrientation.value = DEFAULT_CAPTURE_OPTIONS.landscape ? 'landscape' : 'portrait';
  updateAdvancedSummary();
});

els.form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const fErr = validateFilename(els.filenameInput.value);
  const dErr = validateFolderPath(els.folderInput.value);
  setFieldError(els.filenameInput, els.filenameError, fErr);
  setFieldError(els.folderInput, els.folderError, dErr);
  if (fErr || dErr) return;

  const rawName = els.filenameInput.value.trim();
  const ensuredName = rawName.toLowerCase().endsWith('.pdf') ? rawName : `${rawName}.pdf`;
  els.filenameInput.value = ensuredName;

  renderStatus({
    phase: 'capturing',
    jobId: null,
    tabId: currentTab.id,
    filename: ensuredName,
    folder: els.folderInput.value.trim(),
    updatedAt: Date.now(),
  });

  const response = await chrome.runtime.sendMessage({
    type: 'PUSH_PDF_REQUEST',
    payload: {
      tabId: currentTab.id,
      filename: ensuredName,
      folder: els.folderInput.value.trim(),
      captureOptions: getCaptureOptions(),
    },
  });

  if (response) renderStatus(response);
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === 'JOB_STATUS_UPDATE' && msg.status) {
    renderStatus(msg.status);
  }
});

/* ---------------- Initial Hydration ---------------- */

async function init() {
  const [themePref, settings, savedStatus, tabs] = await Promise.all([
    loadThemePreference(),
    loadSettings(),
    loadPushStatus(),
    chrome.tabs.query({ active: true, currentWindow: true }),
  ]);

  updateThemeUI(themePref);
  currentSettings = settings;

  if (settings.baseUrl) {
    try {
      els.serverHost.textContent = new URL(settings.baseUrl).host;
    } catch {
      els.serverHost.textContent = settings.baseUrl;
    }
  } else {
    els.serverHost.textContent = 'Server not configured';
  }

  const tab = tabs && tabs[0];
  if (tab) {
    currentTab = {
      id: tab.id || 0,
      title: tab.title || 'Untitled page',
      url: tab.url || '',
    };
    els.tabTitle.textContent = currentTab.title;
    try {
      els.tabHost.textContent = new URL(currentTab.url).hostname || currentTab.url;
    } catch {
      els.tabHost.textContent = currentTab.url;
    }
    els.filenameInput.value = sanitizePdfFilename(currentTab.title);
  }

  const prefillFolder = settings.rememberLastFolder
    ? settings.lastUsedFolder || settings.defaultFolder
    : settings.defaultFolder;
  els.folderInput.value = prefillFolder || '';
  els.folderHelp.textContent = settings.defaultFolder
    ? `Default from settings: ${settings.defaultFolder}`
    : 'Leave empty to upload to your root library.';

  if (
    savedStatus &&
    (savedStatus.tabId === currentTab.id ||
      savedStatus.phase === 'capturing' ||
      savedStatus.phase === 'uploading')
  ) {
    renderStatus(savedStatus);
  } else {
    renderStatus(IDLE_PUSH_STATUS);
  }

  updateAdvancedSummary();
}

init();
