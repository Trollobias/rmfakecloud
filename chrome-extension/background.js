// Manifest V3 Background Service Worker for rmfakecloud PDF Pusher
// Attaches chrome.debugger (CDP 1.3), unclips full-page scroll containers,
// sweeps lazy content, auto-scales & centers the entire webpage across unlimited
// PDF pages via Page.printToPDF (ReturnAsStream), ALWAYS restores page state and
// detaches in finally, then uploads the generated PDF binary.

import {
  base64ToUint8Array,
  buildPrintToPdfParams,
  clearPushStatus,
  computeCenteredPrintLayout,
  concatUint8Arrays,
  detectPdfUrlCandidate,
  evaluateInfiniteScrollProbe,
  getPrintableDimensions,
  isCapturableUrl,
  loadPushStatus,
  loadSettings,
  normalizeFolderPath,
  savePushStatus,
  saveSettings,
  tryFetchDirectPdf,
  uploadPdfToRmfakecloud,
  validateAuthConfig,
  validateBaseUrl,
  validateCustomHeaders,
  validateFilename,
  validateFolderPath,
  validateUploadPath,
} from './shared.js';

const CDP_PROTOCOL_VERSION = '1.3';
const NORMALIZE_STYLE_ID = '__rmfakecloud_pdf_normalize_v1__';
const CENTER_STYLE_ID = '__rmfakecloud_pdf_center_v1__';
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

function buildNormalizeCss(marginInches) {
  return `
    @page {
      margin: ${marginInches}in !important;
    }
    html, body {
      width: 100% !important;
      max-width: none !important;
      min-width: 0 !important;
      height: auto !important;
      min-height: 0 !important;
      max-height: none !important;
      margin: 0 !important;
      padding-left: 0 !important;
      padding-right: 0 !important;
      overflow: visible !important;
      overflow-x: visible !important;
      overflow-y: visible !important;
      transform: none !important;
      zoom: 1 !important;
      box-sizing: border-box !important;
      scroll-behavior: auto !important;
    }
    [data-rmfc-unclip="1"] {
      height: auto !important;
      min-height: 0 !important;
      max-height: none !important;
      overflow: visible !important;
      overflow-x: visible !important;
      overflow-y: visible !important;
      transform: none !important;
      contain: none !important;
    }
    [data-rmfc-unclip-pos="1"] {
      position: static !important;
      inset: auto !important;
      top: auto !important;
      bottom: auto !important;
    }
    [data-rmfc-unclip-flex="1"] {
      display: block !important;
    }
    img, video, canvas, svg {
      max-width: 100% !important;
    }
    pre, code {
      white-space: pre-wrap !important;
      overflow-wrap: anywhere !important;
    }
  `;
}

/* ---------------- Page-Context Helpers (injected via chrome.scripting) ---------------- */

function injectStyleTag(styleId, cssText) {
  let style = document.getElementById(styleId);
  if (!style) {
    style = document.createElement('style');
    style.id = styleId;
    (document.head || document.documentElement).appendChild(style);
  }
  style.textContent = cssText;
  return true;
}

function inspectPdfHintInPage() {
  const contentType = document.contentType || '';
  let embeddedPdfUrl = '';
  const embed = document.querySelector('embed[type="application/pdf"], embed[src*=".pdf" i]');
  if (embed && embed.src) {
    embeddedPdfUrl = embed.src;
  } else {
    const obj = document.querySelector('object[type="application/pdf"], object[data*=".pdf" i]');
    if (obj && obj.data) {
      embeddedPdfUrl = obj.data;
    } else {
      const iframe = document.querySelector('iframe[src*=".pdf" i]');
      if (iframe && iframe.src) {
        embeddedPdfUrl = iframe.src;
      }
    }
  }
  return { contentType, embeddedPdfUrl };
}

