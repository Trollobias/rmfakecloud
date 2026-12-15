import { useEffect, useRef, useState } from "react";
import Form from "react-bootstrap/Form";
import Button from "react-bootstrap/Button";
import { BsExclamationCircle } from "react-icons/bs";
import { toast } from "react-toastify";

import apiservice from "../../services/api.service";
import { useAuthState } from "../../common/useAuthContext";
import PasswordField from "./PasswordField";
import { logout } from "../../common/actions";

export default function ResetPassword() {
  const {
    state: { user },
    dispatch,
  } = useAuthState();
  const userId = user?.UserID || "";

  const [formErrors, setFormErrors] = useState({});
  const [saving, setSaving] = useState(false);
  const [resetPasswordForm, setResetPasswordForm] = useState({
    userid: userId,
    currentPassword: "",
    newPassword: "",
    confirmNewPassword: "",
  });

  const debounceRef = useRef(null);

  useEffect(() => {
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, []);

  function validateField(name, value, form = resetPasswordForm) {
    if (name === "currentPassword" && !value) {
      return "Current password is required.";
    }
    if (name === "newPassword") {
      if (!value) return "New password is required.";
      if (value.length < 8) return "Password must be at least 8 characters.";
      if (value.length > 128) return "Password must be 128 characters or fewer.";
    }
    if (name === "confirmNewPassword") {
      if (!value) return "Confirm your new password.";
      if (value !== form.newPassword) return "Passwords do not match.";
    }
    return "";
  }

  function handleChange({ target }) {
    const next = { ...resetPasswordForm, [target.name]: target.value };
    setResetPasswordForm(next);

    const immediateErr = validateField(target.name, target.value, next);
    setFormErrors((prev) => {
      const updated = { ...prev, error: "" };
      if (!immediateErr && prev[target.name]) {
        updated[target.name] = "";
      }
      if (
        target.name === "newPassword" &&
        next.confirmNewPassword &&
        next.confirmNewPassword === target.value
      ) {
        updated.confirmNewPassword = "";
      }
      return updated;
    });

    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      setFormErrors((prev) => ({
        ...prev,
        [target.name]: validateField(target.name, target.value, next),
        ...(target.name === "newPassword" && next.confirmNewPassword
          ? {
              confirmNewPassword: validateField(
                "confirmNewPassword",
                next.confirmNewPassword,
                next
              ),
            }
          : {}),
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

  function formIsValid() {
    const _errors = {};
    ["currentPassword", "newPassword", "confirmNewPassword"].forEach((field) => {
      const msg = validateField(field, resetPasswordForm[field]);
      if (msg) _errors[field] = msg;
    });
    setFormErrors(_errors);
    return Object.keys(_errors).length === 0;
  }

  function handleSubmit(event) {
    event.preventDefault();
    if (debounceRef.current) clearTimeout(debounceRef.current);
    if (!formIsValid()) return;

    setSaving(true);
    apiservice
      .resetPassword(resetPasswordForm)
      .then((r) => {
        if (r.ok) {
          toast.success("Password updated. Please sign in again.");
          logout(dispatch);
          return null;
        }
        if (r.status === 400) {
          return r.json();
        }
        throw new Error("Unable to update password (status " + r.status + ")");
      })
      .then((j) => {
        if (!j) return;
        if (j.error) {
          setFormErrors({ error: j.error });
        } else {
          setFormErrors({ error: "Invalid password details." });
        }
      })
      .catch((e) => {
        setFormErrors({
          error: e.message || e.toString(),
        });
      })
      .finally(() => {
        setSaving(false);
      });
  }

  return (
    <section className="rm-card p-4" aria-labelledby="reset-password-heading">
      <h2 id="reset-password-heading" className="fs-5 fw-bold mb-3">
        Change Password
      </h2>
      <Form onSubmit={handleSubmit} autoComplete="off" noValidate className="rm-form-narrow d-flex flex-column gap-3">
        {formErrors.error && (
          <div className="rm-status-banner is-error" role="alert">
            <BsExclamationCircle size={18} aria-hidden="true" className="mt-1 flex-shrink-0" />
            <div>{formErrors.error}</div>
          </div>
        )}

        <Form.Group controlId="formPassword">
          <Form.Label>Current Password</Form.Label>
          <Form.Control
            name="currentPassword"
            type="password"
            value={resetPasswordForm.currentPassword}
            onChange={handleChange}
            onBlur={handleBlur}
            autoComplete="current-password"
            isInvalid={Boolean(formErrors.currentPassword)}
          />
          {formErrors.currentPassword && (
            <div className="rm-field-error" role="alert">
              <BsExclamationCircle aria-hidden="true" />
              <span>{formErrors.currentPassword}</span>
            </div>
          )}
        </Form.Group>

        <Form.Group controlId="formNewPassword">
          <Form.Label>New Password</Form.Label>
          <PasswordField
            id="formNewPassword"
            name="newPassword"
            value={resetPasswordForm.newPassword}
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

        <Form.Group controlId="formConfirmNewPassword">
          <Form.Label>Confirm New Password</Form.Label>
          <PasswordField
            id="formConfirmNewPassword"
            name="confirmNewPassword"
            value={resetPasswordForm.confirmNewPassword}
            onChange={handleChange}
            onBlur={handleBlur}
            isInvalid={Boolean(formErrors.confirmNewPassword)}
          />
          {formErrors.confirmNewPassword && (
            <div className="rm-field-error" role="alert">
              <BsExclamationCircle aria-hidden="true" />
              <span>{formErrors.confirmNewPassword}</span>
            </div>
          )}
        </Form.Group>

        <div className="pt-1">
          <Button variant="primary" type="submit" disabled={saving}>
            {saving ? "Updating..." : "Update Password"}
          </Button>
        </div>
      </Form>
    </section>
  );
}
