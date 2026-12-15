import fs from "fs";
import path from "path";
import { buildZipBuffer } from "./zip";

export interface PreconfiguredExtensionSettings {
  baseUrl: string;
  uploadPath: string;
  httpMethod: "POST" | "PUT";
  uploadFormat: "multipart" | "raw-pdf";
  fileFieldName: string;
  folderFieldName: string;
  defaultFolder: string;
  authMode: "bearer" | "cookie" | "header" | "basic" | "none";
  authToken: string;
  authHeaderName: string;
  customHeaders: string;
  rememberLastFolder: boolean;
  lastUsedFolder: string;
}

const DEFAULT_SETTINGS_REGEX =
  /export const DEFAULT_SETTINGS = \{[\s\S]*?\n\};/;

function collectExtensionFiles(
  rootDir: string,
  relPrefix = ""
): Array<{ name: string; fullPath: string }> {
  const entries = fs.readdirSync(rootDir, { withFileTypes: true });
  const result: Array<{ name: string; fullPath: string }> = [];
  for (const entry of entries) {
    const fullPath = path.join(rootDir, entry.name);
    const zipName = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      result.push(...collectExtensionFiles(fullPath, zipName));
    } else if (entry.isFile()) {
      result.push({ name: zipName, fullPath });
    }
  }
  return result.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Packages the bundled Manifest V3 Chrome extension into a ready-to-load ZIP
 * archive with the user's server URL, upload path, default folder, and auth
 * configuration safely serialized into `shared.js`'s `DEFAULT_SETTINGS`.
 */
export function buildConfiguredExtensionZip(
  extensionDir: string,
  settings: PreconfiguredExtensionSettings,
  meta?: { username?: string }
): Buffer {
  if (!fs.existsSync(extensionDir)) {
    throw new Error(`Chrome extension directory not found at ${extensionDir}`);
  }

  const files = collectExtensionFiles(extensionDir);
  if (files.length === 0) {
    throw new Error("Chrome extension directory is empty");
  }

  const serializedDefaults = `export const DEFAULT_SETTINGS = ${JSON.stringify(
    settings,
    null,
    2
  )};`;

  const zipEntries: Array<{ name: string; data: Buffer }> = [];

  for (const file of files) {
    if (file.name === "shared.js") {
      const source = fs.readFileSync(file.fullPath, "utf8");
      if (!DEFAULT_SETTINGS_REGEX.test(source)) {
        throw new Error("Unable to locate DEFAULT_SETTINGS block in shared.js");
      }
      const patched = source.replace(DEFAULT_SETTINGS_REGEX, () => serializedDefaults);
      zipEntries.push({
        name: file.name,
        data: Buffer.from(patched, "utf8"),
      });
      continue;
    }

    if (file.name === "README.txt") {
      const baseReadme = fs.readFileSync(file.fullPath, "utf8").trimEnd();
      const summaryLines = [
        "",
        "",
        "Pre-configured for your rmfakecloud server",
        "------------------------------------------",
        `Server URL:     ${settings.baseUrl || "(configure in Settings)"}`,
        `Upload path:    ${settings.uploadPath} (${settings.httpMethod}, ${settings.uploadFormat})`,
        `Auth mode:      ${settings.authMode}${
          settings.authMode === "header" ? ` (${settings.authHeaderName})` : ""
        }`,
        `Default folder: ${settings.defaultFolder || "/ (root library)"}`,
      ];
      if (meta?.username) {
        summaryLines.push(`Account:        ${meta.username}`);
      }
      if (settings.authMode === "bearer" || settings.authMode === "header") {
        summaryLines.push(
          "Note:           This package embeds a personal access token in shared.js — keep the archive private."
        );
      } else if (settings.authMode === "cookie") {
        summaryLines.push(
          "Note:           Sign in to rmfakecloud in Chrome first so your browser session cookie is sent."
        );
      }
      summaryLines.push("");
      zipEntries.push({
        name: file.name,
        data: Buffer.from(`${baseReadme}${summaryLines.join("\n")}`, "utf8"),
      });
      continue;
    }

    zipEntries.push({
      name: file.name,
      data: fs.readFileSync(file.fullPath),
    });
  }

  return buildZipBuffer(zipEntries);
}
