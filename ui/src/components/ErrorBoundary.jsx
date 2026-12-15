import React from "react";

class ErrorBoundary extends React.Component {
  state = { hasError: false };

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  componentDidCatch() {
    // Intentionally omit client-side error stack printing
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="rm-page">
          <div className="rm-card p-4" style={{ maxWidth: "560px" }}>
            <h1 className="rm-page-title mb-2">Something went wrong</h1>
            <p className="rm-page-subtitle mb-3">
              An unexpected display error occurred. Reload the page to continue.
            </p>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => window.location.reload()}
            >
              Reload Page
            </button>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}

export default ErrorBoundary;
