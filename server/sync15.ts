import crypto from "crypto";
import fs from "fs";
import path from "path";
import {
  normalizeTags,
  stripControlChars,
  writeAtomicFileSync,
  type PersistentStore,
} from "./storage";
import { buildZipBuffer, readZipEntries } from "./zip";
import type { DocRecord } from "./types";

const CRC32C_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let crc = i;
    for (let j = 0; j < 8; j += 1) {
      crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0x82f63b78 : crc >>> 1;
    }
    table[i] = crc >>> 0;
  }
  return table;
})();

export function computeCrc32cBase64(buf: Buffer): string {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC32C_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  const out = Buffer.alloc(4);
  out.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0);
  return out.toString("base64");
}

export function sha256Hex(buf: Buffer | string): string {
  const payload = typeof buf === "string" ? Buffer.from(buf, "utf8") : buf;
  return crypto.createHash("sha256").update(payload).digest("hex");
}

export interface SyncHashEntry {
  hash: string;
  type: string; // "0" for file, "80000000" for doc
  entryName: string;
  subfiles: number;
  size: number;
}

export interface SyncHashDoc {
  entryName: string; // document UUID
  hash: string;
  size: number;
  files: SyncHashEntry[];
}

export interface SyncRootInfo {
  hash: string;
  generation: number;
}

export interface LoadedBlob {
  data: Buffer;
  generation: number;
  size: number;
  crc32c: string;
}

export type StoreBlobResult =
  | { ok: true; generation: number; hash?: string }
  | { ok: false; conflict: true; generation: number }
  | { ok: false; conflict: false; error: string };

const SCHEMA_V3 = "3";
const SCHEMA_V4 = "4";
const DOC_TYPE = "80000000";
const FILE_TYPE = "0";
const ROOT_BLOB_ID = "root";
const HISTORY_FILE = ".root.history";

