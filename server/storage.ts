import crypto from "crypto";
import fs from "fs";
import path from "path";
import type {
  DocRecord,
  PairingCodeRecord,
  PasscodeResetRecord,
  PersistedServerConfig,
  UserRecord,
} from "./types";

export const MAX_TAG_LENGTH = 32;
export const MAX_TAGS_PER_DOC = 12;

export function stripControlChars(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 32 && code !== 127) {
      out += value[i];
    }
  }
  return out;
}

export function normalizeTags(raw: unknown): string[] {
  let items: unknown[] = [];

  if (Array.isArray(raw)) {
    items = raw;
  } else if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          items = parsed;
        } else {
          items = trimmed.split(",");
        }
      } catch {
        items = trimmed.split(",");
      }
    } else {
      items = trimmed.split(",");
    }
  } else {
    return [];
  }

  const seen = new Set<string>();
  const result: string[] = [];

  for (const entry of items) {
    let rawLabel = "";
    if (typeof entry === "string") {
      rawLabel = entry;
    } else if (entry && typeof entry === "object" && "name" in entry) {
      rawLabel = String((entry as { name?: unknown }).name ?? "");
    }
    const cleaned = stripControlChars(rawLabel)
      .replace(/[,;]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, MAX_TAG_LENGTH);

    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(cleaned);
    if (result.length >= MAX_TAGS_PER_DOC) break;
  }

  return result;
}

export function toRemarkableMetadata(doc: DocRecord): Record<string, unknown> {
  const parsedTime = Date.parse(doc.lastModified);
  const lastModMs = Number.isFinite(parsedTime) ? String(parsedTime) : String(Date.now());
  const isDeleted = doc.parentId === "trash";
  return {
    deleted: isDeleted,
    lastModified: lastModMs,
    metadatamodified: false,
    modified: false,
    parent: isDeleted ? "trash" : doc.parentId || "",
    pinned: false,
    synced: true,
    type: doc.isFolder ? "CollectionType" : "DocumentType",
    version: 1,
    visibleName: doc.name,
    tags: normalizeTags(doc.tags),
  };
}

/**
 * Atomically writes `data` by creating a unique temporary file in the target's
 * parent directory, flushing via `fsync`, and renaming over `targetPath`.
 */
export async function writeAtomicFile(
  targetPath: string,
  data: Buffer | string
): Promise<void> {
  const resolved = path.resolve(targetPath);
  const dir = path.dirname(resolved);
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });

  const tmpPath = `${resolved}.${process.pid}.${crypto.randomUUID()}.tmp`;
  const payload = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  let handle: fs.promises.FileHandle | null = null;

  try {
    handle = await fs.promises.open(tmpPath, "w", 0o600);
    await handle.writeFile(payload);
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.promises.rename(tmpPath, resolved);
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => {});
    }
    await fs.promises.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

export async function writeAtomicJson(
  targetPath: string,
  value: unknown
): Promise<void> {
  await writeAtomicFile(targetPath, JSON.stringify(value, null, 2));
}

export function writeAtomicFileSync(
  targetPath: string,
  data: Buffer | string
): void {
  const resolved = path.resolve(targetPath);
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const tmpPath = `${resolved}.${process.pid}.${crypto.randomUUID()}.tmp`;
  const payload = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  let fd: number | null = null;

  try {
    fd = fs.openSync(tmpPath, "w", 0o600);
    let offset = 0;
    while (offset < payload.length) {
      offset += fs.writeSync(fd, payload, offset, payload.length - offset);
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, resolved);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failure on cleanup
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore unlink failure on cleanup
    }
    throw err;
  }
}

export function writeAtomicJsonSync(targetPath: string, value: unknown): void {
  writeAtomicFileSync(targetPath, JSON.stringify(value, null, 2));
}

export function cleanupOrphanTempFiles(rootDir: string, maxDepth = 4): number {
  let removed = 0;
  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth || !fs.existsSync(dir)) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith(".tmp")) {
        try {
          fs.unlinkSync(fullPath);
          removed += 1;
        } catch {
          // ignore locked/in-use files
        }
      }
    }
  };
  walk(path.resolve(rootDir), 0);
  return removed;
}

interface SerializedDocMeta {
  id: string;
  userId: string;
  name: string;
  parentId: string;
  isFolder: boolean;
  type: "pdf" | "epub" | "notebook" | "";
  lastModified: string;
  size: number;
  tags: string[];
  hasFile: boolean;
}

