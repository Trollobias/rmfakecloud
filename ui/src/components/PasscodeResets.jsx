import { useEffect, useState } from "react";
import Button from "react-bootstrap/Button";
import { BsExclamationCircle, BsShieldLock } from "react-icons/bs";

import apiservice from "../services/api.service";
import { useAuthState } from "../common/useAuthContext";

export default function PasscodeResets() {
  const {
    state: { user },
  } = useAuthState();
  const [resets, setResets] = useState([]);
  const [error, setError] = useState("");

  const load = () => {
    apiservice
      .listPasscodeResets()
      .then((list) => {
        setError("");
        setResets(list || []);
      })
      .catch((e) => setError(e.toString()));
  };

  useEffect(() => {
    if (!user) {
      setResets([]);
      return;
    }
    load();
    const id = setInterval(load, 5000);
    return () => clearInterval(id);
  }, [user]);

  const approve = (uuid) => {
    apiservice
      .approvePasscodeReset(uuid)
      .then(load)
      .catch((e) => setError(e.toString()));
  };

  const dismiss = (uuid) => {
    apiservice
      .dismissPasscodeReset(uuid)
      .then(load)
      .catch((e) => setError(e.toString()));
  };

  if (!user) {
    return null;
  }

  if (error) {
    return (
      <div className="rm-page py-2">
        <div role="alert" className="rm-status-banner is-error">
          <BsExclamationCircle size={18} aria-hidden="true" className="mt-1 flex-shrink-0" />
          <div>
            <strong>Passcode reset check failed:</strong> {error}
          </div>
        </div>
      </div>
    );
  }

  if (resets.length === 0) {
    return null;
  }

  return (
    <div className="rm-page py-2">
      <div className="d-flex flex-column gap-2">
        {resets.map((r) => (
          <div
            key={r.RequestID}
            className="rm-status-banner is-warning justify-content-between flex-wrap"
            role="region"
            aria-label="Passcode reset request"
          >
            <div className="d-flex align-items-start gap-2">
              <BsShieldLock size={18} aria-hidden="true" className="mt-1 flex-shrink-0" />
              <div>
                <div>
                  <strong>Passcode reset requested</strong> — {r.DeviceName || "device"}
                </div>
                <small className="tabular-nums" style={{ color: "var(--rm-text-secondary)" }}>
                  {r.DeviceID} · {new Date(r.Created).toLocaleString()}
                </small>
              </div>
            </div>
            <div className="d-flex gap-2">
              <Button variant="outline-secondary" size="sm" onClick={() => dismiss(r.RequestID)}>
                Dismiss
              </Button>
              <Button variant="primary" size="sm" onClick={() => approve(r.RequestID)}>
                Approve
              </Button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
