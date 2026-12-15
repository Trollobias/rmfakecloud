import { useState, useEffect, useRef, useMemo } from "react";
import { Button, Dropdown, Form, Modal } from "react-bootstrap";
import { FaChevronRight, FaChevronLeft } from "react-icons/fa6";
import { AiOutlineDownload } from "react-icons/ai";
import { BsArrowLeft, BsFolder2Open, BsExclamationCircle, BsTag } from "react-icons/bs";
import { toast } from "react-toastify";
import constants from "../../common/constants";

import apiservice from "../../services/api.service";
import NameTag from "../../components/NameTag";
import Spinner from "../../components/Spinner";
import styles from "./Documents.module.scss";

import { Document, Page } from "react-pdf";

export default function FileViewer({
  file,
  onSelect,
  onUpdate,
  availableTags = [],
  onOpenDrawer,
}) {
  const { data } = file;

  const downloadUrl = `${constants.ROOT_URL}/documents/${file.id}`;
  const pdfSource = useMemo(() => {
    const headers = apiservice.authHeaders();
    return {
      url: downloadUrl,
      httpHeaders: Object.keys(headers).length ? headers : undefined,
      withCredentials: true,
    };
  }, [downloadUrl]);

  const [page, setPage] = useState(1);
  const [pages, setPages] = useState(1);
  const [height, setHeight] = useState(600);
  const [loadError, setLoadError] = useState("");
  const [showTagModal, setShowTagModal] = useState(false);
  const [tagDraft, setTagDraft] = useState("");
  const [savingTags, setSavingTags] = useState(false);
  const parent = useRef(null);

  useEffect(() => {
    setPage(1);
    setPages(1);
    setLoadError("");
  }, [file.id]);

  useEffect(() => {
    if (!parent.current) return;
    const resizeObserver = new ResizeObserver((entries) => {
      if (entries[0]) {
        const block = entries[0].contentBoxSize?.[0]?.blockSize || entries[0].contentRect.height;
        if (block > 120) {
          setHeight(Math.max(320, block - 32));
        }
      }
    });

    resizeObserver.observe(parent.current);
    return () => resizeObserver.disconnect();
  }, []);

  const onLoadSuccess = (pdf) => {
    setPage(1);
    setPages(pdf.numPages);
    setLoadError("");
  };

  const onPrev = () => setPage((p) => Math.max(p - 1, 1));
  const onNext = () => setPage((p) => Math.min(p + 1, pages));

  const triggerDownload = (blob, filename) => {
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.URL.revokeObjectURL(url);
  };

  const onDownloadPdf = () => {
    apiservice
      .download(data.id)
      .then((blob) => triggerDownload(blob, `${data.name}.pdf`))
      .catch(() => toast.error("Failed to download PDF."));
  };

  const onDownloadRmdoc = () => {
    apiservice
      .download(data.id, "rmdoc")
      .then((blob) => triggerDownload(blob, `${data.name}.rmdoc`))
      .catch(() => toast.error("Failed to download .rmdoc."));
  };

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
        {file?.parent && (
          <Button
            variant="outline-secondary"
            size="sm"
            onClick={() => onSelect(file.parent)}
            aria-label={`Back to ${file.parent.data?.name || "parent folder"}`}
            className="d-inline-flex align-items-center gap-1 me-1"
          >
            <BsArrowLeft aria-hidden="true" />
            <span>Back</span>
          </Button>
        )}
        {file && <NameTag node={file} onSelect={onSelect} />}
      </nav>

      <div className={styles.folderToolbar}>
        <div className={styles.toolbarGroup}>
          {pages > 1 ? (
            <div className="d-flex align-items-center gap-2">
              <Button
                size="sm"
                variant="outline-secondary"
                onClick={onPrev}
                disabled={page <= 1}
                aria-label="Previous page"
              >
                <FaChevronLeft aria-hidden="true" />
              </Button>
              <span className="tabular-nums fw-medium" style={{ fontSize: "0.9375rem" }}>
                Page {page} of {pages}
              </span>
              <Button
                size="sm"
                variant="outline-secondary"
                onClick={onNext}
                disabled={page >= pages}
                aria-label="Next page"
              >
                <FaChevronRight aria-hidden="true" />
              </Button>
            </div>
          ) : (
            <span className="fw-medium" style={{ color: "var(--rm-text-secondary)", fontSize: "0.9375rem" }}>
              Document Preview
            </span>
          )}
        </div>

        <div className={styles.toolbarGroup}>
          <Button
            variant="outline-secondary"
            size="sm"
            onClick={() => {
              setTagDraft((Array.isArray(data.tags) ? data.tags : []).join(", "));
              setShowTagModal(true);
            }}
            className="d-inline-flex align-items-center gap-2"
          >
            <BsTag aria-hidden="true" />
            <span>Edit Tags</span>
          </Button>

          <Dropdown align="end">
            <Dropdown.Toggle variant="primary" className="d-inline-flex align-items-center gap-2">
              <AiOutlineDownload aria-hidden="true" />
              <span>Download</span>
            </Dropdown.Toggle>
            <Dropdown.Menu>
              <Dropdown.Item onClick={onDownloadPdf}>Download PDF</Dropdown.Item>
              <Dropdown.Item onClick={onDownloadRmdoc}>Download .rmdoc</Dropdown.Item>
            </Dropdown.Menu>
          </Dropdown>
        </div>
      </div>

      {Array.isArray(data.tags) && data.tags.length > 0 && (
        <div className={styles.docTagRow} aria-label="Document tags">
          {data.tags.map((tag) => (
            <span key={tag} className={styles.docTagBadge}>
              <BsTag size={11} aria-hidden="true" />
              <span>{tag}</span>
            </span>
          ))}
        </div>
      )}

      {loadError ? (
        <div className="rm-status-banner is-error" role="alert">
          <BsExclamationCircle size={18} aria-hidden="true" className="mt-1 flex-shrink-0" />
          <div>
            <strong>Unable to preview this file.</strong> You can still download the PDF or .rmdoc using the Download menu.
          </div>
        </div>
      ) : (
        <div ref={parent} className={styles.pdfViewport}>
          <Document
            file={pdfSource}
            onLoadSuccess={onLoadSuccess}
            onLoadError={() => setLoadError("Preview failed")}
            loading={<Spinner label="Loading document..." />}
          >
            <Page
              pageNumber={page}
              height={height}
              renderAnnotationLayer={false}
              renderTextLayer={false}
            />
          </Document>
        </div>
      )}

      <Modal
        show={showTagModal}
        onHide={() => setShowTagModal(false)}
        centered
        aria-labelledby="file-edit-tags-title"
      >
        <Form
          onSubmit={async (e) => {
            e.preventDefault();
            try {
              setSavingTags(true);
              await apiservice.updateDocumentTags(file.id, tagDraft);
              toast.success("Updated document tags");
              setShowTagModal(false);
              onUpdate?.();
            } catch (err) {
              toast.error(err.message || "Failed to update tags");
            } finally {
              setSavingTags(false);
            }
          }}
          noValidate
        >
          <Modal.Header closeButton>
            <Modal.Title id="file-edit-tags-title" className="fs-5">
              Edit Tags — {data.name}
            </Modal.Title>
          </Modal.Header>
          <Modal.Body>
            <Form.Group controlId="file-tags-input" className="rm-form-narrow">
              <Form.Label>Document Tags</Form.Label>
              <Form.Control
                autoFocus
                type="text"
                value={tagDraft}
                onChange={(e) => setTagDraft(e.target.value)}
                placeholder="Research, Important, Reading"
              />
              <Form.Text className="d-block mt-1" style={{ color: "var(--rm-text-muted)" }}>
                Comma-separated tags sync to Documents and tablet metadata.
              </Form.Text>
            </Form.Group>
            {availableTags.length > 0 && (
              <div className="d-flex flex-wrap gap-2 mt-3">
                {availableTags.map((t) => {
                  const parts = tagDraft
                    .split(",")
                    .map((s) => s.trim())
                    .filter(Boolean);
                  const active = parts.some(
                    (p) => p.toLowerCase() === t.tag.toLowerCase()
                  );
                  return (
                    <button
                      key={t.tag}
                      type="button"
                      className={`${styles.tagFilterBtn} ${active ? styles.isActive : ""}`}
                      aria-pressed={active}
                      onClick={() => {
                        const idx = parts.findIndex(
                          (p) => p.toLowerCase() === t.tag.toLowerCase()
                        );
                        if (idx >= 0) parts.splice(idx, 1);
                        else parts.push(t.tag);
                        setTagDraft(parts.join(", "));
                      }}
                    >
                      <BsTag size={12} aria-hidden="true" />
                      <span>{t.tag}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </Modal.Body>
          <Modal.Footer>
            <Button
              variant="outline-secondary"
              type="button"
              onClick={() => setShowTagModal(false)}
            >
              Cancel
            </Button>
            <Button variant="primary" type="submit" disabled={savingTags}>
              {savingTags ? "Saving..." : "Save Tags"}
            </Button>
          </Modal.Footer>
        </Form>
      </Modal>
    </>
  );
}
