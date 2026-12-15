import crypto from "crypto";
import fs from "fs";
import path from "path";
import * as yaml from "js-yaml";
import {
  normalizeTags,
  stripControlChars,
  type PersistentStore,
} from "./storage";
import { buildZipBuffer, readZipEntries } from "./zip";
import type {
  DocRecord,
  IntegrationRecord,
  LegacyImportSummary,
  PersistedServerConfig,
  UserRecord,
} from "./types";

const RESERVED_DIRS = new Set(["state", "files", "tmp", "sync"]);
const LEGACY_DOC_EXTENSIONS = new Set([".pdf", ".epub", ".rmdoc", ".zip"]);

export interface LegacyImportContext {
  store: PersistentStore;
  users: Map<string, UserRecord>;
  docs: Map<string, DocRecord>;
  config: PersistedServerConfig;
  legacyDataDir?: string;
  legacyConfigPath?: string;
  enabled: boolean;
  sanitizeUid: (raw: string) => string;
  hashPassword: (pwd: string) => string;
}

function sha256Buffer(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function parseIsoOrEpochMs(raw: unknown): string {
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
    if (Number.isFinite(parsed)) {
      return new Date(parsed).toISOString();
    }
  }
  return new Date().toISOString();
}

function parseDotEnvFile(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (key) out[key] = val;
  }
  return out;
}

function detectPdfOrArchiveType(
  buf: Buffer,
  fallbackExt: string
): "pdf" | "epub" | "notebook" | null {
  if (buf.length >= 5 && buf.subarray(0, 5).toString("ascii") === "%PDF-") {
    return fallbackExt === ".pdf" || !fallbackExt ? "pdf" : null;
  }
  if (
    buf.length >= 4 &&
    buf[0] === 0x50 &&
    buf[1] === 0x4b &&
    ((buf[2] === 0x03 && buf[3] === 0x04) ||
      (buf[2] === 0x05 && buf[3] === 0x06) ||
      (buf[2] === 0x07 && buf[3] === 0x08))
  ) {
    if (fallbackExt === ".epub") return "epub";
    if (fallbackExt === ".rmdoc" || fallbackExt === ".zip" || !fallbackExt) {
      return "notebook";
    }
    return null;
  }
  return null;
}

