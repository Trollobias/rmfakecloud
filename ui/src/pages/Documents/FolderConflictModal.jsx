import React, { useEffect, useState } from "react";
import { Button, Modal } from "react-bootstrap";
import { BsFolderSymlink } from "react-icons/bs";
import styles from "./Documents.module.scss";

export default function FolderConflictModal({
  show,
  conflicts,
  onCancel,
  onResolve,
}) {
  const [strategy, setStrategy] = useState("merge");
  const [overwriteFiles, setOverwriteFiles] = useState(false);

  useEffect(() => {
    if (show) {
      setStrategy("merge");
      setOverwriteFiles(false);
    }
  }, [show]);

  const conflictingFolders = conflicts?.conflictingFolders || [];
  const conflictingFiles = conflicts?.conflictingFiles || [];
  const hasFolderConflicts = conflictingFolders.length > 0;
  const firstFolder = conflictingFolders[0];
  const renameExample = firstFolder
    ? `"${firstFolder.suggestedName}"`
    : '"Folder (1)"';

  return (
    <Modal
      show={show}
      onHide={onCancel}
      centered
      aria-labelledby="folder-conflict-title"
    >
      <Modal.Header closeButton>
        <Modal.Title
          id="folder-conflict-title"
          className="d-flex align-items-center gap-2 fs-5"
        >
          <BsFolderSymlink aria-hidden="true" />
          <span>
            {hasFolderConflicts
              ? "Folder already exists"
              : "File already exists"}
          </span>
        </Modal.Title>
      </Modal.Header>

      <Modal.Body className="d-flex flex-column gap-3">
        <p className="rm-prose mb-0" style={{ fontSize: "0.9375rem" }}>
          {hasFolderConflicts ? (
            <span className="tabular-nums">
              {conflictingFolders.length}{" "}
              {conflictingFolders.length === 1 ? "folder" : "folders"} already{" "}
              {conflictingFolders.length === 1 ? "exists" : "exist"} in this
              destination. Choose how to continue:
            </span>
          ) : (
            <span className="tabular-nums">
              {conflictingFiles.length}{" "}
              {conflictingFiles.length === 1 ? "file" : "files"} already{" "}
              {conflictingFiles.length === 1 ? "exists" : "exist"} in this
              destination. Choose how to continue:
            </span>
          )}
        </p>

        <ul className={styles.conflictList}>
          {conflictingFolders.slice(0, 5).map((f) => (
            <li key={f.existingId}>
              <strong>{f.path}</strong>
            </li>
          ))}
          {conflictingFolders.length > 5 && (
            <li className="tabular-nums">
              and {conflictingFolders.length - 5} more folders
            </li>
          )}
          {!hasFolderConflicts &&
            conflictingFiles.slice(0, 5).map((f) => (
              <li key={f.existingId}>
                <strong>{f.path}</strong>
              </li>
            ))}
          {!hasFolderConflicts && conflictingFiles.length > 5 && (
            <li className="tabular-nums">
              and {conflictingFiles.length - 5} more files
            </li>
          )}
        </ul>

        <div
          className={styles.choiceStack}
          role="radiogroup"
          aria-label="Conflict resolution"
        >
          <label
            className={`${styles.choiceCard} ${
              strategy === "merge" ? styles.choiceCardActive : ""
            }`}
          >
            <input
              type="radio"
              name="folder-conflict-strategy"
              value="merge"
              checked={strategy === "merge"}
              onChange={() => setStrategy("merge")}
              className={`form-check-input ${styles.choiceRadio}`}
            />
            <span>
              <span className={styles.choiceTitle}>
                {hasFolderConflicts ? "Merge" : "Keep both"}
              </span>
              <span className={styles.choiceDesc}>
                {hasFolderConflicts
                  ? "Combine uploaded items into the existing folder. Same-named files are kept safely as numbered copies unless overwrite is checked."
                  : "Save uploaded files with numbered names so existing files stay intact."}
              </span>
            </span>
          </label>

          {hasFolderConflicts ? (
            <label
              className={`${styles.choiceCard} ${
                strategy === "rename" ? styles.choiceCardActive : ""
              }`}
            >
              <input
                type="radio"
                name="folder-conflict-strategy"
                value="rename"
                checked={strategy === "rename"}
                onChange={() => setStrategy("rename")}
                className={`form-check-input ${styles.choiceRadio}`}
              />
              <span>
                <span className={styles.choiceTitle}>Rename</span>
                <span className={styles.choiceDesc}>
                  Create a separate folder such as {renameExample} and leave the
                  existing folder unchanged.
                </span>
              </span>
            </label>
          ) : (
            <label
              className={`${styles.choiceCard} ${
                strategy === "overwrite" ? styles.choiceCardActive : ""
              }`}
            >
              <input
                type="radio"
                name="folder-conflict-strategy"
                value="overwrite"
                checked={strategy === "overwrite"}
                onChange={() => setStrategy("overwrite")}
                className={`form-check-input ${styles.choiceRadio}`}
              />
              <span>
                <span className={styles.choiceTitle}>Replace</span>
                <span className={styles.choiceDesc}>
                  Overwrite matching files in place with the newly uploaded
                  versions.
                </span>
              </span>
            </label>
          )}
        </div>

        {hasFolderConflicts &&
          strategy === "merge" &&
          conflictingFiles.length > 0 && (
            <label className="d-flex align-items-center gap-2 mb-0" style={{ cursor: "pointer" }}>
              <input
                type="checkbox"
                className="form-check-input m-0"
                checked={overwriteFiles}
                onChange={(e) => setOverwriteFiles(e.target.checked)}
              />
              <span style={{ fontSize: "0.875rem", color: "var(--rm-text-secondary)" }}>
                Replace {conflictingFiles.length} matching{" "}
                {conflictingFiles.length === 1 ? "file" : "files"} inside merged
                folders
              </span>
            </label>
          )}
      </Modal.Body>

      <Modal.Footer>
        <Button variant="outline-secondary" type="button" onClick={onCancel}>
          Cancel
        </Button>
        <Button
          variant="primary"
          type="button"
          onClick={() => {
            if (!hasFolderConflicts) {
              onResolve({
                conflictStrategy: "merge",
                fileConflictStrategy:
                  strategy === "overwrite" ? "overwrite" : "rename",
              });
              return;
            }
            onResolve({
              conflictStrategy: strategy,
              fileConflictStrategy:
                strategy === "merge" && overwriteFiles ? "overwrite" : "rename",
            });
          }}
        >
          Continue
        </Button>
      </Modal.Footer>
    </Modal>
  );
}
