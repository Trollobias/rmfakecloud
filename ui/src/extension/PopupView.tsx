import React, { useEffect, useId, useState } from "react";
import { Button, Form, Spinner } from "react-bootstrap";
import { Link } from "react-router-dom";
import {
  BsCheckCircleFill,
  BsCloudUpload,
  BsExclamationTriangleFill,
  BsGear,
  BsInfoCircle,
} from "react-icons/bs";
import { runPushPipeline } from "./background";
import { createSamplePdfBytes } from "./pipeline";
import {
  formatTagsInput,
  getIdlePushStatus,
  isChromeExtensionStorage,
  loadPushStatus,
  loadSettings,
  normalizeFolderPath,
  normalizeTagList,
  sanitizePdfFilename,
  subscribePushStatus,
  subscribeSettings,
} from "./storage";
import type { ExtensionSettings, PushJobStatus } from "./types";
import styles from "./Extension.module.scss";

export interface PopupViewProps {
  onOpenOptions?: () => void;
  defaultTitle?: string;
  sourceUrl?: string;
}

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

export default function PopupView({
  onOpenOptions,
  defaultTitle = "Architecture Notes — Web Capture",
  sourceUrl,
}: PopupViewProps) {
  const filenameId = useId();
  const folderId = useId();
  const tagsId = useId();

  const [settings, setSettings] = useState<ExtensionSettings | null>(null);
  const [filename, setFilename] = useState(() => sanitizePdfFilename(defaultTitle));
  const [folder, setFolder] = useState("/Web Articles");
  const [tagsInput, setTagsInput] = useState("");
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

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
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
          },
        });
        return;
      } catch {
        // Fall through to direct pipeline execution if worker channel closed
      }
    }

    const activeSettings = settings || (await loadSettings());
    const pdfBytes = createSamplePdfBytes(
      safeName.replace(/\.pdf$/i, ""),
      sourceUrl || (typeof window !== "undefined" ? window.location.href : "")
    );

    await runPushPipeline({
      filename: safeName,
      folder: normalizedFolder,
      tags: normalizedTags,
      settings: activeSettings,
      pdfBytes,
    });
  };

  const destinationSummary = settings
    ? `${settings.baseUrl || "Not configured"}${settings.uploadPath}`
    : "Loading settings…";

  const statusToneClass =
    status.phase === "uploaded"
      ? styles.statusPanelSuccess
      : status.phase === "error"
        ? styles.statusPanelError
        : isBusy
          ? styles.statusPanelWorking
          : "";

  return (
    <section
      className={styles.popupCard}
      aria-label="rmfakecloud PDF Pusher popup"
    >
      <div className={styles.cardHeader}>
        <div>
          <h2 className={styles.cardTitle}>Push PDF</h2>
          <p className={styles.cardSubtitle}>
            Send the current page directly to your reMarkable cloud.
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
          <p className={styles.helperText}>
            Comma-separated tags sync to Documents and tablet metadata.
          </p>
        </div>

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
                  ? "Capturing PDF…"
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

      <div
        className={`${styles.statusPanel} ${statusToneClass}`}
        role="status"
        aria-live="polite"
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
              {status.phase === "capturing" && "Capturing page"}
              {status.phase === "uploading" && "Uploading to server"}
              {status.phase === "uploaded" && "Upload complete"}
              {status.phase === "error" && "Upload failed"}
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
            Prints the page via Chrome Debugger, detaches cleanly, and uploads over your active auth mode.
          </p>
        )}

        {status.actionHint && (
          <p className={styles.actionHint}>
            <strong>Next step:</strong> {status.actionHint}
          </p>
        )}

        {(status.phase === "uploading" || status.phase === "uploaded") && (
          <div className={styles.metricsGrid}>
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
      </div>
    </section>
  );
}
