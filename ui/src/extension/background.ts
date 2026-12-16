import {
  buildCdpPrintParams,
  CHROME_PDF_VIEWER_EXTENSION_ID,
  computeCenteredPrintLayout,
  detectPdfUrlCandidate,
  evaluateInfiniteScrollProbe,
  getPrintableFormatMetrics,
  isValidPdfBytes,
  RmfakecloudUploadError,
  testRmfakecloudConnection,
  tryFetchDirectPdf,
  uploadPdfToRmfakecloud,
  type ContentBoundsInput,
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
  CaptureMode,
  CaptureOptions,
  ExtensionSettings,
  ForkUploadAdaptation,
  InfiniteScrollReport,
  PaperFormat,
  PdfExtractionStrategy,
  PushJobStatus,
} from "./types";

interface ChromeDebuggerTarget {
  tabId: number;
}

export type DebuggerEventListener = (
  source: ChromeDebuggerTarget,
  method: string,
  params?: Record<string, unknown>
) => void;

export interface DebuggerAdapter {
  attach: (target: ChromeDebuggerTarget, version: string) => Promise<void>;
  sendCommand: (
    target: ChromeDebuggerTarget,
    method: string,
    params?: Record<string, unknown>
  ) => Promise<Record<string, unknown>>;
  detach: (target: ChromeDebuggerTarget) => Promise<void>;
  onEvent?: (listener: DebuggerEventListener) => void;
  offEvent?: (listener: DebuggerEventListener) => void;
}

export interface PagePrepResult {
  savedScrollX: number;
  savedScrollY: number;
  heightSamples: number[];
  scrollWidth: number;
  scrollHeight: number;
}

export interface PagePdfDomHint {
  contentType?: string;
  embeddedPdfUrl?: string;
  isPdfViewer?: boolean;
}

export interface InTabPdfFetchResult {
  ok: boolean;
  pdfBytes?: Uint8Array;
  httpStatus?: number;
  contentType?: string;
  reason?: string;
}

export interface ScriptAdapter {
  inspectPdfHint?: (tabId: number) => Promise<PagePdfDomHint | null>;
  fetchPdfInTab?: (tabId: number, pdfUrl: string) => Promise<InTabPdfFetchResult>;
  prepareAndProbePage: (
    tabId: number,
    args: {
      marginInches: number;
      printableHeightPx: number;
      declutter: boolean;
      maxPages: number | null;
    }
  ) => Promise<PagePrepResult>;
  measureVisibleBounds: (tabId: number) => Promise<ContentBoundsInput | null>;
  applyCenterShift: (tabId: number, shiftX: number) => Promise<void>;
  waitForLayoutSettle: (tabId: number) => Promise<void>;
  restorePage: (
    tabId: number,
    savedScrollX: number,
    savedScrollY: number
  ) => Promise<void>;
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
    onEvent?: {
      addListener: (cb: DebuggerEventListener) => void;
      removeListener: (cb: DebuggerEventListener) => void;
    };
  };
  scripting?: {
    executeScript: <TArgs extends unknown[], TResult>(details: {
      target: { tabId: number };
      world?: "MAIN" | "ISOLATED";
      func: (...args: TArgs) => TResult | Promise<TResult>;
      args?: TArgs;
    }) => Promise<Array<{ result?: TResult }>>;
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

const NORMALIZE_STYLE_ID = "__rmfakecloud_pdf_normalize_v1__";
const CENTER_STYLE_ID = "__rmfakecloud_pdf_center_v1__";
const DECLUTTER_STYLE_ID = "__rmfakecloud_pdf_declutter_v1__";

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

function buildNormalizeCss(marginInches: number): string {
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
    onEvent: dbg.onEvent
      ? (listener) => dbg.onEvent?.addListener(listener)
      : undefined,
    offEvent: dbg.onEvent
      ? (listener) => dbg.onEvent?.removeListener(listener)
      : undefined,
  };
}

