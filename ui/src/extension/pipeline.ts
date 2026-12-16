import {
  normalizeBaseUrl,
  normalizeFolderPath,
  normalizeTagList,
  normalizeUploadPath,
  sanitizeHeaderName,
  sanitizePdfFilename,
} from "./storage";
import type {
  CaptureOptions,
  ConnectionTestResult,
  ExtensionSettings,
  ForkUploadAdaptation,
  InfiniteScrollReport,
  PaperFormat,
  UploadErrorDiagnostic,
  UploadPdfOptions,
  UploadPdfResult,
} from "./types";

export const CONNECTION_TEST_TIMEOUT_MS = 10_000;
export const UPLOAD_TIMEOUT_MS = 120_000;
export const DIRECT_PDF_TIMEOUT_MS = 20_000;

export interface PaperFormatSpec {
  id: PaperFormat;
  width: number;
  height: number;
  margin: number;
  label: string;
  shortLabel: string;
}

export const PAPER_FORMAT_SPECS: Record<PaperFormat, PaperFormatSpec> = {
  "remarkable-paper-pro": {
    id: "remarkable-paper-pro",
    width: 7.08,
    height: 9.45,
    margin: 0.3,
    label: "reMarkable Paper Pro (180 × 240 mm)",
    shortLabel: "Paper Pro",
  },
  a4: {
    id: "a4",
    width: 8.27,
    height: 11.69,
    margin: 0.4,
    label: "A4 (210 × 297 mm)",
    shortLabel: "A4",
  },
  letter: {
    id: "letter",
    width: 8.5,
    height: 11.0,
    margin: 0.4,
    label: "US Letter (8.5 × 11 in)",
    shortLabel: "US Letter",
  },
};

export interface PrintableFormatMetrics {
  paperFormat: PaperFormat;
  paperWidth: number;
  paperHeight: number;
  landscape: boolean;
  margin: number;
  printableWidthPx: number;
  printableHeightPx: number;
}

export function getPrintableFormatMetrics(
  paperFormat: PaperFormat = "remarkable-paper-pro",
  landscape = false
): PrintableFormatMetrics {
  const spec =
    PAPER_FORMAT_SPECS[paperFormat] || PAPER_FORMAT_SPECS["remarkable-paper-pro"];
  const sheetWidth = landscape ? spec.height : spec.width;
  const sheetHeight = landscape ? spec.width : spec.height;
  return {
    paperFormat: spec.id,
    paperWidth: spec.width,
    paperHeight: spec.height,
    landscape,
    margin: spec.margin,
    printableWidthPx: Math.max(200, Math.round((sheetWidth - spec.margin * 2) * 96)),
    printableHeightPx: Math.max(200, Math.round((sheetHeight - spec.margin * 2) * 96)),
  };
}

export interface ContentBoundsInput {
  hasMeasuredContent: boolean;
  minLeft: number;
  maxRight: number;
  scrollWidth: number;
}

export interface CenteredPrintLayout {
  scale: number;
  effectiveLayoutWidth: number;
  shiftX: number;
  contentWidth: number;
}

/**
 * Fits horizontal layout width cleanly into the chosen target format without
 * clipping or off-side shifting, while allowing unlimited vertical pagination.
 */
