import React from "react";
import { BsChevronRight } from "react-icons/bs";

export default function NameTag({ node, onSelect }) {
  if (node.parent && node.parent.id !== "__REACT_ARBORIST_INTERNAL_ROOT__") {
    return (
      <>
        <NameTag node={node.parent} onSelect={onSelect} />
        <BsChevronRight
          aria-hidden="true"
          size={14}
          style={{ color: "var(--rm-text-muted)", flexShrink: 0 }}
        />
        <button
          type="button"
          className="rm-breadcrumb-btn"
          onClick={() => onSelect(node)}
        >
          {node.data.name}
        </button>
      </>
    );
  }

  return (
    <button
      type="button"
      className="rm-breadcrumb-btn"
      onClick={() => onSelect(node)}
    >
      {node.data.name}
    </button>
  );
}