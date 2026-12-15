import React, { useEffect, useRef } from "react";
import { Button, Modal } from "react-bootstrap";
import { BsExclamationTriangle } from "react-icons/bs";

export default function ConfirmModal({
  show,
  title,
  message,
  items = [],
  confirmLabel = "Confirm",
  cancelLabel = "Keep items",
  variant = "danger",
  busy = false,
  onConfirm,
  onCancel,
}) {
  const cancelBtnRef = useRef(null);

  useEffect(() => {
    if (show) {
      const timer = setTimeout(() => {
        cancelBtnRef.current?.focus();
      }, 50);
      return () => clearTimeout(timer);
    }
  }, [show]);

  const previewItems = items.slice(0, 5);
  const remaining = items.length - previewItems.length;
  const isDanger = variant === "danger";

  return (
    <Modal
      show={show}
      onHide={busy ? undefined : onCancel}
      centered
      aria-labelledby="confirm-modal-title"
    >
      <Modal.Header closeButton={!busy}>
        <Modal.Title id="confirm-modal-title" className="d-flex align-items-center gap-2 fs-5">
          {isDanger && (
            <BsExclamationTriangle aria-hidden="true" style={{ color: "var(--rm-danger)" }} />
          )}
          <span>{title}</span>
        </Modal.Title>
      </Modal.Header>
      <Modal.Body>
        <p className="rm-prose mb-2">{message}</p>
        {previewItems.length > 0 && (
          <ul className="mb-0 ps-3" style={{ color: "var(--rm-text-secondary)", fontSize: "0.9375rem" }}>
            {previewItems.map((item, idx) => (
              <li key={idx} className="text-truncate" style={{ maxWidth: "42ch" }}>
                {item}
              </li>
            ))}
            {remaining > 0 && <li>and {remaining} more</li>}
          </ul>
        )}
      </Modal.Body>
      <Modal.Footer>
        <Button
          ref={cancelBtnRef}
          variant={isDanger ? "primary" : "outline-secondary"}
          onClick={onCancel}
          disabled={busy}
        >
          {cancelLabel}
        </Button>
        <Button
          variant={isDanger ? "outline-danger" : "primary"}
          onClick={onConfirm}
          disabled={busy}
        >
          {busy ? "Working..." : confirmLabel}
        </Button>
      </Modal.Footer>
    </Modal>
  );
}
