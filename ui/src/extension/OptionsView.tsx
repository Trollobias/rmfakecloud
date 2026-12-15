import React, { useEffect, useId, useState } from "react";
import { Button, Form, Spinner } from "react-bootstrap";
import {
  BsCheckCircleFill,
  BsExclamationTriangleFill,
  BsPlug,
} from "react-icons/bs";
import { useTheme } from "../common/useTheme";
import {
  testRmfakecloudConnection,
  validateServerBaseUrl,
} from "./pipeline";
import {
  formatTagsInput,
  getDefaultSettings,
  loadSettings,
  normalizeBaseUrl,
  normalizeFolderPath,
  normalizeUploadPath,
  patchSettings,
  resetSettings,
  sanitizeHeaderName,
  saveSettings,
  subscribeSettings,
} from "./storage";
import type {
  AuthMode,
  ConnectionTestResult,
  ExtensionSettings,
  ThemePreference,
} from "./types";
import styles from "./Extension.module.scss";

const AUTH_MODES: Array<{ id: AuthMode; label: string }> = [
  { id: "cookie", label: "Cookie" },
  { id: "bearer", label: "Bearer" },
  { id: "header", label: "Header" },
  { id: "basic", label: "Basic" },
];

const THEME_OPTIONS: Array<{ id: ThemePreference; label: string }> = [
  { id: "system", label: "System" },
  { id: "light", label: "Light" },
  { id: "dark", label: "Dark" },
];

