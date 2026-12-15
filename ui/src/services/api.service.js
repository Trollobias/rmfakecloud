import constants from "../common/constants";
import { jwtDecode } from "jwt-decode";

let inMemoryToken = null;
let unauthorizedHandler = null;

class ApiServices {
  setUnauthorizedHandler(fn) {
    unauthorizedHandler = fn;
  }

  clearSession() {
    inMemoryToken = null;
  }

  authHeaders() {
    return inMemoryToken ? { Authorization: `Bearer ${inMemoryToken}` } : {};
  }

  header() {
    return {
      "Content-Type": "application/json",
      "X-Requested-With": "XMLHttpRequest",
      ...this.authHeaders(),
    };
  }

  async checkSetup() {
    const r = await fetch(`${constants.ROOT_URL}/setup`, {
      method: "GET",
      credentials: "include",
    });
    if (!r.ok) {
      return { needsSetup: false, registrationOpen: false };
    }
    return r.json();
  }

  async setupAdmin(setupData) {
    const r = await fetch(`${constants.ROOT_URL}/setup`, {
      method: "POST",
      credentials: "include",
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
      body: JSON.stringify(setupData),
    });
    if (!r.ok) {
      const body = await r.json().catch(() => ({}));
      throw new Error(body.error || r.statusText || "Initial setup failed");
    }
    const token = await r.text();
    inMemoryToken = token;
    return jwtDecode(token);
  }

  async register(registerData) {
    const r = await fetch(`${constants.ROOT_URL}/register`, {
      method: "POST",
      credentials: "include",
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
      body: JSON.stringify(registerData),
    });
    if (!r.ok) {
      const body = await r.json().catch(() => ({}));
      throw new Error(body.error || r.statusText || "Registration failed");
    }
    const data = await r.json();
    if (data?.token) {
      inMemoryToken = data.token;
      return jwtDecode(data.token);
    }
    return this.getMe();
  }

  async getMe() {
    const r = await fetch(`${constants.ROOT_URL}/me`, {
      method: "GET",
      credentials: "include",
      headers: this.authHeaders(),
    });
    if (!r.ok) {
      if (r.status === 401) {
        this.clearSession();
        return null;
      }
      throw new Error("Unable to verify session");
    }
    return r.json();
  }

  checkLogin() {
    return fetch(`${constants.ROOT_URL}/`, {
      method: "HEAD",
      credentials: "include",
      headers: this.authHeaders(),
    }).then(handleError);
  }

  login(loginData) {
    return fetch(`${constants.ROOT_URL}/login`, {
      method: "POST",
      credentials: "include",
      headers: this.header(),
      body: JSON.stringify(loginData),
    })
      .then(async (r) => {
        if (!r.ok) {
          const body = await r.json().catch(() => ({}));
          throw new Error(body.error || r.statusText || "Invalid credentials");
        }
        return r.text();
      })
      .then((text) => {
        inMemoryToken = text;
        return jwtDecode(text);
      });
  }

  logout() {
    this.clearSession();
    return fetch(`${constants.ROOT_URL}/logout`, {
      method: "GET",
      credentials: "include",
    }).catch(() => {});
  }

  upload(parent, files, tags) {
    const formData = new FormData();
    formData.append("parent", parent);
    if (Array.isArray(tags) && tags.length > 0) {
      formData.append("tags", JSON.stringify(tags));
    } else if (typeof tags === "string" && tags.trim()) {
      formData.append("tags", tags.trim());
    }
    files.forEach((f) => {
      const sub = f.name.split(".");
      const ext = sub[sub.length - 1].toLowerCase();
      sub.pop();
      sub.push(ext);
      const newFile = new File([f], sub.join("."), { type: f.type });
      formData.append("file", newFile);
    });

    return fetch(`${constants.ROOT_URL}/documents/upload`, {
      method: "POST",
      credentials: "include",
      headers: {
        "X-Requested-With": "XMLHttpRequest",
        ...this.authHeaders(),
      },
      body: formData,
    }).then(async (r) => {
      if (r.status === 401) {
        notifyUnauthorized();
        throw new Error("Authentication required");
      }
      if (r.status === 409) {
        const body = await r.json();
        const err = new Error(body.error);
        err.status = 409;
        err.docId = body.docId;
        throw err;
      }
      if (!r.ok) {
        const body = await r.json().catch(() => ({}));
        throw new Error(body.error || r.statusText);
      }
      return r.json();
    });
  }

  listPasscodeResets() {
    return fetch(`${constants.ROOT_URL}/passcode/resets`, {
      method: "GET",
      credentials: "include",
      headers: this.header(),
    }).then(async (r) => {
      await handleError(r);
      return r.json();
    });
  }
  approvePasscodeReset(uuid) {
    return fetch(`${constants.ROOT_URL}/passcode/resets/${encodeURIComponent(uuid)}/approve`, {
      method: "POST",
      credentials: "include",
      headers: this.header(),
    }).then((r) => handleError(r));
  }
  dismissPasscodeReset(uuid) {
    return fetch(`${constants.ROOT_URL}/passcode/resets/${encodeURIComponent(uuid)}`, {
      method: "DELETE",
      credentials: "include",
      headers: this.header(),
    }).then((r) => handleError(r));
  }

  resetPassword(resetPasswordForm) {
    return fetch(`${constants.ROOT_URL}/profile`, {
      method: "POST",
      credentials: "include",
      headers: this.header(),
      body: JSON.stringify({
        ...resetPasswordForm,
      }),
    });
  }

