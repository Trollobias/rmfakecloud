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

export function updateCrc32c(crc: number, buf: Buffer): number {
  let c = crc >>> 0;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32C_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return c >>> 0;
}

export function finalizeCrc32cBase64(crc: number): string {
  const out = Buffer.alloc(4);
  out.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0);
  return out.toString("base64");
}

export function computeCrc32cBase64(buf: Buffer): string {
  return finalizeCrc32cBase64(updateCrc32c(0xffffffff, buf));
}

export async function computeFileCrc32cBase64(filePath: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let crc = 0xffffffff;
    const stream = fs.createReadStream(filePath, { highWaterMark: 256 * 1024 });
    stream.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      crc = updateCrc32c(crc, buf);
    });
    stream.on("error", reject);
    stream.on("end", () => resolve(finalizeCrc32cBase64(crc)));
  });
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

export type StreamableBlob =
  | {
      kind: "file";
      filePath: string;
      generation: number;
      size: number;
      crc32c: string;
    }
  | {
      kind: "buffer";
      data: Buffer;
      generation: number;
      size: number;
      crc32c: string;
    };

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
const RECONCILED_FILE = ".reconciled.json";
const MAX_CRC_CACHE_ENTRIES = 20000;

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
  readDocBinary?: (docId: string) => Buffer | undefined;
}

export class Sync15Engine {
  private readonly syncRootDir: string | null;
  private readonly schemaVersion: "3" | "4";
  private readonly createFallbackPdf: (title: string, lines: string[]) => Buffer;
  private readonly readDocBinaryFn?: (docId: string) => Buffer | undefined;

  // In-memory store (used when dataDir === null)
  private readonly memBlobs = new Map<string, Map<string, Buffer>>();
  private readonly memRoots = new Map<string, SyncRootInfo>();

  // Lightweight per-user reconciled index cache: uid -> (docId -> docIndexHash)
  private readonly reconciledDocHashes = new Map<string, Map<string, string>>();
  // Bounded CRC32C cache for immutable 64-hex content-addressed blobs
  private readonly crcCache = new Map<string, string>();

  constructor(options: Sync15EngineOptions) {
    this.schemaVersion = options.schemaVersion === "4" ? "4" : "3";
    this.createFallbackPdf = options.createFallbackPdf;
    this.readDocBinaryFn = options.readDocBinary;
    if (options.dataDir) {
      this.syncRootDir = path.resolve(options.dataDir, "sync");
      fs.mkdirSync(this.syncRootDir, { recursive: true, mode: 0o700 });
    } else {
      this.syncRootDir = null;
    }
  }