async function preparePageForFullCapture(
  normalizeStyleId,
  normalizeCss,
  declutterStyleId,
  declutterCss,
  printableHeightPx,
  maxPages,
) {
  const savedScrollX = window.scrollX || document.documentElement.scrollLeft || 0;
  const savedScrollY = window.scrollY || document.documentElement.scrollTop || 0;

  // 1. Trigger lazy images eagerly before scrolling
  const imgs = Array.from(document.querySelectorAll('img'));
  for (const img of imgs) {
    if (img.loading === 'lazy') {
      img.setAttribute('data-rmfc-orig-loading', 'lazy');
      img.loading = 'eager';
    }
  }

  // 2. Detect viewport-locked / scrollable app containers before unclipping
  const vh = Math.max(window.innerHeight || 800, 400);
  const vw = Math.max(window.innerWidth || 800, 320);
  const skipTags = new Set(['TEXTAREA', 'SELECT', 'INPUT', 'OPTION', 'CODE', 'PRE', 'SCRIPT', 'STYLE']);
  const scrollContainers = [];

  const allEls = document.body ? Array.from(document.body.querySelectorAll('*')) : [];
  for (const el of allEls) {
    if (!el || skipTags.has(el.tagName)) continue;
    const cs = window.getComputedStyle(el);
    if (!cs || cs.display === 'none' || cs.visibility === 'hidden') continue;

    // Neutralize sticky bars and small fixed toolbars so they don't repeat over every PDF page
    if (cs.position === 'sticky') {
      el.setAttribute('data-rmfc-unclip-pos', '1');
    } else if (cs.position === 'fixed') {
      const rect = el.getBoundingClientRect();
      if (rect.height > 0 && rect.height <= vh * 0.3) {
        el.setAttribute('data-rmfc-unclip-pos', '1');
      }
    }

    const overflowY = cs.overflowY || cs.overflow;
    const isScrollableOverflow =
      overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'hidden' || overflowY === 'clip';
    if (
      isScrollableOverflow &&
      el.clientHeight >= 120 &&
      el.scrollHeight > el.clientHeight + 48
    ) {
      const rect = el.getBoundingClientRect();
      // Only unlock substantial content containers (not tiny widgets/tooltips)
      if (rect.width >= vw * 0.25 || el.scrollHeight > vh * 0.75) {
        scrollContainers.push(el);
        let cur = el;
        while (cur && cur !== document.documentElement) {
          cur.setAttribute('data-rmfc-unclip', '1');
          const curCs = window.getComputedStyle(cur);
          if (curCs) {
            if (curCs.position === 'fixed' || curCs.position === 'absolute') {
              const curRect = cur.getBoundingClientRect();
              if (curRect.height >= vh * 0.4 && curRect.width >= vw * 0.35) {
                cur.setAttribute('data-rmfc-unclip-pos', '1');
              }
            }
            const isColumnFlex =
              (curCs.display === 'flex' || curCs.display === 'inline-flex') &&
              curCs.flexDirection.startsWith('column');
            const isSingleColGrid =
              (curCs.display === 'grid' || curCs.display === 'inline-grid') &&
              curCs.gridTemplateColumns.trim().split(/\s+/).length <= 1;
            if (isColumnFlex || isSingleColGrid) {
              cur.setAttribute('data-rmfc-unclip-flex', '1');
            }
          }
          cur = cur.parentElement;
        }
      }
    }
  }

  // 3. Inject full-page normalization (and optional declutter) CSS
  const addStyle = (id, css) => {
    let el = document.getElementById(id);
    if (!el) {
      el = document.createElement('style');
      el.id = id;
      (document.head || document.documentElement).appendChild(el);
    }
    el.textContent = css;
  };
  addStyle(normalizeStyleId, normalizeCss);
  if (declutterStyleId && declutterCss) {
    addStyle(declutterStyleId, declutterCss);
  }

  // 4. Reset scroll offsets and sweep down the full page so IntersectionObservers & lazy blocks render
  for (const sc of scrollContainers) {
    try {
      sc.scrollTop = 0;
      sc.scrollLeft = 0;
    } catch {}
  }

  const getDocHeight = () =>
    Math.max(
      document.documentElement ? document.documentElement.scrollHeight : 0,
      document.body ? document.body.scrollHeight : 0,
    );
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const heightSamples = [getDocHeight()];
  const maxTargetHeight =
    maxPages && maxPages > 0
      ? maxPages * Math.max(400, Number(printableHeightPx) || 850) + vh
      : Infinity;

  let y = 0;
  let stepsDone = 0;
  const maxSteps = 28;
  while (stepsDone < maxSteps) {
    const totalHeight = getDocHeight();
    const limitY = Math.min(totalHeight, maxTargetHeight);
    if (y >= limitY) break;
    const step = Math.max(vh, Math.ceil(limitY / 18));
    y = Math.min(limitY, y + step);
    window.scrollTo({ left: 0, top: y, behavior: 'instant' });
    stepsDone += 1;
    await sleep(45);
    const afterH = getDocHeight();
    heightSamples.push(afterH);
    if (y >= totalHeight && afterH <= totalHeight + 100) {
      await sleep(160);
      const settledH = getDocHeight();
      heightSamples.push(settledH);
      if (settledH <= afterH + 200) {
        break;
      }
    }
  }
  window.scrollTo({ left: 0, top: 0, behavior: 'instant' });

  // 5. Wait briefly for newly triggered images to finish loading (bounded to 1.2s)
  const pendingImgs = Array.from(document.querySelectorAll('img')).filter(
    (img) => img.src && !img.complete,
  );
  if (pendingImgs.length > 0) {
    await Promise.race([
      Promise.all(
        pendingImgs.slice(0, 40).map(
          (img) =>
            new Promise((resolve) => {
              img.addEventListener('load', resolve, { once: true });
              img.addEventListener('error', resolve, { once: true });
            }),
        ),
      ),
      sleep(1200),
    ]);
  }

  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  return { savedScrollX, savedScrollY, heightSamples };
}

