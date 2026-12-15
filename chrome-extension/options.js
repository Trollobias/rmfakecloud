import {
  DEFAULT_SETTINGS,
  applyTheme,
  loadSettings,
  loadThemePreference,
  normalizeFolderPath,
  saveSettings,
  saveThemePreference,
  testRmfakecloudConnection,
  validateAuthConfig,
  validateBaseUrl,
  validateCustomHeaders,
  validateFolderPath,
  validateUploadPath,
} from './shared.js';

const els = {
  immediateToast: document.getElementById('immediate-toast'),
  darkSwitch: document.getElementById('dark-theme-switch'),
  themeDesc: document.getElementById('theme-mode-desc'),
  useSystemBtn: document.getElementById('use-system-theme-btn'),
  rememberFolderSwitch: document.getElementById('remember-folder-switch'),

  form: document.getElementById('settings-form'),
  baseUrl: document.getElementById('base-url'),
  baseUrlErr: document.getElementById('base-url-error'),
  uploadPath: document.getElementById('upload-path'),
  uploadPathErr: document.getElementById('upload-path-error'),
  defaultFolder: document.getElementById('default-folder'),
  defaultFolderErr: document.getElementById('default-folder-error'),
  httpMethod: document.getElementById('http-method'),
  uploadFormat: document.getElementById('upload-format'),
  multipartRow: document.getElementById('multipart-fields-row'),
  fileFieldName: document.getElementById('file-field-name'),
  folderFieldName: document.getElementById('folder-field-name'),

  authMode: document.getElementById('auth-mode'),
  authHeaderWrap: document.getElementById('auth-header-name-wrap'),
  authHeaderName: document.getElementById('auth-header-name'),
  authHeaderNameErr: document.getElementById('auth-header-name-error'),
  authTokenWrap: document.getElementById('auth-token-wrap'),
  authTokenLabel: document.getElementById('auth-token-label'),
  authToken: document.getElementById('auth-token'),
  authTokenErr: document.getElementById('auth-token-error'),
  toggleSecretBtn: document.getElementById('toggle-secret-btn'),
  cookieInfoNote: document.getElementById('cookie-info-note'),
  customHeaders: document.getElementById('custom-headers'),
  customHeadersErr: document.getElementById('custom-headers-error'),

  feedbackBanner: document.getElementById('feedback-banner'),
  feedbackIcon: document.getElementById('feedback-icon'),
  feedbackTitle: document.getElementById('feedback-title'),
  feedbackText: document.getElementById('feedback-text'),
  feedbackHint: document.getElementById('feedback-hint'),

  testBtn: document.getElementById('test-btn'),
  resetBtn: document.getElementById('reset-btn'),
};

let currentSettings = { ...DEFAULT_SETTINGS };
let themePref = 'system';
let timers = {};
let toastTimer = null;

function scheduleValidation(key, fn) {
  if (timers[key]) clearTimeout(timers[key]);
  timers[key] = setTimeout(() => {
    delete timers[key];
    fn();
  }, 650);
}

function setFieldError(inputEl, errorEl, msg) {
  if (msg) {
    inputEl.setAttribute('aria-invalid', 'true');
    errorEl.textContent = msg;
    errorEl.classList.remove('hidden');
  } else {
    inputEl.removeAttribute('aria-invalid');
    errorEl.textContent = '';
    errorEl.classList.add('hidden');
  }
}

function flashToast(text) {
  els.immediateToast.textContent = text;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    els.immediateToast.textContent = '';
  }, 2200);
}

function showBanner(type, title, text, hint) {
  els.feedbackBanner.classList.remove('hidden', 'success', 'error', 'info');
  els.feedbackBanner.classList.add(type);
  els.feedbackBanner.setAttribute('role', type === 'error' ? 'alert' : 'status');
  els.feedbackIcon.textContent = type === 'success' ? '✓' : '!';
  els.feedbackTitle.textContent = title;
  els.feedbackText.textContent = text;
  if (hint) {
    els.feedbackHint.textContent = hint;
    els.feedbackHint.classList.remove('hidden');
  } else {
    els.feedbackHint.classList.add('hidden');
  }
}

function hideBanner() {
  els.feedbackBanner.classList.add('hidden');
}

function renderThemeControls(pref) {
  themePref = pref;
  const resolved = applyTheme(pref);
  els.darkSwitch.setAttribute('aria-checked', String(resolved === 'dark'));
  els.useSystemBtn.classList.toggle('hidden', pref === 'system');
  els.themeDesc.textContent =
    pref === 'system'
      ? `Following system preference (${resolved === 'dark' ? 'Dark' : 'Light'}).`
      : `Manual override active (${pref === 'dark' ? 'Dark' : 'Light'}).`;
}

