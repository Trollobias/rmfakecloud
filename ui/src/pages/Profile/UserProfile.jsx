import React, { useState, useEffect } from "react";
import { toast } from "react-toastify";
import { useHistory } from "react-router-dom";
import { Button, Form } from "react-bootstrap";
import { BsExclamationCircle } from "react-icons/bs";

import NoMatch from "../404";
import { CardSkeleton } from "../../components/SkeletonBlock";
import useFetch from "../../hooks/useFetch";
import apiService from "../../services/api.service";

const userListUrl = "users";

export default function UserProfile({ userid }) {
  const { data: user, loading, error } = useFetch(`${userListUrl}/${userid}`);
  const history = useHistory();

  const [formErrors, setFormErrors] = useState({});
  const [saving, setSaving] = useState(false);
  const [profileForm, setProfileForm] = useState({
    newPassword: "",
    email: "",
  });

  useEffect(() => {
    if (!user) return;
    setProfileForm((oldState) => ({
      ...oldState,
      email: user.email || "",
    }));
  }, [user]);

  function handleChange({ target }) {
    setProfileForm({ ...profileForm, [target.name]: target.value });
  }

  async function handleSubmit(event) {
    event.preventDefault();
    try {
      setSaving(true);
      await apiService.updateuser({
        userid,
        newPassword: profileForm.newPassword,
        email: profileForm.email,
      });
      toast.success("User updated");
      history.push("/admin");
    } catch (e) {
      setFormErrors({ error: e.message || e.toString() });
    } finally {
      setSaving(false);
    }
  }

  if (loading) {
    return (
      <div className="rm-page">
        <CardSkeleton lines={4} />
      </div>
    );
  }
  if (error) {
    return (
      <div className="rm-page">
        <div className="rm-status-banner is-error" role="alert">
          <BsExclamationCircle size={18} aria-hidden="true" className="mt-1 flex-shrink-0" />
          <div>{error.message || "Failed to load user."}</div>
        </div>
      </div>
    );
  }
  if (!user) return <NoMatch />;

  return (
    <div className="rm-page">
      <div className="rm-card p-4" style={{ maxWidth: "560px" }}>
        <Form onSubmit={handleSubmit} className="rm-form-narrow d-flex flex-column gap-3" noValidate>
          <Form.Group controlId="profile-user-id">
            <Form.Label>User ID</Form.Label>
            <Form.Control value={user.userid} disabled className="rm-mono" />
            <div className="rm-field-help">User IDs cannot be changed after creation.</div>
          </Form.Group>
          <Form.Group controlId="formEmail">
            <Form.Label>Email Address</Form.Label>
            <Form.Control
              type="email"
              name="email"
              value={profileForm.email}
              onChange={handleChange}
            />
          </Form.Group>
          <Form.Group controlId="formPasswordRepeat">
            <Form.Label>New Password</Form.Label>
            <Form.Control
              type="password"
              value={profileForm.newPassword}
              name="newPassword"
              onChange={handleChange}
            />
          </Form.Group>
          {formErrors.error && (
            <div className="rm-status-banner is-error" role="alert">
              <BsExclamationCircle size={18} aria-hidden="true" className="mt-1 flex-shrink-0" />
              <div>{formErrors.error}</div>
            </div>
          )}
          <div>
            <Button variant="primary" type="submit" disabled={saving}>
              {saving ? "Saving..." : "Save Changes"}
            </Button>
          </div>
        </Form>
      </div>
    </div>
  );
}
