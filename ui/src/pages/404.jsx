import React from "react";
import { Link } from "react-router-dom";
import { BsCompass } from "react-icons/bs";

const NoMatch = () => {
  return (
    <div className="rm-page">
      <div className="rm-empty-state">
        <BsCompass size={28} aria-hidden="true" style={{ color: "var(--rm-text-muted)" }} />
        <h1 className="fs-4 fw-bold m-0">Page Not Found</h1>
        <p>
          The page you requested does not exist or may have moved.
        </p>
        <Link to="/documents" className="btn btn-primary">
          Open Documents
        </Link>
      </div>
    </div>
  );
};

export default NoMatch;
