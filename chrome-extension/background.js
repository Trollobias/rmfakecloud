// Manifest V3 Background Service Worker for rmfakecloud PDF Pusher
// Attaches chrome.debugger (CDP 1.3), enables Page, calls Page.printToPDF,
// ALWAYS detaches in finally, and uploads the generated PDF binary.

import {
  base64ToUint8Array,
  buildPrintToPdfParams,
  clearPushStatus,
  isCapturableUrl,
  loadPushStatus,
  loadSettings,
  normalizeFolderPath,
  savePushStatus,
  saveSettings,
  uploadPdfToRmfakecloud,
  validateAuthConfig,
  validateBaseUrl,
  validateCustomHeaders,
  validateFilename,
  validateFolderPath,
  validateUploadPath,
} from './shared.js';

const CDP_PROTOCOL_VERSION = '1.3';
const DECLUTTER_STYLE_ID = '__rmfakecloud_pdf_declutter_v1__';
const DECLUTTER_CSS = `
  header[role="banner"],
  nav,
  aside,
  footer,
  [role="navigation"],
  [role="complementary"],
  [role="dialog"],
  [aria-modal="true"],
  .cookie-banner,
  .cookie-consent,
  #cookie-banner,
  #onetrust-consent-sdk,
  .ad,
  .ads,
  .advertisement,
  [class*="sticky-bar"],
  [class*="floating-banner"],
  [class*="newsletter-popup"],
  [class*="chat-widget"],
  iframe[title*="chat" i] {
    display: none !important;
  }
  main, article, [role="main"] {
    max-width: 100% !important;
    margin-left: auto !important;
    margin-right: auto !important;
    float: none !important;
  }
`;

function injectDeclutterStyle(styleId, cssText) {
  if (document.getElementById(styleId)) return true;
  const style = document.createElement('style');
  style.id = styleId;
  style.textContent = cssText;
  (document.head || document.documentElement).appendChild(style);
  return true;
}

function removeDeclutterStyle(styleId) {
  const existing = document.getElementById(styleId);
  if (existing) existing.remove();
  return true;
}

const activeJobTabs = new Set();

async function publishStatus(status) {
  await savePushStatus(status);
  try {
    await chrome.runtime.sendMessage({ type: 'JOB_STATUS_UPDATE', status });
  } catch {
    // Popup may be closed while upload continues in background
  }
}

async function captureActiveTabPdf(tabId, options) {
  const debuggee = { tabId };
  let attached = false;
  let declutterApplied = false;
  let mediaEmulated = false;

  try {
    // 1. Attach chrome.debugger using CDP 1.3
    await chrome.debugger.attach(debuggee, CDP_PROTOCOL_VERSION);
    attached = true;

    // 2. Enable Page domain
    await chrome.debugger.sendCommand(debuggee, 'Page.enable');

    // 3. Apply optional secondary overrides only when explicitly enabled
    if (options.mediaMode && options.mediaMode !== 'default') {
      await chrome.debugger.sendCommand(debuggee, 'Emulation.setEmulatedMedia', {
        media: options.mediaMode,
      });
      mediaEmulated = true;
    }

    if (options.declutter && chrome.scripting) {
      await chrome.scripting.executeScript({
        target: { tabId },
        func: injectDeclutterStyle,
        args: [DECLUTTER_STYLE_ID, DECLUTTER_CSS],
      });
      declutterApplied = true;
    }

    // 4. Generate PDF via Page.printToPDF
    const printParams = buildPrintToPdfParams(options);
    const result = await chrome.debugger.sendCommand(debuggee, 'Page.printToPDF', printParams);

    if (!result || !result.data) {
      throw new Error('Chrome returned an empty PDF document from Page.printToPDF.');
    }

    return {
      pdfBytes: base64ToUint8Array(result.data),
      debuggerDetached: true,
    };
  } finally {
    // Always restore optional page overrides
    if (declutterApplied && chrome.scripting) {
      try {
        await chrome.scripting.executeScript({
          target: { tabId },
          func: removeDeclutterStyle,
          args: [DECLUTTER_STYLE_ID],
        });
      } catch {}
    }

    if (attached && mediaEmulated) {
      try {
        await chrome.debugger.sendCommand(debuggee, 'Emulation.setEmulatedMedia', {
          media: '',
        });
      } catch {}
    }

    // CRITICAL: Always detach chrome.debugger so the Chrome debugging banner never lingers
    if (attached) {
      try {
        await chrome.debugger.detach(debuggee);
      } catch {}
    }
  }
}