export function computeCenteredPrintLayout(
  bounds: ContentBoundsInput | null | undefined,
  printableWidthPx: number
): CenteredPrintLayout {
  const targetWidth = Math.max(200, Math.round(Number(printableWidthPx) || 622));
  const hasMeasured = Boolean(bounds?.hasMeasuredContent);

  let minLeft = Number(bounds?.minLeft);
  let maxRight = Number(bounds?.maxRight);
  const scrollWidth = Math.max(0, Number(bounds?.scrollWidth) || 0);

  if (
    !hasMeasured ||
    !Number.isFinite(minLeft) ||
    !Number.isFinite(maxRight) ||
    maxRight <= minLeft
  ) {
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

export function buildCdpPrintParams(
  options: Partial<CaptureOptions> & {
    scale?: number;
    transferMode?: "ReturnAsStream" | "ReturnAsBase64";
  } = {}
): Record<string, unknown> {
  const metrics = getPrintableFormatMetrics(
    options.paperFormat || "remarkable-paper-pro",
    Boolean(options.landscape)
  );
  const rawScale =
    typeof options.scale === "number" && Number.isFinite(options.scale)
      ? options.scale
      : 1;
  const scale = Math.max(0.25, Math.min(2, rawScale));
  const maxPages =
    typeof options.maxPages === "number" &&
    Number.isFinite(options.maxPages) &&
    options.maxPages >= 1
      ? Math.min(500, Math.floor(options.maxPages))
      : null;

  return {
    landscape: metrics.landscape,
    displayHeaderFooter: false,
    printBackground: options.printBackground !== false,
    scale,
    paperWidth: metrics.paperWidth,
    paperHeight: metrics.paperHeight,
    marginTop: metrics.margin,
    marginBottom: metrics.margin,
    marginLeft: metrics.margin,
    marginRight: metrics.margin,
    pageRanges: maxPages ? `1-${maxPages}` : "",
    preferCSSPageSize: false,
    transferMode: options.transferMode || "ReturnAsStream",
  };
}

export function isValidPdfBytes(bytes: Uint8Array): boolean {
  if (!bytes || bytes.byteLength < 5) return false;
  const limit = Math.min(bytes.byteLength - 4, 1024);
  for (let i = 0; i <= limit; i += 1) {
    if (
      bytes[i] === 0x25 && // %
      bytes[i + 1] === 0x50 && // P
      bytes[i + 2] === 0x44 && // D
      bytes[i + 3] === 0x46 && // F
      bytes[i + 4] === 0x2d // -
    ) {
      return true;
    }
  }
  return false;
}

export const CHROME_PDF_VIEWER_EXTENSION_ID = "mhjfbmdgcfjbbpaeojofohoefgiehjai";

export interface PdfCandidateDetection {
  isPdf: boolean;
  isConfirmedPdfTab: boolean;
  pdfUrl: string | null;
  source:
    | "content-type"
    | "pdf-viewer"
    | "viewer-param"
    | "url"
    | "embedded-dom"
    | "none";
  reason: string;
}

function parseSafeHttpUrl(raw: string): URL | null {
  try {
    const u = new URL(raw);
    if (u.protocol === "http:" || u.protocol === "https:") return u;
  } catch {
    // invalid URL
  }
  return null;
}

function isChromePdfViewerUrl(raw: string): boolean {
  return String(raw || "")
    .toLowerCase()
    .includes(`chrome-extension://${CHROME_PDF_VIEWER_EXTENSION_ID}`);
}

/**
 * Detects whether the active tab URL or embedded viewer points to a PDF binary
 * (including signed/query PDF URLs like ScienceDirect S3 links, Chrome's built-in
 * PDFium viewer, PDF.js wrappers, and embedded <embed>/<object>/<iframe> elements).
 *
 * Sets `isConfirmedPdfTab: true` whenever the active tab itself is a PDF document
 * or Chrome PDFium viewer shell — in those cases `Page.printToPDF` must NEVER be
 * used as a fallback because it only renders the viewer toolbar + black box.
 */
export function detectPdfUrlCandidate(
  pageUrl: string,
  domHint?: {
    contentType?: string;
    embeddedPdfUrl?: string;
    isPdfViewer?: boolean;
  }
): PdfCandidateDetection {
  const trimmed = String(pageUrl || "").trim();
  const contentTypeLower = String(domHint?.contentType || "").toLowerCase();
  const isAppPdfContentType = contentTypeLower.includes("application/pdf");
  const isHtmlContentType =
    contentTypeLower.includes("text/html") ||
    contentTypeLower.includes("application/xhtml");

  // 1. Tab explicitly reports application/pdf or Chrome's built-in PDF viewer shell
  if (isAppPdfContentType || domHint?.isPdfViewer || isChromePdfViewerUrl(trimmed)) {
    let resolvedUrl: string | null = parseSafeHttpUrl(trimmed)?.toString() || null;

    if (!resolvedUrl && trimmed) {
      try {
        const parsedViewer = new URL(trimmed);
        for (const key of ["src", "file", "url", "pdf"]) {
          const val = parsedViewer.searchParams.get(key);
          const inner = val ? parseSafeHttpUrl(val) : null;
          if (inner) {
            resolvedUrl = inner.toString();
            break;
          }
        }
      } catch {
        // ignore invalid viewer URL
      }
    }

    if (!resolvedUrl && domHint?.embeddedPdfUrl) {
      resolvedUrl = parseSafeHttpUrl(domHint.embeddedPdfUrl)?.toString() || null;
    }

    return {
      isPdf: true,
      isConfirmedPdfTab: true,
      pdfUrl: resolvedUrl,
      source: isAppPdfContentType ? "content-type" : "pdf-viewer",
      reason: isAppPdfContentType
        ? "Active document reports application/pdf content type."
        : "Chrome PDF viewer embed detected in active tab.",
    };
  }

  // 2. Viewer query-parameter wrappers (e.g. pdf.js viewer.html?file=https://.../doc.pdf)
  if (trimmed) {
    try {
      const parsedAny = new URL(trimmed);
      for (const key of ["file", "pdf", "src", "url", "document"]) {
        const val = parsedAny.searchParams.get(key);
        if (val) {
          const inner = parseSafeHttpUrl(val);
          if (
            inner &&
            (/\.pdf$/i.test(inner.pathname) ||
              /\/pdf\//i.test(inner.pathname) ||
              key === "file" ||
              key === "pdf")
          ) {
            return {
              isPdf: true,
              isConfirmedPdfTab: true,
              pdfUrl: inner.toString(),
              source: "viewer-param",
              reason: `PDF viewer query parameter (${key}) points to a PDF URL.`,
            };
          }
        }
      }
    } catch {
      return {
        isPdf: false,
        isConfirmedPdfTab: false,
        pdfUrl: null,
        source: "none",
        reason: "",
      };
    }
  }

  // 3. Direct PDF tab URL (.pdf, .pdf?, signed S3/GCS URLs, format=pdf, /pdf/<id>)
  const parsed = parseSafeHttpUrl(trimmed);
  if (parsed) {
    const pathname = parsed.pathname.toLowerCase();
    const rct = (
      parsed.searchParams.get("response-content-type") ||
      parsed.searchParams.get("content-type") ||
      ""
    ).toLowerCase();
    const rcd = (
      parsed.searchParams.get("response-content-disposition") || ""
    ).toLowerCase();
    const fmt = (
      parsed.searchParams.get("format") ||
      parsed.searchParams.get("type") ||
      parsed.searchParams.get("output") ||
      ""
    ).toLowerCase();

    const looksLikeDirectPdfUrl =
      pathname.endsWith(".pdf") ||
      /\.pdf[/?#]/i.test(pathname) ||
      rct.includes("application/pdf") ||
      rcd.includes(".pdf") ||
      fmt === "pdf" ||
      /\/pdf\/[^/]+$/i.test(parsed.pathname);

    if (looksLikeDirectPdfUrl) {
      return {
        isPdf: true,
        // Confirmed PDF tab unless DOM explicitly proved it is a normal HTML page
        isConfirmedPdfTab: !isHtmlContentType,
        pdfUrl: parsed.toString(),
        source: "url",
        reason: pathname.endsWith(".pdf")
          ? "URL path ends with .pdf."
          : "Signed or query-parameter PDF URL detected.",
      };
    }
  }

  // 4. Embedded PDF inside a normal HTML page (<embed>/<object>/<iframe>)
  if (domHint?.embeddedPdfUrl) {
    let resolvedEmbed = domHint.embeddedPdfUrl.trim();
    if (trimmed && !/^https?:\/\//i.test(resolvedEmbed)) {
      try {
        resolvedEmbed = new URL(resolvedEmbed, trimmed).toString();
      } catch {
        // ignore invalid relative URL
      }
    }
    const safeEmbed = parseSafeHttpUrl(resolvedEmbed);
    if (safeEmbed) {
      return {
        isPdf: true,
        isConfirmedPdfTab: false,
        pdfUrl: safeEmbed.toString(),
        source: "embedded-dom",
        reason: "Embedded PDF element detected inside HTML page.",
      };
    }
  }

  return {
    isPdf: false,
    isConfirmedPdfTab: false,
    pdfUrl: null,
    source: "none",
    reason: "",
  };
}

export interface DirectPdfFetchResult {
  ok: boolean;
  pdfBytes?: Uint8Array;
  sourceUrl: string;
  httpStatus?: number;
  contentType?: string;
  reason?: string;
}

/**
 * Attempts to retrieve the raw PDF binary directly from a detected PDF URL using
 * `cache: "force-cache"` and session credentials so single-use signed URLs hit
 * the browser's already-loaded cache when available. Retries without credentials
 * only if a CORS wildcard host rejects credentialed fetch.
 */
export async function tryFetchDirectPdf(
  pdfUrl: string,
  options?: {
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    referrer?: string;
    cache?: RequestCache;
  }
): Promise<DirectPdfFetchResult> {
  const safeUrl = parseSafeHttpUrl(pdfUrl);
  if (!safeUrl) {
    return {
      ok: false,
      sourceUrl: pdfUrl,
      reason: "Unsupported URL protocol for direct PDF retrieval.",
    };
  }

  const fetchImpl = options?.fetchImpl || fetch;
  const timeoutMs = options?.timeoutMs ?? DIRECT_PDF_TIMEOUT_MS;
  const target = safeUrl.toString();
  const safeReferrer = options?.referrer
    ? parseSafeHttpUrl(options.referrer)?.toString()
    : undefined;
  const cacheMode: RequestCache = options?.cache ?? "force-cache";

  const attempt = async (credentials: RequestCredentials) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const init: RequestInit = {
        method: "GET",
        credentials,
        cache: cacheMode,
        headers: {
          Accept: "application/pdf, application/octet-stream;q=0.9, */*;q=0.1",
        },
        signal: controller.signal,
      };
      if (safeReferrer) {
        init.referrer = safeReferrer;
      }

      const res = await fetchImpl(target, init);
      const contentType = res.headers.get("content-type") || "";
      if (!res.ok) {
        return {
          ok: false as const,
          httpStatus: res.status,
          contentType,
          reason: `Direct PDF request returned HTTP ${res.status}`,
        };
      }
      const buf = new Uint8Array(await res.arrayBuffer());
      if (!isValidPdfBytes(buf)) {
        return {
          ok: false as const,
          httpStatus: res.status,
          contentType,
          reason: contentType
            ? `Direct response returned ${contentType} instead of PDF bytes`
            : "Direct response did not contain valid PDF bytes",
        };
      }
      return {
        ok: true as const,
        pdfBytes: buf,
        httpStatus: res.status,
        contentType,
      };
    } finally {
      clearTimeout(timer);
    }
  };

  try {
    const first = await attempt("include");
    if (first.ok) {
      return {
        ok: true,
        pdfBytes: first.pdfBytes,
        sourceUrl: target,
        httpStatus: first.httpStatus,
        contentType: first.contentType,
      };
    }
    return {
      ok: false,
      sourceUrl: target,
      httpStatus: first.httpStatus,
      contentType: first.contentType,
      reason: first.reason,
    };
  } catch (firstErr) {
    // CORS wildcard hosts (`Access-Control-Allow-Origin: *`) reject `credentials: "include"`
    try {
      const second = await attempt("omit");
      if (second.ok) {
        return {
          ok: true,
          pdfBytes: second.pdfBytes,
          sourceUrl: target,
          httpStatus: second.httpStatus,
          contentType: second.contentType,
        };
      }
      return {
        ok: false,
        sourceUrl: target,
        httpStatus: second.httpStatus,
        contentType: second.contentType,
        reason: second.reason,
      };
    } catch {
      const msg =
        firstErr instanceof Error && firstErr.name === "AbortError"
          ? "Direct PDF download timed out"
          : "Direct PDF fetch blocked by CORS or network policy";
      return {
        ok: false,
        sourceUrl: target,
        reason: msg,
      };
    }
  }
}

/**
 * Evaluates document scrollHeight samples recorded across sequential scroll
 * steps to detect dynamically expanding infinite-scroll feeds.
 */
export function evaluateInfiniteScrollProbe(
  heightSamples: number[],
  printableHeightPx: number
): InfiniteScrollReport {
  const cleaned = heightSamples
    .map((h) => Math.max(0, Math.round(Number(h) || 0)))
    .filter((h) => h > 0);
  if (cleaned.length === 0) {
    return {
      detected: false,
      growthEvents: 0,
      initialHeightPx: 0,
      finalHeightPx: 0,
      estimatedPages: 1,
    };
  }

  const initialHeightPx = cleaned[0];
  let maxSeen = initialHeightPx;
  let growthEvents = 0;
  for (let i = 1; i < cleaned.length; i += 1) {
    if (cleaned[i] - maxSeen >= 250) {
      growthEvents += 1;
      maxSeen = cleaned[i];
    }
  }

  const finalHeightPx = Math.max(maxSeen, cleaned[cleaned.length - 1]);
  const totalGrowth = finalHeightPx - initialHeightPx;
  const growthRatio = initialHeightPx > 0 ? finalHeightPx / initialHeightPx : 1;
  const detected =
    growthEvents >= 2 && (growthRatio >= 1.35 || totalGrowth >= 1800);
  const safePageHeight = Math.max(200, Math.round(printableHeightPx || 850));
  const estimatedPages = Math.max(1, Math.ceil(finalHeightPx / safePageHeight));

  return {
    detected,
    growthEvents,
    initialHeightPx,
    finalHeightPx,
    estimatedPages,
  };
}

export class RmfakecloudUploadError extends Error {
  readonly diagnostic: UploadErrorDiagnostic;

  constructor(diagnostic: UploadErrorDiagnostic) {
    super(diagnostic.message);
    this.name = "RmfakecloudUploadError";
    this.diagnostic = diagnostic;
  }
}

function encodeBase64Utf8(input: string): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(input, "utf8").toString("base64");
  }
  const bytes = new TextEncoder().encode(input);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export interface UrlValidationResult {
  ok: boolean;
  url?: string;
  error?: string;
}

