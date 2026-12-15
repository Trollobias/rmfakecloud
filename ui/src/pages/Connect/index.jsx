import React, { useState, useLayoutEffect } from "react";
import { Button } from "react-bootstrap";
import { FaRepeat } from "react-icons/fa6";
import { BsCheck2, BsClipboard, BsExclamationCircle } from "react-icons/bs";
import { toast } from "react-toastify";
import apiservice from "../../services/api.service";
import { CardSkeleton } from "../../components/SkeletonBlock";

export default function CodeGenerator() {
  const [code, setCode] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);

  const newCode = async () => {
    setLoading(true);
    setError("");
    setCopied(false);
    try {
      const nextCode = await apiservice.getCode();
      setCode(nextCode);
    } catch (e) {
      setError(e.message || "Unable to generate pairing code.");
    } finally {
      setLoading(false);
    }
  };

  useLayoutEffect(() => {
    newCode();
  }, []);

  const copyCode = async () => {
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error("Copy failed. Select and copy the pairing code manually.");
    }
  };

  return (
    <div className="rm-page">
      <div className="rm-page-header">
        <div>
          <h1 className="rm-page-title">Connect Device</h1>
          <p className="rm-page-subtitle">
            Pair a reMarkable tablet or desktop client with this server using a one-time registration code.
          </p>
        </div>
      </div>

      <div style={{ maxWidth: "560px" }}>
        {error ? (
          <div className="rm-status-banner is-error mb-4 justify-content-between flex-wrap" role="alert">
            <div className="d-flex align-items-start gap-2">
              <BsExclamationCircle size={18} aria-hidden="true" className="mt-1 flex-shrink-0" />
              <div>
                <strong>Failed to generate code.</strong> {error}
              </div>
            </div>
            <Button variant="primary" size="sm" onClick={newCode}>
              Retry
            </Button>
          </div>
        ) : loading ? (
          <CardSkeleton lines={3} />
        ) : (
          <div className="rm-card p-4 d-flex flex-column gap-4">
            <div>
              <div
                className="mb-2"
                style={{ fontSize: "0.875rem", fontWeight: 600, color: "var(--rm-text-secondary)" }}
              >
                One-Time Pairing Code
              </div>
              <div
                className="rm-mono tabular-nums p-3 rounded text-center"
                style={{
                  fontSize: "clamp(1.25rem, 4vw, 2rem)",
                  fontWeight: 700,
                  letterSpacing: "0.14em",
                  overflowWrap: "anywhere",
                  backgroundColor: "var(--rm-surface-alt)",
                  border: "1px solid var(--rm-border-subtle)",
                  color: "var(--rm-text)",
                }}
              >
                {code}
              </div>
            </div>

            <div className="d-flex flex-wrap gap-2">
              <Button
                variant="primary"
                onClick={newCode}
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
                {copied ? <BsCheck2 aria-hidden="true" /> : <BsClipboard aria-hidden="true" />}
                <span>{copied ? "Copied" : "Copy Code"}</span>
              </Button>
            </div>

            <div className="rm-prose" style={{ fontSize: "0.9375rem", color: "var(--rm-text-secondary)" }}>
              <div className="fw-semibold mb-2" style={{ color: "var(--rm-text)" }}>
                How to pair
              </div>
              <ol className="mb-0 ps-3 d-flex flex-column gap-1">
                <li>
                  Open <strong>Settings → Account</strong> on your tablet or desktop client.
                </li>
                <li>Select the option to pair with a one-time code.</li>
                <li>Enter the code shown above and confirm.</li>
              </ol>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
