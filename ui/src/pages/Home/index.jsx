import { Link } from "react-router-dom";
import { BsFolder2Open } from "react-icons/bs";

const Home = () => {
  return (
    <div className="rm-page">
      <div className="rm-page-header">
        <div>
          <h1 className="rm-page-title">Welcome to rmfakecloud</h1>
          <p className="rm-page-subtitle">
            Self-hosted cloud sync and backup for your reMarkable tablet and desktop clients.
          </p>
        </div>
        <Link
          to="/documents"
          className="btn btn-primary d-inline-flex align-items-center gap-2"
        >
          <BsFolder2Open aria-hidden="true" />
          <span>Open Documents</span>
        </Link>
      </div>

      <div className="d-flex flex-column gap-4" style={{ maxWidth: "760px" }}>
        <section className="rm-card p-4" aria-labelledby="home-about-heading">
          <h2 id="home-about-heading" className="fs-5 fw-bold mb-2">
            About
          </h2>
          <div className="rm-prose d-flex flex-column gap-2" style={{ color: "var(--rm-text-secondary)" }}>
            <p className="mb-0">
              This server provides a self-hosted replacement for the proprietary reMarkable Cloud so you can sync, back up, and manage your notebooks under your own control.
            </p>
            <p className="mb-0">
              Source code and updates are maintained on{" "}
              <a href="https://github.com/ddvk/rmfakecloud" target="_blank" rel="noopener noreferrer">GitHub</a>.
            </p>
          </div>
        </section>

        <section className="rm-card p-4" aria-labelledby="home-tips-heading">
          <h2 id="home-tips-heading" className="fs-5 fw-bold mb-3">
            Quick Start &amp; Tips
          </h2>
          <ul className="rm-prose mb-0 ps-3 d-flex flex-column gap-2" style={{ color: "var(--rm-text-secondary)" }}>
            <li>
              <strong style={{ color: "var(--rm-text)" }}>Documents:</strong> Select any folder in the navigation tree or table to browse files, and drop PDF, EPUB, or <code>.rmdoc</code> files to upload directly into that folder.
            </li>
            <li>
              <strong style={{ color: "var(--rm-text)" }}>Pair a device:</strong> Open <Link to="/connect">Connect</Link> to generate a one-time registration code for your tablet or desktop client.
            </li>
            <li>
              <strong style={{ color: "var(--rm-text)" }}>Command-line access:</strong> Use{" "}
              <a href="https://github.com/ddvk/rmapi" target="_blank" rel="noopener noreferrer">rmapi</a> by setting{" "}
              <code>RMAPI_HOST=https://rmfakecloud.example.com rmapi</code>.
            </li>
            <li>
              <strong style={{ color: "var(--rm-text)" }}>Documentation:</strong> See the{" "}
              <a href="https://ddvk.github.io/rmfakecloud/" target="_blank" rel="noopener noreferrer">online documentation</a> and{" "}
              <a href="https://github.com/ddvk/rmfakecloud/blob/master/README.md" target="_blank" rel="noopener noreferrer">README</a> for setup guides and the Read on reMarkable browser extension.
            </li>
          </ul>
        </section>
      </div>
    </div>
  );
};

export default Home;
