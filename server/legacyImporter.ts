import crypto from "crypto";
import fs from "fs";
import path from "path";
import {
  normalizeTags,
  stripControlChars,
  type PersistentStore,
} from "./storage";
import type {
  DocRecord,
  IntegrationRecord,
  LegacyImportSummary,
  PersistedServerConfig,
  UserRecord,
} from "./types";

const RESERVED_DIRS = new Set(["state", "files", "tmp"]);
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

function detectPdfOrArchiveType(buf: Buffer, fallbackExt: string): "pdf" | "epub" | "notebook" | null {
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

/**
 * Imports legacy rmfakecloud config, users (preserving userId & bcrypt/scrypt
 * hashes), folders, documents, and reMarkable .metadata tags. Verifies every
 * migrated file's existence, byte size, SHA-256 digest, and metadata JSON parse
 * before unlinking the legacy source file.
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
    const candidateId = String(
      rawObj.id ?? rawObj.userid ?? rawObj.UserID ?? rawObj.username ?? rawKey ?? ""
    ).trim();
    const uid = ctx.sanitizeUid(candidateId);
    if (!uid) return null;

    if (users.has(uid)) {
      summary.skipped += 1;
      return users.get(uid)!;
    }

    const rawHash = String(
      rawObj.passwordHash ??
        rawObj.PasswordHash ??
        rawObj.password_hash ??
        rawObj.hash ??
        ""
    ).trim();
    const rawPlain = String(rawObj.password ?? rawObj.Password ?? "");
    const passwordHash =
      rawHash.startsWith("$2a$") ||
      rawHash.startsWith("$2b$") ||
      rawHash.startsWith("$2y$") ||
      rawHash.includes(":")
        ? rawHash
        : rawPlain
          ? ctx.hashPassword(rawPlain)
          : "";

    if (!passwordHash) {
      return null;
    }

    const email = String(rawObj.email ?? rawObj.Email ?? uid).trim() || uid;
    const roles = Array.isArray(rawObj.Roles)
      ? rawObj.Roles.map((r: unknown) => String(r).toLowerCase())
      : [];
    const isAdmin = Boolean(
      rawObj.isAdmin ?? rawObj.IsAdmin ?? rawObj.admin ?? roles.includes("admin")
    );
    const integrations: IntegrationRecord[] = Array.isArray(rawObj.integrations)
      ? rawObj.integrations
      : [];

    const user: UserRecord = {
      id: uid,
      email,
      name: String(rawObj.name ?? rawObj.Name ?? uid),
      passwordHash,
      isAdmin,
      sync15: rawObj.sync15 !== undefined ? Boolean(rawObj.sync15) : true,
      createdAt: parseIsoOrEpochMs(rawObj.createdAt ?? rawObj.CreatedAt),
      integrations,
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

  // 1. Optional legacy config file import (LEGACY_CONFIG_PATH or DATA_DIR/config.env|rmfakecloud.json)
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

  // Helper to import a single legacy user.json / profile.json / users.json
  const importUsersJsonFile = (filePath: string, hintUserId?: string): string | null => {
    summary.sourcesChecked.push(filePath);
    const parsed = safeParseJson(filePath);
    if (!parsed.ok) {
      summary.failed += 1;
      const msg = `Legacy user JSON invalid (${filePath}): ${parsed.error}. Source preserved.`;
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
      if (
        "passwordHash" in data ||
        "PasswordHash" in data ||
        "password" in data ||
        "userid" in data ||
        "UserID" in data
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

  // Helper to migrate a reMarkable UUID bundle (.metadata + optional .content + binary blob)
  const importRemarkableUuidBundle = (
    userId: string,
    uuid: string,
    metaPath: string,
    dirPath: string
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
      meta.deleted === true || rawParent === "trash"
        ? "trash"
        : rawParent === "root"
          ? ""
          : rawParent;

    const tags = normalizeTags([
      ...(Array.isArray(meta.tags) ? meta.tags : []),
      ...(Array.isArray(contentMeta?.tags) ? contentMeta.tags : []),
    ]);

    const name = sanitizeLegacyEntryName(
      String(meta.visibleName || uuid),
      isFolder ? "Imported Folder" : "Imported Document"
    );
    const lastModified = parseIsoOrEpochMs(meta.lastModified);

    // Find binary payload if document
    let srcBinPath: string | null = null;
    let srcBuffer: Buffer | undefined;
    let detectedType: "pdf" | "epub" | "notebook" | "" = isFolder ? "" : "pdf";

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
        srcBuffer = fs.readFileSync(srcBinPath);
        const ext = path.posix.extname(srcBinPath).toLowerCase();
        const inferred = detectPdfOrArchiveType(srcBuffer, ext || ".pdf");
        if (!inferred) {
          summary.failed += 1;
          const msg = `Unsupported/corrupt legacy binary ${srcBinPath}. Source preserved.`;
          summary.errors.push(msg);
          console.warn(`[legacy-import] ${msg}`);
          return;
        }
        detectedType = inferred;
      } else if (typeof contentMeta?.fileType === "string") {
        const ft = contentMeta.fileType.toLowerCase();
        detectedType = ft === "epub" ? "epub" : ft === "pdf" ? "pdf" : "notebook";
      }
    }

    if (docs.has(docId)) {
      // Idempotent merge of tags if already present; verify before cleaning up legacy duplicate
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
      docs.set(rec.id, rec);
      store.saveDocBinaryAndMeta(rec);
      store.saveDocsMeta(docs);

      // Explicit Verification Step: verify binary size + SHA-256 digest & metadata JSON parse
      const destMetaPath = store.getDocMetadataPath(rec.id);
      const destMetaParsed = safeParseJson(destMetaPath);
      if (!destMetaParsed.ok || destMetaParsed.data?.visibleName !== rec.name) {
        throw new Error("Destination .metadata verification failed");
      }

      const docsStateParsed = safeParseJson(docsStatePath);
      if (
        !docsStateParsed.ok ||
        !Array.isArray(docsStateParsed.data) ||
        !docsStateParsed.data.some((d: any) => d && d.id === rec.id && d.userId === userId)
      ) {
        throw new Error("docs.json index verification failed");
      }

      if (!isFolder && srcBinPath && srcBuffer) {
        const destBinPath = store.getDocBinaryPath(rec.id);
        const destStat = fs.statSync(destBinPath);
        if (destStat.size !== srcBuffer.length) {
          throw new Error(
            `Byte size mismatch: source=${srcBuffer.length}, dest=${destStat.size}`
          );
        }
        const destBuf = fs.readFileSync(destBinPath);
        if (sha256Buffer(destBuf) !== sha256Buffer(srcBuffer)) {
          throw new Error("SHA-256 digest mismatch after atomic write");
        }
      }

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

  // Helper to import standalone files & subdirectories for a user
  const CONTAINER_SUBDIRS = new Set(["rmapi", "sync", "documents"]);
  const importPlainDirectoryTree = (
    userId: string,
    dirPath: string,
    parentId = "",
    skipContainers = false
  ) => {
    if (!fs.existsSync(dirPath)) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }

    // Skip files that belong to UUID .metadata bundles (handled separately)
    const uuidStems = new Set(
      entries
        .filter((e) => e.isFile() && e.name.endsWith(".metadata"))
        .map((e) => e.name.slice(0, -".metadata".length))
    );

    // First import any UUID .metadata bundles inside this directory
    for (const stem of uuidStems) {
      importRemarkableUuidBundle(
        userId,
        stem,
        path.join(dirPath, `${stem}.metadata`),
        dirPath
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
        importPlainDirectoryTree(userId, fullPath, existingFolder.id);
        continue;
      }

      if (!entry.isFile()) continue;
      if (
        entry.name === "users.json" ||
        entry.name === "user.json" ||
        entry.name === "profile.json" ||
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
        const existingDoc = Array.from(docs.values()).find(
          (d) =>
            d.userId === userId &&
            d.parentId === parentId &&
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
          parentId,
          isFolder: false,
          type: docType,
          lastModified: fs.statSync(fullPath).mtime.toISOString(),
          size: srcBuf.length,
          tags: [],
          content: srcBuf,
        };
        docs.set(rec.id, rec);
        store.saveDocBinaryAndMeta(rec);
        store.saveDocsMeta(docs);

        // Verify size, SHA-256 digest, and metadata JSON
        const destBinPath = store.getDocBinaryPath(rec.id);
        const destStat = fs.statSync(destBinPath);
        if (destStat.size !== srcBuf.length) {
          throw new Error(`Byte size mismatch on ${fullPath}`);
        }
        if (sha256Buffer(fs.readFileSync(destBinPath)) !== sha256Buffer(srcBuf)) {
          throw new Error(`SHA-256 digest mismatch on ${fullPath}`);
        }
        const metaCheck = safeParseJson(store.getDocMetadataPath(rec.id));
        if (!metaCheck.ok) {
          throw new Error(`Metadata parse check failed on ${rec.id}`);
        }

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

    // Top-level users.json
    const rootUsersJson = path.join(rootDir, "users.json");
    if (fs.existsSync(rootUsersJson) && fs.statSync(rootUsersJson).isFile()) {
      importUsersJsonFile(rootUsersJson);
    }

    // Legacy `users/<userId>/...` or direct `<userId>/...` directories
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
        fs.existsSync(path.join(dirPath, "user.json")) ||
        fs.existsSync(path.join(dirPath, "profile.json")) ||
        fs.existsSync(path.join(dirPath, "rmapi")) ||
        fs.existsSync(path.join(dirPath, "sync")) ||
        fs.existsSync(path.join(dirPath, "documents")) ||
        fs.readdirSync(dirPath).some(
          (f) => f.endsWith(".metadata") || LEGACY_DOC_EXTENSIONS.has(path.posix.extname(f).toLowerCase())
        );

      if (looksLikeUserDir) {
        userDirCandidates.push({ userId: uid, dir: dirPath });
      }
    }

    for (const cand of userDirCandidates) {
      let resolvedUid = cand.userId;
      for (const profileFile of ["user.json", "profile.json", "auth.json"]) {
        const p = path.join(cand.dir, profileFile);
        if (fs.existsSync(p) && fs.statSync(p).isFile()) {
          const importedId = importUsersJsonFile(p, cand.userId);
          if (importedId) resolvedUid = importedId;
        }
      }

      // If files exist for a known or legacy-mapped user, preserve canonical ownership
      if (!users.has(resolvedUid)) {
        // Check if an existing user matches case-insensitively
        const ciMatch = Array.from(users.values()).find(
          (u) => u.id.toLowerCase() === resolvedUid.toLowerCase()
        );
        if (ciMatch) {
          resolvedUid = ciMatch.id;
        }
      }

      if (!users.has(resolvedUid)) {
        // Preserve canonical ownership without inventing an unreachable password;
        // admin or user profile can reset if no password hash was in legacy folder.
        const fallbackAdmin = Array.from(users.values()).find((u) => u.isAdmin);
        if (!fallbackAdmin) {
          pendingAwaitingSetup += 1;
          continue;
        }
        resolvedUid = fallbackAdmin.id;
      }

      for (const subName of ["rmapi", "sync", "documents"]) {
        const subDir = path.join(cand.dir, subName);
        if (fs.existsSync(subDir) && fs.statSync(subDir).isDirectory()) {
          importPlainDirectoryTree(resolvedUid, subDir, "", false);
        }
      }
      importPlainDirectoryTree(resolvedUid, cand.dir, "", true);
    }

    // Prune empty legacy subdirectories while protecting DATA_DIR and its canonical subfolders
    const protectedRoots = new Set<string>([
      path.resolve(store.dataDir),
      path.resolve(store.stateDir),
      path.resolve(store.filesDir),
      path.resolve(store.tmpDir),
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
      `[legacy-import] Found ${pendingAwaitingSetup} legacy user folder(s) without user.json; documents will import automatically after initial admin setup.`
    );
  }

  return summary;
}
