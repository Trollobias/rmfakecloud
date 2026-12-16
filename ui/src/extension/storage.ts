import type {
  AuthMode,
  ExtensionSettings,
  InfiniteScrollPolicy,
  PaperFormat,
  PushJobStatus,
  ThemePreference,
} from "./types";

export const SETTINGS_STORAGE_KEY = "rmfc_settings_v1";
export const STATUS_STORAGE_KEY = "rmfc_push_status_v1";
export const STATUS_EVENT_NAME = "rmfc:job-status-update";
export const SETTINGS_EVENT_NAME = "rmfc:settings-update";

const VALID_AUTH_MODES: ReadonlySet<AuthMode> = new Set([
  "bearer",
  "cookie",
  "header",
  "basic",
]);

const VALID_THEME_PREFS: ReadonlySet<ThemePreference> = new Set([
  "system",
  "light",
  "dark",
]);

const VALID_PAPER_FORMATS: ReadonlySet<PaperFormat> = new Set([
  "remarkable-paper-pro",
  "a4",
  "letter",
]);

const VALID_INFINITE_POLICIES: ReadonlySet<InfiniteScrollPolicy> = new Set([
  "ask",
  "unlimited",
  "cap",
]);

interface ChromeStorageAreaLike {
  get: (
    keys: string | string[],
    cb?: (items: Record<string, unknown>) => void
  ) => Promise<Record<string, unknown>> | void;
  set: (items: Record<string, unknown>, cb?: () => void) => Promise<void> | void;
  remove?: (keys: string | string[], cb?: () => void) => Promise<void> | void;
}

interface ChromeLike {
  storage?: {
    local?: ChromeStorageAreaLike;
    onChanged?: {
      addListener: (
        cb: (
          changes: Record<string, { oldValue?: unknown; newValue?: unknown }>,
          areaName: string
        ) => void
      ) => void;
      removeListener: (
        cb: (
          changes: Record<string, { oldValue?: unknown; newValue?: unknown }>,
          areaName: string
        ) => void
      ) => void;
    };
  };
  runtime?: {
    id?: string;
    lastError?: { message?: string };
    sendMessage?: (message: unknown, cb?: (response?: unknown) => void) => Promise<unknown> | void;
    onMessage?: {
      addListener: (
        cb: (
          message: unknown,
          sender: unknown,
          sendResponse: (response?: unknown) => void
        ) => boolean | void
      ) => void;
      removeListener: (
        cb: (
          message: unknown,
          sender: unknown,
          sendResponse: (response?: unknown) => void
        ) => boolean | void
      ) => void;
    };
  };
}

function getChromeApi(): ChromeLike | undefined {
  const g = globalThis as unknown as { chrome?: ChromeLike };
  return g.chrome;
}

export function isChromeExtensionStorage(): boolean {
  const ch = getChromeApi();
  return Boolean(ch?.storage?.local && ch?.runtime?.id);
}

export function getDefaultSettings(): ExtensionSettings {
  const isBrowserWeb =
    typeof window !== "undefined" &&
    typeof window.location?.origin === "string" &&
    /^https?:\/\//i.test(window.location.origin) &&
    !isChromeExtensionStorage();

  return {
    baseUrl: isBrowserWeb ? window.location.origin : "",
    uploadPath: "/api/v1/upload",
    defaultFolder: "/Web Articles",
    authMode: isBrowserWeb ? "cookie" : "bearer",
    authToken: "",
    authHeaderName: "X-Session-Token",
    rememberLastFolder: true,
    lastUsedFolder: "",
    defaultTags: "",
    themePreference: "system",
    paperFormat: "remarkable-paper-pro",
    landscape: false,
    declutter: false,
    infiniteScrollPolicy: "ask",
    defaultMaxPages: 25,
  };
}

export function normalizeBaseUrl(raw: string): string {
  return String(raw || "").trim().replace(/\/+$/, "");
}

export function normalizeUploadPath(raw: string): string {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return "/api/v1/upload";
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

function stripControlChars(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 32 && code !== 127) {
      out += value[i];
    }
  }
  return out;
}

