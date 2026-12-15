import {
  normalizeBaseUrl,
  normalizeFolderPath,
  normalizeTagList,
  normalizeUploadPath,
  sanitizeHeaderName,
  sanitizePdfFilename,
} from "./storage";
import type {
  ConnectionTestResult,
  ExtensionSettings,
  ForkUploadAdaptation,
  UploadErrorDiagnostic,
  UploadPdfOptions,
  UploadPdfResult,
} from "./types";

export const CONNECTION_TEST_TIMEOUT_MS = 10_000;
export const UPLOAD_TIMEOUT_MS = 45_000;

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
