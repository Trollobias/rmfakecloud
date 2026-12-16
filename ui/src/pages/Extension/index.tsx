import React, { useEffect, useId, useState } from "react";
import { Button, Form, Spinner } from "react-bootstrap";
import {
  BsCheckCircleFill,
  BsDownload,
  BsExclamationTriangleFill,
} from "react-icons/bs";
import apiservice from "../../services/api.service";
import PopupView, { type WorkbenchScenario } from "../../extension/PopupView";
import OptionsView from "../../extension/OptionsView";
import { loadSettings, subscribeSettings } from "../../extension/storage";
import styles from "../../extension/Extension.module.scss";

type BundleAuthMode = "bearer" | "cookie" | "header";

const BUNDLE_AUTH_OPTIONS: Array<{ id: BundleAuthMode; label: string }> = [
  { id: "bearer", label: "Bearer token" },
  { id: "cookie", label: "Session cookie" },
  { id: "header", label: "Custom header" },
];

const WORKBENCH_SCENARIOS: Array<{ id: WorkbenchScenario; label: string }> = [
  { id: "article", label: "Multi-page article" },
  { id: "direct-pdf", label: "Direct PDF" },
  { id: "pdf-cdp-cache", label: "Signed PDF (CDP)" },
  { id: "pdf-expired", label: "Expired PDF" },
  { id: "infinite-scroll", label: "Infinite scroll" },
];

