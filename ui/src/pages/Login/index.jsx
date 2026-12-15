import React, { useCallback, useEffect, useRef, useState } from "react";
import { useHistory, useLocation } from "react-router-dom";
import { Button, Form, Spinner } from "react-bootstrap";
import { BsExclamationCircle, BsInfoCircle, BsShieldCheck } from "react-icons/bs";
import { toast } from "react-toastify";

import { useAuthState } from "../../common/useAuthContext";
import {
  clearAuthError,
  loginUser,
  registerUser,
  setupInitialAdmin,
} from "../../common/actions";
import { PALETTES, useTheme } from "../../common/useTheme";
import apiService from "../../services/api.service";

import styles from "./Login.module.scss";

const MIN_REGISTER_PASSWORD = 15;
const MIN_SETUP_PASSWORD = 8;

const Login = ({ initialMode = "login" }) => {
  const history = useHistory();
  const location = useLocation();
  const routeMode =
    location.pathname === "/register" || initialMode === "register"
      ? "register"
      : "login";

  const [mode, setMode] = useState(routeMode);
  const [username, setUsername] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [needsSetup, setNeedsSetup] = useState(false);
  const [registrationOpen, setRegistrationOpen] = useState(false);
  const [checkingSetup, setCheckingSetup] = useState(true);
  const [fieldErrors, setFieldErrors] = useState({});

  const { state, dispatch } = useAuthState();
  const { theme, palette, setPalette } = useTheme();
  const { errorMessage, loading, user } = state;
  const isDark = theme === "dark";
  const debounceRef = useRef(null);

  useEffect(() => {
    setMode(routeMode);
  }, [routeMode]);

  useEffect(() => {
    if (user) {
      history.replace("/documents");
    }
  }, [user, history]);

  useEffect(() => {
    let active = true;
    apiService
      .checkSetup()
      .then((res) => {
        if (active) {
          setNeedsSetup(Boolean(res?.needsSetup));
          setRegistrationOpen(Boolean(res?.registrationOpen));
        }
      })
      .finally(() => {
        if (active) setCheckingSetup(false);
      });
    return () => {
      active = false;
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, []);

  const switchMode = useCallback(
    (nextMode) => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
      setFieldErrors({});
      setPassword("");
      setConfirmPassword("");
      clearAuthError(dispatch);
      setMode(nextMode);
      const targetPath = nextMode === "register" ? "/register" : "/login";
      if (location.pathname !== targetPath) {
        history.push(targetPath);
      }
    },
    [dispatch, history, location.pathname]
  );

  // Allow Escape key to return from Register card back to Sign in
  useEffect(() => {
    if (mode !== "register" || needsSetup) return;
    const onKeyDown = (e) => {
      if (e.key === "Escape") {
        switchMode("login");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [mode, needsSetup, switchMode]);

  const isRegister = !needsSetup && mode === "register";

  const validateField = (name, value, overrides = {}) => {
    const currentPassword =
      overrides.password !== undefined ? overrides.password : password;
    const trimmed = String(value || "").trim();

    if (name === "username") {
      if (!trimmed) return "Username is required.";
      if (isRegister && !/^[a-zA-Z0-9.@_-]{2,64}$/.test(trimmed)) {
        return "Use 2–64 characters: letters, numbers, ., _, -, or @.";
      }
    }

    if (name === "email" && isRegister && trimmed) {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
        return "Enter a valid email address.";
      }
    }

    if (name === "password") {
      const raw = String(value || "");
      if (!raw) return "Password is required.";
      if (isRegister && raw.length < MIN_REGISTER_PASSWORD) {
        return `Password must be at least ${MIN_REGISTER_PASSWORD} characters.`;
      }
      if (needsSetup && raw.length < MIN_SETUP_PASSWORD) {
        return `Password must be at least ${MIN_SETUP_PASSWORD} characters.`;
      }
      if (raw.length > 128) {
        return "Password must be 128 characters or fewer.";
      }
    }

    if (name === "confirmPassword" && isRegister) {
      const raw = String(value || "");
      if (!raw) return "Confirm your password.";
      if (raw !== currentPassword) return "Passwords do not match.";
    }

    return "";
  };

  const handleFieldChange = (name, value, setter) => {
    setter(value);
    if (errorMessage) {
      clearAuthError(dispatch);
    }

    const overrides = name === "password" ? { password: value } : {};
    const immediateErr = validateField(name, value, overrides);

    setFieldErrors((prev) => {
      const next = { ...prev };
      if (!immediateErr && prev[name]) {
        next[name] = "";
      }
      if (
        name === "password" &&
        confirmPassword &&
        confirmPassword === value &&
        prev.confirmPassword
      ) {
        next.confirmPassword = "";
      }
      return next;
    });

    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      setFieldErrors((prev) => ({
        ...prev,
        [name]: validateField(name, value, overrides),
        ...(name === "password" && isRegister && confirmPassword
          ? {
              confirmPassword: validateField(
                "confirmPassword",
                confirmPassword,
                { password: value }
              ),
            }
          : {}),
      }));
    }, 600);
  };

  const handleFieldBlur = (name, value) => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    setFieldErrors((prev) => ({
      ...prev,
      [name]: validateField(name, value),
    }));
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (debounceRef.current) clearTimeout(debounceRef.current);

    const fieldsToCheck = isRegister
      ? [
          ["username", username],
          ["email", email],
          ["password", password],
          ["confirmPassword", confirmPassword],
        ]
      : [
          ["username", username],
          ["password", password],
        ];

    const errs = {};
    for (const [fieldName, fieldVal] of fieldsToCheck) {
      const msg = validateField(fieldName, fieldVal);
      if (msg) errs[fieldName] = msg;
    }

    if (Object.keys(errs).length > 0) {
      setFieldErrors(errs);
      return;
    }

    let ok = false;
    if (needsSetup) {
      ok = await setupInitialAdmin(dispatch, {
        email: username.trim(),
        password,
      });
    } else if (isRegister) {
      ok = await registerUser(dispatch, {
        username: username.trim(),
        email: email.trim() || undefined,
        password,
      });
      if (ok) {
        toast.success("Account created. Welcome to rmfakecloud.");
      }
    } else {
      ok = await loginUser(dispatch, {
        email: username.trim(),
        password,
      });
    }

    if (ok) {
      history.push("/documents");
    }
  };

  const headingText = needsSetup
    ? "Create Admin Account"
    : isRegister
      ? "Create account"
      : "Sign in";

  const subtitleText = needsSetup
    ? "Set up the initial administrator account for this server."
    : isRegister
      ? "Register a personal account to sync your notebooks and devices."
      : "Access your self-hosted reMarkable library.";

  const passwordRemaining = Math.max(0, MIN_REGISTER_PASSWORD - password.length);

  return (
    <div className={styles.container}>
      <div className={`rm-card p-4 ${styles.formContainer}`}>
        <div className="mb-4">
          <h1 className="rm-page-title">{headingText}</h1>
          <p className="rm-page-subtitle">{subtitleText}</p>
        </div>

        {needsSetup && !checkingSetup && (
          <div className="rm-status-banner mb-3" role="status">
            <BsShieldCheck size={18} aria-hidden="true" className="mt-1 flex-shrink-0" />
            <div style={{ fontSize: "0.875rem" }}>
              First-run setup is open once. After creating this account, sign-in requires your password.
            </div>
          </div>
        )}

        {isRegister && !checkingSetup && !registrationOpen && (
          <div className="rm-status-banner is-warning mb-3" role="status">
            <BsInfoCircle size={18} aria-hidden="true" className="mt-1 flex-shrink-0" />
            <div style={{ fontSize: "0.875rem" }}>
              Self-registration is currently disabled by the server administrator.
            </div>
          </div>
        )}

        {errorMessage && (
          <div className="rm-status-banner is-error mb-3" role="alert">
            <BsExclamationCircle size={18} aria-hidden="true" className="mt-1 flex-shrink-0" />
            <div>{errorMessage}</div>
          </div>
        )}

        {(!isRegister || registrationOpen || checkingSetup) && (
          <Form onSubmit={handleSubmit} noValidate className="d-flex flex-column gap-3">
            <Form.Group controlId="auth-username">
              <Form.Label>Username</Form.Label>
              <Form.Control
                value={username}
                autoFocus
                onChange={(e) =>
                  handleFieldChange("username", e.target.value, setUsername)
                }
                onBlur={(e) => handleFieldBlur("username", e.target.value)}
                disabled={loading || checkingSetup}
                autoComplete="username"
                isInvalid={Boolean(fieldErrors.username)}
              />
              {fieldErrors.username && (
                <div className="rm-field-error" role="alert">
                  <BsExclamationCircle aria-hidden="true" />
                  <span>{fieldErrors.username}</span>
                </div>
              )}
            </Form.Group>

            {isRegister && (
              <Form.Group controlId="auth-email">
                <Form.Label>Email (optional)</Form.Label>
                <Form.Control
                  type="email"
                  value={email}
                  onChange={(e) =>
                    handleFieldChange("email", e.target.value, setEmail)
                  }
                  onBlur={(e) => handleFieldBlur("email", e.target.value)}
                  disabled={loading || checkingSetup}
                  autoComplete="email"
                  isInvalid={Boolean(fieldErrors.email)}
                />
                {fieldErrors.email && (
                  <div className="rm-field-error" role="alert">
                    <BsExclamationCircle aria-hidden="true" />
                    <span>{fieldErrors.email}</span>
                  </div>
                )}
              </Form.Group>
            )}

            <Form.Group controlId="auth-password">
              <Form.Label>Password</Form.Label>
              <Form.Control
                type="password"
                value={password}
                onChange={(e) =>
                  handleFieldChange("password", e.target.value, setPassword)
                }
                onBlur={(e) => handleFieldBlur("password", e.target.value)}
                disabled={loading || checkingSetup}
                autoComplete={
                  needsSetup || isRegister ? "new-password" : "current-password"
                }
                isInvalid={Boolean(fieldErrors.password)}
              />
              {needsSetup && (
                <div className="rm-field-help">
                  At least {MIN_SETUP_PASSWORD} characters.
                </div>
              )}
              {isRegister && (
                <div className="rm-field-help tabular-nums">
                  {password.length === 0
                    ? `At least ${MIN_REGISTER_PASSWORD} characters.`
                    : passwordRemaining > 0
                      ? `${password.length} / ${MIN_REGISTER_PASSWORD} characters — add ${passwordRemaining} more.`
                      : `${password.length} characters — meets length requirement.`}
                </div>
              )}
              {fieldErrors.password && (
                <div className="rm-field-error" role="alert">
                  <BsExclamationCircle aria-hidden="true" />
                  <span>{fieldErrors.password}</span>
                </div>
              )}
            </Form.Group>

            {isRegister && (
              <Form.Group controlId="auth-confirm-password">
                <Form.Label>Confirm password</Form.Label>
                <Form.Control
                  type="password"
                  value={confirmPassword}
                  onChange={(e) =>
                    handleFieldChange(
                      "confirmPassword",
                      e.target.value,
                      setConfirmPassword
                    )
                  }
                  onBlur={(e) =>
                    handleFieldBlur("confirmPassword", e.target.value)
                  }
                  disabled={loading || checkingSetup}
                  autoComplete="new-password"
                  isInvalid={Boolean(fieldErrors.confirmPassword)}
                />
                {fieldErrors.confirmPassword && (
                  <div className="rm-field-error" role="alert">
                    <BsExclamationCircle aria-hidden="true" />
                    <span>{fieldErrors.confirmPassword}</span>
                  </div>
                )}
              </Form.Group>
            )}

            <Button
              type="submit"
              variant="primary"
              disabled={loading || checkingSetup}
              className="w-100 mt-1 d-inline-flex align-items-center justify-content-center gap-2"
            >
              {loading && (
                <Spinner animation="border" size="sm" aria-hidden="true" />
              )}
              <span>
                {loading
                  ? needsSetup || isRegister
                    ? "Creating account..."
                    : "Signing in..."
                  : needsSetup
                    ? "Create Admin Account"
                    : isRegister
                      ? "Create account"
                      : "Sign in"}
              </span>
            </Button>
          </Form>
        )}

        {!needsSetup && !checkingSetup && (
          <>
            {isRegister ? (
              <div className={styles.authPrompt}>
                <span>Already have an account?</span>
                <button
                  type="button"
                  className={styles.authLink}
                  onClick={() => switchMode("login")}
                >
                  Sign in
                </button>
              </div>
            ) : registrationOpen ? (
              <div className={styles.authPrompt}>
                <span>Don&apos;t have an account?</span>
                <button
                  type="button"
                  className={styles.authLink}
                  onClick={() => switchMode("register")}
                >
                  Register
                </button>
              </div>
            ) : (
              <p className={styles.registrationClosedNote}>
                Registration is currently disabled by the server administrator.
              </p>
            )}
          </>
        )}

        <div
          className="mt-4 pt-3 border-top d-flex flex-column gap-2"
          style={{ borderColor: "var(--rm-border-subtle)" }}
        >
          <span
            style={{
              fontSize: "0.8125rem",
              fontWeight: 600,
              color: "var(--rm-text-secondary)",
            }}
          >
            Color Palette
          </span>
          <div className="d-flex flex-wrap gap-2" role="group" aria-label="Color palette">
            {PALETTES.map((p) => {
              const active = palette === p.id;
              return (
                <button
                  key={p.id}
                  type="button"
                  aria-pressed={active}
                  className={`rm-palette-pill-btn ${active ? "is-active" : ""}`}
                  onClick={() => setPalette(p.id)}
                >
                  <span
                    className="rm-palette-dot"
                    style={{
                      backgroundColor: isDark ? p.darkSwatch : p.lightSwatch,
                    }}
                    aria-hidden="true"
                  />
                  <span>{p.label}</span>
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
};

export default Login;