export default function OptionsView() {
  const { setTheme } = useTheme();

  const baseUrlId = useId();
  const uploadPathId = useId();
  const defaultFolderId = useId();
  const defaultTagsId = useId();
  const authTokenId = useId();
  const authHeaderNameId = useId();
  const basicUserId = useId();
  const basicPassId = useId();

  const [draft, setDraft] = useState<ExtensionSettings>(getDefaultSettings);
  const [basicUser, setBasicUser] = useState("");
  const [basicPass, setBasicPass] = useState("");
  const [loaded, setLoaded] = useState(false);

  const [baseUrlError, setBaseUrlError] = useState("");
  const [saveMessage, setSaveMessage] = useState("");
  const [immediateNote, setImmediateNote] = useState("");
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ConnectionTestResult | null>(null);

  useEffect(() => {
    let active = true;
    const hydrate = (s: ExtensionSettings) => {
      setDraft(s);
      if (s.authMode === "basic" && s.authToken.includes(":")) {
        const idx = s.authToken.indexOf(":");
        setBasicUser(s.authToken.slice(0, idx));
        setBasicPass(s.authToken.slice(idx + 1));
      }
    };

    loadSettings().then((s) => {
      if (!active) return;
      hydrate(s);
      setLoaded(true);
    });

    const unsub = subscribeSettings((updated) => {
      setDraft((prev) => ({
        ...prev,
        lastUsedFolder: updated.lastUsedFolder,
        rememberLastFolder: updated.rememberLastFolder,
        themePreference: updated.themePreference,
      }));
    });

    return () => {
      active = false;
      unsub();
    };
  }, []);

  const getEffectiveDraft = (): ExtensionSettings => {
    const token =
      draft.authMode === "basic"
        ? basicUser || basicPass
          ? `${basicUser}:${basicPass}`
          : ""
        : draft.authToken;

    return {
      ...draft,
      baseUrl: normalizeBaseUrl(draft.baseUrl),
      uploadPath: normalizeUploadPath(draft.uploadPath),
      defaultFolder: normalizeFolderPath(draft.defaultFolder),
      defaultTags: formatTagsInput(draft.defaultTags),
      authHeaderName: sanitizeHeaderName(draft.authHeaderName),
      authToken: token,
    };
  };

  const handleSaveConnection = async (e: React.FormEvent) => {
    e.preventDefault();
    const effective = getEffectiveDraft();
    const urlCheck = validateServerBaseUrl(effective.baseUrl);
    if (!urlCheck.ok) {
      setBaseUrlError(urlCheck.error);
      return;
    }
    setBaseUrlError("");

    const saved = await saveSettings(effective);
    setDraft(saved);
    setSaveMessage("Connection settings saved.");
    setTimeout(() => setSaveMessage(""), 2500);
  };

  const handleTestConnection = async () => {
    const effective = getEffectiveDraft();
    const urlCheck = validateServerBaseUrl(effective.baseUrl);
    if (!urlCheck.ok) {
      setBaseUrlError(urlCheck.error);
      return;
    }
    setBaseUrlError("");
    setTesting(true);
    setTestResult(null);

    const result = await testRmfakecloudConnection(effective);
    setTestResult(result);
    setTesting(false);
  };

  const handleToggleRememberFolder = async () => {
    const nextVal = !draft.rememberLastFolder;
    setDraft((prev) => ({ ...prev, rememberLastFolder: nextVal }));
    await patchSettings({ rememberLastFolder: nextVal });
    setImmediateNote(
      nextVal
        ? "Remember last folder enabled immediately."
        : "Remember last folder disabled immediately."
    );
    setTimeout(() => setImmediateNote(""), 2200);
  };

  const handleThemePreferenceChange = async (pref: ThemePreference) => {
    setDraft((prev) => ({ ...prev, themePreference: pref }));
    await patchSettings({ themePreference: pref });

    if (pref === "light" || pref === "dark") {
      setTheme(pref);
    } else if (typeof window !== "undefined") {
      const prefersDark = window.matchMedia?.(
        "(prefers-color-scheme: dark)"
      ).matches;
      setTheme(prefersDark ? "dark" : "light");
    }

    setImmediateNote(`Theme preference set to ${pref}.`);
    setTimeout(() => setImmediateNote(""), 2200);
  };

  const handleReset = async () => {
    const defaults = await resetSettings();
    setDraft(defaults);
    setBasicUser("");
    setBasicPass("");
    setBaseUrlError("");
    setTestResult(null);
    setSaveMessage("Restored default settings.");
    setTimeout(() => setSaveMessage(""), 2500);
  };

  if (!loaded) {
    return (
      <section className={styles.surfaceCard} aria-busy="true">
        <p className={styles.helperText}>Loading extension settings…</p>
      </section>
    );
  }

  return (
    <section
      className={styles.surfaceCard}
      aria-label="rmfakecloud PDF Pusher connection options"
    >
      <div className={styles.cardHeader}>
        <div>
          <h2 className={styles.cardTitle}>Connection &amp; Auth Options</h2>
          <p className={styles.cardSubtitle}>
            Configure your self-hosted rmfakecloud endpoint and authentication protocol.
          </p>
        </div>
      </div>

      <form onSubmit={handleSaveConnection} noValidate>
        <div className={styles.twoColInputs}>
          <div className={styles.fieldGroup}>
            <label htmlFor={baseUrlId} className={styles.label}>
              Server URL
            </label>
            <Form.Control
              id={baseUrlId}
              type="url"
              value={draft.baseUrl}
              isInvalid={Boolean(baseUrlError)}
              onChange={(e) => {
                setDraft((prev) => ({ ...prev, baseUrl: e.target.value }));
                if (baseUrlError) setBaseUrlError("");
              }}
              onBlur={() => {
                const check = validateServerBaseUrl(draft.baseUrl);
                if (!check.ok) setBaseUrlError(check.error);
              }}
              placeholder="https://cloud.example.com"
            />
            {baseUrlError ? (
              <p className={styles.errorText} role="alert">
                <BsExclamationTriangleFill size={14} aria-hidden="true" />
                <span>{baseUrlError}</span>
              </p>
            ) : (
              <p className={styles.helperText}>
                Trailing slashes are stripped automatically.
              </p>
            )}
          </div>

          <div className={styles.fieldGroup}>
            <label htmlFor={uploadPathId} className={styles.label}>
              Upload endpoint path
            </label>
            <Form.Control
              id={uploadPathId}
              type="text"
              value={draft.uploadPath}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, uploadPath: e.target.value }))
              }
              placeholder="/api/v1/upload"
            />
            <p className={styles.helperText}>
              Editable at runtime for custom forks (default /api/v1/upload).
            </p>
          </div>
        </div>

        <div className={styles.twoColInputs}>
          <div className={styles.fieldGroup}>
            <label htmlFor={defaultFolderId} className={styles.label}>
              Default target folder
            </label>
            <Form.Control
              id={defaultFolderId}
              type="text"
              value={draft.defaultFolder}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, defaultFolder: e.target.value }))
              }
              placeholder="/Web Articles"
            />
            <p className={styles.helperText}>
              Sent as multipart <code>folder</code>, <code>parent</code>, and{" "}
              <code>X-RMFC-Folder</code>.
              {draft.lastUsedFolder ? ` Last used: ${draft.lastUsedFolder}.` : ""}
            </p>
          </div>

          <div className={styles.fieldGroup}>
            <label htmlFor={defaultTagsId} className={styles.label}>
              Default tags
            </label>
            <Form.Control
              id={defaultTagsId}
              type="text"
              value={draft.defaultTags}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, defaultTags: e.target.value }))
              }
              placeholder="Web Capture, Reading"
            />
            <p className={styles.helperText}>
              Optional comma-separated tags sent in <code>X-RMFC-Tags</code>.
            </p>
          </div>
        </div>

        <div className={styles.fieldGroup}>
          <span className={styles.label} id="rmfc-auth-mode-label">
            Authentication mode
          </span>
          <div
            className={styles.segmentedGroup}
            role="radiogroup"
            aria-labelledby="rmfc-auth-mode-label"
          >
            {AUTH_MODES.map((m) => {
              const active = draft.authMode === m.id;
              return (
                <button
                  key={m.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  className={`${styles.segmentBtn} ${active ? styles.isActive : ""}`}
                  onClick={() => {
                    setDraft((prev) => ({ ...prev, authMode: m.id }));
                    setTestResult(null);
                  }}
                >
                  {m.label}
                </button>
              );
            })}
          </div>
        </div>

        {draft.authMode === "cookie" && (
          <div className={styles.fieldGroup}>
            <p className={styles.helperText}>
              Uses your active browser session cookie for the rmfakecloud host via{" "}
              <code>credentials: &apos;include&apos;</code>. Sign in to the rmfakecloud web UI first.
            </p>
          </div>
        )}

        {draft.authMode === "bearer" && (
          <div className={styles.fieldGroup}>
            <label htmlFor={authTokenId} className={styles.label}>
              Bearer token
            </label>
            <Form.Control
              id={authTokenId}
              type="password"
              autoComplete="off"
              value={draft.authToken}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, authToken: e.target.value }))
              }
              placeholder="Paste JWT or API token"
            />
            <p className={styles.helperText}>
              Sent as <code>Authorization: Bearer &lt;token&gt;</code> (duplicate prefixes are prevented).
            </p>
          </div>
        )}

        {draft.authMode === "header" && (
          <div className={styles.twoColInputs}>
            <div className={styles.fieldGroup}>
              <label htmlFor={authHeaderNameId} className={styles.label}>
                Custom header name
              </label>
              <Form.Control
                id={authHeaderNameId}
                type="text"
                value={draft.authHeaderName}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    authHeaderName: e.target.value,
                  }))
                }
                placeholder="X-Session-Token"
              />
            </div>

            <div className={styles.fieldGroup}>
              <label htmlFor={authTokenId} className={styles.label}>
                Header token value
              </label>
              <Form.Control
                id={authTokenId}
                type="password"
                autoComplete="off"
                value={draft.authToken}
                onChange={(e) =>
                  setDraft((prev) => ({ ...prev, authToken: e.target.value }))
                }
                placeholder="Paste session token"
              />
            </div>
          </div>
        )}

        {draft.authMode === "basic" && (
          <div className={styles.twoColInputs}>
            <div className={styles.fieldGroup}>
              <label htmlFor={basicUserId} className={styles.label}>
                Username
              </label>
              <Form.Control
                id={basicUserId}
                type="text"
                autoComplete="username"
                value={basicUser}
                onChange={(e) => setBasicUser(e.target.value)}
              />
            </div>

            <div className={styles.fieldGroup}>
              <label htmlFor={basicPassId} className={styles.label}>
                Password
              </label>
              <Form.Control
                id={basicPassId}
                type="password"
                autoComplete="current-password"
                value={basicPass}
                onChange={(e) => setBasicPass(e.target.value)}
              />
            </div>
          </div>
        )}

        <div className={styles.actionsRow}>
          <Button type="submit" variant="primary">
            Save Connection
          </Button>
          <Button
            type="button"
            variant="outline-secondary"
            disabled={testing}
            onClick={handleTestConnection}
            className="d-inline-flex align-items-center gap-2"
          >
            {testing ? (
              <>
                <Spinner animation="border" size="sm" aria-hidden="true" />
                <span>Testing…</span>
              </>
            ) : (
              <>
                <BsPlug size={15} aria-hidden="true" />
                <span>Test Connection</span>
              </>
            )}
          </Button>
          <Button
            type="button"
            variant="link"
            onClick={handleReset}
            className="ms-auto text-decoration-underline px-1"
            style={{ color: "var(--rm-text-secondary)" }}
          >
            Reset defaults
          </Button>
        </div>

        {saveMessage && (
          <p
            className={`${styles.helperText} mt-2`}
            style={{ color: "var(--rm-success)", fontWeight: 600 }}
            role="status"
          >
            {saveMessage}
          </p>
        )}
      </form>

      {testResult && (
        <div
          className={`${styles.statusPanel} ${
            testResult.ok ? styles.statusPanelSuccess : styles.statusPanelError
          }`}
          role="status"
          aria-live="polite"
        >
          <div className={styles.statusHeading}>
            <span className={styles.statusLabel}>
              {testResult.ok ? (
                <BsCheckCircleFill
                  size={15}
                  style={{ color: "var(--rm-success)" }}
                  aria-hidden="true"
                />
              ) : (
                <BsExclamationTriangleFill
                  size={15}
                  style={{ color: "var(--rm-danger)" }}
                  aria-hidden="true"
                />
              )}
              <span>
                {testResult.ok ? "Connection verified" : "Connection failed"}
              </span>
            </span>
            <span className={`${styles.metaCode} ${styles.tabular}`}>
              {typeof testResult.httpStatus === "number"
                ? `HTTP ${testResult.httpStatus} · `
                : ""}
              {testResult.durationMs} ms
            </span>
          </div>
          <p className={styles.statusMessage}>{testResult.message}</p>
          {testResult.actionHint && (
            <p className={styles.actionHint}>
              <strong>Next step:</strong> {testResult.actionHint}
            </p>
          )}
        </div>
      )}

      <div className={styles.immediateSection}>
        <div className={styles.toggleRow}>
          <div>
            <div className={styles.label} id="rmfc-remember-folder-label">
              Remember last used folder
            </div>
            <p className={styles.helperText}>
              Applies immediately. Persists the folder after each HTTP 2xx upload.
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-labelledby="rmfc-remember-folder-label"
            aria-checked={draft.rememberLastFolder}
            className={styles.toggleSwitch}
            onClick={handleToggleRememberFolder}
          >
            <span>{draft.rememberLastFolder ? "On" : "Off"}</span>
            <span
              className={`${styles.toggleTrack} ${
                draft.rememberLastFolder ? styles.isOn : ""
              }`}
              aria-hidden="true"
            >
              <span className={styles.toggleThumb} />
            </span>
          </button>
        </div>

        <div className={styles.fieldGroup} style={{ marginBottom: 0 }}>
          <span className={styles.label} id="rmfc-theme-pref-label">
            Extension theme preference
          </span>
          <p className={styles.helperText}>
            Applies immediately without saving.
          </p>
          <div
            className={styles.segmentedGroupThree}
            role="radiogroup"
            aria-labelledby="rmfc-theme-pref-label"
          >
            {THEME_OPTIONS.map((opt) => {
              const active = draft.themePreference === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  className={`${styles.segmentBtn} ${active ? styles.isActive : ""}`}
                  onClick={() => handleThemePreferenceChange(opt.id)}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>

        {immediateNote && (
          <p
            className={styles.helperText}
            style={{ color: "var(--rm-success)", fontWeight: 600 }}
            role="status"
          >
            {immediateNote}
          </p>
        )}
      </div>
    </section>
  );
}