async function handlePushPdfRequest(payload) {
  const startedAt = Date.now();
  const jobId = `job_${startedAt}_${Math.random().toString(36).slice(2, 7)}`;

  if (activeJobTabs.has(payload.tabId)) {
    return {
      phase: 'error',
      jobId,
      tabId: payload.tabId,
      message: 'A PDF capture is already running for this tab.',
      actionHint: 'Wait for the current capture to complete before retrying.',
      updatedAt: Date.now(),
    };
  }

  const settings = await loadSettings();
  const baseUrlErr = validateBaseUrl(settings.baseUrl);
  const uploadPathErr = validateUploadPath(settings.uploadPath);
  const headersErr = validateCustomHeaders(settings.customHeaders);
  const authErrs = validateAuthConfig(settings);
  const filenameErr = validateFilename(payload.filename);
  const folderErr = validateFolderPath(payload.folder);

  const firstConfigError =
    baseUrlErr || uploadPathErr || headersErr || authErrs.authHeaderName || authErrs.authToken;

  if (firstConfigError) {
    const status = {
      phase: 'error',
      jobId,
      tabId: payload.tabId,
      message: firstConfigError,
      actionHint: 'Open Settings to complete your rmfakecloud server configuration.',
      updatedAt: Date.now(),
    };
    await publishStatus(status);
    return status;
  }

  if (filenameErr || folderErr) {
    const status = {
      phase: 'error',
      jobId,
      tabId: payload.tabId,
      message: filenameErr || folderErr,
      updatedAt: Date.now(),
    };
    await publishStatus(status);
    return status;
  }

  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const targetTab = tabs.find((t) => t.id === payload.tabId) || tabs[0];
  const capturable = isCapturableUrl(targetTab && targetTab.url);
  if (!capturable.ok) {
    const status = {
      phase: 'error',
      jobId,
      tabId: payload.tabId,
      message: capturable.reason,
      updatedAt: Date.now(),
    };
    await publishStatus(status);
    return status;
  }

  const normalizedFolder = normalizeFolderPath(payload.folder);
  const rawName = String(payload.filename || '').trim();
  const safeFilename = rawName.toLowerCase().endsWith('.pdf') ? rawName : `${rawName}.pdf`;

  activeJobTabs.add(payload.tabId);

  try {
    await publishStatus({
      phase: 'capturing',
      jobId,
      tabId: payload.tabId,
      filename: safeFilename,
      folder: normalizedFolder,
      message: 'Capturing PDF...',
      updatedAt: Date.now(),
    });

    const { pdfBytes, debuggerDetached } = await captureActiveTabPdf(
      payload.tabId,
      payload.captureOptions || {},
    );

    await publishStatus({
      phase: 'uploading',
      jobId,
      tabId: payload.tabId,
      filename: safeFilename,
      folder: normalizedFolder,
      sizeBytes: pdfBytes.byteLength,
      debuggerDetached,
      message: 'Uploading...',
      updatedAt: Date.now(),
    });

    const uploadResult = await uploadPdfToRmfakecloud({
      settings,
      pdfBytes,
      filename: safeFilename,
      folder: normalizedFolder,
    });

    if (!uploadResult.ok) {
      const errorStatus = {
        phase: 'error',
        jobId,
        tabId: payload.tabId,
        filename: safeFilename,
        folder: normalizedFolder,
        sizeBytes: uploadResult.sizeBytes,
        httpStatus: uploadResult.httpStatus,
        debuggerDetached,
        message: uploadResult.message,
        actionHint: uploadResult.actionHint,
        updatedAt: Date.now(),
      };
      await publishStatus(errorStatus);
      return errorStatus;
    }

    if (settings.rememberLastFolder) {
      await saveSettings({ lastUsedFolder: normalizedFolder });
    }

    const doneStatus = {
      phase: 'uploaded',
      jobId,
      tabId: payload.tabId,
      filename: safeFilename,
      folder: normalizedFolder,
      sizeBytes: uploadResult.sizeBytes,
      durationMs: Date.now() - startedAt,
      httpStatus: uploadResult.httpStatus,
      debuggerDetached,
      message: 'Uploaded',
      updatedAt: Date.now(),
    };
    await publishStatus(doneStatus);
    return doneStatus;
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    let message = `PDF capture failed: ${rawMsg}`;
    let actionHint = 'Reload the tab and try again.';

    if (/another debugger is already attached/i.test(rawMsg)) {
      message = 'Another debugger (such as Chrome DevTools) is attached to this tab.';
      actionHint = 'Close DevTools for this tab and click Push PDF again.';
    } else if (/cannot access a chrome:\/\//i.test(rawMsg) || /cannot attach/i.test(rawMsg)) {
      message = 'Chrome prevented debugger attachment on this page.';
      actionHint = 'Switch to a standard http:// or https:// webpage and try again.';
    }

    const errorStatus = {
      phase: 'error',
      jobId,
      tabId: payload.tabId,
      filename: safeFilename,
      folder: normalizedFolder,
      debuggerDetached: true,
      message,
      actionHint,
      updatedAt: Date.now(),
    };
    await publishStatus(errorStatus);
    return errorStatus;
  } finally {
    activeJobTabs.delete(payload.tabId);
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false;

  if (message.type === 'PUSH_PDF_REQUEST') {
    handlePushPdfRequest(message.payload)
      .then((status) => sendResponse(status))
      .catch((err) =>
        sendResponse({
          phase: 'error',
          jobId: null,
          tabId: message.payload ? message.payload.tabId : null,
          message: err instanceof Error ? err.message : 'Unexpected extension error.',
          updatedAt: Date.now(),
        }),
      );
    return true;
  }

  if (message.type === 'GET_JOB_STATUS') {
    loadPushStatus()
      .then((status) => sendResponse(status))
      .catch(() => sendResponse(null));
    return true;
  }

  if (message.type === 'RESET_JOB_STATUS') {
    clearPushStatus()
      .then((status) => sendResponse(status))
      .catch(() => sendResponse(null));
    return true;
  }

  return false;
});

chrome.tabs.onRemoved.addListener((tabId) => {
  activeJobTabs.delete(tabId);
  loadPushStatus()
    .then((status) => {
      if (status && status.tabId === tabId) return clearPushStatus();
      return undefined;
    })
    .catch(() => {});
});

chrome.debugger.onDetach.addListener((source) => {
  if (source && typeof source.tabId === 'number') {
    activeJobTabs.delete(source.tabId);
  }
});
