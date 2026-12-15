import {
  RmfakecloudUploadError,
  testRmfakecloudConnection,
  uploadPdfToRmfakecloud,
} from "./pipeline";
import {
  coerceSettings,
  loadPushStatus,
  loadSettings,
  normalizeFolderPath,
  normalizeTagList,
  patchSettings,
  sanitizePdfFilename,
  savePushStatus,
} from "./storage";
import type {
  ExtensionSettings,
  ForkUploadAdaptation,
  PushJobStatus,
} from "./types";

interface ChromeDebuggerTarget {
  tabId: number;
}

export interface DebuggerAdapter {
  attach: (target: ChromeDebuggerTarget, version: string) => Promise<void>;
  sendCommand: (
    target: ChromeDebuggerTarget,
    method: string,
    params?: Record<string, unknown>
  ) => Promise<Record<string, unknown>>;
  detach: (target: ChromeDebuggerTarget) => Promise<void>;
}

interface ChromeBackgroundApi {
  debugger?: {
    attach: (
      target: ChromeDebuggerTarget,
      version: string,
      cb: () => void
    ) => void;
    sendCommand: (
      target: ChromeDebuggerTarget,
      method: string,
      params: Record<string, unknown> | undefined,
      cb: (result?: Record<string, unknown>) => void
    ) => void;
    detach: (target: ChromeDebuggerTarget, cb: () => void) => void;
  };
  tabs?: {
    query: (
      queryInfo: { active: boolean; currentWindow: boolean },
      cb: (tabs: Array<{ id?: number; title?: string; url?: string }>) => void
    ) => void;
  };
  runtime?: {
    lastError?: { message?: string };
    onMessage?: {
      addListener: (
        cb: (
          message: { type?: string; payload?: Record<string, unknown> },
          sender: unknown,
          sendResponse: (response?: unknown) => void
        ) => boolean | void
      ) => void;
    };
  };
}

function getChromeBg(): ChromeBackgroundApi | undefined {
  return (globalThis as unknown as { chrome?: ChromeBackgroundApi }).chrome;
}

function createChromeDebuggerAdapter(): DebuggerAdapter {
  const ch = getChromeBg();
  if (!ch?.debugger) {
    throw new Error("chrome.debugger API is unavailable outside Chrome MV3.");
  }
  const dbg = ch.debugger;

  return {
    attach: (target, version) =>
      new Promise<void>((resolve, reject) => {
        dbg.attach(target, version, () => {
          const err = ch.runtime?.lastError;
          if (err) reject(new Error(err.message || "Debugger attach failed"));
          else resolve();
        });
      }),
    sendCommand: (target, method, params) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        dbg.sendCommand(target, method, params, (result) => {
          const err = ch.runtime?.lastError;
          if (err) reject(new Error(err.message || `${method} failed`));
          else resolve(result || {});
        });
      }),
    detach: (target) =>
      new Promise<void>((resolve) => {
        dbg.detach(target, () => {
          resolve();
        });
      }),
  };
}

