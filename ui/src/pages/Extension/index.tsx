import React, { useState } from "react";
import PopupView from "../../extension/PopupView";
import OptionsView from "../../extension/OptionsView";
import styles from "../../extension/Extension.module.scss";

export default function ExtensionWorkbenchPage() {
  const [compactTab, setCompactTab] = useState<"popup" | "options">("popup");

  return (
    <div className="rm-page">
      <div className="rm-page-header">
        <div>
          <h1 className="rm-page-title">PDF Pusher Extension</h1>
          <p className="rm-page-subtitle">
            Configure and test the Manifest V3 Chrome extension connection, authentication protocol, and PDF upload pipeline directly against this server.
          </p>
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
          <PopupView onOpenOptions={() => setCompactTab("options")} />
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