function renderConditionalFields() {
  const format = els.uploadFormat.value;
  els.multipartRow.classList.toggle('hidden', format === 'raw-pdf');

  const mode = els.authMode.value;
  els.authHeaderWrap.classList.toggle('hidden', mode !== 'header');
  els.authTokenWrap.classList.toggle('hidden', mode === 'cookie' || mode === 'none');
  els.cookieInfoNote.classList.toggle('hidden', mode !== 'cookie');

  if (mode === 'bearer') {
    els.authTokenLabel.textContent = 'Bearer / session token';
    els.authToken.placeholder = 'Paste token from rmfakecloud';
  } else if (mode === 'basic') {
    els.authTokenLabel.textContent = 'Basic credentials (username:password)';
    els.authToken.placeholder = 'username:password';
  } else if (mode === 'header') {
    els.authTokenLabel.textContent = 'Header token value';
    els.authToken.placeholder = 'Paste header secret or token';
  }
}

function readDraftFromForm() {
  return {
    ...currentSettings,
    baseUrl: els.baseUrl.value.trim().replace(/\/+$/, ''),
    uploadPath: els.uploadPath.value.trim(),
    defaultFolder: normalizeFolderPath(els.defaultFolder.value),
    httpMethod: els.httpMethod.value === 'PUT' ? 'PUT' : 'POST',
    uploadFormat: els.uploadFormat.value === 'raw-pdf' ? 'raw-pdf' : 'multipart',
    fileFieldName: els.fileFieldName.value.trim() || 'file',
    folderFieldName: els.folderFieldName.value.trim() || 'parent',
    authMode: els.authMode.value,
    authHeaderName: els.authHeaderName.value.trim(),
    authToken: els.authToken.value.trim(),
    customHeaders: els.customHeaders.value,
  };
}

function populateForm(settings) {
  els.baseUrl.value = settings.baseUrl || '';
  els.uploadPath.value = settings.uploadPath || '/api/v1/upload';
  els.defaultFolder.value = settings.defaultFolder || '';
  els.httpMethod.value = settings.httpMethod || 'POST';
  els.uploadFormat.value = settings.uploadFormat || 'multipart';
  els.fileFieldName.value = settings.fileFieldName || 'file';
  els.folderFieldName.value = settings.folderFieldName || 'parent';
  els.authMode.value = settings.authMode || 'bearer';
  els.authHeaderName.value = settings.authHeaderName || 'X-Session-Token';
  els.authToken.value = settings.authToken || '';
  els.customHeaders.value = settings.customHeaders || '';
  els.rememberFolderSwitch.setAttribute('aria-checked', String(Boolean(settings.rememberLastFolder)));
  renderConditionalFields();
}

function validateAll(draft) {
  const baseUrlErr = validateBaseUrl(draft.baseUrl);
  const uploadPathErr = validateUploadPath(draft.uploadPath);
  const folderErr = validateFolderPath(draft.defaultFolder);
  const customHeadersErr = validateCustomHeaders(draft.customHeaders);
  const authErrs = validateAuthConfig(draft);

  setFieldError(els.baseUrl, els.baseUrlErr, baseUrlErr);
  setFieldError(els.uploadPath, els.uploadPathErr, uploadPathErr);
  setFieldError(els.defaultFolder, els.defaultFolderErr, folderErr);
  setFieldError(els.customHeaders, els.customHeadersErr, customHeadersErr);
  setFieldError(els.authHeaderName, els.authHeaderNameErr, authErrs.authHeaderName);
  setFieldError(els.authToken, els.authTokenErr, authErrs.authToken);

  return !(
    baseUrlErr ||
    uploadPathErr ||
    folderErr ||
    customHeadersErr ||
    authErrs.authHeaderName ||
    authErrs.authToken
  );
}

/* ---------------- Immediate-Effect Switches ---------------- */

els.darkSwitch.addEventListener('click', async () => {
  const isDark = document.documentElement.classList.contains('dark');
  const next = isDark ? 'light' : 'dark';
  await saveThemePreference(next);
  renderThemeControls(next);
  flashToast(`Theme set to ${next} mode.`);
});

els.useSystemBtn.addEventListener('click', async () => {
  await saveThemePreference('system');
  renderThemeControls('system');
  flashToast('Theme synced with system preference.');
});

els.rememberFolderSwitch.addEventListener('click', async () => {
  const nextVal = !currentSettings.rememberLastFolder;
  currentSettings = await saveSettings({ rememberLastFolder: nextVal });
  els.rememberFolderSwitch.setAttribute('aria-checked', String(nextVal));
  flashToast(
    nextVal
      ? 'Folder overrides will be remembered.'
      : 'Popup will start with your default folder.',
  );
});

/* ---------------- Field Validation (on blur + 650ms pause, clear on edit) ---------------- */

function bindValidatedInput(inputEl, errorEl, key, validator) {
  inputEl.addEventListener('input', () => {
    setFieldError(inputEl, errorEl, null);
    hideBanner();
    const val = inputEl.value;
    scheduleValidation(key, () => setFieldError(inputEl, errorEl, validator(val)));
  });
  inputEl.addEventListener('blur', () => {
    if (timers[key]) clearTimeout(timers[key]);
    setFieldError(inputEl, errorEl, validator(inputEl.value));
  });
}