export interface PersistentStore {
  dataDir: string;
  stateDir: string;
  filesDir: string;
  tmpDir: string;
  cleanupTempCount: number;
  loadAll: (targets: {
    users: Map<string, UserRecord>;
    docs: Map<string, DocRecord>;
    pairingCodes: Map<string, PairingCodeRecord>;
    passcodeResets: Map<string, PasscodeResetRecord>;
  }) => PersistedServerConfig;
  saveUsers: (users: Map<string, UserRecord>) => void;
  saveDocsMeta: (docs: Map<string, DocRecord>) => void;
  saveDocBinaryAndMeta: (doc: DocRecord) => void;
  saveDocMetadataOnly: (doc: DocRecord) => void;
  deleteDocFiles: (docId: string) => void;
  savePairingCodes: (codes: Map<string, PairingCodeRecord>) => void;
  savePasscodeResets: (resets: Map<string, PasscodeResetRecord>) => void;
  saveConfig: (config: PersistedServerConfig) => void;
  getDocBinaryPath: (docId: string) => string;
  getDocMetadataPath: (docId: string) => string;
  readDocBinary: (docId: string) => Buffer | undefined;
  hasDocBinary: (docId: string) => boolean;
  flushPending: () => Promise<void>;
}

function safeDocFileId(docId: string): string {
  const cleaned = docId.replace(/[^a-zA-Z0-9._-]+/g, "");
  if (!cleaned || cleaned === "." || cleaned === "..") {
    throw new Error("Invalid document identifier for storage");
  }
  return cleaned;
}

