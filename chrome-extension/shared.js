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
  paperFormat: 'remarkable-paper-pro', // 'remarkable-paper-pro' | 'a4' | 'letter'
  landscape: false,
  printBackground: true,
  maxPages: null,
  ignoreInfiniteScrollWarning: false,
};

export const IDLE_PUSH_STATUS = {
  phase: 'idle',
  jobId: null,
  tabId: null,
  updatedAt: 0,
};

export const PAPER_DIMENSIONS_INCHES = {
  'remarkable-paper-pro': {
    width: 7.08,
    height: 9.45,
    margin: 0.3,
    label: 'reMarkable Paper Pro (180 x 240 mm)',
  },
  a4: { width: 8.27, height: 11.69, margin: 0.4, label: 'A4 (210 x 297 mm)' },
  letter: { width: 8.5, height: 11.0, margin: 0.4, label: 'US Letter (8.5 x 11 in)' },
  remarkable: {
    width: 7.08,
    height: 9.45,
    margin: 0.3,
    label: 'reMarkable Paper Pro (180 x 240 mm)',
  },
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
    if (
      parsed.protocol === 'chrome-extension:' &&
      parsed.hostname === CHROME_PDF_VIEWER_EXTENSION_ID
    ) {
      return { ok: true };
    }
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

/* ---------------- Direct PDF Detection & Infinite-Scroll Probe ---------------- */

export function isValidPdfBytes(bytes) {
  if (!bytes || bytes.byteLength < 5) return false;
  const maxOffset = Math.min(bytes.byteLength - 5, 1024);
  for (let i = 0; i <= maxOffset; i += 1) {
    if (
      bytes[i] === 0x25 &&
      bytes[i + 1] === 0x50 &&
      bytes[i + 2] === 0x44 &&
      bytes[i + 3] === 0x46 &&
      bytes[i + 4] === 0x2d
    ) {
      return true;
    }
  }
  return false;
}

export const CHROME_PDF_VIEWER_EXTENSION_ID = 'mhjfbmdgcfjbbpaeojofohoefgiehjai';

export function detectPdfUrlCandidate(pageUrl, domHint = null) {
  const isHttpUrl = (candidate) => {
    try {
      const parsed = new URL(candidate);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
      return false;
    }
  };

  const trimmed = String(pageUrl || '').trim();
  const contentTypeIsPdf = Boolean(
    domHint &&
      domHint.contentType &&
      domHint.contentType.toLowerCase().includes('application/pdf'),
  );
  const viewerHint = Boolean(domHint && domHint.isPdfViewer);

  if (trimmed) {
    try {
      const parsed = new URL(trimmed);

      // Chrome's built-in PDFium viewer URL: chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/...
      if (
        parsed.protocol === 'chrome-extension:' &&
        parsed.hostname === CHROME_PDF_VIEWER_EXTENSION_ID
      ) {
        const inner =
          parsed.searchParams.get('src') ||
          parsed.searchParams.get('file') ||
          parsed.searchParams.get('url') ||
          (domHint && domHint.embeddedPdfUrl) ||
          '';
        const resolved = isHttpUrl(inner) ? inner : undefined;
        return {
          isPdf: true,
          isConfirmedPdfTab: true,
          pdfUrl: resolved,
          source: 'pdf-viewer',
        };
      }

      // Embedded viewer URLs like /pdfjs/web/viewer.html?file=https://.../doc.pdf
      for (const param of ['file', 'src', 'url', 'pdf']) {
        const val = parsed.searchParams.get(param);
        if (val && isHttpUrl(val)) {
          const inner = new URL(val);
          if (
            /\.pdf$/i.test(inner.pathname) ||
            /\.pdf[/?#]/i.test(inner.pathname) ||
            /pdf/i.test(parsed.pathname) ||
            /viewer/i.test(parsed.pathname)
          ) {
            return {
              isPdf: true,
              isConfirmedPdfTab: true,
              pdfUrl: inner.toString(),
              source: 'viewer-param',
            };
          }
        }
      }

      if (isHttpUrl(trimmed)) {
        const pathname = parsed.pathname.toLowerCase();
        const search = parsed.search.toLowerCase();
        const looksLikePdfUrl =
          pathname.endsWith('.pdf') ||
          /\.pdf[/?#]/i.test(pathname) ||
          /(?:^|[&?])(?:format|type|ext|mime)=pdf(?:&|$)/i.test(search) ||
          /response-content-type=application%2fpdf/i.test(search) ||
          /response-content-disposition=[^&]*\.pdf/i.test(search) ||
          /filename(?:%3d|=)[^&]*\.pdf/i.test(search);

        if (contentTypeIsPdf) {
          return {
            isPdf: true,
            isConfirmedPdfTab: true,
            pdfUrl: trimmed,
            source: 'content-type',
          };
        }

        if (viewerHint) {
          const candidateUrl =
            domHint && domHint.embeddedPdfUrl && isHttpUrl(domHint.embeddedPdfUrl)
              ? domHint.embeddedPdfUrl
              : trimmed;
          return {
            isPdf: true,
            isConfirmedPdfTab: true,
            pdfUrl: candidateUrl,
            source: 'pdf-viewer',
          };
        }

        if (looksLikePdfUrl) {
          return {
            isPdf: true,
            isConfirmedPdfTab: true,
            pdfUrl: trimmed,
            source: 'url',
          };
        }
      }
    } catch {}
  }

  if (contentTypeIsPdf && isHttpUrl(trimmed)) {
    return {
      isPdf: true,
      isConfirmedPdfTab: true,
      pdfUrl: trimmed,
      source: 'content-type',
    };
  }

  if (viewerHint) {
    const candidateUrl =
      domHint && domHint.embeddedPdfUrl && isHttpUrl(domHint.embeddedPdfUrl)
        ? domHint.embeddedPdfUrl
        : isHttpUrl(trimmed)
          ? trimmed
          : undefined;
    return {
      isPdf: true,
      isConfirmedPdfTab: true,
      pdfUrl: candidateUrl,
      source: 'pdf-viewer',
    };
  }

  if (domHint && domHint.embeddedPdfUrl && isHttpUrl(domHint.embeddedPdfUrl)) {
    return {
      isPdf: true,
      isConfirmedPdfTab: false,
      pdfUrl: domHint.embeddedPdfUrl,
      source: 'embedded-dom',
    };
  }

  return { isPdf: false, isConfirmedPdfTab: false, source: 'none' };
}

export async function tryFetchDirectPdf(pdfUrl, options = {}) {
  const timeoutMs =
    typeof options === 'number'
      ? options
      : typeof options.timeoutMs === 'number'
        ? options.timeoutMs
        : 20_000;
  const cacheMode =
    typeof options === 'object' && options && options.cache ? options.cache : 'force-cache';
  const referrer =
    typeof options === 'object' && options && typeof options.referrer === 'string'
      ? options.referrer
      : '';

  let parsed;
  try {
    parsed = new URL(pdfUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, reason: 'Unsupported protocol for direct PDF fetch.' };
    }
  } catch {
    return { ok: false, reason: 'Invalid PDF URL.' };
  }

  let safeReferrer = '';
  if (referrer) {
    try {
      const refParsed = new URL(referrer);
      if (refParsed.protocol === 'http:' || refParsed.protocol === 'https:') {
        safeReferrer = refParsed.toString();
      }
    } catch {}
  }

  const attempt = async (credentials) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const init = {
        method: 'GET',
        credentials,
        cache: cacheMode,
        headers: { Accept: 'application/pdf, application/octet-stream;q=0.9, */*;q=0.1' },
        signal: controller.signal,
      };
      if (safeReferrer) {
        init.referrer = safeReferrer;
      }

      const response = await fetch(parsed.toString(), init);
      const contentType = response.headers.get('content-type') || '';
      if (!response.ok) {
        return {
          ok: false,
          httpStatus: response.status,
          contentType,
          reason: `Source server returned HTTP ${response.status}`,
        };
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (!isValidPdfBytes(bytes)) {
        return {
          ok: false,
          httpStatus: response.status,
          contentType,
          reason: contentType
            ? `Direct response returned ${contentType} instead of PDF bytes`
            : 'Direct response did not contain valid PDF bytes',
        };
      }
      return { ok: true, pdfBytes: bytes, httpStatus: response.status, contentType };
    } catch (err) {
      if (err && err.name === 'AbortError') {
        return { ok: false, reason: 'Direct PDF download timed out' };
      }
      return {
        ok: false,
        reason: err instanceof Error ? err.message : 'Blocked by CORS or network error',
      };
    } finally {
      clearTimeout(timer);
    }
  };

  const withCreds = await attempt('include');
  if (withCreds.ok) return withCreds;

  if (!withCreds.httpStatus) {
    const withoutCreds = await attempt('omit');
    if (withoutCreds.ok) return withoutCreds;
  }

  return withCreds;
}

export function evaluateInfiniteScrollProbe(heightSamples, printableHeightPx) {
  const pagePx = Math.max(400, Math.round(Number(printableHeightPx) || 850));
  const clean = (Array.isArray(heightSamples) ? heightSamples : [])
    .map((h) => Math.max(0, Math.round(Number(h) || 0)))
    .filter((h) => h > 0);

  if (clean.length === 0) {
    return {
      detected: false,
      growthEvents: 0,
      initialHeightPx: 0,
      finalHeightPx: 0,
      estimatedPages: 1,
    };
  }

  const initialHeightPx = clean[0];
  let runningMax = clean[0];
  let growthEvents = 0;

  for (let i = 1; i < clean.length; i += 1) {
    if (clean[i] - runningMax >= 300) {
      growthEvents += 1;
      runningMax = clean[i];
    } else if (clean[i] > runningMax) {
      runningMax = clean[i];
    }
  }

  const totalGrowthPx = runningMax - initialHeightPx;
  const growthRatio = initialHeightPx > 0 ? runningMax / initialHeightPx : 1;
  const detected =
    growthEvents >= 2 && (growthRatio >= 1.35 || totalGrowthPx >= 1800);

  return {
    detected,
    growthEvents,
    initialHeightPx,
    finalHeightPx: runningMax,
    estimatedPages: Math.max(1, Math.ceil(runningMax / pagePx)),
  };
}

/* ---------------- CDP Print & Upload Helpers ---------------- */

export function getPrintableDimensions(options = {}) {
  const paperFormat = options.paperFormat || 'remarkable-paper-pro';
  const dims =
    PAPER_DIMENSIONS_INCHES[paperFormat] || PAPER_DIMENSIONS_INCHES['remarkable-paper-pro'];
  const landscape = Boolean(options.landscape);
  const margin = typeof dims.margin === 'number' ? dims.margin : 0.4;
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
  const targetWidth = Math.max(200, Math.round(Number(printableWidthPx) || 622));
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
  const maxPages =
    typeof options.maxPages === 'number' && Number.isFinite(options.maxPages) && options.maxPages >= 1
      ? Math.min(500, Math.floor(options.maxPages))
      : null;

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
    pageRanges: maxPages ? `1-${maxPages}` : '',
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