function createChromeScriptAdapter(): ScriptAdapter | undefined {
  const ch = getChromeBg();
  if (!ch?.scripting?.executeScript) return undefined;
  const scripting = ch.scripting;

  return {
    async inspectPdfHint(tabId) {
      const res = await scripting.executeScript({
        target: { tabId },
        func: (chromePdfExtId: string) => {
          const contentType = document.contentType || "";
          let embeddedPdfUrl = "";
          let isPdfViewer = contentType.toLowerCase().includes("application/pdf");

          const embed = document.querySelector(
            'embed[type="application/pdf"], embed[src*=".pdf" i], embed[name="plugin"]'
          ) as HTMLEmbedElement | null;
          if (embed) {
            const rawSrc = embed.getAttribute("src") || embed.src || "";
            if (
              rawSrc.includes(chromePdfExtId) ||
              embed.type === "application/pdf" ||
              embed.getAttribute("name") === "plugin"
            ) {
              const rect = embed.getBoundingClientRect();
              if (
                document.body &&
                document.body.children.length <= 2 &&
                rect.width >= window.innerWidth * 0.7 &&
                rect.height >= window.innerHeight * 0.7
              ) {
                isPdfViewer = true;
              }
            }
            if (rawSrc && /^https?:\/\//i.test(rawSrc)) {
              embeddedPdfUrl = rawSrc;
            }
          }

          if (!embeddedPdfUrl) {
            const obj = document.querySelector(
              'object[type="application/pdf"], object[data*=".pdf" i]'
            ) as HTMLObjectElement | null;
            if (obj?.data && /^https?:\/\//i.test(obj.data)) {
              embeddedPdfUrl = obj.data;
            } else {
              const iframe = document.querySelector(
                'iframe[src*=".pdf" i], iframe[src*="' + chromePdfExtId + '"]'
              ) as HTMLIFrameElement | null;
              if (iframe?.src) {
                if (iframe.src.includes(chromePdfExtId)) {
                  isPdfViewer = true;
                } else if (/^https?:\/\//i.test(iframe.src)) {
                  embeddedPdfUrl = iframe.src;
                }
              }
            }
          }

          return { contentType, embeddedPdfUrl, isPdfViewer };
        },
        args: [CHROME_PDF_VIEWER_EXTENSION_ID],
      });
      return res?.[0]?.result ?? null;
    },

    async fetchPdfInTab(tabId, pdfUrl) {
      const runInWorld = async (world?: "MAIN" | "ISOLATED") => {
        const res = await scripting.executeScript({
          target: { tabId },
          ...(world ? { world } : {}),
          func: async (targetUrl: string) => {
            const candidate =
              targetUrl ||
              (
                document.querySelector(
                  'embed[type="application/pdf"][src^="http"], iframe[src*=".pdf" i]'
                ) as (HTMLEmbedElement | HTMLIFrameElement) | null
              )?.src ||
              window.location.href;

            const tryFetch = async (cacheMode: RequestCache) => {
              const resp = await fetch(candidate, {
                method: "GET",
                credentials: "include",
                cache: cacheMode,
                headers: { Accept: "application/pdf, application/octet-stream;q=0.9, */*;q=0.1" },
              });
              const contentType = resp.headers.get("content-type") || "";
              if (!resp.ok) {
                return {
                  ok: false as const,
                  httpStatus: resp.status,
                  contentType,
                  reason: `In-tab fetch returned HTTP ${resp.status}`,
                };
              }
              const bytes = new Uint8Array(await resp.arrayBuffer());
              let hasPdfHeader = false;
              const limit = Math.min(bytes.byteLength - 4, 1024);
              for (let i = 0; i <= limit; i += 1) {
                if (
                  bytes[i] === 0x25 &&
                  bytes[i + 1] === 0x50 &&
                  bytes[i + 2] === 0x44 &&
                  bytes[i + 3] === 0x46 &&
                  bytes[i + 4] === 0x2d
                ) {
                  hasPdfHeader = true;
                  break;
                }
              }
              if (!hasPdfHeader) {
                return {
                  ok: false as const,
                  httpStatus: resp.status,
                  contentType,
                  reason: contentType
                    ? `In-tab fetch returned ${contentType} instead of PDF bytes`
                    : "In-tab fetch did not return PDF bytes",
                };
              }
            const chunks: string[] = [];
              const step = 0x8000;
              for (let i = 0; i < bytes.byteLength; i += step) {
                const slice = bytes.subarray(i, Math.min(i + step, bytes.byteLength));
                let s = "";
                for (let j = 0; j < slice.length; j += 1) {
                  s += String.fromCharCode(slice[j]);
                }
                chunks.push(s);
              }
              return {
                ok: true as const,
                base64: btoa(chunks.join("")),
                httpStatus: resp.status,
                contentType,
              };
            };

            try {
              const cached = await tryFetch("force-cache");
              if (cached.ok) return cached;
              return cached;
            } catch (err) {
              return {
                ok: false as const,
                httpStatus: undefined,
                contentType: undefined,
                reason:
                  err instanceof Error
                    ? err.message
                    : "In-tab fetch blocked by browser policy",
              };
            }
          },
          args: [pdfUrl],
        });
        return (
          res?.[0]?.result ?? {
            ok: false as const,
            httpStatus: undefined,
            contentType: undefined,
            reason: "No script result",
          }
        );
      };

      try {
        let raw = await runInWorld("MAIN").catch(() => runInWorld("ISOLATED"));
        if (!raw.ok && !raw.httpStatus) {
          raw = await runInWorld("ISOLATED").catch(() => raw);
        }
        if (raw.ok && "base64" in raw && typeof raw.base64 === "string") {
          const decoded = decodeBase64ToBytes(raw.base64);
          if (isValidPdfBytes(decoded)) {
            return {
              ok: true,
              pdfBytes: decoded,
              httpStatus: raw.httpStatus,
              contentType: raw.contentType,
            };
          }
        }
        return {
          ok: false,
          httpStatus: raw.httpStatus,
          contentType: raw.contentType,
          reason: raw.reason || "In-tab PDF fetch failed",
        };
      } catch (err) {
        return {
          ok: false,
          reason:
            err instanceof Error
              ? err.message
              : "Chrome blocked script injection on this PDF tab",
        };
      }
    },

    async prepareAndProbePage(tabId, args) {
      const res = await scripting.executeScript({
        target: { tabId },
        func: async (
          normalizeId: string,
          normalizeCss: string,
          declutterId: string,
          declutterCss: string,
          printableHeightPx: number,
          maxPages: number | null
        ) => {
          const savedScrollX = window.scrollX || document.documentElement.scrollLeft || 0;
          const savedScrollY = window.scrollY || document.documentElement.scrollTop || 0;

          const imgs = Array.from(document.querySelectorAll("img"));
          for (const img of imgs) {
            if (img.loading === "lazy") {
              img.setAttribute("data-rmfc-orig-loading", "lazy");
              img.loading = "eager";
            }
          }

          const vh = Math.max(window.innerHeight || 800, 400);
          const vw = Math.max(window.innerWidth || 800, 320);
          const skipTags = new Set([
            "TEXTAREA",
            "SELECT",
            "INPUT",
            "OPTION",
            "CODE",
            "PRE",
            "SCRIPT",
            "STYLE",
          ]);
          const scrollContainers: HTMLElement[] = [];

          const allEls = document.body
            ? Array.from(document.body.querySelectorAll<HTMLElement>("*"))
            : [];
          for (const el of allEls) {
            if (!el || skipTags.has(el.tagName)) continue;
            const cs = window.getComputedStyle(el);
            if (!cs || cs.display === "none" || cs.visibility === "hidden") continue;

            if (cs.position === "sticky") {
              el.setAttribute("data-rmfc-unclip-pos", "1");
            } else if (cs.position === "fixed") {
              const rect = el.getBoundingClientRect();
              if (rect.height > 0 && rect.height <= vh * 0.3) {
                el.setAttribute("data-rmfc-unclip-pos", "1");
              }
            }

            const overflowY = cs.overflowY || cs.overflow;
            const isClipped =
              overflowY === "auto" ||
              overflowY === "scroll" ||
              overflowY === "hidden" ||
              overflowY === "clip";
            if (
              isClipped &&
              el.clientHeight >= 120 &&
              el.scrollHeight > el.clientHeight + 48
            ) {
              const rect = el.getBoundingClientRect();
              if (rect.width >= vw * 0.25 || el.scrollHeight > vh * 0.75) {
                scrollContainers.push(el);
                let cur: HTMLElement | null = el;
                while (cur && cur !== document.documentElement) {
                  cur.setAttribute("data-rmfc-unclip", "1");
                  const curCs = window.getComputedStyle(cur);
                  if (curCs) {
                    if (curCs.position === "fixed" || curCs.position === "absolute") {
                      const curRect = cur.getBoundingClientRect();
                      if (curRect.height >= vh * 0.4 && curRect.width >= vw * 0.35) {
                        cur.setAttribute("data-rmfc-unclip-pos", "1");
                      }
                    }
                    const isColumnFlex =
                      (curCs.display === "flex" || curCs.display === "inline-flex") &&
                      curCs.flexDirection.startsWith("column");
                    const isSingleColGrid =
                      (curCs.display === "grid" || curCs.display === "inline-grid") &&
                      curCs.gridTemplateColumns.trim().split(/\s+/).length <= 1;
                    if (isColumnFlex || isSingleColGrid) {
                      cur.setAttribute("data-rmfc-unclip-flex", "1");
                    }
                  }
                  cur = cur.parentElement;
                }
              }
            }
          }

          const addStyle = (id: string, css: string) => {
            let styleEl = document.getElementById(id) as HTMLStyleElement | null;
            if (!styleEl) {
              styleEl = document.createElement("style");
              styleEl.id = id;
              (document.head || document.documentElement).appendChild(styleEl);
            }
            styleEl.textContent = css;
          };
          addStyle(normalizeId, normalizeCss);
          if (declutterId && declutterCss) {
            addStyle(declutterId, declutterCss);
          }

          for (const sc of scrollContainers) {
            try {
              sc.scrollTop = 0;
              sc.scrollLeft = 0;
            } catch {
              // ignore scroll reset error
            }
          }

          const getDocHeight = () =>
            Math.max(
              document.documentElement?.scrollHeight || 0,
              document.body?.scrollHeight || 0
            );
          const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
          const heightSamples: number[] = [getDocHeight()];
          const maxTargetHeight =
            maxPages && maxPages > 0
              ? maxPages * Math.max(400, printableHeightPx) + vh
              : Infinity;

          // Sweep top-to-bottom to trigger lazy images & detect infinite-scroll growth
          let y = 0;
          let stepsDone = 0;
          const maxSteps = 28;
          while (stepsDone < maxSteps) {
            const totalHeight = getDocHeight();
            const limitY = Math.min(totalHeight, maxTargetHeight);
            if (y >= limitY) break;
            const step = Math.max(vh, Math.ceil(limitY / 18));
            y = Math.min(limitY, y + step);
            window.scrollTo({ left: 0, top: y, behavior: "instant" as ScrollBehavior });
            stepsDone += 1;
            await sleep(45);
            const afterH = getDocHeight();
            heightSamples.push(afterH);
            if (y >= totalHeight && afterH <= totalHeight + 100) {
              // Extra settle beat at bottom to detect dynamic infinite-scroll append
              await sleep(160);
              const settledH = getDocHeight();
              heightSamples.push(settledH);
              if (settledH <= afterH + 200) {
                break;
              }
            }
          }

          window.scrollTo({ left: 0, top: 0, behavior: "instant" as ScrollBehavior });

          const pendingImgs = Array.from(document.querySelectorAll("img")).filter(
            (img) => img.src && !img.complete
          );
          if (pendingImgs.length > 0) {
            await Promise.race([
              Promise.all(
                pendingImgs.slice(0, 40).map(
                  (img) =>
                    new Promise<void>((resolve) => {
                      img.addEventListener("load", () => resolve(), { once: true });
                      img.addEventListener("error", () => resolve(), { once: true });
                    })
                )
              ),
              sleep(1200),
            ]);
          }

          await new Promise<void>((r) =>
            requestAnimationFrame(() => requestAnimationFrame(() => r()))
          );

          return {
            savedScrollX,
            savedScrollY,
            heightSamples,
            scrollWidth: Math.max(
              document.documentElement?.scrollWidth || 0,
              document.body?.scrollWidth || 0
            ),
            scrollHeight: getDocHeight(),
          };
        },
        args: [
          NORMALIZE_STYLE_ID,
          buildNormalizeCss(args.marginInches),
          args.declutter ? DECLUTTER_STYLE_ID : "",
          args.declutter ? DECLUTTER_CSS : "",
          args.printableHeightPx,
          args.maxPages,
        ],
      });

      return (
        res?.[0]?.result ?? {
          savedScrollX: 0,
          savedScrollY: 0,
          heightSamples: [],
          scrollWidth: 0,
          scrollHeight: 0,
        }
      );
    },

    async measureVisibleBounds(tabId) {
      const res = await scripting.executeScript({
        target: { tabId },
        func: () => {
          window.scrollTo({ left: 0, top: 0, behavior: "instant" as ScrollBehavior });
          const scrollX = window.scrollX || 0;
          let minLeft = Infinity;
          let maxRight = -Infinity;
          let measuredCount = 0;

          const isVisible = (el: Element | null) => {
            if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
            const cs = window.getComputedStyle(el);
            if (!cs) return false;
            if (
              cs.display === "none" ||
              cs.visibility === "hidden" ||
              parseFloat(cs.opacity) === 0
            ) {
              return false;
            }
            if (cs.clip === "rect(0px, 0px, 0px, 0px)" || cs.clipPath === "inset(50%)") {
              return false;
            }
            return true;
          };

          const recordRect = (rect: DOMRect | null) => {
            if (!rect || rect.width < 2 || rect.height < 2) return;
            if (rect.width <= 2 && rect.height <= 2) return;
            const left = rect.left + scrollX;
            const right = rect.right + scrollX;
            if (right <= 0 || left < -500) return;
            if (left < minLeft) minLeft = left;
            if (right > maxRight) maxRight = right;
            measuredCount += 1;
          };

          if (document.body) {
            const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
            const range = document.createRange();
            let node: Node | null;
            let inspected = 0;
            while ((node = walker.nextNode()) && inspected < 2500) {
              if (!node.nodeValue || !node.nodeValue.trim()) continue;
              const parent = node.parentElement;
              if (
                !parent ||
                parent.tagName === "SCRIPT" ||
                parent.tagName === "STYLE" ||
                parent.tagName === "NOSCRIPT"
              ) {
                continue;
              }
              if (!isVisible(parent)) continue;
              inspected += 1;
              try {
                range.selectNodeContents(node);
                const rects = range.getClientRects();
                for (let i = 0; i < rects.length && i < 6; i += 1) {
                  recordRect(rects[i]);
                }
              } catch {
                // ignore range errors on detached nodes
              }
            }

            const media = document.body.querySelectorAll(
              "img, svg, table, pre, canvas, video, figure, blockquote"
            );
            const maxMedia = Math.min(media.length, 600);
            for (let i = 0; i < maxMedia; i += 1) {
              if (!isVisible(media[i])) continue;
              recordRect(media[i].getBoundingClientRect());
            }
          }

          const scrollWidth = Math.max(
            document.documentElement?.scrollWidth || 0,
            document.body?.scrollWidth || 0
          );
          return {
            hasMeasuredContent:
              measuredCount > 0 &&
              Number.isFinite(minLeft) &&
              Number.isFinite(maxRight) &&
              maxRight > minLeft,
            minLeft: Number.isFinite(minLeft) ? minLeft : 0,
            maxRight: Number.isFinite(maxRight) ? maxRight : scrollWidth,
            scrollWidth,
          };
        },
      });
      return res?.[0]?.result ?? null;
    },

    async applyCenterShift(tabId, shiftX) {
      await scripting.executeScript({
        target: { tabId },
        func: (styleId: string, offsetPx: number) => {
          let el = document.getElementById(styleId) as HTMLStyleElement | null;
          if (!el) {
            el = document.createElement("style");
            el.id = styleId;
            (document.head || document.documentElement).appendChild(el);
          }
          el.textContent = `body { position: relative !important; left: ${offsetPx}px !important; }`;
        },
        args: [CENTER_STYLE_ID, shiftX],
      });
    },

    async waitForLayoutSettle(tabId) {
      await scripting.executeScript({
        target: { tabId },
        func: async () => {
          await new Promise<void>((r) =>
            requestAnimationFrame(() => requestAnimationFrame(() => r()))
          );
        },
      });
    },

    async restorePage(tabId, savedScrollX, savedScrollY) {
      await scripting.executeScript({
        target: { tabId },
        func: (styleIds: string[], sx: number, sy: number) => {
          for (const id of styleIds) {
            const el = document.getElementById(id);
            if (el) el.remove();
          }
          for (const attr of [
            "data-rmfc-unclip",
            "data-rmfc-unclip-pos",
            "data-rmfc-unclip-flex",
          ]) {
            const els = document.querySelectorAll(`[${attr}]`);
            for (const el of els) {
              el.removeAttribute(attr);
            }
          }
          const lazyImgs = document.querySelectorAll<HTMLImageElement>(
            'img[data-rmfc-orig-loading="lazy"]'
          );
          for (const img of lazyImgs) {
            img.loading = "lazy";
            img.removeAttribute("data-rmfc-orig-loading");
          }
          window.scrollTo({ left: sx, top: sy, behavior: "instant" as ScrollBehavior });
        },
        args: [
          [NORMALIZE_STYLE_ID, CENTER_STYLE_ID, DECLUTTER_STYLE_ID],
          savedScrollX,
          savedScrollY,
        ],
      });
    },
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

function concatUint8Arrays(chunks: Uint8Array[]): Uint8Array {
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

async function readPdfBytesFromCdpResult(
  target: ChromeDebuggerTarget,
  debuggerAdapter: DebuggerAdapter,
  printResult: Record<string, unknown>
): Promise<Uint8Array> {
  const streamHandle =
    typeof printResult.stream === "string" ? printResult.stream : "";
  if (streamHandle) {
    const chunks: Uint8Array[] = [];
    const textEncoder = new TextEncoder();
    try {
      while (true) {
        const res = await debuggerAdapter.sendCommand(target, "IO.read", {
          handle: streamHandle,
          size: 1024 * 1024,
        });
        const data = typeof res.data === "string" ? res.data : "";
        if (data) {
          chunks.push(
            res.base64Encoded
              ? decodeBase64ToBytes(data)
              : textEncoder.encode(data)
          );
        }
        if (res.eof || !data) break;
      }
    } finally {
      try {
        await debuggerAdapter.sendCommand(target, "IO.close", {
          handle: streamHandle,
        });
      } catch {
        // best-effort stream handle close
      }
    }
    const merged = concatUint8Arrays(chunks);
    if (merged.byteLength === 0) {
      throw new Error("Page.printToPDF returned an empty streamed document.");
    }
    return merged;
  }

  const dataBase64 = typeof printResult.data === "string" ? printResult.data : "";
  if (!dataBase64) {
    throw new Error("Page.printToPDF returned an empty document.");
  }
  return decodeBase64ToBytes(dataBase64);
}

function generateJobId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `job_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export interface CaptureTabPdfOptions {
  pageUrl?: string;
  captureOptions?: Partial<CaptureOptions>;
  scriptAdapter?: ScriptAdapter;
  fetchImpl?: typeof fetch;
}

export interface CaptureTabPdfResult {
  pdfBytes?: Uint8Array;
  debuggerDetached: boolean;
  paperFormat: PaperFormat;
  captureMode: CaptureMode;
  extractionStrategy?: PdfExtractionStrategy;
  fallbackNote?: string;
  cappedAtPages?: number | null;
  estimatedPages?: number;
  infiniteScroll?: InfiniteScrollReport;
  pausedForInfiniteScroll?: boolean;
}

interface CdpFrameTreeNode {
  frame?: { id?: string; url?: string; mimeType?: string };
  resources?: Array<{ url?: string; mimeType?: string; type?: string }>;
  childFrames?: CdpFrameTreeNode[];
}

function collectPdfResourceCandidates(
  node: CdpFrameTreeNode | undefined,
  preferredUrl: string
): Array<{ frameId: string; url: string; priority: number }> {
  const results: Array<{ frameId: string; url: string; priority: number }> = [];
  const seen = new Set<string>();

  const pushUnique = (frameId: string, url: string, priority: number) => {
    if (!frameId || !url) return;
    const key = `${frameId}::${url}`;
    if (seen.has(key)) return;
    seen.add(key);
    results.push({ frameId, url, priority });
  };

  const walk = (n: CdpFrameTreeNode | undefined) => {
    if (!n) return;
    const fid = n.frame?.id || "";
    const furl = n.frame?.url || "";
    const fmime = (n.frame?.mimeType || "").toLowerCase();

    if (fid && furl) {
      if (fmime.includes("application/pdf")) {
        pushUnique(fid, furl, 0);
      } else if (preferredUrl && furl === preferredUrl) {
        pushUnique(fid, furl, 1);
      } else if (/\.pdf(?:$|[?#])/i.test(furl)) {
        pushUnique(fid, furl, 2);
      }
    }

    if (fid && Array.isArray(n.resources)) {
      for (const r of n.resources) {
        const rurl = r?.url || "";
        const rmime = (r?.mimeType || "").toLowerCase();
        if (!rurl) continue;
        if (rmime.includes("application/pdf")) {
          pushUnique(fid, rurl, 0);
        } else if (preferredUrl && rurl === preferredUrl) {
          pushUnique(fid, rurl, 1);
        } else if (/\.pdf(?:$|[?#])/i.test(rurl)) {
          pushUnique(fid, rurl, 2);
        }
      }
    }

    if (Array.isArray(n.childFrames)) {
      for (const child of n.childFrames) walk(child);
    }
  };

  walk(node);

  // Also try main frame with preferredUrl explicitly in case Blink indexed it there
  if (node?.frame?.id && preferredUrl) {
    pushUnique(node.frame.id, preferredUrl, 3);
  }

  return results.sort((a, b) => a.priority - b.priority);
}

/**
 * Strategy C: Extracts raw PDF binary directly from Chrome via CDP (1.3):
 *   C1. Page.getResourceTree + Page.getResourceContent (zero extra network requests —
 *       reads single-use signed PDFs directly from Blink's already-loaded resource cache).
 *   C2. Runtime.evaluate in-tab `force-cache` fetch (works even if chrome.scripting is blocked).
 *   C3. Network.enable + Network.getResponseBody capture (when event hook is supported).
 * Always detaches `chrome.debugger` in `finally`.
 */
async function extractPdfViaCdp(
  tabId: number,
  pdfUrl: string,
  debuggerAdapter: DebuggerAdapter,
  allowNetworkReload: boolean
): Promise<{
  ok: boolean;
  pdfBytes?: Uint8Array;
  strategy?: PdfExtractionStrategy;
  reason?: string;
}> {
  const target: ChromeDebuggerTarget = { tabId };
  let attached = false;
  let activeListener: DebuggerEventListener | null = null;
  const reasons: string[] = [];

  try {
    await debuggerAdapter.attach(target, "1.3");
    attached = true;

    try {
      await debuggerAdapter.sendCommand(target, "Page.enable");
    } catch {
      // Some mocks or viewer targets may not implement Page.enable
    }

    // C1: Read directly from Blink's loaded resource cache (no second HTTP request!)
    try {
      const treeRes = await debuggerAdapter.sendCommand(
        target,
        "Page.getResourceTree"
      );
      const candidates = collectPdfResourceCandidates(
        treeRes.frameTree as CdpFrameTreeNode | undefined,
        pdfUrl
      );
      for (const cand of candidates.slice(0, 4)) {
        try {
          const contentRes = await debuggerAdapter.sendCommand(
            target,
            "Page.getResourceContent",
            { frameId: cand.frameId, url: cand.url }
          );
          const rawContent =
            typeof contentRes.content === "string" ? contentRes.content : "";
          if (!rawContent) continue;
          const bytes = contentRes.base64Encoded
            ? decodeBase64ToBytes(rawContent)
            : new TextEncoder().encode(rawContent);
          if (isValidPdfBytes(bytes)) {
            return {
              ok: true,
              pdfBytes: bytes,
              strategy: "cdp-resource",
            };
          }
        } catch {
          // Try next resource candidate
        }
      }
      reasons.push("CDP resource cache did not contain raw PDF bytes");
    } catch {
      reasons.push("Page.getResourceTree unavailable");
    }

    // C2: Evaluate in-page force-cache fetch via CDP Runtime.evaluate
    if (pdfUrl) {
      try {
        const evalRes = await debuggerAdapter.sendCommand(
          target,
          "Runtime.evaluate",
          {
            expression: `(async () => {
              try {
                const resp = await fetch(${JSON.stringify(pdfUrl)}, {
                  method: "GET",
                  credentials: "include",
                  cache: "force-cache",
                  headers: { Accept: "application/pdf, application/octet-stream;q=0.9, */*;q=0.1" }
                });
                if (!resp.ok) return { ok: false, reason: "HTTP " + resp.status };
                const bytes = new Uint8Array(await resp.arrayBuffer());
                let valid = false;
                const lim = Math.min(bytes.byteLength - 4, 1024);
                for (let i = 0; i <= lim; i += 1) {
                  if (bytes[i] === 0x25 && bytes[i+1] === 0x50 && bytes[i+2] === 0x44 && bytes[i+3] === 0x46 && bytes[i+4] === 0x2d) {
                    valid = true; break;
                  }
                }
                if (!valid) return { ok: false, reason: "Non-PDF response (" + (resp.headers.get("content-type") || "unknown") + ")" };
                const chunks = [];
                const step = 0x8000;
                for (let i = 0; i < bytes.byteLength; i += step) {
                  chunks.push(String.fromCharCode(...bytes.subarray(i, Math.min(i + step, bytes.byteLength))));
                }
                return { ok: true, base64: btoa(chunks.join("")) };
              } catch (e) {
                return { ok: false, reason: e && e.message ? e.message : "Runtime fetch failed" };
              }
            })()`,
            awaitPromise: true,
            returnByValue: true,
          }
        );
        const val = (evalRes.result as { value?: Record<string, unknown> } | undefined)
          ?.value;
        if (val?.ok && typeof val.base64 === "string") {
          const decoded = decodeBase64ToBytes(val.base64);
          if (isValidPdfBytes(decoded)) {
            return {
              ok: true,
              pdfBytes: decoded,
              strategy: "cdp-resource",
            };
          }
        } else if (typeof val?.reason === "string") {
          reasons.push(`CDP Runtime fetch: ${val.reason}`);
        }
      } catch {
        // Runtime.evaluate not supported or blocked
      }
    }

    // C3: CDP Network interception (Network.enable + Page.reload + Network.getResponseBody)
    if (allowNetworkReload && debuggerAdapter.onEvent && debuggerAdapter.offEvent) {
      try {
        await debuggerAdapter.sendCommand(target, "Network.enable");
        const matchedRequestIds = new Set<string>();

        const capturedBytes = await new Promise<Uint8Array | null>((resolve) => {
          let settled = false;
          const finish = (bytes: Uint8Array | null) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(bytes);
          };

          const timer = setTimeout(() => finish(null), 8000);

          activeListener = (source, method, params) => {
            if (source.tabId !== tabId || !params) return;
            if (method === "Network.responseReceived") {
              const reqId = typeof params.requestId === "string" ? params.requestId : "";
              const response = params.response as
                | { url?: string; mimeType?: string; status?: number }
                | undefined;
              const mime = String(response?.mimeType || "").toLowerCase();
              const rUrl = String(response?.url || "");
              const status = Number(response?.status || 0);
              if (
                reqId &&
                status >= 200 &&
                status < 300 &&
                (mime.includes("application/pdf") ||
                  (pdfUrl && rUrl === pdfUrl) ||
                  /\.pdf(?:$|[?#])/i.test(rUrl))
              ) {
                matchedRequestIds.add(reqId);
              }
            } else if (method === "Network.loadingFinished") {
              const reqId = typeof params.requestId === "string" ? params.requestId : "";
              if (!reqId || !matchedRequestIds.has(reqId)) return;
              debuggerAdapter
                .sendCommand(target, "Network.getResponseBody", { requestId: reqId })
                .then((bodyRes) => {
                  const body = typeof bodyRes.body === "string" ? bodyRes.body : "";
                  if (!body) return;
                  const bytes = bodyRes.base64Encoded
                    ? decodeBase64ToBytes(body)
                    : new TextEncoder().encode(body);
                  if (isValidPdfBytes(bytes)) {
                    finish(bytes);
                  }
                })
                .catch(() => {
                  // Body may have been streamed out-of-process by PDFium
                });
            }
          };

          debuggerAdapter.onEvent?.(activeListener);
          debuggerAdapter
            .sendCommand(target, "Page.reload", { ignoreCache: false })
            .catch(() => finish(null));
        });

        if (capturedBytes && isValidPdfBytes(capturedBytes)) {
          return {
            ok: true,
            pdfBytes: capturedBytes,
            strategy: "cdp-network",
          };
        }
        reasons.push("CDP network capture did not receive a readable PDF body");
      } catch {
        reasons.push("CDP Network domain unavailable");
      }
    }

    return {
      ok: false,
      reason: reasons.filter(Boolean).join("; ") || "CDP PDF extraction failed",
    };
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : "CDP PDF extraction failed",
    };
  } finally {
    if (activeListener && debuggerAdapter.offEvent) {
      try {
        debuggerAdapter.offEvent(activeListener);
      } catch {
        // ignore
      }
    }
    if (attached) {
      try {
        await debuggerAdapter.detach(target);
      } catch {
        // best-effort detach
      }
    }
  }
}

/**
 * 1. Detects PDF tabs & embedded PDFs and runs a 3-strategy binary extraction:
 *      Strategy A: In-tab MAIN-world fetch (`credentials: "include"`, `cache: "force-cache"`)
 *      Strategy B: Background fetch with tab referrer & session credentials
 *      Strategy C: CDP `Page.getResourceContent` / `Runtime.evaluate` / `Network.getResponseBody`
 *    If the tab is a confirmed PDF viewer (`application/pdf` / Chrome PDFium shell) and all
 *    3 strategies fail, throws an actionable `PDF_EXTRACTION_FAILED` error instead of printing
 *    a broken black-box `<embed>` viewer screenshot!
 * 2. For regular HTML webpages (or HTML pages with blocked third-party embedded PDFs), attaches
 *    chrome.debugger (1.3), fits horizontal width to Paper Pro / A4 / Letter, sweeps & settles
 *    the full document height, probes for infinite-scroll feeds, centers & scales content,
 *    prints across unlimited (or user-capped) pages, and ALWAYS cleans up & detaches in `finally`.
 */
export async function captureTabPdf(
  tabId: number,
  debuggerAdapter: DebuggerAdapter = createChromeDebuggerAdapter(),
  options: CaptureTabPdfOptions = {}
): Promise<CaptureTabPdfResult> {
  const target: ChromeDebuggerTarget = { tabId };
  const scriptAdapter = options.scriptAdapter ?? createChromeScriptAdapter();
  const paperFormat: PaperFormat =
    options.captureOptions?.paperFormat || "remarkable-paper-pro";
  const landscape = Boolean(options.captureOptions?.landscape);
  const declutter = Boolean(options.captureOptions?.declutter);
  const printBackground = options.captureOptions?.printBackground !== false;
  const mediaMode = options.captureOptions?.mediaMode === "screen" ? "screen" : "print";
  const maxPages =
    typeof options.captureOptions?.maxPages === "number" &&
    Number.isFinite(options.captureOptions.maxPages) &&
    options.captureOptions.maxPages >= 1
      ? Math.min(500, Math.floor(options.captureOptions.maxPages))
      : null;
  const ignoreInfiniteScrollWarning = Boolean(
    options.captureOptions?.ignoreInfiniteScrollWarning
  );

  // Step 1: Detect PDF tabs & embedded PDFs and extract raw PDF binary before touching printToPDF
  let fallbackNote: string | undefined;
  let domHint: PagePdfDomHint | null = null;
  if (scriptAdapter?.inspectPdfHint) {
    try {
      domHint = await scriptAdapter.inspectPdfHint(tabId);
    } catch {
      domHint = null;
    }
  }
  const pdfCandidate = detectPdfUrlCandidate(
    options.pageUrl || "",
    domHint || undefined
  );
  if (pdfCandidate.isPdf) {
    const failureReasons: string[] = [];
    const targetPdfUrl = pdfCandidate.pdfUrl || "";

    // Strategy A: In-tab MAIN-world fetch (shares page cookies, Referer, and HTTP cache)
    if (scriptAdapter?.fetchPdfInTab && targetPdfUrl) {
      const inTabRes = await scriptAdapter.fetchPdfInTab(tabId, targetPdfUrl);
      if (inTabRes.ok && inTabRes.pdfBytes && isValidPdfBytes(inTabRes.pdfBytes)) {
        return {
          pdfBytes: inTabRes.pdfBytes,
          debuggerDetached: true,
          paperFormat,
          captureMode: "direct-pdf",
          extractionStrategy: "in-tab-fetch",
        };
      }
      if (inTabRes.reason) failureReasons.push(inTabRes.reason);
    }

    // Strategy B: Background fetch with force-cache, tab referrer, and session credentials
    if (targetPdfUrl) {
      const bgRes = await tryFetchDirectPdf(targetPdfUrl, {
        fetchImpl: options.fetchImpl,
        referrer: options.pageUrl,
        cache: "force-cache",
      });
      if (bgRes.ok && bgRes.pdfBytes && isValidPdfBytes(bgRes.pdfBytes)) {
        return {
          pdfBytes: bgRes.pdfBytes,
          debuggerDetached: true,
          paperFormat,
          captureMode: "direct-pdf",
          extractionStrategy: "background-fetch",
        };
      }
      if (bgRes.reason) failureReasons.push(bgRes.reason);
    }

    // Strategy C: CDP Page.getResourceTree/getResourceContent, Runtime.evaluate, and Network body
    const cdpRes = await extractPdfViaCdp(
      tabId,
      targetPdfUrl,
      debuggerAdapter,
      pdfCandidate.isConfirmedPdfTab
    );
    if (cdpRes.ok && cdpRes.pdfBytes && isValidPdfBytes(cdpRes.pdfBytes)) {
      return {
        pdfBytes: cdpRes.pdfBytes,
        debuggerDetached: true,
        paperFormat,
        captureMode: "direct-pdf",
        extractionStrategy: cdpRes.strategy || "cdp-resource",
      };
    }
    if (cdpRes.reason) failureReasons.push(cdpRes.reason);

    // CRITICAL: NEVER fall back to Page.printToPDF on a confirmed Chrome PDF viewer tab!
    // Doing so only prints Chrome's dark viewer toolbar ("1 / 16") plus a black <embed> box.
    if (pdfCandidate.isConfirmedPdfTab) {
      const summaryDetail = failureReasons[0]
        ? ` (${failureReasons[0]})`
        : "";
      throw new RmfakecloudUploadError({
        code: "PDF_EXTRACTION_FAILED",
        message: `Could not read the PDF binary from this PDF viewer tab${summaryDetail}. Single-use signed PDF links (such as ScienceDirect/S3 tokens) cannot be re-fetched once expired, and printing Chrome's PDF viewer shell would produce a blank black box.`,
        actionHint:
          "Reload this PDF tab and click Push PDF again, or click Chrome's native Download/Save button and upload the PDF in Documents.",
      });
    }

    // Regular HTML page containing an embedded cross-origin PDF: safe to fall back to full-page HTML capture
    fallbackNote = `Embedded PDF retrieval fell back to full-page Chrome capture (${
      failureReasons[0] || "restricted by source host"
    }).`;
  }

  // Step 2: Full-document multi-page CDP capture with guaranteed finally cleanup
  const metrics = getPrintableFormatMetrics(paperFormat, landscape);
  let attached = false;
  let metricsOverridden = false;
  let pagePrepared = false;
  let savedScrollX = 0;
  let savedScrollY = 0;

  await debuggerAdapter.attach(target, "1.3");
  attached = true;

  try {
    await debuggerAdapter.sendCommand(target, "Emulation.setEmulatedMedia", {
      media: mediaMode,
    });

    let scale = 1;
    let infiniteScroll: InfiniteScrollReport | undefined;
    let estimatedPages: number | undefined;

    if (scriptAdapter) {
      await debuggerAdapter.sendCommand(
        target,
        "Emulation.setDeviceMetricsOverride",
        {
          width: metrics.printableWidthPx,
          height: 1000,
          deviceScaleFactor: 1,
          mobile: false,
          screenWidth: metrics.printableWidthPx,
          screenHeight: 1000,
        }
      );
      metricsOverridden = true;

      const prep = await scriptAdapter.prepareAndProbePage(tabId, {
        marginInches: metrics.margin,
        printableHeightPx: metrics.printableHeightPx,
        declutter,
        maxPages,
      });
      pagePrepared = true;
      savedScrollX = prep.savedScrollX;
      savedScrollY = prep.savedScrollY;

      infiniteScroll = evaluateInfiniteScrollProbe(
        prep.heightSamples,
        metrics.printableHeightPx
      );
      estimatedPages = infiniteScroll.estimatedPages;

      // Pause cleanly when infinite scroll is detected and user has not chosen a cap or unlimited mode
      if (infiniteScroll.detected && !ignoreInfiniteScrollWarning && !maxPages) {
        return {
          pausedForInfiniteScroll: true,
          infiniteScroll,
          estimatedPages: infiniteScroll.estimatedPages,
          debuggerDetached: true,
          paperFormat,
          captureMode: fallbackNote ? "cdp-fallback" : "cdp-full-page",
          fallbackNote,
        };
      }

      const bounds1 = await scriptAdapter.measureVisibleBounds(tabId);
      let layout = computeCenteredPrintLayout(bounds1, metrics.printableWidthPx);

      if (layout.scale < 1 && layout.effectiveLayoutWidth > metrics.printableWidthPx) {
        await debuggerAdapter.sendCommand(
          target,
          "Emulation.setDeviceMetricsOverride",
          {
            width: layout.effectiveLayoutWidth,
            height: 1000,
            deviceScaleFactor: 1,
            mobile: false,
            screenWidth: layout.effectiveLayoutWidth,
            screenHeight: 1000,
          }
        );
        await scriptAdapter.waitForLayoutSettle(tabId);
        const bounds2 = await scriptAdapter.measureVisibleBounds(tabId);
        const layout2 = computeCenteredPrintLayout(bounds2, metrics.printableWidthPx);
        layout = {
          scale: Math.min(layout.scale, layout2.scale),
          effectiveLayoutWidth: Math.max(
            layout.effectiveLayoutWidth,
            layout2.effectiveLayoutWidth
          ),
          shiftX: layout2.shiftX,
          contentWidth: layout2.contentWidth,
        };
      }

      scale = layout.scale;
      if (layout.shiftX !== 0) {
        await scriptAdapter.applyCenterShift(tabId, layout.shiftX);
        await scriptAdapter.waitForLayoutSettle(tabId);
      }

      // Clear deviceMetricsOverride before printing so Blink paginates natively across unlimited pages
      await debuggerAdapter.sendCommand(target, "Emulation.clearDeviceMetricsOverride");
      metricsOverridden = false;
    }

    const printParams = buildCdpPrintParams({
      paperFormat,
      landscape,
      printBackground,
      maxPages,
      scale,
      transferMode: "ReturnAsStream",
    });

    const printResult = await debuggerAdapter.sendCommand(
      target,
      "Page.printToPDF",
      printParams
    );
    const pdfBytes = await readPdfBytesFromCdpResult(
      target,
      debuggerAdapter,
      printResult
    );

    const effectiveCapped =
      maxPages && (!estimatedPages || estimatedPages >= maxPages)
        ? maxPages
        : maxPages;

    return {
      pdfBytes,
      debuggerDetached: true,
      paperFormat,
      captureMode: fallbackNote ? "cdp-fallback" : "cdp-full-page",
      fallbackNote,
      cappedAtPages: effectiveCapped,
      estimatedPages,
      infiniteScroll,
    };
  } finally {
    if (pagePrepared && scriptAdapter) {
      try {
        await scriptAdapter.restorePage(tabId, savedScrollX, savedScrollY);
      } catch {
        // Best-effort page style & scroll restoration
      }
    }
    if (attached && metricsOverridden) {
      try {
        await debuggerAdapter.sendCommand(target, "Emulation.clearDeviceMetricsOverride");
      } catch {
        // Best-effort device metrics restoration
      }
    }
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
  pageUrl?: string;
  filename: string;
  folder?: string;
  tags?: string | string[];
  settings?: ExtensionSettings;
  captureOptions?: Partial<CaptureOptions>;
  pdfBytes?: Uint8Array;
  debuggerAdapter?: DebuggerAdapter;
  scriptAdapter?: ScriptAdapter;
  fetchImpl?: typeof fetch;
  forkAdaptation?: ForkUploadAdaptation;
  onStatus?: (status: PushJobStatus) => void;
  persistSettings?: (partial: Partial<ExtensionSettings>) => Promise<ExtensionSettings>;
  publishStatus?: (status: PushJobStatus) => Promise<void>;
}