  listDocument(tag = "") {
    const query = tag ? `?tag=${encodeURIComponent(tag)}` : "";
    return fetch(`${constants.ROOT_URL}/documents${query}`, {
      method: "GET",
      credentials: "include",
      headers: this.header(),
    }).then(async (r) => {
      await handleError(r);
      return r.json();
    });
  }
  listTags() {
    return fetch(`${constants.ROOT_URL}/tags`, {
      method: "GET",
      credentials: "include",
      headers: this.header(),
    }).then(async (r) => {
      await handleError(r);
      return r.json();
    });
  }
  updateDocumentTags(docId, tags) {
    return fetch(`${constants.ROOT_URL}/documents/${encodeURIComponent(docId)}/tags`, {
      method: "PATCH",
      credentials: "include",
      headers: this.header(),
      body: JSON.stringify({ tags }),
    }).then(async (r) => {
      await handleError(r);
      return r.json();
    });
  }
  getCode() {
    return fetch(`${constants.ROOT_URL}/newcode`, {
      method: "GET",
      credentials: "include",
      headers: this.header(),
    }).then(async (r) => {
      await handleError(r);
      return r.json();
    });
  }
  listDevices() {
    return fetch(`${constants.ROOT_URL}/devices`, {
      method: "GET",
      credentials: "include",
      headers: this.header(),
    }).then(async (r) => {
      await handleError(r);
      return r.json();
    });
  }
  revokeDevice(deviceId) {
    return fetch(`${constants.ROOT_URL}/devices/${encodeURIComponent(deviceId)}`, {
      method: "DELETE",
      credentials: "include",
      headers: this.header(),
    }).then(async (r) => {
      await handleError(r);
      return r.json();
    });
  }

  deleteDocument(id) {
    return fetch(`${constants.ROOT_URL}/documents/${encodeURIComponent(id)}`, {
      method: "DELETE",
      credentials: "include",
      headers: this.header(),
    }).then((r) => handleError(r));
  }
  moveDocument(documentId, parentId) {
    return fetch(`${constants.ROOT_URL}/documents`, {
      method: "PUT",
      credentials: "include",
      headers: this.header(),
      body: JSON.stringify({ documentId, parentId }),
    }).then((r) => handleError(r));
  }
  download(id, exportType) {
    let url = `${constants.ROOT_URL}/documents/${encodeURIComponent(id)}`;
    if (exportType) url += `?type=${encodeURIComponent(exportType)}`;
    return fetch(url, {
      method: "GET",
      credentials: "include",
      headers: this.authHeaders(),
    }).then(async (r) => {
      await handleError(r);
      return r.blob();
    });
  }

  createFolder(data) {
    return fetch(`${constants.ROOT_URL}/folders`, {
      method: "POST",
      credentials: "include",
      headers: this.header(),
      body: JSON.stringify(data),
    }).then(async (r) => {
      await handleError(r);
      return r.json();
    });
  }
  updateuser(usr) {
    return fetch(`${constants.ROOT_URL}/users`, {
      method: "PUT",
      credentials: "include",
      headers: this.header(),
      body: JSON.stringify(usr),
    }).then((r) => handleError(r));
  }
  createuser(usr) {
    return fetch(`${constants.ROOT_URL}/users`, {
      method: "POST",
      credentials: "include",
      headers: this.header(),
      body: JSON.stringify(usr),
    }).then((r) => handleError(r));
  }
  deleteuser(userid) {
    return fetch(`${constants.ROOT_URL}/users/${encodeURIComponent(userid)}`, {
      method: "DELETE",
      credentials: "include",
      headers: this.header(),
    }).then((r) => handleError(r));
  }

  listintegration() {
    return fetch(`${constants.ROOT_URL}/integrations`, {
      method: "GET",
      credentials: "include",
      headers: this.header(),
    }).then(async (r) => {
      await handleError(r);
      return r.json();
    });
  }
  updateintegration(integration) {
    return fetch(`${constants.ROOT_URL}/integrations/${encodeURIComponent(integration.id)}`, {
      method: "PUT",
      credentials: "include",
      headers: this.header(),
      body: JSON.stringify(integration),
    }).then((r) => handleError(r));
  }
  createintegration(integration) {
    return fetch(`${constants.ROOT_URL}/integrations`, {
      method: "POST",
      credentials: "include",
      headers: this.header(),
      body: JSON.stringify(integration),
    }).then((r) => handleError(r));
  }
  deleteintegration(integrationid) {
    return fetch(`${constants.ROOT_URL}/integrations/${encodeURIComponent(integrationid)}`, {
      method: "DELETE",
      credentials: "include",
      headers: this.header(),
    }).then((r) => handleError(r));
  }
}

function notifyUnauthorized() {
  inMemoryToken = null;
  if (typeof unauthorizedHandler === "function") {
    unauthorizedHandler();
  }
}

async function handleError(r) {
  if (!r.ok) {
    if (r.status === 401) {
      notifyUnauthorized();
      throw new Error("Authentication required");
    }
    const contentType = r.headers.get("Content-Type") || "";
    if (contentType.startsWith("application/json")) {
      const d = await r.json().catch(() => ({}));
      throw new Error(d.error || r.statusText || "Request failed");
    }
    if (r.status === 400 || r.status === 403 || r.status === 429) {
      const text = await r.text().catch(() => "");
      throw new Error(text || r.statusText || "Request failed");
    }
    throw new Error(`Request failed (${r.status})`);
  }
}

const apiServices = new ApiServices();
export default apiServices;
