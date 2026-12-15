import { useEffect, useRef, useState } from "react";
import { Button, Form, Modal } from "react-bootstrap";
import {
  BsArrowCounterclockwise,
  BsArrowLeft,
  BsCheckCircle,
  BsCloudUpload,
  BsDownload,
  BsExclamationCircle,
  BsExclamationTriangle,
  BsFolder2Open,
  BsFolderPlus,
  BsFolderSymlink,
  BsGrid,
  BsListUl,
  BsTag,
  BsTrash,
  BsX,
} from "react-icons/bs";
import { toast } from "react-toastify";

import apiservice from "../../services/api.service";
import Upload from "./Upload";
import FileList from "./FileList";
import DownloadModal from "./DownloadModal";
import NameTag from "../../components/NameTag";
import ConfirmModal from "../../components/ConfirmModal";
import styles from "./Documents.module.scss";

export default function Folder({
  selection,
  onSelect,
  onUpdate,
  availableTags = [],
  activeTag = "",
  onClearTagFilter,
  onOpenDrawer,
}) {
  const [listStyle, setListStyle] = useState("list");
  const [folderName, setFolderName] = useState("");
  const [folderError, setFolderError] = useState("");
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [showDownloadModal, setShowDownloadModal] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [creating, setCreating] = useState(false);
  const [selectedIds, setSelectedIds] = useState([]);
  const [tagEditorItem, setTagEditorItem] = useState(null);
  const [tagDraft, setTagDraft] = useState("");
  const [savingTags, setSavingTags] = useState(false);
  const [tagError, setTagError] = useState("");
  const [statusNotice, setStatusNotice] = useState(null);
  const [isWorkspaceDragging, setIsWorkspaceDragging] = useState(false);

  const dropzoneRef = useRef(null);
  const debounceRef = useRef(null);
  const dragDepthRef = useRef(0);
  const folder = selection;
  const isTrash = folder?.id === "trash";
  const items = folder?.children || [];

  useEffect(() => {
    setSelectedIds([]);
    setIsWorkspaceDragging(false);
    dragDepthRef.current = 0;
  }, [folder?.id]);

  useEffect(() => {
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, []);

  const validateFolderName = (val) => {
    if (!val.trim()) {
      return "Folder name is required.";
    }
    return "";
  };

  const openCreateModal = () => {
    setFolderName("");
    setFolderError("");
    setShowCreateModal(true);
  };

  const onCreateFolderSubmit = async (e) => {
    e.preventDefault();
    if (debounceRef.current) clearTimeout(debounceRef.current);
    const err = validateFolderName(folderName);
    if (err) {
      setFolderError(err);
      return;
    }

    try {
      setCreating(true);
      await apiservice.createFolder({
        name: folderName.trim(),
        parentId: selection.id,
      });
      toast.success(`Created folder "${folderName.trim()}"`);
      setFolderName("");
      setFolderError("");
      setShowCreateModal(false);
      onUpdate();
    } catch (error) {
      setFolderError(error.message || "Failed to create folder.");
    } finally {
      setCreating(false);
    }
  };

  const selectedItems = items.filter((item) => selectedIds.includes(item.id));
  const selectedNames = selectedItems.map((item) => item.data?.name || item.id);
  const selectedCount = selectedIds.length;

  const restoreIds = async (ids, targetParentId = "") => {
    let restored = 0;
    for (const id of ids) {
      try {
        await apiservice.moveDocument(id, targetParentId);
        restored += 1;
      } catch {
        toast.error("Failed to restore an item.");
      }
    }
    if (restored > 0) {
      toast.success(
        restored === 1 ? "Restored 1 item" : `Restored ${restored} items`
      );
      onUpdate();
    }
  };

  const handleRestoreSelected = async () => {
    if (selectedCount === 0) return;
    setRestoring(true);
    await restoreIds(selectedIds, "");
    setSelectedIds([]);
    setRestoring(false);
  };

  const confirmDelete = async () => {
    if (selectedCount === 0) return;
    setDeleting(true);

    if (isTrash) {
      let successCount = 0;
      for (const id of selectedIds) {
        const file = items.find((f) => f.id === id);
        const name = file?.data?.name || id;
        try {
          await apiservice.deleteDocument(id);
          successCount += 1;
        } catch {
          toast.error(`Failed to delete ${name}`);
        }
      }

      if (successCount > 0) {
        toast.success(
          successCount === 1
            ? `Permanently deleted ${selectedNames[0]}`
            : `Permanently deleted ${successCount} items`
        );
      }
    } else {
      const originParentId = selection.id === "root" ? "" : selection.id;
      const movedIds = [];

      for (const id of selectedIds) {
        const file = items.find((f) => f.id === id);
        const name = file?.data?.name || id;
        try {
          await apiservice.moveDocument(id, "trash");
          movedIds.push(id);
        } catch {
          toast.error(`Failed to delete ${name}`);
        }
      }

      if (movedIds.length > 0) {
        const summary =
          movedIds.length === 1
            ? `Moved ${selectedNames[0]} to Trash`
            : `Moved ${movedIds.length} items to Trash`;
        toast.info(
          ({ closeToast }) => (
            <div className="d-flex align-items-center justify-content-between gap-3">
              <span>{summary}</span>
              <Button
                variant="outline-secondary"
                size="sm"
                onClick={() => {
                  closeToast?.();
                  restoreIds(movedIds, originParentId);
                }}
              >
                Undo
              </Button>
            </div>
          ),
          { autoClose: 7000 }
        );
      }
    }

    setDeleting(false);
    setShowDeleteModal(false);
    setSelectedIds([]);
    onUpdate();
  };

  const handleSelectItem = (id) => {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  };

  const handleToggleSelectAll = () => {
    if (items.length === 0) return;
    const allSelected = items.every((item) => selectedIds.includes(item.id));
    setSelectedIds(allSelected ? [] : items.map((item) => item.id));
  };

  const openTagEditor = (item) => {
    const existingTags = Array.isArray(item?.data?.tags) ? item.data.tags : [];
    setTagEditorItem(item);
    setTagDraft(existingTags.join(", "));
    setTagError("");
  };

  const handleTogglePresetTag = (presetTag) => {
    const parts = tagDraft
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const idx = parts.findIndex((p) => p.toLowerCase() === presetTag.toLowerCase());
    if (idx >= 0) {
      parts.splice(idx, 1);
    } else {
      parts.push(presetTag);
    }
    setTagDraft(parts.join(", "));
  };

  const onSaveTagsSubmit = async (e) => {
    e.preventDefault();
    if (!tagEditorItem) return;
    try {
      setSavingTags(true);
      setTagError("");
      await apiservice.updateDocumentTags(tagEditorItem.id, tagDraft);
      toast.success(`Updated tags for "${tagEditorItem.data?.name || "document"}"`);
      setTagEditorItem(null);
      onUpdate();
    } catch (error) {
      setTagError(error.message || "Failed to update tags.");
    } finally {
      setSavingTags(false);
    }
  };

  const handleWorkspaceDragEnter = (e) => {
    if (isTrash) return;
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setIsWorkspaceDragging(true);
  };

  const handleWorkspaceDragOver = (e) => {
    if (isTrash) return;
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  };

  const handleWorkspaceDragLeave = (e) => {
    if (isTrash) return;
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsWorkspaceDragging(false);
    }
  };

  const handleWorkspaceDrop = (e) => {
    if (isTrash) return;
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    dragDepthRef.current = 0;
    setIsWorkspaceDragging(false);
    dropzoneRef.current?.handleDrop(e.dataTransfer);
  };

  const handleDownloadComplete = (summary) => {
    setShowDownloadModal(false);
    const skippedCount = summary?.unsupported?.length || 0;
    const warningCount = summary?.warnings?.length || 0;
    if (skippedCount > 0) {
      const msg = `Downloaded ${summary.filename} (${skippedCount} ${
        skippedCount === 1 ? "item" : "items"
      } could not be converted to PDF; see _export_notes.txt).`;
      setStatusNotice({ type: "warning", message: msg });
      toast.warning(msg);
    } else if (warningCount > 0) {
      const msg = `Downloaded ${summary.filename}. ${summary.warnings[0]}`;
      setStatusNotice({ type: "warning", message: msg });
      toast.info(msg);
    } else {
      const msg = `Downloaded ${summary.filename}.`;
      setStatusNotice({ type: "success", message: msg });
      toast.success(msg);
    }
  };

  if (!folder) {
    return null;
  }

  const downloadLabel =
    selectedCount === 1 ? "Download 1 item" : `Download ${selectedCount} items`;
  const deleteLabel =
    selectedCount > 0
      ? `Delete ${selectedCount} ${selectedCount === 1 ? "item" : "items"}`
      : "Delete";

  return (
    <>
      <nav aria-label="Breadcrumb" className={styles.breadcrumbBar}>
        {onOpenDrawer && (
          <Button
            variant="outline-secondary"
            size="sm"
            className={styles.mobileDrawerBtn}
            onClick={onOpenDrawer}
            aria-label="Open folders drawer"
          >
            <BsFolder2Open aria-hidden="true" />
            <span>Folders</span>
          </Button>
        )}
        {folder.parent && (
          <Button
            variant="outline-secondary"
            size="sm"
            onClick={() => onSelect(folder.parent)}
            aria-label={`Back to ${folder.parent.data?.name || "parent folder"}`}
            className="d-inline-flex align-items-center gap-1 me-1"
          >
            <BsArrowLeft aria-hidden="true" />
            <span>Back</span>
          </Button>
        )}
        <NameTag node={folder} onSelect={onSelect} />
      </nav>

      <div className={styles.folderToolbar}>
        <div className={styles.toolbarGroup}>
          {!isTrash ? (
            <>
              <Button
                variant="primary"
                onClick={() => dropzoneRef.current?.openPicker()}
                className="d-inline-flex align-items-center gap-2"
              >
                <BsCloudUpload aria-hidden="true" />
                <span>Upload Files</span>
              </Button>

              <Button
                variant="outline-secondary"
                onClick={() => dropzoneRef.current?.openFolderPicker()}
                className="d-inline-flex align-items-center gap-2"
              >
                <BsFolderSymlink aria-hidden="true" />
                <span>Upload Folder</span>
              </Button>

              <Button
                variant="outline-secondary"
                onClick={openCreateModal}
                className="d-inline-flex align-items-center gap-2"
              >
                <BsFolderPlus aria-hidden="true" />
                <span>New Folder</span>
              </Button>
            </>
          ) : (
            <Button
              variant="outline-secondary"
              onClick={handleRestoreSelected}
              disabled={selectedCount === 0 || restoring}
              className="d-inline-flex align-items-center gap-2"
            >
              <BsArrowCounterclockwise aria-hidden="true" />
              <span className="tabular-nums">
                {restoring
                  ? "Restoring..."
                  : selectedCount > 0
                    ? `Restore ${selectedCount} ${selectedCount === 1 ? "item" : "items"}`
                    : "Restore"}
              </span>
            </Button>
          )}
        </div>

        <div className={styles.toolbarGroup}>
          {!isTrash && selectedCount > 0 && (
            <>
              <Button
                variant="outline-primary"
                onClick={() => setShowDownloadModal(true)}
                className="d-inline-flex align-items-center gap-2"
              >
                <BsDownload aria-hidden="true" />
                <span className="tabular-nums">{downloadLabel}</span>
              </Button>

              <span className={styles.toolbarDivider} aria-hidden="true" />

              <Button
                variant="outline-danger"
                onClick={() => setShowDeleteModal(true)}
                className="d-inline-flex align-items-center gap-2"
              >
                <BsTrash aria-hidden="true" />
                <span className="tabular-nums">{deleteLabel}</span>
              </Button>
            </>
          )}

          {isTrash && (
            <Button
              variant={selectedCount > 0 ? "outline-danger" : "outline-secondary"}
              onClick={() => setShowDeleteModal(true)}
              disabled={selectedCount === 0}
              className="d-inline-flex align-items-center gap-2"
            >
              <BsTrash aria-hidden="true" />
              <span className="tabular-nums">{deleteLabel}</span>
            </Button>
          )}

          <div
            className={styles.segmentedGroup}
            role="group"
            aria-label="View layout"
          >
            <button
              type="button"
              className={`${styles.segmentedBtn} ${listStyle === "list" ? styles.isActive : ""}`}
              aria-pressed={listStyle === "list"}
              aria-label="List view"
              onClick={() => setListStyle("list")}
            >
              <BsListUl aria-hidden="true" />
              <span className="d-none d-sm-inline">List</span>
            </button>
            <button
              type="button"
              className={`${styles.segmentedBtn} ${listStyle === "grid" ? styles.isActive : ""}`}
              aria-pressed={listStyle === "grid"}
              aria-label="Grid view"
              onClick={() => setListStyle("grid")}
            >
              <BsGrid aria-hidden="true" />
              <span className="d-none d-sm-inline">Grid</span>
            </button>
          </div>
        </div>
      </div>

      {statusNotice && (
        <div
          className={`rm-status-banner justify-content-between align-items-center ${
            statusNotice.type === "error"
              ? "is-error"
              : statusNotice.type === "warning"
                ? "is-warning"
                : "is-success"
          }`}
          role={statusNotice.type === "error" ? "alert" : "status"}
        >
          <div className="d-flex align-items-start gap-2">
            {statusNotice.type === "error" ? (
              <BsExclamationCircle
                size={18}
                aria-hidden="true"
                className="mt-1 flex-shrink-0"
                style={{ color: "var(--rm-danger)" }}
              />
            ) : statusNotice.type === "warning" ? (
              <BsExclamationTriangle
                size={18}
                aria-hidden="true"
                className="mt-1 flex-shrink-0"
                style={{ color: "var(--rm-warning)" }}
              />
            ) : (
              <BsCheckCircle
                size={18}
                aria-hidden="true"
                className="mt-1 flex-shrink-0"
                style={{ color: "var(--rm-success)" }}
              />
            )}
            <span>{statusNotice.message}</span>
          </div>
          <button
            type="button"
            className="rm-icon-btn"
            onClick={() => setStatusNotice(null)}
            aria-label="Dismiss notification"
          >
            <BsX size={18} aria-hidden="true" />
          </button>
        </div>
      )}

      {activeTag && (
        <div className="rm-inline-note d-flex align-items-center justify-content-between gap-2 flex-wrap">
          <span>
            Filtered by tag <strong>{activeTag}</strong>
          </span>
          {onClearTagFilter && (
            <Button variant="outline-secondary" size="sm" onClick={onClearTagFilter}>
              Clear filter
            </Button>
          )}
        </div>
      )}

      {isTrash && selectedCount === 0 && items.length > 0 && (
        <div className="rm-inline-note">
          Trash view — select items to restore or permanently delete.
        </div>
      )}

      <div
        className={`${styles.dropWorkspace} ${
          isWorkspaceDragging ? styles.dropWorkspaceActive : ""
        }`}
        onDragEnter={handleWorkspaceDragEnter}
        onDragOver={handleWorkspaceDragOver}
        onDragLeave={handleWorkspaceDragLeave}
        onDrop={handleWorkspaceDrop}
      >
        {isWorkspaceDragging && !isTrash && (
          <div className={styles.dropOverlay} aria-hidden="true">
            <BsCloudUpload size={28} />
            <span className="fw-semibold">
              Release to upload files or folders into{" "}
              {folder.data?.name || "My Files"}
            </span>
          </div>
        )}

        {!isTrash && (
          <Upload
            ref={dropzoneRef}
            filesUploaded={() => {
              setSelectedIds([]);
              onUpdate();
            }}
            uploadFolder={selection.id}
            onStatus={setStatusNotice}
          />
        )}

        <FileList
          listStyle={listStyle}
          files={items}
          onSelect={onSelect}
          selectedIds={selectedIds}
          onSelectItem={handleSelectItem}
          onToggleSelectAll={handleToggleSelectAll}
          onEditTags={openTagEditor}
          isTrash={isTrash}
        />
      </div>

      <DownloadModal
        show={showDownloadModal}
        selectedIds={selectedIds}
        selectedCount={selectedCount}
        onCancel={() => setShowDownloadModal(false)}
        onComplete={handleDownloadComplete}
      />

      <Modal
        show={showCreateModal}
        onHide={() => setShowCreateModal(false)}
        centered
        aria-labelledby="create-folder-title"
      >
        <Form onSubmit={onCreateFolderSubmit} noValidate>
          <Modal.Header closeButton>
            <Modal.Title id="create-folder-title" className="fs-5">
              Create Folder
            </Modal.Title>
          </Modal.Header>
          <Modal.Body>
            <Form.Group controlId="new-folder-name" className="rm-form-narrow">
              <Form.Label>Folder Name</Form.Label>
              <Form.Control
                autoFocus
                type="text"
                value={folderName}
                onChange={(e) => {
                  const val = e.target.value;
                  setFolderName(val);
                  if (folderError && val.trim()) {
                    setFolderError("");
                  }
                  if (debounceRef.current) clearTimeout(debounceRef.current);
                  debounceRef.current = setTimeout(() => {
                    setFolderError(validateFolderName(val));
                  }, 600);
                }}
                onBlur={() => {
                  if (debounceRef.current) clearTimeout(debounceRef.current);
                  setFolderError(validateFolderName(folderName));
                }}
                isInvalid={Boolean(folderError)}
              />
              {folderError && (
                <div className="rm-field-error" role="alert">
                  <BsExclamationCircle aria-hidden="true" />
                  <span>{folderError}</span>
                </div>
              )}
            </Form.Group>
          </Modal.Body>
          <Modal.Footer>
            <Button
              variant="outline-secondary"
              type="button"
              onClick={() => setShowCreateModal(false)}
            >
              Cancel
            </Button>
            <Button variant="primary" type="submit" disabled={creating}>
              {creating ? "Creating..." : "Create Folder"}
            </Button>
          </Modal.Footer>
        </Form>
      </Modal>

      <Modal
        show={Boolean(tagEditorItem)}
        onHide={() => setTagEditorItem(null)}
        centered
        aria-labelledby="edit-tags-title"
      >
        <Form onSubmit={onSaveTagsSubmit} noValidate>
          <Modal.Header closeButton>
            <Modal.Title id="edit-tags-title" className="fs-5">
              Edit Tags — {tagEditorItem?.data?.name}
            </Modal.Title>
          </Modal.Header>
          <Modal.Body>
            <Form.Group controlId="doc-tags-input" className="rm-form-narrow">
              <Form.Label>Document Tags</Form.Label>
              <Form.Control
                autoFocus
                type="text"
                value={tagDraft}
                onChange={(e) => {
                  setTagDraft(e.target.value);
                  if (tagError) setTagError("");
                }}
                placeholder="Research, Important, Reading"
              />
              <Form.Text className="d-block mt-1" style={{ color: "var(--rm-text-muted)" }}>
                Comma-separated tags (up to 12 tags per item). Synced with tablet .metadata.
              </Form.Text>
              {tagError && (
                <div className="rm-field-error mt-2" role="alert">
                  <BsExclamationCircle aria-hidden="true" />
                  <span>{tagError}</span>
                </div>
              )}
            </Form.Group>

            {availableTags.length > 0 && (
              <div className="mt-3">
                <span
                  className="d-block mb-2"
                  style={{ fontSize: "0.8125rem", fontWeight: 600, color: "var(--rm-text-secondary)" }}
                >
                  Quick toggle existing tags
                </span>
                <div className="d-flex flex-wrap gap-2">
                  {availableTags.map((t) => {
                    const active = tagDraft
                      .split(",")
                      .map((s) => s.trim().toLowerCase())
                      .includes(t.tag.toLowerCase());
                    return (
                      <button
                        key={t.tag}
                        type="button"
                        className={`${styles.tagFilterBtn} ${active ? styles.isActive : ""}`}
                        aria-pressed={active}
                        onClick={() => handleTogglePresetTag(t.tag)}
                      >
                        <BsTag size={12} aria-hidden="true" />
                        <span>{t.tag}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </Modal.Body>
          <Modal.Footer>
            <Button
              variant="outline-secondary"
              type="button"
              onClick={() => setTagEditorItem(null)}
            >
              Cancel
            </Button>
            <Button variant="primary" type="submit" disabled={savingTags}>
              {savingTags ? "Saving..." : "Save Tags"}
            </Button>
          </Modal.Footer>
        </Form>
      </Modal>

      <ConfirmModal
        show={showDeleteModal}
        title={
          isTrash
            ? `Permanently delete ${selectedCount} ${selectedCount === 1 ? "item" : "items"}?`
            : `Delete ${selectedCount} ${selectedCount === 1 ? "item" : "items"}?`
        }
        message={
          isTrash
            ? "This permanently removes the selected items and cannot be undone."
            : "Selected items will move to Trash. You can undo this or restore them from Trash."
        }
        items={selectedNames}
        confirmLabel={`Delete ${selectedCount} ${selectedCount === 1 ? "item" : "items"}`}
        cancelLabel="Keep items"
        variant="danger"
        busy={deleting}
        onCancel={() => setShowDeleteModal(false)}
        onConfirm={confirmDelete}
      />
    </>
  );
}
