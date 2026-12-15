import { useState } from "react";
import { toast } from "react-toastify";
import { Button, Modal } from "react-bootstrap";
import { BsExclamationCircle, BsPeople, BsPlusLg, BsTrash } from "react-icons/bs";

import useFetch from "../../hooks/useFetch";
import UserProfileModal from "./UserProfileModal";
import NewUserModal from "./NewUserModal";
import ConfirmModal from "../../components/ConfirmModal";
import { TableSkeleton } from "../../components/SkeletonBlock";
import apiService from "../../services/api.service";
import { formatDate } from "../../common/date";

const userListUrl = "users";

const NewUser = 1;
const UpdateUser = 2;

export default function UserList() {
  const [index, setIndex] = useState(0);
  const { data: userList, error, loading } = useFetch(`${userListUrl}`, index);
  const [state, setState] = useState({ showModal: 0, modalUser: null });
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [deleting, setDeleting] = useState(false);

  const refresh = () => {
    setIndex((previous) => previous + 1);
  };

  function openModal(idx) {
    if (!userList) return;
    const user = userList[idx];
    setState({
      showModal: UpdateUser,
      modalUser: user,
    });
  }

  function closeModal() {
    setState({
      showModal: 0,
      modalUser: null,
    });
  }

  const newUser = () => {
    setState({
      showModal: NewUser,
      modalUser: null,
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
      await apiService.deleteuser(deleteTarget.userid);
      toast.success(`Deleted user ${deleteTarget.userid}`);
      setDeleteTarget(null);
      refresh();
    } catch (e) {
      toast.error("Failed to delete user: " + (e.message || e));
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="rm-page">
      <div className="rm-page-header">
        <div>
          <h1 className="rm-page-title">Users</h1>
          <p className="rm-page-subtitle">
            Manage server accounts, administrator permissions, and user credentials.
          </p>
        </div>
        <Button
          variant="primary"
          onClick={newUser}
          className="d-inline-flex align-items-center gap-2"
        >
          <BsPlusLg aria-hidden="true" />
          <span>Add User</span>
        </Button>
      </div>

      {loading && <TableSkeleton rows={4} cols={5} />}

      {!loading && error && (
        <div className="rm-status-banner is-error" role="alert">
          <BsExclamationCircle size={18} aria-hidden="true" className="mt-1 flex-shrink-0" />
          <div>
            <strong>Unable to load users.</strong>{" "}
            {error.status ? `Error ${error.status}: ${error.statusText}` : String(error)}
          </div>
        </div>
      )}

      {!loading && !error && (!userList || userList.length === 0) && (
        <div className="rm-empty-state">
          <BsPeople size={28} aria-hidden="true" style={{ color: "var(--rm-text-muted)" }} />
          <h2>No users found</h2>
          <p>
            Create a user account so people can sign in, pair devices, and sync documents.
          </p>
          <Button variant="primary" onClick={newUser}>
            Add User
          </Button>
        </div>
      )}

      {!loading && !error && userList && userList.length > 0 && (
        <div className="rm-table-wrap">
          <table className="rm-table">
            <thead>
              <tr>
                <th scope="col">User ID</th>
                <th scope="col">Email</th>
                <th scope="col" className="d-none d-md-table-cell">Name</th>
                <th scope="col">Role</th>
                <th scope="col" className="d-none d-lg-table-cell">Created</th>
                <th scope="col" className="text-end">Actions</th>
              </tr>
            </thead>
            <tbody>
              {userList.map((x, idx) => (
                <tr
                  key={x.userid}
                  className="is-clickable"
                  onClick={() => openModal(idx)}
                >
                  <td className="fw-semibold">{x.userid}</td>
                  <td>{x.email || "—"}</td>
                  <td className="d-none d-md-table-cell">{x.Name || "—"}</td>
                  <td>{x.isAdmin ? "Admin" : "Member"}</td>
                  <td
                    className="d-none d-lg-table-cell tabular-nums"
                    style={{ color: "var(--rm-text-secondary)" }}
                  >
                    {formatDate(x.CreatedAt)}
                  </td>
                  <td className="text-end">
                    <div
                      className="d-inline-flex gap-2"
                      onClick={(e) => e.stopPropagation()}
                    >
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
                        aria-label={`Delete ${x.userid}`}
                        onClick={() => setDeleteTarget(x)}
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

      <Modal show={state.showModal === UpdateUser} onHide={closeModal} centered>
        {state.showModal === UpdateUser && state.modalUser && (
          <UserProfileModal
            key={state.modalUser.userid}
            user={state.modalUser}
            onSave={onSave}
            onClose={closeModal}
            headerText={`Edit User: ${state.modalUser.userid}`}
          />
        )}
      </Modal>

      <Modal show={state.showModal === NewUser} onHide={closeModal} centered>
        {state.showModal === NewUser && (
          <NewUserModal onSave={onSave} onClose={closeModal} />
        )}
      </Modal>

      <ConfirmModal
        show={Boolean(deleteTarget)}
        title="Delete user?"
        message={`This permanently deletes account "${deleteTarget?.userid}" and revokes access.`}
        confirmLabel="Delete user"
        cancelLabel="Keep user"
        variant="danger"
        busy={deleting}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={confirmDelete}
      />
    </div>
  );
}