export function initPersistentStore(rawDataDir: string): PersistentStore {
  const dataDir = path.resolve(rawDataDir);
  const stateDir = path.join(dataDir, "state");
  const filesDir = path.join(dataDir, "files");
  const tmpDir = path.join(dataDir, "tmp");

  try {
    for (const dir of [dataDir, stateDir, filesDir, tmpDir]) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      try {
        fs.chmodSync(dir, 0o700);
      } catch {
        // Non-POSIX filesystems (e.g. CIFS/NFS shares) may disallow chmod
      }
      fs.accessSync(dir, fs.constants.R_OK | fs.constants.W_OK);
    }

    const probe = path.join(tmpDir, `.write-probe-${process.pid}-${crypto.randomUUID()}.tmp`);
    fs.writeFileSync(probe, "ok", { mode: 0o600 });
    fs.unlinkSync(probe);
  } catch (err: unknown) {
    const code = err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code) : "";
    const msg = err instanceof Error ? err.message : String(err);
    const diag = `[storage] DATA_DIR "${dataDir}" is not writable (${code || msg}). Check volume mount path and container UID/GID ownership permissions.`;
    console.error(diag);
    throw new Error(diag);
  }

  const cleanupTempCount = cleanupOrphanTempFiles(dataDir);
  if (cleanupTempCount > 0) {
    console.log(`[storage] Removed ${cleanupTempCount} orphaned *.tmp file(s) from ${dataDir}`);
  }

  const usersPath = path.join(stateDir, "users.json");
  const docsPath = path.join(stateDir, "docs.json");
  const pairingPath = path.join(stateDir, "pairing-codes.json");
  const resetsPath = path.join(stateDir, "passcode-resets.json");
  const configPath = path.join(stateDir, "config.json");

  let writeChain = Promise.resolve();
  const enqueue = (task: () => Promise<void>) => {
    writeChain = writeChain.then(task).catch((err) => {
      console.error("[storage] Async persistence write error:", String(err?.message || err));
    });
  };

  function getDocBinaryPath(docId: string): string {
    const safeId = safeDocFileId(docId);
    const resolved = path.resolve(filesDir, `${safeId}.bin`);
    if (!resolved.startsWith(filesDir + path.sep)) {
      throw new Error("Path traversal blocked in filesDir");
    }
    return resolved;
  }

  function getDocMetadataPath(docId: string): string {
    const safeId = safeDocFileId(docId);
    const resolved = path.resolve(filesDir, `${safeId}.metadata`);
    if (!resolved.startsWith(filesDir + path.sep)) {
      throw new Error("Path traversal blocked in filesDir");
    }
    return resolved;
  }

  function readJsonSafe<T>(filePath: string, fallback: T): T {
    if (!fs.existsSync(filePath)) return fallback;
    try {
      const raw = fs.readFileSync(filePath, "utf8");
      return JSON.parse(raw) as T;
    } catch (err) {
      console.warn(
        `[storage] Failed to parse ${path.basename(filePath)}: ${err instanceof Error ? err.message : String(err)}`
      );
      return fallback;
    }
  }

  function loadAll(targets: {
    users: Map<string, UserRecord>;
    docs: Map<string, DocRecord>;
    pairingCodes: Map<string, PairingCodeRecord>;
    passcodeResets: Map<string, PasscodeResetRecord>;
  }): PersistedServerConfig {
    const storedUsers = readJsonSafe<UserRecord[]>(usersPath, []);
    for (const u of storedUsers) {
      if (u && typeof u.id === "string" && u.id) {
        targets.users.set(u.id, {
          ...u,
          integrations: Array.isArray(u.integrations) ? u.integrations : [],
          devices: Array.isArray(u.devices) ? u.devices : [],
        });
      }
    }

    const storedDocs = readJsonSafe<SerializedDocMeta[]>(docsPath, []);
    for (const d of storedDocs) {
      if (!d || typeof d.id !== "string" || !d.id) continue;
      let diskSize = d.size || 0;
      if (!d.isFolder) {
        try {
          const binPath = getDocBinaryPath(d.id);
          if (fs.existsSync(binPath)) {
            diskSize = fs.statSync(binPath).size;
          }
        } catch {
          // ignore unreadable binary stat
        }
      }

      // Reconcile tags from companion .metadata if edited during tablet sync
      let syncedTags = normalizeTags(d.tags);
      try {
        const metaPath = getDocMetadataPath(d.id);
        if (fs.existsSync(metaPath)) {
          const metaRaw = JSON.parse(fs.readFileSync(metaPath, "utf8")) as {
            tags?: unknown;
          };
          if (Array.isArray(metaRaw?.tags)) {
            syncedTags = normalizeTags(metaRaw.tags);
          }
        }
      } catch {
        // ignore invalid companion metadata
      }

      // Keep doc.content undefined on disk-backed stores; read on demand via readDocBinary()
      // so large libraries (400+ PDFs/notebooks) never pin gigabytes of buffers in RAM.
      targets.docs.set(d.id, {
        id: d.id,
        userId: d.userId,
        name: d.name,
        parentId: d.parentId || "",
        isFolder: Boolean(d.isFolder),
        type: d.type || (d.isFolder ? "" : "pdf"),
        lastModified: d.lastModified || new Date().toISOString(),
        size: diskSize,
        tags: syncedTags,
      });
    }

    const storedCodes = readJsonSafe<Record<string, PairingCodeRecord>>(pairingPath, {});
    for (const [code, rec] of Object.entries(storedCodes)) {
      if (rec && typeof rec.userId === "string") {
        targets.pairingCodes.set(code, rec);
      }
    }

    const storedResets = readJsonSafe<PasscodeResetRecord[]>(resetsPath, []);
    for (const r of storedResets) {
      if (r && typeof r.RequestID === "string") {
        targets.passcodeResets.set(r.RequestID, r);
      }
    }

    return readJsonSafe<PersistedServerConfig>(configPath, {});
  }

  function hasDocBinary(docId: string): boolean {
    try {
      const binPath = getDocBinaryPath(docId);
      return fs.existsSync(binPath) && fs.statSync(binPath).isFile();
    } catch {
      return false;
    }
  }

  function readDocBinary(docId: string): Buffer | undefined {
    try {
      const binPath = getDocBinaryPath(docId);
      if (!fs.existsSync(binPath)) return undefined;
      return fs.readFileSync(binPath);
    } catch {
      return undefined;
    }
  }

  function serializeDocs(docs: Map<string, DocRecord>): SerializedDocMeta[] {
    return Array.from(docs.values()).map((d) => ({
      id: d.id,
      userId: d.userId,
      name: d.name,
      parentId: d.parentId,
      isFolder: d.isFolder,
      type: d.type,
      lastModified: d.lastModified,
      size: d.size,
      tags: normalizeTags(d.tags),
      hasFile: !d.isFolder && (Boolean(d.content) || d.size > 0),
    }));
  }

  function saveUsers(users: Map<string, UserRecord>) {
    const snapshot = Array.from(users.values());
    writeAtomicJsonSync(usersPath, snapshot);
  }

  function saveDocsMeta(docs: Map<string, DocRecord>) {
    const snapshot = serializeDocs(docs);
    writeAtomicJsonSync(docsPath, snapshot);
  }

  function saveDocBinaryAndMeta(doc: DocRecord) {
    if (!doc.isFolder && doc.content) {
      writeAtomicFileSync(getDocBinaryPath(doc.id), doc.content);
    }
    writeAtomicJsonSync(getDocMetadataPath(doc.id), toRemarkableMetadata(doc));
  }

  function saveDocMetadataOnly(doc: DocRecord) {
    writeAtomicJsonSync(getDocMetadataPath(doc.id), toRemarkableMetadata(doc));
  }

  function deleteDocFiles(docId: string) {
    for (const target of [getDocBinaryPath(docId), getDocMetadataPath(docId)]) {
      try {
        if (fs.existsSync(target)) {
          fs.unlinkSync(target);
        }
      } catch {
        // ignore missing files
      }
    }
  }

  function savePairingCodes(codes: Map<string, PairingCodeRecord>) {
    const obj: Record<string, PairingCodeRecord> = {};
    for (const [k, v] of codes.entries()) obj[k] = v;
    enqueue(() => writeAtomicJson(pairingPath, obj));
  }

  function savePasscodeResets(resets: Map<string, PasscodeResetRecord>) {
    const arr = Array.from(resets.values());
    enqueue(() => writeAtomicJson(resetsPath, arr));
  }

  function saveConfig(config: PersistedServerConfig) {
    writeAtomicJsonSync(configPath, config);
  }

  return {
    dataDir,
    stateDir,
    filesDir,
    tmpDir,
    cleanupTempCount,
    loadAll,
    saveUsers,
    saveDocsMeta,
    saveDocBinaryAndMeta,
    saveDocMetadataOnly,
    deleteDocFiles,
    savePairingCodes,
    savePasscodeResets,
    saveConfig,
    getDocBinaryPath,
    getDocMetadataPath,
    readDocBinary,
    hasDocBinary,
    flushPending: () => writeChain,
  };
}
