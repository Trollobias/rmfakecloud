import React from "react";

export function TableSkeleton({ rows = 4, cols = 4 }) {
  return (
    <div className="rm-table-wrap p-3" aria-busy="true" aria-label="Loading content">
      <div className="d-flex flex-column gap-3">
        {Array.from({ length: rows }).map((_, rIdx) => (
          <div key={rIdx} className="d-flex align-items-center gap-3">
            {Array.from({ length: cols }).map((__, cIdx) => (
              <div
                key={cIdx}
                className="rm-skeleton"
                style={{
                  height: "20px",
                  flex: cIdx === 0 ? 2 : 1,
                }}
              />
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

export function CardSkeleton({ lines = 3 }) {
  return (
    <div className="rm-card p-4" aria-busy="true" aria-label="Loading content">
      <div className="d-flex flex-column gap-3">
        <div className="rm-skeleton" style={{ height: "24px", width: "45%" }} />
        {Array.from({ length: lines }).map((_, idx) => (
          <div
            key={idx}
            className="rm-skeleton"
            style={{ height: "16px", width: `${85 - idx * 12}%` }}
          />
        ))}
      </div>
    </div>
  );
}
