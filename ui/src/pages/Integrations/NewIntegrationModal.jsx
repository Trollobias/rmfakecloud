import React, { useEffect, useRef, useState } from "react";
import { Button, Form, Modal } from "react-bootstrap";
import { BsExclamationCircle } from "react-icons/bs";
import apiService from "../../services/api.service";

export default function NewIntegrationModal({ onSave, onClose }) {
  const [formErrors, setFormErrors] = useState({});
  const [submitError, setSubmitError] = useState("");
  const [saving, setSaving] = useState(false);
  const [integrationForm, setIntegrationForm] = useState({
    name: "",
    provider: "webdav",
    address: "",
    username: "",
    password: "",
    activetransfers: false,
    insecure: false,
    accesstoken: "",
    path: "",
    endpoint: "",
  });

  const debounceRef = useRef(null);

  useEffect(() => {
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, []);

  function validateUrl(raw, allowedProtocols, label) {
    try {
      const parsed = new URL(String(raw || "").trim());
      if (!allowedProtocols.includes(parsed.protocol)) {
        return `${label} must use ${allowedProtocols.map((p) => p.replace(":", "")).join(" or ")}.`;
      }
      return "";
    } catch {
      return `Enter a valid ${label.toLowerCase()}.`;
    }
  }

  function validateField(name, value, form = integrationForm) {
    if (name === "name" && !String(value || "").trim()) {
      return "Integration name is required.";
    }
    if ((form.provider === "webdav" || form.provider === "ftp" || form.provider === "ics") && name === "address") {
      if (!String(value || "").trim()) {
        return "Server or calendar URL is required.";
      }
      const allowed = form.provider === "ftp" ? ["ftp:", "ftps:", "http:", "https:"] : ["http:", "https:"];
      return validateUrl(value, allowed, "URL");
    }
    if (form.provider === "dropbox" && name === "accesstoken" && !String(value || "").trim()) {
      return "Access token is required.";
    }
    if (form.provider === "webhook" && name === "endpoint") {
      if (!String(value || "").trim()) {
        return "Webhook endpoint URL is required.";
      }
      return validateUrl(value, ["http:", "https:"], "Webhook URL");
    }
    return "";
  }

  function handleChange({ target }) {
    const next = { ...integrationForm, [target.name]: target.value };
    setIntegrationForm(next);
    setSubmitError("");

    const immediateErr = validateField(target.name, target.value, next);
    if (!immediateErr && formErrors[target.name]) {
      setFormErrors((prev) => ({ ...prev, [target.name]: "" }));
    }

    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      setFormErrors((prev) => ({
        ...prev,
        [target.name]: validateField(target.name, target.value, next),
      }));
    }, 600);
  }

  function handleBlur({ target }) {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    setFormErrors((prev) => ({
      ...prev,
      [target.name]: validateField(target.name, target.value),
    }));
  }

  function validateAll() {
    const errs = {};
    const nameErr = validateField("name", integrationForm.name);
    if (nameErr) errs.name = nameErr;

    if (integrationForm.provider === "webdav" || integrationForm.provider === "ftp" || integrationForm.provider === "ics") {
      const addrErr = validateField("address", integrationForm.address);
      if (addrErr) errs.address = addrErr;
    } else if (integrationForm.provider === "dropbox") {
      const tokErr = validateField("accesstoken", integrationForm.accesstoken);
      if (tokErr) errs.accesstoken = tokErr;
    } else if (integrationForm.provider === "webhook") {
      const endErr = validateField("endpoint", integrationForm.endpoint);
      if (endErr) errs.endpoint = endErr;
    }

    setFormErrors(errs);
    return Object.keys(errs).length === 0;
  }

  async function handleSubmit(event) {
    event.preventDefault();
    if (debounceRef.current) clearTimeout(debounceRef.current);
    if (!validateAll()) return;

    try {
      setSaving(true);
      setSubmitError("");
      await apiService.createintegration(integrationForm);
      onSave();
    } catch (e) {
      setSubmitError(e.message || e.toString());
    } finally {
      setSaving(false);
    }
  }

  const isLocalfs = integrationForm.provider === "localfs";

  return (
    <Form onSubmit={handleSubmit} autoComplete="off" noValidate>
      <Modal.Header closeButton>
        <Modal.Title className="fs-5">New Integration</Modal.Title>
      </Modal.Header>
      <Modal.Body className="d-flex flex-column gap-4">
        {submitError && (
          <div className="rm-status-banner is-error" role="alert">
            <BsExclamationCircle size={18} aria-hidden="true" className="mt-1 flex-shrink-0" />
            <div style={{ whiteSpace: "pre-wrap" }}>{submitError}</div>
          </div>
        )}

        <section aria-labelledby="new-int-basic" className="rm-form-narrow">
          <h3 id="new-int-basic" className="fs-6 fw-bold mb-3">
            1. Basic Details
          </h3>
          <div className="d-flex flex-column gap-3">
            <Form.Group controlId="new-int-name">
              <Form.Label>Integration Name</Form.Label>
              <Form.Control
                name="name"
                value={integrationForm.name}
                autoFocus
                onChange={handleChange}
                onBlur={handleBlur}
                isInvalid={Boolean(formErrors.name)}
              />
              {formErrors.name && (
                <div className="rm-field-error" role="alert">
                  <BsExclamationCircle aria-hidden="true" />
                  <span>{formErrors.name}</span>
                </div>
              )}
            </Form.Group>

            <Form.Group controlId="new-int-provider">
              <Form.Label>Provider</Form.Label>
              <Form.Select
                name="provider"
                value={integrationForm.provider}
                onChange={(e) => {
                  setIntegrationForm({ ...integrationForm, provider: e.target.value });
                  setFormErrors({});
                  setSubmitError("");
                }}
              >
                <option value="webdav">WebDAV</option>
                <option value="ftp">FTP</option>
                <option value="dropbox">Dropbox</option>
                <option value="webhook">Messaging webhook</option>
                <option value="ics">ICS Calendar</option>
                <option value="localfs">Directory in file system</option>
              </Form.Select>
            </Form.Group>
          </div>
        </section>

        <section aria-labelledby="new-int-conn" className="rm-form-narrow">
          <h3 id="new-int-conn" className="fs-6 fw-bold mb-3">
            2. Connection Settings
          </h3>

          {isLocalfs && (
            <div className="rm-status-banner is-warning mb-3">
              <BsExclamationCircle size={18} aria-hidden="true" className="mt-1 flex-shrink-0" />
              <div>
                Local directory integrations are disabled in hosted environments for security. Choose WebDAV, FTP, Dropbox, ICS Calendar, or Webhook instead.
              </div>
            </div>
          )}

          <div className="d-flex flex-column gap-3">
            {(integrationForm.provider === "webdav" || integrationForm.provider === "ftp") && (
              <>
                <Form.Group controlId="new-int-address">
                  <Form.Label>Server URL</Form.Label>
                  <Form.Control
                    name="address"
                    value={integrationForm.address}
                    onChange={handleChange}
                    onBlur={handleBlur}
                    isInvalid={Boolean(formErrors.address)}
                  />
                  {formErrors.address && (
                    <div className="rm-field-error" role="alert">
                      <BsExclamationCircle aria-hidden="true" />
                      <span>{formErrors.address}</span>
                    </div>
                  )}
                </Form.Group>
                <Form.Group controlId="new-int-username">
                  <Form.Label>Username</Form.Label>
                  <Form.Control
                    name="username"
                    value={integrationForm.username}
                    onChange={handleChange}
                  />
                </Form.Group>
                <Form.Group controlId="new-int-password">
                  <Form.Label>Password</Form.Label>
                  <Form.Control
                    type="password"
                    name="password"
                    value={integrationForm.password}
                    onChange={handleChange}
                  />
                </Form.Group>
              </>
            )}

            {integrationForm.provider === "ftp" && (
              <Form.Check
                id="new-int-active-ftp"
                type="checkbox"
                name="activetransfers"
                checked={Boolean(integrationForm.activetransfers)}
                onChange={({ target }) =>
                  setIntegrationForm({ ...integrationForm, activetransfers: target.checked })
                }
                label="Use active FTP transfers"
              />
            )}

            {integrationForm.provider === "ics" && (
              <>
                <Form.Group controlId="new-int-ics-url">
                  <Form.Label>Calendar Feed URL</Form.Label>
                  <Form.Control
                    name="address"
                    value={integrationForm.address}
                    onChange={handleChange}
                    onBlur={handleBlur}
                    isInvalid={Boolean(formErrors.address)}
                  />
                  {formErrors.address && (
                    <div className="rm-field-error" role="alert">
                      <BsExclamationCircle aria-hidden="true" />
                      <span>{formErrors.address}</span>
                    </div>
                  )}
                </Form.Group>
                <Form.Check
                  id="new-int-ics-insecure"
                  type="checkbox"
                  name="insecure"
                  checked={Boolean(integrationForm.insecure)}
                  onChange={({ target }) =>
                    setIntegrationForm({ ...integrationForm, insecure: target.checked })
                  }
                  label="Ignore TLS certificate errors"
                />
              </>
            )}

            {integrationForm.provider === "localfs" && (
              <Form.Group controlId="new-int-path">
                <Form.Label>Directory Path</Form.Label>
                <Form.Control
                  name="path"
                  value={integrationForm.path}
                  disabled
                  onChange={handleChange}
                />
                <div className="rm-field-help">
                  Path input is disabled because local filesystem integrations require server configuration.
                </div>
              </Form.Group>
            )}

            {integrationForm.provider === "dropbox" && (
              <Form.Group controlId="new-int-token">
                <Form.Label>Access Token</Form.Label>
                <Form.Control
                  type="password"
                  name="accesstoken"
                  autoComplete="new-password"
                  value={integrationForm.accesstoken}
                  onChange={handleChange}
                  onBlur={handleBlur}
                  isInvalid={Boolean(formErrors.accesstoken)}
                />
                {formErrors.accesstoken && (
                  <div className="rm-field-error" role="alert">
                    <BsExclamationCircle aria-hidden="true" />
                    <span>{formErrors.accesstoken}</span>
                  </div>
                )}
              </Form.Group>
            )}

            {integrationForm.provider === "webhook" && (
              <Form.Group controlId="new-int-endpoint">
                <Form.Label>Webhook Endpoint URL</Form.Label>
                <Form.Control
                  name="endpoint"
                  value={integrationForm.endpoint}
                  onChange={handleChange}
                  onBlur={handleBlur}
                  isInvalid={Boolean(formErrors.endpoint)}
                />
                {formErrors.endpoint && (
                  <div className="rm-field-error" role="alert">
                    <BsExclamationCircle aria-hidden="true" />
                    <span>{formErrors.endpoint}</span>
                  </div>
                )}
              </Form.Group>
            )}
          </div>
        </section>
      </Modal.Body>
      <Modal.Footer>
        <Button variant="outline-secondary" type="button" onClick={onClose}>
          Cancel
        </Button>
        <Button variant="primary" type="submit" disabled={saving || isLocalfs}>
          {saving ? "Saving..." : "Save Integration"}
        </Button>
      </Modal.Footer>
    </Form>
  );
}
