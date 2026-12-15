import { useState, useEffect, useRef, useMemo } from "react";
import { Button, Dropdown } from "react-bootstrap";
import { FaChevronRight, FaChevronLeft } from "react-icons/fa6";
import { AiOutlineDownload } from "react-icons/ai";
import { BsArrowLeft, BsFolder2Open, BsExclamationCircle } from "react-icons/bs";
import { toast } from "react-toastify";
import constants from "../../common/constants";

import apiservice from "../../services/api.service";
import NameTag from "../../components/NameTag";
import Spinner from "../../components/Spinner";
import styles from "./Documents.module.scss";

import { Document, Page } from "react-pdf";

export default function FileViewer({ file, onSelect, onOpenDrawer }) {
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
    </>
  );
}