  private cacheCrc(blobId: string, crc32c: string): void {
    if (!/^[a-f0-9]{64}$/.test(blobId)) return;
    if (this.crcCache.size >= MAX_CRC_CACHE_ENTRIES) {
      const oldest = this.crcCache.keys().next().value;
      if (oldest) this.crcCache.delete(oldest);
    }
    this.crcCache.set(blobId, crc32c);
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

  private getUserMetaFilePath(uid: string, filename: string): string | null {
    const userDir = this.getUserDir(uid);
    if (!userDir) return null;
    const resolved = path.resolve(userDir, filename);
    if (!resolved.startsWith(userDir + path.sep)) {
      throw new Error("Path traversal blocked in sync metadata path");
    }
    return resolved;
  }

  private loadReconciledMap(uid: string): Map<string, string> {
    let existing = this.reconciledDocHashes.get(uid);
    if (existing) return existing;

    existing = new Map<string, string>();
    const recPath = this.getUserMetaFilePath(uid, RECONCILED_FILE);
    if (recPath && fs.existsSync(recPath)) {
      try {
        const raw = JSON.parse(fs.readFileSync(recPath, "utf8")) as Record<string, unknown>;
        if (raw && typeof raw === "object" && !Array.isArray(raw)) {
          for (const [k, v] of Object.entries(raw)) {
            if (typeof v === "string" && v) {
              existing.set(k, v);
            }
          }
        }
      } catch {
        // ignore corrupt cache; will rebuild incrementally
      }
    }
    this.reconciledDocHashes.set(uid, existing);
    return existing;
  }

  private saveReconciledMap(uid: string, map: Map<string, string>): void {
    this.reconciledDocHashes.set(uid, map);
    const recPath = this.getUserMetaFilePath(uid, RECONCILED_FILE);
    if (!recPath) return;
    const obj: Record<string, string> = {};
    for (const [k, v] of map.entries()) {
      obj[k] = v;
    }
    try {
      writeAtomicFileSync(recPath, JSON.stringify(obj));
    } catch {
      // non-fatal cache write failure
    }
  }

  private readGenerationFromDisk(uid: string): number {
    const histPath = this.getUserMetaFilePath(uid, HISTORY_FILE);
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
    const histPath = this.getUserMetaFilePath(uid, HISTORY_FILE);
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

  async hasBlobAsync(uid: string, rawBlobId: string): Promise<boolean> {
    const blobId = sanitizeBlobId(rawBlobId);
    if (!blobId) return false;
    if (this.syncRootDir) {
      const blobPath = this.getBlobPath(uid, blobId);
      if (!blobPath) return false;
      try {
        const st = await fs.promises.stat(blobPath);
        return st.isFile();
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
        let crc32c = this.crcCache.get(blobId);
        if (!crc32c) {
          crc32c = computeCrc32cBase64(data);
          this.cacheCrc(blobId, crc32c);
        }
        return {
          data,
          generation: 0,
          size: data.length,
          crc32c,
        };
      } catch {
        return null;
      }
    }

    const data = this.memBlobs.get(uid)?.get(blobId);
    if (!data) return null;
    let crc32c = this.crcCache.get(blobId);
    if (!crc32c) {
      crc32c = computeCrc32cBase64(data);
      this.cacheCrc(blobId, crc32c);
    }
    return {
      data,
      generation: 0,
      size: data.length,
      crc32c,
    };
  }

  /**
   * Async, streaming-capable blob loader for HTTP GET endpoints.
   * For disk blobs, computes/caches CRC32C via streaming and returns a file path
   * so Express can pipe via `fs.createReadStream` without buffering huge PDFs in RAM.
   */
  async loadBlobStreamable(uid: string, rawBlobId: string): Promise<StreamableBlob | null> {
    const blobId = sanitizeBlobId(rawBlobId);
    if (!blobId) return null;

    if (blobId === ROOT_BLOB_ID) {
      const root = this.getRoot(uid);
      if (!root) return null;
      const data = Buffer.from(root.hash, "utf8");
      return {
        kind: "buffer",
        data,
        generation: root.generation,
        size: data.length,
        crc32c: computeCrc32cBase64(data),
      };
    }

    if (this.syncRootDir) {
      const blobPath = this.getBlobPath(uid, blobId);
      if (!blobPath) return null;
      let stat: fs.Stats;
      try {
        stat = await fs.promises.stat(blobPath);
        if (!stat.isFile()) return null;
      } catch {
        return null;
      }

      // Small blobs (<= 256 KB): read in one async syscall (fast for index/metadata/stroke blobs)
      if (stat.size <= 256 * 1024) {
        const data = await fs.promises.readFile(blobPath);
        let crc32c = this.crcCache.get(blobId);
        if (!crc32c) {
          crc32c = computeCrc32cBase64(data);
          this.cacheCrc(blobId, crc32c);
        }
        return {
          kind: "buffer",
          data,
          generation: 0,
          size: data.length,
          crc32c,
        };
      }

      // Large blobs (> 256 KB, e.g. PDFs/EPUBs): stream from disk with cached CRC32C
      let crc32c = this.crcCache.get(blobId);
      if (!crc32c) {
        crc32c = await computeFileCrc32cBase64(blobPath);
        this.cacheCrc(blobId, crc32c);
      }
      return {
        kind: "file",
        filePath: blobPath,
        generation: 0,
        size: stat.size,
        crc32c,
      };
    }

    const data = this.memBlobs.get(uid)?.get(blobId);
    if (!data) return null;
    let crc32c = this.crcCache.get(blobId);
    if (!crc32c) {
      crc32c = computeCrc32cBase64(data);
      this.cacheCrc(blobId, crc32c);
    }
    return {
      kind: "buffer",
      data,
      generation: 0,
      size: data.length,
      crc32c,
    };
  }

  writeRawBlob(uid: string, rawBlobId: string, data: Buffer): void {
    const blobId = sanitizeBlobId(rawBlobId);
    if (!blobId || blobId === ROOT_BLOB_ID) {
      throw new Error("Invalid non-root blob identifier");
    }
    if (this.syncRootDir) {
      const blobPath = this.getBlobPath(uid, blobId)!;
      // Immutable content-addressed fast path: skip redundant disk write if already present
      if (/^[a-f0-9]{64}$/.test(blobId)) {
        try {
          if (fs.existsSync(blobPath) && fs.statSync(blobPath).size === data.length) {
            return;
          }
        } catch {
          // proceed with write
        }
      }
      writeAtomicFileSync(blobPath, data);
      this.cacheCrc(blobId, computeCrc32cBase64(data));
      return;
    }
    let map = this.memBlobs.get(uid);
    if (!map) {
      map = new Map<string, Buffer>();
      this.memBlobs.set(uid, map);
    }
    map.set(blobId, data);
  }

  /**
   * Non-blocking atomic write for immutable content-addressed blobs during high-throughput
   * parallel tablet uploads (avoids blocking the Node.js event loop across hundreds of blobs).
   */
  async writeRawBlobAsync(uid: string, rawBlobId: string, data: Buffer): Promise<void> {
    const blobId = sanitizeBlobId(rawBlobId);
    if (!blobId || blobId === ROOT_BLOB_ID) {
      throw new Error("Invalid non-root blob identifier");
    }
    if (this.syncRootDir) {
      const blobPath = this.getBlobPath(uid, blobId)!;
      if (/^[a-f0-9]{64}$/.test(blobId)) {
        try {
          const st = await fs.promises.stat(blobPath);
          if (st.isFile() && st.size === data.length) {
            return;
          }
        } catch {
          // file does not exist yet
        }
      }
      const tmpPath = `${blobPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
      try {
        await fs.promises.writeFile(tmpPath, data, { mode: 0o600 });
        await fs.promises.rename(tmpPath, blobPath);
      } catch (err) {
        await fs.promises.unlink(tmpPath).catch(() => {});
        throw err;
      }
      this.cacheCrc(blobId, computeCrc32cBase64(data));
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

  async storeBlobAsync(
    uid: string,
    rawBlobId: string,
    data: Buffer,
    expectedGeneration = 0
  ): Promise<StoreBlobResult> {
    const blobId = sanitizeBlobId(rawBlobId);
    if (!blobId) {
      return { ok: false, conflict: false, error: "Invalid blob identifier" };
    }
    if (blobId === ROOT_BLOB_ID) {
      // Root commits are small (64 bytes) and must be serialized + fsynced synchronously
      return this.storeBlob(uid, rawBlobId, data, expectedGeneration);
    }
    await this.writeRawBlobAsync(uid, blobId, data);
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
    let committed: SyncRootInfo;
    if (!res.ok) {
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
      committed = { hash: rootHash, generation: retry.generation };
    } else {
      committed = { hash: rootHash, generation: res.generation };
    }

    // Record exact doc hashes so subsequent tablet commits diff incrementally in O(changed)
    const nextRec = new Map<string, string>();
    for (const d of docsList) {
      nextRec.set(d.entryName, d.hash);
    }
    this.saveReconciledMap(uid, nextRec);

    return committed;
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
      // Fresh upload or binary replacement (load binary on-demand from disk if not in memory)
      fileMap.set(metaEntryName, metaEntry);
      const docBinary = doc.content ?? this.readDocBinaryFn?.(doc.id);

      if (doc.type === "notebook" && docBinary && isZipBuffer(docBinary)) {
        // Unpack .rmdoc / .zip notebook archive into native Sync 1.5 subfiles
        try {
          const zipEntries = readZipEntries(docBinary);
          let hasContentEntry = false;
          for (const [rawEntryName, entryBuf] of zipEntries.entries()) {
            const cleanName = rawEntryName.replace(/^\/+/, "");
            if (!cleanName || cleanName.includes("..")) continue;
            const lower = cleanName.toLowerCase();
            if (lower.endsWith(".metadata")) {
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
          docBinary ||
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

    const { docs: treeDocs } = this.loadUserHashDocs(uid);
    const missingFromTree = userDocs.filter((d) => !treeDocs.has(d.id));
    if (missingFromTree.length > 0) {
      return this.applyWebChanges(uid, {
        upserts: missingFromTree.map((doc) => ({ doc, includeBinary: true })),
      });
    }

    // Seed reconciled cache if empty so the very first tablet commit is O(changed)
    const recMap = this.loadReconciledMap(uid);
    if (recMap.size === 0 && treeDocs.size > 0) {
      const seeded = new Map<string, string>();
      for (const [docId, hdoc] of treeDocs.entries()) {
        if (allDocs.has(docId)) {
          seeded.set(docId, hdoc.hash);
        }
      }
      this.saveReconciledMap(uid, seeded);
    }
    return existingRoot;
  }

  /**
   * Incrementally reconciles a newly committed tablet Sync 1.5 root back into the
   * canonical `docs` Map + PersistentStore.
   *
   * CRITICAL: Matches upstream `HashTree.Mirror` — skips unchanged document hashes
   * in O(1), reads ONLY lightweight `.metadata` and `.content` JSON blobs for
   * changed documents, and NEVER reads/re-zips heavy binary payloads during root
   * commits. Full binaries are extracted lazily on demand when downloaded/previewed
   * in the Web UI.
   */
  reconcileTabletRootIntoDocs(
    uid: string,
    rootHash: string,
    docs: Map<string, DocRecord>,
    store: PersistentStore | null
  ): { changed: number; unchanged: number; removed: number; elapsedMs: number } {
    const startedAt = Date.now();
    const rootBlob = this.loadBlob(uid, rootHash);
    if (!rootBlob) {
      return { changed: 0, unchanged: 0, removed: 0, elapsedMs: Date.now() - startedAt };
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
      return { changed: 0, unchanged: 0, removed: 0, elapsedMs: Date.now() - startedAt };
    }

    const prevHashes = this.loadReconciledMap(uid);
    const nextHashes = new Map<string, string>();
    const seenDocIds = new Set<string>();
    let changed = 0;
    let unchanged = 0;
    let removed = 0;

    for (const rootEntry of rootEntries) {
      const docId = rootEntry.entryName.replace(/[^a-zA-Z0-9._-]+/g, "");
      if (!docId || docId === "." || docId === "..") continue;
      seenDocIds.add(docId);

      // Fast path: skip documents whose Merkle hash is unchanged since last reconciliation
      if (prevHashes.get(docId) === rootEntry.hash && docs.has(docId)) {
        nextHashes.set(docId, rootEntry.hash);
        unchanged += 1;
        continue;
      }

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
      let pdfEntry: SyncHashEntry | null = null;
      let epubEntry: SyncHashEntry | null = null;

      // Only read tiny .metadata and .content JSON blobs — NEVER load heavy .pdf/.epub/.rm payloads here
      for (const sub of subEntries) {
        const lower = sub.entryName.toLowerCase();
        if (lower.endsWith(".metadata") && !metaObj) {
          const subBlob = this.loadBlob(uid, sub.hash);
          if (subBlob) metaObj = parseJsonSafe(subBlob.data);
        } else if (lower.endsWith(".content") && !contentObj) {
          const subBlob = this.loadBlob(uid, sub.hash);
          if (subBlob) contentObj = parseJsonSafe(subBlob.data);
        } else if (lower.endsWith(".pdf") && !pdfEntry) {
          pdfEntry = sub;
        } else if (lower.endsWith(".epub") && !epubEntry) {
          epubEntry = sub;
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
      let displaySize = rootEntry.size;

      if (!isFolder) {
        const declaredType =
          typeof contentObj?.fileType === "string"
            ? contentObj.fileType.toLowerCase()
            : "";

        if (pdfEntry && (declaredType === "pdf" || !declaredType)) {
          docType = "pdf";
          displaySize = pdfEntry.size;
        } else if (epubEntry && (declaredType === "epub" || !declaredType)) {
          docType = "epub";
          displaySize = epubEntry.size;
        } else {
          docType =
            declaredType === "pdf"
              ? "pdf"
              : declaredType === "epub"
                ? "epub"
                : "notebook";
        }
      } else {
        displaySize = 0;
      }

      const rec: DocRecord = {
        id: docId,
        userId: uid,
        name,
        parentId,
        isFolder,
        type: docType,
        lastModified,
        size: displaySize,
        tags,
        // Binaries live canonically in Sync 1.5 blob store and are read on demand
        content: undefined,
      };

      docs.set(docId, rec);
      if (store) {
        store.saveDocMetadataOnly(rec);
      }
      nextHashes.set(docId, rootEntry.hash);
      changed += 1;
    }

    // Remove docs that were permanently deleted on the tablet
    for (const [docId, existing] of Array.from(docs.entries())) {
      if (existing.userId === uid && !seenDocIds.has(docId)) {
        docs.delete(docId);
        store?.deleteDocFiles(docId);
        removed += 1;
      }
    }

    this.saveReconciledMap(uid, nextHashes);
    if (store && (changed > 0 || removed > 0)) {
      store.saveDocsMeta(docs);
    }

    return { changed, unchanged, removed, elapsedMs: Date.now() - startedAt };
  }

  /**
   * Lazily extracts a document's binary payload directly from its Sync 1.5 blobs
   * on demand (for Web UI download, preview, or export) without holding all user
   * documents in RAM.
   */
  extractDocBinary(
    uid: string,
    docId: string,
    preferredMode: "native" | "rmdoc" | "pdf" = "native"
  ): Buffer | null {
    const root = this.getRoot(uid);
    if (!root) return null;
    const rootBlob = this.loadBlob(uid, root.hash);
    if (!rootBlob) return null;

    let rootEntries: SyncHashEntry[];
    try {
      rootEntries = parseSyncIndex(rootBlob.data).entries;
    } catch {
      return null;
    }

    const docRootEntry = rootEntries.find((e) => e.entryName === docId);
    if (!docRootEntry) return null;

    const docIndexBlob = this.loadBlob(uid, docRootEntry.hash);
    if (!docIndexBlob) return null;

    let subEntries: SyncHashEntry[];
    try {
      subEntries = parseSyncIndex(docIndexBlob.data).entries;
    } catch {
      return null;
    }

    if (preferredMode === "rmdoc") {
      const zipFiles: Array<{ name: string; data: Buffer }> = [];
      for (const sub of subEntries) {
        const b = this.loadBlob(uid, sub.hash);
        if (b) zipFiles.push({ name: sub.entryName, data: b.data });
      }
      return zipFiles.length > 0 ? buildZipBuffer(zipFiles) : null;
    }

    const pdfSub = subEntries.find((s) => s.entryName.toLowerCase().endsWith(".pdf"));
    if (preferredMode === "pdf") {
      if (!pdfSub) return null;
      return this.loadBlob(uid, pdfSub.hash)?.data ?? null;
    }

    if (pdfSub) {
      const b = this.loadBlob(uid, pdfSub.hash);
      if (b) return b.data;
    }
    const epubSub = subEntries.find((s) => s.entryName.toLowerCase().endsWith(".epub"));
    if (epubSub) {
      const b = this.loadBlob(uid, epubSub.hash);
      if (b) return b.data;
    }

    // Notebook: package all subfiles into an .rmdoc archive on demand
    const zipFiles: Array<{ name: string; data: Buffer }> = [];
    for (const sub of subEntries) {
      const b = this.loadBlob(uid, sub.hash);
      if (b) zipFiles.push({ name: sub.entryName, data: b.data });
    }
    return zipFiles.length > 0 ? buildZipBuffer(zipFiles) : null;
  }

  /**
   * Exports a document directly from its raw Sync 1.5 blobs as an `.rmdoc` zip
   * archive (preserving all `.rm` strokes, `.pagedata`, `.content`, `.metadata`, etc.).
   */
  exportDocAsRmDoc(uid: string, docId: string): Buffer | null {
    return this.extractDocBinary(uid, docId, "rmdoc");
  }
}