export function validateServerBaseUrl(rawUrl: string): UrlValidationResult {
  const normalized = normalizeBaseUrl(rawUrl);
  if (!normalized) {
    return { ok: false, error: "Server URL is required." };
  }
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    return {
      ok: false,
      error: "Enter a valid server URL including http:// or https://.",
    };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      ok: false,
      error: "Server URL must start with http:// or https://.",
    };
  }
  return { ok: true, url: normalized };
}

export interface AuthRequestConfig {
  headers: Record<string, string>;
  credentials: RequestCredentials;
}

/**
 * Constructs authentication headers and fetch credentials for the configured
 * authMode without duplicating prefixes or leaking empty credentials.
 */
export function buildAuthHeaders(
  settings: Pick<ExtensionSettings, "authMode" | "authToken" | "authHeaderName">
): AuthRequestConfig {
  const headers: Record<string, string> = {};
  const token = String(settings.authToken || "").trim();

  switch (settings.authMode) {
    case "bearer": {
      if (token) {
        const stripped = token.replace(/^bearer\s+/i, "").trim();
        if (stripped) {
          headers["Authorization"] = `Bearer ${stripped}`;
        }
      }
      return { headers, credentials: "omit" };
    }
    case "cookie": {
      headers["X-Requested-With"] = "XMLHttpRequest";
      return { headers, credentials: "include" };
    }
    case "header": {
      const headerName = sanitizeHeaderName(settings.authHeaderName);
      if (token) {
        headers[headerName] = token;
      }
      return { headers, credentials: "omit" };
    }
    case "basic": {
      if (token) {
        const raw = token.replace(/^basic\s+/i, "").trim();
        headers["Authorization"] = `Basic ${encodeBase64Utf8(raw)}`;
      }
      return { headers, credentials: "omit" };
    }
    default:
      return { headers, credentials: "omit" };
  }
}

