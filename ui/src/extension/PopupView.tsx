import React, { useEffect, useId, useState } from "react";
import { Button, Form, Spinner } from "react-bootstrap";
import { Link } from "react-router-dom";
import {
  BsCheckCircleFill,
  BsChevronDown,
  BsChevronUp,
  BsCloudUpload,
  BsExclamationTriangleFill,
  BsFileEarmarkPdf,
  BsGear,
  BsInfoCircle,
  BsScissors,
} from "react-icons/bs";
import {
  runPushPipeline,
  type DebuggerAdapter,
  type ScriptAdapter,
} from "./background";
import {
  createSamplePdfBytes,
  PAPER_FORMAT_SPECS,
} from "./pipeline";
import {
  formatTagsInput,
  getIdlePushStatus,
  isChromeExtensionStorage,
  loadPushStatus,
  loadSettings,
  normalizeFolderPath,
  normalizeTagList,
  sanitizePdfFilename,
  savePushStatus,
  subscribePushStatus,
  subscribeSettings,
} from "./storage";
import type {
  CaptureMode,
  CaptureOptions,
  ExtensionSettings,
  PaperFormat,
  PdfExtractionStrategy,
  PushJobStatus,
} from "./types";
import styles from "./Extension.module.scss";

export type WorkbenchScenario =
  | "article"
  | "direct-pdf"
  | "pdf-cdp-cache"
  | "pdf-expired"
  | "infinite-scroll";

export interface PopupViewProps {
  onOpenOptions?: () => void;
  defaultTitle?: string;
  sourceUrl?: string;
  workbenchScenario?: WorkbenchScenario;
}

const PAPER_FORMAT_OPTIONS: Array<{ id: PaperFormat; label: string }> = [
  { id: "remarkable-paper-pro", label: "Paper Pro" },
  { id: "a4", label: "A4" },
  { id: "letter", label: "Letter" },
];

const CAP_PRESETS = [10, 25, 50];

