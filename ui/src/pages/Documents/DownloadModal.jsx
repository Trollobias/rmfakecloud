import React, { useEffect, useState } from "react";
import { Button, Modal, Spinner } from "react-bootstrap";
import {
  BsDownload,
  BsExclamationCircle,
  BsExclamationTriangle,
  BsFileEarmarkPdf,
  BsFolder2,
} from "react-icons/bs";
import apiservice from "../../services/api.service";
import styles from "./Documents.module.scss";

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return "0 B";
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB"];
  const i = Math.min(sizes.length - 1, Math.floor(Math.log(bytes) / Math.log(k)));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(1))} ${sizes[i]}`;
}

export default function DownloadModal({
  show,
  selectedIds = [],
  selectedCount = 0,
  onCancel,
  onComplete,
}) {
  const [mode, setMode] = useState("native");
  const [preflight, setPreflight] = useState(null);
  const [checking, setChecking] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [showLongProgress, setShowLongProgress] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!show) {
      setError("");
      setPreflight(null);
      setDownloading(false);
      setShowLongProgress(false);
      return;
    }
    setMode("native");
    setError("");
  }, [show]);

  useEffect(() => {
    if (!show || selectedIds.length === 0) return;
    let active = true;
    const runPreflight = async () => {
      setChecking(true);
      setError("");
      try {
        const res = await apiservice.preflightExport(selectedIds, mode);
        if (active) setPreflight(res);
      } catch (e) {
        if (active) {
          setPreflight(null);
          setError(e.message || "Unable to prepare download.");
        }
      } finally {
        if (active) setChecking(false);
      }
    };
    runPreflight();
    return () => {
      active = false;
    };
  }, [show, selectedIds, mode]);

  const handleDownload = async () => {
    if (selectedIds.length === 0 || downloading) return;
    setDownloading(true);
    setError("");
    setShowLongProgress(false);
    const longTimer = setTimeout(() => setShowLongProgress(true), 1000);

    try {
      const result = await apiservice.downloadBulk(selectedIds, mode);
      const url = URL.createObjectURL(result.blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = result.filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      onComplete?.({
        filename: result.filename,
        mode,
        warnings: result.warnings || [],
        unsupported: result.unsupported || [],
        fileCount: preflight?.fileCount ?? selectedCount,
        isArchive: preflight?.isArchive ?? selectedCount > 1,
      });
    } catch (e) {
      setError(e.message || "Download failed.");
    } finally {
      clearTimeout(longTimer);
      setDownloading(false);
      setShowLongProgress(false);
    }
  };

  const unsupportedList = preflight?.unsupported || [];
  const warningList = preflight?.warnings || [];
  const pdfBlocked =
    mode === "pdf" && preflight && !preflight.ok && preflight.fileCount === 0;

  return (
    <Modal
      show={show}
      onHide={downloading ? undefined : onCancel}
      centered
      aria-labelledby="bulk-download-title"
    >
      <Modal.Header closeButton={!downloading}>
        <Modal.Title
          id="bulk-download-title"
          className="d-flex align-items-center gap-2 fs-5"
        >
          <BsDownload aria-hidden="true" />
          <span className="tabular-nums">
            Download {selectedCount} {selectedCount === 1 ? "item" : "items"}
          </span>
        </Modal.Title>
      </Modal.Header>

      <Modal.Body className="d-flex flex-column gap-3">
        <div
          className={styles.choiceStack}
          role="radiogroup"
          aria-label="Export format"
        >
          <label
            className={`${styles.choiceCard} ${
              mode === "native" ? styles.choiceCardActive : ""
            }`}
          >
            <input
              type="radio"
              name="export-mode"
              value="native"
              checked={mode === "native"}
              disabled={downloading}
              onChange={() => setMode("native")}
              className={`form-check-input ${styles.choiceRadio}`}
            />
            <span>
              <span className={styles.choiceTitle}>All as they are</span>
              <span className={styles.choiceDesc}>
                Keep original PDF, EPUB, and .rmdoc formats with subfolder
                structure preserved.
              </span>
            </span>
          </label>

          <label
            className={`${styles.choiceCard} ${
              mode === "pdf" ? styles.choiceCardActive : ""
            }`}
          >
            <input
              type="radio"
              name="export-mode"
              value="pdf"
              checked={mode === "pdf"}
              disabled={downloading}
              onChange={() => setMode("pdf")}
              className={`form-check-input ${styles.choiceRadio}`}
            />
            <span>
              <span className={styles.choiceTitle}>All as PDF</span>
              <span className={styles.choiceDesc}>
                Export PDFs directly and extract embedded PDFs from compatible
                notebooks. Unsupported items are reported below.
              </span>
            </span>
          </label>
        </div>

        {checking ? (
          <div className="d-flex flex-column gap-2" role="status" aria-live="polite">
            <div className="rm-skeleton" style={{ height: "16px", width: "68%" }} />
            <div className="rm-skeleton" style={{ height: "14px", width: "45%" }} />
          </div>
        ) : preflight ? (
          <div
            className="p-3 rounded-2"
            style={{
              backgroundColor: "var(--rm-surface-alt)",
              border: "1px solid var(--rm-border-subtle)",
              fontSize: "0.875rem",
            }}
          >
            <div className="d-flex align-items-center justify-content-between gap-2 flex-wrap">
              <span className="d-inline-flex align-items-center gap-2 fw-semibold">
                {preflight.isArchive ? (
                  <BsFolder2 aria-hidden="true" />
                ) : (
                  <BsFileEarmarkPdf aria-hidden="true" />
                )}
                <span>
                  {preflight.isArchive
                    ? `ZIP archive (${preflight.archiveFilename})`
                    : `Direct file (${preflight.archiveFilename})`}
                </span>
              </span>
              <span
                className="tabular-nums"
                style={{ color: "var(--rm-text-secondary)" }}
              >
                {preflight.fileCount}{" "}
                {preflight.fileCount === 1 ? "file" : "files"}
                {preflight.folderCount > 0
                  ? ` · ${preflight.folderCount} ${
                      preflight.folderCount === 1 ? "folder" : "folders"
                    }`
                  : ""}
                {preflight.totalBytes > 0
                  ? ` · ${formatBytes(preflight.totalBytes)}`
                  : ""}
              </span>
            </div>
          </div>
        ) : null}

        {unsupportedList.length > 0 && (
          <div className="rm-status-banner is-warning" role="status">
            <BsExclamationTriangle
              size={18}
              aria-hidden="true"
              className="mt-1 flex-shrink-0"
              style={{ color: "var(--rm-warning)" }}
            />
            <div className="min-w-0">
              <strong className="tabular-nums">
                {unsupportedList.length}{" "}
                {unsupportedList.length === 1 ? "item" : "items"} cannot be
                converted to PDF
              </strong>
              <p className="mb-0 mt-1" style={{ fontSize: "0.8125rem" }}>
                {pdfBlocked
                  ? 'Switch to "All as they are" to download these files in their original format.'
                  : "Other supported files will still be exported, and a summary note (_export_notes.txt) will be included in the ZIP."}
              </p>
              <ul className={styles.conflictList}>
                {unsupportedList.slice(0, 6).map((u) => (
                  <li key={u.id}>
                    <strong>{u.path}</strong>: {u.reason}
                  </li>
                ))}
                {unsupportedList.length > 6 && (
                  <li className="tabular-nums">
                    and {unsupportedList.length - 6} more
                  </li>
                )}
              </ul>
            </div>
          </div>
        )}

        {warningList.length > 0 && unsupportedList.length === 0 && (
          <div className="rm-status-banner is-warning" role="status">
            <BsExclamationTriangle
              size={18}
              aria-hidden="true"
              className="mt-1 flex-shrink-0"
              style={{ color: "var(--rm-warning)" }}
            />
            <div style={{ fontSize: "0.8125rem" }}>
              {warningList.slice(0, 3).map((w, idx) => (
                <div key={idx}>{w}</div>
              ))}
            </div>
          </div>
        )}

        {showLongProgress && downloading && (
          <div className="d-flex flex-column gap-2" role="status" aria-live="polite">
            <span style={{ fontSize: "0.8125rem", color: "var(--rm-text-secondary)" }}>
              Packaging export archive...
            </span>
            <div className={styles.progressTrack}>
              <div className={styles.progressIndeterminate} />
            </div>
          </div>
        )}

        {error && (
          <div className="rm-status-banner is-error" role="alert">
            <BsExclamationCircle
              size={18}
              aria-hidden="true"
              className="mt-1 flex-shrink-0"
              style={{ color: "var(--rm-danger)" }}
            />
            <span>{error}</span>
          </div>
        )}
      </Modal.Body>

      <Modal.Footer>
        <Button
          variant="outline-secondary"
          type="button"
          onClick={onCancel}
          disabled={downloading}
        >
          Cancel
        </Button>
        <Button
          variant="primary"
          type="button"
          onClick={handleDownload}
          disabled={downloading || checking || pdfBlocked || selectedIds.length === 0}
          className="d-inline-flex align-items-center gap-2"
        >
          {downloading ? (
            <>
              <Spinner animation="border" size="sm" aria-hidden="true" />
              <span>Preparing...</span>
            </>
          ) : (
            <>
              <BsDownload aria-hidden="true" />
              <span>Download</span>
            </>
          )}
        </Button>
      </Modal.Footer>
    </Modal>
  );
}