function extractServerErrorDetail(rawText: string): string {
  const trimmed = String(rawText || "").trim();
  if (!trimmed) return "";
  try {
    const parsed = JSON.parse(trimmed) as { error?: string; message?: string };
    const candidate = parsed.error || parsed.message || "";
    if (candidate) return candidate.slice(0, 180);
  } catch {
    // Plain-text or HTML response
  }
  if (/^\s*<!doctype|^\s*<html/i.test(trimmed)) {
    return "";
  }
  return trimmed.slice(0, 160);
}

export function mapHttpErrorToDiagnostic(
  httpStatus: number,
  responseBody: string,
  context: "upload" | "connection" = "upload"
): UploadErrorDiagnostic {
  const detail = extractServerErrorDetail(responseBody);

  if (httpStatus === 401) {
    return {
      httpStatus,
      code: "AUTH_UNAUTHORIZED",
      message: detail || "Authentication failed (HTTP 401).",
      actionHint:
        "Verify your token, Basic credentials, or sign in to the rmfakecloud web UI in this browser when using Cookie auth.",
    };
  }
  if (httpStatus === 403) {
    return {
      httpStatus,
      code: "AUTH_FORBIDDEN",
      message: detail || "Access denied by server (HTTP 403).",
      actionHint:
        "Check account permissions, CORS allowed extension IDs, or reverse-proxy rules on your rmfakecloud server.",
    };
  }
  if (httpStatus === 404 || httpStatus === 405) {
    return {
      httpStatus,
      code: "ENDPOINT_NOT_FOUND",
      message:
        detail ||
        `Upload endpoint rejected the request (HTTP ${httpStatus}).`,
      actionHint:
        context === "upload"
          ? "Update the Upload endpoint path in Options (for example, /api/v1/upload or /ui/api/documents/upload) — no rebuild required."
          : "Confirm the Server URL points to the root of your rmfakecloud instance.",
    };
  }
  if (httpStatus === 413) {
    return {
      httpStatus,
      code: "PAYLOAD_TOO_LARGE",
      message: detail || "PDF file exceeds the server upload size limit (HTTP 413).",
      actionHint:
        "Increase client_max_body_size on your reverse proxy or print a shorter page range.",
    };
  }
  if (httpStatus === 400 || httpStatus === 422) {
    return {
      httpStatus,
      code: "VALIDATION_ERROR",
      message: detail || `Server rejected the upload parameters (HTTP ${httpStatus}).`,
      actionHint:
        "Check that the target folder path and PDF filename contain valid characters and do not target Trash.",
    };
  }
  if (httpStatus >= 500) {
    return {
      httpStatus,
      code: "SERVER_ERROR",
      message: detail || `rmfakecloud server encountered an error (HTTP ${httpStatus}).`,
      actionHint:
        "Inspect your rmfakecloud server logs and confirm the service is healthy, then retry.",
    };
  }

  return {
    httpStatus,
    code: "UNKNOWN",
    message: detail || `Unexpected server response (HTTP ${httpStatus}).`,
    actionHint: "Review the connection settings and server logs before retrying.",
  };
}