async function waitTwoFrames() {
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  return true;
}

function measureVisibleContentBounds() {
  window.scrollTo(0, 0);
  const scrollX = window.scrollX || 0;
  let minLeft = Infinity;
  let maxRight = -Infinity;
  let measuredCount = 0;

  const isVisibleElement = (el) => {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    const cs = window.getComputedStyle(el);
    if (!cs) return false;
    if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) {
      return false;
    }
    if (cs.clip === 'rect(0px, 0px, 0px, 0px)' || cs.clipPath === 'inset(50%)') {
      return false;
    }
    return true;
  };

  const recordRect = (rect) => {
    if (!rect || rect.width < 2 || rect.height < 2) return;
    // Ignore screen-reader-only 1px/2px boxes or elements intentionally hidden far off-screen
    if (rect.width <= 2 && rect.height <= 2) return;
    const left = rect.left + scrollX;
    const right = rect.right + scrollX;
    if (right <= 0 || left < -500) return;
    if (left < minLeft) minLeft = left;
    if (right > maxRight) maxRight = right;
    measuredCount += 1;
  };

  // Measure visible text nodes across the entire document
  if (document.body) {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    let node;
    let inspectedText = 0;
    while ((node = walker.nextNode()) && inspectedText < 2500) {
      if (!node.nodeValue || !node.nodeValue.trim()) continue;
      const parent = node.parentElement;
      if (!parent || parent.tagName === 'SCRIPT' || parent.tagName === 'STYLE' || parent.tagName === 'NOSCRIPT') {
        continue;
      }
      if (!isVisibleElement(parent)) continue;
      inspectedText += 1;
      try {
        range.selectNodeContents(node);
        const rects = range.getClientRects();
        for (let i = 0; i < rects.length && i < 6; i += 1) {
          recordRect(rects[i]);
        }
      } catch {}
    }

    // Measure visible media, diagrams, tables, code blocks, and embeds
    const mediaEls = document.body.querySelectorAll('img, svg, table, pre, canvas, video, figure, blockquote');
    const maxMedia = Math.min(mediaEls.length, 600);
    for (let i = 0; i < maxMedia; i += 1) {
      const el = mediaEls[i];
      if (!isVisibleElement(el)) continue;
      recordRect(el.getBoundingClientRect());
    }
  }

  const scrollWidth = Math.max(
    document.documentElement ? document.documentElement.scrollWidth : 0,
    document.body ? document.body.scrollWidth : 0,
  );
  const scrollHeight = Math.max(
    document.documentElement ? document.documentElement.scrollHeight : 0,
    document.body ? document.body.scrollHeight : 0,
  );

  return {
    hasMeasuredContent: measuredCount > 0 && Number.isFinite(minLeft) && Number.isFinite(maxRight) && maxRight > minLeft,
    minLeft: Number.isFinite(minLeft) ? minLeft : 0,
    maxRight: Number.isFinite(maxRight) ? maxRight : scrollWidth,
    scrollWidth,
    scrollHeight,
    measuredCount,
  };
}

