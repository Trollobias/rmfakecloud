import React, { useState, useEffect, useCallback, useMemo } from "react";
import { Button } from "react-bootstrap";
import { FaRepeat } from "react-icons/fa6";
import {
  BsCheck2,
  BsClipboard,
  BsExclamationCircle,
  BsExclamationTriangle,
  BsTablet,
  BsTrash,
} from "react-icons/bs";
import { toast } from "react-toastify";
import apiservice from "../../services/api.service";
import ConfirmModal from "../../components/ConfirmModal";
import { CardSkeleton } from "../../components/SkeletonBlock";
import styles from "./Connect.module.scss";

function formatPairedDate(isoString) {
  const ts = Date.parse(isoString);
  if (!Number.isFinite(ts)) return "Unknown date";
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(ts));
}

export default function ConnectPage() {
  const [code, setCode] = useState("");
  const [codeLoading, setCodeLoading] = useState(true);
  const [codeError, setCodeError] = useState("");
  const [copiedCode, setCopiedCode] = useState(false);

  const [devices, setDevices] = useState([]);
  const [devicesLoading, setDevicesLoading] = useState(true);
  const [devicesError, setDevicesError] = useState("");

  const [deviceToRemove, setDeviceToRemove] = useState(null);
  const [removing, setRemoving] = useState(false);

  const [copiedSnippet, setCopiedSnippet] = useState(false);
  const [copiedGuard, setCopiedGuard] = useState(false);

  const serverHost = useMemo(() => {
    if (typeof window === "undefined") return "<SERVER_IP>";
    const host = window.location.hostname;
    if (!host || host === "localhost" || host === "127.0.0.1") {
      return "<SERVER_IP>";
    }
    return host;
  }, []);

  const sshSnippet = useMemo(
    () =>
      [
        "# 1. Connect to your tablet (Settings -> General -> Help -> Copyrights)",
        "ssh root@<TABLET_IP>",
        "",
        "# 2. Allow writes on read-only OS 3.x+ / Paper Pro systems",
        "mount -o remount,rw /",
        "# On Paper Pro, unmount overlay /etc so /etc/hosts survives reboot:",
        "# umount -R /etc 2>/dev/null || true",
        "",
        "# 3. Point reMarkable cloud hosts (matching ddvk/rmfakecloud-proxy) to your HTTPS server",
        `SERVER_TARGET="${serverHost}"`,
        'cat <<EOF >> /etc/hosts',
        "$SERVER_TARGET hwr-production-dot-remarkable-production.appspot.com",
        "$SERVER_TARGET service-manager-production-dot-remarkable-production.appspot.com",
        "$SERVER_TARGET local.appspot.com",
        "$SERVER_TARGET my.remarkable.com",
        "$SERVER_TARGET ping.remarkable.com",
        "$SERVER_TARGET internal.cloud.remarkable.com",
        "$SERVER_TARGET eu.tectonic.remarkable.com",
        "$SERVER_TARGET eu.internal.tctn.cloud.remarkable.com",
        "$SERVER_TARGET webapp-prod.cloud.remarkable.engineering",
        "$SERVER_TARGET backtrace-proxy.cloud.remarkable.engineering",
        "EOF",
        "",
        "# 4. Tablets require HTTPS on port 443 (via reverse proxy or rmfakecloud-proxy).",
        "# Trust your CA if self-signed:",
        "# cp rmfakecloud.crt /usr/local/share/ca-certificates/rmfakecloud.crt && update-ca-certificates",
        "",
        "# 5. Restore read-only mode and restart the tablet UI",
        "mount -o remount,ro /",
        "systemctl restart xochitl",
      ].join("\n"),
    [serverHost]
  );

  const pairingGuardSnippet = useMemo(
    () =>
      [
        "# Run on the tablet AFTER pairing to keep pairing when offline or on another Wi-Fi.",
        "# Only clears pairing if you explicitly Unpair on the tablet or Remove in Connect Device.",
        "mount -o remount,rw /",
        "mkdir -p /usr/local/bin",
        "",
        "# 1. Back up your paired devicetoken",
        "grep '^devicetoken=' /home/root/.config/remarkable/xochitl.conf | cut -d= -f2- > /home/root/.config/remarkable/devicetoken.rmfc",
        "chmod 600 /home/root/.config/remarkable/devicetoken.rmfc",
        "",
        "# 2. Install guard script that restores devicetoken unless server confirms explicit unpair (HTTP 410)",
        "cat <<'SCRIPT' > /usr/local/bin/rmfakecloud-keep-pairing.sh",
        "#!/bin/sh",
        "CONF=/home/root/.config/remarkable/xochitl.conf",
        "BAK=/home/root/.config/remarkable/devicetoken.rmfc",
        "[ -s \"$BAK\" ] || exit 0",
        "CUR=$(grep '^devicetoken=' \"$CONF\" 2>/dev/null | cut -d= -f2-)",
        "SAVED=$(cat \"$BAK\")",
        "if [ -n \"$CUR\" ]; then",
        "  [ \"$CUR\" != \"$SAVED\" ] && printf '%s\\n' \"$CUR\" > \"$BAK\"",
        "  exit 0",
        "fi",
        "CODE=$(curl -sS -o /dev/null -w '%{http_code}' --connect-timeout 4 --max-time 6 -H \"Authorization: Bearer $SAVED\" https://my.remarkable.com/token/json/2/device/status 2>/dev/null || echo 000)",
        "if [ \"$CODE\" = \"410\" ]; then",
        "  rm -f \"$BAK\"",
        "  exit 0",
        "fi",
        "if grep -q '^devicetoken=' \"$CONF\"; then",
        "  sed -i \"s|^devicetoken=.*|devicetoken=$SAVED|\" \"$CONF\"",
        "else",
        "  printf '\\ndevicetoken=%s\\n' \"$SAVED\" >> \"$CONF\"",
        "fi",
        "systemctl restart xochitl",
        "SCRIPT",
        "chmod +x /usr/local/bin/rmfakecloud-keep-pairing.sh",
        "",
        "# 3. Watch xochitl.conf via systemd",
        "cat <<'UNIT' > /etc/systemd/system/rmfakecloud-keep-pairing.service",
        "[Unit]",
        "Description=Preserve rmfakecloud pairing while offline",
        "[Service]",
        "Type=oneshot",
        "ExecStart=/usr/local/bin/rmfakecloud-keep-pairing.sh",
        "UNIT",
        "cat <<'UNIT' > /etc/systemd/system/rmfakecloud-keep-pairing.path",
        "[Unit]",
        "Description=Watch xochitl.conf for accidental offline unpair",
        "[Path]",
        "PathModified=/home/root/.config/remarkable/xochitl.conf",
        "[Install]",
        "WantedBy=multi-user.target",
        "UNIT",
        "systemctl daemon-reload",
        "systemctl enable --now rmfakecloud-keep-pairing.path",
        "mount -o remount,ro /",
        "",
        "# To explicitly unpair while offline later, run:",
        "# rm -f /home/root/.config/remarkable/devicetoken.rmfc",
      ].join("\n"),
    []
  );

  const generateCode = useCallback(async () => {
    setCodeLoading(true);
    setCodeError("");
    setCopiedCode(false);
    try {
      const nextCode = await apiservice.getCode();
      setCode(nextCode);
    } catch (e) {
      setCodeError(e.message || "Unable to generate pairing code.");
    } finally {
      setCodeLoading(false);
    }
  }, []);

  const fetchDevices = useCallback(async () => {
    setDevicesLoading(true);
    setDevicesError("");
    try {
      const list = await apiservice.listDevices();
      setDevices(Array.isArray(list) ? list : []);
    } catch (e) {
      setDevicesError(e.message || "Unable to load paired devices.");
    } finally {
      setDevicesLoading(false);
    }
  }, []);

  useEffect(() => {
    generateCode();
    fetchDevices();
  }, [generateCode, fetchDevices]);

  const copyCode = async () => {
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      setCopiedCode(true);
      setTimeout(() => setCopiedCode(false), 2000);
    } catch {
      toast.error("Copy failed. Select and copy the pairing code manually.");
    }
  };

  const copySnippet = async () => {
    try {
      await navigator.clipboard.writeText(sshSnippet);
      setCopiedSnippet(true);
      setTimeout(() => setCopiedSnippet(false), 2000);
    } catch {
      toast.error("Copy failed. Select and copy the commands manually.");
    }
  };

  const copyGuard = async () => {
    try {
      await navigator.clipboard.writeText(pairingGuardSnippet);
      setCopiedGuard(true);
      setTimeout(() => setCopiedGuard(false), 2000);
    } catch {
      toast.error("Copy failed. Select and copy the script manually.");
    }
  };

  const handleConfirmRemove = async () => {
    if (!deviceToRemove) return;
    setRemoving(true);
    try {
      await apiservice.revokeDevice(deviceToRemove.deviceId);
      setDevices((prev) =>
        prev.filter((d) => d.deviceId !== deviceToRemove.deviceId)
      );
      toast.success(`Removed ${deviceToRemove.deviceDesc || "device"}.`);
      setDeviceToRemove(null);
    } catch (e) {
      toast.error(e.message || "Failed to remove device.");
    } finally {
      setRemoving(false);
    }
  };

  return (
    <div className="rm-page">
      <div className="rm-page-header">
        <div>
          <h1 className="rm-page-title">Connect Device</h1>
          <p className="rm-page-subtitle">
            Pair a reMarkable 1, reMarkable 2, or reMarkable Paper Pro tablet
            with this server using a one-time pairing code.
          </p>
        </div>
      </div>

      <div className={styles.layout}>
        <div className={styles.column}>
          {codeError ? (
            <div
              className="rm-status-banner is-error justify-content-between flex-wrap"
              role="alert"
            >
              <div className="d-flex align-items-start gap-2">
                <BsExclamationCircle
                  size={18}
                  aria-hidden="true"
                  className="mt-1 flex-shrink-0"
                />
                <div>
                  <strong>Failed to generate code.</strong> {codeError}
                </div>
              </div>
              <Button variant="primary" size="sm" onClick={generateCode}>
                Retry
              </Button>
            </div>
          ) : codeLoading ? (
            <CardSkeleton lines={3} />
          ) : (
            <section className="rm-card p-4 d-flex flex-column gap-4" aria-labelledby="pairing-code-heading">
              <div>
                <div className="d-flex align-items-baseline justify-content-between gap-2 mb-2 flex-wrap">
                  <h2
                    id="pairing-code-heading"
                    className="m-0"
                    style={{
                      fontSize: "0.9375rem",
                      fontWeight: 600,
                      color: "var(--rm-text)",
                    }}
                  >
                    One-Time Pairing Code
                  </h2>
                  <span
                    className="tabular-nums"
                    style={{
                      fontSize: "0.8125rem",
                      color: "var(--rm-text-muted)",
                    }}
                  >
                    Valid for 10 min
                  </span>
                </div>
                <div className={`rm-mono tabular-nums ${styles.codeBox}`}>
                  {code}
                </div>
              </div>

              <div className="d-flex flex-wrap gap-2">
                <Button
                  variant="primary"
                  onClick={generateCode}
                  className="d-inline-flex align-items-center gap-2"
                >
                  <FaRepeat aria-hidden="true" />
                  <span>Generate Code</span>
                </Button>
                <Button
                  variant="outline-secondary"
                  onClick={copyCode}
                  className="d-inline-flex align-items-center gap-2"
                >
                  {copiedCode ? (
                    <BsCheck2 aria-hidden="true" />
                  ) : (
                    <BsClipboard aria-hidden="true" />
                  )}
                  <span>{copiedCode ? "Copied" : "Copy Code"}</span>
                </Button>
              </div>

              <p
                className="mb-0"
                style={{
                  fontSize: "0.875rem",
                  color: "var(--rm-text-secondary)",
                  lineHeight: 1.5,
                }}
              >
                Enter this 8-character code on your tablet under{" "}
                <strong>Settings → Account → Connect to reMarkable cloud</strong>{" "}
                after pointing the tablet to this server.
              </p>
            </section>
          )}

          {devicesError ? (
            <div
              className="rm-status-banner is-error justify-content-between flex-wrap"
              role="alert"
            >
              <div className="d-flex align-items-start gap-2">
                <BsExclamationCircle
                  size={18}
                  aria-hidden="true"
                  className="mt-1 flex-shrink-0"
                />
                <div>
                  <strong>Could not load paired devices.</strong> {devicesError}
                </div>
              </div>
              <Button variant="primary" size="sm" onClick={fetchDevices}>
                Retry
              </Button>
            </div>
          ) : devicesLoading ? (
            <CardSkeleton lines={3} />
          ) : (
            <section
              className="rm-card p-4 d-flex flex-column gap-3"
              aria-labelledby="paired-devices-heading"
            >
              <div className="d-flex align-items-center justify-content-between gap-2 flex-wrap">
                <div>
                  <h2
                    id="paired-devices-heading"
                    className="m-0"
                    style={{
                      fontSize: "1rem",
                      fontWeight: 600,
                      color: "var(--rm-text)",
                    }}
                  >
                    Paired Devices{" "}
                    <span
                      className="tabular-nums"
                      style={{
                        color: "var(--rm-text-muted)",
                        fontWeight: 500,
                        fontSize: "0.875rem",
                      }}
                    >
                      ({devices.length})
                    </span>
                  </h2>
                </div>
                <Button
                  variant="outline-secondary"
                  size="sm"
                  onClick={fetchDevices}
                  className="d-inline-flex align-items-center gap-2"
                >
                  <FaRepeat aria-hidden="true" />
                  <span>Refresh</span>
                </Button>
              </div>

              {devices.length === 0 ? (
                <div className="rm-empty-state">
                  <h3>No devices paired yet</h3>
                  <p>
                    Once you enter a pairing code on your tablet, it appears
                    here with its registration timestamp.
                  </p>
                </div>
              ) : (
                <div className={styles.deviceList}>
                  {devices.map((device) => (
                    <div key={device.deviceId} className={styles.deviceRow}>
                      <div className={styles.deviceMeta}>
                        <BsTablet
                          size={18}
                          aria-hidden="true"
                          className={styles.deviceIcon}
                        />
                        <div className="min-w-0">
                          <div className={styles.deviceTitle}>
                            {device.deviceDesc || "remarkable"}
                          </div>
                          <div className={`rm-mono tabular-nums ${styles.deviceSub}`}>
                            ID {device.deviceId}
                          </div>
                          <div className={`tabular-nums ${styles.deviceSub}`}>
                            Paired {formatPairedDate(device.pairedAt)}
                          </div>
                        </div>
                      </div>
                      <Button
                        variant="outline-danger"
                        size="sm"
                        onClick={() => setDeviceToRemove(device)}
                        aria-label={`Remove ${device.deviceDesc || "device"}`}
                        className="d-inline-flex align-items-center gap-1 flex-shrink-0"
                      >
                        <BsTrash aria-hidden="true" />
                        <span>Remove</span>
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}
        </div>

        <div className={styles.column}>
          <div className="rm-status-banner is-warning" role="note">
            <BsExclamationTriangle
              size={18}
              aria-hidden="true"
              className="mt-1 flex-shrink-0"
              style={{ color: "var(--rm-warning)" }}
            />
            <div className="rm-prose" style={{ fontSize: "0.9375rem" }}>
              <strong>Back up local notebooks before enabling Developer Mode.</strong>{" "}
              On <strong>reMarkable Paper Pro</strong> and newer firmware, SSH
              requires enabling <strong>Developer Mode</strong>, which
              factory-resets the tablet. Find your IP address and{" "}
              <code>root</code> password under{" "}
              <strong>Settings → General → Help → Copyrights and licenses</strong>{" "}
              (or <strong>About → Copyrights and licenses</strong>).
            </div>
          </div>

          <section
            className="rm-card p-4 d-flex flex-column gap-4"
            aria-labelledby="tablet-setup-heading"
          >
            <div>
              <h2
                id="tablet-setup-heading"
                className="m-0 mb-1"
                style={{
                  fontSize: "1.125rem",
                  fontWeight: 700,
                  fontFamily: "var(--rm-font-display)",
                  color: "var(--rm-text)",
                }}
              >
                Tablet Setup Walkthrough
              </h2>
              <p
                className="mb-0"
                style={{
                  fontSize: "0.9375rem",
                  color: "var(--rm-text-secondary)",
                }}
              >
                Follow these steps for reMarkable 1, reMarkable 2, and
                reMarkable Paper Pro.
              </p>
            </div>

            <ol className={styles.stepList}>
              <li className={styles.stepItem}>
                <span className={`tabular-nums ${styles.stepNumber}`} aria-hidden="true">
                  1
                </span>
                <div className={styles.stepBody}>
                  <div className={styles.stepHeading}>
                    Back up &amp; verify SSH credentials
                  </div>
                  <p className={styles.stepText}>
                    Back up unsynced notebooks first. Confirm your{" "}
                    <code>root</code> password and tablet IP (Wi-Fi or USB{" "}
                    <code>10.11.99.1</code>) under{" "}
                    <strong>Copyrights and licenses</strong>. Make sure this
                    server is reachable over trusted LAN, VPN, or HTTPS.
                  </p>
                </div>
              </li>

              <li className={styles.stepItem}>
                <span className={`tabular-nums ${styles.stepNumber}`} aria-hidden="true">
                  2
                </span>
                <div className={styles.stepBody}>
                  <div className={styles.stepHeading}>
                    Connect via SSH &amp; point cloud hosts to this server
                  </div>
                  <p className={styles.stepText}>
                    Run the tablet installer client or map the five reMarkable
                    domains in <code>/etc/hosts</code>. If you use self-signed
                    HTTPS, install your root CA in{" "}
                    <code>/usr/local/share/ca-certificates/</code> and run{" "}
                    <code>update-ca-certificates</code> before restarting{" "}
                    <code>xochitl</code>.
                  </p>

                  <div className={styles.snippetWrap}>
                    <div className={styles.snippetHeader}>
                      <span className={styles.snippetLabel}>
                        Tablet SSH Commands
                      </span>
                      <Button
                        variant="outline-secondary"
                        size="sm"
                        onClick={copySnippet}
                        className="d-inline-flex align-items-center gap-2"
                      >
                        {copiedSnippet ? (
                          <BsCheck2 aria-hidden="true" />
                        ) : (
                          <BsClipboard aria-hidden="true" />
                        )}
                        <span>
                          {copiedSnippet ? "Copied" : "Copy Commands"}
                        </span>
                      </Button>
                    </div>
                    <pre className={styles.snippetPre}>
                      <code>{sshSnippet}</code>
                    </pre>
                  </div>
                </div>
              </li>

              <li className={styles.stepItem}>
                <span className={`tabular-nums ${styles.stepNumber}`} aria-hidden="true">
                  3
                </span>
                <div className={styles.stepBody}>
                  <div className={styles.stepHeading}>
                    Enter the pairing code &amp; confirm sync
                  </div>
                  <p className={styles.stepText}>
                    On the tablet, open{" "}
                    <strong>Settings → Account → Connect to reMarkable cloud</strong>{" "}
                    (or <strong>Pair</strong>) and enter the 8-character code
                    above. Click <strong>Refresh</strong> under{" "}
                    <strong>Paired Devices</strong> to confirm registration,
                    then upload a test PDF in <strong>Documents</strong> to
                    verify sync.
                  </p>
                </div>
              </li>

              <li className={`${styles.stepItem} ${styles.sectionDivider}`}>
                <span className={`tabular-nums ${styles.stepNumber}`} aria-hidden="true">
                  4
                </span>
                <div className={styles.stepBody}>
                  <div className={styles.stepHeading}>
                    Keep pairing while offline or on another Wi-Fi
                  </div>
                  <p className={styles.stepText}>
                    Device tokens from this server never expire on their own and
                    are only revoked when you click <strong>Remove</strong> here
                    or tap <strong>Unpair</strong> on the tablet. Because{" "}
                    <code>xochitl</code> can still clear its local{" "}
                    <code>devicetoken</code> if it hits a captive portal or
                    unexpected offline error, install this optional tablet guard
                    after pairing so pairing is restored unless this server
                    explicitly confirms unpairing (<code>HTTP 410</code>).
                  </p>

                  <div className={styles.snippetWrap}>
                    <div className={styles.snippetHeader}>
                      <span className={styles.snippetLabel}>
                        Offline Pairing Guard (Optional)
                      </span>
                      <Button
                        variant="outline-secondary"
                        size="sm"
                        onClick={copyGuard}
                        className="d-inline-flex align-items-center gap-2"
                      >
                        {copiedGuard ? (
                          <BsCheck2 aria-hidden="true" />
                        ) : (
                          <BsClipboard aria-hidden="true" />
                        )}
                        <span>{copiedGuard ? "Copied" : "Copy Guard"}</span>
                      </Button>
                    </div>
                    <pre className={styles.snippetPre}>
                      <code>{pairingGuardSnippet}</code>
                    </pre>
                  </div>
                </div>
              </li>

              <li className={`${styles.stepItem} ${styles.sectionDivider}`}>
                <span className={`tabular-nums ${styles.stepNumber}`} aria-hidden="true">
                  5
                </span>
                <div className={styles.stepBody}>
                  <div className={styles.stepHeading}>
                    Reverting back to official reMarkable Cloud
                  </div>
                  <p className={styles.stepText}>
                    Unpair under <strong>Settings → Account</strong>, SSH in
                    with <code>mount -o remount,rw /</code>, remove the added{" "}
                    <code>/etc/hosts</code> lines (and{" "}
                    <code>/usr/local/share/ca-certificates/rmfakecloud.crt</code>{" "}
                    plus <code>update-ca-certificates --fresh</code> if added),
                    remount <code>ro</code>, and run{" "}
                    <code>systemctl restart xochitl</code>. See{" "}
                    <code>HOW_TO_USE.md</code> for full troubleshooting details.
                  </p>
                </div>
              </li>
            </ol>
          </section>
        </div>
      </div>

      <ConfirmModal
        show={Boolean(deviceToRemove)}
        title="Remove paired device?"
        message={`Remove "${deviceToRemove?.deviceDesc || "device"}" (${deviceToRemove?.deviceId || ""}) from your paired devices list?`}
        confirmLabel="Remove device"
        cancelLabel="Keep device"
        variant="danger"
        busy={removing}
        onConfirm={handleConfirmRemove}
        onCancel={() => setDeviceToRemove(null)}
      />
    </div>
  );
}
