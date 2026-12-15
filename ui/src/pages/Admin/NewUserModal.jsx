import React, { useEffect, useRef, useState } from "react";
import { Button, Form, Modal } from "react-bootstrap";
import { BsExclamationCircle } from "react-icons/bs";
import apiService from "../../services/api.service";

export default function NewUserModal({ onSave, onClose }) {
  const [formErrors, setFormErrors] = useState({});
  const [submitError, setSubmitError] = useState("");
  const [saving, setSaving] = useState(false);
  const [userForm, setUserForm] = useState({
    userid: "",
    email: "",
    newPassword: "",
  });

  const debounceRef = useRef(null);

  useEffect(() => {
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, []);

  function validateField(name, value) {
    const trimmed = String(value || "").trim();
    if (name === "userid" && !trimmed) {
      return "User ID is required.";
    }
    if (name === "email") {
      if (!trimmed) return "Email address is required.";
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
        return "Enter a valid email address.";
      }
    }
    if (name === "newPassword") {
      const pwd = String(value || "");
      if (!pwd) return "Password is required.";
      if (pwd.length < 8) return "Password must be at least 8 characters.";
      if (pwd.length > 128) return "Password must be 128 characters or fewer.";
    }
    return "";
  }

  function handleChange({ target }) {
    const next = { ...userForm, [target.name]: target.value };
    setUserForm(next);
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

  function validateAll() {
    const errs = {};
    ["userid", "email", "newPassword"].forEach((field) => {
      const msg = validateField(field, userForm[field]);
      if (msg) errs[field] = msg;
    });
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
      await apiService.createuser({
        userid: userForm.userid.trim(),
        email: userForm.email.trim(),
        newPassword: userForm.newPassword,
      });
      onSave();
    } catch (e) {
      setSubmitError(e.message || e.toString());
    } finally {
      setSaving(false);
    }
  }

  return (
    <Form onSubmit={handleSubmit} autoComplete="off" noValidate>
      <Modal.Header closeButton>
        <Modal.Title className="fs-5">New User</Modal.Title>
      </Modal.Header>
      <Modal.Body>
        {submitError && (
          <div className="rm-status-banner is-error mb-3" role="alert">
            <BsExclamationCircle size={18} aria-hidden="true" className="mt-1 flex-shrink-0" />
            <div>{submitError}</div>
          </div>
        )}

        <div className="rm-form-narrow d-flex flex-column gap-3">
          <Form.Group controlId="new-user-id">
            <Form.Label>User ID</Form.Label>
            <Form.Control
              autoFocus
              autoComplete="off"
              name="userid"
              value={userForm.userid}
              onChange={handleChange}
              onBlur={handleBlur}
              isInvalid={Boolean(formErrors.userid)}
            />
            {formErrors.userid && (
              <div className="rm-field-error" role="alert">
                <BsExclamationCircle aria-hidden="true" />
                <span>{formErrors.userid}</span>
              </div>
            )}
          </Form.Group>

          <Form.Group controlId="new-user-email">
            <Form.Label>Email Address</Form.Label>
            <Form.Control
              autoComplete="off"
              type="email"
              name="email"
              value={userForm.email}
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

          <Form.Group controlId="new-user-password">
            <Form.Label>Password</Form.Label>
            <Form.Control
              autoComplete="new-password"
              type="password"
              name="newPassword"
              value={userForm.newPassword}
              onChange={handleChange}
              onBlur={handleBlur}
              isInvalid={Boolean(formErrors.newPassword)}
            />
            <div className="rm-field-help">At least 8 characters.</div>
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
          {saving ? "Saving..." : "Create User"}
        </Button>
      </Modal.Footer>
    </Form>
  );
}