function formatBytes(bytes?: number): string {
  if (typeof bytes !== "number" || Number.isNaN(bytes)) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function authModeLabel(mode: ExtensionSettings["authMode"]): string {
  switch (mode) {
    case "bearer":
      return "Bearer token";
    case "cookie":
      return "Browser cookie";
    case "header":
      return "Custom header";
    case "basic":
      return "HTTP Basic";
    default:
      return mode;
  }
}

function captureModeLabel(
  mode?: CaptureMode,
  strategy?: PdfExtractionStrategy
): string {
  switch (mode) {
    case "direct-pdf":
      if (strategy === "in-tab-fetch") return "Direct PDF (in-tab)";
      if (strategy === "cdp-resource") return "Direct PDF (CDP cache)";
      if (strategy === "cdp-network") return "Direct PDF (CDP network)";
      return "Direct PDF";
    case "cdp-fallback":
      return "Full-page fallback";
    case "cdp-full-page":
    default:
      return "Full-page PDF";
  }
}

function paperFormatShortLabel(format?: PaperFormat): string {
  if (!format) return "Paper Pro";
  return PAPER_FORMAT_SPECS[format]?.shortLabel || format;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

/**
 * Builds deterministic workbench adapters so `/extension` exercises the full
 * capture pipeline (in-tab & background PDF fetch, single-use signed ScienceDirect
 * CDP resource cache, expired PDF error without black-box fallback, format scaling,
 * and infinite-scroll detection & cap) while uploading the resulting PDF live.
 */
function createWorkbenchExecutionHarness(
  scenario: WorkbenchScenario,
  safeName: string,
  sourceUrl: string
): {
  pageUrl: string;
  debuggerAdapter: DebuggerAdapter;
  scriptAdapter: ScriptAdapter;
  fetchImpl: typeof fetch;
} {
  const sampleBytes = createSamplePdfBytes(
    safeName.replace(/\.pdf$/i, ""),
    sourceUrl
  );
  const sampleB64 = bytesToBase64(sampleBytes);

  const pageUrl =
    scenario === "direct-pdf"
      ? "https://arxiv.org/pdf/2401.12345.pdf?token=signed-demo"
      : scenario === "pdf-cdp-cache"
        ? "https://pdf.sciencedirectassets.com/271001/main.pdf?X-Amz-Security-Token=single-use-cached"
        : scenario === "pdf-expired"
          ? "https://pdf.sciencedirectassets.com/271001/main.pdf?X-Amz-Security-Token=expired"
          : scenario === "infinite-scroll"
            ? "https://news.example.com/feed/live-stream"
            : sourceUrl || "https://engineering.example.com/articles/full-width-guide";

  const debuggerAdapter: DebuggerAdapter = {
    attach: async () => {},
    sendCommand: async (_target, method) => {
      if (scenario === "pdf-cdp-cache") {
        if (method === "Page.getResourceTree") {
          return {
            frameTree: {
              frame: {
                id: "frame-main",
                url: pageUrl,
                mimeType: "application/pdf",
              },
              resources: [],
            },
          };
        }
        if (method === "Page.getResourceContent") {
          return { content: sampleB64, base64Encoded: true };
        }
      }
      if (method === "Page.printToPDF") {
        return { data: sampleB64 };
      }
      return {};
    },
    detach: async () => {},
  };

  const scriptAdapter: ScriptAdapter = {
    inspectPdfHint: async () =>
      scenario === "direct-pdf" ||
      scenario === "pdf-cdp-cache" ||
      scenario === "pdf-expired"
        ? {
            contentType: "application/pdf",
            embeddedPdfUrl: "",
            isPdfViewer: true,
          }
        : { contentType: "text/html", embeddedPdfUrl: "", isPdfViewer: false },
    fetchPdfInTab: async () => {
      if (scenario === "direct-pdf") {
        return {
          ok: true,
          pdfBytes: sampleBytes,
          httpStatus: 200,
          contentType: "application/pdf",
        };
      }
      return {
        ok: false,
        httpStatus: 200,
        contentType: "text/html; charset=utf-8",
        reason: "In-tab fetch returned text/html; charset=utf-8 instead of PDF bytes",
      };
    },
    prepareAndProbePage: async (_tabId, args) => {
      if (scenario === "infinite-scroll") {
        const samples = args.maxPages
          ? [2200, 4400, 6600, 9200]
          : [2200, 4600, 7400, 10800, 14800];
        return {
          savedScrollX: 0,
          savedScrollY: 320,
          heightSamples: samples,
          scrollWidth: 1180,
          scrollHeight: samples[samples.length - 1],
        };
      }
      return {
        savedScrollX: 0,
        savedScrollY: 140,
        heightSamples: [4200, 4650, 4650],
        scrollWidth: 1240,
        scrollHeight: 4650,
      };
    },
    measureVisibleBounds: async () => ({
      hasMeasuredContent: true,
      minLeft: 180,
      maxRight: 1120,
      scrollWidth: 1240,
    }),
    applyCenterShift: async () => {},
    waitForLayoutSettle: async () => {},
    restorePage: async () => {},
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (scenario === "direct-pdf" && url === pageUrl) {
      return new Response(sampleBytes.buffer.slice(0) as ArrayBuffer, {
        status: 200,
        headers: { "Content-Type": "application/pdf" },
      });
    }
    if ((scenario === "pdf-cdp-cache" || scenario === "pdf-expired") && url === pageUrl) {
      return new Response("<html><body>Single-use signed PDF token expired</body></html>", {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }
    return fetch(input, init);
  };

  return { pageUrl, debuggerAdapter, scriptAdapter, fetchImpl };
}

export default function PopupView({
  onOpenOptions,
  defaultTitle = "Architecture Notes — Web Capture",
  sourceUrl,
  workbenchScenario = "article",
}: PopupViewProps) {
  const filenameId = useId();
  const folderId = useId();
  const tagsId = useId();
  const maxPagesId = useId();
  const warningCapId = useId();
  const formatLabelId = useId();

  const [settings, setSettings] = useState<ExtensionSettings | null>(null);
  const [filename, setFilename] = useState(() => sanitizePdfFilename(defaultTitle));
  const [folder, setFolder] = useState("/Web Articles");
  const [tagsInput, setTagsInput] = useState("");
  const [paperFormat, setPaperFormat] = useState<PaperFormat>("remarkable-paper-pro");
  const [landscape, setLandscape] = useState(false);
  const [declutter, setDeclutter] = useState(false);
  const [limitEnabled, setLimitEnabled] = useState(false);
  const [maxPagesInput, setMaxPagesInput] = useState("20");
  const [warningCapInput, setWarningCapInput] = useState("20");
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [filenameError, setFilenameError] = useState("");
  const [status, setStatus] = useState<PushJobStatus>(getIdlePushStatus);

  useEffect(() => {
    let active = true;
    loadSettings().then((loaded) => {
      if (!active) return;
      setSettings(loaded);
      const initialFolder =
        loaded.rememberLastFolder && loaded.lastUsedFolder
          ? loaded.lastUsedFolder
          : loaded.defaultFolder;
      setFolder(initialFolder || "");
      setTagsInput(loaded.defaultTags || "");
      setPaperFormat(loaded.paperFormat || "remarkable-paper-pro");
      setLandscape(Boolean(loaded.landscape));
      setDeclutter(Boolean(loaded.declutter));
      setLimitEnabled(loaded.infiniteScrollPolicy === "cap");
      const capStr = String(loaded.defaultMaxPages || 20);
      setMaxPagesInput(capStr);
      setWarningCapInput(capStr);
    });
    loadPushStatus().then((loadedStatus) => {
      if (!active) return;
      setStatus(loadedStatus);
    });

    const unsubSettings = subscribeSettings((updated) => {
      setSettings(updated);
    });
    const unsubStatus = subscribePushStatus((updated) => {
      setStatus(updated);
    });

    return () => {
      active = false;
      unsubSettings();
      unsubStatus();
    };
  }, []);

  const isBusy = status.phase === "capturing" || status.phase === "uploading";

  const parseCapValue = (raw: string): number => {
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isFinite(parsed) || parsed < 1) return 20;
    return Math.min(500, parsed);
  };

  const executePush = async (overrideCapture?: Partial<CaptureOptions>) => {
    const trimmedName = filename.trim();
    if (!trimmedName) {
      setFilenameError("Enter a filename for the PDF document.");
      return;
    }
    setFilenameError("");

    const safeName = sanitizePdfFilename(trimmedName);
    const normalizedFolder = normalizeFolderPath(folder);
    const normalizedTags = normalizeTagList(tagsInput);
    const formattedTags = formatTagsInput(normalizedTags);
    setFilename(safeName);
    setFolder(normalizedFolder);
    setTagsInput(formattedTags);

    const activeSettings = settings || (await loadSettings());
    const explicitMaxPages =
      overrideCapture?.maxPages !== undefined
        ? overrideCapture.maxPages
        : limitEnabled
          ? parseCapValue(maxPagesInput)
          : null;

    const captureOptions: Partial<CaptureOptions> = {
      paperFormat,
      landscape,
      declutter,
      printBackground: true,
      mediaMode: "print",
      maxPages: explicitMaxPages,
      ignoreInfiniteScrollWarning:
        overrideCapture?.ignoreInfiniteScrollWarning ??
        (activeSettings.infiniteScrollPolicy === "unlimited"),
    };

    const ch = (
      globalThis as unknown as {
        chrome?: {
          runtime?: {
            id?: string;
            sendMessage?: (msg: unknown) => Promise<unknown>;
          };
        };
      }
    ).chrome;

    if (isChromeExtensionStorage() && ch?.runtime?.sendMessage) {
      try {
        await ch.runtime.sendMessage({
          type: "START_PUSH_PDF",
          payload: {
            filename: safeName,
            folder: normalizedFolder,
            tags: normalizedTags,
            captureOptions,
          },
        });
        return;
      } catch {
        // Fall through to direct pipeline execution if worker channel closed
      }
    }

    const harness = createWorkbenchExecutionHarness(
      workbenchScenario,
      safeName,
      sourceUrl || (typeof window !== "undefined" ? window.location.href : "")
    );

    await runPushPipeline({
      tabId: 1,
      pageUrl: harness.pageUrl,
      filename: safeName,
      folder: normalizedFolder,
      tags: normalizedTags,
      settings: activeSettings,
      captureOptions,
      debuggerAdapter: harness.debuggerAdapter,
      scriptAdapter: harness.scriptAdapter,
      fetchImpl: harness.fetchImpl,
    });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await executePush();
  };

  const handleCancelInfiniteScroll = async () => {
    const idle = getIdlePushStatus();
    await savePushStatus(idle);
    setStatus(idle);
  };

  const formatSpec = PAPER_FORMAT_SPECS[paperFormat];
  const destinationSummary = settings
    ? `${settings.baseUrl || "Not configured"}${settings.uploadPath}`
    : "Loading settings…";

  const statusToneClass =
    status.phase === "uploaded"
      ? styles.statusPanelSuccess
      : status.phase === "error"
        ? styles.statusPanelError
        : isBusy || status.phase === "infinite-scroll-warning"
          ? styles.statusPanelWorking
          : "";

  const parsedWarningCap = parseCapValue(warningCapInput);

  return (
    <section
      className={styles.popupCard}
      aria-label="rmfakecloud PDF Pusher popup"
    >
      <div className={styles.cardHeader}>
        <div>
          <h2 className={styles.cardTitle}>Push PDF</h2>
          <p className={styles.cardSubtitle}>
            Full-document capture or direct PDF transfer to reMarkable.
          </p>
        </div>
        {onOpenOptions && (
          <Button
            type="button"
            variant="outline-secondary"
            size="sm"
            onClick={onOpenOptions}
            className="d-inline-flex align-items-center gap-1 flex-shrink-0"
            aria-label="Open connection settings"
          >
            <BsGear size={14} aria-hidden="true" />
            <span>Options</span>
          </Button>
        )}
      </div>

      <div className={styles.metaRow} aria-label="Target server summary">
        <span className={styles.metaCode}>{destinationSummary}</span>
        {settings && (
          <>
            <span aria-hidden="true">·</span>
            <span>{authModeLabel(settings.authMode)}</span>
          </>
        )}
      </div>

      <form onSubmit={handleSubmit} noValidate>
        <div className={styles.fieldGroup}>
          <label htmlFor={filenameId} className={styles.label}>
            PDF filename
          </label>
          <Form.Control
            id={filenameId}
            type="text"
            value={filename}
            disabled={isBusy}
            isInvalid={Boolean(filenameError)}
            onChange={(e) => {
              setFilename(e.target.value);
              if (filenameError) setFilenameError("");
            }}
            onBlur={() => {
              if (!filename.trim()) {
                setFilenameError("Enter a filename for the PDF document.");
              }
            }}
          />
          {filenameError ? (
            <p className={styles.errorText} role="alert">
              <BsExclamationTriangleFill size={14} aria-hidden="true" />
              <span>{filenameError}</span>
            </p>
          ) : (
            <p className={styles.helperText}>
              Sanitized automatically with a .pdf extension before upload.
            </p>
          )}
        </div>

        <div className={styles.fieldGroup}>
          <label htmlFor={folderId} className={styles.label}>
            Target folder
          </label>
          <Form.Control
            id={folderId}
            type="text"
            value={folder}
            disabled={isBusy}
            onChange={(e) => setFolder(e.target.value)}
            placeholder="/Web Articles"
          />
          <p className={styles.helperText}>
            Leave blank for My Files root. Missing subfolders are created automatically.
          </p>
        </div>

        <div className={styles.fieldGroup}>
          <label htmlFor={tagsId} className={styles.label}>
            Tags (optional)
          </label>
          <Form.Control
            id={tagsId}
            type="text"
            value={tagsInput}
            disabled={isBusy}
            onChange={(e) => setTagsInput(e.target.value)}
            placeholder="Research, Web Capture"
          />
        </div>

        <div className={styles.fieldGroup}>
          <span className={styles.label} id={formatLabelId}>
            Target page format
          </span>
          <div
            className={styles.segmentedGroupThree}
            role="radiogroup"
            aria-labelledby={formatLabelId}
          >
            {PAPER_FORMAT_OPTIONS.map((opt) => {
              const active = paperFormat === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  disabled={isBusy}
                  className={`${styles.segmentBtn} ${active ? styles.isActive : ""}`}
                  onClick={() => setPaperFormat(opt.id)}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
          <p className={`${styles.helperText} ${styles.tabular}`}>
            {formatSpec.width.toFixed(2)} × {formatSpec.height.toFixed(2)} in · width fitted &amp; centered, full vertical flow
          </p>
        </div>

        <button
          type="button"
          className={styles.disclosureToggle}
          aria-expanded={showAdvanced}
          onClick={() => setShowAdvanced((v) => !v)}
          disabled={isBusy}
        >
          <span>Capture &amp; pagination options</span>
          <span className="d-inline-flex align-items-center gap-2">
            <span className={styles.disclosureMeta}>
              {landscape ? "Landscape" : "Portrait"} ·{" "}
              {limitEnabled ? `Max ${parseCapValue(maxPagesInput)}p` : "Unlimited"}
            </span>
            {showAdvanced ? (
              <BsChevronUp size={13} aria-hidden="true" />
            ) : (
              <BsChevronDown size={13} aria-hidden="true" />
            )}
          </span>
        </button>

        {showAdvanced && (
          <div className={styles.captureOptionsPanel}>
            <div>
              <span className={styles.label}>Orientation</span>
              <div
                className={`${styles.segmentedGroupTwo} mt-1`}
                role="radiogroup"
                aria-label="Page orientation"
              >
                <button
                  type="button"
                  role="radio"
                  aria-checked={!landscape}
                  disabled={isBusy}
                  className={`${styles.segmentBtn} ${!landscape ? styles.isActive : ""}`}
                  onClick={() => setLandscape(false)}
                >
                  Portrait
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={landscape}
                  disabled={isBusy}
                  className={`${styles.segmentBtn} ${landscape ? styles.isActive : ""}`}
                  onClick={() => setLandscape(true)}
                >
                  Landscape
                </button>
              </div>
            </div>

            <label className={styles.checkboxRow}>
              <input
                type="checkbox"
                checked={declutter}
                disabled={isBusy}
                onChange={(e) => setDeclutter(e.target.checked)}
              />
              <span>
                Declutter page (hide navigation bars, sidebars, cookie banners, and ads)
              </span>
            </label>

            <div>
              <span className={styles.label}>Document length limit</span>
              <div
                className={`${styles.segmentedGroupTwo} mt-1`}
                role="radiogroup"
                aria-label="Document length limit"
              >
                <button
                  type="button"
                  role="radio"
                  aria-checked={!limitEnabled}
                  disabled={isBusy}
                  className={`${styles.segmentBtn} ${!limitEnabled ? styles.isActive : ""}`}
                  onClick={() => setLimitEnabled(false)}
                >
                  Unlimited
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={limitEnabled}
                  disabled={isBusy}
                  className={`${styles.segmentBtn} ${limitEnabled ? styles.isActive : ""}`}
                  onClick={() => setLimitEnabled(true)}
                >
                  Cap pages
                </button>
              </div>

              {limitEnabled && (
                <div className={styles.capInputRow}>
                  <label htmlFor={maxPagesId} className={styles.helperText}>
                    Max pages
                  </label>
                  <Form.Control
                    id={maxPagesId}
                    type="number"
                    min={1}
                    max={500}
                    size="sm"
                    value={maxPagesInput}
                    disabled={isBusy}
                    onChange={(e) => setMaxPagesInput(e.target.value)}
                    className={styles.compactNumberInput}
                  />
                  <span className={styles.helperText}>(1–500)</span>
                </div>
              )}
            </div>
          </div>
        )}

        <Button
          type="submit"
          variant="primary"
          disabled={isBusy}
          className="w-100 d-inline-flex align-items-center justify-content-center gap-2"
        >
          {isBusy ? (
            <>
              <Spinner
                animation="border"
                size="sm"
                role="status"
                aria-hidden="true"
              />
              <span>
                {status.phase === "capturing"
                  ? "Capturing full document…"
                  : "Uploading PDF…"}
              </span>
            </>
          ) : (
            <>
              <BsCloudUpload size={16} aria-hidden="true" />
              <span>Push PDF to Server</span>
            </>
          )}
        </Button>
      </form>

      {status.phase === "infinite-scroll-warning" && status.infiniteScroll && (
        <div
          className={styles.warningBanner}
          role="alert"
          aria-live="assertive"
        >
          <p className={styles.warningTitle}>
            <BsExclamationTriangleFill
              size={15}
              style={{ color: "var(--rm-warning)" }}
              aria-hidden="true"
            />
            <span>Infinite-scroll page detected</span>
          </p>

          <p className={styles.statusMessage}>
            This page kept expanding while scrolling. Choose a page cap to keep the PDF manageable, or capture without a limit.
          </p>

          <div className={styles.warningMetrics}>
            <span>
              <strong>Expansions:</strong> {status.infiniteScroll.growthEvents}
            </span>
            <span>
              <strong>Estimated length:</strong> ~{status.infiniteScroll.estimatedPages} pages
            </span>
            <span>
              <strong>Debugger:</strong> Detached
            </span>
          </div>

          <div className={styles.presetRow} aria-label="Quick page cap presets">
            {CAP_PRESETS.map((preset) => (
              <button
                key={preset}
                type="button"
                className={`${styles.presetBtn} ${
                  parsedWarningCap === preset ? styles.isActive : ""
                }`}
                onClick={() => setWarningCapInput(String(preset))}
              >
                {preset} pages
              </button>
            ))}
            <Form.Control
              id={warningCapId}
              type="number"
              min={1}
              max={500}
              size="sm"
              aria-label="Custom maximum pages"
              value={warningCapInput}
              onChange={(e) => setWarningCapInput(e.target.value)}
              className={styles.compactNumberInput}
            />
          </div>

          <div className={styles.warningActions}>
            <Button
              type="button"
              variant="primary"
              size="sm"
              onClick={() =>
                executePush({
                  maxPages: parsedWarningCap,
                  ignoreInfiniteScrollWarning: true,
                })
              }
              className={`d-inline-flex align-items-center justify-content-center gap-2 ${styles.tabular}`}
            >
              <BsScissors size={14} aria-hidden="true" />
              <span>Capture up to {parsedWarningCap} pages</span>
            </Button>

            <div className={styles.warningActionRow}>
              <Button
                type="button"
                variant="outline-secondary"
                size="sm"
                className="flex-grow-1"
                onClick={() =>
                  executePush({
                    maxPages: null,
                    ignoreInfiniteScrollWarning: true,
                  })
                }
              >
                Capture without limit
              </Button>
              <Button
                type="button"
                variant="link"
                size="sm"
                onClick={handleCancelInfiniteScroll}
                style={{ color: "var(--rm-text-secondary)" }}
              >
                Cancel
              </Button>
            </div>
          </div>
        </div>
      )}

      {status.phase !== "infinite-scroll-warning" && (
        <div
          className={`${styles.statusPanel} ${statusToneClass}`}
          role={status.phase === "error" ? "alert" : "status"}
          aria-live={status.phase === "error" ? "assertive" : "polite"}
        >
          <div className={styles.statusHeading}>
            <span className={styles.statusLabel}>
              {status.phase === "uploaded" && (
                <BsCheckCircleFill
                  size={15}
                  style={{ color: "var(--rm-success)" }}
                  aria-hidden="true"
                />
              )}
              {status.phase === "error" && (
                <BsExclamationTriangleFill
                  size={15}
                  style={{ color: "var(--rm-danger)" }}
                  aria-hidden="true"
                />
              )}
              {isBusy && (
                <Spinner animation="border" size="sm" aria-hidden="true" />
              )}
              {status.phase === "idle" && (
                <BsInfoCircle
                  size={15}
                  style={{ color: "var(--rm-text-muted)" }}
                  aria-hidden="true"
                />
              )}
              <span>
                {status.phase === "idle" && "Ready to push"}
                {status.phase === "capturing" && "Capturing full document"}
                {status.phase === "uploading" && "Uploading to server"}
                {status.phase === "uploaded" && "Upload complete"}
                {status.phase === "error" && "Capture / upload failed"}
              </span>
            </span>

            {typeof status.httpStatus === "number" && (
              <span className={`${styles.metaCode} ${styles.tabular}`}>
                HTTP {status.httpStatus}
              </span>
            )}
          </div>

          {status.message && (
            <p className={styles.statusMessage}>{status.message}</p>
          )}

          {status.phase === "idle" && !status.message && (
            <p className={styles.actionHint}>
              Extracts original PDF binaries directly on PDF tabs (including signed links), or captures full scrollable HTML pages scaled &amp; centered to {formatSpec.shortLabel}.
            </p>
          )}

          {status.fallbackNote && (
            <div className={styles.statusNotice} role="status">
              <BsFileEarmarkPdf
                size={14}
                className={styles.statusNoticeIcon}
                aria-hidden="true"
              />
              <span>{status.fallbackNote}</span>
            </div>
          )}

          {typeof status.cappedAtPages === "number" && status.cappedAtPages > 0 && (
            <div className={`${styles.statusNotice} ${styles.tabular}`} role="status">
              <BsScissors
                size={14}
                className={styles.statusNoticeIcon}
                aria-hidden="true"
              />
              <span>
                <strong>Capped export:</strong> Stopped at page {status.cappedAtPages} per your selected limit.
              </span>
            </div>
          )}

          {status.actionHint && (
            <p className={styles.actionHint}>
              <strong>Next step:</strong> {status.actionHint}
            </p>
          )}

          {(status.phase === "uploading" || status.phase === "uploaded") && (
            <div className={styles.metricsGrid}>
              <div className={styles.metricItem}>
                <span className={styles.metricKey}>Capture mode</span>
                <span className={styles.metricVal}>
                  {captureModeLabel(status.captureMode, status.extractionStrategy)}
                </span>
              </div>
              <div className={styles.metricItem}>
                <span className={styles.metricKey}>Format</span>
                <span className={styles.metricVal}>
                  {status.captureMode === "direct-pdf"
                    ? "Original PDF"
                    : paperFormatShortLabel(status.paperFormat)}
                </span>
              </div>
              <div className={styles.metricItem}>
                <span className={styles.metricKey}>Size</span>
                <span className={styles.metricVal}>
                  {formatBytes(status.sizeBytes)}
                </span>
              </div>
              <div className={styles.metricItem}>
                <span className={styles.metricKey}>Duration</span>
                <span className={styles.metricVal}>
                  {typeof status.durationMs === "number"
                    ? `${status.durationMs} ms`
                    : "In progress"}
                </span>
              </div>
              <div className={styles.metricItem}>
                <span className={styles.metricKey}>Folder</span>
                <span className={styles.metricVal}>{status.folder || "/"}</span>
              </div>
              <div className={styles.metricItem}>
                <span className={styles.metricKey}>Debugger</span>
                <span className={styles.metricVal}>
                  {status.debuggerDetached ? "Detached" : "Active"}
                </span>
              </div>
              {status.tags && status.tags.length > 0 && (
                <div className={styles.metricItem} style={{ gridColumn: "1 / -1" }}>
                  <span className={styles.metricKey}>Tags</span>
                  <span className={styles.metricVal}>{status.tags.join(", ")}</span>
                </div>
              )}
            </div>
          )}

          {status.phase === "uploaded" && !isChromeExtensionStorage() && (
            <div className="pt-1">
              <Link to="/documents" className={styles.inlineLink}>
                View uploaded PDF in Documents
              </Link>
            </div>
          )}

          {status.phase === "error" &&
            status.actionHint?.includes("Documents") &&
            !isChromeExtensionStorage() && (
              <div className="pt-1">
                <Link to="/documents" className={styles.inlineLink}>
                  Open Documents to upload saved PDF
                </Link>
              </div>
            )}
        </div>
      )}
    </section>
  );
}
