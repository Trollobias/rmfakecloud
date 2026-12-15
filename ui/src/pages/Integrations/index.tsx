import React, { useState } from "react";
import useFetch from "../../hooks/useFetch";
import { Button, Modal } from "react-bootstrap";
import { BsPlusLg, BsPlug, BsTrash, BsExclamationCircle } from "react-icons/bs";
import IntegrationModal from "./IntegrationModal";
import NewIntegrationModal from "./NewIntegrationModal";
import ConfirmModal from "../../components/ConfirmModal";
import { TableSkeleton } from "../../components/SkeletonBlock";
import apiService from "../../services/api.service";
import { toast } from "react-toastify";

const integrationListUrl = "integrations";

const NewIntegration = 1;
const UpdateIntegration = 2;

const PROVIDER_LABELS = {
  localfs: "Local directory",
  webdav: "WebDAV",
  ftp: "FTP",
  dropbox: "Dropbox",
  webhook: "Messaging webhook",
  ics: "ICS Calendar",
};

const Integrations = () => {
  const [index, setIndex] = useState(0);
  const { data: integrationList, error, loading } = useFetch(`${integrationListUrl}`, index);
  const [state, setState] = useState({ showModal: 0, modalIntegration: null });
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [deleting, setDeleting] = useState(false);

  const refresh = () => {
    setIndex((previous) => previous + 1);
  };

  function openModal(idx: number) {
    if (!integrationList) return;
    const integration = integrationList[idx];
    setState({
      showModal: UpdateIntegration,
      modalIntegration: integration,
    });
  }

  function closeModal() {
    setState({
      showModal: 0,
      modalIntegration: null,
    });
  }

  const newIntegration = () => {
    setState({
      showModal: NewIntegration,
      modalIntegration: null,
    });
  };

  const onSave = () => {
    closeModal();
    refresh();
  };

  const confirmDelete = async () => {
    if (!deleteTarget) return;
    try {
      setDeleting(true);
      await apiService.deleteintegration(deleteTarget.ID);
      toast.success(`Deleted ${deleteTarget.Name}`);
      setDeleteTarget(null);
      refresh();
    } catch (e) {
      toast.error("Failed to delete integration: " + e);
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="rm-page">
      <div className="rm-page-header">
        <div>
          <h1 className="rm-page-title">Integrations</h1>
          <p className="rm-page-subtitle">
            Connect external storage, calendars, and messaging webhooks to sync with your device.
          </p>
        </div>
        <Button
          variant="primary"
          onClick={newIntegration}
          className="d-inline-flex align-items-center gap-2"
        >
          <BsPlusLg aria-hidden="true" />
          <span>Add Integration</span>
        </Button>
      </div>

      {loading && <TableSkeleton rows={4} cols={4} />}

      {!loading && error && (
        <div className="rm-status-banner is-error" role="alert">
          <BsExclamationCircle size={18} aria-hidden="true" className="mt-1 flex-shrink-0" />
          <div>
            <strong>Unable to load integrations.</strong>{" "}
            {error.status ? `Error ${error.status}: ${error.statusText}` : String(error)}
          </div>
        </div>
      )}

      {!loading && !error && (!integrationList || integrationList.length === 0) && (
        <div className="rm-empty-state">
          <BsPlug size={28} aria-hidden="true" style={{ color: "var(--rm-text-muted)" }} />
          <h2>No integrations configured</h2>
          <p>
            Add a WebDAV server, FTP share, Dropbox account, ICS calendar, or webhook endpoint to browse and send files directly.
          </p>
          <Button variant="primary" onClick={newIntegration}>
            Add Integration
          </Button>
        </div>
      )}

      {!loading && !error && integrationList && integrationList.length > 0 && (
        <div className="rm-table-wrap">
          <table className="rm-table">
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Provider</th>
                <th scope="col" className="d-none d-md-table-cell">ID</th>
                <th scope="col" className="text-end">Actions</th>
              </tr>
            </thead>
            <tbody>
              {integrationList.map((i, idx) => (
                <tr
                  key={i.ID}
                  className="is-clickable"
                  onClick={() => openModal(idx)}
                >
                  <td className="fw-semibold">{i.Name}</td>
                  <td>{PROVIDER_LABELS[i.Provider] || i.Provider}</td>
                  <td className="d-none d-md-table-cell rm-mono tabular-nums" style={{ fontSize: "0.8125rem", color: "var(--rm-text-secondary)" }}>
                    {i.ID}
                  </td>
                  <td className="text-end">
                    <div className="d-inline-flex gap-2" onClick={(e) => e.stopPropagation()}>
                      <Button
                        variant="outline-secondary"
                        size="sm"
                        onClick={() => openModal(idx)}
                      >
                        Edit
                      </Button>
                      <Button
                        variant="outline-danger"
                        size="sm"
                        aria-label={`Delete ${i.Name}`}
                        onClick={() => setDeleteTarget(i)}
                      >
                        <BsTrash aria-hidden="true" />
                      </Button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Modal show={state.showModal === UpdateIntegration} onHide={closeModal} centered>
        {state.showModal === UpdateIntegration && state.modalIntegration && (
          <IntegrationModal
            key={state.modalIntegration.ID}
            integration={state.modalIntegration}
            onSave={onSave}
            onClose={closeModal}
            headerText={`Edit Integration: ${state.modalIntegration.Name || ""}`}
          />
        )}
      </Modal>

      <Modal show={state.showModal === NewIntegration} onHide={closeModal} centered>
        {state.showModal === NewIntegration && (
          <NewIntegrationModal onSave={onSave} onClose={closeModal} />
        )}
      </Modal>

      <ConfirmModal
        show={Boolean(deleteTarget)}
        title="Delete integration?"
        message={`This removes "${deleteTarget?.Name}" from your account. Your external files remain untouched.`}
        confirmLabel="Delete integration"
        cancelLabel="Keep integration"
        variant="danger"
        busy={deleting}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={confirmDelete}
      />
    </div>
  );
};

export default Integrations;