function restorePageAfterCapture(styleIds, savedScrollX, savedScrollY) {
  for (const id of styleIds) {
    const el = document.getElementById(id);
    if (el) el.remove();
  }

  for (const attr of ['data-rmfc-unclip', 'data-rmfc-unclip-pos', 'data-rmfc-unclip-flex']) {
    const els = document.querySelectorAll(`[${attr}]`);
    for (const el of els) {
      el.removeAttribute(attr);
    }
  }

  const lazyImgs = document.querySelectorAll('img[data-rmfc-orig-loading="lazy"]');
  for (const img of lazyImgs) {
    img.loading = 'lazy';
    img.removeAttribute('data-rmfc-orig-loading');
  }

  if (typeof savedScrollX === 'number' && typeof savedScrollY === 'number') {
    window.scrollTo(savedScrollX, savedScrollY);
  }
  return true;
}

/* ---------------- CDP Stream Reader ---------------- */

async function readPdfFromPrintResult(debuggee, result) {
  if (result && result.stream) {
    const handle = result.stream;
    const chunks = [];
    const textEncoder = new TextEncoder();
    try {
      while (true) {
        const chunkRes = await chrome.debugger.sendCommand(debuggee, 'IO.read', {
          handle,
          size: 1024 * 1024,
        });
        if (chunkRes && chunkRes.data) {
          if (chunkRes.base64Encoded) {
            chunks.push(base64ToUint8Array(chunkRes.data));
          } else {
            chunks.push(textEncoder.encode(chunkRes.data));
          }
        }
        if (!chunkRes || chunkRes.eof) break;
      }
    } finally {
      try {
        await chrome.debugger.sendCommand(debuggee, 'IO.close', { handle });
      } catch {}
    }
    const pdfBytes = concatUint8Arrays(chunks);
    if (pdfBytes.byteLength === 0) {
      throw new Error('Chrome returned an empty streamed PDF from Page.printToPDF.');
    }
    return pdfBytes;
  }

  if (result && result.data) {
    return base64ToUint8Array(result.data);
  }

  throw new Error('Chrome returned an empty PDF document from Page.printToPDF.');
}

/* ---------------- Main Capture Pipeline ---------------- */

const activeJobTabs = new Set();

async function publishStatus(status) {
  await savePushStatus(status);
  try {
    await chrome.runtime.sendMessage({ type: 'JOB_STATUS_UPDATE', status });
  } catch {
    // Popup may be closed while upload continues in background
  }
}