export function normalizeFolderPath(raw: string): string {
  const cleaned = stripControlChars(String(raw || "").trim()).replace(/\\/g, "/");
  if (!cleaned) return "";
  const segments = cleaned
    .split("/")
    .map((s) => s.trim())
    .filter((s) => Boolean(s) && s !== "." && s !== "..");
  if (!segments.length) return "";
  return `/${segments.join("/")}`;
}

export function sanitizePdfFilename(raw: string): string {
  const base = stripControlChars(String(raw || ""))
    .replace(/[/\\:*?"<>|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const stripped = base.replace(/\.pdf$/i, "").replace(/^\.+/, "").trim();
  const safeBase = (stripped || "web-article").slice(0, 140);
  return `${safeBase}.pdf`;
}

export function sanitizeHeaderName(raw: string): string {
  const cleaned = String(raw || "")
    .trim()
    .replace(/[^A-Za-z0-9-]/g, "");
  return cleaned || "X-Session-Token";
}

export function normalizeTagList(raw: unknown): string[] {
  const items = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? raw.split(",")
      : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const cleaned = stripControlChars(String(item || ""))
      .replace(/[,;]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 32);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= 12) break;
  }
  return out;
}

export function formatTagsInput(raw: unknown): string {
  return normalizeTagList(raw).join(", ");
}

export function coerceSettings(raw: unknown): ExtensionSettings {
  const defaults = getDefaultSettings();
  if (!raw || typeof raw !== "object") {
    return defaults;
  }
  const obj = raw as Partial<ExtensionSettings>;
  const authMode = VALID_AUTH_MODES.has(obj.authMode as AuthMode)
    ? (obj.authMode as AuthMode)
    : defaults.authMode;
  const themePreference = VALID_THEME_PREFS.has(
    obj.themePreference as ThemePreference
  )
    ? (obj.themePreference as ThemePreference)
    : defaults.themePreference;

  const rawFormat = (obj as { paperFormat?: string }).paperFormat;
  const coercedFormat: PaperFormat =
    rawFormat === "remarkable"
      ? "remarkable-paper-pro"
      : VALID_PAPER_FORMATS.has(rawFormat as PaperFormat)
        ? (rawFormat as PaperFormat)
        : defaults.paperFormat;

  const infiniteScrollPolicy: InfiniteScrollPolicy = VALID_INFINITE_POLICIES.has(
    obj.infiniteScrollPolicy as InfiniteScrollPolicy
  )
    ? (obj.infiniteScrollPolicy as InfiniteScrollPolicy)
    : defaults.infiniteScrollPolicy;

  const rawMaxPages = Number(obj.defaultMaxPages);
  const defaultMaxPages =
    Number.isFinite(rawMaxPages) && rawMaxPages >= 1
      ? Math.min(500, Math.round(rawMaxPages))
      : defaults.defaultMaxPages;

  return {
    baseUrl:
      typeof obj.baseUrl === "string"
        ? normalizeBaseUrl(obj.baseUrl)
        : defaults.baseUrl,
    uploadPath:
      typeof obj.uploadPath === "string"
        ? normalizeUploadPath(obj.uploadPath)
        : defaults.uploadPath,
    defaultFolder:
      typeof obj.defaultFolder === "string"
        ? normalizeFolderPath(obj.defaultFolder)
        : defaults.defaultFolder,
    authMode,
    authToken:
      typeof obj.authToken === "string" ? obj.authToken : defaults.authToken,
    authHeaderName:
      typeof obj.authHeaderName === "string"
        ? sanitizeHeaderName(obj.authHeaderName)
        : defaults.authHeaderName,
    rememberLastFolder:
      typeof obj.rememberLastFolder === "boolean"
        ? obj.rememberLastFolder
        : defaults.rememberLastFolder,
    lastUsedFolder:
      typeof obj.lastUsedFolder === "string"
        ? normalizeFolderPath(obj.lastUsedFolder)
        : defaults.lastUsedFolder,
    defaultTags:
      typeof obj.defaultTags === "string"
        ? formatTagsInput(obj.defaultTags)
        : defaults.defaultTags,
    themePreference,
    paperFormat: coercedFormat,
    landscape:
      typeof obj.landscape === "boolean" ? obj.landscape : defaults.landscape,
    declutter:
      typeof obj.declutter === "boolean" ? obj.declutter : defaults.declutter,
    infiniteScrollPolicy,
    defaultMaxPages,
  };
}

