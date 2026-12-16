export type AuthMode = "bearer" | "cookie" | "header" | "basic";

export type ThemePreference = "system" | "light" | "dark";

export type PaperFormat = "remarkable-paper-pro" | "a4" | "letter";

export type CaptureMode = "cdp-full-page" | "direct-pdf" | "cdp-fallback";

export type PdfExtractionStrategy =
  | "in-tab-fetch"
  | "background-fetch"
  | "cdp-resource"
  | "cdp-network";

export type InfiniteScrollPolicy = "ask" | "unlimited" | "cap";

export interface CaptureOptions {
  paperFormat: PaperFormat;
  landscape: boolean;
  declutter: boolean;
  printBackground: boolean;
  mediaMode: "print" | "screen";
  /**
   * Optional maximum page cap. `null` or `undefined` means unlimited pages.
   */
  maxPages?: number | null;
  /**
   * When true, proceed even if infinite scroll is detected without pausing for confirmation.
   */
  ignoreInfiniteScrollWarning?: boolean;
}

export interface InfiniteScrollReport {
  detected: boolean;
  growthEvents: number;
  initialHeightPx: number;
  finalHeightPx: number;
  estimatedPages: number;
}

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
  paperFormat: PaperFormat;
  landscape: boolean;
  declutter: boolean;
  infiniteScrollPolicy: InfiniteScrollPolicy;
  defaultMaxPages: number;
}

export type PushJobPhase =
  | "idle"
  | "capturing"
  | "infinite-scroll-warning"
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
  paperFormat?: PaperFormat;
  captureMode?: CaptureMode;
  extractionStrategy?: PdfExtractionStrategy;
  fallbackNote?: string;
  cappedAtPages?: number | null;
  estimatedPages?: number;
  infiniteScroll?: InfiniteScrollReport;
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
    | "PDF_EXTRACTION_FAILED"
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
