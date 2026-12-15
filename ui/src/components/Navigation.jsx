import React, { useState } from "react";
import { NavLink } from "react-router-dom";
import { NavDropdown, Offcanvas } from "react-bootstrap";
import {
  BsList,
  BsMoonStars,
  BsSun,
  BsPersonCircle,
  BsBoxArrowRight,
  BsPerson,
  BsCheck2,
} from "react-icons/bs";
import { logout } from "../common/actions";
import { useAuthState } from "../common/useAuthContext";
import { PALETTES, useTheme } from "../common/useTheme";

const NavigationBar = () => {
  const {
    state: { user },
    dispatch,
  } = useAuthState();
  const { theme, toggleTheme, palette, setPalette } = useTheme();
  const [menuOpen, setMenuOpen] = useState(false);

  const handleLogout = () => {
    setMenuOpen(false);
    logout(dispatch);
  };

  const isAdmin = Boolean(user && user.Roles && user.Roles[0] === "Admin");
  const isDark = theme === "dark";

  const navItems = user
    ? [
        { to: "/documents", label: "Documents" },
        { to: "/integrations", label: "Integrations" },
        { to: "/connect", label: "Connect" },
        { to: "/screenshare", label: "Screen Share" },
        { to: "/extension", label: "PDF Pusher" },
        ...(isAdmin ? [{ to: "/admin", label: "Admin" }] : []),
      ]
    : [];

  return (
    <header className="rm-navbar sticky-top">
      <div className="rm-navbar-inner">
        <div className="d-flex align-items-center gap-2">
          {user && (
            <button
              type="button"
              className="rm-icon-btn d-md-none"
              aria-label="Open navigation menu"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen(true)}
            >
              <BsList size={20} aria-hidden="true" />
            </button>
          )}
          <NavLink exact to="/" className="rm-brand">
            rmfakecloud
          </NavLink>
        </div>

        {user && (
          <nav aria-label="Primary navigation" className="d-none d-md-block">
            <ul className="rm-nav-links">
              {navItems.map((item) => (
                <li key={item.to}>
                  <NavLink
                    to={item.to}
                    activeClassName="active"
                    className="rm-nav-link"
                  >
                    {item.label}
                  </NavLink>
                </li>
              ))}
            </ul>
          </nav>
        )}

        <div className="rm-header-actions">
          <button
            type="button"
            role="switch"
            aria-checked={isDark}
            aria-label={`Dark mode (${isDark ? "on" : "off"})`}
            className="rm-switch"
            onClick={toggleTheme}
          >
            {isDark ? (
              <BsMoonStars size={16} aria-hidden="true" />
            ) : (
              <BsSun size={16} aria-hidden="true" />
            )}
            <span className="d-none d-sm-inline">
              {isDark ? "Dark" : "Light"}
            </span>
            <span
              className={`rm-switch-track ${isDark ? "is-on" : ""}`}
              aria-hidden="true"
            >
              <span className="rm-switch-thumb" />
            </span>
          </button>

          {user && (
            <NavDropdown
              id="userMenu"
              align="end"
              title={
                <span className="d-inline-flex align-items-center gap-2">
                  <BsPersonCircle size={18} aria-hidden="true" />
                  <span
                    className="d-none d-sm-inline text-truncate"
                    style={{ maxWidth: "14ch" }}
                  >
                    {user.UserID}
                  </span>
                </span>
              }
              className="rm-user-dropdown"
            >
              <NavDropdown.Item as={NavLink} to="/profile">
                <BsPerson aria-hidden="true" />
                <span>Profile</span>
              </NavDropdown.Item>
              <NavDropdown.Divider />
              <div
                className="px-3 py-1"
                style={{ fontSize: "0.75rem", fontWeight: 600, color: "var(--rm-text-muted)" }}
              >
                Palette
              </div>
              {PALETTES.map((p) => {
                const active = palette === p.id;
                return (
                  <NavDropdown.Item
                    key={p.id}
                    as="button"
                    type="button"
                    aria-checked={active}
                    onClick={() => setPalette(p.id)}
                  >
                    <span
                      className="rm-palette-dot"
                      style={{ backgroundColor: isDark ? p.darkSwatch : p.lightSwatch }}
                      aria-hidden="true"
                    />
                    <span className="flex-grow-1">{p.label}</span>
                    {active && <BsCheck2 size={15} aria-hidden="true" />}
                  </NavDropdown.Item>
                );
              })}
              <NavDropdown.Divider />
              <NavDropdown.Item as="button" type="button" onClick={handleLogout}>
                <BsBoxArrowRight aria-hidden="true" />
                <span>Log out</span>
              </NavDropdown.Item>
            </NavDropdown>
          )}
        </div>
      </div>

      {user && (
        <Offcanvas
          show={menuOpen}
          onHide={() => setMenuOpen(false)}
          placement="start"
          aria-labelledby="mobile-nav-title"
          style={{ maxWidth: "280px" }}
        >
          <Offcanvas.Header closeButton>
            <Offcanvas.Title id="mobile-nav-title" className="fw-bold">
              rmfakecloud
            </Offcanvas.Title>
          </Offcanvas.Header>
          <Offcanvas.Body className="d-flex flex-column gap-2 p-3">
            <nav aria-label="Mobile navigation" className="d-flex flex-column gap-1">
              {navItems.map((item) => (
                <NavLink
                  key={item.to}
                  to={item.to}
                  activeClassName="active"
                  className="rm-nav-link"
                  onClick={() => setMenuOpen(false)}
                >
                  {item.label}
                </NavLink>
              ))}
              <hr className="my-2" style={{ borderColor: "var(--rm-border-subtle)" }} />
              <div
                className="px-2 pb-1"
                style={{ fontSize: "0.75rem", fontWeight: 600, color: "var(--rm-text-muted)" }}
              >
                Palette
              </div>
              <div className="d-flex flex-wrap gap-2 px-1 pb-2" role="group" aria-label="Color palette">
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
              <hr className="my-2" style={{ borderColor: "var(--rm-border-subtle)" }} />
              <NavLink
                to="/profile"
                activeClassName="active"
                className="rm-nav-link"
                onClick={() => setMenuOpen(false)}
              >
                Profile
              </NavLink>
              <button
                type="button"
                className="rm-nav-link border-0 bg-transparent text-start w-100"
                onClick={handleLogout}
              >
                Log out
              </button>
            </nav>
          </Offcanvas.Body>
        </Offcanvas>
      )}
    </header>
  );
};

export default NavigationBar;
