import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import { createApp, resolveDefaultDataDir } from "../server";
import { writeAtomicFile, writeAtomicJson } from "../server/storage";
import { buildZipBuffer } from "../server/zip";
import { coerceSettings } from "../ui/src/extension/storage";
import {
  createSamplePdfBytes,
  uploadPdfToRmfakecloud,
} from "../ui/src/extension/pipeline";

const TEST_SECRET = "persistence-test-jwt-secret-key-at-least-32-chars!!";

async function withServer(
  options: Parameters<typeof createApp>[0],
  fn: (baseUrl: string, state: ReturnType<typeof createApp>) => Promise<void>
) {
  const state = createApp(options);
  const server = http.createServer(state.app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    await fn(baseUrl, state);
  } finally {
    await state.store?.flushPending();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeValidPdf(label: string): Buffer {
  return Buffer.from(createSamplePdfBytes(label, "https://example.test/doc"));
}

test("DATA_DIR initializes directories, cleans orphan *.tmp, fails closed on unwritable path, and persists across restarts", async () => {
  const tmpRoot = makeTempDir("rmfc-persist-");
  try {
    const dataDir = path.join(tmpRoot, "data");
    fs.mkdirSync(path.join(dataDir, "state"), { recursive: true });
    const orphanTmp = path.join(dataDir, "state", "docs.json.999.orphan.tmp");
    fs.writeFileSync(orphanTmp, "corrupted-partial-write");

    // Verify atomic file & JSON helpers
    const atomicTarget = path.join(tmpRoot, "atomic-check.json");
    await writeAtomicJson(atomicTarget, { ok: true, count: 2 });
    await writeAtomicFile(path.join(tmpRoot, "atomic-bin.txt"), "hello-atomic");
    assert.deepEqual(JSON.parse(fs.readFileSync(atomicTarget, "utf8")), {
      ok: true,
      count: 2,
    });

    let uploadedDocId = "";
    const samplePdf = makeValidPdf("Persistent Sync Spec");

    // Instance 1: setup admin, upload PDF with tags, create integration, pair code
    await withServer(
      {
        jwtSecret: TEST_SECRET,
        seedEnvAdmin: null,
        dataDir,
      },
      async (baseUrl, state) => {
        assert.equal(fs.existsSync(orphanTmp), false, "orphan *.tmp must be deleted on startup");
        assert.ok(fs.existsSync(path.join(dataDir, "state")));
        assert.ok(fs.existsSync(path.join(dataDir, "files")));
        assert.ok(fs.existsSync(path.join(dataDir, "tmp")));
        assert.equal(state.store?.cleanupTempCount, 1);

        const setupRes = await fetch(`${baseUrl}/ui/api/setup`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            email: "owner@example.com",
            password: "OwnerPassword!2026",
          }),
        });
        assert.equal(setupRes.status, 201);
        const token = await setupRes.text();

        const uploadRes = await uploadPdfToRmfakecloud({
          pdfBytes: new Uint8Array(samplePdf),
          filename: "Persistent Spec.pdf",
          folder: "/Specs/2026",
          tags: ["Architecture", "Work", "architecture"], // case-insensitive dedup check
          settings: coerceSettings({
            baseUrl,
            uploadPath: "/api/v1/upload",
            authMode: "bearer",
            authToken: token,
          }),
        });
        assert.equal(uploadRes.httpStatus, 201);
        assert.deepEqual(uploadRes.tags, ["Architecture", "Work"]);
        assert.ok(uploadRes.documentId);
        uploadedDocId = uploadRes.documentId!;

        // Add an integration
        const intRes = await fetch(`${baseUrl}/ui/api/integrations`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            Provider: "webdav",
            Name: "NAS Sync",
            Address: "https://webdav.example.com/dav",
            Username: "rmuser",
            Password: "secret-password",
          }),
        });
        assert.equal(intRes.status, 200);
      }
    );

    // Instance 2 (fresh createApp pointed at same DATA_DIR): everything survives restart
    await withServer(
      {
        jwtSecret: TEST_SECRET,
        seedEnvAdmin: null,
        dataDir,
      },
      async (baseUrl) => {
        const loginRes = await fetch(`${baseUrl}/ui/api/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            email: "owner@example.com",
            password: "OwnerPassword!2026",
          }),
        });
        assert.equal(loginRes.status, 200);
        const token = await loginRes.text();

        const metaRes = await fetch(
          `${baseUrl}/ui/api/documents/${uploadedDocId}/metadata`,
          { headers: { Authorization: `Bearer ${token}` } }
        );
        assert.equal(metaRes.status, 200);
        const meta = (await metaRes.json()) as { name: string; tags: string[] };
        assert.equal(meta.name, "Persistent Spec");
        assert.deepEqual(meta.tags, ["Architecture", "Work"]);

        const dlRes = await fetch(`${baseUrl}/ui/api/documents/${uploadedDocId}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        assert.equal(dlRes.status, 200);
        const downloaded = Buffer.from(await dlRes.arrayBuffer());
        assert.equal(downloaded.compare(samplePdf), 0);

        const intListRes = await fetch(`${baseUrl}/ui/api/integrations`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        const ints = (await intListRes.json()) as Array<{ Name: string }>;
        assert.equal(ints.length, 1);
        assert.equal(ints[0].Name, "NAS Sync");
      }
    );

    // Unwritable DATA_DIR (pointing at a regular file) throws clear diagnostic
    const fileInsteadOfDir = path.join(tmpRoot, "not-a-directory");
    fs.writeFileSync(fileInsteadOfDir, "blocker");
    assert.throws(
      () => createApp({ jwtSecret: TEST_SECRET, dataDir: fileInsteadOfDir }),
      /not writable/i
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("legacy importer migrates bcrypt users, config, folders, PDFs, and .metadata tags, verifies checksums, and deletes verified sources", async () => {
  const tmpRoot = makeTempDir("rmfc-legacy-");
  try {
    const dataDir = path.join(tmpRoot, "target-data");
    const legacyDir = path.join(tmpRoot, "legacy-data");
    const legacyConfigPath = path.join(tmpRoot, "rmfakecloud.json");

    const legacyUuid = crypto.randomUUID();
    const legacyUserDir = path.join(legacyDir, "alice");
    const legacySyncDir = path.join(legacyUserDir, "sync");
    const legacyNestedDir = path.join(legacyUserDir, "Reading List");
    fs.mkdirSync(legacySyncDir, { recursive: true });
    fs.mkdirSync(legacyNestedDir, { recursive: true });

    // Legacy $2y$ bcrypt password hash & $2a$ user in users.json
    const bcrypt2aHash = bcrypt.hashSync("LegacyAlicePass!99", 8);
    const bcrypt2yHash = `$2y$${bcrypt2aHash.slice(4)}`;

    fs.writeFileSync(
      legacyConfigPath,
      JSON.stringify({
        allowRegistration: true,
        users: [
          {
            userid: "alice",
            email: "alice@example.org",
            passwordHash: bcrypt2yHash,
            isAdmin: true,
          },
        ],
      })
    );

    // reMarkable UUID bundle (.metadata + .content + .pdf) with tags
    const bundlePdf = makeValidPdf("Legacy UUID Article");
    fs.writeFileSync(path.join(legacySyncDir, `${legacyUuid}.pdf`), bundlePdf);
    fs.writeFileSync(
      path.join(legacySyncDir, `${legacyUuid}.metadata`),
      JSON.stringify({
        visibleName: "Tablet Annotated Paper",
        type: "DocumentType",
        parent: "",
        lastModified: "1735689600000",
        tags: ["TabletSync", "Research"],
      })
    );
    fs.writeFileSync(
      path.join(legacySyncDir, `${legacyUuid}.content`),
      JSON.stringify({
        fileType: "pdf",
        tags: ["Research", "Longread"],
      })
    );

    // Nested folder plain PDF
    const nestedPdf = makeValidPdf("Nested Legacy Book");
    fs.writeFileSync(path.join(legacyNestedDir, "Domain Driven Notes.pdf"), nestedPdf);

    // Corrupt legacy PDF that MUST fail magic-byte verification and remain preserved on disk
    const corruptFile = path.join(legacyUserDir, "corrupt-doc.pdf");
    fs.writeFileSync(corruptFile, "NOT-A-PDF-HEADER");

    await withServer(
      {
        jwtSecret: TEST_SECRET,
        seedEnvAdmin: null,
        dataDir,
        legacyDataDir: legacyDir,
        legacyConfigPath,
        legacyImportEnabled: true,
      },
      async (baseUrl, state) => {
        const summary = state.legacyImportSummary!;
        assert.ok(summary.imported >= 3);
        assert.ok(summary.verifiedAndDeleted >= 4);
        assert.equal(summary.failed, 1);
        assert.equal(summary.errors.length, 1);

        // Verified sources were deleted; failed corrupt file & config? Config/valid docs deleted, corrupt kept
        assert.equal(fs.existsSync(legacyConfigPath), false);
        assert.equal(fs.existsSync(path.join(legacySyncDir, `${legacyUuid}.pdf`)), false);
        assert.equal(fs.existsSync(path.join(legacySyncDir, `${legacyUuid}.metadata`)), false);
        assert.equal(fs.existsSync(path.join(legacyNestedDir, "Domain Driven Notes.pdf")), false);
        assert.equal(fs.existsSync(corruptFile), true, "failed legacy file must remain untouched");

        // Imported config enabled registration
        const setupRes = await fetch(`${baseUrl}/ui/api/setup`);
        assert.deepEqual(await setupRes.json(), {
          needsSetup: false,
          registrationOpen: true,
        });

        // Legacy bcrypt $2y$ login succeeds without forcing password reset
        const loginRes = await fetch(`${baseUrl}/ui/api/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            email: "alice",
            password: "LegacyAlicePass!99",
          }),
        });
        assert.equal(loginRes.status, 200);
        const token = await loginRes.text();

        // Check preserved UUID, binary, and merged tags on imported document
        const metaRes = await fetch(
          `${baseUrl}/ui/api/documents/${legacyUuid}/metadata`,
          { headers: { Authorization: `Bearer ${token}` } }
        );
        assert.equal(metaRes.status, 200);
        const meta = (await metaRes.json()) as { name: string; tags: string[] };
        assert.equal(meta.name, "Tablet Annotated Paper");
        assert.deepEqual(meta.tags, ["TabletSync", "Research", "Longread"]);

        const treeRes = await fetch(`${baseUrl}/ui/api/documents`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        const tree = (await treeRes.json()) as {
          Entries: Array<{
            id: string;
            name: string;
            isFolder?: boolean;
            children?: Array<{ name: string }>;
          }>;
        };
        const readingFolder = tree.Entries.find(
          (e) => e.isFolder && e.name === "Reading List"
        );
        assert.ok(readingFolder, "Nested legacy directory imported as folder");
        assert.ok(
          readingFolder!.children?.some((c) => c.name === "Domain Driven Notes"),
          "Nested PDF imported inside Reading List folder"
        );
      }
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("auto-detects legacy layout placed directly inside DATA_DIR and protects canonical state/files/tmp directories", async () => {
  const tmpRoot = makeTempDir("rmfc-autodetect-");
  try {
    const dataDir = path.join(tmpRoot, "data");
    const bobDir = path.join(dataDir, "bob");
    fs.mkdirSync(bobDir, { recursive: true });

    const bobHash = bcrypt.hashSync("BobSecret!2026", 8);
    fs.writeFileSync(
      path.join(bobDir, "user.json"),
      JSON.stringify({
        id: "bob",
        email: "bob@example.com",
        passwordHash: bobHash,
        isAdmin: false,
      })
    );
    fs.writeFileSync(path.join(bobDir, "Invoice 2026.pdf"), makeValidPdf("Bob Invoice"));

    await withServer(
      {
        jwtSecret: TEST_SECRET,
        seedEnvAdmin: null,
        dataDir,
      },
      async (baseUrl, state) => {
        assert.ok(state.legacyImportSummary!.imported >= 2);
        assert.equal(fs.existsSync(bobDir), false, "empty legacy user dir pruned after verified delete");
        assert.ok(fs.existsSync(path.join(dataDir, "state", "users.json")));
        assert.ok(fs.existsSync(path.join(dataDir, "files")));

        const loginRes = await fetch(`${baseUrl}/ui/api/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: "bob", password: "BobSecret!2026" }),
        });
        assert.equal(loginRes.status, 200);
        const token = await loginRes.text();

        const docsRes = await fetch(`${baseUrl}/ui/api/documents`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        const tree = (await docsRes.json()) as {
          Entries: Array<{ name: string }>;
        };
        assert.ok(tree.Entries.some((e) => e.name === "Invoice 2026"));
      }
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("tag synchronization across UI API, upload, filtering, tablet .metadata sync, and cross-user isolation", async () => {
  const tmpRoot = makeTempDir("rmfc-tags-");
  try {
    const dataDir = path.join(tmpRoot, "data");
    await withServer(
      {
        jwtSecret: TEST_SECRET,
        openRegistration: true,
        seedEnvAdmin: { user: "admin", pass: "AdminPass!1234" },
        dataDir,
      },
      async (baseUrl) => {
        const adminLogin = await fetch(`${baseUrl}/ui/api/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: "admin", password: "AdminPass!1234" }),
        });
        const adminToken = await adminLogin.text();

        const regBob = await fetch(`${baseUrl}/ui/api/register`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            username: "bobuser",
            email: "bob@example.com",
            password: "VeryStrongBobPassword!2026",
          }),
        });
        assert.equal(regBob.status, 201);
        const bobToken = ((await regBob.json()) as { token: string }).token;

        // Upload document with tags via UI multipart upload
        const form = new FormData();
        form.append("parent", "root");
        form.append("tags", JSON.stringify(["Contracts", "Legal", "contracts"]));
        form.append(
          "file",
          new Blob([new Uint8Array(makeValidPdf("NDA Draft"))], {
            type: "application/pdf",
          }),
          "NDA Draft.pdf"
        );
        const upRes = await fetch(`${baseUrl}/ui/api/documents/upload`, {
          method: "POST",
          headers: { Authorization: `Bearer ${adminToken}` },
          body: form,
        });
        assert.equal(upRes.status, 200);
        const [uploaded] = (await upRes.json()) as Array<{
          id: string;
          tags: string[];
        }>;
        assert.deepEqual(uploaded.tags, ["Contracts", "Legal"]);

        // Filter by tag via GET /ui/api/documents?tag=
        const filteredRes = await fetch(
          `${baseUrl}/ui/api/documents?tag=Legal`,
          { headers: { Authorization: `Bearer ${adminToken}` } }
        );
        const filteredTree = (await filteredRes.json()) as {
          Entries: Array<{ id: string; name: string; tags: string[] }>;
        };
        assert.equal(filteredTree.Entries.length, 1);
        assert.equal(filteredTree.Entries[0].id, uploaded.id);

        // PATCH tags and confirm GET /ui/api/tags reflects updated counts
        const patchRes = await fetch(
          `${baseUrl}/ui/api/documents/${uploaded.id}/tags`,
          {
            method: "PATCH",
            headers: {
              Authorization: `Bearer ${adminToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ tags: "Finance, Urgent, Finance" }),
          }
        );
        assert.equal(patchRes.status, 200);
        assert.deepEqual((await patchRes.json()).tags, ["Finance", "Urgent"]);

        const tagsListRes = await fetch(`${baseUrl}/ui/api/tags`, {
          headers: { Authorization: `Bearer ${adminToken}` },
        });
        const tagCounts = (await tagsListRes.json()) as Array<{
          tag: string;
          count: number;
        }>;
        assert.ok(tagCounts.some((t) => t.tag === "Finance" && t.count === 1));
        assert.ok(!tagCounts.some((t) => t.tag === "Legal"));

        // Tablet sync .metadata round-trip updates document tags and disk .metadata file
        const syncPutRes = await fetch(
          `${baseUrl}/sync/v2/files/${uploaded.id}/metadata`,
          {
            method: "PUT",
            headers: {
              Authorization: `Bearer ${adminToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ tags: ["TabletEdited", "Finance"] }),
          }
        );
        assert.equal(syncPutRes.status, 200);
        const diskMeta = JSON.parse(
          fs.readFileSync(
            path.join(dataDir, "files", `${uploaded.id}.metadata`),
            "utf8"
          )
        ) as { tags: string[] };
        assert.deepEqual(diskMeta.tags, ["TabletEdited", "Finance"]);

        // Document storage listing reflects updated tags
        const docStorageRes = await fetch(
          `${baseUrl}/document-storage/json/2/docs?doc=${uploaded.id}`,
          { headers: { Authorization: `Bearer ${adminToken}` } }
        );
        assert.equal(docStorageRes.status, 200);
        const docStorageList = (await docStorageRes.json()) as Array<{
          ID: string;
          tags: string[];
        }>;
        assert.deepEqual(docStorageList[0].tags, ["TabletEdited", "Finance"]);

        // Cross-user isolation: bob cannot read or modify admin's document tags
        const bobPatch = await fetch(
          `${baseUrl}/ui/api/documents/${uploaded.id}/tags`,
          {
            method: "PATCH",
            headers: {
              Authorization: `Bearer ${bobToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ tags: ["Tampered"] }),
          }
        );
        assert.equal(bobPatch.status, 404);
      }
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("paired devices persist across restarts, enforce owner isolation, and support deletion", async () => {
  const tmpRoot = makeTempDir("rmfc-devices-");
  try {
    const dataDir = path.join(tmpRoot, "data");
    let adminToken = "";
    let bobToken = "";

    await withServer(
      {
        jwtSecret: TEST_SECRET,
        openRegistration: true,
        seedEnvAdmin: { user: "admin", pass: "AdminPass!1234" },
        dataDir,
      },
      async (baseUrl) => {
        const adminLogin = await fetch(`${baseUrl}/ui/api/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: "admin", password: "AdminPass!1234" }),
        });
        adminToken = await adminLogin.text();

        const regBob = await fetch(`${baseUrl}/ui/api/register`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            username: "bobdevice",
            email: "bobdevice@example.com",
            password: "VeryStrongBobPassword!2026",
          }),
        });
        assert.equal(regBob.status, 201);
        bobToken = ((await regBob.json()) as { token: string }).token;

        // Unauthenticated devices request fails closed
        const unauthDevices = await fetch(`${baseUrl}/ui/api/devices`);
        assert.equal(unauthDevices.status, 401);

        // Generate pairing code and register a device
        const codeRes = await fetch(`${baseUrl}/ui/api/newcode`, {
          headers: { Authorization: `Bearer ${adminToken}` },
        });
        assert.equal(codeRes.status, 200);
        const code = (await codeRes.json()) as string;
        assert.match(code, /^[a-f0-9]{8}$/);

        const pairRes = await fetch(`${baseUrl}/token/json/2/device/new`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            code,
            deviceDesc: "reMarkable Paper Pro",
            deviceID: "rm-pp-001",
          }),
        });
        assert.equal(pairRes.status, 200);
        const deviceJwt = await pairRes.text();
        assert.ok(deviceJwt.split(".").length === 3);

        // Device appears in admin's list, but not in Bob's list
        const adminListRes = await fetch(`${baseUrl}/ui/api/devices`, {
          headers: { Authorization: `Bearer ${adminToken}` },
        });
        assert.equal(adminListRes.status, 200);
        const adminDevices = (await adminListRes.json()) as Array<{
          deviceId: string;
          deviceDesc: string;
          pairedAt: string;
        }>;
        assert.equal(adminDevices.length, 1);
        assert.equal(adminDevices[0].deviceId, "rm-pp-001");
        assert.equal(adminDevices[0].deviceDesc, "reMarkable Paper Pro");
        assert.ok(Date.parse(adminDevices[0].pairedAt) > 0);

        const bobListRes = await fetch(`${baseUrl}/ui/api/devices`, {
          headers: { Authorization: `Bearer ${bobToken}` },
        });
        assert.deepEqual(await bobListRes.json(), []);

        // Cross-user delete fails with 404
        const bobDelRes = await fetch(`${baseUrl}/ui/api/devices/rm-pp-001`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${bobToken}` },
        });
        assert.equal(bobDelRes.status, 404);
      }
    );

    // Instance 2 verifies paired device survived restart, then removes it
    await withServer(
      {
        jwtSecret: TEST_SECRET,
        openRegistration: true,
        seedEnvAdmin: { user: "admin", pass: "AdminPass!1234" },
        dataDir,
      },
      async (baseUrl) => {
        const listAfterRestart = await fetch(`${baseUrl}/ui/api/devices`, {
          headers: { Authorization: `Bearer ${adminToken}` },
        });
        assert.equal(listAfterRestart.status, 200);
        const persisted = (await listAfterRestart.json()) as Array<{
          deviceId: string;
        }>;
        assert.equal(persisted.length, 1);
        assert.equal(persisted[0].deviceId, "rm-pp-001");

        const delRes = await fetch(`${baseUrl}/ui/api/devices/rm-pp-001`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${adminToken}` },
        });
        assert.equal(delRes.status, 200);

        const listAfterDelete = await fetch(`${baseUrl}/ui/api/devices`, {
          headers: { Authorization: `Bearer ${adminToken}` },
        });
        assert.deepEqual(await listAfterDelete.json(), []);
      }
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("legacy folders without user.json import automatically right after initial /ui/api/setup", async () => {
  const tmpRoot = makeTempDir("rmfc-setup-import-");
  try {
    const dataDir = path.join(tmpRoot, "data");
    const legacySyncDir = path.join(dataDir, "legacyowner", "sync");
    fs.mkdirSync(legacySyncDir, { recursive: true });
    fs.writeFileSync(
      path.join(legacySyncDir, "Migrated Paper.pdf"),
      makeValidPdf("Migrated After Setup")
    );

    await withServer(
      {
        jwtSecret: TEST_SECRET,
        seedEnvAdmin: null,
        dataDir,
      },
      async (baseUrl) => {
        const setupRes = await fetch(`${baseUrl}/ui/api/setup`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            email: "newadmin",
            password: "StrongAdminPassword!2026",
          }),
        });
        assert.equal(setupRes.status, 201);
        const token = await setupRes.text();

        const docsRes = await fetch(`${baseUrl}/ui/api/documents`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        assert.equal(docsRes.status, 200);
        const tree = (await docsRes.json()) as {
          Entries: Array<{ name: string }>;
        };
        assert.ok(
          tree.Entries.some((e) => e.name === "Migrated Paper"),
          "Legacy PDF imported into admin library immediately on /setup"
        );
        assert.ok(
          !tree.Entries.some((e) => e.name === "Quick Start"),
          "Sample Quick Start docs skipped when legacy docs were imported"
        );
      }
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("upstream ddvk/rmfakecloud relative DATADIR, .userprofile YAML, v1 [UUID].zip + trash, and Sync 1.5 hash-tree migration", async () => {
  const tmpRoot = makeTempDir("rmfc-upstream-");
  const prevDataDir = process.env.DATA_DIR;
  const prevLegacyDir = process.env.DATADIR;
  try {
    // Verify relative DATADIR resolves explicitly to an absolute path
    delete process.env.DATA_DIR;
    process.env.DATADIR = "./relative-upstream-data";
    const resolvedRel = resolveDefaultDataDir();
    assert.equal(path.isAbsolute(resolvedRel), true);
    assert.equal(resolvedRel, path.resolve(process.cwd(), "relative-upstream-data"));

    const dataDir = path.join(tmpRoot, "data");

    // 1) User "claire" using hidden .userprofile YAML + Sync 1.5 hash-tree in users/claire/sync/
    const claireDir = path.join(dataDir, "users", "claire");
    const claireSyncDir = path.join(claireDir, "sync");
    fs.mkdirSync(claireSyncDir, { recursive: true });

    const claireHash = bcrypt.hashSync("ClaireUpstream!2026", 8);
    fs.writeFileSync(
      path.join(claireDir, ".userprofile"),
      [
        "username: claire",
        `passwordhash: "${claireHash}"`,
        "email: claire@upstream.test",
        "admin: true",
        "sync15: true",
        "integrations:",
        "  - provider: webdav",
        "    name: Upstream WebDAV",
        "    address: https://dav.upstream.test",
      ].join("\n")
    );

    const writeBlob = (buf: Buffer | string): string => {
      const payload = typeof buf === "string" ? Buffer.from(buf, "utf8") : buf;
      const hash = crypto.createHash("sha256").update(payload).digest("hex");
      fs.writeFileSync(path.join(claireSyncDir, hash), payload);
      return hash;
    };

    const folderUuid = crypto.randomUUID();
    const pdfDocUuid = crypto.randomUUID();
    const notebookUuid = crypto.randomUUID();
    const trashedUuid = crypto.randomUUID();
    const syncPdfBytes = makeValidPdf("Sync 1.5 Paper");

    // Folder CollectionType
    const folderMetaHash = writeBlob(
      JSON.stringify({
        visibleName: "Research Papers",
        type: "CollectionType",
        parent: "",
        lastModified: "1735689600000",
      })
    );
    const folderIndexHash = writeBlob(
      `3\n${folderMetaHash}:0:${folderUuid}.metadata:0:120\n`
    );

    // PDF document inside folder with tags
    const pdfMetaHash = writeBlob(
      JSON.stringify({
        visibleName: "Distributed Systems",
        type: "DocumentType",
        parent: folderUuid,
        lastModified: "1735689700000",
        tags: ["Systems", "Sync15"],
      })
    );
    const pdfContentHash = writeBlob(
      JSON.stringify({ fileType: "pdf", tags: ["Sync15", "Paper"] })
    );
    const pdfBlobHash = writeBlob(syncPdfBytes);
    const pdfIndexHash = writeBlob(
      [
        "3",
        `${pdfMetaHash}:0:${pdfDocUuid}.metadata:0:120`,
        `${pdfContentHash}:0:${pdfDocUuid}.content:0:60`,
        `${pdfBlobHash}:0:${pdfDocUuid}.pdf:0:${syncPdfBytes.length}`,
      ].join("\n")
    );

    // Handwritten notebook (.rm + .content)
    const nbMetaHash = writeBlob(
      JSON.stringify({
        visibleName: "Sketchbook",
        type: "DocumentType",
        parent: "",
        lastModified: "1735689800000",
        tags: ["Notes"],
      })
    );
    const nbContentHash = writeBlob(JSON.stringify({ fileType: "notebook" }));
    const nbPageHash = writeBlob(Buffer.from("reMarkable .lines file\0v6"));
    const nbIndexHash = writeBlob(
      [
        "3",
        `${nbMetaHash}:0:${notebookUuid}.metadata:0:120`,
        `${nbContentHash}:0:${notebookUuid}.content:0:40`,
        `${nbPageHash}:0:${notebookUuid}/page1.rm:0:25`,
      ].join("\n")
    );

    // Trashed document (deleted: true)
    const trashPdfBytes = makeValidPdf("Old Draft");
    const trashMetaHash = writeBlob(
      JSON.stringify({
        visibleName: "Old Draft",
        type: "DocumentType",
        parent: "",
        deleted: true,
        lastModified: "1735689900000",
      })
    );
    const trashBlobHash = writeBlob(trashPdfBytes);
    const trashIndexHash = writeBlob(
      [
        "3",
        `${trashMetaHash}:0:${trashedUuid}.metadata:0:120`,
        `${trashBlobHash}:0:${trashedUuid}.pdf:0:${trashPdfBytes.length}`,
      ].join("\n")
    );

    const rootIndexHash = writeBlob(
      [
        "3",
        `${folderIndexHash}:80000000:${folderUuid}:1:120`,
        `${pdfIndexHash}:80000000:${pdfDocUuid}:3:500`,
        `${nbIndexHash}:80000000:${notebookUuid}:3:200`,
        `${trashIndexHash}:80000000:${trashedUuid}:2:300`,
      ].join("\n")
    );
    fs.writeFileSync(path.join(claireSyncDir, "root"), rootIndexHash);

    // 2) User "dan" using hidden .userprofile YAML + Legacy v1 [UUID].metadata + [UUID].zip + trash/
    const danDir = path.join(dataDir, "users", "dan");
    const danTrashDir = path.join(danDir, "trash");
    fs.mkdirSync(danTrashDir, { recursive: true });

    const danHash = bcrypt.hashSync("DanLegacyV1!2026", 8);
    fs.writeFileSync(
      path.join(danDir, ".userprofile"),
      [
        "username: dan",
        `passwordhash: "${danHash}"`,
        "email: dan@upstream.test",
        "isAdmin: false",
        "sync15: false",
      ].join("\n")
    );

    const v1DocUuid = crypto.randomUUID();
    const v1PdfBytes = makeValidPdf("Legacy V1 Zip Paper");
    const v1ZipBuf = buildZipBuffer([
      {
        name: `${v1DocUuid}.content`,
        data: Buffer.from(JSON.stringify({ fileType: "pdf", tags: ["V1Archive"] })),
      },
      { name: `${v1DocUuid}.pdf`, data: v1PdfBytes },
    ]);
    fs.writeFileSync(
      path.join(danDir, `${v1DocUuid}.metadata`),
      JSON.stringify({
        visibleName: "Legacy Zip Book",
        type: "DocumentType",
        parent: "",
        lastModified: "1735690000000",
        tags: ["Imported"],
      })
    );
    fs.writeFileSync(path.join(danDir, `${v1DocUuid}.zip`), v1ZipBuf);

    const v1TrashedUuid = crypto.randomUUID();
    const v1TrashedZip = buildZipBuffer([
      { name: `${v1TrashedUuid}.pdf`, data: makeValidPdf("Trashed V1") },
    ]);
    fs.writeFileSync(
      path.join(danTrashDir, `${v1TrashedUuid}.metadata`),
      JSON.stringify({
        visibleName: "Discarded V1",
        type: "DocumentType",
        parent: "",
        lastModified: "1735690100000",
      })
    );
    fs.writeFileSync(path.join(danTrashDir, `${v1TrashedUuid}.zip`), v1TrashedZip);

    await withServer(
      {
        jwtSecret: TEST_SECRET,
        seedEnvAdmin: null,
        dataDir,
      },
      async (baseUrl, state) => {
        assert.equal(state.legacyImportSummary?.failed, 0);
        assert.ok((state.legacyImportSummary?.imported ?? 0) >= 8);

        // Verified upstream directories are cleanly purged after migration
        assert.equal(fs.existsSync(path.join(dataDir, "users")), false);

        // Claire logs in with existing .userprofile password
        const claireLogin = await fetch(`${baseUrl}/ui/api/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            email: "claire",
            password: "ClaireUpstream!2026",
          }),
        });
        assert.equal(claireLogin.status, 200);
        const claireToken = await claireLogin.text();

        const claireDocsRes = await fetch(`${baseUrl}/ui/api/documents`, {
          headers: { Authorization: `Bearer ${claireToken}` },
        });
        const claireTree = (await claireDocsRes.json()) as {
          Entries: Array<{
            id: string;
            name: string;
            isFolder?: boolean;
            type?: string;
            tags?: string[];
            children?: Array<{ id: string; name: string; tags?: string[] }>;
          }>;
          Trash?: Array<{ id: string; name: string }>;
        };

        const researchDir = claireTree.Entries.find(
          (e) => e.isFolder && e.name === "Research Papers"
        );
        assert.ok(researchDir, "Sync 1.5 folder reconstructed");
        const pdfEntry = researchDir!.children?.find(
          (c) => c.name === "Distributed Systems"
        );
        assert.ok(pdfEntry, "Sync 1.5 PDF placed inside parent folder");
        assert.deepEqual(pdfEntry!.tags, ["Systems", "Sync15", "Paper"]);

        const dlSyncPdf = await fetch(
          `${baseUrl}/ui/api/documents/${pdfDocUuid}`,
          { headers: { Authorization: `Bearer ${claireToken}` } }
        );
        assert.equal(
          Buffer.from(await dlSyncPdf.arrayBuffer()).compare(syncPdfBytes),
          0
        );

        const nbEntry = claireTree.Entries.find((e) => e.name === "Sketchbook");
        assert.ok(nbEntry && nbEntry.type === "notebook");
        assert.ok(
          claireTree.Trash?.some((t) => t.name === "Old Draft"),
          "Sync 1.5 deleted document placed in Trash"
        );

        const claireInts = (await (
          await fetch(`${baseUrl}/ui/api/integrations`, {
            headers: { Authorization: `Bearer ${claireToken}` },
          })
        ).json()) as Array<{ Name: string }>;
        assert.equal(claireInts.length, 1);
        assert.equal(claireInts[0].Name, "Upstream WebDAV");

        // Dan logs in with existing .userprofile password and accesses v1 zip + trash
        const danLogin = await fetch(`${baseUrl}/ui/api/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            email: "dan@upstream.test",
            password: "DanLegacyV1!2026",
          }),
        });
        assert.equal(danLogin.status, 200);
        const danToken = await danLogin.text();

        const danTree = (await (
          await fetch(`${baseUrl}/ui/api/documents`, {
            headers: { Authorization: `Bearer ${danToken}` },
          })
        ).json()) as {
          Entries: Array<{ id: string; name: string; tags?: string[] }>;
          Trash?: Array<{ id: string; name: string }>;
        };
        const v1Entry = danTree.Entries.find((e) => e.name === "Legacy Zip Book");
        assert.ok(v1Entry);
        assert.deepEqual(v1Entry!.tags, ["Imported", "V1Archive"]);
        assert.ok(danTree.Trash?.some((t) => t.name === "Discarded V1"));

        const dlV1Pdf = await fetch(
          `${baseUrl}/ui/api/documents/${v1DocUuid}`,
          { headers: { Authorization: `Bearer ${danToken}` } }
        );
        assert.equal(
          Buffer.from(await dlV1Pdf.arrayBuffer()).compare(v1PdfBytes),
          0
        );
      }
    );
  } finally {
    if (prevDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = prevDataDir;
    if (prevLegacyDir === undefined) delete process.env.DATADIR;
    else process.env.DATADIR = prevLegacyDir;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