bindValidatedInput(els.baseUrl, els.baseUrlErr, 'baseUrl', validateBaseUrl);
bindValidatedInput(els.uploadPath, els.uploadPathErr, 'uploadPath', validateUploadPath);
bindValidatedInput(els.defaultFolder, els.defaultFolderErr, 'defaultFolder', validateFolderPath);
bindValidatedInput(els.customHeaders, els.customHeadersErr, 'customHeaders', validateCustomHeaders);

els.authHeaderName.addEventListener('input', () => {
  setFieldError(els.authHeaderName, els.authHeaderNameErr, null);
  hideBanner();
  scheduleValidation('authHeaderName', () => {
    const res = validateAuthConfig(readDraftFromForm());
    setFieldError(els.authHeaderName, els.authHeaderNameErr, res.authHeaderName);
  });
});

els.authHeaderName.addEventListener('blur', () => {
  if (timers.authHeaderName) clearTimeout(timers.authHeaderName);
  const res = validateAuthConfig(readDraftFromForm());
  setFieldError(els.authHeaderName, els.authHeaderNameErr, res.authHeaderName);
});

els.authToken.addEventListener('input', () => {
  setFieldError(els.authToken, els.authTokenErr, null);
  hideBanner();
  scheduleValidation('authToken', () => {
    const res = validateAuthConfig(readDraftFromForm());
    setFieldError(els.authToken, els.authTokenErr, res.authToken);
  });
});

els.authToken.addEventListener('blur', () => {
  if (timers.authToken) clearTimeout(timers.authToken);
  const res = validateAuthConfig(readDraftFromForm());
  setFieldError(els.authToken, els.authTokenErr, res.authToken);
});

els.uploadFormat.addEventListener('change', () => {
  renderConditionalFields();
  hideBanner();
});

els.authMode.addEventListener('change', () => {
  setFieldError(els.authHeaderName, els.authHeaderNameErr, null);
  setFieldError(els.authToken, els.authTokenErr, null);
  renderConditionalFields();
  hideBanner();
});

els.toggleSecretBtn.addEventListener('click', () => {
  const hidden = els.authToken.type === 'password';
  els.authToken.type = hidden ? 'text' : 'password';
  els.toggleSecretBtn.textContent = hidden ? 'Hide' : 'Show';
});

/* ---------------- Form Actions ---------------- */

els.form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const draft = readDraftFromForm();
  if (!validateAll(draft)) {
    showBanner('error', 'Check highlighted fields', 'Fix validation errors before saving.');
    return;
  }

  currentSettings = await saveSettings(draft);
  populateForm(currentSettings);
  showBanner('success', 'Settings saved', 'Saved to chrome.storage.local.');
});

els.testBtn.addEventListener('click', async () => {
  const draft = readDraftFromForm();
  const baseErr = validateBaseUrl(draft.baseUrl);
  const headersErr = validateCustomHeaders(draft.customHeaders);
  const authErrs = validateAuthConfig(draft);
  setFieldError(els.baseUrl, els.baseUrlErr, baseErr);
  setFieldError(els.customHeaders, els.customHeadersErr, headersErr);
  setFieldError(els.authHeaderName, els.authHeaderNameErr, authErrs.authHeaderName);
  setFieldError(els.authToken, els.authTokenErr, authErrs.authToken);

  if (baseErr || headersErr || authErrs.authHeaderName || authErrs.authToken) return;

  els.testBtn.disabled = true;
  els.testBtn.textContent = 'Testing...';
  hideBanner();

  try {
    const res = await testRmfakecloudConnection(draft);
    showBanner(
      res.ok ? 'success' : 'error',
      res.ok ? 'Connection verified' : 'Connection test failed',
      res.message,
      res.actionHint,
    );
  } finally {
    els.testBtn.disabled = false;
    els.testBtn.textContent = 'Test Connection';
  }
});

els.resetBtn.addEventListener('click', () => {
  populateForm({
    ...DEFAULT_SETTINGS,
    rememberLastFolder: currentSettings.rememberLastFolder,
    lastUsedFolder: currentSettings.lastUsedFolder,
  });
  setFieldError(els.baseUrl, els.baseUrlErr, null);
  setFieldError(els.uploadPath, els.uploadPathErr, null);
  setFieldError(els.defaultFolder, els.defaultFolderErr, null);
  setFieldError(els.customHeaders, els.customHeadersErr, null);
  setFieldError(els.authHeaderName, els.authHeaderNameErr, null);
  setFieldError(els.authToken, els.authTokenErr, null);
  hideBanner();
});

/* ---------------- Init ---------------- */

async function init() {
  const [pref, settings] = await Promise.all([loadThemePreference(), loadSettings()]);
  renderThemeControls(pref);
  currentSettings = settings;
  populateForm(settings);

  if (window.matchMedia) {
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
      if (themePref === 'system') renderThemeControls('system');
    });
  }
}

init();
