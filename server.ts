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
const ADMIN_ROLE = "Admin";
const PAIRING_CODE_TTL_MS = 10 * 60 * 1000;
const MAX_FOLDER_DEPTH = 20;
const MAX_NAME_LENGTH = 180;
const ALLOWED_EXTENSIONS = new Set([".pdf", ".epub", ".rmdoc", ".zip"]);
const ALLOWED_PROVIDERS = new Set(["webdav", "ftp", "dropbox", "webhook", "ics"]);

function resolveJwtSecret(): string {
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

interface AuthedRequest extends Request {
  userClaims?: WebClaims;
  currentUser?: UserRecord;
  authSource?: "bearer" | "cookie" | "header" | "basic";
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
  const JWT_SECRET = options.jwtSecret || resolveJwtSecret();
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

  const importEnabled =
    options.legacyImportEnabled ??
    process.env.LEGACY_IMPORT_ENABLED !== "false";

  function runPendingLegacyImport(): LegacyImportSummary | undefined {
    if (!store) return undefined;
    return runLegacyImport({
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

  function persistDoc(doc: DocRecord, includeBinary = false) {
    if (!store) return;
    if (includeBinary) {
      store.saveDocBinaryAndMeta(doc);
    } else {
      store.saveDocMetadataOnly(doc);
    }
    store.saveDocsMeta(docs);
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
    persistDoc(folderRec, false);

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
    persistDoc(welcomeRec, true);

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
    persistDoc(notesRec, true);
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
        audience: WEB_USAGE,
        issuer: JWT_ISSUER,
      }) as WebClaims;

      const user = users.get(decoded.UserID);
      if (!user) {
        res.status(401).json({ error: "Authentication required" });
        return;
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

      req.userClaims = decoded;
      req.currentUser = user;
      req.authSource = extracted.source;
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
  app.use(
    express.json({
      limit: "1mb",
      type: ["application/json", "application/csp-report"],
    })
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
    const host = getRequestHost(req) || "localhost:3000";
    res.json({ Notifications: host, Webapp: host, MQTT: "" });
  });

  app.get("/discovery/v1/webapp", (req, res) => {
    const host = getRequestHost(req) || "localhost:3000";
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

  // Device token pairing endpoint
  app.post("/token/json/2/device/new", (req, res) => {
    if (!checkRateLimit(req, res, "pairing")) return;
    const code = String(req.body?.code || "").trim().toLowerCase();
    if (!/^[a-f0-9]{8}$/.test(code)) {
      res.sendStatus(400);
      return;
    }
    const entry = pairingCodes.get(code);
    if (!entry || Date.now() - entry.createdAt > PAIRING_CODE_TTL_MS) {
      pairingCodes.delete(code);
      persistPairingCodes();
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

    const rawDesc = String(req.body?.deviceDesc || "remarkable").replace(/[^\w .-]+/g, "").slice(0, 64) || "remarkable";
    const rawDevId = String(req.body?.deviceID || crypto.randomUUID()).replace(/[^a-zA-Z0-9-]+/g, "").slice(0, 64) || crypto.randomUUID();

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

    const token = jwt.sign(
      {
        deviceDesc: rawDesc,
        deviceID: rawDevId,
        UserID: entry.userId,
        aud: "rmapi",
      },
      JWT_SECRET,
      { algorithm: "HS256", expiresIn: "365d" }
    );
    res.send(token);
  });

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
    const code = crypto.randomBytes(4).toString("hex").toLowerCase();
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
      doc.content ||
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

  app.use("/ui/api", uiApi);

  // Extension PDF upload endpoint (default uploadPath: /api/v1/upload)
  app.post(
    "/api/v1/upload",
    authMiddleware,
    upload.array("file"),
    (req: AuthedRequest, res) => {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
      const uid = req.currentUser!.id;
      const rawFolder = String(
        req.body?.folder ??
          req.body?.parent ??
          req.get("x-rmfc-folder") ??
          ""
      );
      const createMissingFolders =
        String(req.body?.createMissingFolders ?? "true") !== "false";
      const overwrite = String(req.body?.overwrite ?? "false") === "true";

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
      if (!files.length) {
        res.status(400).json({ error: "No PDF file uploaded in form field 'file'" });
        return;
      }

      const file = files[0];
      const requestedFilename = String(
        req.body?.filename || file.originalname || "document.pdf"
      );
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
      if (!validateUploadMagicBytes(ext, file.buffer)) {
        res.status(422).json({
          error: "File content does not match a valid PDF document",
        });
        return;
      }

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
    }
  );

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

  app.listen(PORT, HOST, () => {
    console.log(`rmfakecloud listening on http://${HOST}:${PORT}`);
  });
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
