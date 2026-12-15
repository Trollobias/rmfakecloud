import React from "react";
import { Spinner as BSpinner } from "react-bootstrap";

export default function Spinner({ label = "Loading..." }) {
  return (
    <div
      className="rm-card d-inline-flex align-items-center gap-2 px-3 py-2 my-3"
      role="status"
      aria-live="polite"
    >
      <BSpinner animation="border" size="sm" aria-hidden="true" />
      <span>{label}</span>
    </div>
  );
}
