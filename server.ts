import express, { Request, Response, NextFunction } from "express";
import cookieParser from "cookie-parser";
import multer from "multer";
import jwt from "jsonwebtoken";
import crypto from "crypto";
import path from "path";
import fs from "fs";
import net from "net";
import dns from "dns/promises";
import bcrypt from "bcryptjs";
import { fileURLToPath, pathToFileURL } from "url";
import {
  initPersistentStore,
  normalizeTags,
  toRemarkableMetadata,
  type PersistentStore,
} from "./server/storage";
import { runLegacyImport } from "./server/legacyImporter";
import { buildZipBuffer, readZipEntries } from "./server/zip";
import {
  buildConfiguredExtensionZip,
  type PreconfiguredExtensionSettings,
} from "./server/extensionBundle";
import {
  Sync15Engine,
  computeCrc32cBase64,
  sanitizeBlobId,
  signBlobUrlParams,
  verifyBlobUrlParams,
  type StreamableBlob,
} from "./server/sync15";
import type {
  DocRecord,
  IntegrationRecord,
  LegacyImportSummary,
  PairedDeviceRecord,
  PairingCodeRecord,
  PasscodeResetRecord,
  PersistedServerConfig,
  UserRecord,
} from "./server/types";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const HOST = "0.0.0.0";
const COOKIE_NAME = ".Authrmfakecloud";
const WEB_USAGE = "web";
const JWT_ISSUER = "rmFake WEB";
const RM_WEBAPP_ISSUER = "rM WebApp";
const RM_API_AUDIENCE = "api";
const RM_TOKEN_VERSION = 10;
const PAIRING_CODE_ALPHABET = "abcdefghijklmnopqrstuvwxyz";
const ADMIN_ROLE = "Admin";
const PAIRING_CODE_TTL_MS = 10 * 60 * 1000;
const MAX_FOLDER_DEPTH = 20;
const MAX_NAME_LENGTH = 180;
const ALLOWED_EXTENSIONS = new Set([".pdf", ".epub", ".rmdoc", ".zip"]);
const ALLOWED_PROVIDERS = new Set(["webdav", "ftp", "dropbox", "webhook", "ics"]);

function generatePairingCode(): string {
  let out = "";
  for (let i = 0; i < 8; i += 1) {
    out += PAIRING_CODE_ALPHABET[crypto.randomInt(PAIRING_CODE_ALPHABET.length)];
  }
  return out;
}

function resolveJwtSecret(dataDir?: string): string {
  const configured = (process.env.JWT_SECRET_KEY || "").trim();
  if (process.env.NODE_ENV === "production") {
    if (configured.length < 32) {
      throw new Error(
        "JWT_SECRET_KEY environment variable must be set to at least 32 characters in production."
      );
    }
    return configured;
  }
  if (configured.length >= 32) {
    return configured;
  }
  if (dataDir) {
    const keyPath = path.join(dataDir, "state", "jwt.key");
    try {
      if (fs.existsSync(keyPath)) {
        const saved = fs.readFileSync(keyPath, "utf8").trim();
        if (saved.length >= 32) {
          return saved;
        }
      }
      const generated = crypto.randomBytes(32).toString("hex");
      fs.mkdirSync(path.dirname(keyPath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(keyPath, `${generated}\n`, { mode: 0o600 });
      return generated;
    } catch {
      // fall through to ephemeral key if state dir is unavailable
    }
  }
  return crypto.randomBytes(32).toString("hex");
}

function parseTrustedProxy(): boolean | string[] {
  const raw = (process.env.TRUSTED_PROXY_RANGES || "loopback,linklocal,uniquelocal").trim();
  if (!raw || raw.toLowerCase() === "false" || raw === "0") {
    return false;
  }
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

// Minimal valid PDF generator so pre-seeded sample documents render cleanly in react-pdf
function createSamplePdf(title: string, bodyLines: string[]): Buffer {
  const escapePdfText = (s: string) =>
    s.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");

  const lines = [
    "BT",
    "/F1 20 Tf",
    "72 720 Td",
    `(${escapePdfText(title)}) Tj`,
    "/F1 12 Tf",
    "0 -32 Td",
  ];
  for (const line of bodyLines) {
    lines.push(`(${escapePdfText(line)}) Tj`);
    lines.push("0 -18 Td");
  }
  lines.push("ET");
  const streamContent = lines.join("\n");

  const objects: string[] = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n",
    `4 0 obj\n<< /Length ${Buffer.byteLength(streamContent, "utf8")} >>\nstream\n${streamContent}\nendstream\nendobj\n`,
    "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
  ];

  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, "utf8"));
    pdf += obj;
  }
  const xrefStart = Buffer.byteLength(pdf, "utf8");
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += "0000000000 65535 f \n";
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(pdf, "utf8");
}

interface WebClaims {
  UserID: string;
  BrowserID: string;
  Email: string;
  scopes?: string;
  Roles: string[];
  aud?: string | string[];
  iss?: string;
}

interface UpstreamDeviceClaims {
  "auth0-userid"?: string;
  "device-desc"?: string;
  "device-id"?: string;
  scopes?: string;
  // Legacy compatibility fields
  UserID?: string;
  deviceID?: string;
  DeviceID?: string;
  deviceDesc?: string;
  tokenType?: string;
  aud?: string | string[];
  iss?: string;
}

interface UpstreamUserClaims {
  "auth0-profile"?: {
    UserID?: string;
    Email?: string;
    Name?: string;
    [key: string]: unknown;
  };
  "device-desc"?: string;
  "device-id"?: string;
  scopes?: string;
  version?: number;
  level?: string;
  tectonic?: string;
  iss?: string;
  sub?: string;
  aud?: string | string[];
}

interface AuthedRequest extends Request {
  userClaims?: WebClaims;
  currentUser?: UserRecord;
  authSource?: "bearer" | "cookie" | "header" | "basic";
  deviceId?: string;
}

function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${derived}`;
}

function verifyPassword(password: string, stored: string): boolean {
  if (!stored || typeof stored !== "string") return false;
  if (
    stored.startsWith("$2a$") ||
    stored.startsWith("$2b$") ||
    stored.startsWith("$2y$") ||
    stored.startsWith("$2x$")
  ) {
    try {
      const compatHash =
        stored.startsWith("$2y$") || stored.startsWith("$2x$")
          ? `$2a$${stored.slice(4)}`
          : stored;
      return bcrypt.compareSync(password, compatHash);
    } catch {
      return false;
    }
  }
  const [salt, keyHex] = stored.split(":");
  if (!salt || !keyHex) return false;
  const keyBuf = Buffer.from(keyHex, "hex");
  const derived = crypto.scryptSync(password, salt, 64);
  if (keyBuf.length !== derived.length) return false;
  return crypto.timingSafeEqual(keyBuf, derived);
}

function sanitizeUid(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9.@_-]+/g, "").slice(0, 64);
}

function validatePasswordPolicy(password: string, minLength = 8): string | null {
  if (password.length < minLength) {
    return `Password must be at least ${minLength} characters long.`;
  }
  if (password.length > 128) {
    return "Password must be 128 characters or fewer.";
  }
  return null;
}

function validateEmailFormat(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function validateSafeEntryName(rawName: string, label = "Name"): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof rawName !== "string") {
    return { ok: false, error: `${label} is required.` };
  }
  if (/[\0\x00-\x1f\x7f]/.test(rawName)) {
    return { ok: false, error: `${label} contains invalid characters.` };
  }
  if (rawName.includes("/") || rawName.includes("\\")) {
    return { ok: false, error: `${label} cannot contain path separators.` };
  }
  const trimmed = rawName.trim();
  if (!trimmed) {
    return { ok: false, error: `${label} is required.` };
  }
  if (trimmed === "." || trimmed === ".." || trimmed.includes("..")) {
    return { ok: false, error: `${label} cannot contain relative path segments.` };
  }
  if (trimmed.length > MAX_NAME_LENGTH) {
    return { ok: false, error: `${label} must be ${MAX_NAME_LENGTH} characters or fewer.` };
  }
  return { ok: true, value: trimmed };
}

function validateUploadMagicBytes(ext: string, buf: Buffer): boolean {
  if (!buf || buf.length < 4) return false;
  if (ext === ".pdf") {
    return buf.subarray(0, 5).toString("ascii") === "%PDF-";
  }
  if (ext === ".epub" || ext === ".rmdoc" || ext === ".zip") {
    const b0 = buf[0];
    const b1 = buf[1];
    const b2 = buf[2];
    const b3 = buf[3];
    return (
      b0 === 0x50 &&
      b1 === 0x4b &&
      ((b2 === 0x03 && b3 === 0x04) ||
        (b2 === 0x05 && b3 === 0x06) ||
        (b2 === 0x07 && b3 === 0x08))
    );
  }
  return false;
}

function sanitizeDownloadFilename(name: string, ext: string): { ascii: string; utf8: string } {
  const safeBase = name
    .replace(/[\r\n\0"\\/:*?<>|]+/g, "_")
    .replace(/\.+/g, ".")
    .trim()
    .slice(0, 120) || "document";
  const asciiBase = safeBase.replace(/[^\x20-\x7e]/g, "_") || "document";
  return {
    ascii: `${asciiBase}.${ext}`,
    utf8: encodeURIComponent(`${safeBase}.${ext}`),
  };
}

function sanitizeZipSegment(raw: string, fallback = "item"): string {
  const cleaned = raw
    .replace(/[\0\x00-\x1f\x7f"\\/:*?<>|]+/g, "_")
    .trim()
    .slice(0, 120);
  if (!cleaned || cleaned === "." || cleaned === "..") {
    return fallback;
  }
  return cleaned;
}

function dedupeZipPath(rawPath: string, usedLower: Set<string>): string {
  const clean = rawPath.replace(/^\/+/, "");
  if (!usedLower.has(clean.toLowerCase())) {
    usedLower.add(clean.toLowerCase());
    return clean;
  }
  const dir = path.posix.dirname(clean);
  const base = path.posix.basename(clean);
  const dotIdx = base.lastIndexOf(".");
  const stem = dotIdx > 0 ? base.slice(0, dotIdx) : base;
  const ext = dotIdx > 0 ? base.slice(dotIdx) : "";
  for (let i = 1; i < 10000; i += 1) {
    const candidateName = `${stem} (${i})${ext}`;
    const candidatePath = dir === "." ? candidateName : `${dir}/${candidateName}`;
    if (!usedLower.has(candidatePath.toLowerCase())) {
      usedLower.add(candidatePath.toLowerCase());
      return candidatePath;
    }
  }
  const fallbackName = `${stem}-${crypto.randomUUID().slice(0, 8)}${ext}`;
  const fallbackPath = dir === "." ? fallbackName : `${dir}/${fallbackName}`;
  usedLower.add(fallbackPath.toLowerCase());
  return fallbackPath;
}

function validateRelativeUploadPath(
  rawPath: string,
  options: { isFolderOnly?: boolean } = {}
): { ok: true; folderSegments: string[]; fileName: string } | { ok: false; error: string } {
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    return { ok: false, error: "Relative path is required." };
  }
  if (/[\0\x00-\x1f\x7f]/.test(rawPath) || rawPath.includes("\\")) {
    return { ok: false, error: "Path contains invalid characters or backslashes." };
  }
  if (rawPath.startsWith("/")) {
    return { ok: false, error: "Absolute paths are not permitted." };
  }
  const rawSegments = rawPath.split("/").filter((s) => s.length > 0);
  if (rawSegments.length === 0) {
    return { ok: false, error: "Relative path cannot be empty." };
  }
  for (const seg of rawSegments) {
    if (seg === "." || seg === ".." || seg.includes("..")) {
      return { ok: false, error: "Path traversal segments are not permitted." };
    }
  }
  if (options.isFolderOnly) {
    if (rawSegments.length > MAX_FOLDER_DEPTH) {
      return { ok: false, error: `Folder nesting exceeds maximum depth of ${MAX_FOLDER_DEPTH}.` };
    }
    const cleanFolders: string[] = [];
    for (const seg of rawSegments) {
      const check = validateSafeEntryName(seg, "Folder name");
      if (!check.ok) return { ok: false, error: check.error };
      cleanFolders.push(check.value);
    }
    return { ok: true, folderSegments: cleanFolders, fileName: "" };
  }

  const folderRaw = rawSegments.slice(0, -1);
  const fileNameRaw = rawSegments[rawSegments.length - 1];
  if (folderRaw.length > MAX_FOLDER_DEPTH) {
    return { ok: false, error: `Folder nesting exceeds maximum depth of ${MAX_FOLDER_DEPTH}.` };
  }
  const cleanFolders: string[] = [];
  for (const seg of folderRaw) {
    const check = validateSafeEntryName(seg, "Folder name");
    if (!check.ok) return { ok: false, error: check.error };
    cleanFolders.push(check.value);
  }
  return { ok: true, folderSegments: cleanFolders, fileName: fileNameRaw.trim() };
}

function resolvePdfExportBuffer(
  doc: DocRecord,
  loadBinary: (doc: DocRecord, mode?: "native" | "rmdoc" | "pdf") => Buffer | undefined
): {
  ok: boolean;
  buffer?: Buffer;
  warning?: string;
  reason?: string;
} {
  if (doc.type === "pdf") {
    const buf =
      loadBinary(doc, "pdf") ||
      createSamplePdf(doc.name, [
        `Document ID: ${doc.id}`,
        `Type: ${doc.type || "document"}`,
      ]);
    return { ok: true, buffer: buf };
  }
  if (doc.type === "epub") {
    return {
      ok: false,
      reason: `EPUB "${doc.name}" cannot be converted to PDF. Choose "All as they are" to download the .epub file.`,
    };
  }
  if (doc.type === "notebook") {
    const rawContent = loadBinary(doc, "rmdoc") || loadBinary(doc, "native");
    if (rawContent && rawContent.length >= 22) {
      try {
        const entries = readZipEntries(rawContent);
        let pdfEntryBuf: Buffer | null = null;
        let hasRmPages = false;
        for (const [entryName, entryBuf] of entries.entries()) {
          const lower = entryName.toLowerCase();
          if (lower.endsWith(".rm")) {
            hasRmPages = true;
          }
          if (
            lower.endsWith(".pdf") &&
            entryBuf.length >= 5 &&
            entryBuf.subarray(0, 5).toString("ascii") === "%PDF-"
          ) {
            pdfEntryBuf = entryBuf;
          }
        }
        if (pdfEntryBuf) {
          return {
            ok: true,
            buffer: pdfEntryBuf,
            warning: hasRmPages
              ? `"${doc.name}" exported its underlying PDF (handwritten .rm annotations require "All as they are").`
              : undefined,
          };
        }
      } catch {
        // corrupt archive
      }
    }
    return {
      ok: false,
      reason: `Handwritten notebook "${doc.name}" cannot be converted to PDF. Choose "All as they are" to download the .rmdoc file.`,
    };
  }
  return {
    ok: false,
    reason: `"${doc.name}" (${doc.type || "unknown"}) cannot be converted to PDF.`,
  };
}

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && parts[2] === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && parts[2] === 2) return true; // TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function isBlockedIp(rawIp: string): boolean {
  const ip = rawIp.replace(/^\[|\]$/g, "").split("%")[0].toLowerCase();
  const ipType = net.isIP(ip);
  if (ipType === 4) {
    return isBlockedIpv4(ip);
  }
  if (ipType === 6) {
    if (ip === "::" || ip === "::1") return true;
    if (ip.startsWith("::ffff:")) {
      const mapped = ip.slice(7);
      if (net.isIP(mapped) === 4) {
        return isBlockedIpv4(mapped);
      }
      return true;
    }
    if (ip.startsWith("fc") || ip.startsWith("fd")) return true; // ULA fc00::/7
    if (ip.startsWith("fe8") || ip.startsWith("fe9") || ip.startsWith("fea") || ip.startsWith("feb")) {
      return true; // link-local fe80::/10
    }
    if (ip.startsWith("ff")) return true; // multicast
    return false;
  }
  return true;
}

async function validateOutboundUrl(
  rawUrl: string,
  allowedProtocols: string[]
): Promise<{ ok: true } | { ok: false; error: string }> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: "Invalid integration URL." };
  }

  if (!allowedProtocols.includes(parsed.protocol)) {
    return {
      ok: false,
      error: `URL protocol must be one of: ${allowedProtocols.join(", ")}`,
    };
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    !hostname ||
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    hostname.endsWith(".localdomain")
  ) {
    return { ok: false, error: "Private or local network hosts are not allowed." };
  }

  if (net.isIP(hostname) !== 0) {
    if (isBlockedIp(hostname)) {
      return { ok: false, error: "Private, loopback, or link-local IP addresses are not allowed." };
    }
    return { ok: true };
  }

  try {
    const resolved = await dns.lookup(hostname, { all: true });
    for (const entry of resolved) {
      if (isBlockedIp(entry.address)) {
        return {
          ok: false,
          error: "Destination host resolves to a restricted network address.",
        };
      }
    }
  } catch {
    // Allow unresolvable external hostnames in offline environments; IP literals & local aliases are already blocked above
  }

  return { ok: true };
}

function toPublicIntegration(i: IntegrationRecord) {
  return {
    ID: i.ID,
    Provider: i.Provider,
    Name: i.Name,
    Username: i.Username,
    hasPassword: Boolean(i.Password),
    Address: i.Address,
    ActiveTransfers: i.ActiveTransfers,
    Insecure: i.Insecure,
    hasAccesstoken: Boolean(i.Accesstoken),
    Path: i.Path,
    Endpoint: i.Endpoint,
  };
}

function getRequestHost(req: Request): string {
  const fwdHost = req.headers["x-forwarded-host"];
  const raw = Array.isArray(fwdHost) ? fwdHost[0] : fwdHost || req.get("host") || "";
  return String(raw).split(",")[0].trim().toLowerCase();
}

function resolveCloudHost(req: Request): { cloudHost: string; storageUrl: string } {
  const envStorage = (process.env.STORAGE_URL || "").trim();
  if (envStorage) {
    try {
      const parsed = new URL(envStorage);
      if ((parsed.protocol === "https:" || parsed.protocol === "http:") && parsed.host) {
        const cleanHost = parsed.host.replace(/:443$/, "");
        return {
          cloudHost: cleanHost,
          storageUrl: `${parsed.protocol}//${cleanHost}`,
        };
      }
    } catch {
      // fall through to request host
    }
  }
  const reqHost = getRequestHost(req).replace(/:443$/, "");
  const cloudHost = reqHost || "local.appspot.com";
  return {
    cloudHost,
    storageUrl: `https://${cloudHost}`,
  };
}

function parseHostFromOrigin(originOrReferer: string): string | null {
  try {
    return new URL(originOrReferer).host.toLowerCase();
  } catch {
    return null;
  }
}