export function mapTransportErrorToDiagnostic(
  err: unknown,
  timeoutMs: number
): UploadErrorDiagnostic {
  const isAbort =
    err instanceof Error &&
    (err.name === "AbortError" || /aborted|timeout/i.test(err.message));

  if (isAbort) {
    const seconds = Math.round(timeoutMs / 1000);
    return {
      code: "TIMEOUT",
      message: `Request timed out after ${seconds}s.`,
      actionHint:
        "Verify your rmfakecloud host is reachable on this network and not blocked by a VPN or firewall.",
    };
  }

  return {
    code: "NETWORK_ERROR",
    message:
      err instanceof Error && err.message
        ? `Network error: ${err.message}`
        : "Unable to reach the rmfakecloud server.",
    actionHint:
      "Check the Server URL scheme (http/https), TLS certificate trust, and host permissions.",
  };
}

/**
 * Authenticated GET probe against `{baseUrl}/` with a 10s timeout using the
 * configured auth mode.
 */
export async function testRmfakecloudConnection(
  settings: ExtensionSettings,
  fetchImpl: typeof fetch = fetch
): Promise<ConnectionTestResult> {
  const start = Date.now();
  const urlCheck = validateServerBaseUrl(settings.baseUrl);
  if (!urlCheck.ok || !urlCheck.url) {
    return {
      ok: false,
      durationMs: Date.now() - start,
      message: urlCheck.error || "Invalid server URL.",
      actionHint: "Enter the base URL of your self-hosted rmfakecloud server.",
    };
  }

  if (
    settings.authMode !== "cookie" &&
    !String(settings.authToken || "").trim()
  ) {
    return {
      ok: false,
      durationMs: Date.now() - start,
      message: `Credentials are required for "${settings.authMode}" authentication.`,
      actionHint:
        settings.authMode === "basic"
          ? "Enter username:password or switch to Browser cookie auth."
          : "Paste a valid session token or switch to Browser cookie auth.",
    };
  }

  const targetUrl = `${urlCheck.url}/`;
  const { headers, credentials } = buildAuthHeaders(settings);
  headers["X-RMFC-Connection-Test"] = "1";
  headers["Accept"] = "application/json, text/html;q=0.9";

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CONNECTION_TEST_TIMEOUT_MS);

  try {
    const res = await fetchImpl(targetUrl, {
      method: "GET",
      headers,
      credentials,
      signal: controller.signal,
    });
    const durationMs = Date.now() - start;
    const rawBody = await res.text().catch(() => "");

    if (res.ok) {
      let serverInfo: ConnectionTestResult["serverInfo"];
      try {
        const parsed = JSON.parse(rawBody) as {
          ok?: boolean;
          server?: string;
          user?: string;
          authMode?: string;
          uploadPath?: string;
        };
        if (parsed && typeof parsed === "object") {
          serverInfo = {
            server: parsed.server,
            user: parsed.user,
            authMode: parsed.authMode,
            uploadPath: parsed.uploadPath,
          };
        }
      } catch {
        // HTML response from third-party rmfakecloud fork root page
      }

      const authSummary = serverInfo?.user
        ? `Authenticated as ${serverInfo.user}`
        : `Server reachable (HTTP ${res.status})`;

      return {
        ok: true,
        httpStatus: res.status,
        durationMs,
        message: `${authSummary} in ${durationMs}ms.`,
        serverInfo,
      };
    }

    const diag = mapHttpErrorToDiagnostic(res.status, rawBody, "connection");
    return {
      ok: false,
      httpStatus: res.status,
      durationMs,
      message: diag.message,
      actionHint: diag.actionHint,
    };
  } catch (err) {
    const durationMs = Date.now() - start;
    const diag = mapTransportErrorToDiagnostic(err, CONNECTION_TEST_TIMEOUT_MS);
    return {
      ok: false,
      httpStatus: undefined,
      durationMs,
      message: diag.message,
      actionHint: diag.actionHint,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Uploads binary PDF bytes to `{baseUrl}{uploadPath}` using a 45s AbortController
 * timeout. Fork-specific multipart field names or raw PDF body modes stay isolated
 * inside `forkAdaptation` so server differences never leak into callers.
 */
export async function uploadPdfToRmfakecloud(
  options: UploadPdfOptions
): Promise<UploadPdfResult> {
  const {
    pdfBytes,
    filename,
    folder,
    tags,
    settings,
    timeoutMs = UPLOAD_TIMEOUT_MS,
    fetchImpl = fetch,
    forkAdaptation,
  } = options;

  const start = Date.now();
  const urlCheck = validateServerBaseUrl(settings.baseUrl);
  if (!urlCheck.ok || !urlCheck.url) {
    throw new RmfakecloudUploadError({
      code: "INVALID_CONFIG",
      message: urlCheck.error || "Invalid server URL.",
      actionHint: "Open Connection Settings and enter your rmfakecloud Server URL.",
    });
  }

  if (!pdfBytes || pdfBytes.byteLength === 0) {
    throw new RmfakecloudUploadError({
      code: "VALIDATION_ERROR",
      message: "Captured PDF payload is empty.",
      actionHint: "Reload the page and try capturing the PDF again.",
    });
  }

  const uploadPath = normalizeUploadPath(settings.uploadPath);
  const endpointUrl = `${urlCheck.url}${uploadPath}`;
  const safeFilename = sanitizePdfFilename(filename);
  const normalizedFolder = normalizeFolderPath(folder || "");
  const normalizedTags = normalizeTagList(
    tags !== undefined ? tags : settings.defaultTags
  );

  const { headers, credentials } = buildAuthHeaders(settings);
  const adaptation: Required<
    Pick<
      ForkUploadAdaptation,
      | "bodyMode"
      | "fileFieldName"
      | "filenameFieldName"
      | "folderFieldName"
      | "parentFieldName"
      | "folderHeaderName"
      | "tagsFieldName"
      | "tagsHeaderName"
    >
  > = {
    bodyMode: forkAdaptation?.bodyMode || "multipart",
    fileFieldName: forkAdaptation?.fileFieldName || "file",
    filenameFieldName: forkAdaptation?.filenameFieldName || "filename",
    folderFieldName: forkAdaptation?.folderFieldName || "folder",
    parentFieldName: forkAdaptation?.parentFieldName || "parent",
    folderHeaderName: forkAdaptation?.folderHeaderName || "X-RMFC-Folder",
    tagsFieldName: forkAdaptation?.tagsFieldName || "tags",
    tagsHeaderName: forkAdaptation?.tagsHeaderName || "X-RMFC-Tags",
  };

  if (normalizedFolder) {
    headers[adaptation.folderHeaderName] = normalizedFolder;
  }
  if (normalizedTags.length > 0) {
    headers[adaptation.tagsHeaderName] = normalizedTags.join(", ");
  }

  const pdfBlob = new Blob([new Uint8Array(pdfBytes)], {
    type: "application/pdf",
  });

  let body: BodyInit;
  if (adaptation.bodyMode === "raw") {
    headers["Content-Type"] = "application/pdf";
    headers["X-RMFC-Filename"] = safeFilename;
    body = pdfBlob;
  } else {
    const formData = new FormData();
    formData.append(adaptation.fileFieldName, pdfBlob, safeFilename);
    formData.append(adaptation.filenameFieldName, safeFilename);
    if (normalizedFolder) {
      formData.append(adaptation.folderFieldName, normalizedFolder);
      formData.append(adaptation.parentFieldName, normalizedFolder);
    }
    if (normalizedTags.length > 0) {
      formData.append(adaptation.tagsFieldName, JSON.stringify(normalizedTags));
    }
    if (forkAdaptation?.extraFields) {
      for (const [k, v] of Object.entries(forkAdaptation.extraFields)) {
        formData.append(k, v);
      }
    }
    body = formData;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetchImpl(endpointUrl, {
      method: "POST",
      headers,
      credentials,
      body,
      signal: controller.signal,
    });
    const durationMs = Date.now() - start;
    const rawBody = await res.text().catch(() => "");

    if (!res.ok) {
      throw new RmfakecloudUploadError(
        mapHttpErrorToDiagnostic(res.status, rawBody, "upload")
      );
    }

    let documentId: string | undefined;
    let serverMessage: string | undefined;
    let responseTags = normalizedTags;
    try {
      const parsed = JSON.parse(rawBody) as
        | { id?: string; message?: string; tags?: unknown }
        | Array<{ id?: string; tags?: unknown }>;
      if (Array.isArray(parsed) && parsed[0]?.id) {
        documentId = String(parsed[0].id);
        if (Array.isArray(parsed[0].tags)) {
          responseTags = normalizeTagList(parsed[0].tags);
        }
      } else if (parsed && !Array.isArray(parsed)) {
        if (parsed.id) documentId = String(parsed.id);
        if (parsed.message) serverMessage = String(parsed.message);
        if (Array.isArray(parsed.tags)) {
          responseTags = normalizeTagList(parsed.tags);
        }
      }
    } catch {
      // Plain text 2xx response
    }

    return {
      ok: true,
      httpStatus: res.status,
      filename: safeFilename,
      folder: normalizedFolder || "/",
      tags: responseTags,
      sizeBytes: pdfBytes.byteLength,
      durationMs,
      documentId,
      serverMessage,
    };
  } catch (err) {
    if (err instanceof RmfakecloudUploadError) {
      throw err;
    }
    throw new RmfakecloudUploadError(
      mapTransportErrorToDiagnostic(err, timeoutMs)
    );
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Generates a compact, standards-compliant PDF-1.4 document in-browser for
 * end-to-end Web Workbench uploads against a live rmfakecloud server.
 */
export function createSamplePdfBytes(title: string, sourceUrl: string): Uint8Array {
  const esc = (value: string) =>
    String(value || "")
      .replace(/[^\x20-\x7e]/g, " ")
      .replace(/\\/g, "\\\\")
      .replace(/\(/g, "\\(")
      .replace(/\)/g, "\\)");

  const timestamp = new Date().toISOString();
  const streamLines = [
    "BT",
    "/F1 18 Tf",
    "72 720 Td",
    `(${esc(title || "Captured Web Article")}) Tj`,
    "/F1 11 Tf",
    "0 -28 Td",
    `(Source: ${esc(sourceUrl || "rmfakecloud PDF Pusher Workbench")}) Tj`,
    "0 -18 Td",
    `(Captured: ${esc(timestamp)}) Tj`,
    "0 -24 Td",
    "(Delivered via rmfakecloud PDF Pusher server communication layer.) Tj",
    "ET",
  ].join("\n");

  const encoder = new TextEncoder();
  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n",
    `4 0 obj\n<< /Length ${encoder.encode(streamLines).byteLength} >>\nstream\n${streamLines}\nendstream\nendobj\n`,
    "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
  ];

  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(encoder.encode(pdf).byteLength);
    pdf += obj;
  }
  const xrefStart = encoder.encode(pdf).byteLength;
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += "0000000000 65535 f \n";
  for (let i = 1; i <= objects.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;

  return encoder.encode(pdf);
}