async function captureActiveTabPdf(tabId, pageUrl, options = {}) {
  const paperFormat = options.paperFormat || 'remarkable-paper-pro';
  const maxPages =
    typeof options.maxPages === 'number' && Number.isFinite(options.maxPages) && options.maxPages >= 1
      ? Math.min(500, Math.floor(options.maxPages))
      : null;
  const ignoreInfiniteScrollWarning = Boolean(options.ignoreInfiniteScrollWarning);

  // 0. Detect direct / embedded PDF first so original vector PDFs bypass viewer chrome
  let fallbackNote = '';
  let domHint = null;
  if (chrome.scripting) {
    try {
      const hintRes = await chrome.scripting.executeScript({
        target: { tabId },
        func: inspectPdfHintInPage,
      });
      domHint = hintRes && hintRes[0] ? hintRes[0].result : null;
    } catch {}
  }

  const pdfCandidate = detectPdfUrlCandidate(pageUrl, domHint);
  if (pdfCandidate.isPdf && pdfCandidate.pdfUrl) {
    const directRes = await tryFetchDirectPdf(pdfCandidate.pdfUrl);
    if (directRes.ok && directRes.pdfBytes) {
      return {
        pdfBytes: directRes.pdfBytes,
        debuggerDetached: true,
        captureMode: 'direct-pdf',
        paperFormat,
      };
    }
    fallbackNote = `Direct PDF retrieval fell back to full-page Chrome capture (${
      directRes.reason || 'restricted by source host'
    }).`;
  }

  const debuggee = { tabId };
  let attached = false;
  let mediaEmulated = false;
  let metricsOverridden = false;
  let pagePrepared = false;
  let savedScroll = { savedScrollX: 0, savedScrollY: 0, heightSamples: [] };

  const dims = getPrintableDimensions({ ...options, paperFormat });
  const effectiveMedia = options.mediaMode === 'screen' ? 'screen' : 'print';

  try {
    // 1. Attach chrome.debugger using CDP 1.3 & enable Page domain
    await chrome.debugger.attach(debuggee, CDP_PROTOCOL_VERSION);
    attached = true;
    await chrome.debugger.sendCommand(debuggee, 'Page.enable');

    // 2. Apply print/screen media emulation BEFORE measuring so measurement matches exact print CSS
    await chrome.debugger.sendCommand(debuggee, 'Emulation.setEmulatedMedia', {
      media: effectiveMedia,
    });
    mediaEmulated = true;

    // 3. Normalize viewport to exact printable width & 1.0 DPR so responsive layouts reflow cleanly
    await chrome.debugger.sendCommand(debuggee, 'Emulation.setDeviceMetricsOverride', {
      width: dims.printableWidthPx,
      height: 1000,
      deviceScaleFactor: 1,
      mobile: false,
      screenWidth: dims.printableWidthPx,
      screenHeight: 1000,
    });
    metricsOverridden = true;

    // 4. Unclip full-page scroll containers, sweep lazy content, and probe for infinite scroll
    let layout = {
      scale: 1,
      effectiveLayoutWidth: dims.printableWidthPx,
      shiftX: 0,
      contentWidth: dims.printableWidthPx,
    };
    let infiniteScroll = null;

    if (chrome.scripting) {
      try {
        const prepResults = await chrome.scripting.executeScript({
          target: { tabId },
          func: preparePageForFullCapture,
          args: [
            NORMALIZE_STYLE_ID,
            buildNormalizeCss(dims.margin),
            options.declutter ? DECLUTTER_STYLE_ID : '',
            options.declutter ? DECLUTTER_CSS : '',
            dims.printableHeightPx,
            maxPages,
          ],
        });
        pagePrepared = true;
        if (prepResults && prepResults[0] && prepResults[0].result) {
          savedScroll = prepResults[0].result;
        }

        infiniteScroll = evaluateInfiniteScrollProbe(
          savedScroll.heightSamples || [],
          dims.printableHeightPx,
        );
        if (infiniteScroll.detected && !ignoreInfiniteScrollWarning && !maxPages) {
          return {
            pausedForInfiniteScroll: true,
            infiniteScroll,
            estimatedPages: infiniteScroll.estimatedPages,
            debuggerDetached: true,
            captureMode: fallbackNote ? 'cdp-fallback' : 'cdp-full-page',
            fallbackNote: fallbackNote || undefined,
            paperFormat,
          };
        }

        // 5. Measure actual full-page visible content bounds (not just viewport!)
        const m1 = await chrome.scripting.executeScript({
          target: { tabId },
          func: measureVisibleContentBounds,
        });
        const bounds1 = m1 && m1[0] ? m1[0].result : null;
        layout = computeCenteredPrintLayout(bounds1, dims.printableWidthPx);

        // 6. If wide non-responsive content requires scaling, widen viewport to effectiveLayoutWidth & re-measure
        if (layout.scale < 1 && layout.effectiveLayoutWidth > dims.printableWidthPx) {
          await chrome.debugger.sendCommand(debuggee, 'Emulation.setDeviceMetricsOverride', {
            width: layout.effectiveLayoutWidth,
            height: 1000,
            deviceScaleFactor: 1,
            mobile: false,
            screenWidth: layout.effectiveLayoutWidth,
            screenHeight: 1000,
          });
          await chrome.scripting.executeScript({
            target: { tabId },
            func: waitTwoFrames,
          });

          const m2 = await chrome.scripting.executeScript({
            target: { tabId },
            func: measureVisibleContentBounds,
          });
          const bounds2 = m2 && m2[0] ? m2[0].result : null;
          const layout2 = computeCenteredPrintLayout(bounds2, dims.printableWidthPx);
          layout = {
            scale: Math.min(layout.scale, layout2.scale),
            effectiveLayoutWidth: Math.max(layout.effectiveLayoutWidth, layout2.effectiveLayoutWidth),
            shiftX: layout2.shiftX,
            contentWidth: layout2.contentWidth,
          };
        }

        // 7. Apply pagination-safe horizontal centering offset if content is shifted off-center
        if (layout.shiftX !== 0) {
          await chrome.scripting.executeScript({
            target: { tabId },
            func: injectStyleTag,
            args: [
              CENTER_STYLE_ID,
              `body { position: relative !important; left: ${layout.shiftX}px !important; }`,
            ],
          });
          await chrome.scripting.executeScript({
            target: { tabId },
            func: waitTwoFrames,
          });
        }
      } catch {
        // If scripting is restricted on an unusual frame, still proceed cleanly with CDP metrics & printToPDF
      }
    }

    // 8. Clear device metrics override before printing so Blink uses its native unlimited multi-page print layout
    if (metricsOverridden) {
      try {
        await chrome.debugger.sendCommand(debuggee, 'Emulation.clearDeviceMetricsOverride');
      } catch {}
      metricsOverridden = false;
    }

    // 9. Generate full-document centered & scaled PDF via Page.printToPDF (streamed to avoid IPC size caps)
    const printParams = buildPrintToPdfParams({
      ...options,
      paperFormat,
      maxPages,
      scale: layout.scale,
      transferMode: 'ReturnAsStream',
    });
    const result = await chrome.debugger.sendCommand(debuggee, 'Page.printToPDF', printParams);
    const pdfBytes = await readPdfFromPrintResult(debuggee, result);

    return {
      pdfBytes,
      debuggerDetached: true,
      captureMode: fallbackNote ? 'cdp-fallback' : 'cdp-full-page',
      fallbackNote: fallbackNote || undefined,
      cappedAtPages: maxPages,
      estimatedPages: infiniteScroll ? infiniteScroll.estimatedPages : undefined,
      infiniteScroll: infiniteScroll || undefined,
      paperFormat,
    };
  } finally {
    // Always restore injected styles, unclipped attributes, lazy attributes, and scroll position
    if (pagePrepared && chrome.scripting) {
      try {
        await chrome.scripting.executeScript({
          target: { tabId },
          func: restorePageAfterCapture,
          args: [
            [NORMALIZE_STYLE_ID, CENTER_STYLE_ID, DECLUTTER_STYLE_ID],
            savedScroll.savedScrollX,
            savedScroll.savedScrollY,
          ],
        });
      } catch {}
    }

    if (attached && metricsOverridden) {
      try {
        await chrome.debugger.sendCommand(debuggee, 'Emulation.clearDeviceMetricsOverride');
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
      message: 'Capturing full webpage PDF...',
      updatedAt: Date.now(),
    });

    const captured = await captureActiveTabPdf(
      payload.tabId,
      targetTab && targetTab.url ? targetTab.url : '',
      payload.captureOptions || {},
    );

    if (captured.pausedForInfiniteScroll && captured.infiniteScroll) {
      const warnStatus = {
        phase: 'infinite-scroll-warning',
        jobId,
        tabId: payload.tabId,
        filename: safeFilename,
        folder: normalizedFolder,
        debuggerDetached: true,
        captureMode: captured.captureMode,
        fallbackNote: captured.fallbackNote,
        paperFormat: captured.paperFormat,
        infiniteScroll: captured.infiniteScroll,
        message: `Infinite-scroll feed detected (expanded ${captured.infiniteScroll.growthEvents} times to ~${captured.infiniteScroll.estimatedPages} pages).`,
        updatedAt: Date.now(),
      };
      await publishStatus(warnStatus);
      return warnStatus;
    }

    const { pdfBytes, debuggerDetached } = captured;

    await publishStatus({
      phase: 'uploading',
      jobId,
      tabId: payload.tabId,
      filename: safeFilename,
      folder: normalizedFolder,
      sizeBytes: pdfBytes.byteLength,
      debuggerDetached,
      captureMode: captured.captureMode,
      fallbackNote: captured.fallbackNote,
      cappedAtPages: captured.cappedAtPages,
      paperFormat: captured.paperFormat,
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
        captureMode: captured.captureMode,
        fallbackNote: captured.fallbackNote,
        cappedAtPages: captured.cappedAtPages,
        paperFormat: captured.paperFormat,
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
      captureMode: captured.captureMode,
      fallbackNote: captured.fallbackNote,
      cappedAtPages: captured.cappedAtPages,
      paperFormat: captured.paperFormat,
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
