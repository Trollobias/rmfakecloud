import React, { useEffect, useState } from "react";
import { BsChevronDown, BsChevronRight } from "react-icons/bs";
import FileIcon from "./FileIcon";
import styles from "./Documents.module.scss";

function matchesTerm(item, term) {
  if (!term) return true;
  const q = term.toLowerCase();
  if (item.name?.toLowerCase().includes(q)) return true;
  if (item.children) {
    return item.children.some((child) => matchesTerm(child, q));
  }
  return false;
}

function collectAncestorIds(entries, targetId, trail = []) {
  for (const item of entries) {
    if (item.id === targetId) return trail;
    if (item.children && item.children.length > 0) {
      const found = collectAncestorIds(item.children, targetId, [...trail, item.id]);
      if (found) return found;
    }
  }
  return null;
}

export function buildTreeNode(item, parentNode = null) {
  const node = {
    id: item.id,
    data: item,
    isLeaf: !item.isFolder,
    isRoot: item.id === "root" || item.id === "trash",
    parent: parentNode,
    children: [],
  };
  if (item.children && item.children.length > 0) {
    node.children = item.children.map((child) => buildTreeNode(child, node));
  }
  return node;
}

export function findNodeById(entries, targetId) {
  for (const item of entries) {
    const node = buildTreeNode(item, null);
    const hit = searchNode(node, targetId);
    if (hit) return hit;
  }
  return null;
}

function searchNode(node, targetId) {
  if (node.id === targetId) return node;
  for (const child of node.children) {
    const found = searchNode(child, targetId);
    if (found) return found;
  }
  return null;
}

function TreeBranch({
  items,
  parentNode,
  depth,
  selectedId,
  expandedIds,
  onToggleExpand,
  onSelectNode,
  term,
}) {
  const visible = items.filter((item) => matchesTerm(item, term));

  return (
    <ul className={styles.treeList} role={depth === 0 ? "tree" : "group"} aria-label={depth === 0 ? "Document folders" : undefined}>
      {visible.map((item) => {
        const node = buildTreeNode(item, parentNode);
        const hasChildren = Boolean(item.isFolder && item.children && item.children.length > 0);
        const isExpanded = Boolean(term) || expandedIds.has(item.id);
        const isSelected = selectedId === item.id;

        return (
          <li
            key={item.id}
            role="treeitem"
            aria-expanded={item.isFolder ? isExpanded : undefined}
            aria-selected={isSelected}
          >
            <div
              className={`${styles.treeRow} ${isSelected ? styles.isSelected : ""}`}
              style={{ paddingLeft: `${depth * 16 + 4}px` }}
            >
              {hasChildren ? (
                <button
                  type="button"
                  className={styles.caretBtn}
                  onClick={(e) => {
                    e.stopPropagation();
                    onToggleExpand(item.id);
                  }}
                  aria-label={`${isExpanded ? "Collapse" : "Expand"} ${item.name}`}
                  aria-expanded={isExpanded}
                >
                  {isExpanded ? (
                    <BsChevronDown size={13} aria-hidden="true" />
                  ) : (
                    <BsChevronRight size={13} aria-hidden="true" />
                  )}
                </button>
              ) : (
                <span className={styles.caretSpacer} aria-hidden="true" />
              )}

              <button
                type="button"
                className={`${styles.treeSelectBtn} ${item.isFolder ? styles.isFolder : ""}`}
                aria-current={isSelected ? "location" : undefined}
                onClick={() => {
                  if (hasChildren && !expandedIds.has(item.id)) {
                    onToggleExpand(item.id, true);
                  }
                  onSelectNode(node);
                }}
              >
                <FileIcon file={item} />
                <span className={styles.treeLabel}>{item.name}</span>
              </button>
            </div>

            {item.isFolder && isExpanded && item.children && item.children.length > 0 && (
              <TreeBranch
                items={item.children}
                parentNode={node}
                depth={depth + 1}
                selectedId={selectedId}
                expandedIds={expandedIds}
                onToggleExpand={onToggleExpand}
                onSelectNode={onSelectNode}
                term={term}
              />
            )}
          </li>
        );
      })}
    </ul>
  );
}

const DocumentTree = ({ selection, onSelect, term, entries }) => {
  const [expandedIds, setExpandedIds] = useState(() => new Set(["root"]));

  useEffect(() => {
    if (!selection?.id || !entries?.length) return;
    const ancestors = collectAncestorIds(entries, selection.id);
    if (ancestors && ancestors.length > 0) {
      setExpandedIds((prev) => {
        const next = new Set(prev);
        let changed = false;
        for (const id of ancestors) {
          if (!next.has(id)) {
            next.add(id);
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }
  }, [selection?.id, entries]);

  const handleToggleExpand = (id, forceOpen = false) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (forceOpen) {
        next.add(id);
      } else if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  if (!entries || entries.length === 0) {
    return (
      <p className="p-3 mb-0" style={{ color: "var(--rm-text-muted)", fontSize: "0.875rem" }}>
        No folders available.
      </p>
    );
  }

  return (
    <TreeBranch
      items={entries}
      parentNode={null}
      depth={0}
      selectedId={selection?.id}
      expandedIds={expandedIds}
      onToggleExpand={handleToggleExpand}
      onSelectNode={onSelect}
      term={term}
    />
  );
};

export default DocumentTree;
