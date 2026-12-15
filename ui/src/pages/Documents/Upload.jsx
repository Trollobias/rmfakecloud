import React, {
  forwardRef,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import { Spinner } from "react-bootstrap";
import { BsCloudUpload } from "react-icons/bs";
import { toast } from "react-toastify";
import apiservice from "../../services/api.service";
import FolderConflictModal from "./FolderConflictModal";
import styles from "./Documents.module.scss";

const ALLOWED_EXTENSIONS = new Set([".pdf", ".epub", ".rmdoc", ".zip"]);
const IGNORED_FILENAMES = new Set([".ds_store", "thumbs.db", "desktop.ini"]);

function isIgnoredEntry(relPath) {
  const parts = String(relPath || "")
    .replace(/\\/g, "/")
    .split("/")
    .filter(Boolean);
  if (parts.length === 0) return true;
  if (parts.some((p) => p === "__MACOSX")) return true;
  const leaf = parts[parts.length - 1].toLowerCase();
  if (IGNORED_FILENAMES.has(leaf) || leaf.startsWith("._")) return true;
  return false;
}

function hasAllowedExtension(filename) {
  const dot = filename.lastIndexOf(".");
  if (dot <= 0) return false;
  return ALLOWED_EXTENSIONS.has(filename.slice(dot).toLowerCase());
}

function readAllDirectoryEntries(directoryReader) {
  return new Promise((resolve, reject) => {
    const entries = [];
    const readBatch = () => {
      directoryReader.readEntries(
        (batch) => {
          if (!batch || batch.length === 0) {
            resolve(entries);
            return;
          }
          entries.push(...batch);
          readBatch();
        },
        (err) => reject(err)
      );
    };
    readBatch();
  });
}

function entryToFile(fileEntry) {
  return new Promise((resolve, reject) => {
    fileEntry.file(resolve, reject);
  });
}

async function traverseEntry(entry, prefix, acc) {
  if (!entry) return;
  const cleanName = String(entry.name || "").replace(/^\/+|\/+$/g, "");
  if (!cleanName || cleanName === "__MACOSX") return;
  const currentPath = prefix ? `${prefix}/${cleanName}` : cleanName;

  if (entry.isFile) {
    if (isIgnoredEntry(currentPath)) return;
    try {
      const file = await entryToFile(entry);
      if (hasAllowedExtension(file.name)) {
        acc.files.push(file);
        acc.paths.push(currentPath);
      } else {
        acc.unsupported.push(currentPath);
      }
    } catch {
      acc.unsupported.push(currentPath);
    }
    return;
  }

  if (entry.isDirectory) {
    acc.folderPaths.add(currentPath);
    const reader = entry.createReader();
    const children = await readAllDirectoryEntries(reader);
    const beforeCount = acc.files.length;
    const beforeFolders = acc.folderPaths.size;
    for (const child of children) {
      await traverseEntry(child, currentPath, acc);
    }
    if (acc.files.length === beforeCount && acc.folderPaths.size === beforeFolders) {
      acc.emptyDirs.push(currentPath);
    }
  }
}

async function extractFromDataTransfer(dataTransfer) {
  const acc = {
    files: [],
    paths: [],
    folderPaths: new Set(),
    emptyDirs: [],
    unsupported: [],
  };

  const items = Array.from(dataTransfer?.items || []);
  const entries = items
    .map((item) =>
      typeof item.webkitGetAsEntry === "function" ? item.webkitGetAsEntry() : null
    )
    .filter(Boolean);

  if (entries.length > 0) {
    for (const entry of entries) {
      await traverseEntry(entry, "", acc);
    }
    return {
      files: acc.files,
      paths: acc.paths,
      folderPaths: Array.from(acc.folderPaths),
      emptyDirs: acc.emptyDirs,
      unsupported: acc.unsupported,
    };
  }

  return extractFromFileList(dataTransfer?.files || []);
}

function extractFromFileList(fileList) {
  const files = [];
  const paths = [];
  const folderPaths = new Set();
  const unsupported = [];

  for (const file of Array.from(fileList || [])) {
    const rawRel =
      file.webkitRelativePath && file.webkitRelativePath.trim()
        ? file.webkitRelativePath.replace(/\\/g, "/").replace(/^\/+/, "")
        : file.name;
    if (isIgnoredEntry(rawRel)) continue;

    const segments = rawRel.split("/").filter(Boolean);
    for (let i = 0; i < segments.length - 1; i += 1) {
      folderPaths.add(segments.slice(0, i + 1).join("/"));
    }

    if (hasAllowedExtension(file.name)) {
      files.push(file);
      paths.push(rawRel);
    } else {
      unsupported.push(rawRel);
    }
  }

  return {
    files,
    paths,
    folderPaths: Array.from(folderPaths),
    emptyDirs: [],
    unsupported,
  };
}

const StyledDropzone = forwardRef(function StyledDropzone(
  { filesUploaded, uploadFolder, onStatus },
  ref
) {
  const [uploading, setUploading] = useState(false);
  const [uploadPercent, setUploadPercent] = useState(0);
  const [showLongProgress, setShowLongProgress] = useState(false);
  const [conflictModalState, setConflictModalState] = useState(null);

  const fileInputRef = useRef(null);
  const folderInputRef = useRef(null);

  const runBatchUpload = async (extracted) => {
    const { files, paths, folderPaths, emptyDirs, unsupported } = extracted;

    if (files.length === 0 && emptyDirs.length === 0) {
      const msg =
        unsupported.length > 0
          ? `Skipped ${unsupported.length} unsupported ${
              unsupported.length === 1 ? "file" : "files"
            }. Use PDF, EPUB, or .rmdoc.`
          : "No supported files or folders were found.";
      onStatus?.({ type: "warning", message: msg });
      toast.warning(msg);
      return;
    }

    let conflictStrategy = "merge";
    let fileConflictStrategy = "rename";

    try {
      setUploading(true);
      setUploadPercent(0);
      setShowLongProgress(false);

      const preflight = await apiservice.preflightFolderUpload(
        uploadFolder,
        folderPaths,
        paths
      );

      if (preflight?.hasConflicts) {
        setUploading(false);
        const decision = await new Promise((resolve) => {
          setConflictModalState({ conflicts: preflight, resolve });
        });
        setConflictModalState(null);
        if (!decision) {
          return;
        }
        conflictStrategy = decision.conflictStrategy;
        fileConflictStrategy = decision.fileConflictStrategy;
        setUploading(true);
      }

      const longTimer = setTimeout(() => setShowLongProgress(true), 1000);
      try {
        const result = await apiservice.uploadFolderBatch(
          {
            parentId: uploadFolder,
            files,
            paths,
            emptyDirs,
            conflictStrategy,
            fileConflictStrategy,
          },
          (pct) => setUploadPercent(pct)
        );

        const createdFoldersCount = result?.createdFolders?.length || 0;
        const createdFilesCount = result?.createdFiles?.length || 0;
        const parts = [];
        if (createdFilesCount > 0) {
          parts.push(
            `${createdFilesCount} ${createdFilesCount === 1 ? "file" : "files"}`
          );
        }
        if (createdFoldersCount > 0) {
          parts.push(
            `${createdFoldersCount} ${
              createdFoldersCount === 1 ? "folder" : "folders"
            }`
          );
        }
        let summary =
          parts.length > 0 ? `Uploaded ${parts.join(" and ")}.` : "Upload complete.";
        if (unsupported.length > 0) {
          summary += ` Skipped ${unsupported.length} unsupported ${
            unsupported.length === 1 ? "file" : "files"
          }.`;
        }

        onStatus?.({
          type: unsupported.length > 0 ? "warning" : "success",
          message: summary,
        });
        toast.success(summary);
        filesUploaded?.();
      } finally {
        clearTimeout(longTimer);
      }
    } catch (e) {
      const msg = e.message || "Upload failed.";
      onStatus?.({ type: "error", message: `Upload failed: ${msg}` });
      toast.error(`Upload failed: ${msg}`);
    } finally {
      setUploading(false);
      setUploadPercent(0);
      setShowLongProgress(false);
    }
  };

  const handleFileInputChange = async (e) => {
    const fileList = e.target.files;
    if (!fileList || fileList.length === 0) return;
    const extracted = extractFromFileList(fileList);
    e.target.value = "";
    await runBatchUpload(extracted);
  };

  const handleDataTransferDrop = async (dataTransfer) => {
    if (uploading) return;
    const extracted = await extractFromDataTransfer(dataTransfer);
    await runBatchUpload(extracted);
  };

  useImperativeHandle(ref, () => ({
    openPicker: () => fileInputRef.current?.click(),
    openFolderPicker: () => folderInputRef.current?.click(),
    handleDrop: handleDataTransferDrop,
    isUploading: () => uploading,
  }));

  return (
    <>
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept=".pdf,.epub,.rmdoc,.zip,application/pdf,application/epub+zip,application/zip"
        onChange={handleFileInputChange}
        className="d-none"
        aria-label="Choose files to upload"
      />
      <input
        ref={folderInputRef}
        type="file"
        multiple
        webkitdirectory=""
        directory=""
        onChange={handleFileInputChange}
        className="d-none"
        aria-label="Choose folder to upload"
      />

      {uploading ? (
        <div
          className={styles.uploadZone}
          role="status"
          aria-live="polite"
        >
          <div className="d-flex align-items-center gap-2">
            <Spinner animation="border" size="sm" aria-hidden="true" />
            <span className="fw-semibold tabular-nums">
              {showLongProgress && uploadPercent > 0
                ? `Uploading (${uploadPercent}%)...`
                : "Uploading..."}
            </span>
          </div>
          {showLongProgress && (
            <div className={styles.progressTrack} style={{ maxWidth: "320px" }}>
              {uploadPercent > 0 ? (
                <div
                  className={styles.progressFill}
                  style={{ width: `${uploadPercent}%` }}
                />
              ) : (
                <div className={styles.progressIndeterminate} />
              )}
            </div>
          )}
        </div>
      ) : (
        <button
          type="button"
          className={styles.uploadZone}
          onClick={() => fileInputRef.current?.click()}
          style={{ width: "100%" }}
        >
          <BsCloudUpload size={22} aria-hidden="true" />
          <span className="fw-medium" style={{ fontSize: "0.9375rem" }}>
            Drop PDF, EPUB, .rmdoc files or folders here, or click to browse
          </span>
        </button>
      )}

      <FolderConflictModal
        show={Boolean(conflictModalState)}
        conflicts={conflictModalState?.conflicts}
        onCancel={() => conflictModalState?.resolve(null)}
        onResolve={(choice) => conflictModalState?.resolve(choice)}
      />
    </>
  );
});

export default StyledDropzone;
