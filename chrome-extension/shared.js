// Shared configuration, storage, validation, CDP print defaults, and upload client
// for the standalone Manifest V3 rmfakecloud PDF Pusher Chrome extension.

export const STORAGE_KEYS = {
  settings: 'rmfc_settings_v1',
  theme: 'rmfc_theme_v1',
  pushStatus: 'rmfc_push_status_v1',
};

export const DEFAULT_SETTINGS = {
  baseUrl: '',
  uploadPath: '/api/v1/upload',
  httpMethod: 'POST',
  uploadFormat: 'multipart', // 'multipart' | 'raw-pdf'
  fileFieldName: 'file',
  folderFieldName: 'parent',
  defaultFolder: '',
  authMode: 'bearer', // 'bearer' | 'cookie' | 'header' | 'basic' | 'none'
  authToken: '',
  authHeaderName: 'X-Session-Token',
  customHeaders: '',
  rememberLastFolder: true,
  lastUsedFolder: '',
};

export const DEFAULT_CAPTURE_OPTIONS = {
  declutter: false,
  mediaMode: 'default', // 'default' | 'print' | 'screen'
  paperFormat: 'a4', // 'a4' | 'letter' | 'remarkable'
  landscape: false,
  printBackground: true,
};

export const IDLE_PUSH_STATUS = {
  phase: 'idle',
  jobId: null,
  tabId: null,
  updatedAt: 0,
};

export const PAPER_DIMENSIONS_INCHES = {
  a4: { width: 8.27, height: 11.69, label: 'A4 (210 x 297 mm)' },
  letter: { width: 8.5, height: 11.0, label: 'US Letter (8.5 x 11 in)' },
  remarkable: { width: 6.18, height: 8.23, label: 'reMarkable (157 x 209 mm)' },
};

const RESTRICTED_PROTOCOLS = [
  'chrome:',
  'chrome-extension:',
  'edge:',
  'about:',
  'devtools:',
  'view-source:',
  'javascript:',
  'data:',
];

const RESTRICTED_HOSTS = ['chrome.google.com', 'chromewebstore.google.com'];

const STALE_ACTIVE_JOB_MS = 300_000;

/* ---------------- Storage Helpers ---------------- */

export async function loadSettings() {
  const result = await chrome.storage.local.get(STORAGE_KEYS.settings);
  const saved = result[STORAGE_KEYS.settings] || {};
  return { ...DEFAULT_SETTINGS, ...saved };
}

export async function saveSettings(partial) {
  const current = await loadSettings();
  const next = { ...current, ...partial };
  await chrome.storage.local.set({ [STORAGE_KEYS.settings]: next });
  return next;
}

export async function loadThemePreference() {
  try {
    const result = await chrome.storage.local.get(STORAGE_KEYS.theme);
    const val = result[STORAGE_KEYS.theme];
    if (val === 'light' || val === 'dark' || val === 'system') {
      try {
        localStorage.setItem(STORAGE_KEYS.theme, val);
      } catch {}
      return val;
    }
  } catch {}
  try {
    const local = localStorage.getItem(STORAGE_KEYS.theme);
    if (local === 'light' || local === 'dark' || local === 'system') return local;
  } catch {}
  return 'system';
}

export async function saveThemePreference(theme) {
  try {
    localStorage.setItem(STORAGE_KEYS.theme, theme);
  } catch {}
  await chrome.storage.local.set({ [STORAGE_KEYS.theme]: theme });
}