async function readStorageKey(key: string): Promise<unknown> {
  const ch = getChromeApi();
  if (ch?.storage?.local) {
    return await new Promise<unknown>((resolve) => {
      try {
        const maybePromise = ch.storage!.local!.get(key, (items) => {
          resolve(items ? items[key] : undefined);
        });
        if (maybePromise && typeof (maybePromise as Promise<Record<string, unknown>>).then === "function") {
          (maybePromise as Promise<Record<string, unknown>>)
            .then((items) => resolve(items ? items[key] : undefined))
            .catch(() => resolve(undefined));
        }
      } catch {
        resolve(undefined);
      }
    });
  }

  try {
    if (typeof localStorage !== "undefined") {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : undefined;
    }
  } catch {
    // ignore storage read errors in restricted contexts
  }
  return undefined;
}

async function writeStorageKey(key: string, value: unknown): Promise<void> {
  const ch = getChromeApi();
  if (ch?.storage?.local) {
    await new Promise<void>((resolve, reject) => {
      try {
        const maybePromise = ch.storage!.local!.set({ [key]: value }, () => {
          if (ch.runtime?.lastError) {
            reject(new Error(ch.runtime.lastError.message || "Storage write error"));
            return;
          }
          resolve();
        });
        if (maybePromise && typeof (maybePromise as Promise<void>).then === "function") {
          (maybePromise as Promise<void>).then(() => resolve()).catch(reject);
        }
      } catch (err) {
        reject(err);
      }
    });
    return;
  }

  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(key, JSON.stringify(value));
    }
  } catch {
    // ignore storage quota errors
  }
}

export async function loadSettings(): Promise<ExtensionSettings> {
  const stored = await readStorageKey(SETTINGS_STORAGE_KEY);
  return coerceSettings(stored);
}

export async function saveSettings(
  next: Partial<ExtensionSettings>
): Promise<ExtensionSettings> {
  const current = await loadSettings();
  const merged = coerceSettings({ ...current, ...next });
  await writeStorageKey(SETTINGS_STORAGE_KEY, merged);

  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent<ExtensionSettings>(SETTINGS_EVENT_NAME, { detail: merged })
    );
  }
  return merged;
}

export async function patchSettings(
  partial: Partial<ExtensionSettings>
): Promise<ExtensionSettings> {
  return saveSettings(partial);
}

export async function resetSettings(): Promise<ExtensionSettings> {
  const defaults = getDefaultSettings();
  await writeStorageKey(SETTINGS_STORAGE_KEY, defaults);
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent<ExtensionSettings>(SETTINGS_EVENT_NAME, { detail: defaults })
    );
  }
  return defaults;
}

export function getIdlePushStatus(): PushJobStatus {
  return {
    phase: "idle",
    jobId: "",
    updatedAt: new Date().toISOString(),
  };
}

export async function loadPushStatus(): Promise<PushJobStatus> {
  const stored = await readStorageKey(STATUS_STORAGE_KEY);
  if (!stored || typeof stored !== "object") {
    return getIdlePushStatus();
  }
  const s = stored as Partial<PushJobStatus>;
  return {
    phase: s.phase || "idle",
    jobId: s.jobId || "",
    updatedAt: s.updatedAt || new Date().toISOString(),
    filename: s.filename,
    folder: s.folder,
    sizeBytes: s.sizeBytes,
    durationMs: s.durationMs,
    httpStatus: s.httpStatus,
    debuggerDetached: s.debuggerDetached,
    documentId: s.documentId,
    tags: Array.isArray(s.tags) ? normalizeTagList(s.tags) : undefined,
    paperFormat: s.paperFormat,
    captureMode: s.captureMode,
    fallbackNote: s.fallbackNote,
    cappedAtPages: s.cappedAtPages,
    estimatedPages: s.estimatedPages,
    infiniteScroll: s.infiniteScroll,
    message: s.message,
    actionHint: s.actionHint,
  };
}

