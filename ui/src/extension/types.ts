export type AuthMode = "bearer" | "cookie" | "header" | "basic";

export type ThemePreference = "system" | "light" | "dark";

export interface ExtensionSettings {
  baseUrl: string;
  uploadPath: string;
  defaultFolder: string;
  authMode: AuthMode;
  authToken: string;
  authHeaderName: string;
  rememberLastFolder: boolean;
  lastUsedFolder: string;
  defaultTags: string;
  themePreference: ThemePreference;
}

export type PushJobPhase =
  | "idle"
  | "capturing"
  | "uploading"
  | "uploaded"
  | "error";

export interface PushJobStatus {
  phase: PushJobPhase;
  jobId: string;
  updatedAt: string;
  filename?: string;
  folder?: string;
  sizeBytes?: number;
  durationMs?: number;
  httpStatus?: number;
  debuggerDetached?: boolean;
  documentId?: string;
  tags?: string[];
  message?: string;
  actionHint?: string;
}

export interface ConnectionTestResult {
  ok: boolean;
  httpStatus?: number;
  durationMs: number;
  message: string;
  actionHint?: string;
  serverInfo?: {
    server?: string;
    user?: string;
    authMode?: string;
    uploadPath?: string;
  };
}

export interface UploadErrorDiagnostic {
  httpStatus?: number;
  code:
    | "INVALID_CONFIG"
    | "AUTH_UNAUTHORIZED"
    | "AUTH_FORBIDDEN"
    | "ENDPOINT_NOT_FOUND"
    | "PAYLOAD_TOO_LARGE"
    | "VALIDATION_ERROR"
    | "SERVER_ERROR"
    | "TIMEOUT"
    | "NETWORK_ERROR"
    | "UNKNOWN";
  message: string;
  actionHint: string;
}

export interface ForkUploadAdaptation {
  /**
   * Override multipart form field names or switch to raw `application/pdf`
   * upload body for forks with custom server parsers.
   */
  bodyMode?: "multipart" | "raw";
  fileFieldName?: string;
  filenameFieldName?: string;
  folderFieldName?: string;
  parentFieldName?: string;
  folderHeaderName?: string;
  tagsFieldName?: string;
  tagsHeaderName?: string;
  extraFields?: Record<string, string>;
}

export interface UploadPdfOptions {
  pdfBytes: Uint8Array;
  filename: string;
  folder?: string;
  tags?: string | string[];
  settings: ExtensionSettings;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  forkAdaptation?: ForkUploadAdaptation;
}

export interface UploadPdfResult {
  ok: true;
  httpStatus: number;
  filename: string;
  folder: string;
  tags: string[];
  sizeBytes: number;
  durationMs: number;
  documentId?: string;
  serverMessage?: string;
}

export interface ExtensionMessage {
  type: "JOB_STATUS_UPDATE" | "START_PUSH_PDF" | "GET_STATUS" | "TEST_CONNECTION";
  payload?: unknown;
}
