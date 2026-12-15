import DocumentTree, { findNodeById } from "./Tree";
import apiservice from "../../services/api.service";
import { useEffect, useState } from "react";
import { useParams, useHistory } from "react-router-dom";
import { Button, Form, InputGroup, Offcanvas } from "react-bootstrap";
import { BsExclamationCircle, BsSearch, BsTag, BsX } from "react-icons/bs";
import { toast } from "react-toastify";

import File from "./File";
import Folder from "./Folder";
import { CardSkeleton } from "../../components/SkeletonBlock";
import { useAuthState } from "../../common/useAuthContext";
import styles from "./Documents.module.scss";

export default function DocumentList() {
  const [selected, setSelected] = useState(null);
  const [term, setTerm] = useState("");
  const [showSearch, setShowSearch] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [counter, setCounter] = useState(0);
  const [entries, setEntries] = useState([]);
  const [availableTags, setAvailableTags] = useState([]);
  const [activeTag, setActiveTag] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");

  const { itemId } = useParams();
  const history = useHistory();
  const {
    state: { user },
  } = useAuthState();

  const onSelect = (node) => {
    setSelected(node);
    setDrawerOpen(false);
    if (node && node.id) {
      if (node.id === "root" || node.id === "trash") {
        history.push("/documents");
      } else {
        history.push(`/documents/${node.id}`);
      }
    }
  };

  const onUpdate = () => {
    setCounter((prev) => prev + 1);
  };

  const handleToggleTagFilter = (tag) => {
    setActiveTag((prev) =>
      prev.toLowerCase() === tag.toLowerCase() ? "" : tag
    );
  };

  useEffect(() => {
    let active = true;
    const loadDocs = async () => {
      try {
        setLoadError("");
        const [docRes, tagRes] = await Promise.all([
          apiservice.listDocument(activeTag),
          apiservice.listTags().catch(() => []),
        ]);
        if (!active) return;

        const { Trash, Entries } = docRes || {};
        setAvailableTags(Array.isArray(tagRes) ? tagRes : []);

        const root = {
          id: "root",
          name: "My Files",
          isFolder: true,
          icon: "device",
          children: Entries || [],
        };
        const trash = {
          id: "trash",
          name: "Trash",
          isFolder: true,
          icon: "trash",
          children: Trash || [],
        };
        const treeEntries = [root, trash];
        setEntries(treeEntries);

        const targetId = itemId || selected?.id || "root";
        const matched = findNodeById(treeEntries, targetId);
        if (matched) {
          setSelected(matched);
        } else {
          if (itemId && !activeTag) {
            toast.warning("Item not found, returning to My Files");
            history.replace("/documents");
          }
          setSelected(findNodeById(treeEntries, "root"));
        }
      } catch (e) {
        if (active) {
          const msg = e.message || "Failed to load documents";
          setLoadError(msg);
          toast.error(msg);
        }
      } finally {
        if (active) setLoading(false);
      }
    };

    loadDocs();
    return () => {
      active = false;
    };
  }, [counter, itemId, activeTag]);

  const railContent = (
    <>
      <div className={styles.railHeader}>
        <span className={styles.railTitle}>{user?.UserID || "Library"}</span>
        <button
          type="button"
          className="rm-icon-btn"
          onClick={() => {
            setShowSearch((s) => !s);
            setTerm("");
          }}
          aria-label={showSearch ? "Close folder search" : "Search folders"}
          aria-expanded={showSearch}
        >
          {showSearch ? <BsX size={18} aria-hidden="true" /> : <BsSearch size={16} aria-hidden="true" />}
        </button>
      </div>

      {showSearch && (
        <div className="p-2 border-bottom" style={{ borderColor: "var(--rm-border-subtle)" }}>
          <Form.Label htmlFor="docs-tree-search" className="mb-1">
            Filter Folders &amp; Files
          </Form.Label>
          <InputGroup>
            <InputGroup.Text>
              <BsSearch aria-hidden="true" />
            </InputGroup.Text>
            <Form.Control
              id="docs-tree-search"
              autoFocus
              type="search"
              value={term}
              onChange={(e) => setTerm(e.target.value)}
            />
          </InputGroup>
        </div>
      )}

      <div className={styles.railBody}>
        <DocumentTree
          selection={selected}
          onSelect={onSelect}
          term={term}
          entries={entries}
        />
      </div>
    </>
  );

  return (
    <div className={styles.docsShell}>
      <aside className={styles.docsRail} aria-label="Document folders">
        {railContent}
      </aside>

      <Offcanvas
        show={drawerOpen}
        onHide={() => setDrawerOpen(false)}
        placement="start"
        aria-labelledby="docs-drawer-title"
        style={{ maxWidth: "300px" }}
      >
        <Offcanvas.Header closeButton>
          <Offcanvas.Title id="docs-drawer-title" className="fw-bold fs-6">
            Folders
          </Offcanvas.Title>
        </Offcanvas.Header>
        <Offcanvas.Body className="p-0 d-flex flex-column">
          {railContent}
        </Offcanvas.Body>
      </Offcanvas>

      <section className={styles.docsMain} aria-label="Document workspace">
        {availableTags.length > 0 && (
          <div className={styles.tagFilterBar} role="region" aria-label="Filter documents by tag">
            <span className={styles.tagFilterHeading}>
              <BsTag size={14} aria-hidden="true" />
              <span>Tags:</span>
            </span>
            <button
              type="button"
              className={`${styles.tagFilterBtn} ${!activeTag ? styles.isActive : ""}`}
              aria-pressed={!activeTag}
              onClick={() => setActiveTag("")}
            >
              <span>All files</span>
            </button>
            {availableTags.map((item) => {
              const isSelected =
                activeTag.toLowerCase() === item.tag.toLowerCase();
              return (
                <button
                  key={item.tag}
                  type="button"
                  className={`${styles.tagFilterBtn} ${isSelected ? styles.isActive : ""}`}
                  aria-pressed={isSelected}
                  onClick={() => handleToggleTagFilter(item.tag)}
                >
                  <span>{item.tag}</span>
                  <span className={styles.tagCount}>({item.count})</span>
                </button>
              );
            })}
          </div>
        )}

        {loading && !selected ? (
          <CardSkeleton lines={4} />
        ) : loadError && !selected ? (
          <div className="rm-status-banner is-error justify-content-between flex-wrap" role="alert">
            <div className="d-flex align-items-start gap-2">
              <BsExclamationCircle size={18} aria-hidden="true" className="mt-1 flex-shrink-0" />
              <div>
                <strong>Unable to load documents.</strong> {loadError}
              </div>
            </div>
            <Button variant="primary" size="sm" onClick={onUpdate}>
              Retry
            </Button>
          </div>
        ) : (
          <>
            {selected && selected.isLeaf && (
              <File
                file={selected}
                onSelect={onSelect}
                onUpdate={onUpdate}
                availableTags={availableTags}
                onOpenDrawer={() => setDrawerOpen(true)}
              />
            )}
            {selected && !selected.isLeaf && (
              <Folder
                selection={selected}
                onSelect={onSelect}
                onUpdate={onUpdate}
                availableTags={availableTags}
                activeTag={activeTag}
                onClearTagFilter={() => setActiveTag("")}
                onOpenDrawer={() => setDrawerOpen(true)}
              />
            )}
          </>
        )}
      </section>
    </div>
  );
}
