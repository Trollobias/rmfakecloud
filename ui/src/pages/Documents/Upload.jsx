import React, { forwardRef, useImperativeHandle, useMemo, useState } from "react";
import { useDropzone } from "react-dropzone";
import { Spinner } from "react-bootstrap";
import { BsCloudUpload, BsCheckCircle, BsExclamationTriangle } from "react-icons/bs";
import { toast } from "react-toastify";
import apiservice from "../../services/api.service";
import ConfirmModal from "../../components/ConfirmModal";
import styles from "./Documents.module.scss";

const StyledDropzone = forwardRef(function StyledDropzone(
  { filesUploaded, uploadFolder },
  ref
) {
  const [uploading, setUploading] = useState(false);
  const [conflictState, setConflictState] = useState(null);

  const performUpload = async (files) => {
    const totalFiles = files.length;
    let uploadedCount = 0;
    const batchSize = 100;

    while (uploadedCount < totalFiles) {
      const batch = files.slice(uploadedCount, uploadedCount + batchSize);
      try {
        await apiservice.upload(uploadFolder, batch);
        uploadedCount += batchSize;
      } catch (e) {
        if (e.status === 409 && e.docId) {
          const shouldOverwrite = await new Promise((resolve) => {
            setConflictState({
              message: e.message,
              resolve,
            });
          });
          setConflictState(null);
          if (shouldOverwrite) {
            await apiservice.deleteDocument(e.docId);
            await apiservice.upload(uploadFolder, batch);
            uploadedCount += batchSize;
            continue;
          }
          return;
        }
        throw e;
      }
    }
  };

  const onDrop = async (acceptedFiles) => {
    if (!acceptedFiles.length) return;
    try {
      setUploading(true);
      await performUpload(acceptedFiles);
      toast.success(
        acceptedFiles.length === 1
          ? `Uploaded ${acceptedFiles[0].name}`
          : `Uploaded ${acceptedFiles.length} files`
      );
      filesUploaded();
    } catch (e) {
      toast.error("Upload failed: " + e.message);
    } finally {
      setUploading(false);
    }
  };

  const {
    getRootProps,
    getInputProps,
    isDragActive,
    isDragAccept,
    isDragReject,
    open,
  } = useDropzone({
    accept: {
      "application/pdf": [],
      "application/zip": [".zip", ".rmdoc"],
      "application/epub+zip": [],
    },
    onDropAccepted: onDrop,
    maxSize: 1 * 1024 * 1024 * 1024,
  });

  useImperativeHandle(ref, () => ({
    openPicker: () => open(),
  }));

  const className = useMemo(() => {
    return `${styles.uploadZone}
      ${isDragActive ? styles.uploadActive : ""}
      ${isDragAccept ? styles.uploadAccept : ""}
      ${isDragReject ? styles.uploadReject : ""}`;
  }, [isDragActive, isDragReject, isDragAccept]);

  let icon = <BsCloudUpload size={22} aria-hidden="true" />;
  let message = "Drop PDF, EPUB, or .rmdoc files here, or click to browse";

  if (isDragReject) {
    icon = <BsExclamationTriangle size={22} aria-hidden="true" />;
    message = "Unsupported file type. Use PDF, EPUB, or .rmdoc.";
  } else if (isDragAccept) {
    icon = <BsCheckCircle size={22} aria-hidden="true" />;
    message = "Release to upload into this folder";
  }

  return (
    <>
      {uploading ? (
        <div className={styles.uploadZone} role="status" aria-live="polite">
          <Spinner animation="border" size="sm" aria-hidden="true" />
          <span className="fw-semibold">Uploading documents...</span>
        </div>
      ) : (
        <div {...getRootProps({ className })}>
          <input {...getInputProps()} aria-label="Upload documents" />
          {icon}
          <span className="fw-medium" style={{ fontSize: "0.9375rem" }}>
            {message}
          </span>
        </div>
      )}

      <ConfirmModal
        show={Boolean(conflictState)}
        title="Overwrite existing document?"
        message={conflictState?.message || "A document with this name already exists."}
        confirmLabel="Overwrite"
        cancelLabel="Keep existing"
        variant="danger"
        onCancel={() => conflictState?.resolve(false)}
        onConfirm={() => conflictState?.resolve(true)}
      />
    </>
  );
});

export default StyledDropzone;