function decodeBase64ToBytes(base64: string): Uint8Array {
  if (typeof Buffer !== "undefined") {
    return new Uint8Array(Buffer.from(base64, "base64"));
  }
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function generateJobId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `job_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export interface CaptureTabPdfResult {
  pdfBytes: Uint8Array;
  debuggerDetached: boolean;
}

/**
 * Attaches chrome.debugger to `tabId`, applies print media emulation, prints
 * the active tab via `Page.printToPDF`, and ALWAYS restores overrides and
 * detaches the debugger in `finally` before returning PDF bytes.
 */
export async function captureTabPdf(
  tabId: number,
  debuggerAdapter: DebuggerAdapter = createChromeDebuggerAdapter()
): Promise<CaptureTabPdfResult> {
  const target: ChromeDebuggerTarget = { tabId };
  let attached = false;

  await debuggerAdapter.attach(target, "1.3");
  attached = true;

  try {
    await debuggerAdapter.sendCommand(target, "Emulation.setEmulatedMedia", {
      media: "print",
    });

    const printResult = await debuggerAdapter.sendCommand(
      target,
      "Page.printToPDF",
      {
        printBackground: true,
        preferCSSPageSize: false,
        pageRanges: "",
        scale: 1,
        marginTop: 0.4,
        marginBottom: 0.4,
        marginLeft: 0.4,
        marginRight: 0.4,
      }
    );

    const dataBase64 = typeof printResult.data === "string" ? printResult.data : "";
    if (!dataBase64) {
      throw new Error("Page.printToPDF returned an empty document.");
    }

    const pdfBytes = decodeBase64ToBytes(dataBase64);
    return { pdfBytes, debuggerDetached: true };
  } finally {
    if (attached) {
      try {
        await debuggerAdapter.sendCommand(target, "Emulation.setEmulatedMedia", {
          media: "",
        });
      } catch {
        // Best-effort media restoration before detach
      }
      await debuggerAdapter.detach(target);
    }
  }
}

export interface RunPushPipelineOptions {
  tabId?: number;
  filename: string;
  folder?: string;
  tags?: string | string[];
  settings?: ExtensionSettings;
  pdfBytes?: Uint8Array;
  debuggerAdapter?: DebuggerAdapter;
  fetchImpl?: typeof fetch;
  forkAdaptation?: ForkUploadAdaptation;
  onStatus?: (status: PushJobStatus) => void;
  persistSettings?: (partial: Partial<ExtensionSettings>) => Promise<ExtensionSettings>;
  publishStatus?: (status: PushJobStatus) => Promise<void>;
}

/**
 * End-to-end MV3 service worker push flow:
 * 1. Capture PDF via `Page.printToPDF` (or use provided bytes in workbench)
 *    with guaranteed `finally` override restoration & `chrome.debugger.detach`.
 * 2. Publish `'uploading'` status with `sizeBytes`.
 * 3. Execute `uploadPdfToRmfakecloud(...)` with 45s timeout and active auth mode.
 * 4. Persist `lastUsedFolder` when `rememberLastFolder` is enabled on HTTP 2xx.
 * 5. Publish `'uploaded'` (with `debuggerDetached: true`) or `'error'` status.
 */
export async function runPushPipeline(
  options: RunPushPipelineOptions
): Promise<PushJobStatus> {
  const jobId = generateJobId();
  const settings = options.settings || (await loadSettings());
  const safeFilename = sanitizePdfFilename(options.filename);
  const targetFolder = normalizeFolderPath(
    options.folder !== undefined
      ? options.folder
      : settings.rememberLastFolder && settings.lastUsedFolder
        ? settings.lastUsedFolder
        : settings.defaultFolder
  );
  const targetTags = normalizeTagList(
    options.tags !== undefined ? options.tags : settings.defaultTags
  );

  const emitStatus = async (status: PushJobStatus) => {
    if (options.publishStatus) {
      await options.publishStatus(status);
    } else {
      await savePushStatus(status);
    }
    options.onStatus?.(status);
  };

  let pdfBytes = options.pdfBytes;
  let debuggerDetached = true;

  try {
    if (!pdfBytes) {
      if (typeof options.tabId !== "number") {
        throw new RmfakecloudUploadError({
          code: "VALIDATION_ERROR",
          message: "No active browser tab found to print.",
          actionHint: "Focus a standard web page tab and try pushing again.",
        });
      }

      await emitStatus({
        phase: "capturing",
        jobId,
        updatedAt: new Date().toISOString(),
        filename: safeFilename,
        folder: targetFolder || "/",
        debuggerDetached: false,
        message: "Rendering page to PDF…",
      });

      const captured = await captureTabPdf(
        options.tabId,
        options.debuggerAdapter
      );
      pdfBytes = captured.pdfBytes;
      debuggerDetached = captured.debuggerDetached;
    }

    // Upload strictly runs AFTER Page.printToPDF's finally block has detached the debugger
    await emitStatus({
      phase: "uploading",
      jobId,
      updatedAt: new Date().toISOString(),
      filename: safeFilename,
      folder: targetFolder || "/",
      tags: targetTags,
      sizeBytes: pdfBytes.byteLength,
      debuggerDetached,
      message: `Uploading ${safeFilename}…`,
    });

    const result = await uploadPdfToRmfakecloud({
      pdfBytes,
      filename: safeFilename,
      folder: targetFolder,
      tags: targetTags,
      settings,
      fetchImpl: options.fetchImpl,
      forkAdaptation: options.forkAdaptation,
    });

    // Persist lastUsedFolder on HTTP 2xx when rememberLastFolder is enabled
    if (settings.rememberLastFolder && targetFolder) {
      const persist = options.persistSettings || patchSettings;
      await persist({ lastUsedFolder: targetFolder });
    }

    const doneStatus: PushJobStatus = {
      phase: "uploaded",
      jobId,
      updatedAt: new Date().toISOString(),
      filename: result.filename,
      folder: result.folder,
      tags: result.tags,
      sizeBytes: result.sizeBytes,
      durationMs: result.durationMs,
      httpStatus: result.httpStatus,
      debuggerDetached: true,
      documentId: result.documentId,
      message: `Uploaded ${result.filename} to ${result.folder}.`,
    };
    await emitStatus(doneStatus);
    return doneStatus;
  } catch (err) {
    const diag =
      err instanceof RmfakecloudUploadError
        ? err.diagnostic
        : {
            message:
              err instanceof Error
                ? err.message
                : "Failed to capture or upload PDF.",
            actionHint:
              "Confirm the tab is a printable http/https page and verify your connection settings.",
            httpStatus: undefined,
          };

    const errorStatus: PushJobStatus = {
      phase: "error",
      jobId,
      updatedAt: new Date().toISOString(),
      filename: safeFilename,
      folder: targetFolder || "/",
      sizeBytes: pdfBytes?.byteLength,
      httpStatus: diag.httpStatus,
      debuggerDetached: true,
      message: diag.message,
      actionHint: diag.actionHint,
    };
    await emitStatus(errorStatus);
    return errorStatus;
  }
}

function queryActiveTab(): Promise<{ id?: number; title?: string; url?: string } | undefined> {
  const ch = getChromeBg();
  if (!ch?.tabs) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    ch.tabs!.query({ active: true, currentWindow: true }, (tabs) => {
      resolve(tabs?.[0]);
    });
  });
}

/**
 * Registers the Chrome Manifest V3 service worker message listeners when running
 * inside the browser extension runtime.
 */
export function registerServiceWorkerListeners(): void {
  const ch = getChromeBg();
  if (!ch?.runtime?.onMessage) return;

  ch.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message !== "object") return false;

    if (message.type === "GET_STATUS") {
      loadPushStatus()
        .then((status) => sendResponse({ ok: true, status }))
        .catch((err) =>
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : "Failed to load status",
          })
        );
      return true;
    }

    if (message.type === "TEST_CONNECTION") {
      const override = message.payload
        ? coerceSettings(message.payload)
        : undefined;
      Promise.resolve(override || loadSettings())
        .then((settings) => testRmfakecloudConnection(settings))
        .then((result) => sendResponse(result))
        .catch((err) =>
          sendResponse({
            ok: false,
            durationMs: 0,
            message: err instanceof Error ? err.message : "Connection test failed",
          })
        );
      return true;
    }

    if (message.type === "START_PUSH_PDF") {
      const payload = (message.payload || {}) as {
        tabId?: number;
        filename?: string;
        folder?: string;
        tags?: string | string[];
      };
      (async () => {
        const activeTab =
          typeof payload.tabId === "number"
            ? { id: payload.tabId, title: payload.filename }
            : await queryActiveTab();

        const status = await runPushPipeline({
          tabId: activeTab?.id,
          filename: payload.filename || activeTab?.title || "web-article.pdf",
          folder: payload.folder,
          tags: payload.tags,
        });
        sendResponse({ ok: status.phase === "uploaded", status });
      })().catch((err) => {
        sendResponse({
          ok: false,
          error: err instanceof Error ? err.message : "Push failed",
        });
      });
      return true;
    }

    return false;
  });
}

// Auto-register when executed as a Manifest V3 background service worker
if (
  typeof globalThis !== "undefined" &&
  "ServiceWorkerGlobalScope" in globalThis
) {
  registerServiceWorkerListeners();
}