/**
 * End-to-end MV3 service worker push flow:
 * 1. Attempts direct PDF retrieval for PDF URLs/viewers, falling back to full-document
 *    format-scaled Page.printToPDF with scroll/settle & infinite-scroll detection.
 * 2. Guarantees cleanup & chrome.debugger.detach in `finally` on completion, cap,
 *    infinite-scroll pause, or error.
 * 3. Uploads over active auth mode and persists lastUsedFolder on HTTP 2xx.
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

  const paperFormat: PaperFormat =
    options.captureOptions?.paperFormat || settings.paperFormat || "remarkable-paper-pro";
  const landscape =
    options.captureOptions?.landscape !== undefined
      ? options.captureOptions.landscape
      : Boolean(settings.landscape);
  const declutter =
    options.captureOptions?.declutter !== undefined
      ? options.captureOptions.declutter
      : Boolean(settings.declutter);

  let maxPages: number | null =
    options.captureOptions?.maxPages !== undefined
      ? options.captureOptions.maxPages
      : settings.infiniteScrollPolicy === "cap"
        ? settings.defaultMaxPages
        : null;
  if (typeof maxPages === "number" && (!Number.isFinite(maxPages) || maxPages < 1)) {
    maxPages = null;
  }

  const ignoreInfiniteScrollWarning =
    options.captureOptions?.ignoreInfiniteScrollWarning !== undefined
      ? options.captureOptions.ignoreInfiniteScrollWarning
      : settings.infiniteScrollPolicy === "unlimited";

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
  let captureMode: CaptureMode = "cdp-full-page";
  let extractionStrategy: PdfExtractionStrategy | undefined;
  let fallbackNote: string | undefined;
  let cappedAtPages: number | null = maxPages;
  let estimatedPages: number | undefined;
  let infiniteScroll: InfiniteScrollReport | undefined;

  try {
    if (!pdfBytes) {
      if (typeof options.tabId !== "number" && !options.pageUrl) {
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
        paperFormat,
        debuggerDetached: false,
        message: "Preparing full-document capture…",
      });

      const captured = await captureTabPdf(
        options.tabId ?? 0,
        options.debuggerAdapter,
        {
          pageUrl: options.pageUrl,
          scriptAdapter: options.scriptAdapter,
          fetchImpl: options.fetchImpl,
          captureOptions: {
            paperFormat,
            landscape,
            declutter,
            printBackground: options.captureOptions?.printBackground !== false,
            mediaMode: options.captureOptions?.mediaMode || "print",
            maxPages,
            ignoreInfiniteScrollWarning,
          },
        }
      );

      debuggerDetached = captured.debuggerDetached;
      captureMode = captured.captureMode;
      extractionStrategy = captured.extractionStrategy;
      fallbackNote = captured.fallbackNote;
      cappedAtPages = captured.cappedAtPages ?? null;
      estimatedPages = captured.estimatedPages;
      infiniteScroll = captured.infiniteScroll;

      if (captured.pausedForInfiniteScroll && captured.infiniteScroll) {
        const warningStatus: PushJobStatus = {
          phase: "infinite-scroll-warning",
          jobId,
          updatedAt: new Date().toISOString(),
          filename: safeFilename,
          folder: targetFolder || "/",
          tags: targetTags,
          paperFormat,
          captureMode,
          fallbackNote,
          debuggerDetached: true,
          estimatedPages: captured.infiniteScroll.estimatedPages,
          infiniteScroll: captured.infiniteScroll,
          message: `Infinite-scroll feed detected (grew ${captured.infiniteScroll.growthEvents} times to ~${captured.infiniteScroll.estimatedPages} pages).`,
          actionHint:
            "Choose a page limit to cap the export, or choose Capture without limit for a full unbounded export.",
        };
        await emitStatus(warningStatus);
        return warningStatus;
      }

      pdfBytes = captured.pdfBytes;
    }

    if (!pdfBytes || pdfBytes.byteLength === 0) {
      throw new RmfakecloudUploadError({
        code: "VALIDATION_ERROR",
        message: "Captured PDF payload is empty.",
        actionHint: "Reload the tab and try capturing again.",
      });
    }

    const uploadFilename = safeFilename;

    await emitStatus({
      phase: "uploading",
      jobId,
      updatedAt: new Date().toISOString(),
      filename: uploadFilename,
      folder: targetFolder || "/",
      tags: targetTags,
      sizeBytes: pdfBytes.byteLength,
      paperFormat,
      captureMode,
      extractionStrategy,
      fallbackNote,
      cappedAtPages,
      estimatedPages,
      infiniteScroll,
      debuggerDetached,
      message:
        captureMode === "direct-pdf"
          ? `Uploading original PDF (${uploadFilename})…`
          : cappedAtPages
            ? `Uploading PDF (capped at ${cappedAtPages} pages)…`
            : `Uploading ${uploadFilename}…`,
    });

    const result = await uploadPdfToRmfakecloud({
      pdfBytes,
      filename: uploadFilename,
      folder: targetFolder,
      tags: targetTags,
      settings,
      fetchImpl: options.fetchImpl,
      forkAdaptation: options.forkAdaptation,
    });

    if (settings.rememberLastFolder && targetFolder) {
      const persist = options.persistSettings || patchSettings;
      await persist({ lastUsedFolder: targetFolder });
    }

    const summaryParts: string[] = [
      captureMode === "direct-pdf"
        ? `Uploaded original PDF ${result.filename} to ${result.folder}.`
        : `Uploaded ${result.filename} to ${result.folder}.`,
    ];
    if (cappedAtPages) {
      summaryParts.push(`Export stopped early at the ${cappedAtPages}-page limit.`);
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
      paperFormat,
      captureMode,
      extractionStrategy,
      fallbackNote,
      cappedAtPages,
      estimatedPages,
      infiniteScroll,
      message: summaryParts.join(" "),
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
      paperFormat,
      captureMode,
      extractionStrategy,
      fallbackNote,
      cappedAtPages,
      debuggerDetached: true,
      message: diag.message,
      actionHint: diag.actionHint,
    };
    await emitStatus(errorStatus);
    return errorStatus;
  }
}

function queryActiveTab(): Promise<
  { id?: number; title?: string; url?: string } | undefined
> {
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
        pageUrl?: string;
        filename?: string;
        folder?: string;
        tags?: string | string[];
        captureOptions?: Partial<CaptureOptions>;
      };
      (async () => {
        const activeTab =
          typeof payload.tabId === "number"
            ? { id: payload.tabId, title: payload.filename, url: payload.pageUrl }
            : await queryActiveTab();

        const status = await runPushPipeline({
          tabId: activeTab?.id,
          pageUrl: payload.pageUrl || activeTab?.url,
          filename: payload.filename || activeTab?.title || "web-article.pdf",
          folder: payload.folder,
          tags: payload.tags,
          captureOptions: payload.captureOptions,
        });
        sendResponse({
          ok:
            status.phase === "uploaded" ||
            status.phase === "infinite-scroll-warning",
          status,
        });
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