export function resolveTheme(pref) {
  if (pref === 'dark' || pref === 'light') return pref;
  if (typeof window !== 'undefined' && window.matchMedia) {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return 'light';
}

export function applyTheme(pref) {
  const resolved = resolveTheme(pref);
  if (typeof document !== 'undefined') {
    document.documentElement.classList.toggle('dark', resolved === 'dark');
  }
  return resolved;
}

export async function loadPushStatus() {
  const result = await chrome.storage.local.get(STORAGE_KEYS.pushStatus);
  const status = result[STORAGE_KEYS.pushStatus];
  if (!status) return { ...IDLE_PUSH_STATUS };

  const inFlight = status.phase === 'capturing' || status.phase === 'uploading';
  if (inFlight && Date.now() - (status.updatedAt || 0) > STALE_ACTIVE_JOB_MS) {
    const reset = { ...IDLE_PUSH_STATUS, updatedAt: Date.now() };
    await savePushStatus(reset);
    return reset;
  }
  return status;
}

export async function savePushStatus(status) {
  await chrome.storage.local.set({ [STORAGE_KEYS.pushStatus]: status });
}

export async function clearPushStatus() {
  const reset = { ...IDLE_PUSH_STATUS, updatedAt: Date.now() };
  await savePushStatus(reset);
  return reset;
}

/* ---------------- Sanitization & Validation ---------------- */

export function sanitizePdfFilename(rawTitle) {
  const withoutExt = String(rawTitle || '').trim().replace(/\.pdf$/i, '');
  const cleaned = withoutExt
    .replace(/[<>:"/\\|?*\u0000-\u001F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+|\.+$/g, '')
    .slice(0, 110)
    .trim();

  const base = cleaned.length > 0 ? cleaned : 'webpage';
  return `${base}.pdf`;
}

export function normalizeFolderPath(rawFolder) {
  const trimmed = String(rawFolder || '').trim();
  if (!trimmed || trimmed === '/') return '';
  const collapsed = trimmed.replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/\/+$/, '');
  return collapsed.startsWith('/') ? collapsed : `/${collapsed}`;
}

export function validateBaseUrl(value) {
  const trimmed = String(value || '').trim();
  if (!trimmed) {
    return 'Enter your rmfakecloud server URL (for example, https://cloud.example.com).';
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return 'Server URL must start with https:// or http://.';
    }
    if (!parsed.hostname) {
      return 'Server URL must include a valid hostname.';
    }
    return null;
  } catch {
    return 'Enter a valid URL including protocol (https:// or http://).';
  }
}

export function validateUploadPath(value) {
  const trimmed = String(value || '').trim();
  if (!trimmed) {
    return 'Specify an upload endpoint path (for example, /api/v1/upload).';
  }
  if (!trimmed.startsWith('/')) {
    return 'Upload path must start with a forward slash (/).';
  }
  if (/\s/.test(trimmed)) {
    return 'Upload path cannot contain spaces.';
  }
  return null;
}

export function validateFilename(value) {
  const trimmed = String(value || '').trim();
  if (!trimmed) {
    return 'Enter a filename for the PDF document.';
  }
  if (trimmed.includes('..') || /[/\\]/.test(trimmed)) {
    return 'Filename cannot include folder separators or "..". Use the folder field instead.';
  }
  if (/[<>:"|?*\u0000-\u001F]/.test(trimmed)) {
    return 'Remove invalid characters: < > : " | ? *';
  }
  const base = trimmed.replace(/\.pdf$/i, '').trim();
  if (!base) {
    return 'Filename needs at least one character before .pdf.';
  }
  return null;
}

export function validateFolderPath(value) {
  const trimmed = String(value || '').trim();
  if (!trimmed) return null;
  if (trimmed.includes('..')) {
    return 'Folder path cannot contain "..".';
  }
  if (/[<>:"|?*\u0000-\u001F]/.test(trimmed)) {
    return 'Folder path contains unsupported characters.';
  }
  return null;
}

export function validateCustomHeaders(raw) {
  const lines = String(raw || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  for (const line of lines) {
    const idx = line.indexOf(':');
    if (idx <= 0) {
      return `Invalid header line "${line}". Use "Header-Name: value" format.`;
    }
    const name = line.slice(0, idx).trim();
    if (!/^[A-Za-z0-9-]+$/.test(name)) {
      return `Header name "${name}" can only contain letters, numbers, and hyphens.`;
    }
  }
  return null;
}

export function parseCustomHeaders(raw) {
  const out = {};
  const lines = String(raw || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  for (const line of lines) {
    const idx = line.indexOf(':');
    if (idx > 0) {
      const name = line.slice(0, idx).trim();
      const val = line.slice(idx + 1).trim();
      if (name && val) out[name] = val;
    }
  }
  return out;
}

export function validateAuthConfig(settings) {
  let authToken = null;
  let authHeaderName = null;

  if (settings.authMode === 'bearer') {
    if (!String(settings.authToken || '').trim()) {
      authToken = 'Enter a Bearer token or switch authentication to Cookie or None.';
    }
  } else if (settings.authMode === 'header') {
    const hName = String(settings.authHeaderName || '').trim();
    if (!hName) {
      authHeaderName = 'Enter the HTTP header name expected by your rmfakecloud fork.';
    } else if (!/^[A-Za-z0-9-]+$/.test(hName)) {
      authHeaderName = 'Header name can only contain letters, numbers, and hyphens.';
    }
    if (!String(settings.authToken || '').trim()) {
      authToken = 'Enter the header token value.';
    }
  } else if (settings.authMode === 'basic') {
    const tok = String(settings.authToken || '').trim();
    if (!tok) {
      authToken = 'Enter credentials in username:password format.';
    } else if (!tok.includes(':')) {
      authToken = 'Basic credentials must use username:password format.';
    }
  }

  return { authToken, authHeaderName };
}

export function isCapturableUrl(url) {
  if (!url) {
    return { ok: false, reason: 'No active webpage URL found in this tab.' };
  }
  try {
    const parsed = new URL(url);
    if (RESTRICTED_PROTOCOLS.includes(parsed.protocol)) {
      return {
        ok: false,
        reason: `Chrome restricts debugger access on ${parsed.protocol} pages. Switch to an http:// or https:// webpage.`,
      };
    }
    if (RESTRICTED_HOSTS.includes(parsed.hostname)) {
      return {
        ok: false,
        reason: 'Chrome blocks PDF capture on Chrome Web Store pages. Open another webpage to capture.',
      };
    }
    return { ok: true };
  } catch {
    return { ok: false, reason: 'Active tab does not contain a valid webpage URL.' };
  }
}

/* ---------------- CDP Print & Upload Helpers ---------------- */

export function getPrintableDimensions(options = {}) {
  const paperFormat = options.paperFormat || 'a4';
  const dims = PAPER_DIMENSIONS_INCHES[paperFormat] || PAPER_DIMENSIONS_INCHES.a4;
  const landscape = Boolean(options.landscape);
  const margin = paperFormat === 'remarkable' ? 0.3 : 0.4;
  const sheetWidth = landscape ? dims.height : dims.width;
  const sheetHeight = landscape ? dims.width : dims.height;
  const printableWidthPx = Math.max(200, Math.round((sheetWidth - margin * 2) * 96));
  const printableHeightPx = Math.max(200, Math.round((sheetHeight - margin * 2) * 96));

  return {
    paperWidth: dims.width,
    paperHeight: dims.height,
    landscape,
    margin,
    printableWidthPx,
    printableHeightPx,
  };
}

/**
 * Computes the optimal CDP Page.printToPDF scale factor and horizontal centering
 * offset so the measured full-page content fits cleanly inside the printable area
 * without being clipped or shifted to one side.
 */
export function computeCenteredPrintLayout(bounds, printableWidthPx) {
  const targetWidth = Math.max(200, Math.round(Number(printableWidthPx) || 717));
  const hasMeasured = Boolean(bounds && bounds.hasMeasuredContent);

  let minLeft = Number(bounds && bounds.minLeft);
  let maxRight = Number(bounds && bounds.maxRight);
  const scrollWidth = Math.max(0, Number(bounds && bounds.scrollWidth) || 0);

  if (!hasMeasured || !Number.isFinite(minLeft) || !Number.isFinite(maxRight) || maxRight <= minLeft) {
    minLeft = 0;
    maxRight = scrollWidth > 0 ? scrollWidth : targetWidth;
  }

  const contentWidth = Math.max(1, maxRight - minLeft);
  let scale = 1;
  if (contentWidth > targetWidth) {
    const rawScale = (targetWidth - 4) / contentWidth;
    scale = Math.max(0.25, Math.min(1, Math.floor(rawScale * 1000) / 1000));
  }

  const effectiveLayoutWidth = Math.max(targetWidth, Math.floor(targetWidth / scale));
  const targetLeft = Math.max(0, (effectiveLayoutWidth - contentWidth) / 2);
  const rawShiftX = Math.round(targetLeft - minLeft);
  const shiftX = Math.abs(rawShiftX) >= 4 ? rawShiftX : 0;

  return {
    scale,
    effectiveLayoutWidth,
    shiftX,
    contentWidth: Math.round(contentWidth),
  };
}

export function buildPrintToPdfParams(options = {}) {
  const { paperWidth, paperHeight, landscape, margin } = getPrintableDimensions(options);
  const rawScale =
    typeof options.scale === 'number' && Number.isFinite(options.scale) ? options.scale : 1;
  const scale = Math.max(0.25, Math.min(2, rawScale));

  return {
    landscape,
    displayHeaderFooter: false,
    printBackground: options.printBackground !== false,
    scale,
    paperWidth,
    paperHeight,
    marginTop: margin,
    marginBottom: margin,
    marginLeft: margin,
    marginRight: margin,
    pageRanges: '',
    preferCSSPageSize: false,
    transferMode: options.transferMode || 'ReturnAsStream',
  };
}

export function base64ToUint8Array(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function concatUint8Arrays(chunks) {
  let total = 0;
  for (const chunk of chunks) {
    total += chunk.byteLength;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

export function buildEndpointUrl(baseUrl, uploadPath) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  const path = String(uploadPath || '').trim();
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  return `${base}${normalizedPath}`;
}

export function buildAuthHeaders(settings) {
  const headers = parseCustomHeaders(settings.customHeaders || '');
  const token = String(settings.authToken || '').trim();

  if (settings.authMode === 'bearer' && token) {
    headers['Authorization'] = token.toLowerCase().startsWith('bearer ')
      ? token
      : `Bearer ${token}`;
  } else if (settings.authMode === 'header' && token && String(settings.authHeaderName || '').trim()) {
    headers[String(settings.authHeaderName).trim()] = token;
  } else if (settings.authMode === 'basic' && token) {
    headers['Authorization'] = `Basic ${btoa(token)}`;
  }

  return headers;
}

export function mapHttpError(status, responseText, endpointUrl) {
  const snippet = String(responseText || '').trim().slice(0, 140);

  if (status === 401) {
    return {
      message: `Authentication rejected (HTTP 401)${snippet ? `: ${snippet}` : ''}`,
      actionHint:
        'Open Settings to refresh your Bearer token, Basic credentials, or sign in to rmfakecloud if using session cookies.',
    };
  }
  if (status === 403) {
    return {
      message: `Upload forbidden (HTTP 403)${snippet ? `: ${snippet}` : ''}`,
      actionHint:
        'Verify your account permissions and confirm the target folder is writable on your rmfakecloud fork.',
    };
  }
  if (status === 404 || status === 405) {
    return {
      message: `Upload endpoint not found (HTTP ${status}) at ${endpointUrl}`,
      actionHint:
        'Confirm your Base URL, HTTP Method, and Upload Endpoint Path in Settings match your rmfakecloud fork.',
    };
  }
  if (status === 413) {
    return {
      message: 'PDF exceeds server upload size limit (HTTP 413).',
      actionHint:
        'Try enabling Declutter or turning off background graphics in Capture options, or raise client_max_body_size on your reverse proxy.',
    };
  }
  if (status === 422 || status === 400) {
    return {
      message: `Server rejected upload payload (HTTP ${status})${snippet ? `: ${snippet}` : ''}`,
      actionHint:
        'Check Upload Body Format (multipart vs raw PDF), field names, filename, and folder path in Settings.',
    };
  }
  if (status >= 500) {
    return {
      message: `rmfakecloud server error (HTTP ${status})${snippet ? `: ${snippet}` : ''}`,
      actionHint: 'Check your rmfakecloud server logs and retry once the service is healthy.',
    };
  }
  return {
    message: `Unexpected server response (HTTP ${status})${snippet ? `: ${snippet}` : ''}`,
    actionHint: 'Inspect server logs or verify the configured upload endpoint in Settings.',
  };
}

export async function uploadPdfToRmfakecloud({
  settings,
  pdfBytes,
  filename,
  folder,
  timeoutMs = 120_000,
}) {
  const endpointUrl = buildEndpointUrl(settings.baseUrl, settings.uploadPath);
  const safeName = filename.toLowerCase().endsWith('.pdf') ? filename : `${filename}.pdf`;
  const normalizedFolder = normalizeFolderPath(folder);

  const blob = new Blob([pdfBytes], { type: 'application/pdf' });
  const headers = buildAuthHeaders(settings);
  if (normalizedFolder) {
    headers['X-RMFC-Folder'] = normalizedFolder;
  }

  let body;
  if (settings.uploadFormat === 'raw-pdf') {
    headers['Content-Type'] = 'application/pdf';
    headers['X-Filename'] = safeName;
    body = blob;
  } else {
    const formData = new FormData();
    const fileField = String(settings.fileFieldName || 'file').trim() || 'file';
    const folderField = String(settings.folderFieldName || 'parent').trim() || 'parent';
    formData.append(fileField, blob, safeName);
    formData.append('filename', safeName);
    if (normalizedFolder) {
      formData.append(folderField, normalizedFolder);
      if (folderField !== 'folder') {
        formData.append('folder', normalizedFolder);
      }
    }
    body = formData;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(endpointUrl, {
      method: settings.httpMethod === 'PUT' ? 'PUT' : 'POST',
      headers,
      body,
      credentials: settings.authMode === 'cookie' ? 'include' : 'same-origin',
      signal: controller.signal,
    });

    if (!response.ok) {
      let bodyText = '';
      try {
        bodyText = await response.text();
      } catch {}
      const mapped = mapHttpError(response.status, bodyText, endpointUrl);
      return {
        ok: false,
        httpStatus: response.status,
        sizeBytes: pdfBytes.byteLength,
        message: mapped.message,
        actionHint: mapped.actionHint,
      };
    }

    return {
      ok: true,
      httpStatus: response.status,
      sizeBytes: pdfBytes.byteLength,
      message: `Uploaded ${safeName}${normalizedFolder ? ` to ${normalizedFolder}` : ''}`,
    };
  } catch (err) {
    if (err && err.name === 'AbortError') {
      return {
        ok: false,
        sizeBytes: pdfBytes.byteLength,
        message: 'Upload timed out before rmfakecloud responded.',
        actionHint: 'Check your network connection and confirm the server is reachable.',
      };
    }
    const detail = err instanceof Error ? err.message : 'Network request failed';
    return {
      ok: false,
      sizeBytes: pdfBytes.byteLength,
      message: `Could not reach rmfakecloud server (${detail}).`,
      actionHint:
        'Check the Base URL, TLS certificate, VPN/local network access, and host permissions.',
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function testRmfakecloudConnection(settings) {
  const urlErr = validateBaseUrl(settings.baseUrl);
  if (urlErr) return { ok: false, message: urlErr };

  const targetUrl = String(settings.baseUrl).trim().replace(/\/+$/, '') + '/';
  const headers = {
    ...buildAuthHeaders(settings),
    'X-RMFC-Connection-Test': '1',
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);

  try {
    const response = await fetch(targetUrl, {
      method: 'GET',
      headers,
      credentials: settings.authMode === 'cookie' ? 'include' : 'same-origin',
      signal: controller.signal,
    });

    if (response.ok) {
      return {
        ok: true,
        httpStatus: response.status,
        message: `Connected to ${String(settings.baseUrl).trim()} (HTTP ${response.status}).`,
      };
    }

    const mapped = mapHttpError(response.status, '', targetUrl);
    return {
      ok: false,
      httpStatus: response.status,
      message: mapped.message,
      actionHint: mapped.actionHint,
    };
  } catch (err) {
    if (err && err.name === 'AbortError') {
      return {
        ok: false,
        message: 'Connection test timed out after 10 seconds.',
        actionHint: 'Confirm the server is online and reachable from this browser.',
      };
    }
    const detail = err instanceof Error ? err.message : 'Network error';
    return {
      ok: false,
      message: `Unable to reach server (${detail}).`,
      actionHint: 'Verify the URL, self-signed TLS certificate trust, and network access.',
    };
  } finally {
    clearTimeout(timer);
  }
}

export function formatByteSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
