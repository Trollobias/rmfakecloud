export interface IntegrationRecord {
  ID: string;
  Provider: string;
  Name: string;
  Username?: string;
  Password?: string;
  Address?: string;
  ActiveTransfers?: boolean;
  Insecure?: boolean;
  Accesstoken?: string;
  Path?: string;
  Endpoint?: string;
}

export interface PairedDeviceRecord {
  deviceId: string;
  deviceDesc: string;
  pairedAt: string;
}

export interface UserRecord {
  id: string;
  email: string;
  name: string;
  passwordHash: string;
  isAdmin: boolean;
  sync15: boolean;
  createdAt: string;
  integrations: IntegrationRecord[];
  devices?: PairedDeviceRecord[];
}

export interface DocRecord {
  id: string;
  userId: string;
  name: string;
  parentId: string; // "" for root, "trash" for trash, or folder id
  isFolder: boolean;
  type: "pdf" | "epub" | "notebook" | "";
  lastModified: string;
  size: number;
  tags: string[];
  content?: Buffer;
}

export interface PasscodeResetRecord {
  RequestID: string;
  UserID: string;
  DeviceID: string;
  DeviceName: string;
  Created: string;
  Approved: boolean;
}

export interface PairingCodeRecord {
  userId: string;
  createdAt: number;
}

export interface PersistedServerConfig {
  allowRegistration?: boolean;
  authHeaderName?: string;
  migratedAt?: string;
  legacyEnv?: Record<string, string>;
}

export interface LegacyImportSummary {
  enabled: boolean;
  sourcesChecked: string[];
  imported: number;
  verifiedAndDeleted: number;
  skipped: number;
  failed: number;
  errors: string[];
}