export async function savePushStatus(status: PushJobStatus): Promise<void> {
  await writeStorageKey(STATUS_STORAGE_KEY, status);

  const ch = getChromeApi();
  if (ch?.runtime?.sendMessage) {
    try {
      const maybePromise = ch.runtime.sendMessage({
        type: "JOB_STATUS_UPDATE",
        payload: status,
      });
      if (maybePromise && typeof (maybePromise as Promise<unknown>).catch === "function") {
        (maybePromise as Promise<unknown>).catch(() => {
          // No popup listener currently open; status is already stored in chrome.storage.local
        });
      }
    } catch {
      // ignore closed receiver errors
    }
  }

  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent<PushJobStatus>(STATUS_EVENT_NAME, { detail: status })
    );
  }
}

export function subscribeSettings(
  listener: (settings: ExtensionSettings) => void
): () => void {
  const cleanups: Array<() => void> = [];
  const ch = getChromeApi();

  if (ch?.storage?.onChanged) {
    const onChromeChange = (
      changes: Record<string, { newValue?: unknown }>,
      areaName: string
    ) => {
      if (areaName === "local" && changes[SETTINGS_STORAGE_KEY]?.newValue) {
        listener(coerceSettings(changes[SETTINGS_STORAGE_KEY].newValue));
      }
    };
    ch.storage.onChanged.addListener(onChromeChange);
    cleanups.push(() => ch.storage?.onChanged?.removeListener(onChromeChange));
  }

  if (typeof window !== "undefined") {
    const onCustom = (evt: Event) => {
      const ce = evt as CustomEvent<ExtensionSettings>;
      if (ce.detail) listener(coerceSettings(ce.detail));
    };
    const onStorage = (evt: StorageEvent) => {
      if (evt.key === SETTINGS_STORAGE_KEY && evt.newValue) {
        try {
          listener(coerceSettings(JSON.parse(evt.newValue)));
        } catch {
          // ignore malformed storage values
        }
      }
    };
    window.addEventListener(SETTINGS_EVENT_NAME, onCustom);
    window.addEventListener("storage", onStorage);
    cleanups.push(() => {
      window.removeEventListener(SETTINGS_EVENT_NAME, onCustom);
      window.removeEventListener("storage", onStorage);
    });
  }

  return () => {
    for (const fn of cleanups) fn();
  };
}

export function subscribePushStatus(
  listener: (status: PushJobStatus) => void
): () => void {
  const cleanups: Array<() => void> = [];
  const ch = getChromeApi();

  if (ch?.storage?.onChanged) {
    const onChromeChange = (
      changes: Record<string, { newValue?: unknown }>,
      areaName: string
    ) => {
      if (areaName === "local" && changes[STATUS_STORAGE_KEY]?.newValue) {
        listener(changes[STATUS_STORAGE_KEY].newValue as PushJobStatus);
      }
    };
    ch.storage.onChanged.addListener(onChromeChange);
    cleanups.push(() => ch.storage?.onChanged?.removeListener(onChromeChange));
  }

  if (ch?.runtime?.onMessage) {
    const onRuntimeMessage = (message: unknown) => {
      if (
        message &&
        typeof message === "object" &&
        (message as { type?: string }).type === "JOB_STATUS_UPDATE" &&
        (message as { payload?: unknown }).payload
      ) {
        listener((message as { payload: PushJobStatus }).payload);
      }
    };
    ch.runtime.onMessage.addListener(onRuntimeMessage);
    cleanups.push(() => ch.runtime?.onMessage?.removeListener(onRuntimeMessage));
  }

  if (typeof window !== "undefined") {
    const onCustom = (evt: Event) => {
      const ce = evt as CustomEvent<PushJobStatus>;
      if (ce.detail) listener(ce.detail);
    };
    const onStorage = (evt: StorageEvent) => {
      if (evt.key === STATUS_STORAGE_KEY && evt.newValue) {
        try {
          listener(JSON.parse(evt.newValue) as PushJobStatus);
        } catch {
          // ignore malformed values
        }
      }
    };
    window.addEventListener(STATUS_EVENT_NAME, onCustom);
    window.addEventListener("storage", onStorage);
    cleanups.push(() => {
      window.removeEventListener(STATUS_EVENT_NAME, onCustom);
      window.removeEventListener("storage", onStorage);
    });
  }

  return () => {
    for (const fn of cleanups) fn();
  };
}
