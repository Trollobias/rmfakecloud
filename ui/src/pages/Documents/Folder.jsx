import { useEffect, useRef, useState } from "react";
import { Button, Form, Modal } from "react-bootstrap";
import {
  BsArrowCounterclockwise,
  BsArrowLeft,
  BsCloudUpload,
  BsExclamationCircle,
  BsFolder2Open,
  BsFolderPlus,
  BsGrid,
  BsListUl,
  BsTrash,
} from "react-icons/bs";
import { toast } from "react-toastify";

import apiservice from "../../services/api.service";
import Upload from "./Upload";
import FileList from "./FileList";
import NameTag from "../../components/NameTag";
import ConfirmModal from "../../components/ConfirmModal";
import styles from "./Documents.module.scss";

export default function Folder({
  selection,
  onSelect,
  onUpdate,
  onOpenDrawer,
}) {
  const [listStyle, setListStyle] = useState("list");
  const [folderName, setFolderName] = useState("");
  const [folderError, setFolderError] = useState("");
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [creating, setCreating] = useState(false);
  const [selectedIds, setSelectedIds] = useState([]);

  const dropzoneRef = useRef(null);
  const debounceRef = useRef(null);
  const folder = selection;
  const isTrash = folder?.id === "trash";
  const items = folder?.children || [];

  useEffect(() => {
    setSelectedIds([]);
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

  if (!folder) {
    return null;
  }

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
                <span>Upload</span>
              </Button>

              <Button
                variant="outline-secondary"
                onClick={openCreateModal}
                className="d-inline-flex align-items-center gap-2"
              >
                <BsFolderPlus aria-hidden="true" />
                <span>Create Folder</span>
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
          <Button
            variant={selectedCount > 0 ? "outline-danger" : "outline-secondary"}
            onClick={() => setShowDeleteModal(true)}
            disabled={selectedCount === 0}
            aria-describedby={selectedCount === 0 ? "delete-disabled-hint" : undefined}
            className="d-inline-flex align-items-center gap-2"
          >
            <BsTrash aria-hidden="true" />
            <span className="tabular-nums">{deleteLabel}</span>
          </Button>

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

      {selectedCount === 0 && items.length > 0 && (
        <div id="delete-disabled-hint" className="rm-inline-note">
          {isTrash
            ? "Trash view — select items to restore or permanently delete."
            : "Select items in the list to enable Delete."}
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
        />
      )}

      <FileList
        listStyle={listStyle}
        files={items}
        onSelect={onSelect}
        selectedIds={selectedIds}
        onSelectItem={handleSelectItem}
        onToggleSelectAll={handleToggleSelectAll}
        isTrash={isTrash}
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