export interface ServerOptions {
  jwtSecret?: string;
  openRegistration?: boolean;
  seedEnvAdmin?: { user: string; pass: string } | null;
  enableCspEnforce?: boolean;
  enableXFrameOptions?: boolean;
  allowedOrigins?: string[];
  allowedExtensionIds?: string[];
  rateLimitMax?: number;
  authHeaderName?: string;
  dataDir?: string | null;
  legacyDataDir?: string;
  legacyConfigPath?: string;
  legacyImportEnabled?: boolean;
}

export function createApp(options: ServerOptions = {}) {
  const ENABLE_CSP_ENFORCE =
    options.enableCspEnforce ?? process.env.ENABLE_CSP_ENFORCE === "true";
  const ENABLE_X_FRAME_OPTIONS =
    options.enableXFrameOptions ?? process.env.ENABLE_X_FRAME_OPTIONS === "true";
  const RATE_LIMIT_MAX = options.rateLimitMax ?? 20;
  const RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;

  const extraAllowedOrigins = new Set<string>(
    (
      options.allowedOrigins ||
      (process.env.CORS_ALLOWED_ORIGINS || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    ).map((o) => o.toLowerCase())
  );

  for (const extId of options.allowedExtensionIds ||
    (process.env.ALLOWED_EXTENSION_IDS || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)) {
    extraAllowedOrigins.add(`chrome-extension://${extId.toLowerCase()}`);
  }

  // Per-instance state (backed by PersistentStore when dataDir is configured)
  const users = new Map<string, UserRecord>();
  const docs = new Map<string, DocRecord>();
  const pairingCodes = new Map<string, PairingCodeRecord>();
  const passcodeResets = new Map<string, PasscodeResetRecord>();
  const rateLimitBuckets = new Map<string, number[]>();

  const rawEnvDataDir = (process.env.DATA_DIR ?? process.env.DATADIR ?? "").trim();
  const configuredDataDir =
    options.dataDir === null
      ? ""
      : options.dataDir !== undefined
        ? options.dataDir.trim()
          ? path.resolve(options.dataDir.trim())
          : ""
        : rawEnvDataDir
          ? path.resolve(rawEnvDataDir)
          : "";

  let store: PersistentStore | null = null;
  let persistedConfig: PersistedServerConfig = {};
  let legacyImportSummary: LegacyImportSummary | null = null;
  let sync15!: Sync15Engine;

  const importEnabled =
    options.legacyImportEnabled ??
    process.env.LEGACY_IMPORT_ENABLED !== "false";

  function runPendingLegacyImport(): LegacyImportSummary | undefined {
    if (!store) return undefined;
    const summary = runLegacyImport({
      store,
      users,
      docs,
      config: persistedConfig,
      legacyDataDir: options.legacyDataDir ?? process.env.LEGACY_DATA_DIR,
      legacyConfigPath:
        options.legacyConfigPath ?? process.env.LEGACY_CONFIG_PATH,
      enabled: importEnabled,
      sanitizeUid,
      hashPassword,
    });
    if (sync15) {
      for (const u of users.values()) {
        sync15.ensureUserSyncedFromDocs(u.id, docs);
      }
    }
    return summary;
  }

  if (configuredDataDir.trim()) {
    store = initPersistentStore(configuredDataDir.trim());
    persistedConfig = store.loadAll({
      users,
      docs,
      pairingCodes,
      passcodeResets,
    });
    legacyImportSummary = runPendingLegacyImport() ?? null;
  }

  sync15 = new Sync15Engine({
    dataDir: store ? store.dataDir : null,
    schemaVersion: process.env.HASH_SCHEMA_VERSION === "4" ? "4" : "3",
    createFallbackPdf: createSamplePdf,
    readDocBinary: (docId) => store?.readDocBinary(docId),
  });
  for (const u of users.values()) {
    sync15.ensureUserSyncedFromDocs(u.id, docs);
  }

  const JWT_SECRET =
    options.jwtSecret || resolveJwtSecret(store ? configuredDataDir.trim() : "");

  const AUTH_HEADER_NAME = (
    options.authHeaderName ||
    process.env.RMFC_AUTH_HEADER_NAME ||
    persistedConfig.authHeaderName ||
    "X-Session-Token"
  )
    .trim()
    .toLowerCase();

  const envRegistrationFlag =
    process.env.ALLOW_REGISTRATION ?? process.env.OPEN_REGISTRATION;
  const OPEN_REGISTRATION =
    options.openRegistration ??
    (envRegistrationFlag !== undefined
      ? envRegistrationFlag === "true"
      : Boolean(persistedConfig.allowRegistration));

  function persistUsers() {
    store?.saveUsers(users);
  }

  function persistDocsMeta() {
    store?.saveDocsMeta(docs);
  }

  function resolveDocBinary(
    doc: DocRecord,
    preferredMode: "native" | "rmdoc" | "pdf" = "native"
  ): Buffer | undefined {
    if (preferredMode === "rmdoc") {
      const fromSync = sync15.extractDocBinary(doc.userId, doc.id, "rmdoc");
      if (fromSync) return fromSync;
      if (doc.content) return doc.content;
      return store?.readDocBinary(doc.id);
    }
    if (doc.content) return doc.content;
    const fromSync = sync15.extractDocBinary(doc.userId, doc.id, preferredMode);
    if (fromSync) return fromSync;
    return store?.readDocBinary(doc.id);
  }

  function persistDoc(doc: DocRecord, includeBinary = false) {
    if (store) {
      if (includeBinary) {
        store.saveDocBinaryAndMeta(doc);
      } else {
        store.saveDocMetadataOnly(doc);
      }
      store.saveDocsMeta(docs);
    }
    try {
      sync15.applyWebChanges(doc.userId, {
        upserts: [{ doc, includeBinary }],
      });
    } catch (err) {
      console.warn(
        `[sync15] Failed to update hash tree for doc ${doc.id}: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
    if (store) {
      doc.content = undefined;
    }
  }

  function removeDocFiles(docId: string) {
    store?.deleteDocFiles(docId);
  }

  function persistPairingCodes() {
    store?.savePairingCodes(pairingCodes);
  }

  function persistPasscodeResets() {
    store?.savePasscodeResets(passcodeResets);
  }

  function seedUserDocuments(userId: string) {
    const existing = Array.from(docs.values()).some((d) => d.userId === userId);
    if (existing) return;

    const folderId = crypto.randomUUID();
    const now = new Date().toISOString();

    const folderRec: DocRecord = {
      id: folderId,
      userId,
      name: "Quick Start",
      parentId: "",
      isFolder: true,
      type: "",
      lastModified: now,
      size: 0,
      tags: [],
    };
    docs.set(folderId, folderRec);
    store?.saveDocMetadataOnly(folderRec);

    const welcomePdf = createSamplePdf("Welcome to rmfakecloud", [
      "Your self-hosted reMarkable Cloud instance is running.",
      "",
      "Features available in the web console:",
      "- Documents: Browse folders, upload PDF/EPUB/rmdoc files, preview & download.",
      "- Connect: Generate one-time pairing codes for your reMarkable tablet.",
      "- Integrations: Manage WebDAV, FTP, Dropbox, Webhook, and ICS Calendar links.",
      "- Screen Share: Connect to live tablet screen share sessions.",
      "- Admin & Profile: Manage users and account passwords.",
    ]);

    const welcomeId = crypto.randomUUID();
    const welcomeRec: DocRecord = {
      id: welcomeId,
      userId,
      name: "Welcome Guide",
      parentId: folderId,
      isFolder: false,
      type: "pdf",
      lastModified: now,
      size: welcomePdf.length,
      tags: ["Getting Started"],
      content: welcomePdf,
    };
    docs.set(welcomeId, welcomeRec);
    store?.saveDocBinaryAndMeta(welcomeRec);

    const notesPdf = createSamplePdf("Scratchpad Notes", [
      "Sample PDF document stored in your rmfakecloud root folder.",
      "Drag and drop new PDF, EPUB, or .rmdoc files into any folder to upload.",
    ]);

    const notesId = crypto.randomUUID();
    const notesRec: DocRecord = {
      id: notesId,
      userId,
      name: "Scratchpad Notes",
      parentId: "",
      isFolder: false,
      type: "pdf",
      lastModified: now,
      size: notesPdf.length,
      tags: ["Notes"],
      content: notesPdf,
    };
    docs.set(notesId, notesRec);
    store?.saveDocBinaryAndMeta(notesRec);
    store?.saveDocsMeta(docs);

    try {
      sync15.applyWebChanges(userId, {
        upserts: [
          { doc: folderRec, includeBinary: false },
          { doc: welcomeRec, includeBinary: true },
          { doc: notesRec, includeBinary: true },
        ],
      });
    } catch (err) {
      console.warn(
        `[sync15] Failed to seed Sync 1.5 hash tree for user=${userId}: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
    if (store) {
      welcomeRec.content = undefined;
      notesRec.content = undefined;
    }
  }

  const envUser =
    options.seedEnvAdmin !== undefined
      ? options.seedEnvAdmin?.user
      : process.env.USER;
  const envPass =
    options.seedEnvAdmin !== undefined
      ? options.seedEnvAdmin?.pass
      : process.env.PASS;
  const hasEnvAdmin = Boolean(envUser && envPass);

  if (envUser && envPass) {
    const uid = sanitizeUid(envUser.trim());
    if (uid && !users.has(uid)) {
      users.set(uid, {
        id: uid,
        email: uid,
        name: uid,
        passwordHash: hashPassword(envPass),
        isAdmin: true,
        sync15: true,
        createdAt: new Date().toISOString(),
        integrations: [],
        devices: [],
      });
      persistUsers();
      const postSeedImport = runPendingLegacyImport();
      if (postSeedImport && postSeedImport.imported > 0) {
        legacyImportSummary = postSeedImport;
      }
      seedUserDocuments(uid);
    }
  }

  function buildDocumentTree(userId: string, rawTagFilter?: string) {
    const userDocs = Array.from(docs.values()).filter((d) => d.userId === userId);
    const normalizedFilter = (rawTagFilter || "").trim().toLowerCase();

    userDocs.sort((a, b) => {
      if (a.isFolder !== b.isFolder) return a.isFolder ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    const folderMap = new Map<string, any>();
    for (const d of userDocs) {
      if (d.isFolder) {
        folderMap.set(d.id, {
          id: d.id,
          name: d.name,
          children: [],
          lastModified: d.lastModified,
          isFolder: true,
          tags: normalizeTags(d.tags),
        });
      }
    }

    const Entries: any[] = [];
    const Trash: any[] = [];

    for (const d of userDocs) {
      const tags = normalizeTags(d.tags);
      if (
        normalizedFilter &&
        !d.isFolder &&
        !tags.some((t) => t.toLowerCase() === normalizedFilter)
      ) {
        continue;
      }

      const entry = d.isFolder
        ? folderMap.get(d.id)
        : {
            id: d.id,
            name: d.name,
            type: d.type || "pdf",
            lastModified: d.lastModified,
            size: d.size,
            tags,
          };

      if (d.parentId === "trash") {
        Trash.push(entry);
      } else if (!d.parentId || d.parentId === "root") {
        Entries.push(entry);
      } else if (folderMap.has(d.parentId)) {
        folderMap.get(d.parentId).children.push(entry);
      } else {
        Entries.push(entry);
      }
    }

    if (normalizedFilter) {
      const pruneEmptyFolders = (items: any[]): any[] =>
        items
          .map((item) => {
            if (!item.isFolder) return item;
            const filteredChildren = pruneEmptyFolders(item.children || []);
            const folderMatches = (item.tags || []).some(
              (t: string) => t.toLowerCase() === normalizedFilter
            );
            if (filteredChildren.length === 0 && !folderMatches) {
              return null;
            }
            return { ...item, children: filteredChildren };
          })
          .filter(Boolean);

      return {
        Entries: pruneEmptyFolders(Entries),
        Trash: pruneEmptyFolders(Trash),
      };
    }

    return { Entries, Trash };
  }

  function isFolderDescendant(userId: string, candidateId: string, ancestorId: string): boolean {
    let curr = candidateId;
    const seen = new Set<string>();
    while (curr && !seen.has(curr)) {
      if (curr === ancestorId) return true;
      seen.add(curr);
      const node = docs.get(curr);
      if (!node || node.userId !== userId) break;
      curr = node.parentId;
    }
    return false;
  }

  function resolveOrCreateFolderPath(
    userId: string,
    rawTarget: string,
    createMissing: boolean
  ): { parentId: string; notFound?: string; invalid?: string } {
    if (/[\0\x00-\x1f\x7f]/.test(rawTarget) || rawTarget.includes("\\")) {
      return { parentId: "", invalid: "Invalid folder path." };
    }

    const trimmed = rawTarget.trim().replace(/^\/+|\/+$/g, "");
    if (!trimmed || trimmed === "root" || trimmed.toLowerCase() === "my files") {
      return { parentId: "" };
    }
    if (trimmed === "trash") {
      return { parentId: "trash" };
    }

    const directFolder = docs.get(trimmed);
    if (directFolder && directFolder.userId === userId && directFolder.isFolder) {
      return { parentId: directFolder.id };
    }

    const normalized = path.posix.normalize(trimmed);
    if (
      normalized.startsWith("..") ||
      normalized.startsWith("/") ||
      normalized === "."
    ) {
      return { parentId: "", invalid: "Path traversal is not permitted." };
    }

    const segments = normalized
      .split("/")
      .map((s) => s.trim())
      .filter(Boolean);

    if (segments.length > MAX_FOLDER_DEPTH) {
      return { parentId: "", invalid: "Folder nesting exceeds maximum depth." };
    }

    for (const seg of segments) {
      const check = validateSafeEntryName(seg, "Folder segment");
      if (!check.ok) {
        return { parentId: "", invalid: check.error };
      }
    }

    let currentParentId = "";
    for (const seg of segments) {
      const match = Array.from(docs.values()).find(
        (d) =>
          d.userId === userId &&
          d.isFolder &&
          d.parentId === currentParentId &&
          d.name.toLowerCase() === seg.toLowerCase()
      );
      if (match) {
        currentParentId = match.id;
      } else if (createMissing) {
        const folderId = crypto.randomUUID();
        const folderRec: DocRecord = {
          id: folderId,
          userId,
          name: seg,
          parentId: currentParentId,
          isFolder: true,
          type: "",
          lastModified: new Date().toISOString(),
          size: 0,
          tags: [],
        };
        docs.set(folderId, folderRec);
        persistDoc(folderRec, false);
        currentParentId = folderId;
      } else {
        return { parentId: "", notFound: trimmed };
      }
    }

    return { parentId: currentParentId };
  }

  function checkRateLimit(req: Request, res: Response, scope: string): boolean {
    const key = `${scope}:${req.ip || "unknown"}`;
    const now = Date.now();
    const recent = (rateLimitBuckets.get(key) || []).filter(
      (ts) => now - ts < RATE_LIMIT_WINDOW_MS
    );
    if (recent.length >= RATE_LIMIT_MAX) {
      const retrySecs = Math.ceil((RATE_LIMIT_WINDOW_MS - (now - recent[0])) / 1000);
      res.setHeader("Retry-After", String(Math.max(1, retrySecs)));
      res.status(429).json({ error: "Too many requests. Please try again later." });
      return false;
    }
    recent.push(now);
    rateLimitBuckets.set(key, recent);
    return true;
  }

  function isAllowedOrigin(req: Request, origin: string): boolean {
    const normalized = origin.toLowerCase();
    if (extraAllowedOrigins.has(normalized)) return true;
    const reqHost = getRequestHost(req);
    const originHost = parseHostFromOrigin(origin);
    return Boolean(reqHost && originHost && originHost === reqHost);
  }

  function getAuthCredential(req: Request):
    | { kind: "jwt"; token: string; source: "bearer" | "cookie" | "header" }
    | { kind: "basic"; username: string; password: string }
    | null {
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.toLowerCase().startsWith("bearer ")) {
      const token = authHeader.slice(7).trim();
      if (token) return { kind: "jwt", token, source: "bearer" };
    }
    if (authHeader && authHeader.toLowerCase().startsWith("basic ")) {
      const encoded = authHeader.slice(6).trim();
      if (encoded) {
        try {
          const decoded = Buffer.from(encoded, "base64").toString("utf8");
          const sepIdx = decoded.indexOf(":");
          if (sepIdx > 0) {
            return {
              kind: "basic",
              username: decoded.slice(0, sepIdx).trim(),
              password: decoded.slice(sepIdx + 1),
            };
          }
        } catch {
          return null;
        }
      }
      return null;
    }

    const customHeaderVal = req.headers[AUTH_HEADER_NAME];
    const headerToken = Array.isArray(customHeaderVal)
      ? customHeaderVal[0]?.trim()
      : typeof customHeaderVal === "string"
        ? customHeaderVal.trim()
        : "";
    if (headerToken) {
      return { kind: "jwt", token: headerToken, source: "header" };
    }

    const cookieToken = req.cookies?.[COOKIE_NAME];
    if (cookieToken && typeof cookieToken === "string") {
      return { kind: "jwt", token: cookieToken, source: "cookie" };
    }
    return null;
  }

  function authMiddleware(req: AuthedRequest, res: Response, next: NextFunction) {
    const extracted = getAuthCredential(req);
    if (!extracted) {
      res.status(401).json({ error: "Authentication required" });
      return;
    }

    if (extracted.kind === "basic") {
      const rawUser = extracted.username;
      const password = extracted.password;
      if (!rawUser || !password || password.length > 128) {
        res.status(401).json({ error: "Invalid credentials" });
        return;
      }
      const uid = sanitizeUid(rawUser);
      let user = uid ? users.get(uid) : undefined;
      if (!user) {
        user = Array.from(users.values()).find(
          (u) => u.email.toLowerCase() === rawUser.toLowerCase()
        );
      }
      if (!user || !verifyPassword(password, user.passwordHash)) {
        if (!checkRateLimit(req, res, "basic-auth")) return;
        res.status(401).json({ error: "Invalid credentials" });
        return;
      }
      req.currentUser = user;
      req.userClaims = {
        UserID: user.id,
        BrowserID: "basic",
        Email: user.email,
        scopes: user.sync15 ? "sync15" : "",
        Roles: user.isAdmin ? [ADMIN_ROLE] : ["User"],
      };
      req.authSource = "basic";
      next();
      return;
    }

    try {
      const decoded = jwt.verify(extracted.token, JWT_SECRET, {
        algorithms: ["HS256"],
      }) as Partial<WebClaims & UpstreamUserClaims & UpstreamDeviceClaims>;

      const audList = Array.isArray(decoded.aud)
        ? decoded.aud
        : typeof decoded.aud === "string"
          ? [decoded.aud]
          : [];

      const isWebToken =
        decoded.iss === JWT_ISSUER &&
        audList.includes(WEB_USAGE) &&
        typeof decoded.UserID === "string" &&
        decoded.tokenType !== "device";

      const isUpstreamTabletUserToken =
        decoded.iss === RM_WEBAPP_ISSUER &&
        decoded.version === RM_TOKEN_VERSION &&
        typeof decoded["auth0-profile"]?.UserID === "string" &&
        decoded["auth0-profile"].UserID.length > 0;

      const isLegacyTabletUserToken =
        decoded.iss === JWT_ISSUER &&
        audList.includes("rmapi") &&
        typeof decoded.UserID === "string" &&
        decoded.tokenType !== "device";

      if (!isWebToken && !isUpstreamTabletUserToken && !isLegacyTabletUserToken) {
        res.status(401).json({ error: "Authentication required" });
        return;
      }

      const rawUid = isUpstreamTabletUserToken
        ? String(decoded["auth0-profile"]?.UserID || "").replace(/^auth0\|/, "")
        : String(decoded.UserID || "");

      const user = users.get(rawUid);
      if (!user) {
        res.status(401).json({ error: "Authentication required" });
        return;
      }

      const devId = isUpstreamTabletUserToken
        ? String(decoded["device-id"] || "")
        : String(decoded.DeviceID || decoded["device-id"] || "");

      if (devId) {
        const devices = Array.isArray(user.devices) ? user.devices : [];
        if (!devices.some((d) => d.deviceId === devId)) {
          res.status(401).json({ error: "Device has been unpaired" });
          return;
        }
      }

      if (
        extracted.source === "cookie" &&
        ["POST", "PUT", "PATCH", "DELETE"].includes(req.method)
      ) {
        const origin = req.headers.origin;
        const referer = req.headers.referer;
        const hasCustomHeader = req.get("x-requested-with") === "XMLHttpRequest";
        const originAllowed = origin ? isAllowedOrigin(req, origin) : false;
        const refererAllowed =
          !origin && referer
            ? (() => {
                const reqHost = getRequestHost(req);
                const refHost = parseHostFromOrigin(referer);
                return Boolean(reqHost && refHost && reqHost === refHost);
              })()
            : false;

        if (!originAllowed && !refererAllowed && !hasCustomHeader) {
          res.status(403).json({ error: "Cross-site request blocked" });
          return;
        }
      }

      req.userClaims = {
        UserID: user.id,
        BrowserID: typeof decoded.BrowserID === "string" ? decoded.BrowserID : devId || "tablet",
        Email: user.email,
        scopes: typeof decoded.scopes === "string" ? decoded.scopes : user.sync15 ? "sync15" : "",
        Roles: user.isAdmin ? [ADMIN_ROLE] : ["User"],
        aud: decoded.aud,
        iss: decoded.iss,
      };
      req.currentUser = user;
      req.authSource = extracted.source;
      req.deviceId = devId || undefined;
      next();
    } catch {
      res.status(401).json({ error: "Authentication required" });
    }
  }

  function adminMiddleware(req: AuthedRequest, res: Response, next: NextFunction) {
    if (!req.currentUser?.isAdmin) {
      res.status(403).json({ error: "Administrator privileges required" });
      return;
    }
    next();
  }

  function issueSessionCookieAndToken(req: Request, res: Response, user: UserRecord) {
    const claims: WebClaims = {
      UserID: user.id,
      BrowserID: crypto.randomUUID(),
      Email: user.email,
      scopes: user.sync15 ? "sync15" : "",
      Roles: user.isAdmin ? [ADMIN_ROLE] : ["User"],
    };

    const token = jwt.sign(claims, JWT_SECRET, {
      algorithm: "HS256",
      expiresIn: (process.env.SESSION_TTL || "24h") as jwt.SignOptions["expiresIn"],
      issuer: JWT_ISSUER,
      audience: [WEB_USAGE],
    });

    const isHttps =
      req.secure || req.headers["x-forwarded-proto"] === "https";
    res.cookie(COOKIE_NAME, token, {
      httpOnly: true,
      maxAge: 24 * 60 * 60 * 1000,
      path: "/",
      sameSite: isHttps ? "none" : "lax",
      secure: isHttps,
      ...(isHttps ? { partitioned: true } : {}),
    });

    return { token, claims };
  }

  function toViewUser(u: UserRecord) {
    return {
      userid: u.id,
      email: u.email,
      name: u.name,
      Name: u.name,
      isAdmin: u.isAdmin,
      CreatedAt: u.createdAt,
    };
  }

  function normalizeIntegrationFields(body: any, existingId?: string, previous?: IntegrationRecord): IntegrationRecord {
    const nextPassword =
      typeof body.Password === "string" && body.Password.length > 0
        ? body.Password
        : typeof body.password === "string" && body.password.length > 0
          ? body.password
          : previous?.Password;

    const nextToken =
      typeof body.Accesstoken === "string" && body.Accesstoken.length > 0
        ? body.Accesstoken
        : typeof body.accesstoken === "string" && body.accesstoken.length > 0
          ? body.accesstoken
          : previous?.Accesstoken;

    return {
      ID: existingId || crypto.randomUUID(),
      Provider: String(body.Provider ?? body.provider ?? "webdav").trim().toLowerCase(),
      Name: String(body.Name ?? body.name ?? "").trim(),
      Username: body.Username ?? body.username ?? undefined,
      Password: nextPassword,
      Address: body.Address ?? body.address ?? undefined,
      ActiveTransfers: Boolean(body.ActiveTransfers ?? body.activetransfers),
      Insecure: Boolean(body.Insecure ?? body.insecure),
      Accesstoken: nextToken,
      Path: body.Path ?? body.path ?? undefined,
      Endpoint: body.Endpoint ?? body.endpoint ?? undefined,
    };
  }

  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", parseTrustedProxy());

  // Security headers & staged CSP
  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader(
      "Permissions-Policy",
      "camera=(), microphone=(), geolocation=(), payment=(), usb=()"
    );
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin-allow-popups");
    res.setHeader("X-Permitted-Cross-Domain-Policies", "none");
    if (ENABLE_X_FRAME_OPTIONS) {
      res.setHeader("X-Frame-Options", "SAMEORIGIN");
    }

    const cspDirectives = [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src 'self' https://fonts.gstatic.com data:",
      "img-src 'self' data: blob:",
      "connect-src 'self'",
      "worker-src 'self' blob:",
      "frame-ancestors 'self' https://aistudio.google.com https://*.google.com",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "report-uri /ui/api/csp-report",
    ].join("; ");

    res.setHeader(
      ENABLE_CSP_ENFORCE ? "Content-Security-Policy" : "Content-Security-Policy-Report-Only",
      cspDirectives
    );

    if (
      req.path.startsWith("/ui/api") ||
      req.path.startsWith("/token") ||
      req.path.startsWith("/discovery")
    ) {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
      res.setHeader("Pragma", "no-cache");
    }
    next();
  });

  app.use(cookieParser());
  const globalJsonParser = express.json({
    limit: "10mb",
    type: ["application/json", "application/csp-report"],
  });
  app.use((req, res, next) => {
    // Raw binary blob upload endpoints must receive exact unmodified bytes
    // (never JSON-parsed, which would corrupt whitespace/hashes or yield empty buffers).
    if (
      req.method === "PUT" &&
      (req.path === "/blobstorage" || /^\/sync\/v[234]\/files\/[^/]+$/.test(req.path))
    ) {
      next();
      return;
    }
    globalJsonParser(req, res, next);
  });
  const tolerantJsonTextParser = express.text({ limit: "10mb", type: () => true });
  const parseJsonFallback = (req: Request, res: Response, next: NextFunction) => {
    if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) {
      next();
      return;
    }
    tolerantJsonTextParser(req, res, (err) => {
      if (err) {
        next(err);
        return;
      }
      if (typeof req.body === "string" && req.body.trim().startsWith("{")) {
        try {
          req.body = JSON.parse(req.body);
        } catch {
          // leave as string; route handler will validate cleanly
        }
      }
      next();
    });
  };
  app.use("/token", parseJsonFallback);
  app.use(
    [
      "/sync/v3/root",
      "/sync/v4/root",
      "/sync/v3/check-files",
      "/sync/v2/signed-urls",
      "/sync/v2/sync-complete",
      "/sync/reports/v1",
      "/api/v1/signed-urls",
      "/api/v1/sync-complete",
    ],
    parseJsonFallback
  );

  // Strict origin allowlist CORS
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin) {
      if (isAllowedOrigin(req, origin)) {
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Vary", "Origin");
        res.setHeader("Access-Control-Allow-Credentials", "true");
        res.setHeader(
          "Access-Control-Allow-Headers",
          Array.from(
            new Set([
              "Authorization",
              "Content-Type",
              "X-Requested-With",
              "X-RMFC-Folder",
              "X-RMFC-Tags",
              "X-Filename",
              "X-Session-Token",
              "X-RMFC-Connection-Test",
              AUTH_HEADER_NAME,
            ])
          ).join(", ")
        );
        res.setHeader(
          "Access-Control-Allow-Methods",
          "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS"
        );
        res.setHeader(
          "Access-Control-Expose-Headers",
          "Content-Disposition, X-RMFC-Export-Filename, X-RMFC-Export-Warnings"
        );
      } else if (req.method === "OPTIONS") {
        res.sendStatus(403);
        return;
      }
    }
    if (req.method === "OPTIONS") {
      res.sendStatus(204);
      return;
    }
    next();
  });

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 100 * 1024 * 1024, files: 20 },
  });

  const folderUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 100 * 1024 * 1024, files: 500 },
  });

  // Authenticated connection probe on GET / for rmfakecloud PDF Pusher
  app.get("/", (req: AuthedRequest, res, next) => {
    if (req.get("x-rmfc-connection-test") !== "1") {
      next();
      return;
    }
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    authMiddleware(req, res, () => {
      const u = req.currentUser!;
      res.status(200).json({
        ok: true,
        server: "rmfakecloud",
        user: u.id,
        authMode: req.authSource,
        uploadPath: "/api/v1/upload",
      });
    });
  });

  // Health & discovery endpoints
  app.get("/health", (_req, res) => {
    res.send("Working, 0 clients");
  });

  app.get("/discovery/v1/endpoints", (req, res) => {
    const { cloudHost } = resolveCloudHost(req);
    res.json({
      notifications: cloudHost,
      webapp: cloudHost,
    });
  });

  app.get("/discovery/v1/webapp", (req, res) => {
    const { cloudHost } = resolveCloudHost(req);
    res.json({ Host: cloudHost, Status: "OK" });
  });

  // Upstream ddvk/rmfakecloud wildcard service locator
  app.get("/service/json/1/:service", (req, res) => {
    const { cloudHost } = resolveCloudHost(req);
    const svc = String(req.params.service || "").trim();
    const host = svc === "blob-storage" ? `https://${cloudHost}` : cloudHost;
    res.json({ Host: host, Status: "OK" });
  });

  app.get("/settings/v1/beta", (_req, res) => {
    res.json({ enrolled: false, available: true });
  });

  app.post("/settings/v1/beta", (_req, res) => {
    res.sendStatus(200);
  });

  const noInstruction = (_req: Request, res: Response) => res.sendStatus(204);
  app.get("/mdm/devices/v0/instruction", noInstruction);
  app.get("/mdm/v1/instruction", noInstruction);
  app.post("/mdm/v1/instruction/status", noInstruction);

  // Tablet analytics & ping report endpoints (matching upstream ddvk/rmfakecloud)
  app.post("/analytics/v2/events", (_req, res) => {
    res.status(201).json({ message: "Success" });
  });
  const nullReport = (_req: Request, res: Response) => res.sendStatus(200);
  app.post("/v1/reports", nullReport);
  app.post("/v2/reports", nullReport);
  app.post("/report/v1", nullReport);
  app.post("/v2/events", nullReport);

  // Device token pairing endpoint (matches upstream ddvk/rmfakecloud DeviceClaims)
  app.post(["/token/json/2/device/new", "/token/json/3/device/new"], (req, res) => {
    if (!checkRateLimit(req, res, "pairing")) return;
    const bodyObj = req.body && typeof req.body === "object" ? req.body : {};
    const code = String(bodyObj.code || "")
      .replace(/[\s-]+/g, "")
      .trim()
      .toLowerCase();
    if (!/^[a-z0-9]{8}$/.test(code)) {
      console.warn("[pairing] Rejected device/new: malformed pairing code");
      res.sendStatus(400);
      return;
    }
    const entry = pairingCodes.get(code);
    if (!entry || Date.now() - entry.createdAt > PAIRING_CODE_TTL_MS) {
      pairingCodes.delete(code);
      persistPairingCodes();
      console.warn("[pairing] Rejected device/new: unknown or expired pairing code");
      res.sendStatus(400);
      return;
    }
    if (!users.has(entry.userId)) {
      pairingCodes.delete(code);
      persistPairingCodes();
      res.sendStatus(400);
      return;
    }
    pairingCodes.delete(code);
    persistPairingCodes();

    const rawDesc =
      String(bodyObj.deviceDesc || "remarkable")
        .replace(/[^\w .-]+/g, "")
        .slice(0, 64) || "remarkable";
    const rawDevId =
      String(bodyObj.deviceID || bodyObj.deviceId || crypto.randomUUID())
        .replace(/[^a-zA-Z0-9_-]+/g, "")
        .slice(0, 64) || crypto.randomUUID();

    const user = users.get(entry.userId)!;
    const devices: PairedDeviceRecord[] = Array.isArray(user.devices) ? user.devices : [];
    const nowIso = new Date().toISOString();
    const existingIdx = devices.findIndex((d) => d.deviceId === rawDevId);
    const nextRecord: PairedDeviceRecord = {
      deviceId: rawDevId,
      deviceDesc: rawDesc,
      pairedAt: nowIso,
    };
    if (existingIdx >= 0) {
      devices[existingIdx] = nextRecord;
    } else {
      devices.push(nextRecord);
    }
    user.devices = devices;
    persistUsers();

    // Persistent device token matching upstream ddvk/rmfakecloud DeviceClaims:
    // header kid="1", auth0-userid / device-desc / device-id / aud="api", no exp
    const token = jwt.sign(
      {
        "auth0-userid": entry.userId,
        "device-desc": rawDesc,
        "device-id": rawDevId,
        aud: RM_API_AUDIENCE,
      },
      JWT_SECRET,
      { algorithm: "HS256", keyid: "1", noTimestamp: true }
    );
    console.log(`[pairing] device/new paired user=${entry.userId} device=${rawDevId} desc=${rawDesc}`);
    res.type("text/plain").send(token);
  });

  function extractDeviceIdentityFromToken(
    token: string,
    allowOfflineExpiredRefresh: boolean
  ): { uid: string; devId: string; devDesc: string } | null {
    const decoded = jwt.verify(token, JWT_SECRET, {
      algorithms: ["HS256"],
      ignoreExpiration: allowOfflineExpiredRefresh,
    }) as Partial<UpstreamDeviceClaims & UpstreamUserClaims & WebClaims>;

    const audList = Array.isArray(decoded.aud)
      ? decoded.aud
      : typeof decoded.aud === "string"
        ? [decoded.aud]
        : [];

    // 1. Upstream DeviceClaims (aud: "api", auth0-userid)
    if (
      audList.includes(RM_API_AUDIENCE) &&
      typeof decoded["auth0-userid"] === "string" &&
      decoded["auth0-userid"].length > 0
    ) {
      return {
        uid: decoded["auth0-userid"].replace(/^auth0\|/, ""),
        devId: String(decoded["device-id"] || ""),
        devDesc: String(decoded["device-desc"] || "remarkable"),
      };
    }

    // 2. Upstream UserClaims (on /refresh or status probe)
    if (
      allowOfflineExpiredRefresh &&
      decoded.iss === RM_WEBAPP_ISSUER &&
      decoded.version === RM_TOKEN_VERSION &&
      typeof decoded["auth0-profile"]?.UserID === "string"
    ) {
      return {
        uid: decoded["auth0-profile"].UserID.replace(/^auth0\|/, ""),
        devId: String(decoded["device-id"] || ""),
        devDesc: String(decoded["device-desc"] || "remarkable"),
      };
    }

    // 3. Legacy rmapi token compatibility
    if (audList.includes("rmapi") && typeof decoded.UserID === "string") {
      return {
        uid: decoded.UserID.replace(/^auth0\|/, ""),
        devId: String(decoded.deviceID || decoded.DeviceID || decoded["device-id"] || ""),
        devDesc: String(decoded.deviceDesc || decoded["device-desc"] || "remarkable"),
      };
    }

    return null;
  }

  // Exchange persistent device token (or still-paired tablet token on /refresh) for upstream-compatible UserClaims JWT
  const createDeviceUserTokenHandler =
    (allowOfflineExpiredRefresh: boolean) => (req: Request, res: Response) => {
      const extracted = getAuthCredential(req);
      if (!extracted || extracted.kind !== "jwt") {
        res.status(401).json({ error: "Device bearer token required" });
        return;
      }
      try {
        const identity = extractDeviceIdentityFromToken(
          extracted.token,
          allowOfflineExpiredRefresh
        );
        if (!identity || !identity.uid) {
          res.status(401).json({ error: "Invalid device token" });
          return;
        }

        const user = users.get(identity.uid);
        if (!user) {
          res.status(401).json({ error: "User not found" });
          return;
        }

        const devId = identity.devId;
        if (allowOfflineExpiredRefresh && !devId) {
          res.status(401).json({ error: "Device identifier required" });
          return;
        }
        if (devId) {
          const devices = Array.isArray(user.devices) ? user.devices : [];
          if (!devices.some((d) => d.deviceId === devId)) {
            res.status(401).json({ error: "Device is no longer paired" });
            return;
          }
        }

        const { storageUrl } = resolveCloudHost(req);
        const scopes = [
          "intgr",
          "screenshare",
          "docedit",
          user.sync15 === false ? "sync:default" : "sync:tortoise",
        ].join(" ");
        const jti = Buffer.concat([
          Buffer.from("rM-"),
          crypto.randomBytes(3),
          Buffer.from("/E"),
        ]).toString("base64");
        const nowIso = new Date().toISOString();

        const userToken = jwt.sign(
          {
            "auth0-profile": {
              UserID: user.id,
              IsSocial: false,
              Connection: "Username-Password-Authentication",
              Name: user.email,
              NickName: user.name || user.id,
              GivenName: user.name || user.id,
              FamilyName: "",
              Email: `${user.email} (via ${storageUrl})`,
              EmailVerified: true,
              CreatedAt: user.createdAt,
              UpdatedAt: nowIso,
            },
            "device-desc": identity.devDesc || "remarkable",
            "device-id": devId,
            scopes,
            level: "connect",
            tectonic: "eu",
            version: RM_TOKEN_VERSION,
          },
          JWT_SECRET,
          {
            algorithm: "HS256",
            keyid: "1",
            expiresIn: (process.env.DEVICE_USER_TOKEN_TTL ||
              "30d") as jwt.SignOptions["expiresIn"],
            notBefore: 0,
            issuer: RM_WEBAPP_ISSUER,
            subject: user.id,
            jwtid: jti,
          }
        );
        console.log(`[pairing] user/new issued user=${user.id} device=${devId} scopes="${scopes}"`);
        res.type("text/plain").send(userToken);
      } catch {
        res.status(401).json({ error: "Invalid device token" });
      }
    };

  app.post("/token/json/2/user/new", createDeviceUserTokenHandler(false));
  app.post("/token/json/2/user/refresh", createDeviceUserTokenHandler(true));
  app.post("/token/json/3/user/new", createDeviceUserTokenHandler(false));

  // Explicit pairing status probe for tablet offline-guard scripts:
  // 200 = still paired, 410 = explicitly unpaired/removed, 401 = invalid token
  app.get("/token/json/2/device/status", (req, res) => {
    const extracted = getAuthCredential(req);
    if (!extracted || extracted.kind !== "jwt") {
      res.status(401).json({ paired: false, error: "Device bearer token required" });
      return;
    }
    try {
      const identity = extractDeviceIdentityFromToken(extracted.token, true);
      if (!identity) {
        res.status(401).json({ paired: false, error: "Invalid device token" });
        return;
      }
      const user = users.get(identity.uid);
      if (!user || !identity.devId) {
        res.status(410).json({ paired: false, reason: "unpaired" });
        return;
      }
      const match = (Array.isArray(user.devices) ? user.devices : []).find(
        (d) => d.deviceId === identity.devId
      );
      if (!match) {
        res.status(410).json({ paired: false, reason: "unpaired" });
        return;
      }
      res.json({
        paired: true,
        deviceId: match.deviceId,
        deviceDesc: match.deviceDesc,
        pairedAt: match.pairedAt,
      });
    } catch {
      res.status(401).json({ paired: false, error: "Invalid device token" });
    }
  });

  const unregisterDeviceHandler =
    (successStatus: number) => (req: Request, res: Response) => {
      const extracted = getAuthCredential(req);
      if (!extracted || extracted.kind !== "jwt") {
        res.status(401).json({ error: "Device bearer token required" });
        return;
      }
      try {
        const identity = extractDeviceIdentityFromToken(extracted.token, true);
        if (!identity) {
          res.status(401).json({ error: "Invalid device token" });
          return;
        }
        const user = users.get(identity.uid);
        if (user && identity.devId && Array.isArray(user.devices)) {
          const next = user.devices.filter((d) => d.deviceId !== identity.devId);
          if (next.length !== user.devices.length) {
            user.devices = next;
            persistUsers();
          }
        }
        console.log(`[pairing] device/delete user=${identity.uid} device=${identity.devId}`);
        res.sendStatus(successStatus);
      } catch {
        res.status(401).json({ error: "Invalid device token" });
      }
    };

  app.post("/token/json/2/device/delete", unregisterDeviceHandler(204));
  app.post("/token/json/3/device/delete", unregisterDeviceHandler(204));
  app.post("/token/json/2/device/unregister", unregisterDeviceHandler(200));

  // UI API Router
  const uiApi = express.Router();

  uiApi.post("/csp-report", (req, res) => {
    const report = req.body?.["csp-report"] || req.body;
    if (report && typeof report === "object") {
      const directive = String(report["violated-directive"] || report["effective-directive"] || "").slice(0, 120);
      const blocked = String(report["blocked-uri"] || "").slice(0, 200);
      if (directive) {
        console.warn(`[csp-report] directive=${directive} blocked=${blocked}`);
      }
    }
    res.sendStatus(204);
  });

  uiApi.get("/setup", (_req, res) => {
    res.json({
      needsSetup: users.size === 0 && !hasEnvAdmin,
      registrationOpen: OPEN_REGISTRATION && users.size > 0,
    });
  });

  uiApi.post("/setup", (req, res) => {
    if (!checkRateLimit(req, res, "setup")) return;
    if (users.size > 0 || hasEnvAdmin) {
      res.status(403).json({ error: "Initial setup is already completed" });
      return;
    }
    const rawUsername = String(req.body?.email || req.body?.userid || "").trim();
    const password = String(req.body?.password || "");
    const uid = sanitizeUid(rawUsername);
    if (!uid) {
      res.status(400).json({ error: "Valid username is required" });
      return;
    }
    const pwdErr = validatePasswordPolicy(password);
    if (pwdErr) {
      res.status(400).json({ error: pwdErr });
      return;
    }

    const adminUser: UserRecord = {
      id: uid,
      email: uid,
      name: uid,
      passwordHash: hashPassword(password),
      isAdmin: true,
      sync15: true,
      createdAt: new Date().toISOString(),
      integrations: [],
      devices: [],
    };
    users.set(adminUser.id, adminUser);
    persistUsers();
    runPendingLegacyImport();
    seedUserDocuments(adminUser.id);

    const { token } = issueSessionCookieAndToken(req, res, adminUser);
    res.status(201).send(token);
  });

  uiApi.post("/register", (req, res) => {
    if (!checkRateLimit(req, res, "register")) return;
    if (!OPEN_REGISTRATION || users.size === 0) {
      res.status(403).json({
        error: "Registration is disabled by the server administrator.",
      });
      return;
    }

    const rawUsername = String(
      req.body?.username ?? req.body?.userid ?? req.body?.email ?? ""
    ).trim();
    const rawEmail =
      typeof req.body?.email === "string" && req.body?.username
        ? req.body.email.trim()
        : "";
    const password = String(req.body?.password || "");

    const uid = sanitizeUid(rawUsername);
    if (!uid || uid.length < 2) {
      res.status(400).json({
        error: "Enter a valid username (letters, numbers, ., _, -, or @).",
      });
      return;
    }

    if (rawEmail && !validateEmailFormat(rawEmail)) {
      res.status(400).json({ error: "Enter a valid email address." });
      return;
    }

    const pwdErr = validatePasswordPolicy(password, 15);
    if (pwdErr) {
      res.status(400).json({ error: pwdErr });
      return;
    }

    const effectiveEmail = rawEmail || uid;
    const duplicate =
      users.has(uid) ||
      Array.from(users.values()).some(
        (u) =>
          u.id.toLowerCase() === uid.toLowerCase() ||
          (rawEmail && u.email.toLowerCase() === rawEmail.toLowerCase())
      );
    if (duplicate) {
      res.status(409).json({
        error: "That username or email is already registered.",
      });
      return;
    }

    const user: UserRecord = {
      id: uid,
      email: effectiveEmail,
      name: uid,
      passwordHash: hashPassword(password),
      isAdmin: false, // Never elevate self-registration to Admin
      sync15: true,
      createdAt: new Date().toISOString(),
      integrations: [],
      devices: [],
    };
    users.set(user.id, user);
    persistUsers();
    seedUserDocuments(user.id);

    const { token } = issueSessionCookieAndToken(req, res, user);
    res.status(201).json({ ...toViewUser(user), token });
  });

  uiApi.post("/login", (req, res) => {
    if (!checkRateLimit(req, res, "login")) return;
    const rawEmail = String(req.body?.email || "").trim();
    const password = String(req.body?.password || "");
    if (!rawEmail || !password || password.length > 128) {
      res.status(400).json({ error: "Username and password are required" });
      return;
    }

    const uid = sanitizeUid(rawEmail);
    let user = uid ? users.get(uid) : undefined;
    if (!user) {
      user = Array.from(users.values()).find(
        (u) => u.email.toLowerCase() === rawEmail.toLowerCase()
      );
    }

    if (!user || !verifyPassword(password, user.passwordHash)) {
      res.status(401).json({ error: "Invalid username or password" });
      return;
    }

    const { token } = issueSessionCookieAndToken(req, res, user);
    res.status(200).send(token);
  });

  uiApi.get("/logout", (req, res) => {
    const isHttps =
      req.secure || req.headers["x-forwarded-proto"] === "https";
    res.clearCookie(COOKIE_NAME, {
      path: "/",
      sameSite: isHttps ? "none" : "lax",
      secure: isHttps,
      ...(isHttps ? { partitioned: true } : {}),
    });
    res.sendStatus(200);
  });

  // Authenticated UI routes (deny-by-default)
  uiApi.use(authMiddleware);

  uiApi.get("/me", (req: AuthedRequest, res) => {
    const u = req.currentUser!;
    res.json({
      UserID: u.id,
      Email: u.email,
      scopes: u.sync15 ? "sync15" : "",
      Roles: u.isAdmin ? [ADMIN_ROLE] : ["User"],
    });
  });

  uiApi.head("/", (_req, res) => {
    res.sendStatus(200);
  });

  uiApi.get("/sync", (_req, res) => {
    res.sendStatus(200);
  });

  uiApi.get("/newcode", (req: AuthedRequest, res) => {
    const uid = req.currentUser!.id;
    const now = Date.now();
    for (const [k, v] of pairingCodes.entries()) {
      if (now - v.createdAt > PAIRING_CODE_TTL_MS) {
        pairingCodes.delete(k);
      }
    }
    const code = generatePairingCode();
    pairingCodes.set(code, { userId: uid, createdAt: now });
    persistPairingCodes();
    res.json(code);
  });

  // Paired devices list & unpair
  uiApi.get("/devices", (req: AuthedRequest, res) => {
    const user = req.currentUser!;
    const list = Array.isArray(user.devices) ? [...user.devices] : [];
    list.sort((a, b) => Date.parse(b.pairedAt) - Date.parse(a.pairedAt));
    res.json(list);
  });

  uiApi.delete("/devices/:deviceId", (req: AuthedRequest, res) => {
    const user = req.currentUser!;
    const targetId = String(req.params.deviceId || "").trim();
    const list = Array.isArray(user.devices) ? user.devices : [];
    const idx = list.findIndex((d) => d.deviceId === targetId);
    if (idx === -1) {
      res.status(404).json({ error: "Device not found" });
      return;
    }
    list.splice(idx, 1);
    user.devices = list;
    persistUsers();
    res.json({ ok: true });
  });

  // Passcode resets
  uiApi.get("/passcode/resets", (req: AuthedRequest, res) => {
    const uid = req.currentUser!.id;
    const list = Array.from(passcodeResets.values()).filter(
      (r) => r.UserID === uid && !r.Approved
    );
    res.json(list);
  });

  uiApi.post("/passcode/resets/:uuid/approve", (req: AuthedRequest, res) => {
    const uid = req.currentUser!.id;
    const rec = passcodeResets.get(req.params.uuid);
    if (!rec || rec.UserID !== uid) {
      res.sendStatus(404);
      return;
    }
    rec.Approved = true;
    persistPasscodeResets();
    res.sendStatus(200);
  });

  uiApi.delete("/passcode/resets/:uuid", (req: AuthedRequest, res) => {
    const uid = req.currentUser!.id;
    const rec = passcodeResets.get(req.params.uuid);
    if (!rec || rec.UserID !== uid) {
      res.sendStatus(404);
      return;
    }
    passcodeResets.delete(req.params.uuid);
    persistPasscodeResets();
    res.sendStatus(200);
  });

  // Profile password change
  uiApi.post("/profile", (req: AuthedRequest, res) => {
    if (!checkRateLimit(req, res, "profile")) return;
    const user = req.currentUser!;
    const { userid, currentPassword, newPassword } = req.body || {};
    if (userid && userid !== user.id) {
      res.status(403).json({ error: "Cannot modify another user's password" });
      return;
    }
    if (
      typeof currentPassword !== "string" ||
      currentPassword.length > 128 ||
      !verifyPassword(currentPassword, user.passwordHash)
    ) {
      res.status(400).json({ error: "Current password is incorrect" });
      return;
    }
    if (typeof newPassword !== "string") {
      res.status(400).json({ error: "New password is required" });
      return;
    }
    const pwdErr = validatePasswordPolicy(newPassword);
    if (pwdErr) {
      res.status(400).json({ error: pwdErr });
      return;
    }
    user.passwordHash = hashPassword(newPassword);
    persistUsers();
    res.json(toViewUser(user));
  });

  // Documents & Tags
  uiApi.get("/documents", (req: AuthedRequest, res) => {
    const uid = req.currentUser!.id;
    const tagFilter = typeof req.query.tag === "string" ? req.query.tag.trim() : "";
    res.json(buildDocumentTree(uid, tagFilter));
  });

  uiApi.get("/tags", (req: AuthedRequest, res) => {
    const uid = req.currentUser!.id;
    const counts = new Map<string, { tag: string; count: number }>();
    for (const d of docs.values()) {
      if (d.userId !== uid || d.parentId === "trash") continue;
      for (const rawTag of normalizeTags(d.tags)) {
        const key = rawTag.toLowerCase();
        const existing = counts.get(key);
        if (existing) {
          existing.count += 1;
        } else {
          counts.set(key, { tag: rawTag, count: 1 });
        }
      }
    }
    const sorted = Array.from(counts.values()).sort((a, b) =>
      a.tag.localeCompare(b.tag)
    );
    res.json(sorted);
  });

  uiApi.get("/documents/:docid", (req: AuthedRequest, res) => {
    const uid = req.currentUser!.id;
    const doc = docs.get(req.params.docid);
    if (!doc || doc.userId !== uid || doc.isFolder) {
      res.sendStatus(404);
      return;
    }
    const exportType = String(req.query.type || "pdf");
    const dlExt =
      exportType === "rmdoc"
        ? "rmdoc"
        : doc.type === "epub"
          ? "epub"
          : doc.type === "notebook"
            ? "rmdoc"
            : "pdf";

    const safeNames = sanitizeDownloadFilename(doc.name, dlExt);
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${safeNames.ascii}"; filename*=UTF-8''${safeNames.utf8}`
    );

    if (exportType === "rmdoc") {
      res.setHeader("Content-Type", "application/octet-stream");
    } else {
      res.setHeader(
        "Content-Type",
        doc.type === "pdf" ? "application/pdf" : "application/octet-stream"
      );
    }

    const buf =
      resolveDocBinary(doc, exportType === "rmdoc" ? "rmdoc" : "native") ||
      createSamplePdf(doc.name, [
        `Document ID: ${doc.id}`,
        `Type: ${doc.type || "document"}`,
      ]);
    res.send(buf);
  });

  uiApi.get("/documents/:docid/metadata", (req: AuthedRequest, res) => {
    const uid = req.currentUser!.id;
    const doc = docs.get(req.params.docid);
    if (!doc || doc.userId !== uid) {
      res.sendStatus(404);
      return;
    }
    res.json({
      id: doc.id,
      name: doc.name,
      parent: doc.parentId,
      isFolder: doc.isFolder,
      type: doc.type,
      lastModified: doc.lastModified,
      size: doc.size,
      tags: normalizeTags(doc.tags),
    });
  });

  uiApi.put("/documents/:docid/metadata", (req: AuthedRequest, res) => {
    const uid = req.currentUser!.id;
    const doc = docs.get(req.params.docid);
    if (!doc || doc.userId !== uid) {
      res.sendStatus(404);
      return;
    }
    const nextName = req.body?.visibleName ?? req.body?.name;
    if (typeof nextName === "string" && nextName.trim().length > 0) {
      const check = validateSafeEntryName(nextName, "Document name");
      if (!check.ok) {
        res.status(400).json({ error: check.error });
        return;
      }
      doc.name = check.value;
    }
    if (req.body?.tags !== undefined) {
      doc.tags = normalizeTags(req.body.tags);
    }
    doc.lastModified = new Date().toISOString();
    persistDoc(doc, false);
    res.json({
      id: doc.id,
      name: doc.name,
      parent: doc.parentId,
      isFolder: doc.isFolder,
      type: doc.type,
      lastModified: doc.lastModified,
      size: doc.size,
      tags: doc.tags,
    });
  });

  uiApi.patch("/documents/:docid/tags", (req: AuthedRequest, res) => {
    const uid = req.currentUser!.id;
    const doc = docs.get(req.params.docid);
    if (!doc || doc.userId !== uid) {
      res.status(404).json({ error: "Document not found" });
      return;
    }
    if (req.body?.tags === undefined) {
      res.status(400).json({ error: "tags field is required" });
      return;
    }
    doc.tags = normalizeTags(req.body.tags);
    doc.lastModified = new Date().toISOString();
    persistDoc(doc, false);
    res.json({
      id: doc.id,
      tags: doc.tags,
      lastModified: doc.lastModified,
    });
  });

  uiApi.post(
    "/documents/upload",
    upload.array("file"),
    (req: AuthedRequest, res) => {
      const uid = req.currentUser!.id;
      const rawParent = String(
        req.body?.parent ?? req.body?.folder ?? req.body?.path ?? ""
      );
      const createMissingFolders =
        String(req.body?.createMissingFolders ?? req.query?.createMissingFolders ?? "true") !== "false";
      const overwrite =
        String(req.body?.overwrite ?? req.query?.overwrite ?? "false") === "true";

      const resolved = resolveOrCreateFolderPath(uid, rawParent, createMissingFolders);
      if (resolved.invalid) {
        res.status(400).json({ error: resolved.invalid });
        return;
      }
      if (resolved.notFound) {
        res.status(404).json({
          error: `Target folder was not found`,
        });
        return;
      }
      const parentId = resolved.parentId;
      if (parentId === "trash") {
        res.status(400).json({ error: "Cannot upload files directly into Trash" });
        return;
      }

      const files = (req.files as Express.Multer.File[]) || [];
      if (!files.length) {
        res.status(400).json({ error: "No file uploaded in form field 'file'" });
        return;
      }

      const created: any[] = [];
      for (const file of files) {
        const rawOriginal = String(file.originalname || "");
        if (/[\0\x00-\x1f\x7f]/.test(rawOriginal)) {
          res.status(400).json({ error: "Invalid characters in filename" });
          return;
        }
        const strippedName = path.posix.basename(rawOriginal.replace(/\\/g, "/"));
        const ext = path.posix.extname(strippedName).toLowerCase();
        if (!ALLOWED_EXTENSIONS.has(ext)) {
          res.status(400).json({
            error: "Unsupported file type. Allowed extensions: .pdf, .epub, .rmdoc, .zip",
          });
          return;
        }
        if (!validateUploadMagicBytes(ext, file.buffer)) {
          res.status(400).json({
            error: "File content does not match the declared file type",
          });
          return;
        }

        const rawBaseName = strippedName.slice(0, -ext.length);
        const nameCheck = validateSafeEntryName(rawBaseName, "Document name");
        if (!nameCheck.ok) {
          res.status(400).json({ error: nameCheck.error });
          return;
        }
        const baseName = nameCheck.value;

        const existing = Array.from(docs.values()).find(
          (d) =>
            d.userId === uid &&
            d.parentId === parentId &&
            !d.isFolder &&
            d.name.toLowerCase() === baseName.toLowerCase()
        );
        if (existing && !overwrite) {
          res.status(409).json({
            error: `Document "${baseName}" already exists`,
            docId: existing.id,
          });
          return;
        }

        const docType: "pdf" | "epub" | "notebook" =
          ext === ".epub"
            ? "epub"
            : ext === ".rmdoc" || ext === ".zip"
              ? "notebook"
              : "pdf";

        const uploadTags = normalizeTags([
          ...normalizeTags(req.get("x-rmfc-tags")),
          ...normalizeTags(req.body?.tags),
        ]);

        if (existing && overwrite) {
          existing.type = docType;
          existing.lastModified = new Date().toISOString();
          existing.size = file.size;
          existing.content = file.buffer;
          if (uploadTags.length > 0) {
            existing.tags = uploadTags;
          }
          persistDoc(existing, true);
          created.push({
            id: existing.id,
            name: existing.name,
            type: existing.type,
            lastModified: existing.lastModified,
            size: existing.size,
            tags: normalizeTags(existing.tags),
          });
          continue;
        }

        const rec: DocRecord = {
          id: crypto.randomUUID(),
          userId: uid,
          name: baseName,
          parentId,
          isFolder: false,
          type: docType,
          lastModified: new Date().toISOString(),
          size: file.size,
          tags: uploadTags,
          content: file.buffer,
        };
        docs.set(rec.id, rec);
        persistDoc(rec, true);
        created.push({
          id: rec.id,
          name: rec.name,
          type: rec.type,
          lastModified: rec.lastModified,
          size: rec.size,
          tags: rec.tags,
        });
      }

      res.json(created);
    }
  );

  uiApi.put("/documents", (req: AuthedRequest, res) => {
    const uid = req.currentUser!.id;
    const { documentId, parentId, name } = req.body || {};
    const doc = docs.get(String(documentId || ""));
    if (!doc || doc.userId !== uid) {
      res.status(404).json({ error: "Document not found" });
      return;
    }
    if (typeof name === "string" && name.trim().length > 0) {
      const check = validateSafeEntryName(name, "Document name");
      if (!check.ok) {
        res.status(400).json({ error: check.error });
        return;
      }
      doc.name = check.value;
    }
    if (typeof parentId === "string") {
      const normalizedParent = parentId === "root" ? "" : parentId.trim();
      if (normalizedParent !== "" && normalizedParent !== "trash") {
        const targetFolder = docs.get(normalizedParent);
        if (!targetFolder || targetFolder.userId !== uid || !targetFolder.isFolder) {
          res.status(400).json({ error: "Invalid destination folder" });
          return;
        }
        if (doc.isFolder && isFolderDescendant(uid, normalizedParent, doc.id)) {
          res.status(400).json({ error: "Cannot move a folder into itself or its subfolder" });
          return;
        }
      }
      doc.parentId = normalizedParent;
    }
    doc.lastModified = new Date().toISOString();
    persistDoc(doc, false);
    res.sendStatus(200);
  });

  function findNonCollidingEntryName(
    userId: string,
    parentId: string,
    baseName: string,
    isFolder: boolean,
    extraTakenLower?: Set<string>
  ): string {
    const taken = new Set<string>(extraTakenLower || []);
    for (const d of docs.values()) {
      if (d.userId === userId && d.parentId === parentId && d.isFolder === isFolder) {
        taken.add(d.name.toLowerCase());
      }
    }
    if (!taken.has(baseName.toLowerCase())) {
      return baseName;
    }
    for (let i = 1; i < 10000; i += 1) {
      const candidate = `${baseName} (${i})`;
      if (!taken.has(candidate.toLowerCase())) {
        return candidate;
      }
    }
    return `${baseName}-${crypto.randomUUID().slice(0, 6)}`;
  }

  function buildExportBundle(
    userId: string,
    rawIds: string[],
    mode: "native" | "pdf"
  ): {
    ok: boolean;
    error?: string;
    isArchive: boolean;
    archiveFilename: string;
    singleFile?: {
      filename: string;
      contentType: string;
      buffer: Buffer;
    };
    zipEntries: Array<{ name: string; data: Buffer }>;
    fileCount: number;
    folderCount: number;
    totalBytes: number;
    unsupported: Array<{ id: string; name: string; path: string; type: string; reason: string }>;
    warnings: string[];
  } {
    const requestedDocs: DocRecord[] = [];
    const seenRootIds = new Set<string>();
    for (const rawId of rawIds) {
      const id = String(rawId || "").trim();
      if (!id || seenRootIds.has(id)) continue;
      const doc = docs.get(id);
      if (!doc || doc.userId !== userId) {
        return {
          ok: false,
          error: "One or more selected items were not found.",
          isArchive: false,
          archiveFilename: "rmfakecloud-export.zip",
          zipEntries: [],
          fileCount: 0,
          folderCount: 0,
          totalBytes: 0,
          unsupported: [],
          warnings: [],
        };
      }
      seenRootIds.add(id);
      requestedDocs.push(doc);
    }

    if (requestedDocs.length === 0) {
      return {
        ok: false,
        error: "Select at least one file or folder to download.",
        isArchive: false,
        archiveFilename: "rmfakecloud-export.zip",
        zipEntries: [],
        fileCount: 0,
        folderCount: 0,
        totalBytes: 0,
        unsupported: [],
        warnings: [],
      };
    }

    const childrenByParent = new Map<string, DocRecord[]>();
    for (const d of docs.values()) {
      if (d.userId !== userId) continue;
      const list = childrenByParent.get(d.parentId) || [];
      list.push(d);
      childrenByParent.set(d.parentId, list);
    }
    for (const list of childrenByParent.values()) {
      list.sort((a, b) => {
        if (a.isFolder !== b.isFolder) return a.isFolder ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
    }

    // Single standalone file: deliver directly without wrapping in a zip
    if (requestedDocs.length === 1 && !requestedDocs[0].isFolder) {
      const doc = requestedDocs[0];
      if (mode === "pdf") {
        const pdfRes = resolvePdfExportBuffer(doc, resolveDocBinary);
        if (!pdfRes.ok || !pdfRes.buffer) {
          return {
            ok: false,
            error: pdfRes.reason || `Cannot convert "${doc.name}" to PDF.`,
            isArchive: false,
            archiveFilename: `${sanitizeZipSegment(doc.name)}.pdf`,
            zipEntries: [],
            fileCount: 1,
            folderCount: 0,
            totalBytes: doc.size,
            unsupported: [
              {
                id: doc.id,
                name: doc.name,
                path: doc.name,
                type: doc.type || "unknown",
                reason: pdfRes.reason || "Unsupported format for PDF conversion.",
              },
            ],
            warnings: [],
          };
        }
        const safeNames = sanitizeDownloadFilename(doc.name, "pdf");
        return {
          ok: true,
          isArchive: false,
          archiveFilename: safeNames.ascii,
          singleFile: {
            filename: `${sanitizeZipSegment(doc.name)}.pdf`,
            contentType: "application/pdf",
            buffer: pdfRes.buffer,
          },
          zipEntries: [],
          fileCount: 1,
          folderCount: 0,
          totalBytes: pdfRes.buffer.length,
          unsupported: [],
          warnings: pdfRes.warning ? [pdfRes.warning] : [],
        };
      }

      const ext = doc.type === "epub" ? "epub" : doc.type === "notebook" ? "rmdoc" : "pdf";
      const contentType =
        ext === "pdf"
          ? "application/pdf"
          : ext === "epub"
            ? "application/epub+zip"
            : "application/octet-stream";
      const buf =
        resolveDocBinary(doc, "native") ||
        createSamplePdf(doc.name, [
          `Document ID: ${doc.id}`,
          `Type: ${doc.type || "document"}`,
        ]);
      return {
        ok: true,
        isArchive: false,
        archiveFilename: `${sanitizeZipSegment(doc.name)}.${ext}`,
        singleFile: {
          filename: `${sanitizeZipSegment(doc.name)}.${ext}`,
          contentType,
          buffer: buf,
        },
        zipEntries: [],
        fileCount: 1,
        folderCount: 0,
        totalBytes: buf.length,
        unsupported: [],
        warnings: [],
      };
    }

    const zipEntries: Array<{ name: string; data: Buffer }> = [];
    const usedPaths = new Set<string>();
    const visitedFolders = new Set<string>();
    const unsupported: Array<{ id: string; name: string; path: string; type: string; reason: string }> = [];
    const warnings: string[] = [];
    let fileCount = 0;
    let folderCount = 0;
    let totalBytes = 0;

    const visitNode = (node: DocRecord, prefixSegments: string[]) => {
      if (node.isFolder) {
        if (visitedFolders.has(node.id)) return;
        visitedFolders.add(node.id);
        folderCount += 1;

        const safeFolderName = sanitizeZipSegment(node.name, "folder");
        const nextPrefix = [...prefixSegments, safeFolderName];
        const children = childrenByParent.get(node.id) || [];
        if (children.length === 0) {
          const dirPath = `${nextPrefix.join("/")}/`;
          if (!usedPaths.has(dirPath.toLowerCase())) {
            usedPaths.add(dirPath.toLowerCase());
            zipEntries.push({ name: dirPath, data: Buffer.alloc(0) });
          }
          return;
        }
        for (const child of children) {
          visitNode(child, nextPrefix);
        }
        return;
      }

      const safeBase = sanitizeZipSegment(node.name, "document");
      const displayPath = [...prefixSegments, node.name].join("/");

      if (mode === "pdf") {
        const pdfRes = resolvePdfExportBuffer(node, resolveDocBinary);
        if (!pdfRes.ok || !pdfRes.buffer) {
          unsupported.push({
            id: node.id,
            name: node.name,
            path: displayPath,
            type: node.type || "unknown",
            reason: pdfRes.reason || "Cannot convert to PDF.",
          });
          return;
        }
        if (pdfRes.warning) {
          warnings.push(pdfRes.warning);
        }
        const entryPath = dedupeZipPath(
          [...prefixSegments, `${safeBase}.pdf`].join("/"),
          usedPaths
        );
        zipEntries.push({ name: entryPath, data: pdfRes.buffer });
        fileCount += 1;
        totalBytes += pdfRes.buffer.length;
        return;
      }

      const ext = node.type === "epub" ? "epub" : node.type === "notebook" ? "rmdoc" : "pdf";
      const buf =
        resolveDocBinary(node, "native") ||
        createSamplePdf(node.name, [
          `Document ID: ${node.id}`,
          `Type: ${node.type || "document"}`,
        ]);
      const entryPath = dedupeZipPath(
        [...prefixSegments, `${safeBase}.${ext}`].join("/"),
        usedPaths
      );
      zipEntries.push({ name: entryPath, data: buf });
      fileCount += 1;
      totalBytes += buf.length;
    };

    for (const rootItem of requestedDocs) {
      visitNode(rootItem, []);
    }

    const archiveBase =
      requestedDocs.length === 1 && requestedDocs[0].isFolder
        ? sanitizeZipSegment(requestedDocs[0].name, "documents")
        : mode === "pdf"
          ? "rmfakecloud-pdf-export"
          : "rmfakecloud-export";

    return {
      ok: true,
      isArchive: true,
      archiveFilename: `${archiveBase}.zip`,
      zipEntries,
      fileCount,
      folderCount,
      totalBytes,
      unsupported,
      warnings,
    };
  }

  uiApi.post("/documents/export/preflight", (req: AuthedRequest, res) => {
    const uid = req.currentUser!.id;
    const rawIds = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : [];
    const mode = req.body?.mode === "pdf" ? "pdf" : "native";
    if (rawIds.length === 0 || rawIds.length > 1000) {
      res.status(400).json({ error: "Provide between 1 and 1000 item IDs." });
      return;
    }

    const plan = buildExportBundle(uid, rawIds, mode);
    if (!plan.ok && plan.unsupported.length === 0) {
      res.status(404).json({ error: plan.error || "Items not found." });
      return;
    }

    res.json({
      ok: plan.ok && (plan.fileCount > 0 || plan.folderCount > 0),
      isArchive: plan.isArchive,
      archiveFilename: plan.archiveFilename,
      fileCount: plan.fileCount,
      folderCount: plan.folderCount,
      totalBytes: plan.totalBytes,
      unsupported: plan.unsupported,
      warnings: plan.warnings,
    });
  });

  uiApi.post("/documents/download", (req: AuthedRequest, res) => {
    const uid = req.currentUser!.id;
    const rawIds = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : [];
    const mode = req.body?.mode === "pdf" ? "pdf" : "native";
    if (rawIds.length === 0 || rawIds.length > 1000) {
      res.status(400).json({ error: "Provide between 1 and 1000 item IDs." });
      return;
    }

    const plan = buildExportBundle(uid, rawIds, mode);
    if (!plan.ok) {
      const status = plan.unsupported.length > 0 ? 422 : 404;
      res.status(status).json({
        error: plan.error || "Export failed.",
        unsupported: plan.unsupported,
      });
      return;
    }

    if (!plan.isArchive && plan.singleFile) {
      const ext = path.posix.extname(plan.singleFile.filename).slice(1) || "pdf";
      const stem = plan.singleFile.filename.slice(0, -(ext.length + 1)) || "document";
      const safeNames = sanitizeDownloadFilename(stem, ext);
      res.setHeader("Content-Type", plan.singleFile.contentType);
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="${safeNames.ascii}"; filename*=UTF-8''${safeNames.utf8}`
      );
      res.setHeader("X-RMFC-Export-Filename", safeNames.ascii);
      if (plan.warnings.length > 0) {
        res.setHeader(
          "X-RMFC-Export-Warnings",
          encodeURIComponent(JSON.stringify({ warnings: plan.warnings, unsupported: [] }))
        );
      }
      res.send(plan.singleFile.buffer);
      return;
    }

    if (mode === "pdf" && plan.fileCount === 0) {
      res.status(422).json({
        error: "None of the selected items could be exported as PDF.",
        unsupported: plan.unsupported,
      });
      return;
    }

    const combinedEntries = [...plan.zipEntries];
    if (plan.unsupported.length > 0 || plan.warnings.length > 0) {
      const reportLines = [
        "rmfakecloud Export Notes",
        "========================",
        "",
        ...plan.warnings.map((w) => `Note: ${w}`),
        ...(plan.unsupported.length > 0
          ? [
              "",
              "Skipped items (not convertible to PDF):",
              ...plan.unsupported.map((u) => `- ${u.path}: ${u.reason}`),
            ]
          : []),
        "",
      ];
      combinedEntries.push({
        name: "_export_notes.txt",
        data: Buffer.from(reportLines.join("\n"), "utf8"),
      });
    }

    const zipBuffer = buildZipBuffer(combinedEntries);
    const zipStem = plan.archiveFilename.replace(/\.zip$/i, "");
    const safeNames = sanitizeDownloadFilename(zipStem, "zip");
    res.setHeader("Content-Type", "application/zip");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${safeNames.ascii}"; filename*=UTF-8''${safeNames.utf8}`
    );
    res.setHeader("X-RMFC-Export-Filename", safeNames.ascii);
    if (plan.unsupported.length > 0 || plan.warnings.length > 0) {
      res.setHeader(
        "X-RMFC-Export-Warnings",
        encodeURIComponent(
          JSON.stringify({
            warnings: plan.warnings,
            unsupported: plan.unsupported,
          })
        )
      );
    }
    res.send(zipBuffer);
  });

  uiApi.post("/documents/upload/preflight", (req: AuthedRequest, res) => {
    const uid = req.currentUser!.id;
    const rawParent = String(req.body?.parentId ?? req.body?.parent ?? "").trim();
    const targetParentId = rawParent === "root" ? "" : rawParent;
    if (targetParentId === "trash") {
      res.status(400).json({ error: "Cannot upload folders into Trash." });
      return;
    }
    if (targetParentId !== "") {
      const targetFolder = docs.get(targetParentId);
      if (!targetFolder || targetFolder.userId !== uid || !targetFolder.isFolder) {
        res.status(404).json({ error: "Destination folder was not found." });
        return;
      }
    }

    const folderPaths = Array.isArray(req.body?.folderPaths)
      ? req.body.folderPaths.map(String)
      : [];
    const filePaths = Array.isArray(req.body?.filePaths)
      ? req.body.filePaths.map(String)
      : [];

    const conflictingFolders: Array<{
      path: string;
      name: string;
      existingId: string;
      suggestedName: string;
      isTopLevel: boolean;
    }> = [];
    const conflictingFiles: Array<{
      path: string;
      name: string;
      existingId: string;
      suggestedName: string;
    }> = [];
    const seenFolderConflictKeys = new Set<string>();

    // Inspect folder segments along all provided paths
    const allFolderChains: Array<{ rawPath: string; segments: string[] }> = [];
    for (const fp of folderPaths) {
      const check = validateRelativeUploadPath(fp, { isFolderOnly: true });
      if (!check.ok) {
        res.status(400).json({ error: check.error });
        return;
      }
      allFolderChains.push({ rawPath: fp, segments: check.folderSegments });
    }
    for (const filePath of filePaths) {
      const check = validateRelativeUploadPath(filePath);
      if (!check.ok) {
        res.status(400).json({ error: check.error });
        return;
      }
      if (check.folderSegments.length > 0) {
        allFolderChains.push({
          rawPath: check.folderSegments.join("/"),
          segments: check.folderSegments,
        });
      }
    }

    for (const chain of allFolderChains) {
      let currParent = targetParentId;
      for (let i = 0; i < chain.segments.length; i += 1) {
        const seg = chain.segments[i];
        const existingFolder = Array.from(docs.values()).find(
          (d) =>
            d.userId === uid &&
            d.isFolder &&
            d.parentId === currParent &&
            d.name.toLowerCase() === seg.toLowerCase()
        );
        if (!existingFolder) break;
        const partialPath = chain.segments.slice(0, i + 1).join("/");
        const key = `${currParent}:${seg.toLowerCase()}`;
        if (!seenFolderConflictKeys.has(key)) {
          seenFolderConflictKeys.add(key);
          conflictingFolders.push({
            path: partialPath,
            name: seg,
            existingId: existingFolder.id,
            suggestedName: findNonCollidingEntryName(uid, currParent, seg, true),
            isTopLevel: i === 0,
          });
        }
        currParent = existingFolder.id;
      }
    }

    for (const filePath of filePaths) {
      const check = validateRelativeUploadPath(filePath);
      if (!check.ok) continue;
      let currParent = targetParentId;
      let chainExists = true;
      for (const seg of check.folderSegments) {
        const existingFolder = Array.from(docs.values()).find(
          (d) =>
            d.userId === uid &&
            d.isFolder &&
            d.parentId === currParent &&
            d.name.toLowerCase() === seg.toLowerCase()
        );
        if (!existingFolder) {
          chainExists = false;
          break;
        }
        currParent = existingFolder.id;
      }
      if (!chainExists) continue;

      const ext = path.posix.extname(check.fileName).toLowerCase();
      if (!ALLOWED_EXTENSIONS.has(ext)) continue;
      const baseName = check.fileName.slice(0, -ext.length);
      const existingDoc = Array.from(docs.values()).find(
        (d) =>
          d.userId === uid &&
          !d.isFolder &&
          d.parentId === currParent &&
          d.name.toLowerCase() === baseName.toLowerCase()
      );
      if (existingDoc) {
        conflictingFiles.push({
          path: filePath,
          name: baseName,
          existingId: existingDoc.id,
          suggestedName: findNonCollidingEntryName(uid, currParent, baseName, false),
        });
      }
    }

    res.json({
      hasConflicts: conflictingFolders.length > 0 || conflictingFiles.length > 0,
      conflictingFolders,
      conflictingFiles,
    });
  });

  uiApi.post(
    "/documents/upload-folder",
    folderUpload.array("file"),
    (req: AuthedRequest, res) => {
      const uid = req.currentUser!.id;
      const rawParent = String(
        req.body?.parentId ?? req.body?.parent ?? req.body?.folder ?? ""
      ).trim();
      const targetParentId = rawParent === "root" ? "" : rawParent;
      if (targetParentId === "trash") {
        res.status(400).json({ error: "Cannot upload folders into Trash." });
        return;
      }
      if (targetParentId !== "") {
        const targetFolder = docs.get(targetParentId);
        if (!targetFolder || targetFolder.userId !== uid || !targetFolder.isFolder) {
          res.status(404).json({ error: "Destination folder was not found." });
          return;
        }
      }

      const conflictStrategy =
        req.body?.conflictStrategy === "rename"
          ? "rename"
          : req.body?.conflictStrategy === "merge"
            ? "merge"
            : "ask";
      const fileConflictStrategy =
        req.body?.fileConflictStrategy === "overwrite"
          ? "overwrite"
          : req.body?.fileConflictStrategy === "skip"
            ? "skip"
            : "rename";

      const files = (req.files as Express.Multer.File[]) || [];
      let parsedPaths: string[] = [];
      let parsedEmptyDirs: string[] = [];
      try {
        if (typeof req.body?.paths === "string" && req.body.paths.trim()) {
          const raw = JSON.parse(req.body.paths);
          if (!Array.isArray(raw)) throw new Error("paths must be an array");
          parsedPaths = raw.map(String);
        } else if (Array.isArray(req.body?.paths)) {
          parsedPaths = req.body.paths.map(String);
        }
        if (typeof req.body?.emptyDirs === "string" && req.body.emptyDirs.trim()) {
          const rawDirs = JSON.parse(req.body.emptyDirs);
          if (!Array.isArray(rawDirs)) throw new Error("emptyDirs must be an array");
          parsedEmptyDirs = rawDirs.map(String);
        } else if (Array.isArray(req.body?.emptyDirs)) {
          parsedEmptyDirs = req.body.emptyDirs.map(String);
        }
      } catch {
        res.status(400).json({ error: "Invalid paths or emptyDirs manifest." });
        return;
      }

      if (files.length === 0 && parsedEmptyDirs.length === 0) {
        res.status(400).json({ error: "No files or folders supplied in upload." });
        return;
      }
      if (parsedPaths.length > 0 && parsedPaths.length !== files.length) {
        res.status(400).json({ error: "Upload paths manifest length mismatch." });
        return;
      }

      const uploadTags = normalizeTags([
        ...normalizeTags(req.get("x-rmfc-tags")),
        ...normalizeTags(req.body?.tags),
      ]);

      // Phase 1: Validate every single file and path BEFORE modifying any state or disk
      interface ValidatedUploadFile {
        folderSegments: string[];
        baseName: string;
        docType: "pdf" | "epub" | "notebook";
        buffer: Buffer;
        size: number;
      }
      const validatedFiles: ValidatedUploadFile[] = [];
      for (let i = 0; i < files.length; i += 1) {
        const file = files[i];
        const relPath = parsedPaths.length > 0 ? parsedPaths[i] : String(file.originalname || "");
        const pathCheck = validateRelativeUploadPath(relPath);
        if (!pathCheck.ok) {
          res.status(400).json({ error: pathCheck.error });
          return;
        }
        const ext = path.posix.extname(pathCheck.fileName).toLowerCase();
        if (!ALLOWED_EXTENSIONS.has(ext)) {
          res.status(400).json({
            error: `Unsupported file "${pathCheck.fileName}". Allowed extensions: .pdf, .epub, .rmdoc, .zip`,
          });
          return;
        }
        if (!validateUploadMagicBytes(ext, file.buffer)) {
          res.status(400).json({
            error: `File "${pathCheck.fileName}" content does not match its declared type.`,
          });
          return;
        }
        const rawBaseName = pathCheck.fileName.slice(0, -ext.length);
        const nameCheck = validateSafeEntryName(rawBaseName, "Document name");
        if (!nameCheck.ok) {
          res.status(400).json({ error: nameCheck.error });
          return;
        }
        const docType: "pdf" | "epub" | "notebook" =
          ext === ".epub"
            ? "epub"
            : ext === ".rmdoc" || ext === ".zip"
              ? "notebook"
              : "pdf";

        validatedFiles.push({
          folderSegments: pathCheck.folderSegments,
          baseName: nameCheck.value,
          docType,
          buffer: file.buffer,
          size: file.size,
        });
      }

      const validatedEmptyDirs: string[][] = [];
      for (const dirPath of parsedEmptyDirs) {
        const dirCheck = validateRelativeUploadPath(dirPath, { isFolderOnly: true });
        if (!dirCheck.ok) {
          res.status(400).json({ error: dirCheck.error });
          return;
        }
        validatedEmptyDirs.push(dirCheck.folderSegments);
      }

      // Phase 2: Stage folders and documents with conflict strategy
      const now = new Date().toISOString();
      const stagedFolders: DocRecord[] = [];
      const stagedNewDocs: DocRecord[] = [];
      const stagedOverwrites: Array<{ prev: DocRecord; next: DocRecord }> = [];
      const skippedFiles: string[] = [];

      // Map of logical relative folder path (lower) -> resolved DocRecord folder ID
      const logicalFolderIdMap = new Map<string, string>();
      // Track folder names staged under each parentId so rename strategy avoids self-collisions
      const stagedFolderNamesByParent = new Map<string, Set<string>>();
      const stagedDocNamesByParent = new Map<string, Set<string>>();
      // Track renamed top-level segments in rename mode so sibling files share the renamed root
      const renamedSegmentMap = new Map<string, string>();

      const getTakenFolders = (parentId: string): Set<string> => {
        const set = stagedFolderNamesByParent.get(parentId) || new Set<string>();
        stagedFolderNamesByParent.set(parentId, set);
        return set;
      };
      const getTakenDocs = (parentId: string): Set<string> => {
        const set = stagedDocNamesByParent.get(parentId) || new Set<string>();
        stagedDocNamesByParent.set(parentId, set);
        return set;
      };

      const ensureFolderChain = (segments: string[]): { ok: true; folderId: string } | { ok: false; error: string } => {
        let currParent = targetParentId;
        const resolvedSegs: string[] = [];

        for (let i = 0; i < segments.length; i += 1) {
          const origSeg = segments[i];
          const logicalKey = [...segments.slice(0, i + 1)]
            .map((s) => s.toLowerCase())
            .join("/");

          if (logicalFolderIdMap.has(logicalKey)) {
            currParent = logicalFolderIdMap.get(logicalKey)!;
            resolvedSegs.push(origSeg);
            continue;
          }

          let effectiveSeg = renamedSegmentMap.get(logicalKey) || origSeg;
          const existingFolder = Array.from(docs.values()).find(
            (d) =>
              d.userId === uid &&
              d.isFolder &&
              d.parentId === currParent &&
              d.name.toLowerCase() === effectiveSeg.toLowerCase()
          );

          if (existingFolder) {
            if (conflictStrategy === "ask") {
              return {
                ok: false,
                error: `Folder "${effectiveSeg}" already exists in the destination.`,
              };
            }
            if (conflictStrategy === "rename") {
              effectiveSeg = findNonCollidingEntryName(
                uid,
                currParent,
                effectiveSeg,
                true,
                getTakenFolders(currParent)
              );
              renamedSegmentMap.set(logicalKey, effectiveSeg);
            } else {
              // merge
              logicalFolderIdMap.set(logicalKey, existingFolder.id);
              currParent = existingFolder.id;
              resolvedSegs.push(existingFolder.name);
              continue;
            }
          }

          const newFolderId = crypto.randomUUID();
          const newFolder: DocRecord = {
            id: newFolderId,
            userId: uid,
            name: effectiveSeg,
            parentId: currParent,
            isFolder: true,
            type: "",
            lastModified: now,
            size: 0,
            tags: [],
          };
          stagedFolders.push(newFolder);
          getTakenFolders(currParent).add(effectiveSeg.toLowerCase());
          logicalFolderIdMap.set(logicalKey, newFolderId);
          currParent = newFolderId;
          resolvedSegs.push(effectiveSeg);
        }

        return { ok: true, folderId: currParent };
      };

      for (const dirSegs of validatedEmptyDirs) {
        const folderRes = ensureFolderChain(dirSegs);
        if (!folderRes.ok) {
          res.status(409).json({ error: folderRes.error });
          return;
        }
      }

      for (const item of validatedFiles) {
        const folderRes = ensureFolderChain(item.folderSegments);
        if (!folderRes.ok) {
          res.status(409).json({ error: folderRes.error });
          return;
        }
        const destFolderId = folderRes.folderId;
        const takenDocs = getTakenDocs(destFolderId);

        const existingDoc = Array.from(docs.values()).find(
          (d) =>
            d.userId === uid &&
            !d.isFolder &&
            d.parentId === destFolderId &&
            d.name.toLowerCase() === item.baseName.toLowerCase()
        );

        let finalDocName = item.baseName;
        if (existingDoc || takenDocs.has(item.baseName.toLowerCase())) {
          if (conflictStrategy === "ask" && existingDoc) {
            res.status(409).json({
              error: `Document "${item.baseName}" already exists in the destination.`,
              docId: existingDoc.id,
            });
            return;
          }
          if (existingDoc && fileConflictStrategy === "skip") {
            skippedFiles.push(item.baseName);
            continue;
          }
          if (existingDoc && fileConflictStrategy === "overwrite") {
            const snapshot: DocRecord = {
              ...existingDoc,
              tags: [...existingDoc.tags],
            };
            const updated: DocRecord = {
              ...existingDoc,
              type: item.docType,
              lastModified: now,
              size: item.size,
              content: item.buffer,
              tags: uploadTags.length > 0 ? uploadTags : existingDoc.tags,
            };
            stagedOverwrites.push({ prev: snapshot, next: updated });
            takenDocs.add(updated.name.toLowerCase());
            continue;
          }
          // Default safe non-destructive rename
          finalDocName = findNonCollidingEntryName(
            uid,
            destFolderId,
            item.baseName,
            false,
            takenDocs
          );
        }

        const newDoc: DocRecord = {
          id: crypto.randomUUID(),
          userId: uid,
          name: finalDocName,
          parentId: destFolderId,
          isFolder: false,
          type: item.docType,
          lastModified: now,
          size: item.size,
          tags: uploadTags,
          content: item.buffer,
        };
        takenDocs.add(finalDocName.toLowerCase());
        stagedNewDocs.push(newDoc);
      }

      // Phase 3: Atomic persistence with rollback on failure
      const committedNewIds: string[] = [];
      const committedOverwritePrevs: DocRecord[] = [];
      try {
        for (const folderRec of stagedFolders) {
          docs.set(folderRec.id, folderRec);
          committedNewIds.push(folderRec.id);
          store?.saveDocMetadataOnly(folderRec);
        }
        for (const docRec of stagedNewDocs) {
          docs.set(docRec.id, docRec);
          committedNewIds.push(docRec.id);
          store?.saveDocBinaryAndMeta(docRec);
        }
        for (const ow of stagedOverwrites) {
          committedOverwritePrevs.push(ow.prev);
          docs.set(ow.next.id, ow.next);
          store?.saveDocBinaryAndMeta(ow.next);
        }
        store?.saveDocsMeta(docs);
        try {
          sync15.applyWebChanges(uid, {
            upserts: [
              ...stagedFolders.map((doc) => ({ doc, includeBinary: false })),
              ...stagedNewDocs.map((doc) => ({ doc, includeBinary: true })),
              ...stagedOverwrites.map((ow) => ({ doc: ow.next, includeBinary: true })),
            ],
          });
        } catch (syncErr) {
          console.warn(
            `[sync15] Failed to update hash tree after folder upload: ${
              syncErr instanceof Error ? syncErr.message : String(syncErr)
            }`
          );
        }
        if (store) {
          for (const docRec of stagedNewDocs) {
            docRec.content = undefined;
          }
          for (const ow of stagedOverwrites) {
            ow.next.content = undefined;
          }
        }
      } catch (err) {
        for (const id of committedNewIds) {
          docs.delete(id);
          removeDocFiles(id);
        }
        for (const prev of committedOverwritePrevs) {
          docs.set(prev.id, prev);
          try {
            store?.saveDocBinaryAndMeta(prev);
          } catch {
            // best effort restore
          }
        }
        try {
          store?.saveDocsMeta(docs);
        } catch {
          // ignore
        }
        res.status(500).json({ error: "Failed to persist uploaded folder atomically." });
        return;
      }

      res.status(201).json({
        createdFolders: stagedFolders.map((f) => ({
          id: f.id,
          name: f.name,
          parentId: f.parentId,
        })),
        createdFiles: [
          ...stagedNewDocs.map((d) => ({
            id: d.id,
            name: d.name,
            parentId: d.parentId,
            type: d.type,
            size: d.size,
          })),
          ...stagedOverwrites.map((o) => ({
            id: o.next.id,
            name: o.next.name,
            parentId: o.next.parentId,
            type: o.next.type,
            size: o.next.size,
          })),
        ],
        skippedFiles,
        targetParentId,
      });
    }
  );

  uiApi.delete("/documents/:docid", (req: AuthedRequest, res) => {
    const uid = req.currentUser!.id;
    const docId = req.params.docid;
    const target = docs.get(docId);
    if (!target || target.userId !== uid) {
      res.status(404).json({ error: "Document not found" });
      return;
    }

    const toDelete = new Set<string>([docId]);
    let added = true;
    while (added) {
      added = false;
      for (const d of docs.values()) {
        if (d.userId === uid && toDelete.has(d.parentId) && !toDelete.has(d.id)) {
          toDelete.add(d.id);
          added = true;
        }
      }
    }
    for (const id of toDelete) {
      docs.delete(id);
      removeDocFiles(id);
    }
    persistDocsMeta();
    try {
      sync15.applyWebChanges(uid, { deletes: Array.from(toDelete) });
    } catch (syncErr) {
      console.warn(
        `[sync15] Failed to remove deleted docs from hash tree: ${
          syncErr instanceof Error ? syncErr.message : String(syncErr)
        }`
      );
    }
    res.sendStatus(200);
  });

  uiApi.post("/folders", (req: AuthedRequest, res) => {
    const uid = req.currentUser!.id;
    const rawParent = String(req.body?.parentId || "").trim();
    const parentId = rawParent === "root" ? "" : rawParent;
    if (parentId !== "") {
      if (parentId === "trash") {
        res.status(400).json({ error: "Cannot create folders inside Trash" });
        return;
      }
      const parentFolder = docs.get(parentId);
      if (!parentFolder || parentFolder.userId !== uid || !parentFolder.isFolder) {
        res.status(400).json({ error: "Invalid parent folder" });
        return;
      }
    }

    const nameCheck = validateSafeEntryName(
      String(req.body?.name ?? "New Folder"),
      "Folder name"
    );
    if (!nameCheck.ok) {
      res.status(400).json({ error: nameCheck.error });
      return;
    }
    const name = nameCheck.value;
    const id = crypto.randomUUID();
    const now = new Date().toISOString();

    const folder: DocRecord = {
      id,
      userId: uid,
      name,
      parentId,
      isFolder: true,
      type: "",
      lastModified: now,
      size: 0,
      tags: [],
    };
    docs.set(id, folder);
    persistDoc(folder, false);
    res.json({
      ID: id,
      id,
      name,
      isFolder: true,
      children: [],
      lastModified: now,
      tags: [],
    });
  });

  async function validateIntegrationRecord(integration: IntegrationRecord): Promise<string | null> {
    if (integration.Provider === "localfs") {
      return "Local filesystem integration is disabled in hosted environments for security.";
    }
    if (!ALLOWED_PROVIDERS.has(integration.Provider)) {
      return "Unsupported integration provider.";
    }
    const nameCheck = validateSafeEntryName(integration.Name, "Integration name");
    if (!nameCheck.ok) {
      return nameCheck.error;
    }
    integration.Name = nameCheck.value;

    if (integration.Provider === "webdav" || integration.Provider === "ics") {
      if (!integration.Address) return "Server or calendar URL is required.";
      const urlCheck = await validateOutboundUrl(integration.Address, ["http:", "https:"]);
      if (!urlCheck.ok) return urlCheck.error;
    } else if (integration.Provider === "ftp") {
      if (!integration.Address) return "FTP server URL is required.";
      const urlCheck = await validateOutboundUrl(integration.Address, [
        "ftp:",
        "ftps:",
        "http:",
        "https:",
      ]);
      if (!urlCheck.ok) return urlCheck.error;
    } else if (integration.Provider === "webhook") {
      if (!integration.Endpoint) return "Webhook endpoint URL is required.";
      const urlCheck = await validateOutboundUrl(integration.Endpoint, ["http:", "https:"]);
      if (!urlCheck.ok) return urlCheck.error;
    } else if (integration.Provider === "dropbox") {
      if (!integration.Accesstoken) return "Access token is required.";
    }
    return null;
  }

  // Integrations (owner-scoped + SSRF guarded + secret redacted)
  uiApi.get("/integrations", (req: AuthedRequest, res) => {
    const user = req.currentUser!;
    res.json(user.integrations.map(toPublicIntegration));
  });

  uiApi.post("/integrations", async (req: AuthedRequest, res) => {
    const user = req.currentUser!;
    const integration = normalizeIntegrationFields(req.body || {});
    if (integration.Provider === "localfs") {
      res.status(403).json({
        error:
          "Local filesystem integration is disabled in hosted environments for security. Choose WebDAV, FTP, Dropbox, Webhook, or ICS Calendar instead.",
      });
      return;
    }
    const validationErr = await validateIntegrationRecord(integration);
    if (validationErr) {
      res.status(400).json({ error: validationErr });
      return;
    }
    user.integrations.push(integration);
    persistUsers();
    res.json(toPublicIntegration(integration));
  });

  uiApi.get("/integrations/:intid", (req: AuthedRequest, res) => {
    const user = req.currentUser!;
    const found = user.integrations.find((i) => i.ID === req.params.intid);
    if (!found) {
      res.sendStatus(404);
      return;
    }
    res.json(toPublicIntegration(found));
  });

  uiApi.put("/integrations/:intid", async (req: AuthedRequest, res) => {
    const user = req.currentUser!;
    const idx = user.integrations.findIndex((i) => i.ID === req.params.intid);
    if (idx === -1) {
      res.sendStatus(404);
      return;
    }
    const previous = user.integrations[idx];
    const updated = normalizeIntegrationFields(req.body || {}, req.params.intid, previous);
    if (updated.Provider === "localfs") {
      res.status(403).json({
        error:
          "Local filesystem integration is disabled in hosted environments for security.",
      });
      return;
    }
    const validationErr = await validateIntegrationRecord(updated);
    if (validationErr) {
      res.status(400).json({ error: validationErr });
      return;
    }
    user.integrations[idx] = updated;
    persistUsers();
    res.json(toPublicIntegration(updated));
  });

  uiApi.delete("/integrations/:intid", (req: AuthedRequest, res) => {
    const user = req.currentUser!;
    const idx = user.integrations.findIndex((i) => i.ID === req.params.intid);
    if (idx === -1) {
      res.sendStatus(404);
      return;
    }
    user.integrations.splice(idx, 1);
    persistUsers();
    res.sendStatus(202);
  });

  uiApi.get("/integrations/:intid/explore/*splat", (_req, res) => {
    res.status(501).json({ error: "Not yet migrated" });
  });
  uiApi.get("/integrations/:intid/metadata/*splat", (_req, res) => {
    res.status(501).json({ error: "Not yet migrated" });
  });
  uiApi.get("/integrations/:intid/download/*splat", (_req, res) => {
    res.status(501).json({ error: "Not yet migrated" });
  });

  // Screenshare signaling endpoints (authenticated)
  uiApi.get("/screenshare/room", (_req, res) => {
    res.status(404).json({ error: "no active room" });
  });
  uiApi.get("/screenshare/room/:roomId", (req, res) => {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(req.params.roomId)) {
      res.status(400).json({ error: "invalid room id" });
      return;
    }
    res.status(404).json({ error: "room not found" });
  });
  uiApi.get("/screenshare/offer", (_req, res) => {
    res.status(404).json({ error: "no active room" });
  });
  uiApi.post("/screenshare/room/:roomId/answer", (req, res) => {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(req.params.roomId)) {
      res.status(400).json({ error: "invalid room id" });
      return;
    }
    res.status(404).json({ error: "room not found" });
  });
  uiApi.delete("/screenshare/room/:roomId", (req, res) => {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(req.params.roomId)) {
      res.status(400).json({ error: "invalid room id" });
      return;
    }
    res.sendStatus(204);
  });

  // Admin routes
  uiApi.get("/users", adminMiddleware, (_req, res) => {
    res.json(Array.from(users.values()).map(toViewUser));
  });

  uiApi.get("/users/:userid", adminMiddleware, (req, res) => {
    const u = users.get(req.params.userid);
    if (!u) {
      res.status(404).json({ error: "User not found" });
      return;
    }
    res.json({
      ...toViewUser(u),
      integrations: u.integrations.map((i) => i.Name),
    });
  });

  uiApi.post("/users", adminMiddleware, (req, res) => {
    const userid = sanitizeUid(String(req.body?.userid || ""));
    const email = String(req.body?.email || "").trim();
    const newPassword = String(
      req.body?.newPassword || req.body?.newpassword || ""
    );
    if (!userid) {
      res.status(400).json({ error: "Valid User ID is required" });
      return;
    }
    if (!email || !validateEmailFormat(email)) {
      res.status(400).json({ error: "Valid email address is required" });
      return;
    }
    const pwdErr = validatePasswordPolicy(newPassword);
    if (pwdErr) {
      res.status(400).json({ error: pwdErr });
      return;
    }
    if (users.has(userid)) {
      res.status(400).json({ error: "User already exists" });
      return;
    }
    const user: UserRecord = {
      id: userid,
      email,
      name: userid,
      passwordHash: hashPassword(newPassword),
      isAdmin: false,
      sync15: true,
      createdAt: new Date().toISOString(),
      integrations: [],
      devices: [],
    };
    users.set(user.id, user);
    persistUsers();
    seedUserDocuments(user.id);
    res.sendStatus(201);
  });

  uiApi.put("/users", adminMiddleware, (req, res) => {
    const userid = String(req.body?.userid || "");
    const user = users.get(userid);
    if (!user) {
      res.status(404).json({ error: "User not found" });
      return;
    }
    if (typeof req.body?.email === "string" && req.body.email.trim()) {
      const email = req.body.email.trim();
      if (!validateEmailFormat(email)) {
        res.status(400).json({ error: "Valid email address is required" });
        return;
      }
      user.email = email;
    }
    const newPassword = req.body?.newPassword || req.body?.newpassword;
    if (typeof newPassword === "string" && newPassword.length > 0) {
      const pwdErr = validatePasswordPolicy(newPassword);
      if (pwdErr) {
        res.status(400).json({ error: pwdErr });
        return;
      }
      user.passwordHash = hashPassword(newPassword);
    }
    persistUsers();
    res.sendStatus(202);
  });

  uiApi.delete("/users/:userid", adminMiddleware, (req: AuthedRequest, res) => {
    const targetId = req.params.userid;
    if (targetId === req.currentUser!.id) {
      res.status(400).json({ error: "Cannot delete the currently signed-in account" });
      return;
    }
    if (!users.has(targetId)) {
      res.status(404).json({ error: "User not found" });
      return;
    }
    users.delete(targetId);
    persistUsers();
    let docsChanged = false;
    for (const [docId, doc] of docs.entries()) {
      if (doc.userId === targetId) {
        docs.delete(docId);
        removeDocFiles(docId);
        docsChanged = true;
      }
    }
    if (docsChanged) persistDocsMeta();
    let codesChanged = false;
    for (const [code, rec] of pairingCodes.entries()) {
      if (rec.userId === targetId) {
        pairingCodes.delete(code);
        codesChanged = true;
      }
    }
    if (codesChanged) persistPairingCodes();
    let resetsChanged = false;
    for (const [reqId, rec] of passcodeResets.entries()) {
      if (rec.UserID === targetId) {
        passcodeResets.delete(reqId);
        resetsChanged = true;
      }
    }
    if (resetsChanged) persistPasscodeResets();
    res.sendStatus(202);
  });

  // Download ready-to-use Manifest V3 Chrome extension pre-configured for this server & user
  const downloadExtensionHandler = (req: AuthedRequest, res: Response) => {
    const user = req.currentUser!;
    const source = req.method === "POST" && req.body && typeof req.body === "object"
      ? req.body
      : req.query || {};

    const rawBaseUrl = String(source.baseUrl || "").trim().replace(/\/+$/, "");
    let baseUrl = "";
    if (rawBaseUrl) {
      try {
        const parsed = new URL(rawBaseUrl);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          res.status(400).json({ error: "Server URL must start with https:// or http://." });
          return;
        }
        baseUrl = `${parsed.protocol}//${parsed.host}`;
      } catch {
        res.status(400).json({ error: "Invalid server Base URL." });
        return;
      }
    } else {
      const envStorage = (process.env.STORAGE_URL || "").trim();
      if (envStorage) {
        try {
          const parsed = new URL(envStorage);
          if ((parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.host) {
            baseUrl = `${parsed.protocol}//${parsed.host}`;
          }
        } catch {
          // fall back to request origin
        }
      }
      if (!baseUrl) {
        const proto =
          req.secure || String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim() === "https"
            ? "https"
            : "http";
        const host = getRequestHost(req) || `localhost:${PORT}`;
        baseUrl = `${proto}://${host}`;
      }
    }

    const uploadPath = String(source.uploadPath || "/api/v1/upload").trim() || "/api/v1/upload";
    if (!uploadPath.startsWith("/") || /\s/.test(uploadPath)) {
      res.status(400).json({ error: "Upload path must start with '/' and contain no spaces." });
      return;
    }

    const rawDefaultFolder = String(source.defaultFolder || "").trim();
    if (rawDefaultFolder.includes("..") || /[\0\x00-\x1f\x7f<>:"|?*]/.test(rawDefaultFolder)) {
      res.status(400).json({ error: "Default folder path contains invalid characters." });
      return;
    }
    const collapsedFolder = rawDefaultFolder
      .replace(/\\/g, "/")
      .replace(/\/{2,}/g, "/")
      .replace(/\/+$/, "");
    const defaultFolder =
      !collapsedFolder || collapsedFolder === "/"
        ? ""
        : collapsedFolder.startsWith("/")
          ? collapsedFolder
          : `/${collapsedFolder}`;

    const requestedAuthMode = String(source.authMode || "bearer").trim().toLowerCase();
    const authMode: "bearer" | "cookie" | "header" =
      requestedAuthMode === "cookie" || requestedAuthMode === "header"
        ? requestedAuthMode
        : "bearer";

    const rawHeaderName = String(
      source.authHeaderName ||
        process.env.RMFC_AUTH_HEADER_NAME ||
        persistedConfig.authHeaderName ||
        "X-Session-Token"
    ).trim();
    const authHeaderName = /^[A-Za-z0-9-]+$/.test(rawHeaderName)
      ? rawHeaderName
      : "X-Session-Token";

    const httpMethod: "POST" | "PUT" =
      String(source.httpMethod || "POST").toUpperCase() === "PUT" ? "PUT" : "POST";
    const uploadFormat: "multipart" | "raw-pdf" =
      String(source.uploadFormat || "multipart") === "raw-pdf" ? "raw-pdf" : "multipart";

    const rawFileField = String(source.fileFieldName || "file").trim();
    const fileFieldName = /^[A-Za-z0-9_-]{1,64}$/.test(rawFileField) ? rawFileField : "file";
    const rawFolderField = String(source.folderFieldName || "parent").trim();
    const folderFieldName = /^[A-Za-z0-9_-]{1,64}$/.test(rawFolderField) ? rawFolderField : "parent";

    let authToken = "";
    if (authMode === "bearer" || authMode === "header") {
      const extClaims: WebClaims = {
        UserID: user.id,
        BrowserID: `ext-${crypto.randomUUID()}`,
        Email: user.email,
        scopes: user.sync15 ? "sync15" : "",
        Roles: user.isAdmin ? [ADMIN_ROLE] : ["User"],
      };
      authToken = jwt.sign(extClaims, JWT_SECRET, {
        algorithm: "HS256",
        expiresIn: (process.env.EXTENSION_TOKEN_TTL || "180d") as jwt.SignOptions["expiresIn"],
        issuer: JWT_ISSUER,
        audience: [WEB_USAGE],
      });
    }

    const extensionSettings: PreconfiguredExtensionSettings = {
      baseUrl,
      uploadPath,
      httpMethod,
      uploadFormat,
      fileFieldName,
      folderFieldName,
      defaultFolder,
      authMode,
      authToken,
      authHeaderName,
      customHeaders: "",
      rememberLastFolder: true,
      lastUsedFolder: "",
    };

    try {
      const extensionDir = path.join(__dirname, "chrome-extension");
      const zipBuffer = buildConfiguredExtensionZip(extensionDir, extensionSettings, {
        username: user.id,
      });
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
      res.setHeader("Pragma", "no-cache");
      res.setHeader("Content-Type", "application/zip");
      res.setHeader(
        "Content-Disposition",
        'attachment; filename="rmfakecloud-pdf-pusher.zip"'
      );
      res.setHeader("X-RMFC-Extension-Configured", "true");
      res.send(zipBuffer);
    } catch (err) {
      console.error("[extension-download] Failed to package extension:", err);
      res.status(500).json({ error: "Unable to package Chrome extension archive." });
    }
  };

  uiApi.get("/extension/download", downloadExtensionHandler);
  uiApi.post("/extension/download", downloadExtensionHandler);

  app.use("/ui/api", uiApi);

  // Extension PDF upload endpoint (supports POST & PUT, multipart/form-data & raw application/pdf)
  const rawPdfBodyParser = express.raw({
    type: ["application/pdf", "application/octet-stream"],
    limit: "100mb",
  });
  const extensionUploadBodyMiddleware = (
    req: Request,
    res: Response,
    next: NextFunction
  ) => {
    const contentType = String(req.headers["content-type"] || "").toLowerCase();
    if (contentType.includes("multipart/form-data")) {
      upload.any()(req, res, next);
      return;
    }
    rawPdfBodyParser(req, res, next);
  };

  const extensionUploadHandler = (req: AuthedRequest, res: Response) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    const uid = req.currentUser!.id;
    const bodyObj =
      req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)
        ? (req.body as Record<string, unknown>)
        : {};
    const rawFolder = String(
      bodyObj.folder ??
        bodyObj.parent ??
        req.get("x-rmfc-folder") ??
        ""
    );
    const createMissingFolders =
      String(bodyObj.createMissingFolders ?? "true") !== "false";
    const overwrite = String(bodyObj.overwrite ?? "false") === "true";

    const resolved = resolveOrCreateFolderPath(uid, rawFolder, createMissingFolders);
    if (resolved.invalid) {
      res.status(400).json({ error: resolved.invalid });
      return;
    }
    if (resolved.notFound) {
      res.status(404).json({ error: "Target folder was not found" });
      return;
    }
    if (resolved.parentId === "trash") {
      res.status(400).json({ error: "Cannot upload files directly into Trash" });
      return;
    }

    const files = (req.files as Express.Multer.File[]) || [];
    let fileBuffer: Buffer;
    let fileSize: number;
    let requestedFilename: string;

    if (files.length > 0) {
      const file = files[0];
      fileBuffer = file.buffer;
      fileSize = file.size;
      requestedFilename = String(
        bodyObj.filename || file.originalname || "document.pdf"
      );
    } else if (Buffer.isBuffer(req.body) && req.body.length > 0) {
      fileBuffer = req.body;
      fileSize = req.body.length;
      requestedFilename = String(
        req.get("x-filename") || req.query?.filename || "document.pdf"
      );
    } else {
      res.status(400).json({ error: "No PDF file uploaded in form field 'file'" });
      return;
    }

    if (/[\0\x00-\x1f\x7f]/.test(requestedFilename)) {
      res.status(400).json({ error: "Invalid characters in filename" });
      return;
    }

    const strippedName = path.posix.basename(requestedFilename.replace(/\\/g, "/"));
    const ext = path.posix.extname(strippedName).toLowerCase() || ".pdf";
    if (!ALLOWED_EXTENSIONS.has(ext)) {
      res.status(400).json({
        error: "Unsupported file type. Allowed extensions: .pdf, .epub, .rmdoc, .zip",
      });
      return;
    }
    if (!validateUploadMagicBytes(ext, fileBuffer)) {
      res.status(422).json({
        error: "File content does not match a valid PDF document",
      });
      return;
    }
    const file = { buffer: fileBuffer, size: fileSize };

      const rawBaseName = strippedName.toLowerCase().endsWith(ext)
        ? strippedName.slice(0, -ext.length)
        : strippedName;
      const nameCheck = validateSafeEntryName(rawBaseName, "Document name");
      if (!nameCheck.ok) {
        res.status(400).json({ error: nameCheck.error });
        return;
      }

      let baseName = nameCheck.value;
      const existing = Array.from(docs.values()).find(
        (d) =>
          d.userId === uid &&
          d.parentId === resolved.parentId &&
          !d.isFolder &&
          d.name.toLowerCase() === baseName.toLowerCase()
      );

      const docType: "pdf" | "epub" | "notebook" =
        ext === ".epub"
          ? "epub"
          : ext === ".rmdoc" || ext === ".zip"
            ? "notebook"
            : "pdf";

      const normalizedFolder = rawFolder.trim()
        ? "/" + rawFolder.trim().replace(/^\/+|\/+$/g, "")
        : "/";

      const uploadTags = normalizeTags([
        ...normalizeTags(req.get("x-rmfc-tags")),
        ...normalizeTags(bodyObj.tags),
      ]);

      if (existing && overwrite) {
        existing.type = docType;
        existing.lastModified = new Date().toISOString();
        existing.size = file.size;
        existing.content = file.buffer;
        if (uploadTags.length > 0) {
          existing.tags = uploadTags;
        }
        persistDoc(existing, true);
        res.status(200).json({
          id: existing.id,
          name: existing.name,
          filename: `${existing.name}${ext}`,
          folder: normalizedFolder,
          type: existing.type,
          lastModified: existing.lastModified,
          size: existing.size,
          tags: normalizeTags(existing.tags),
        });
        return;
      }

      if (existing && !overwrite) {
        let suffix = 2;
        while (
          Array.from(docs.values()).some(
            (d) =>
              d.userId === uid &&
              d.parentId === resolved.parentId &&
              !d.isFolder &&
              d.name.toLowerCase() === `${baseName} (${suffix})`.toLowerCase()
          )
        ) {
          suffix += 1;
        }
        baseName = `${baseName} (${suffix})`;
      }

      const rec: DocRecord = {
        id: crypto.randomUUID(),
        userId: uid,
        name: baseName,
        parentId: resolved.parentId,
        isFolder: false,
        type: docType,
        lastModified: new Date().toISOString(),
        size: file.size,
        tags: uploadTags,
        content: file.buffer,
      };
      docs.set(rec.id, rec);
      persistDoc(rec, true);

      res.status(201).json({
        id: rec.id,
        name: rec.name,
        filename: `${rec.name}${ext}`,
        folder: normalizedFolder,
        type: rec.type,
        lastModified: rec.lastModified,
        size: rec.size,
        tags: rec.tags,
      });
  };

  app.post("/api/v1/upload", authMiddleware, extensionUploadBodyMiddleware, extensionUploadHandler);
  app.put("/api/v1/upload", authMiddleware, extensionUploadBodyMiddleware, extensionUploadHandler);

  // Authenticated tablet sync metadata routes (preserves tags across .metadata sync)
  app.get("/document-storage/json/2/docs", authMiddleware, (req: AuthedRequest, res) => {
    const uid = req.currentUser!.id;
    const requestedDocId = typeof req.query.doc === "string" ? req.query.doc.trim() : "";
    const host = getRequestHost(req);
    const proto = req.secure || req.headers["x-forwarded-proto"] === "https" ? "https" : "http";

    const list = Array.from(docs.values())
      .filter((d) => d.userId === uid && (!requestedDocId || d.id === requestedDocId))
      .map((d) => ({
        ID: d.id,
        Version: 1,
        Message: "",
        Success: true,
        BlobURLGet:
          !d.isFolder && host
            ? `${proto}://${host}/ui/api/documents/${encodeURIComponent(d.id)}`
            : "",
        BlobURLGetExpires: new Date(Date.now() + 3600 * 1000).toISOString(),
        ModifiedClient: d.lastModified,
        Type: d.isFolder ? "CollectionType" : "DocumentType",
        VissibleName: d.name,
        CurrentPage: 0,
        Bookmarked: false,
        Parent: d.parentId,
        Tags: normalizeTags(d.tags),
        tags: normalizeTags(d.tags),
      }));

    res.json(list);
  });

  app.put(
    "/document-storage/json/2/upload/update-status",
    authMiddleware,
    (req: AuthedRequest, res) => {
      const uid = req.currentUser!.id;
      const items = Array.isArray(req.body) ? req.body : [];
      const results: Array<{ ID: string; Version: number; Success: boolean; Message?: string }> = [];

      for (const item of items) {
        if (!item || typeof item !== "object" || !item.ID) continue;
        const id = String(item.ID);
        const existing = docs.get(id);
        if (!existing || existing.userId !== uid) {
          results.push({ ID: id, Version: 1, Success: false, Message: "Not found" });
          continue;
        }
        const nextName = item.VissibleName ?? item.visibleName ?? item.name;
        if (typeof nextName === "string" && nextName.trim()) {
          const check = validateSafeEntryName(nextName, "Document name");
          if (check.ok) existing.name = check.value;
        }
        if (item.Parent !== undefined || item.parent !== undefined || item.deleted === true) {
          const rawParent =
            item.deleted === true
              ? "trash"
              : String(item.Parent ?? item.parent ?? "").trim();
          if (rawParent === "" || rawParent === "root") {
            existing.parentId = "";
          } else if (rawParent === "trash") {
            existing.parentId = "trash";
          } else {
            const folder = docs.get(rawParent);
            if (folder && folder.userId === uid && folder.isFolder) {
              existing.parentId = rawParent;
            }
          }
        }
        if (item.tags !== undefined || item.Tags !== undefined) {
          existing.tags = normalizeTags(item.tags ?? item.Tags);
        }
        existing.lastModified = new Date().toISOString();
        persistDoc(existing, false);
        results.push({ ID: existing.id, Version: 1, Success: true });
      }

      res.json(results);
    }
  );

  app.get("/sync/v2/files/:docid/metadata", authMiddleware, (req: AuthedRequest, res) => {
    const uid = req.currentUser!.id;
    const doc = docs.get(req.params.docid);
    if (!doc || doc.userId !== uid) {
      res.sendStatus(404);
      return;
    }
    res.json(toRemarkableMetadata(doc));
  });

  app.put("/sync/v2/files/:docid/metadata", authMiddleware, (req: AuthedRequest, res) => {
    const uid = req.currentUser!.id;
    const doc = docs.get(req.params.docid);
    if (!doc || doc.userId !== uid) {
      res.sendStatus(404);
      return;
    }
    const body = req.body || {};
    if (typeof body.visibleName === "string" && body.visibleName.trim()) {
      const check = validateSafeEntryName(body.visibleName, "Document name");
      if (!check.ok) {
        res.status(400).json({ error: check.error });
        return;
      }
      doc.name = check.value;
    }
    if (body.parent !== undefined || body.deleted === true) {
      const nextParent =
        body.deleted === true ? "trash" : String(body.parent || "").trim();
      if (nextParent === "" || nextParent === "root") {
        doc.parentId = "";
      } else if (nextParent === "trash") {
        doc.parentId = "trash";
      } else {
        const folder = docs.get(nextParent);
        if (folder && folder.userId === uid && folder.isFolder) {
          doc.parentId = nextParent;
        }
      }
    }
    if (body.tags !== undefined) {
      doc.tags = normalizeTags(body.tags);
    }
    doc.lastModified = new Date().toISOString();
    persistDoc(doc, false);
    res.json(toRemarkableMetadata(doc));
  });

  // Upstream-compatible Sync 1.5 / v2 / v3 / v4 + HMAC-signed /blobstorage endpoints
  const SYNC_SCHEMA_VERSION = 3;
  const SIGNED_URL_TTL_SECONDS = 5 * 60;
  const rawBlobBodyParser = express.raw({ type: () => true, limit: "200mb" });

  function buildSignedBlobUrl(
    req: Request,
    uid: string,
    blobId: string,
    scope: "read" | "write"
  ): { url: string; expires: string } {
    const { storageUrl } = resolveCloudHost(req);
    const expUnix = Math.floor(Date.now() / 1000) + SIGNED_URL_TTL_SECONDS;
    const expStr = String(expUnix);
    const signature = signBlobUrlParams(JWT_SECRET, uid, blobId, expStr, scope);
    const qs = new URLSearchParams({
      uid,
      blobid: blobId,
      exp: expStr,
      signature,
      scope,
    });
    return {
      url: `${storageUrl}/blobstorage?${qs.toString()}`,
      expires: new Date(expUnix * 1000).toISOString(),
    };
  }

  function reconcileCommittedRoot(uid: string, rootHash: string) {
    try {
      const summary = sync15.reconcileTabletRootIntoDocs(uid, rootHash, docs, store);
      console.log(
        `[sync15] reconciled user=${uid} root=${rootHash.slice(0, 12)} changed=${summary.changed} unchanged=${summary.unchanged} removed=${summary.removed} ms=${summary.elapsedMs}`
      );
    } catch (err) {
      console.warn(
        `[sync15] Failed to reconcile committed root for user=${uid}: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
  }

  function sendStreamableBlob(
    res: Response,
    blobId: string,
    loaded: StreamableBlob
  ) {
    res.setHeader("x-goog-hash", `crc32c=${loaded.crc32c}`);
    if (blobId === "root") {
      res.setHeader("x-goog-generation", String(loaded.generation));
    }
    res.setHeader("Content-Length", String(loaded.size));
    res.setHeader("Content-Type", "application/octet-stream");
    if (loaded.kind === "buffer") {
      res.send(loaded.data);
      return;
    }
    const stream = fs.createReadStream(loaded.filePath, { highWaterMark: 256 * 1024 });
    res.on("close", () => {
      if (!stream.destroyed) {
        stream.destroy();
      }
    });
    stream.on("error", () => {
      if (!res.headersSent) {
        res.sendStatus(404);
      } else {
        res.destroy();
      }
    });
    stream.pipe(res);
  }

  // Signed-URL blob storage endpoints (no Bearer header — authenticated via HMAC query params)
  app.get("/blobstorage", async (req, res, next) => {
    try {
      const uid = String(req.query.uid || "");
      const rawBlobId = String(req.query.blobid || "");
      const exp = String(req.query.exp || "");
      const signature = String(req.query.signature || "");
      const scope = String(req.query.scope || "");

      const blobId = sanitizeBlobId(rawBlobId);
      if (!blobId) {
        res.sendStatus(400);
        return;
      }
      if (
        scope !== "read" ||
        !verifyBlobUrlParams(JWT_SECRET, uid, blobId, exp, signature, scope) ||
        !users.has(uid)
      ) {
        res.sendStatus(403);
        return;
      }

      const loaded = await sync15.loadBlobStreamable(uid, blobId);
      if (!loaded) {
        res.sendStatus(404);
        return;
      }

      sendStreamableBlob(res, blobId, loaded);
    } catch (err) {
      next(err);
    }
  });

  app.put("/blobstorage", rawBlobBodyParser, async (req, res, next) => {
    try {
      const uid = String(req.query.uid || "");
      const rawBlobId = String(req.query.blobid || "");
      const exp = String(req.query.exp || "");
      const signature = String(req.query.signature || "");
      const scope = String(req.query.scope || "");

      const blobId = sanitizeBlobId(rawBlobId);
      if (!blobId) {
        res.sendStatus(400);
        return;
      }
      if (
        scope !== "write" ||
        !verifyBlobUrlParams(JWT_SECRET, uid, blobId, exp, signature, scope) ||
        !users.has(uid)
      ) {
        res.sendStatus(403);
        return;
      }

      const data = Buffer.isBuffer(req.body)
        ? req.body
        : Buffer.from(typeof req.body === "string" ? req.body : "", "utf8");
      const genHeader = String(req.get("x-goog-if-generation-match") || "").trim();
      const expectedGen = genHeader ? Number.parseInt(genHeader, 10) || 0 : 0;

      const stored = await sync15.storeBlobAsync(uid, blobId, data, expectedGen);
      if (!stored.ok) {
        if (stored.conflict) {
          res.sendStatus(412);
          return;
        }
        res.status(400).json({ error: stored.error });
        return;
      }

      if (blobId === "root" && stored.hash) {
        reconcileCommittedRoot(uid, stored.hash);
      }

      res.setHeader("x-goog-generation", String(stored.generation));
      res.status(200).json({});
    } catch (err) {
      next(err);
    }
  });

  app.get(["/sync/v2/root", "/sync/v3/root"], authMiddleware, (req: AuthedRequest, res) => {
    const uid = req.currentUser!.id;
    const root = sync15.getRoot(uid);
    if (!root) {
      res.status(404).json({ message: "root not found" });
      return;
    }
    res.json({
      generation: root.generation,
      hash: root.hash,
    });
  });

  app.get("/sync/v4/root", authMiddleware, (req: AuthedRequest, res) => {
    const uid = req.currentUser!.id;
    const root = sync15.getRoot(uid);
    const payload: { generation: number; hash?: string; schemaVersion: number } = root
      ? {
          generation: root.generation,
          hash: root.hash,
          schemaVersion: SYNC_SCHEMA_VERSION,
        }
      : {
          generation: 0,
          schemaVersion: SYNC_SCHEMA_VERSION,
        };
    const bodyBuf = Buffer.from(JSON.stringify(payload), "utf8");
    res.setHeader("x-goog-hash", `crc32c=${computeCrc32cBase64(bodyBuf)}`);
    res.type("application/json").send(bodyBuf);
  });

  app.put(
    ["/sync/v3/root", "/sync/v4/root"],
    authMiddleware,
    (req: AuthedRequest, res) => {
      const uid = req.currentUser!.id;
      const hash = String(req.body?.hash || "").trim().toLowerCase();
      const rawGen = req.body?.generation;
      const incomingGen =
        typeof rawGen === "number" && Number.isFinite(rawGen)
          ? rawGen
          : Number.parseInt(String(rawGen ?? "0"), 10) || 0;

      if (!hash || !/^[a-f0-9]{64}$/.test(hash)) {
        res.status(400).json({ error: "Invalid root hash" });
        return;
      }

      const stored = sync15.storeBlob(uid, "root", Buffer.from(hash, "utf8"), incomingGen);
      if (!stored.ok) {
        if (stored.conflict) {
          console.log(
            `[sync15] root generation conflict user=${uid} expected=${stored.generation} got=${incomingGen}`
          );
          res.sendStatus(412);
          return;
        }
        res.status(400).json({ error: stored.error });
        return;
      }

      reconcileCommittedRoot(uid, hash);
      console.log(
        `[sync15] root committed user=${uid} gen=${stored.generation} hash=${hash.slice(0, 12)}`
      );
      res.json({ generation: stored.generation, hash });
    }
  );

  app.post("/sync/v3/check-files", authMiddleware, async (req: AuthedRequest, res, next) => {
    try {
      const uid = req.currentUser!.id;
      const files: unknown[] = Array.isArray(req.body?.files) ? req.body.files : [];
      const ids = files
        .map((raw) => String(raw || "").trim())
        .filter((id) => id.length > 0);
      const missingFiles: string[] = [];
      const BATCH_SIZE = 64;
      for (let i = 0; i < ids.length; i += BATCH_SIZE) {
        const batch = ids.slice(i, i + BATCH_SIZE);
        const results = await Promise.all(
          batch.map((id) => sync15.hasBlobAsync(uid, id))
        );
        for (let j = 0; j < batch.length; j += 1) {
          if (!results[j]) {
            missingFiles.push(batch[j]);
          }
        }
      }
      res.json({ missingFiles });
    } catch (err) {
      next(err);
    }
  });

  app.get("/sync/v3/missing", authMiddleware, (_req, res) => {
    res.json({ hashes: [] });
  });

  app.post(
    ["/sync/v2/signed-urls/downloads", "/api/v1/signed-urls/downloads"],
    authMiddleware,
    (req: AuthedRequest, res) => {
      const uid = req.currentUser!.id;
      const relativePath = sanitizeBlobId(String(req.body?.relative_path || ""));
      if (!relativePath) {
        res.status(400).json({ error: "Invalid relative_path" });
        return;
      }
      const { url, expires } = buildSignedBlobUrl(req, uid, relativePath, "read");
      res.json({
        method: "GET",
        relative_path: relativePath,
        url,
        expires,
      });
    }
  );

  app.post(
    ["/sync/v2/signed-urls/uploads", "/api/v1/signed-urls/uploads"],
    authMiddleware,
    (req: AuthedRequest, res) => {
      const uid = req.currentUser!.id;
      const relativePath = sanitizeBlobId(String(req.body?.relative_path || ""));
      if (!relativePath) {
        res.status(400).json({ error: "Invalid relative_path" });
        return;
      }
      const { url, expires } = buildSignedBlobUrl(req, uid, relativePath, "write");
      res.json({
        method: "PUT",
        relative_path: relativePath,
        url,
        expires,
        maxuploadsize_bytes: 7000000000,
      });
    }
  );

  app.post(
    ["/sync/v2/sync-complete", "/api/v1/sync-complete"],
    authMiddleware,
    (req: AuthedRequest, res) => {
      const uid = req.currentUser!.id;
      const root = sync15.getRoot(uid);
      res.json({
        id: crypto.randomUUID(),
        generation: Number(req.body?.generation ?? root?.generation ?? 0),
      });
    }
  );

  app.post("/sync/reports/v1", authMiddleware, (req: AuthedRequest, res) => {
    const uid = req.currentUser!.id;
    const summary =
      typeof req.body === "string"
        ? req.body.slice(0, 300)
        : req.body && typeof req.body === "object"
          ? JSON.stringify(req.body).slice(0, 300)
          : "";
    if (summary) {
      console.log(`[sync15] tablet sync report user=${uid}: ${summary}`);
    }
    res.sendStatus(200);
  });

  app.get(
    ["/integrations/v1/", "/integrations/v2/instances"],
    authMiddleware,
    (_req, res) => {
      res.json({ integrations: [] });
    }
  );

  app.get(
    ["/sync/v2/files/:hash", "/sync/v3/files/:hash", "/sync/v4/files/:hash"],
    authMiddleware,
    async (req: AuthedRequest, res, next) => {
      try {
        const uid = req.currentUser!.id;
        const blobId = sanitizeBlobId(String(req.params.hash || ""));
        if (!blobId) {
          res.sendStatus(400);
          return;
        }
        const loaded = await sync15.loadBlobStreamable(uid, blobId);
        if (!loaded) {
          res.sendStatus(404);
          return;
        }
        sendStreamableBlob(res, blobId, loaded);
      } catch (err) {
        next(err);
      }
    }
  );

  app.put(
    ["/sync/v2/files/:hash", "/sync/v3/files/:hash", "/sync/v4/files/:hash"],
    authMiddleware,
    rawBlobBodyParser,
    async (req: AuthedRequest, res, next) => {
      try {
        const uid = req.currentUser!.id;
        const blobId = sanitizeBlobId(String(req.params.hash || ""));
        if (!blobId) {
          res.status(400).json({ error: "Invalid blob hash" });
          return;
        }
        const data = Buffer.isBuffer(req.body)
          ? req.body
          : Buffer.from(typeof req.body === "string" ? req.body : "", "utf8");
        const genHeader = String(req.get("x-goog-if-generation-match") || "").trim();
        const expectedGen = genHeader ? Number.parseInt(genHeader, 10) || 0 : 0;
        const stored = await sync15.storeBlobAsync(uid, blobId, data, expectedGen);
        if (!stored.ok) {
          if (stored.conflict) {
            res.sendStatus(412);
            return;
          }
          res.status(400).json({ error: stored.error });
          return;
        }
        if (blobId === "root" && stored.hash) {
          reconcileCommittedRoot(uid, stored.hash);
        }
        res.sendStatus(200);
      } catch (err) {
        next(err);
      }
    }
  );

  // Stub remaining non-migrated device API routes (require auth for document-storage/sync)
  app.all("/api/*splat", (_req, res) => {
    res.status(501).json({ error: "Not yet migrated" });
  });
  app.all("/sync/*splat", (_req, res) => {
    res.status(501).json({ error: "Not yet migrated" });
  });
  app.all("/document-storage/*splat", (_req, res) => {
    res.status(501).json({ error: "Not yet migrated" });
  });

  // Safe Express error handler (prevents leaking stack traces, paths, or internal objects)
  app.use((err: any, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    if (err?.code === "LIMIT_FILE_SIZE" || err?.code === "LIMIT_FILE_COUNT") {
      res.status(413).json({ error: "Uploaded file exceeds allowed limits" });
      return;
    }
    if (err instanceof SyntaxError && "body" in err) {
      res.status(400).json({ error: "Malformed JSON request" });
      return;
    }
    const safeMsg = String(err?.message || "Unexpected error").slice(0, 120);
    console.error(`[server-error] ${safeMsg}`);
    res.status(500).json({ error: "Internal server error" });
  });

  return { app, users, docs, pairingCodes, store, legacyImportSummary };
}

export function resolveDefaultDataDir(): string {
  const envDir = (process.env.DATA_DIR ?? process.env.DATADIR ?? "").trim();
  if (envDir) return path.resolve(envDir);
  if (fs.existsSync("/data")) return "/data";
  return path.resolve(process.cwd(), "data");
}

async function startServer() {
  const configuredDataDir = resolveDefaultDataDir();
  const { app, users, docs, legacyImportSummary } = createApp({ dataDir: configuredDataDir });
  const importStats =
    legacyImportSummary &&
    (legacyImportSummary.imported > 0 ||
      legacyImportSummary.verifiedAndDeleted > 0 ||
      legacyImportSummary.failed > 0)
      ? ` imported=${legacyImportSummary.imported} verifiedAndDeleted=${legacyImportSummary.verifiedAndDeleted} failed=${legacyImportSummary.failed}`
      : "";
  console.log(
    `[startup] storage=${configuredDataDir} users=${users.size} docs=${docs.size}${importStats}`
  );

  const distDir = path.join(__dirname, "ui", "dist");
  const isProd = process.env.NODE_ENV === "production";

  if (!isProd) {
    const viteReady = import("vite").then(({ createServer: createViteServer }) =>
      createViteServer({
        configFile: path.join(__dirname, "ui", "vite.config.ts"),
        root: path.join(__dirname, "ui"),
        server: {
          middlewareMode: true,
          hmr: false,
          ws: false,
        },
        appType: "spa",
      })
    );

    app.use(async (req, res, next) => {
      try {
        const vite = await viteReady;
        vite.middlewares(req, res, next);
      } catch (err) {
        next(err);
      }
    });
  } else if (fs.existsSync(distDir)) {
    app.use(express.static(distDir));
    app.use((_req, res) => {
      res.sendFile(path.join(distDir, "index.html"));
    });
  } else {
    console.error(`[startup] UI build directory missing at ${distDir}; run npm run build first.`);
  }

  const httpServer = app.listen(PORT, HOST, () => {
    console.log(`rmfakecloud listening on http://${HOST}:${PORT}`);
  });
  httpServer.keepAliveTimeout = 65_000;
  httpServer.headersTimeout = 66_000;
  httpServer.requestTimeout = 300_000;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  startServer().catch((err) => {
    console.error("Failed to start server:", String(err?.message || err));
    process.exit(1);
  });
}
