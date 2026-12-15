import { useAuthState } from "../../common/useAuthContext";
import { PALETTES, useTheme } from "../../common/useTheme";
import ResetPassword from "./ResetPassword";

const Profile = () => {
  const {
    state: { user },
  } = useAuthState();
  const { theme, toggleTheme, palette, setPalette } = useTheme();

  const roleLabel = user?.Roles?.[0] || "Member";
  const isDark = theme === "dark";

  return (
    <div className="rm-page">
      <div className="rm-page-header">
        <div>
          <h1 className="rm-page-title">Profile</h1>
          <p className="rm-page-subtitle">
            View your account details, customize appearance, and update your password.
          </p>
        </div>
      </div>

      <div className="d-flex flex-column gap-4" style={{ maxWidth: "560px" }}>
        <section className="rm-card p-4" aria-labelledby="account-details-heading">
          <h2 id="account-details-heading" className="fs-5 fw-bold mb-3">
            Account Details
          </h2>
          <dl className="row mb-0 gy-2" style={{ fontSize: "0.9375rem" }}>
            <dt className="col-sm-4" style={{ color: "var(--rm-text-secondary)" }}>
              User ID
            </dt>
            <dd className="col-sm-8 mb-0 rm-mono fw-semibold">{user?.UserID || "—"}</dd>

            <dt className="col-sm-4" style={{ color: "var(--rm-text-secondary)" }}>
              Role
            </dt>
            <dd className="col-sm-8 mb-0">{roleLabel}</dd>

            {user?.scopes === "sync15" && (
              <>
                <dt className="col-sm-4" style={{ color: "var(--rm-text-secondary)" }}>
                  Sync Protocol
                </dt>
                <dd className="col-sm-8 mb-0 tabular-nums">Sync 1.5</dd>
              </>
            )}
          </dl>
        </section>

        <section className="rm-card p-4 d-flex flex-column gap-3" aria-labelledby="appearance-heading">
          <h2 id="appearance-heading" className="fs-5 fw-bold mb-0">
            Appearance
          </h2>

          <div className="d-flex flex-wrap align-items-center justify-content-between gap-2">
            <div>
              <div className="fw-semibold" style={{ fontSize: "0.9375rem" }}>
                Dark Mode
              </div>
              <div className="rm-inline-note">
                Applies immediately and remembers your choice.
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={isDark}
              className="rm-switch"
              onClick={toggleTheme}
            >
              <span>{isDark ? "Dark" : "Light"}</span>
              <span className={`rm-switch-track ${isDark ? "is-on" : ""}`} aria-hidden="true">
                <span className="rm-switch-thumb" />
              </span>
            </button>
          </div>

          <div>
            <div className="fw-semibold mb-2" style={{ fontSize: "0.9375rem" }}>
              Color Palette
            </div>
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
                      style={{ backgroundColor: isDark ? p.darkSwatch : p.lightSwatch }}
                      aria-hidden="true"
                    />
                    <span>{p.label}</span>
                  </button>
                );
              })}
            </div>
          </div>
        </section>

        <ResetPassword />
      </div>
    </div>
  );
};

export default Profile;