function safeParseJsonBuffer(buf: Buffer): { ok: true; data: any } | { ok: false; error: string } {
  try {
    return { ok: true, data: JSON.parse(buf.toString("utf8")) };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function safeParseJson(filePath: string): { ok: true; data: any } | { ok: false; error: string } {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    return { ok: true, data: JSON.parse(raw) };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function safeParseYaml(filePath: string): { ok: true; data: any } | { ok: false; error: string } {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = yaml.load(raw);
    if (!parsed || typeof parsed !== "object") {
      return { ok: false, error: "YAML profile did not resolve to an object" };
    }
    return { ok: true, data: parsed };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function buildCILookup(obj: Record<string, unknown>): Map<string, unknown> {
  const map = new Map<string, unknown>();
  for (const [k, v] of Object.entries(obj)) {
    map.set(k.toLowerCase(), v);
  }
  return map;
}

function getCI(ciMap: Map<string, unknown>, keys: string[]): unknown {
  for (const k of keys) {
    const val = ciMap.get(k.toLowerCase());
    if (val !== undefined && val !== null) return val;
  }
  return undefined;
}

function normalizeYamlIntegrations(rawList: unknown): IntegrationRecord[] {
  if (!Array.isArray(rawList)) return [];
  const out: IntegrationRecord[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const ci = buildCILookup(item as Record<string, unknown>);
    const id = String(getCI(ci, ["id"]) ?? "").trim() || crypto.randomUUID();
    const provider = String(getCI(ci, ["provider"]) ?? "webdav").trim().toLowerCase();
    const name = String(getCI(ci, ["name"]) ?? provider).trim() || provider;
    out.push({
      ID: id,
      Provider: provider,
      Name: name,
      Username: getCI(ci, ["username"]) as string | undefined,
      Password: getCI(ci, ["password"]) as string | undefined,
      Address: getCI(ci, ["address"]) as string | undefined,
      ActiveTransfers: Boolean(getCI(ci, ["activetransfers", "active_transfers"])),
      Insecure: Boolean(getCI(ci, ["insecure"])),
      Accesstoken: getCI(ci, ["accesstoken", "access_token"]) as string | undefined,
      Path: getCI(ci, ["path"]) as string | undefined,
      Endpoint: getCI(ci, ["endpoint"]) as string | undefined,
    });
  }
  return out;
}

function unlinkVerifiedSource(filePath: string): boolean {
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
      return true;
    }
  } catch (err) {
    console.warn(
      `[legacy-import] Failed to unlink verified legacy source ${filePath}: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
  return false;
}

function pruneEmptyLegacyDirs(rootDir: string, protectedRoots: Set<string>) {
  if (!fs.existsSync(rootDir)) return;
  const walkAndPrune = (dir: string): boolean => {
    const resolved = path.resolve(dir);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(resolved, { withFileTypes: true });
    } catch {
      return false;
    }

    for (const entry of entries) {
      if (entry.isDirectory()) {
        const subPath = path.join(resolved, entry.name);
        if (protectedRoots.has(path.resolve(subPath))) continue;
        walkAndPrune(subPath);
      }
    }

    if (protectedRoots.has(resolved)) {
      return false;
    }

    try {
      const remaining = fs.readdirSync(resolved);
      if (remaining.length === 0) {
        fs.rmdirSync(resolved);
        return true;
      }
    } catch {
      // ignore non-empty or read-only dir
    }
    return false;
  };

  walkAndPrune(path.resolve(rootDir));
}

function sanitizeLegacyEntryName(raw: string, fallback: string): string {
  const cleaned = stripControlChars(String(raw || ""))
    .replace(/[/\\]+/g, " ")
    .replace(/\.\.+/g, ".")
    .trim()
    .slice(0, 180);
  if (!cleaned || cleaned === "." || cleaned === "..") {
    return fallback;
  }
  return cleaned;
}

interface SyncIndexEntry {
  hash: string;
  type: string;
  nameOrId: string;
  subCount: number;
  size: number;
}

function parseSyncIndexContent(rawText: string): SyncIndexEntry[] {
  const trimmed = rawText.trim();
  if (!trimmed) return [];

  // Support optional JSON schema index representation
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    const parsed = JSON.parse(trimmed);
    const items = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed.entries)
        ? parsed.entries
        : Array.isArray(parsed.files)
          ? parsed.files
          : [];
    const out: SyncIndexEntry[] = [];
    for (const entry of items) {
      if (!entry || typeof entry !== "object") continue;
      const hash = String(entry.hash || entry.Hash || "").trim();
      const nameOrId = String(entry.id || entry.ID || entry.name || entry.Name || "").trim();
      if (!hash || !nameOrId) continue;
      out.push({
        hash,
        type: String(entry.type || entry.Type || "0"),
        nameOrId,
        subCount: Number(entry.subCount || entry.subfiles || 0),
        size: Number(entry.size || 0),
      });
    }
    return out;
  }

  // Standard reMarkable Sync 1.5 schema text:
  // version header line ("3" or "4"), then `<hash>:<type>:<idOrPath>:<subCount>:<size>`
  const lines = trimmed.split(/\r?\n/);
  const entries: SyncIndexEntry[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line || line.startsWith("#")) continue;
    if (i === 0 && /^\d+$/.test(line)) continue;
    const parts = line.split(":");
    if (parts.length < 3) continue;
    const hash = parts[0].trim();
    const type = parts[1].trim();
    const size = parts.length >= 5 ? Number(parts[parts.length - 1]) || 0 : 0;
    const subCount = parts.length >= 4 ? Number(parts[parts.length - 2]) || 0 : 0;
    const nameOrId =
      parts.length >= 5
        ? parts.slice(2, parts.length - 2).join(":")
        : parts.slice(2).join(":");
    if (!hash || !nameOrId) continue;
    entries.push({ hash, type, nameOrId, subCount, size });
  }
  return entries;
}

function resolveSyncBlobPath(syncDir: string, hash: string): string | null {
  const safeHash = hash.replace(/[^a-fA-F0-9._-]+/g, "");
  if (!safeHash || safeHash === "." || safeHash === "..") return null;

  const candidates = [
    path.join(syncDir, safeHash),
    path.join(syncDir, safeHash.slice(0, 2), safeHash),
    path.join(syncDir, "blobs", safeHash),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) {
      return c;
    }
  }
  return null;
}

/**
 * Resolves a binary payload and type from an extracted v1 [UUID].zip or Sync 1.5
 * document file map, merging any tags/fileType found in `.content`.
 */
function resolveArchiveOrSubfiles(
  fileMap: Map<string, Buffer>,
  rawZipBuffer?: Buffer
): {
  contentMeta: Record<string, unknown> | null;
  docType: "pdf" | "epub" | "notebook";
  binaryBuffer: Buffer | undefined;
} {
  let contentMeta: Record<string, unknown> | null = null;
  let pdfEntry: Buffer | undefined;
  let epubEntry: Buffer | undefined;
  let archiveEntry: Buffer | undefined;
  let hasRmStrokes = false;

  for (const [entryName, buf] of fileMap.entries()) {
    const lower = entryName.toLowerCase();
    if (lower.endsWith(".content") && !contentMeta) {
      const parsed = safeParseJsonBuffer(buf);
      if (parsed.ok && parsed.data && typeof parsed.data === "object") {
        contentMeta = parsed.data as Record<string, unknown>;
      }
    } else if (lower.endsWith(".pdf") && !pdfEntry) {
      pdfEntry = buf;
    } else if (lower.endsWith(".epub") && !epubEntry) {
      epubEntry = buf;
    } else if ((lower.endsWith(".rmdoc") || lower.endsWith(".zip")) && !archiveEntry) {
      archiveEntry = buf;
    } else if (lower.endsWith(".rm") || lower.endsWith(".pagedata")) {
      hasRmStrokes = true;
    }
  }

  const declaredFileType =
    typeof contentMeta?.fileType === "string"
      ? contentMeta.fileType.toLowerCase()
      : "";

  if (pdfEntry && (declaredFileType === "pdf" || (!declaredFileType && !hasRmStrokes))) {
    const valid = detectPdfOrArchiveType(pdfEntry, ".pdf");
    if (!valid) {
      throw new Error("Embedded PDF payload failed %PDF- magic-byte check");
    }
    return { contentMeta, docType: "pdf", binaryBuffer: pdfEntry };
  }

  if (epubEntry && (declaredFileType === "epub" || (!declaredFileType && !hasRmStrokes))) {
    const valid = detectPdfOrArchiveType(epubEntry, ".epub");
    if (!valid) {
      throw new Error("Embedded EPUB payload failed archive magic-byte check");
    }
    return { contentMeta, docType: "epub", binaryBuffer: epubEntry };
  }

  if (archiveEntry) {
    const valid = detectPdfOrArchiveType(archiveEntry, ".rmdoc");
    if (!valid) {
      throw new Error("Notebook archive failed PKZIP magic-byte check");
    }
    return { contentMeta, docType: "notebook", binaryBuffer: archiveEntry };
  }

  if (rawZipBuffer) {
    const valid = detectPdfOrArchiveType(rawZipBuffer, ".zip");
    if (!valid) {
      throw new Error("Legacy .zip archive failed PKZIP magic-byte check");
    }
    return { contentMeta, docType: "notebook", binaryBuffer: rawZipBuffer };
  }

  if (fileMap.size > 0 && (hasRmStrokes || declaredFileType === "notebook" || contentMeta)) {
    const packaged = buildZipBuffer(
      Array.from(fileMap.entries()).map(([name, data]) => ({ name, data }))
    );
    return { contentMeta, docType: "notebook", binaryBuffer: packaged };
  }

  return {
    contentMeta,
    docType:
      declaredFileType === "epub"
        ? "epub"
        : declaredFileType === "pdf"
          ? "pdf"
          : "notebook",
    binaryBuffer: undefined,
  };
}

/**
 * Imports legacy rmfakecloud config, upstream `.userprofile` YAML profiles,
 * `user.json`/`users.json`, legacy v1 `[UUID].metadata` + `[UUID].zip` (+ `trash/`),
 * and Sync 1.5 hash-tree `sync/` stores. Verifies every migrated file's existence,
 * non-zero byte size, SHA-256 digest, and metadata JSON parse before unlinking
 * legacy sources.
 */
export function runLegacyImport(ctx: LegacyImportContext): LegacyImportSummary {
  const summary: LegacyImportSummary = {
    enabled: ctx.enabled,
    sourcesChecked: [],
    imported: 0,
    verifiedAndDeleted: 0,
    skipped: 0,
    failed: 0,
    errors: [],
  };

  if (!ctx.enabled) {
    return summary;
  }

  const { store, users, docs, config } = ctx;
  const usersStatePath = path.join(store.stateDir, "users.json");
  const docsStatePath = path.join(store.stateDir, "docs.json");
  const configStatePath = path.join(store.stateDir, "config.json");

  const importUserEntry = (rawKey: string, rawObj: any): UserRecord | null => {
    if (!rawObj || typeof rawObj !== "object") return null;
    const ci = buildCILookup(rawObj as Record<string, unknown>);
    const candidateId = String(
      getCI(ci, ["id", "userid", "username", "user"]) ?? rawKey ?? ""
    ).trim();
    const uid = ctx.sanitizeUid(candidateId);
    if (!uid) return null;

    if (users.has(uid)) {
      summary.skipped += 1;
      return users.get(uid)!;
    }

    const rawHash = String(
      getCI(ci, ["passwordhash", "password_hash", "hash"]) ?? ""
    ).trim();
    const rawPlain = String(getCI(ci, ["password"]) ?? "");
    const passwordHash =
      rawHash.startsWith("$2a$") ||
      rawHash.startsWith("$2b$") ||
      rawHash.startsWith("$2y$") ||
      rawHash.startsWith("$2x$") ||
      rawHash.includes(":")
        ? rawHash
        : rawPlain
          ? ctx.hashPassword(rawPlain)
          : "";

    if (!passwordHash) {
      return null;
    }

    const email = String(getCI(ci, ["email"]) ?? uid).trim() || uid;
    const rawRoles = getCI(ci, ["roles"]);
    const roles = Array.isArray(rawRoles)
      ? rawRoles.map((r: unknown) => String(r).toLowerCase())
      : [];
    const isAdmin = Boolean(
      getCI(ci, ["isadmin", "is_admin", "admin"]) ?? roles.includes("admin")
    );
    const rawSync15 = getCI(ci, ["sync15"]);
    const rawSyncVer = Number(getCI(ci, ["syncversion", "sync_version"]) ?? 0);
    const sync15 =
      rawSync15 !== undefined ? Boolean(rawSync15) : rawSyncVer ? rawSyncVer >= 15 : true;
    const integrations = normalizeYamlIntegrations(getCI(ci, ["integrations"]));

    const user: UserRecord = {
      id: uid,
      email,
      name: String(getCI(ci, ["name"]) ?? uid),
      passwordHash,
      isAdmin,
      sync15,
      createdAt: parseIsoOrEpochMs(getCI(ci, ["createdat", "created_at"])),
      integrations,
      devices: [],
    };
    users.set(uid, user);
    return user;
  };

  const verifyUserPersisted = (uid: string): boolean => {
    store.saveUsers(users);
    const parsed = safeParseJson(usersStatePath);
    if (!parsed.ok || !Array.isArray(parsed.data)) return false;
    return parsed.data.some((u: any) => u && u.id === uid);
  };

  const persistAndVerifyDoc = (rec: DocRecord): void => {
    docs.set(rec.id, rec);
    store.saveDocBinaryAndMeta(rec);
    store.saveDocsMeta(docs);

    const destMetaPath = store.getDocMetadataPath(rec.id);
    const destMetaParsed = safeParseJson(destMetaPath);
    if (!destMetaParsed.ok || destMetaParsed.data?.visibleName !== rec.name) {
      throw new Error("Destination .metadata verification failed");
    }

    const docsStateParsed = safeParseJson(docsStatePath);
    if (
      !docsStateParsed.ok ||
      !Array.isArray(docsStateParsed.data) ||
      !docsStateParsed.data.some((d: any) => d && d.id === rec.id && d.userId === rec.userId)
    ) {
      throw new Error("docs.json index verification failed");
    }

    if (!rec.isFolder && rec.content) {
      if (rec.content.length === 0) {
        throw new Error("Expected non-zero binary payload");
      }
      const destBinPath = store.getDocBinaryPath(rec.id);
      const destStat = fs.statSync(destBinPath);
      if (destStat.size <= 0 || destStat.size !== rec.content.length) {
        throw new Error(
          `Byte size mismatch: source=${rec.content.length}, dest=${destStat.size}`
        );
      }
      const destBuf = fs.readFileSync(destBinPath);
      if (sha256Buffer(destBuf) !== sha256Buffer(rec.content)) {
        throw new Error("SHA-256 digest mismatch after atomic write");
      }
      // Binary is now verified on disk; release RAM buffer so large migrations don't OOM
      rec.content = undefined;
    }
  };

  // 1. Optional legacy config file import
  const configCandidates: string[] = [];
  if (ctx.legacyConfigPath && ctx.legacyConfigPath.trim()) {
    configCandidates.push(path.resolve(ctx.legacyConfigPath.trim()));
  }
  for (const name of ["rmfakecloud.json", "config.env", ".env.legacy"]) {
    const candidate = path.join(store.dataDir, name);
    if (fs.existsSync(candidate)) configCandidates.push(candidate);
  }
  if (ctx.legacyDataDir && ctx.legacyDataDir.trim()) {
    const resolvedLegacy = path.resolve(ctx.legacyDataDir.trim());
    for (const name of ["rmfakecloud.json", "config.env", ".env.legacy"]) {
      const candidate = path.join(resolvedLegacy, name);
      if (fs.existsSync(candidate)) configCandidates.push(candidate);
    }
  }

  for (const cfgPath of Array.from(new Set(configCandidates))) {
    if (!fs.existsSync(cfgPath) || !fs.statSync(cfgPath).isFile()) continue;
    summary.sourcesChecked.push(cfgPath);
    try {
      const rawText = fs.readFileSync(cfgPath, "utf8");
      let cfgValid = false;

      if (cfgPath.endsWith(".json")) {
        const parsed = safeParseJson(cfgPath);
        if (!parsed.ok || typeof parsed.data !== "object") {
          throw new Error("Invalid legacy JSON config");
        }
        const obj = parsed.data;
        if (typeof obj.allowRegistration === "boolean") {
          config.allowRegistration = obj.allowRegistration;
        }
        if (typeof obj.authHeaderName === "string" && obj.authHeaderName.trim()) {
          config.authHeaderName = obj.authHeaderName.trim();
        }
        if (Array.isArray(obj.users)) {
          for (const u of obj.users) importUserEntry("", u);
        } else if (obj.user && obj.pass) {
          importUserEntry(String(obj.user), {
            id: obj.user,
            password: obj.pass,
            isAdmin: true,
          });
        }
        cfgValid = true;
      } else {
        const envMap = parseDotEnvFile(rawText);
        if (envMap.ALLOW_REGISTRATION === "true" || envMap.OPEN_REGISTRATION === "true") {
          config.allowRegistration = true;
        } else if (envMap.ALLOW_REGISTRATION === "false") {
          config.allowRegistration = false;
        }
        if (envMap.RMFC_AUTH_HEADER_NAME) {
          config.authHeaderName = envMap.RMFC_AUTH_HEADER_NAME;
        }
        config.legacyEnv = { ...(config.legacyEnv || {}), ...envMap };
        if (envMap.USER && envMap.PASS) {
          importUserEntry(envMap.USER, {
            id: envMap.USER,
            password: envMap.PASS,
            isAdmin: true,
          });
        }
        cfgValid = true;
      }

      if (cfgValid) {
        config.migratedAt = new Date().toISOString();
        store.saveConfig(config);
        store.saveUsers(users);
        const verifiedCfg = safeParseJson(configStatePath);
        if (verifiedCfg.ok) {
          summary.imported += 1;
          if (unlinkVerifiedSource(cfgPath)) {
            summary.verifiedAndDeleted += 1;
          }
        } else {
          throw new Error("Config destination failed verification read");
        }
      }
    } catch (err) {
      summary.failed += 1;
      const msg = `Failed to migrate legacy config ${cfgPath}: ${
        err instanceof Error ? err.message : String(err)
      }. Legacy source preserved.`;
      summary.errors.push(msg);
      console.warn(`[legacy-import] ${msg}`);
    }
  }

  // 2. Determine legacy data roots (explicit LEGACY_DATA_DIR + auto-detected legacy layout inside DATA_DIR)
  const legacyRoots: Array<{ dir: string; isDataDirAuto: boolean }> = [];
  if (ctx.legacyDataDir && ctx.legacyDataDir.trim()) {
    const resolved = path.resolve(ctx.legacyDataDir.trim());
    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
      legacyRoots.push({ dir: resolved, isDataDirAuto: resolved === store.dataDir });
    }
  }
  if (!legacyRoots.some((r) => r.dir === store.dataDir)) {
    legacyRoots.push({ dir: store.dataDir, isDataDirAuto: true });
  }

  // Helper to import a single legacy user profile file (.userprofile YAML or user.json/users.json)
  const importProfileFile = (filePath: string, hintUserId?: string): string | null => {
    summary.sourcesChecked.push(filePath);
    const isYaml = filePath.endsWith(".userprofile") || filePath.endsWith(".yml") || filePath.endsWith(".yaml");
    const parsed = isYaml ? safeParseYaml(filePath) : safeParseJson(filePath);
    if (!parsed.ok) {
      summary.failed += 1;
      const msg = `Legacy user profile invalid (${filePath}): ${parsed.error}. Source preserved.`;
      summary.errors.push(msg);
      console.warn(`[legacy-import] ${msg}`);
      return null;
    }

    const data = parsed.data;
    const touchedIds: string[] = [];

    if (Array.isArray(data)) {
      for (const entry of data) {
        const u = importUserEntry("", entry);
        if (u) touchedIds.push(u.id);
      }
    } else if (data && typeof data === "object") {
      const ci = buildCILookup(data as Record<string, unknown>);
      if (
        isYaml ||
        getCI(ci, ["passwordhash", "password_hash", "hash", "password", "userid", "username", "id"]) !== undefined
      ) {
        const u = importUserEntry(hintUserId || "", data);
        if (u) touchedIds.push(u.id);
      } else {
        for (const [k, v] of Object.entries(data)) {
          const u = importUserEntry(k, v);
          if (u) touchedIds.push(u.id);
        }
      }
    }

    if (touchedIds.length === 0) {
      return null;
    }

    const allVerified = touchedIds.every((id) => verifyUserPersisted(id));
    if (allVerified) {
      summary.imported += touchedIds.length;
      if (unlinkVerifiedSource(filePath)) {
        summary.verifiedAndDeleted += 1;
      }
    } else {
      summary.failed += 1;
      const msg = `Verification failed for imported users from ${filePath}. Source preserved.`;
      summary.errors.push(msg);
      console.warn(`[legacy-import] ${msg}`);
    }
    return touchedIds[0] || null;
  };

  // Helper to import a Sync 1.5 hash-tree store under `<userDir>/sync/`
  const importSync15Tree = (userId: string, syncDir: string): boolean => {
    const rootCandidate = ["root", "root.schema", "index"]
      .map((name) => path.join(syncDir, name))
      .find((p) => fs.existsSync(p) && fs.statSync(p).isFile());

    if (!rootCandidate) {
      return false;
    }

    summary.sourcesChecked.push(rootCandidate);
    const rootRaw = fs.readFileSync(rootCandidate, "utf8").trim();
    if (!rootRaw) {
      return false;
    }

    const indexBlobsToDelete = new Set<string>();
    const verifiedDocBlobs = new Set<string>();
    const protectedDocBlobs = new Set<string>();
    let rootEntries: SyncIndexEntry[] = [];

    try {
      if (/^[a-fA-F0-9]{32,128}$/.test(rootRaw)) {
        const rootBlobPath = resolveSyncBlobPath(syncDir, rootRaw);
        if (!rootBlobPath) {
          throw new Error(`Sync 1.5 root hash blob missing: ${rootRaw}`);
        }
        indexBlobsToDelete.add(rootBlobPath);
        rootEntries = parseSyncIndexContent(fs.readFileSync(rootBlobPath, "utf8"));
      } else {
        rootEntries = parseSyncIndexContent(rootRaw);
      }
    } catch (err) {
      summary.failed += 1;
      const msg = `Failed to read Sync 1.5 root (${rootCandidate}): ${
        err instanceof Error ? err.message : String(err)
      }. Sync store preserved.`;
      summary.errors.push(msg);
      console.warn(`[legacy-import] ${msg}`);
      return true;
    }

    if (rootEntries.length === 0) {
      // Empty Sync 1.5 root index: clean up empty root index safely
      if (unlinkVerifiedSource(rootCandidate)) summary.verifiedAndDeleted += 1;
      for (const idxBlob of indexBlobsToDelete) {
        if (unlinkVerifiedSource(idxBlob)) summary.verifiedAndDeleted += 1;
      }
      return true;
    }

    let syncFailures = 0;

    for (const rootEntry of rootEntries) {
      const docUuid = ctx.sanitizeUid(path.posix.basename(rootEntry.nameOrId)) || crypto.randomUUID();
      const docIndexPath = resolveSyncBlobPath(syncDir, rootEntry.hash);
      if (!docIndexPath) {
        syncFailures += 1;
        summary.failed += 1;
        const msg = `Sync 1.5 document index blob missing (${rootEntry.hash}) for ${docUuid}.`;
        summary.errors.push(msg);
        console.warn(`[legacy-import] ${msg}`);
        continue;
      }

      summary.sourcesChecked.push(docIndexPath);
      const docSubBlobPaths: string[] = [];

      try {
        const subEntries = parseSyncIndexContent(fs.readFileSync(docIndexPath, "utf8"));
        const subFileMap = new Map<string, Buffer>();
        let metadataObj: Record<string, unknown> | null = null;

        for (const sub of subEntries) {
          const blobPath = resolveSyncBlobPath(syncDir, sub.hash);
          if (!blobPath) {
            throw new Error(`Missing subfile blob ${sub.hash} (${sub.nameOrId})`);
          }
          docSubBlobPaths.push(blobPath);
          const buf = fs.readFileSync(blobPath);
          const baseLower = sub.nameOrId.toLowerCase();
          if (baseLower.endsWith(".metadata")) {
            const parsedMeta = safeParseJsonBuffer(buf);
            if (!parsedMeta.ok || !parsedMeta.data || typeof parsedMeta.data !== "object") {
              throw new Error(`Invalid .metadata JSON in Sync 1.5 blob ${sub.hash}`);
            }
            metadataObj = parsedMeta.data as Record<string, unknown>;
          } else {
            subFileMap.set(sub.nameOrId, buf);
          }
        }

        if (!metadataObj) {
          throw new Error(`Document ${docUuid} has no .metadata blob in Sync 1.5 index`);
        }

        const isFolder = metadataObj.type === "CollectionType";
        const rawParent = String(metadataObj.parent ?? "").trim();
        const parentId =
          metadataObj.deleted === true || rawParent === "trash"
            ? "trash"
            : rawParent === "root"
              ? ""
              : rawParent;

        const { contentMeta, docType, binaryBuffer } = isFolder
          ? { contentMeta: null, docType: "" as const, binaryBuffer: undefined }
          : resolveArchiveOrSubfiles(subFileMap);

        const tags = normalizeTags([
          ...(Array.isArray(metadataObj.tags) ? metadataObj.tags : []),
          ...(Array.isArray(contentMeta?.tags) ? contentMeta.tags : []),
        ]);

        const name = sanitizeLegacyEntryName(
          String(metadataObj.visibleName || docUuid),
          isFolder ? "Imported Folder" : "Imported Document"
        );
        const lastModified = parseIsoOrEpochMs(metadataObj.lastModified);

        if (docs.has(docUuid)) {
          const existing = docs.get(docUuid)!;
          if (tags.length > 0) {
            existing.tags = normalizeTags([...existing.tags, ...tags]);
            store.saveDocMetadataOnly(existing);
            store.saveDocsMeta(docs);
          }
          summary.skipped += 1;
          const destMetaExists = fs.existsSync(store.getDocMetadataPath(docUuid));
          const destBinExists = isFolder || !binaryBuffer || fs.existsSync(store.getDocBinaryPath(docUuid));
          if (destMetaExists && destBinExists) {
            indexBlobsToDelete.add(docIndexPath);
            for (const p of docSubBlobPaths) verifiedDocBlobs.add(p);
          }
          continue;
        }

        const rec: DocRecord = {
          id: docUuid,
          userId,
          name,
          parentId,
          isFolder,
          type: docType,
          lastModified,
          size: binaryBuffer ? binaryBuffer.length : 0,
          tags,
          content: binaryBuffer,
        };

        persistAndVerifyDoc(rec);
        summary.imported += 1;
        indexBlobsToDelete.add(docIndexPath);
        for (const p of docSubBlobPaths) verifiedDocBlobs.add(p);
      } catch (err) {
        docs.delete(docUuid);
        syncFailures += 1;
        summary.failed += 1;
        protectedDocBlobs.add(docIndexPath);
        for (const p of docSubBlobPaths) protectedDocBlobs.add(p);
        const msg = `Sync 1.5 import failed for ${docUuid}: ${
          err instanceof Error ? err.message : String(err)
        }. Blobs preserved.`;
        summary.errors.push(msg);
        console.warn(`[legacy-import] ${msg}`);
      }
    }

    // Only unlink blobs belonging exclusively to verified documents
    for (const blobPath of verifiedDocBlobs) {
      if (!protectedDocBlobs.has(blobPath)) {
        if (unlinkVerifiedSource(blobPath)) summary.verifiedAndDeleted += 1;
      }
    }

    // Only unlink root & index blobs if zero errors occurred in this Sync 1.5 tree
    if (syncFailures === 0) {
      for (const idxBlob of indexBlobsToDelete) {
        if (!protectedDocBlobs.has(idxBlob)) {
          if (unlinkVerifiedSource(idxBlob)) summary.verifiedAndDeleted += 1;
        }
      }
      if (unlinkVerifiedSource(rootCandidate)) summary.verifiedAndDeleted += 1;
    }

    return true;
  };

  // Helper to migrate a legacy v1 [UUID].metadata (+ optional [UUID].zip / binary) bundle
  const importRemarkableUuidBundle = (
    userId: string,
    uuid: string,
    metaPath: string,
    dirPath: string,
    inTrashDir = false
  ) => {
    summary.sourcesChecked.push(metaPath);
    const metaParsed = safeParseJson(metaPath);
    if (!metaParsed.ok || !metaParsed.data || typeof metaParsed.data !== "object") {
      summary.failed += 1;
      const msg = `Invalid reMarkable .metadata (${metaPath}). Source preserved.`;
      summary.errors.push(msg);
      console.warn(`[legacy-import] ${msg}`);
      return;
    }

    const meta = metaParsed.data as Record<string, unknown>;
    const contentPath = path.join(dirPath, `${uuid}.content`);
    let contentMeta: Record<string, unknown> | null = null;
    if (fs.existsSync(contentPath)) {
      const contentParsed = safeParseJson(contentPath);
      if (contentParsed.ok && contentParsed.data && typeof contentParsed.data === "object") {
        contentMeta = contentParsed.data as Record<string, unknown>;
      }
    }

    const isFolder = meta.type === "CollectionType";
    const docId = ctx.sanitizeUid(uuid) || crypto.randomUUID();
    const rawParent = String(meta.parent ?? "").trim();
    const parentId =
      meta.deleted === true || rawParent === "trash" || (inTrashDir && (!rawParent || rawParent === "root"))
        ? "trash"
        : rawParent === "root"
          ? ""
          : rawParent;

    let srcBinPath: string | null = null;
    let srcBuffer: Buffer | undefined;
    let detectedType: "pdf" | "epub" | "notebook" | "" = isFolder ? "" : "pdf";
    let zipContentMeta: Record<string, unknown> | null = null;

    if (!isFolder) {
      const candidates = [
        path.join(dirPath, `${uuid}.pdf`),
        path.join(dirPath, `${uuid}.epub`),
        path.join(dirPath, `${uuid}.rmdoc`),
        path.join(dirPath, `${uuid}.zip`),
        path.join(dirPath, uuid),
      ];
      for (const candidate of candidates) {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          srcBinPath = candidate;
          break;
        }
      }
      if (!srcBinPath) {
        const subDir = path.join(dirPath, uuid);
        if (fs.existsSync(subDir) && fs.statSync(subDir).isDirectory()) {
          for (const subFile of fs.readdirSync(subDir)) {
            const ext = path.posix.extname(subFile).toLowerCase();
            if (LEGACY_DOC_EXTENSIONS.has(ext)) {
              const p = path.join(subDir, subFile);
              if (fs.statSync(p).isFile()) {
                srcBinPath = p;
                break;
              }
            }
          }
        }
      }

      if (srcBinPath) {
        const rawBuf = fs.readFileSync(srcBinPath);
        const ext = path.posix.extname(srcBinPath).toLowerCase();

        if (ext === ".zip") {
          try {
            const zipEntries = readZipEntries(rawBuf);
            const resolved = resolveArchiveOrSubfiles(zipEntries, rawBuf);
            zipContentMeta = resolved.contentMeta;
            detectedType = resolved.docType;
            srcBuffer = resolved.binaryBuffer;
          } catch (err) {
            summary.failed += 1;
            const msg = `Invalid/corrupt legacy archive ${srcBinPath}: ${
              err instanceof Error ? err.message : String(err)
            }. Source preserved.`;
            summary.errors.push(msg);
            console.warn(`[legacy-import] ${msg}`);
            return;
          }
        } else {
          const inferred = detectPdfOrArchiveType(rawBuf, ext || ".pdf");
          if (!inferred) {
            summary.failed += 1;
            const msg = `Unsupported/corrupt legacy binary ${srcBinPath}. Source preserved.`;
            summary.errors.push(msg);
            console.warn(`[legacy-import] ${msg}`);
            return;
          }
          detectedType = inferred;
          srcBuffer = rawBuf;
        }
      } else if (typeof contentMeta?.fileType === "string") {
        const ft = contentMeta.fileType.toLowerCase();
        detectedType = ft === "epub" ? "epub" : ft === "pdf" ? "pdf" : "notebook";
      }
    }

    const tags = normalizeTags([
      ...(Array.isArray(meta.tags) ? meta.tags : []),
      ...(Array.isArray(contentMeta?.tags) ? contentMeta.tags : []),
      ...(Array.isArray(zipContentMeta?.tags) ? zipContentMeta.tags : []),
    ]);

    const name = sanitizeLegacyEntryName(
      String(meta.visibleName || uuid),
      isFolder ? "Imported Folder" : "Imported Document"
    );
    const lastModified = parseIsoOrEpochMs(meta.lastModified);

    if (docs.has(docId)) {
      const existing = docs.get(docId)!;
      if (tags.length > 0) {
        existing.tags = normalizeTags([...existing.tags, ...tags]);
        store.saveDocMetadataOnly(existing);
        store.saveDocsMeta(docs);
      }
      summary.skipped += 1;
      const destMetaExists = fs.existsSync(store.getDocMetadataPath(docId));
      const destBinExists = isFolder || !srcBinPath || fs.existsSync(store.getDocBinaryPath(docId));
      if (destMetaExists && destBinExists) {
        if (unlinkVerifiedSource(metaPath)) summary.verifiedAndDeleted += 1;
        if (fs.existsSync(contentPath) && unlinkVerifiedSource(contentPath)) {
          summary.verifiedAndDeleted += 1;
        }
        if (srcBinPath && unlinkVerifiedSource(srcBinPath)) {
          summary.verifiedAndDeleted += 1;
        }
      }
      return;
    }

    const rec: DocRecord = {
      id: docId,
      userId,
      name,
      parentId,
      isFolder,
      type: detectedType,
      lastModified,
      size: srcBuffer ? srcBuffer.length : 0,
      tags,
      content: srcBuffer,
    };

    try {
      persistAndVerifyDoc(rec);
      summary.imported += 1;
      if (unlinkVerifiedSource(metaPath)) summary.verifiedAndDeleted += 1;
      if (fs.existsSync(contentPath) && unlinkVerifiedSource(contentPath)) {
        summary.verifiedAndDeleted += 1;
      }
      if (srcBinPath && unlinkVerifiedSource(srcBinPath)) {
        summary.verifiedAndDeleted += 1;
      }
    } catch (err) {
      docs.delete(rec.id);
      summary.failed += 1;
      const msg = `Verification failed importing ${metaPath}: ${
        err instanceof Error ? err.message : String(err)
      }. Legacy source preserved.`;
      summary.errors.push(msg);
      console.warn(`[legacy-import] ${msg}`);
    }
  };

  // Helper to import standalone files, UUID bundles, and subdirectories (including trash/)
  const CONTAINER_SUBDIRS = new Set(["rmapi", "sync", "documents"]);
  const importPlainDirectoryTree = (
    userId: string,
    dirPath: string,
    parentId = "",
    skipContainers = false,
    inTrashDir = false
  ) => {
    if (!fs.existsSync(dirPath)) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }

    const uuidStems = new Set(
      entries
        .filter((e) => e.isFile() && e.name.endsWith(".metadata"))
        .map((e) => e.name.slice(0, -".metadata".length))
    );

    for (const stem of uuidStems) {
      importRemarkableUuidBundle(
        userId,
        stem,
        path.join(dirPath, `${stem}.metadata`),
        dirPath,
        inTrashDir
      );
    }

    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry.name);
      if (entry.name.endsWith(".tmp")) continue;

      if (entry.isDirectory()) {
        if (
          uuidStems.has(entry.name) ||
          RESERVED_DIRS.has(entry.name) ||
          (skipContainers && CONTAINER_SUBDIRS.has(entry.name))
        ) {
          continue;
        }
        if (entry.name.toLowerCase() === "trash" && !inTrashDir && parentId === "") {
          importPlainDirectoryTree(userId, fullPath, "trash", false, true);
          continue;
        }
        const folderName = sanitizeLegacyEntryName(entry.name, "Imported Folder");
        let existingFolder = Array.from(docs.values()).find(
          (d) =>
            d.userId === userId &&
            d.parentId === parentId &&
            d.isFolder &&
            d.name.toLowerCase() === folderName.toLowerCase()
        );
        if (!existingFolder) {
          existingFolder = {
            id: crypto.randomUUID(),
            userId,
            name: folderName,
            parentId,
            isFolder: true,
            type: "",
            lastModified: new Date().toISOString(),
            size: 0,
            tags: [],
          };
          docs.set(existingFolder.id, existingFolder);
          store.saveDocMetadataOnly(existingFolder);
          store.saveDocsMeta(docs);
        }
        importPlainDirectoryTree(
          userId,
          fullPath,
          existingFolder.id,
          false,
          inTrashDir
        );
        continue;
      }

      if (!entry.isFile()) continue;
      if (
        entry.name === ".userprofile" ||
        entry.name === "users.json" ||
        entry.name === "user.json" ||
        entry.name === "profile.json" ||
        entry.name === "auth.json" ||
        entry.name.endsWith(".metadata") ||
        entry.name.endsWith(".content")
      ) {
        continue;
      }

      const ext = path.posix.extname(entry.name).toLowerCase();
      if (!LEGACY_DOC_EXTENSIONS.has(ext)) continue;

      const stem = entry.name.slice(0, -ext.length);
      if (uuidStems.has(stem)) continue;

      summary.sourcesChecked.push(fullPath);
      try {
        const srcBuf = fs.readFileSync(fullPath);
        const docType = detectPdfOrArchiveType(srcBuf, ext);
        if (!docType) {
          summary.failed += 1;
          const msg = `Invalid magic bytes for legacy document ${fullPath}. Source preserved.`;
          summary.errors.push(msg);
          console.warn(`[legacy-import] ${msg}`);
          continue;
        }
        const docName = sanitizeLegacyEntryName(stem, "Imported Document");
        const targetParentId = inTrashDir ? "trash" : parentId;
        const existingDoc = Array.from(docs.values()).find(
          (d) =>
            d.userId === userId &&
            d.parentId === targetParentId &&
            !d.isFolder &&
            d.name.toLowerCase() === docName.toLowerCase() &&
            d.size === srcBuf.length
        );
        if (existingDoc) {
          summary.skipped += 1;
          const destBinPath = store.getDocBinaryPath(existingDoc.id);
          if (fs.existsSync(destBinPath) && fs.statSync(destBinPath).size === srcBuf.length) {
            if (unlinkVerifiedSource(fullPath)) summary.verifiedAndDeleted += 1;
          }
          continue;
        }

        const rec: DocRecord = {
          id: crypto.randomUUID(),
          userId,
          name: docName,
          parentId: targetParentId,
          isFolder: false,
          type: docType,
          lastModified: fs.statSync(fullPath).mtime.toISOString(),
          size: srcBuf.length,
          tags: [],
          content: srcBuf,
        };

        persistAndVerifyDoc(rec);
        summary.imported += 1;
        if (unlinkVerifiedSource(fullPath)) {
          summary.verifiedAndDeleted += 1;
        }
      } catch (err) {
        summary.failed += 1;
        const msg = `Failed to verify legacy file ${fullPath}: ${
          err instanceof Error ? err.message : String(err)
        }. Legacy source preserved.`;
        summary.errors.push(msg);
        console.warn(`[legacy-import] ${msg}`);
      }
    }
  };

  let pendingAwaitingSetup = 0;

  for (const rootInfo of legacyRoots) {
    const rootDir = rootInfo.dir;
    if (!fs.existsSync(rootDir)) continue;

    const rootUsersJson = path.join(rootDir, "users.json");
    if (fs.existsSync(rootUsersJson) && fs.statSync(rootUsersJson).isFile()) {
      importProfileFile(rootUsersJson);
    }

    const usersContainer = path.join(rootDir, "users");
    const userDirCandidates: Array<{ userId: string; dir: string }> = [];

    if (fs.existsSync(usersContainer) && fs.statSync(usersContainer).isDirectory()) {
      for (const entry of fs.readdirSync(usersContainer, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          const uid = ctx.sanitizeUid(entry.name);
          if (uid) userDirCandidates.push({ userId: uid, dir: path.join(usersContainer, entry.name) });
        }
      }
    }

    for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (RESERVED_DIRS.has(entry.name) || entry.name === "users") continue;
      const uid = ctx.sanitizeUid(entry.name);
      if (!uid) continue;

      const dirPath = path.join(rootDir, entry.name);
      const looksLikeUserDir =
        users.has(uid) ||
        fs.existsSync(path.join(dirPath, ".userprofile")) ||
        fs.existsSync(path.join(dirPath, "user.json")) ||
        fs.existsSync(path.join(dirPath, "profile.json")) ||
        fs.existsSync(path.join(dirPath, "rmapi")) ||
        fs.existsSync(path.join(dirPath, "sync")) ||
        fs.existsSync(path.join(dirPath, "documents")) ||
        fs.existsSync(path.join(dirPath, "trash")) ||
        fs.readdirSync(dirPath).some(
          (f) => f.endsWith(".metadata") || LEGACY_DOC_EXTENSIONS.has(path.posix.extname(f).toLowerCase())
        );

      if (looksLikeUserDir) {
        userDirCandidates.push({ userId: uid, dir: dirPath });
      }
    }

    for (const cand of userDirCandidates) {
      let resolvedUid = cand.userId;
      for (const profileFile of [".userprofile", "user.json", "profile.json", "auth.json"]) {
        const p = path.join(cand.dir, profileFile);
        if (fs.existsSync(p) && fs.statSync(p).isFile()) {
          const importedId = importProfileFile(p, cand.userId);
          if (importedId) resolvedUid = importedId;
        }
      }

      if (!users.has(resolvedUid)) {
        const ciMatch = Array.from(users.values()).find(
          (u) => u.id.toLowerCase() === resolvedUid.toLowerCase()
        );
        if (ciMatch) {
          resolvedUid = ciMatch.id;
        }
      }

      if (!users.has(resolvedUid)) {
        const fallbackAdmin = Array.from(users.values()).find((u) => u.isAdmin);
        if (!fallbackAdmin) {
          pendingAwaitingSetup += 1;
          continue;
        }
        resolvedUid = fallbackAdmin.id;
      }

      const syncDir = path.join(cand.dir, "sync");
      if (fs.existsSync(syncDir) && fs.statSync(syncDir).isDirectory()) {
        const handledAsSync15 = importSync15Tree(resolvedUid, syncDir);
        if (!handledAsSync15) {
          importPlainDirectoryTree(resolvedUid, syncDir, "", false);
        }
      }

      for (const subName of ["rmapi", "documents"]) {
        const subDir = path.join(cand.dir, subName);
        if (fs.existsSync(subDir) && fs.statSync(subDir).isDirectory()) {
          importPlainDirectoryTree(resolvedUid, subDir, "", false);
        }
      }
      importPlainDirectoryTree(resolvedUid, cand.dir, "", true);
    }

    const protectedRoots = new Set<string>([
      path.resolve(store.dataDir),
      path.resolve(store.stateDir),
      path.resolve(store.filesDir),
      path.resolve(store.tmpDir),
      path.resolve(store.dataDir, "sync"),
    ]);
    pruneEmptyLegacyDirs(rootDir, protectedRoots);
  }

  if (
    summary.sourcesChecked.length > 0 ||
    summary.imported > 0 ||
    summary.skipped > 0 ||
    summary.failed > 0
  ) {
    console.log(
      `[legacy-import] summary=${JSON.stringify({
        imported: summary.imported,
        verifiedAndDeleted: summary.verifiedAndDeleted,
        skipped: summary.skipped,
        failed: summary.failed,
      })}`
    );
  } else if (pendingAwaitingSetup > 0) {
    console.log(
      `[legacy-import] Found ${pendingAwaitingSetup} legacy user folder(s) awaiting initial admin setup.`
    );
  }

  return summary;
}