export default function ExtensionWorkbenchPage() {
  const [compactTab, setCompactTab] = useState<"popup" | "options">("popup");
  const [scenario, setScenario] = useState<WorkbenchScenario>("article");

  const baseUrlId = useId();
  const folderId = useId();

  const [bundleBaseUrl, setBundleBaseUrl] = useState(() =>
    typeof window !== "undefined" && /^https?:\/\//i.test(window.location.origin)
      ? window.location.origin
      : ""
  );
  const [bundleFolder, setBundleFolder] = useState("/Web Articles");
  const [bundleAuthMode, setBundleAuthMode] = useState<BundleAuthMode>("bearer");
  const [bundleUploadPath, setBundleUploadPath] = useState("/api/v1/upload");
  const [bundleHeaderName, setBundleHeaderName] = useState("X-Session-Token");

  const [downloading, setDownloading] = useState(false);
  const [downloadFeedback, setDownloadFeedback] = useState<{
    type: "success" | "error";
    message: string;
  } | null>(null);

  useEffect(() => {
    let active = true;
    const applyFromSettings = (settings: {
      baseUrl?: string;
      defaultFolder?: string;
      uploadPath?: string;
      authHeaderName?: string;
    }) => {
      if (settings.baseUrl) setBundleBaseUrl(settings.baseUrl);
      if (typeof settings.defaultFolder === "string") {
        setBundleFolder(settings.defaultFolder);
      }
      if (settings.uploadPath) setBundleUploadPath(settings.uploadPath);
      if (settings.authHeaderName) setBundleHeaderName(settings.authHeaderName);
    };

    loadSettings().then((s) => {
      if (active) applyFromSettings(s);
    });
    const unsub = subscribeSettings((updated) => {
      if (active) applyFromSettings(updated);
    });
    return () => {
      active = false;
      unsub();
    };
  }, []);

  const handleDownloadExtension = async () => {
    setDownloading(true);
    setDownloadFeedback(null);
    try {
      const { blob, filename } = await apiservice.downloadExtensionZip({
        baseUrl: bundleBaseUrl.trim(),
        uploadPath: bundleUploadPath.trim() || "/api/v1/upload",
        defaultFolder: bundleFolder.trim(),
        authMode: bundleAuthMode,
        authHeaderName: bundleHeaderName.trim() || "X-Session-Token",
      });

      const objectUrl = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = objectUrl;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);

      setDownloadFeedback({
        type: "success",
        message: `Downloaded ${filename} pre-configured for ${bundleBaseUrl.trim() || "this server"}. Unzip and load unpacked in Chrome.`,
      });
    } catch (err) {
      setDownloadFeedback({
        type: "error",
        message:
          err instanceof Error
            ? err.message
            : "Failed to package the Chrome extension.",
      });
    } finally {
      setDownloading(false);
    }
  };

  return (
    <div className="rm-page">
      <div className="rm-page-header">
        <div>
          <h1 className="rm-page-title">PDF Pusher Extension</h1>
          <p className="rm-page-subtitle">
            Download the pre-configured Manifest V3 Chrome extension with full-document Paper Pro/A4/Letter export, direct PDF retrieval, and infinite-scroll controls.
          </p>
        </div>
      </div>

      <section
        className={styles.downloadCard}
        aria-labelledby="download-extension-heading"
      >
        <div className={styles.cardHeader}>
          <div>
            <h2 id="download-extension-heading" className={styles.cardTitle}>
              Download Ready-to-Use Chrome Extension
            </h2>
            <p className={styles.cardSubtitle}>
              Packages Manifest V3 files, icons, and your server defaults into a ready-to-load ZIP archive—no build step required.
            </p>
          </div>
        </div>

        <div className={styles.downloadGrid}>
          <div>
            <div className={styles.twoColInputs}>
              <div className={styles.fieldGroup}>
                <label htmlFor={baseUrlId} className={styles.label}>
                  Pre-configured server URL
                </label>
                <Form.Control
                  id={baseUrlId}
                  type="url"
                  value={bundleBaseUrl}
                  onChange={(e) => {
                    setBundleBaseUrl(e.target.value);
                    setDownloadFeedback(null);
                  }}
                  placeholder="https://cloud.example.com"
                />
                <p className={styles.helperText}>
                  Embedded in <code>shared.js</code>; editable anytime in Chrome Settings.
                </p>
              </div>

              <div className={styles.fieldGroup}>
                <label htmlFor={folderId} className={styles.label}>
                  Default target folder
                </label>
                <Form.Control
                  id={folderId}
                  type="text"
                  value={bundleFolder}
                  onChange={(e) => {
                    setBundleFolder(e.target.value);
                    setDownloadFeedback(null);
                  }}
                  placeholder="/Web Articles (root if empty)"
                />
                <p className={styles.helperText}>
                  Auto-created on first push if it does not exist yet.
                </p>
              </div>
            </div>

            <div className={styles.fieldGroup}>
              <span className={styles.label}>Pre-configured authentication</span>
              <div
                className={styles.segmentedGroupThree}
                role="radiogroup"
                aria-label="Extension authentication mode"
              >
                {BUNDLE_AUTH_OPTIONS.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    role="radio"
                    aria-checked={bundleAuthMode === opt.id}
                    className={`${styles.segmentBtn} ${
                      bundleAuthMode === opt.id ? styles.isActive : ""
                    }`}
                    onClick={() => {
                      setBundleAuthMode(opt.id);
                      setDownloadFeedback(null);
                    }}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
              <p className={styles.securityNote}>
                {bundleAuthMode === "cookie"
                  ? "No token is embedded in the ZIP. Sign in to this server in Chrome to upload with your browser session cookie."
                  : "Embeds a personal 180-day access token for your account so uploads work immediately. Keep the downloaded ZIP private."}
              </p>
            </div>

            <div className={styles.actionsRow}>
              <Button
                variant="primary"
                onClick={handleDownloadExtension}
                disabled={downloading}
                className="d-inline-flex align-items-center gap-2"
              >
                {downloading ? (
                  <>
                    <Spinner animation="border" size="sm" role="status" aria-hidden="true" />
                    <span>Packaging...</span>
                  </>
                ) : (
                  <>
                    <BsDownload aria-hidden="true" />
                    <span>Download Extension (.zip)</span>
                  </>
                )}
              </Button>
              <span className={styles.metaCode}>
                {bundleUploadPath || "/api/v1/upload"} · MV3
              </span>
            </div>

            {downloadFeedback && (
              <div
                className={`${styles.statusPanel} ${
                  downloadFeedback.type === "success"
                    ? styles.statusPanelSuccess
                    : styles.statusPanelError
                }`}
                role={downloadFeedback.type === "error" ? "alert" : "status"}
              >
                <div className={styles.statusHeading}>
                  <span className={styles.statusLabel}>
                    {downloadFeedback.type === "success" ? (
                      <BsCheckCircleFill aria-hidden="true" />
                    ) : (
                      <BsExclamationTriangleFill aria-hidden="true" />
                    )}
                    <span>
                      {downloadFeedback.type === "success"
                        ? "Extension package ready"
                        : "Download failed"}
                    </span>
                  </span>
                </div>
                <p className={styles.statusMessage}>{downloadFeedback.message}</p>
              </div>
            )}
          </div>

          <aside className={styles.installPanel} aria-label="Chrome installation steps">
            <h3 className={styles.installHeading}>Install in Chrome</h3>
            <ol className={styles.installSteps}>
              <li className={styles.installStep}>
                <span className={styles.installNum} aria-hidden="true">1</span>
                <span>
                  Unzip <code>rmfakecloud-pdf-pusher.zip</code> so{" "}
                  <code>manifest.json</code> sits inside the extracted folder.
                </span>
              </li>
              <li className={styles.installStep}>
                <span className={styles.installNum} aria-hidden="true">2</span>
                <span>
                  Open <code>chrome://extensions</code> and enable{" "}
                  <strong>Developer mode</strong> (top-right).
                </span>
              </li>
              <li className={styles.installStep}>
                <span className={styles.installNum} aria-hidden="true">3</span>
                <span>
                  Click <strong>Load unpacked</strong> and select the extracted
                  folder.
                </span>
              </li>
              <li className={styles.installStep}>
                <span className={styles.installNum} aria-hidden="true">4</span>
                <span>
                  Pin <strong>rmfakecloud PDF Pusher</strong> and click{" "}
                  <strong>Push PDF</strong> on any webpage or PDF tab.
                </span>
              </li>
            </ol>
          </aside>
        </div>
      </section>

      <div className={styles.scenarioBar} aria-label="Workbench capture test scenario">
        <div className={styles.scenarioLabelGroup}>
          <span className={styles.label} id="rmfc-workbench-scenario-label">
            Workbench test scenario
          </span>
          <p className={styles.helperText}>
            Exercise full-document capture, direct PDF retrieval, fallback mode, or infinite-scroll prompting against this live server.
          </p>
        </div>
        <div
          className={styles.segmentedGroupFive}
          role="radiogroup"
          aria-labelledby="rmfc-workbench-scenario-label"
        >
          {WORKBENCH_SCENARIOS.map((item) => (
            <button
              key={item.id}
              type="button"
              role="radio"
              aria-checked={scenario === item.id}
              className={`${styles.segmentBtn} ${
                scenario === item.id ? styles.isActive : ""
              }`}
              onClick={() => setScenario(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      <div
        className={styles.workbenchTabs}
        role="tablist"
        aria-label="Extension views"
      >
        <button
          type="button"
          role="tab"
          aria-selected={compactTab === "popup"}
          className={`${styles.segmentBtn} ${
            compactTab === "popup" ? styles.isActive : ""
          }`}
          onClick={() => setCompactTab("popup")}
        >
          Popup
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={compactTab === "options"}
          className={`${styles.segmentBtn} ${
            compactTab === "options" ? styles.isActive : ""
          }`}
          onClick={() => setCompactTab("options")}
        >
          Connection Options
        </button>
      </div>

      <div className={styles.workbenchGrid}>
        <div
          className={compactTab === "options" ? "d-none d-lg-block" : undefined}
        >
          <PopupView
            onOpenOptions={() => setCompactTab("options")}
            workbenchScenario={scenario}
          />
        </div>
        <div
          className={compactTab === "popup" ? "d-none d-lg-block" : undefined}
        >
          <OptionsView />
        </div>
      </div>
    </div>
  );
}
