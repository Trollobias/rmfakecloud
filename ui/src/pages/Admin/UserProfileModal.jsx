import React, { useEffect, useRef, useState } from "react";
import { Button, Form, Modal } from "react-bootstrap";
import { BsExclamationCircle } from "react-icons/bs";
import apiService from "../../services/api.service";

export default function UserProfileModal({ user, onSave, headerText, onClose }) {
  const [formErrors, setFormErrors] = useState({});
  const [submitError, setSubmitError] = useState("");
  const [saving, setSaving] = useState(false);
  const [resetPasswordForm, setResetPasswordForm] = useState({
    newPassword: "",
    email: user?.email || "",
  });

  const debounceRef = useRef(null);

  useEffect(() => {
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, []);

  if (!user) return null;

  function validateField(name, value) {
    if (name === "email") {
      const trimmed = String(value || "").trim();
      if (!trimmed) return "Email address is required.";
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
        return "Enter a valid email address.";
      }
    }
    if (name === "newPassword") {
      const pwd = String(value || "");
      if (pwd && pwd.length < 8) return "Password must be at least 8 characters.";
      if (pwd.length > 128) return "Password must be 128 characters or fewer.";
    }
    return "";
  }

  function handleChange({ target }) {
    const next = { ...resetPasswordForm, [target.name]: target.value };
    setResetPasswordForm(next);
    setSubmitError("");

    const immediateErr = validateField(target.name, target.value);
    if (!immediateErr && formErrors[target.name]) {
      setFormErrors((prev) => ({ ...prev, [target.name]: "" }));
    }

    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      setFormErrors((prev) => ({
        ...prev,
        [target.name]: validateField(target.name, target.value),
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

  async function handleSubmit(event) {
    event.preventDefault();
    if (debounceRef.current) clearTimeout(debounceRef.current);
    const errs = {};
    const emailErr = validateField("email", resetPasswordForm.email);
    const pwdErr = validateField("newPassword", resetPasswordForm.newPassword);
    if (emailErr) errs.email = emailErr;
    if (pwdErr) errs.newPassword = pwdErr;
    if (Object.keys(errs).length > 0) {
      setFormErrors(errs);
      return;
    }

    try {
      setSaving(true);
      setSubmitError("");
      await apiService.updateuser({
        userid: user.userid,
        email: resetPasswordForm.email.trim(),
        newPassword: resetPasswordForm.newPassword,
      });
      onSave();
    } catch (e) {
      setSubmitError(e.message || e.toString());
    } finally {
      setSaving(false);
    }
  }

  return (
    <Form onSubmit={handleSubmit} noValidate>
      <Modal.Header closeButton>
        <Modal.Title className="fs-5">{headerText}</Modal.Title>
      </Modal.Header>
      <Modal.Body>
        {submitError && (
          <div className="rm-status-banner is-error mb-3" role="alert">
            <BsExclamationCircle size={18} aria-hidden="true" className="mt-1 flex-shrink-0" />
            <div>{submitError}</div>
          </div>
        )}

        <div className="rm-form-narrow d-flex flex-column gap-3">
          <Form.Group controlId="edit-user-id">
            <Form.Label>User ID</Form.Label>
            <Form.Control value={user.userid} disabled className="rm-mono" />
            <div className="rm-field-help">
              User IDs are assigned at creation and cannot be changed.
            </div>
          </Form.Group>

          <Form.Group controlId="edit-user-email">
            <Form.Label>Email Address</Form.Label>
            <Form.Control
              type="email"
              name="email"
              value={resetPasswordForm.email}
              onChange={handleChange}
              onBlur={handleBlur}
              isInvalid={Boolean(formErrors.email)}
            />
            {formErrors.email && (
              <div className="rm-field-error" role="alert">
                <BsExclamationCircle aria-hidden="true" />
                <span>{formErrors.email}</span>
              </div>
            )}
          </Form.Group>

          <Form.Group controlId="edit-user-password">
            <Form.Label>New Password</Form.Label>
            <Form.Control
              type="password"
              name="newPassword"
              autoComplete="new-password"
              value={resetPasswordForm.newPassword}
              onChange={handleChange}
              onBlur={handleBlur}
              isInvalid={Boolean(formErrors.newPassword)}
            />
            <div className="rm-field-help">
              Leave blank to keep the user&apos;s current password, or enter at least 8 characters.
            </div>
            {formErrors.newPassword && (
              <div className="rm-field-error" role="alert">
                <BsExclamationCircle aria-hidden="true" />
                <span>{formErrors.newPassword}</span>
              </div>
            )}
          </Form.Group>
        </div>
      </Modal.Body>
      <Modal.Footer>
        <Button variant="outline-secondary" type="button" onClick={onClose}>
          Cancel
        </Button>
        <Button variant="primary" type="submit" disabled={saving}>
          {saving ? "Saving..." : "Save Changes"}
        </Button>
      </Modal.Footer>
    </Form>
  );
}