function compareLex(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * Exact upstream ddvk/rmfakecloud / reMarkable Sync 1.5 Merkle hash:
 * sort entries lexicographically by EntryName, decode each 64-char hex hash
 * into 32 raw bytes, and SHA-256 hash their concatenation.
 */
export function hashSyncEntries(entries: Array<{ hash: string; entryName: string }>): string {
  const sorted = [...entries].sort((a, b) => compareLex(a.entryName, b.entryName));
  const hasher = crypto.createHash("sha256");
  for (const entry of sorted) {
    if (!/^[a-fA-F0-9]{64}$/.test(entry.hash)) {
      throw new Error(`Invalid Sync 1.5 entry hash: ${entry.hash}`);
    }
    hasher.update(Buffer.from(entry.hash, "hex"));
  }
  return hasher.digest("hex");
}

export function serializeFileEntryLine(entry: SyncHashEntry): string {
  return `${entry.hash}:${FILE_TYPE}:${entry.entryName}:0:${entry.size}`;
}

export function serializeDocEntryLine(doc: SyncHashDoc): string {
  return `${doc.hash}:${DOC_TYPE}:${doc.entryName}:${doc.files.length}:${doc.size}`;
}

export function serializeDocIndex(files: SyncHashEntry[]): Buffer {
  const sorted = [...files].sort((a, b) => compareLex(a.entryName, b.entryName));
  const lines = [SCHEMA_V3, ...sorted.map(serializeFileEntryLine)];
  return Buffer.from(`${lines.join("\n")}\n`, "utf8");
}

export function serializeRootIndex(
  docs: SyncHashDoc[],
  schemaVersion: "3" | "4" = "3"
): Buffer {
  const sorted = [...docs].sort((a, b) => compareLex(a.entryName, b.entryName));
  const lines: string[] = [schemaVersion];
  if (schemaVersion === SCHEMA_V4) {
    let totalSize = 0;
    for (const d of sorted) totalSize += d.size;
    lines.push(`${FILE_TYPE}:.:${sorted.length}:${totalSize}`);
  }
  for (const d of sorted) {
    lines.push(serializeDocEntryLine(d));
  }
  return Buffer.from(`${lines.join("\n")}\n`, "utf8");
}

export function parseSyncIndex(raw: Buffer | string): {
  schemaVersion: "3" | "4";
  entries: SyncHashEntry[];
} {
  const text = typeof raw === "string" ? raw : raw.toString("utf8");
  const lines = text.split(/\r?\n/);
  if (lines.length === 0) {
    throw new Error("Empty Sync 1.5 index");
  }
  const schema = lines[0].trim();
  if (schema !== SCHEMA_V3 && schema !== SCHEMA_V4) {
    throw new Error(`Unknown Sync 1.5 index schema: ${schema}`);
  }

  let startIdx = 1;
  let expectedCount: number | null = null;

  if (schema === SCHEMA_V4) {
    if (lines.length < 2) {
      throw new Error("Missing Sync 1.5 v4 summary line");
    }
    const summaryParts = lines[1].trim().split(":");
    if (summaryParts.length !== 4) {
      throw new Error(`Invalid Sync 1.5 v4 summary line: ${lines[1]}`);
    }
    expectedCount = Number.parseInt(summaryParts[2], 10);
    if (!Number.isFinite(expectedCount) || expectedCount < 0) {
      throw new Error(`Invalid Sync 1.5 v4 entry count: ${summaryParts[2]}`);
    }
    startIdx = 2;
  }

  const entries: SyncHashEntry[] = [];
  for (let i = startIdx; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    const parts = line.split(":");
    if (parts.length < 5) {
      throw new Error(`Malformed Sync 1.5 index line: ${line}`);
    }
    const hash = parts[0].trim();
    const type = parts[1].trim();
    const size = Number.parseInt(parts[parts.length - 1], 10);
    const subfiles = Number.parseInt(parts[parts.length - 2], 10);
    const entryName = parts.slice(2, parts.length - 2).join(":");
    if (!hash || !entryName || !Number.isFinite(size) || !Number.isFinite(subfiles)) {
      throw new Error(`Invalid Sync 1.5 index fields: ${line}`);
    }
    entries.push({ hash, type, entryName, subfiles, size });
  }

  if (expectedCount !== null && entries.length !== expectedCount) {
    throw new Error(
      `Sync 1.5 v4 entry count mismatch: expected ${expectedCount}, got ${entries.length}`
    );
  }

  return { schemaVersion: schema, entries };
}

export function buildUpstreamMetadataObject(
  doc: DocRecord,
  existingMeta?: Record<string, unknown> | null
): Record<string, unknown> {
  const parsedTime = Date.parse(doc.lastModified);
  const lastModMs = Number.isFinite(parsedTime) ? String(parsedTime) : String(Date.now());
  const isDeleted = doc.parentId === "trash";
  const prevVersion =
    typeof existingMeta?.version === "number" && Number.isFinite(existingMeta.version)
      ? existingMeta.version
      : 0;
  const createdTime =
    typeof existingMeta?.createdTime === "string" && existingMeta.createdTime
      ? existingMeta.createdTime
      : lastModMs;

  return {
    ...(existingMeta || {}),
    visibleName: doc.name,
    type: doc.isFolder ? "CollectionType" : "DocumentType",
    parent: isDeleted ? "trash" : doc.parentId || "",
    createdTime,
    lastModified: lastModMs,
    lastOpened: typeof existingMeta?.lastOpened === "string" ? existingMeta.lastOpened : "",
    lastOpenedPage:
      typeof existingMeta?.lastOpenedPage === "number" ? existingMeta.lastOpenedPage : 0,
    version: Math.max(1, prevVersion + 1),
    pinned: Boolean(existingMeta?.pinned),
    synced: true,
    modified: false,
    deleted: isDeleted,
    metadatamodified: false,
    tags: normalizeTags(doc.tags),
  };
}

export function buildUpstreamContentObject(
  fileType: "pdf" | "epub" | "notebook",
  tags: string[],
  existingContent?: Record<string, unknown> | null
): Record<string, unknown> {
  const normalizedTags = normalizeTags(tags);
  if (existingContent && typeof existingContent === "object") {
    return {
      ...existingContent,
      fileType:
        typeof existingContent.fileType === "string" && existingContent.fileType
          ? existingContent.fileType
          : fileType,
      tags: normalizedTags,
    };
  }
  return {
    dummyDocument: false,
    extraMetadata: {
      LastPen: "Finelinerv2",
      LastTool: "Finelinerv2",
      ThicknessScale: "",
      LastFinelinerv2Size: "1",
    },
    fileType,
    fontName: "",
    lastOpenedPage: 0,
    lineHeight: -1,
    margins: 180,
    orientation: "portrait",
    pageCount: 0,
    pages: [],
    textScale: 1,
    transform: {
      m11: 1,
      m12: 0,
      m13: 0,
      m21: 0,
      m22: 1,
      m23: 0,
      m31: 0,
      m32: 0,
      m33: 1,
    },
    tags: normalizedTags,
  };
}

export function signBlobUrlParams(
  secret: string,
  uid: string,
  blobId: string,
  exp: string,
  scope: "read" | "write"
): string {
  return crypto
    .createHmac("sha256", secret)
    .update([uid, blobId, exp, scope].join("\0"))
    .digest("hex");
}

export function verifyBlobUrlParams(
  secret: string,
  uid: string,
  blobId: string,
  exp: string,
  signature: string,
  scope: string
): boolean {
  if (!uid || !blobId || !exp || !signature || (scope !== "read" && scope !== "write")) {
    return false;
  }
  const expNum = Number.parseInt(exp, 10);
  if (!Number.isFinite(expNum) || String(expNum) !== exp) {
    return false;
  }
  if (expNum < Math.floor(Date.now() / 1000)) {
    return false;
  }
  const expected = signBlobUrlParams(secret, uid, blobId, exp, scope);
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(signature, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function sanitizeSyncUid(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._@-]+/g, "");
  if (!cleaned || cleaned === "." || cleaned === "..") {
    throw new Error("Invalid user identifier for sync storage");
  }
  return cleaned;
}

export function sanitizeBlobId(raw: string): string | null {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return null;
  if (trimmed === ROOT_BLOB_ID) return ROOT_BLOB_ID;
  // Standard Sync 1.5 hashes are 64-char hex SHA-256; allow safe alphanumeric hashes too
  if (/^[a-fA-F0-9]{16,128}$/.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  if (/^[a-zA-Z0-9_-]{1,128}$/.test(trimmed)) {
    return trimmed;
  }
  return null;
}

function sanitizeEntryVisibleName(raw: unknown, fallback: string): string {
  const cleaned = stripControlChars(String(raw ?? ""))
    .replace(/[/\\]+/g, " ")
    .replace(/\.\.+/g, ".")
    .trim()
    .slice(0, 180);
  if (!cleaned || cleaned === "." || cleaned === "..") {
    return fallback;
  }
  return cleaned;
}

function parseEpochMsToIso(raw: unknown): string {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return new Date(raw).toISOString();
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^\d{10,16}$/.test(trimmed)) {
      const ms = Number(trimmed);
      if (Number.isFinite(ms)) return new Date(ms).toISOString();
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return new Date().toISOString();
}

function parseJsonSafe(buf: Buffer): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(buf.toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function isZipBuffer(buf: Buffer): boolean {
  return (
    buf.length >= 4 &&
    buf[0] === 0x50 &&
    buf[1] === 0x4b &&
    ((buf[2] === 0x03 && buf[3] === 0x04) ||
      (buf[2] === 0x05 && buf[3] === 0x06) ||
      (buf[2] === 0x07 && buf[3] === 0x08))
  );
}

export interface Sync15EngineOptions {
  dataDir: string | null;
  schemaVersion?: "3" | "4";
  createFallbackPdf: (title: string, lines: string[]) => Buffer;
}

export class Sync15Engine {
  private readonly syncRootDir: string | null;
  private readonly schemaVersion: "3" | "4";
  private readonly createFallbackPdf: (title: string, lines: string[]) => Buffer;

  // In-memory store (used when dataDir === null, and as generation/blob mirror)
  private readonly memBlobs = new Map<string, Map<string, Buffer>>();
  private readonly memRoots = new Map<string, SyncRootInfo>();

  constructor(options: Sync15EngineOptions) {
    this.schemaVersion = options.schemaVersion === "4" ? "4" : "3";
    this.createFallbackPdf = options.createFallbackPdf;
    if (options.dataDir) {
      this.syncRootDir = path.resolve(options.dataDir, "sync");
      fs.mkdirSync(this.syncRootDir, { recursive: true, mode: 0o700 });
    } else {
      this.syncRootDir = null;
    }
  }

  private getUserDir(uid: string): string | null {
    if (!this.syncRootDir) return null;
    const safeUid = sanitizeSyncUid(uid);
    const resolved = path.resolve(this.syncRootDir, safeUid);
    if (!resolved.startsWith(this.syncRootDir + path.sep)) {
      throw new Error("Path traversal blocked in sync user directory");
    }
    fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
    return resolved;
  }

  private getBlobPath(uid: string, blobId: string): string | null {
    const userDir = this.getUserDir(uid);
    if (!userDir) return null;
    const safeId = sanitizeBlobId(blobId);
    if (!safeId) {
      throw new Error("Invalid blob identifier");
    }
    const resolved = path.resolve(userDir, safeId);
    if (!resolved.startsWith(userDir + path.sep)) {
      throw new Error("Path traversal blocked in sync blob directory");
    }
    return resolved;
  }

  private getHistoryPath(uid: string): string | null {
    const userDir = this.getUserDir(uid);
    if (!userDir) return null;
    const resolved = path.resolve(userDir, HISTORY_FILE);
    if (!resolved.startsWith(userDir + path.sep)) {
      throw new Error("Path traversal blocked in sync history path");
    }
    return resolved;
  }

  private readGenerationFromDisk(uid: string): number {
    const histPath = this.getHistoryPath(uid);
    if (!histPath || !fs.existsSync(histPath)) return 0;
    try {
      const content = fs.readFileSync(histPath, "utf8");
      const lines = content.split(/\r?\n/).filter((l) => l.trim().length > 0);
      return lines.length;
    } catch {
      return 0;
    }
  }

  private appendHistoryToDisk(uid: string, rootHash: string): number {
    const histPath = this.getHistoryPath(uid);
    if (!histPath) return 1;
    const existing = fs.existsSync(histPath) ? fs.readFileSync(histPath, "utf8") : "";
    const line = `${new Date().toISOString()} ${rootHash}\n`;
    const nextContent = existing + line;
    writeAtomicFileSync(histPath, nextContent);
    return nextContent.split(/\r?\n/).filter((l) => l.trim().length > 0).length;
  }

  getRoot(uid: string): SyncRootInfo | null {
    if (this.syncRootDir) {
      const rootPath = this.getBlobPath(uid, ROOT_BLOB_ID);
      if (!rootPath || !fs.existsSync(rootPath)) {
        return null;
      }
      const hash = fs.readFileSync(rootPath, "utf8").trim();
      if (!hash) return null;
      const gen = Math.max(1, this.readGenerationFromDisk(uid));
      return { hash, generation: gen };
    }
    return this.memRoots.get(uid) ?? null;
  }

  hasBlob(uid: string, rawBlobId: string): boolean {
    const blobId = sanitizeBlobId(rawBlobId);
    if (!blobId) return false;
    if (this.syncRootDir) {
      const blobPath = this.getBlobPath(uid, blobId);
      if (!blobPath) return false;
      try {
        return fs.existsSync(blobPath) && fs.statSync(blobPath).isFile();
      } catch {
        return false;
      }
    }
    if (blobId === ROOT_BLOB_ID) {
      return this.memRoots.has(uid);
    }
    return Boolean(this.memBlobs.get(uid)?.has(blobId));
  }

  loadBlob(uid: string, rawBlobId: string): LoadedBlob | null {
    const blobId = sanitizeBlobId(rawBlobId);
    if (!blobId) return null;

    if (blobId === ROOT_BLOB_ID) {
      const root = this.getRoot(uid);
      if (!root) return null;
      const data = Buffer.from(root.hash, "utf8");
      return {
        data,
        generation: root.generation,
        size: data.length,
        crc32c: computeCrc32cBase64(data),
      };
    }

    if (this.syncRootDir) {
      const blobPath = this.getBlobPath(uid, blobId);
      if (!blobPath || !fs.existsSync(blobPath)) return null;
      try {
        const stat = fs.statSync(blobPath);
        if (!stat.isFile()) return null;
        const data = fs.readFileSync(blobPath);
        return {
          data,
          generation: 0,
          size: data.length,
          crc32c: computeCrc32cBase64(data),
        };
      } catch {
        return null;
      }
    }

    const data = this.memBlobs.get(uid)?.get(blobId);
    if (!data) return null;
    return {
      data,
      generation: 0,
      size: data.length,
      crc32c: computeCrc32cBase64(data),
    };
  }

  writeRawBlob(uid: string, rawBlobId: string, data: Buffer): void {
    const blobId = sanitizeBlobId(rawBlobId);
    if (!blobId || blobId === ROOT_BLOB_ID) {
      throw new Error("Invalid non-root blob identifier");
    }
    if (this.syncRootDir) {
      const blobPath = this.getBlobPath(uid, blobId)!;
      writeAtomicFileSync(blobPath, data);
      return;
    }
    let map = this.memBlobs.get(uid);
    if (!map) {
      map = new Map<string, Buffer>();
      this.memBlobs.set(uid, map);
    }
    map.set(blobId, data);
  }

  storeBlob(
    uid: string,
    rawBlobId: string,
    data: Buffer,
    expectedGeneration = 0
  ): StoreBlobResult {
    const blobId = sanitizeBlobId(rawBlobId);
    if (!blobId) {
      return { ok: false, conflict: false, error: "Invalid blob identifier" };
    }

    if (blobId === ROOT_BLOB_ID) {
      const nextHash = data.toString("utf8").trim().toLowerCase();
      if (!/^[a-f0-9]{64}$/.test(nextHash)) {
        return { ok: false, conflict: false, error: "Invalid root hash" };
      }

      const existing = this.getRoot(uid);
      const currentGen = existing?.generation ?? 0;

      // Exact upstream ddvk/rmfakecloud rule:
      // if currentGen > 0 && rootExists && currentGen !== expectedGeneration -> 412
      if (existing && currentGen > 0 && expectedGeneration !== currentGen) {
        return { ok: false, conflict: true, generation: currentGen };
      }

      if (this.syncRootDir) {
        const nextGen = this.appendHistoryToDisk(uid, nextHash);
        const rootPath = this.getBlobPath(uid, ROOT_BLOB_ID)!;
        writeAtomicFileSync(rootPath, Buffer.from(nextHash, "utf8"));
        return { ok: true, generation: nextGen, hash: nextHash };
      }

      const nextGen = currentGen + 1;
      this.memRoots.set(uid, { hash: nextHash, generation: nextGen });
      return { ok: true, generation: nextGen, hash: nextHash };
    }

    this.writeRawBlob(uid, blobId, data);
    return { ok: true, generation: 1 };
  }

  /**
   * Loads the current HashTree for a user from the blob store.
   * Returns an empty list of docs if the user has no root yet.
   */
  loadUserHashDocs(uid: string): {
    root: SyncRootInfo | null;
    docs: Map<string, SyncHashDoc>;
  } {
    const root = this.getRoot(uid);
    const docsMap = new Map<string, SyncHashDoc>();
    if (!root) {
      return { root: null, docs: docsMap };
    }

    const rootBlob = this.loadBlob(uid, root.hash);
    if (!rootBlob) {
      return { root, docs: docsMap };
    }

    let rootEntries: SyncHashEntry[];
    try {
      rootEntries = parseSyncIndex(rootBlob.data).entries;
    } catch {
      return { root, docs: docsMap };
    }

    for (const rootEntry of rootEntries) {
      const docIndexBlob = this.loadBlob(uid, rootEntry.hash);
      if (!docIndexBlob) continue;
      try {
        const files = parseSyncIndex(docIndexBlob.data).entries;
        docsMap.set(rootEntry.entryName, {
          entryName: rootEntry.entryName,
          hash: rootEntry.hash,
          size: rootEntry.size,
          files,
        });
      } catch {
        // skip unreadable doc index
      }
    }

    return { root, docs: docsMap };
  }

  private commitHashDocs(
    uid: string,
    docsMap: Map<string, SyncHashDoc>,
    currentRoot: SyncRootInfo | null
  ): SyncRootInfo {
    const docsList = Array.from(docsMap.values()).sort((a, b) =>
      compareLex(a.entryName, b.entryName)
    );
    const rootHash = hashSyncEntries(docsList);
    const rootIndexBuf = serializeRootIndex(docsList, this.schemaVersion);
    this.writeRawBlob(uid, rootHash, rootIndexBuf);

    const expectedGen = currentRoot?.generation ?? 0;
    const res = this.storeBlob(uid, ROOT_BLOB_ID, Buffer.from(rootHash, "utf8"), expectedGen);
    if (!res.ok) {
      // Retry once against latest generation if concurrent update occurred
      const latest = this.getRoot(uid);
      const retry = this.storeBlob(
        uid,
        ROOT_BLOB_ID,
        Buffer.from(rootHash, "utf8"),
        latest?.generation ?? 0
      );
      if (!retry.ok) {
        throw new Error("Failed to commit updated Sync 1.5 root");
      }
      return { hash: rootHash, generation: retry.generation };
    }
    return { hash: rootHash, generation: res.generation };
  }

  /**
   * Builds or updates a single SyncHashDoc for a canonical DocRecord.
   * When `includeBinary` is false and an existing SyncHashDoc already exists
   * (e.g. a tablet notebook with `.rm` strokes), ALL non-metadata subfiles
   * are preserved intact so no tablet strokes or annotations are ever lost.
   */
  private buildOrUpdateHashDoc(
    uid: string,
    doc: DocRecord,
    existingHashDoc: SyncHashDoc | undefined,
    includeBinary: boolean
  ): SyncHashDoc {
    let existingMeta: Record<string, unknown> | null = null;
    let existingContent: Record<string, unknown> | null = null;

    if (existingHashDoc) {
      for (const f of existingHashDoc.files) {
        const lower = f.entryName.toLowerCase();
        if (lower.endsWith(".metadata")) {
          const b = this.loadBlob(uid, f.hash);
          if (b) existingMeta = parseJsonSafe(b.data);
        } else if (lower.endsWith(".content")) {
          const b = this.loadBlob(uid, f.hash);
          if (b) existingContent = parseJsonSafe(b.data);
        }
      }
    }

    const metaObj = buildUpstreamMetadataObject(doc, existingMeta);
    const metaBuf = Buffer.from(JSON.stringify(metaObj), "utf8");
    const metaHash = sha256Hex(metaBuf);
    this.writeRawBlob(uid, metaHash, metaBuf);

    const metaEntryName = `${doc.id}.metadata`;
    const metaEntry: SyncHashEntry = {
      hash: metaHash,
      type: FILE_TYPE,
      entryName: metaEntryName,
      subfiles: 0,
      size: metaBuf.length,
    };

    const fileMap = new Map<string, SyncHashEntry>();

    if (doc.isFolder) {
      fileMap.set(metaEntryName, metaEntry);
    } else if (existingHashDoc && !includeBinary) {
      // Preserve every existing subfile (including .rm, .pagedata, .pdf, .epub, thumbnails, etc.)
      for (const f of existingHashDoc.files) {
        fileMap.set(f.entryName, { ...f });
      }
      fileMap.set(metaEntryName, metaEntry);

      // Keep tags synced into .content as well
      const contentEntryName = `${doc.id}.content`;
      const existingContentEntry = Array.from(fileMap.values()).find((f) =>
        f.entryName.toLowerCase().endsWith(".content")
      );
      const targetContentName = existingContentEntry?.entryName || contentEntryName;
      const contentFileType =
        doc.type === "epub" ? "epub" : doc.type === "notebook" ? "notebook" : "pdf";
      const contentObj = buildUpstreamContentObject(
        contentFileType,
        doc.tags,
        existingContent
      );
      const contentBuf = Buffer.from(JSON.stringify(contentObj), "utf8");
      const contentHash = sha256Hex(contentBuf);
      this.writeRawBlob(uid, contentHash, contentBuf);
      fileMap.set(targetContentName, {
        hash: contentHash,
        type: FILE_TYPE,
        entryName: targetContentName,
        subfiles: 0,
        size: contentBuf.length,
      });
    } else {
      // Fresh upload or binary replacement
      fileMap.set(metaEntryName, metaEntry);

      if (doc.type === "notebook" && doc.content && isZipBuffer(doc.content)) {
        // Unpack .rmdoc / .zip notebook archive into native Sync 1.5 subfiles
        try {
          const zipEntries = readZipEntries(doc.content);
          let hasContentEntry = false;
          for (const [rawEntryName, entryBuf] of zipEntries.entries()) {
            const cleanName = rawEntryName.replace(/^\/+/, "");
            if (!cleanName || cleanName.includes("..")) continue;
            const lower = cleanName.toLowerCase();
            if (lower.endsWith(".metadata")) {
              // Use our canonical metadata (preserving name, parent, tags)
              continue;
            }
            if (lower.endsWith(".content")) {
              hasContentEntry = true;
              const parsedContent = parseJsonSafe(entryBuf);
              const mergedContent = buildUpstreamContentObject(
                "notebook",
                doc.tags,
                parsedContent
              );
              const cBuf = Buffer.from(JSON.stringify(mergedContent), "utf8");
              const cHash = sha256Hex(cBuf);
              this.writeRawBlob(uid, cHash, cBuf);
              fileMap.set(`${doc.id}.content`, {
                hash: cHash,
                type: FILE_TYPE,
                entryName: `${doc.id}.content`,
                subfiles: 0,
                size: cBuf.length,
              });
              continue;
            }
            const fHash = sha256Hex(entryBuf);
            this.writeRawBlob(uid, fHash, entryBuf);
            fileMap.set(cleanName, {
              hash: fHash,
              type: FILE_TYPE,
              entryName: cleanName,
              subfiles: 0,
              size: entryBuf.length,
            });
          }
          if (!hasContentEntry) {
            const contentBuf = Buffer.from(
              JSON.stringify(buildUpstreamContentObject("notebook", doc.tags)),
              "utf8"
            );
            const contentHash = sha256Hex(contentBuf);
            this.writeRawBlob(uid, contentHash, contentBuf);
            fileMap.set(`${doc.id}.content`, {
              hash: contentHash,
              type: FILE_TYPE,
              entryName: `${doc.id}.content`,
              subfiles: 0,
              size: contentBuf.length,
            });
          }
        } catch {
          // Fall back to standard notebook .content + zip entry if archive couldn't be unpacked
          const contentBuf = Buffer.from(
            JSON.stringify(buildUpstreamContentObject("notebook", doc.tags)),
            "utf8"
          );
          const contentHash = sha256Hex(contentBuf);
          this.writeRawBlob(uid, contentHash, contentBuf);
          fileMap.set(`${doc.id}.content`, {
            hash: contentHash,
            type: FILE_TYPE,
            entryName: `${doc.id}.content`,
            subfiles: 0,
            size: contentBuf.length,
          });
        }
      } else {
        const fileType =
          doc.type === "epub" ? "epub" : doc.type === "notebook" ? "notebook" : "pdf";
        const contentObj = buildUpstreamContentObject(fileType, doc.tags, existingContent);
        const contentBuf = Buffer.from(JSON.stringify(contentObj), "utf8");
        const contentHash = sha256Hex(contentBuf);
        this.writeRawBlob(uid, contentHash, contentBuf);
        fileMap.set(`${doc.id}.content`, {
          hash: contentHash,
          type: FILE_TYPE,
          entryName: `${doc.id}.content`,
          subfiles: 0,
          size: contentBuf.length,
        });

        const payload =
          doc.content ||
          this.createFallbackPdf(doc.name, [
            `Document ID: ${doc.id}`,
            `Type: ${doc.type || "pdf"}`,
          ]);
        const ext = fileType === "epub" ? "epub" : "pdf";
        const payloadHash = sha256Hex(payload);
        this.writeRawBlob(uid, payloadHash, payload);
        fileMap.set(`${doc.id}.${ext}`, {
          hash: payloadHash,
          type: FILE_TYPE,
          entryName: `${doc.id}.${ext}`,
          subfiles: 0,
          size: payload.length,
        });
      }
    }

    const sortedFiles = Array.from(fileMap.values()).sort((a, b) =>
      compareLex(a.entryName, b.entryName)
    );
    const totalSize = sortedFiles.reduce((acc, f) => acc + f.size, 0);
    const docHash = hashSyncEntries(sortedFiles);
    const docIndexBuf = serializeDocIndex(sortedFiles);
    this.writeRawBlob(uid, docHash, docIndexBuf);

    return {
      entryName: doc.id,
      hash: docHash,
      size: totalSize,
      files: sortedFiles,
    };
  }

  /**
   * Synchronizes one or more Web UI document creations/updates/deletions
   * into the user's persistent Sync 1.5 hash tree and advances generation.
   */
  applyWebChanges(
    uid: string,
    changes: {
      upserts?: Array<{ doc: DocRecord; includeBinary: boolean }>;
      deletes?: string[];
    }
  ): SyncRootInfo | null {
    const upserts = changes.upserts ?? [];
    const deletes = changes.deletes ?? [];
    if (upserts.length === 0 && deletes.length === 0) {
      return this.getRoot(uid);
    }

    const { root, docs: docsMap } = this.loadUserHashDocs(uid);
    let mutated = false;

    for (const delId of deletes) {
      if (docsMap.delete(delId)) {
        mutated = true;
      }
    }

    for (const { doc, includeBinary } of upserts) {
      const existing = docsMap.get(doc.id);
      const updated = this.buildOrUpdateHashDoc(uid, doc, existing, includeBinary);
      docsMap.set(doc.id, updated);
      mutated = true;
    }

    if (!mutated && root) {
      return root;
    }

    return this.commitHashDocs(uid, docsMap, root);
  }

  /**
   * Ensures any user who already has documents in the canonical store
   * (e.g. from legacy import, restart, or initial seed) has a matching
   * persistent Sync 1.5 hash tree. Users with zero documents and no existing
   * Sync 1.5 root are left with no root (`generation: 0`) so a newly paired
   * tablet can perform a clean initial sync.
   */
  ensureUserSyncedFromDocs(uid: string, allDocs: Map<string, DocRecord>): SyncRootInfo | null {
    const userDocs = Array.from(allDocs.values()).filter((d) => d.userId === uid);
    const existingRoot = this.getRoot(uid);

    if (!existingRoot) {
      if (userDocs.length === 0) {
        return null;
      }
      return this.applyWebChanges(uid, {
        upserts: userDocs.map((doc) => ({ doc, includeBinary: true })),
      });
    }

    // If a Sync 1.5 root already exists, verify any canonical docs missing from the tree
    // (for example, newly imported legacy docs) are added without disturbing tablet blobs.
    const { docs: treeDocs } = this.loadUserHashDocs(uid);
    const missingFromTree = userDocs.filter((d) => !treeDocs.has(d.id));
    if (missingFromTree.length > 0) {
      return this.applyWebChanges(uid, {
        upserts: missingFromTree.map((doc) => ({ doc, includeBinary: true })),
      });
    }
    return existingRoot;
  }

  /**
   * Reconciles a newly committed tablet Sync 1.5 root back into the canonical
   * `docs` Map + PersistentStore so changes made on the tablet (new notebooks,
   * folders, renames, moves, trash, deletions, tags) immediately appear in the Web UI.
   */
  reconcileTabletRootIntoDocs(
    uid: string,
    rootHash: string,
    docs: Map<string, DocRecord>,
    store: PersistentStore | null
  ): { upserted: number; removed: number } {
    const rootBlob = this.loadBlob(uid, rootHash);
    if (!rootBlob) {
      return { upserted: 0, removed: 0 };
    }

    let rootEntries: SyncHashEntry[];
    try {
      rootEntries = parseSyncIndex(rootBlob.data).entries;
    } catch (err) {
      console.warn(
        `[sync15] Failed to parse committed root index ${rootHash}: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
      return { upserted: 0, removed: 0 };
    }

    const seenDocIds = new Set<string>();
    let upserted = 0;
    let removed = 0;

    for (const rootEntry of rootEntries) {
      const docId = rootEntry.entryName.replace(/[^a-zA-Z0-9._-]+/g, "");
      if (!docId || docId === "." || docId === "..") continue;
      seenDocIds.add(docId);

      const docIndexBlob = this.loadBlob(uid, rootEntry.hash);
      if (!docIndexBlob) continue;

      let subEntries: SyncHashEntry[];
      try {
        subEntries = parseSyncIndex(docIndexBlob.data).entries;
      } catch {
        continue;
      }

      let metaObj: Record<string, unknown> | null = null;
      let contentObj: Record<string, unknown> | null = null;
      let pdfBuf: Buffer | undefined;
      let epubBuf: Buffer | undefined;
      const allSubFiles: Array<{ name: string; data: Buffer }> = [];

      for (const sub of subEntries) {
        const subBlob = this.loadBlob(uid, sub.hash);
        if (!subBlob) continue;
        allSubFiles.push({ name: sub.entryName, data: subBlob.data });
        const lower = sub.entryName.toLowerCase();
        if (lower.endsWith(".metadata") && !metaObj) {
          metaObj = parseJsonSafe(subBlob.data);
        } else if (lower.endsWith(".content") && !contentObj) {
          contentObj = parseJsonSafe(subBlob.data);
        } else if (lower.endsWith(".pdf") && !pdfBuf) {
          pdfBuf = subBlob.data;
        } else if (lower.endsWith(".epub") && !epubBuf) {
          epubBuf = subBlob.data;
        }
      }

      if (!metaObj) continue;

      const isFolder = metaObj.type === "CollectionType";
      const rawParent = String(metaObj.parent ?? "").trim();
      const parentId =
        metaObj.deleted === true || rawParent === "trash"
          ? "trash"
          : rawParent === "root"
            ? ""
            : rawParent;

      const name = sanitizeEntryVisibleName(
        metaObj.visibleName,
        isFolder ? "Folder" : "Untitled"
      );
      const lastModified = parseEpochMsToIso(metaObj.lastModified);
      const tags = normalizeTags([
        ...(Array.isArray(metaObj.tags) ? metaObj.tags : []),
        ...(Array.isArray(contentObj?.tags) ? contentObj.tags : []),
      ]);

      let docType: DocRecord["type"] = "";
      let binaryContent: Buffer | undefined;

      if (!isFolder) {
        const declaredType =
          typeof contentObj?.fileType === "string"
            ? contentObj.fileType.toLowerCase()
            : "";

        if (pdfBuf && (declaredType === "pdf" || !declaredType)) {
          docType = "pdf";
          binaryContent = pdfBuf;
        } else if (epubBuf && (declaredType === "epub" || !declaredType)) {
          docType = "epub";
          binaryContent = epubBuf;
        } else {
          docType =
            declaredType === "pdf"
              ? "pdf"
              : declaredType === "epub"
                ? "epub"
                : "notebook";
          if (allSubFiles.length > 0) {
            binaryContent = buildZipBuffer(allSubFiles);
          }
        }
      }

      const rec: DocRecord = {
        id: docId,
        userId: uid,
        name,
        parentId,
        isFolder,
        type: docType,
        lastModified,
        size: binaryContent ? binaryContent.length : rootEntry.size,
        tags,
        content: binaryContent,
      };

      docs.set(docId, rec);
      if (store) {
        if (!isFolder && binaryContent) {
          store.saveDocBinaryAndMeta(rec);
        } else {
          store.saveDocMetadataOnly(rec);
        }
      }
      upserted += 1;
    }

    // Remove docs that were permanently deleted on the tablet
    for (const [docId, existing] of Array.from(docs.entries())) {
      if (existing.userId === uid && !seenDocIds.has(docId)) {
        docs.delete(docId);
        store?.deleteDocFiles(docId);
        removed += 1;
      }
    }

    if (store && (upserted > 0 || removed > 0)) {
      store.saveDocsMeta(docs);
    }

    return { upserted, removed };
  }

  /**
   * Exports a document directly from its raw Sync 1.5 blobs as an `.rmdoc` zip
   * archive (preserving all `.rm` strokes, `.pagedata`, `.content`, `.metadata`, etc.).
   */
  exportDocAsRmDoc(uid: string, docId: string): Buffer | null {
    const { docs } = this.loadUserHashDocs(uid);
    const hashDoc = docs.get(docId);
    if (!hashDoc || hashDoc.files.length === 0) return null;
    const entries: Array<{ name: string; data: Buffer }> = [];
    for (const f of hashDoc.files) {
      const b = this.loadBlob(uid, f.hash);
      if (!b) return null;
      entries.push({ name: f.entryName, data: b.data });
    }
    return buildZipBuffer(entries);
  }
}
