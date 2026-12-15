import test from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import type { AddressInfo } from "net";
import { createApp } from "../server";
import {
  computeCrc32cBase64,
  hashSyncEntries,
  parseSyncIndex,
  serializeDocIndex,
  serializeRootIndex,
  sha256Hex,
} from "../server/sync15";
import { readZipEntries } from "../server/zip";

const TEST_JWT_SECRET = "sync15-test-secret-key-at-least-32-chars-long";
const SAMPLE_PDF = Buffer.from(
  "%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n",
  "utf8"
);

function startTestServer(dataDir: string | null, rateLimitMax = 200) {
  const ctx = createApp({
    jwtSecret: TEST_JWT_SECRET,
    openRegistration: true,
    seedEnvAdmin: null,
    dataDir,
    legacyImportEnabled: false,
    rateLimitMax,
  });
  return new Promise<{
    baseUrl: string;
    docs: typeof ctx.docs;
    close: () => Promise<void>;
  }>((resolve) => {
    const server = ctx.app.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        docs: ctx.docs,
        close: () => new Promise<void>((res) => server.close(() => res())),
      });
    });
  });
}

async function setupAndPairTablet(
  baseUrl: string,
  username: string,
  password: string
): Promise<{ webToken: string; tabletToken: string; deviceToken: string }> {
  const setupRes = await fetch(`${baseUrl}/ui/api/setup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: username, password }),
  });
  const setupBody = await setupRes.text();
  assert.equal(setupRes.status, 201, `setup failed: ${setupBody}`);
  const webToken = setupBody.trim();
  assert.ok(webToken);

  return pairTabletForWebToken(baseUrl, webToken);
}

async function pairTabletForWebToken(
  baseUrl: string,
  webToken: string
): Promise<{ webToken: string; tabletToken: string; deviceToken: string }> {
  const codeRes = await fetch(`${baseUrl}/ui/api/newcode`, {
    headers: { Authorization: `Bearer ${webToken}` },
  });
  assert.equal(codeRes.status, 200);
  const code = (await codeRes.json()) as string;
  assert.match(code, /^[a-z]{8}$/);

  const devRes = await fetch(`${baseUrl}/token/json/2/device/new`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      code,
      deviceDesc: "remarkable",
      deviceID: "rm-sync15-test-device",
    }),
  });
  assert.equal(devRes.status, 200);
  const deviceToken = (await devRes.text()).trim();
  assert.ok(deviceToken.split(".").length === 3);

  const userTokRes = await fetch(`${baseUrl}/token/json/2/user/new`, {
    method: "POST",
    headers: { Authorization: `Bearer ${deviceToken}` },
  });
  assert.equal(userTokRes.status, 200);
  const tabletToken = (await userTokRes.text()).trim();
  assert.ok(tabletToken.split(".").length === 3);

  return { webToken, tabletToken, deviceToken };
}

test("CRC32C matches Castagnoli standard vector and Merkle hashSyncEntries matches upstream ddvk/rmfakecloud", () => {
  // Standard Castagnoli CRC32C("123456789") = 0xe3069283 -> base64 big-endian "4waSgw=="
  assert.equal(computeCrc32cBase64(Buffer.from("123456789", "utf8")), "4waSgw==");

  // Upstream HashEntries sorts by EntryName ascending and SHA-256 hashes concatenated raw 32-byte hashes
  const hA = sha256Hex("alpha");
  const hB = sha256Hex("beta");
  const expected = crypto
    .createHash("sha256")
    .update(Buffer.concat([Buffer.from(hA, "hex"), Buffer.from(hB, "hex")]))
    .digest("hex");

  const actual = hashSyncEntries([
    { entryName: "z-file.pdf", hash: hB },
    { entryName: "a-file.content", hash: hA },
  ]);
  assert.equal(actual, expected);
});

test("Empty account (zero docs, no prior sync) returns 404 on v3 root and generation=0 without hash on v4 root", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rmfc-sync15-empty-"));
  const stateDir = path.join(tmpDir, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  const bcrypt = await import("bcryptjs");
  const pwHash = bcrypt.default.hashSync("StrongEmptyPass!12345", 10);
  fs.writeFileSync(
    path.join(stateDir, "users.json"),
    JSON.stringify([
      {
        id: "emptyuser",
        email: "emptyuser@example.com",
        name: "emptyuser",
        passwordHash: pwHash,
        isAdmin: true,
        sync15: true,
        createdAt: new Date().toISOString(),
        integrations: [],
        devices: [],
      },
    ])
  );
  fs.writeFileSync(path.join(stateDir, "docs.json"), "[]");

  const srv = await startTestServer(tmpDir);
  try {
    const loginRes = await fetch(`${srv.baseUrl}/ui/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "emptyuser",
        password: "StrongEmptyPass!12345",
      }),
    });
    assert.equal(loginRes.status, 200);
    const emptyWebToken = (await loginRes.text()).trim();
    const { tabletToken } = await pairTabletForWebToken(srv.baseUrl, emptyWebToken);

    const v3 = await fetch(`${srv.baseUrl}/sync/v3/root`, {
      headers: { Authorization: `Bearer ${tabletToken}` },
    });
    assert.equal(v3.status, 404);

    const v4 = await fetch(`${srv.baseUrl}/sync/v4/root`, {
      headers: { Authorization: `Bearer ${tabletToken}` },
    });
    assert.equal(v4.status, 200);
    const rawBuf = Buffer.from(await v4.arrayBuffer());
    assert.equal(v4.headers.get("x-goog-hash"), `crc32c=${computeCrc32cBase64(rawBuf)}`);
    const json = JSON.parse(rawBuf.toString("utf8")) as Record<string, unknown>;
    assert.equal(json.generation, 0);
    assert.equal(json.schemaVersion, 3);
    assert.equal("hash" in json, false);

    // First tablet commit on an empty account with generation=0 succeeds and sets generation=1
    const emptyRootIdx = serializeRootIndex([], "3");
    const emptyRootHash = hashSyncEntries([]);
    const putIdx = await fetch(`${srv.baseUrl}/sync/v3/files/${emptyRootHash}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${tabletToken}` },
      body: emptyRootIdx,
    });
    assert.equal(putIdx.status, 200);

    const readBackIdx = await fetch(`${srv.baseUrl}/sync/v3/files/${emptyRootHash}`, {
      headers: { Authorization: `Bearer ${tabletToken}` },
    });
    assert.equal(readBackIdx.status, 200);
    assert.equal(await readBackIdx.text(), "3\n");

    const commitFirst = await fetch(`${srv.baseUrl}/sync/v3/root`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${tabletToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ hash: emptyRootHash, generation: 0, broadcast: true }),
    });
    assert.equal(commitFirst.status, 200);
    const firstJson = (await commitFirst.json()) as { generation: number; hash: string };
    assert.equal(firstJson.generation, 1);
    assert.equal(firstJson.hash, emptyRootHash);
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Bidirectional Sync 1.5: Web UI -> Tablet Merkle verification -> Tablet -> Web UI -> Restart persistence", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rmfc-sync15-"));
  let srv = await startTestServer(tmpDir);

  try {
    const { webToken, tabletToken } = await setupAndPairTablet(
      srv.baseUrl,
      "alice",
      "StrongAlicePass!12345"
    );

    // 1. Web UI creates a folder and uploads a PDF with tags
    const folderRes = await fetch(`${srv.baseUrl}/ui/api/folders`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${webToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "Research Papers", parentId: "" }),
    });
    assert.equal(folderRes.status, 200);
    const folder = (await folderRes.json()) as { id: string };

    const form = new FormData();
    form.append("file", new Blob([SAMPLE_PDF], { type: "application/pdf" }), "Quantum Notes.pdf");
    form.append("parentId", folder.id);
    form.append("tags", JSON.stringify(["physics", "starred"]));
    const uploadRes = await fetch(`${srv.baseUrl}/ui/api/documents/upload`, {
      method: "POST",
      headers: { Authorization: `Bearer ${webToken}` },
      body: form,
    });
    assert.equal(uploadRes.status, 200);

    // 2. Tablet pulls Sync 1.5 v4 root and independently verifies every Merkle hash + CRC32C
    const rootRes = await fetch(`${srv.baseUrl}/sync/v4/root`, {
      headers: { Authorization: `Bearer ${tabletToken}` },
    });
    assert.equal(rootRes.status, 200);
    const rootBodyBuf = Buffer.from(await rootRes.arrayBuffer());
    assert.equal(
      rootRes.headers.get("x-goog-hash"),
      `crc32c=${computeCrc32cBase64(rootBodyBuf)}`
    );
    const rootJson = JSON.parse(rootBodyBuf.toString("utf8")) as {
      generation: number;
      hash: string;
      schemaVersion: number;
    };
    assert.ok(rootJson.generation >= 3);
    assert.match(rootJson.hash, /^[a-f0-9]{64}$/);
    assert.equal(rootJson.schemaVersion, 3);

    // GET /sync/v3/files/root must return the 64-char hex root hash string (NOT the root index!)
    const rootBlobPointerRes = await fetch(`${srv.baseUrl}/sync/v3/files/root`, {
      headers: { Authorization: `Bearer ${tabletToken}` },
    });
    assert.equal(rootBlobPointerRes.status, 200);
    assert.equal(
      rootBlobPointerRes.headers.get("x-goog-generation"),
      String(rootJson.generation)
    );
    assert.equal((await rootBlobPointerRes.text()).trim(), rootJson.hash);

    // Fetch root index blob & verify Merkle hash
    const rootIdxRes = await fetch(`${srv.baseUrl}/sync/v3/files/${rootJson.hash}`, {
      headers: { Authorization: `Bearer ${tabletToken}` },
    });
    assert.equal(rootIdxRes.status, 200);
    const rootIdxBuf = Buffer.from(await rootIdxRes.arrayBuffer());
    assert.equal(
      rootIdxRes.headers.get("x-goog-hash"),
      `crc32c=${computeCrc32cBase64(rootIdxBuf)}`
    );
    const rootParsed = parseSyncIndex(rootIdxBuf);
    // 3 seeded docs + 1 new folder + 1 uploaded PDF = 5
    assert.equal(rootParsed.entries.length, 5);
    assert.equal(hashSyncEntries(rootParsed.entries), rootJson.hash);

    // Fetch each doc index & leaf file blob and verify every Merkle hash + SHA-256 + CRC32C
    for (const rootEntry of rootParsed.entries) {
      assert.equal(rootEntry.type, "80000000");
      const docIdxRes = await fetch(`${srv.baseUrl}/sync/v3/files/${rootEntry.hash}`, {
        headers: { Authorization: `Bearer ${tabletToken}` },
      });
      assert.equal(docIdxRes.status, 200);
      const docIdxBuf = Buffer.from(await docIdxRes.arrayBuffer());
      const docParsed = parseSyncIndex(docIdxBuf);
      assert.equal(docParsed.entries.length, rootEntry.subfiles);
      assert.equal(hashSyncEntries(docParsed.entries), rootEntry.hash);

      let sumSize = 0;
      for (const fileEntry of docParsed.entries) {
        sumSize += fileEntry.size;
        const leafRes = await fetch(`${srv.baseUrl}/sync/v3/files/${fileEntry.hash}`, {
          headers: { Authorization: `Bearer ${tabletToken}` },
        });
        assert.equal(leafRes.status, 200);
        const leafBuf = Buffer.from(await leafRes.arrayBuffer());
        assert.equal(leafBuf.length, fileEntry.size);
        assert.equal(sha256Hex(leafBuf), fileEntry.hash);
        assert.equal(
          leafRes.headers.get("x-goog-hash"),
          `crc32c=${computeCrc32cBase64(leafBuf)}`
        );
      }
      assert.equal(sumSize, rootEntry.size);
    }

    // 3. Tablet creates a brand-new notebook with .rm strokes and uploads JSON blobs with Content-Type: application/json
    const nbId = crypto.randomUUID();
    const pageId = crypto.randomUUID();
    const nbMetaBuf = Buffer.from(
      JSON.stringify({
        visibleName: "Field Sketches",
        type: "DocumentType",
        parent: folder.id,
        lastModified: String(Date.now()),
        version: 1,
        deleted: false,
        pinned: false,
        synced: true,
        tags: ["sketch", "tablet"],
      }),
      "utf8"
    );
    const nbContentBuf = Buffer.from(
      JSON.stringify({
        fileType: "notebook",
        pageCount: 1,
        pages: [pageId],
        tags: ["sketch", "tablet"],
      }),
      "utf8"
    );
    const nbRmBuf = Buffer.from("reMarkable .lines file, version=6          STROKE_DATA", "utf8");

    const nbFiles = [
      { entryName: `${nbId}.content`, hash: sha256Hex(nbContentBuf), type: "0", subfiles: 0, size: nbContentBuf.length },
      { entryName: `${nbId}.metadata`, hash: sha256Hex(nbMetaBuf), type: "0", subfiles: 0, size: nbMetaBuf.length },
      { entryName: `${nbId}/${pageId}.rm`, hash: sha256Hex(nbRmBuf), type: "0", subfiles: 0, size: nbRmBuf.length },
    ];
    const nbDocHash = hashSyncEntries(nbFiles);
    const nbDocIdxBuf = serializeDocIndex(nbFiles);

    // Upload blobs (explicitly testing Content-Type: application/json does NOT get corrupted by express.json!)
    for (const [hash, buf, ct] of [
      [sha256Hex(nbMetaBuf), nbMetaBuf, "application/json"],
      [sha256Hex(nbContentBuf), nbContentBuf, "application/json"],
      [sha256Hex(nbRmBuf), nbRmBuf, "application/octet-stream"],
      [nbDocHash, nbDocIdxBuf, "text/plain"],
    ] as const) {
      const putRes = await fetch(`${srv.baseUrl}/sync/v3/files/${hash}`, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${tabletToken}`,
          "Content-Type": ct,
        },
        body: buf,
      });
      assert.equal(putRes.status, 200);
    }

    // Verify check-files detects uploaded vs missing hashes
    const missingFakeHash = sha256Hex("does-not-exist");
    const checkRes = await fetch(`${srv.baseUrl}/sync/v3/check-files`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tabletToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ files: [sha256Hex(nbMetaBuf), nbDocHash, missingFakeHash] }),
    });
    assert.equal(checkRes.status, 200);
    const checkJson = (await checkRes.json()) as { missingFiles: string[] };
    assert.deepEqual(checkJson.missingFiles, [missingFakeHash]);

    // Build & upload updated root index containing existing 2 docs + new tablet notebook
    const newRootDocs = [
      ...rootParsed.entries.map((e) => ({
        entryName: e.entryName,
        hash: e.hash,
        size: e.size,
        files: new Array(e.subfiles),
      })),
      {
        entryName: nbId,
        hash: nbDocHash,
        size: nbFiles.reduce((a, f) => a + f.size, 0),
        files: nbFiles,
      },
    ];
    const newRootHash = hashSyncEntries(newRootDocs);
    const newRootIdxBuf = serializeRootIndex(newRootDocs, "3");

    const putRootIdx = await fetch(`${srv.baseUrl}/sync/v3/files/${newRootHash}`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${tabletToken}`,
        "Content-Type": "application/octet-stream",
      },
      body: newRootIdxBuf,
    });
    assert.equal(putRootIdx.status, 200);

    // Wrong generation (0 and stale) MUST return 412 Precondition Failed
    const conflictZero = await fetch(`${srv.baseUrl}/sync/v3/root`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${tabletToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ hash: newRootHash, generation: 0, broadcast: true }),
    });
    assert.equal(conflictZero.status, 412);

    const conflictWrong = await fetch(`${srv.baseUrl}/sync/v3/root`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${tabletToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ hash: newRootHash, generation: rootJson.generation + 5, broadcast: true }),
    });
    assert.equal(conflictWrong.status, 412);

    // Matching generation MUST commit and reconcile into Web UI
    const commitRes = await fetch(`${srv.baseUrl}/sync/v3/root`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${tabletToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ hash: newRootHash, generation: rootJson.generation, broadcast: true }),
    });
    assert.equal(commitRes.status, 200);
    const commitJson = (await commitRes.json()) as { generation: number; hash: string };
    assert.equal(commitJson.generation, rootJson.generation + 1);
    assert.equal(commitJson.hash, newRootHash);

    // Confirm Web UI immediately sees the tablet notebook inside the folder with tags!
    const docsRes = await fetch(`${srv.baseUrl}/ui/api/documents`, {
      headers: { Authorization: `Bearer ${webToken}` },
    });
    assert.equal(docsRes.status, 200);
    const docsRoot = (await docsRes.json()) as {
      Entries?: Array<{
        id: string;
        name: string;
        children?: Array<{ id: string; name: string; type: string; tags?: string[] }>;
      }>;
    };
    const docsTree = docsRoot.Entries || [];
    const researchNode = docsTree.find((n) => n.id === folder.id);
    assert.ok(researchNode);
    const fieldSketches = researchNode.children?.find((c) => c.id === nbId);
    assert.ok(fieldSketches, "Tablet notebook must appear in Web UI documents tree");
    assert.equal(fieldSketches.name, "Field Sketches");
    assert.equal(fieldSketches.type, "notebook");
    assert.deepEqual(fieldSketches.tags, ["sketch", "tablet"]);

    // 4. Rename notebook in Web UI and confirm .rm stroke blob is STILL preserved in Sync 1.5!
    const renameRes = await fetch(`${srv.baseUrl}/ui/api/documents/${nbId}/metadata`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${webToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ visibleName: "Field Sketches v2" }),
    });
    assert.equal(renameRes.status, 200);

    const postRenameRoot = (await (
      await fetch(`${srv.baseUrl}/sync/v4/root`, {
        headers: { Authorization: `Bearer ${tabletToken}` },
      })
    ).json()) as { generation: number; hash: string };
    assert.equal(postRenameRoot.generation, commitJson.generation + 1);

    const postRenameRootIdx = parseSyncIndex(
      Buffer.from(
        await (
          await fetch(`${srv.baseUrl}/sync/v3/files/${postRenameRoot.hash}`, {
            headers: { Authorization: `Bearer ${tabletToken}` },
          })
        ).arrayBuffer()
      )
    );
    const updatedNbRootEntry = postRenameRootIdx.entries.find((e) => e.entryName === nbId);
    assert.ok(updatedNbRootEntry);
    const updatedNbDocIdx = parseSyncIndex(
      Buffer.from(
        await (
          await fetch(`${srv.baseUrl}/sync/v3/files/${updatedNbRootEntry.hash}`, {
            headers: { Authorization: `Bearer ${tabletToken}` },
          })
        ).arrayBuffer()
      )
    );
    const rmEntry = updatedNbDocIdx.entries.find((e) => e.entryName === `${nbId}/${pageId}.rm`);
    assert.ok(rmEntry, "Original .rm stroke file must be preserved after Web UI rename");
    assert.equal(rmEntry.hash, sha256Hex(nbRmBuf));

    // 5. Restart server against same dataDir and confirm Sync 1.5 root + blobs survive restart!
    await srv.close();
    srv = await startTestServer(tmpDir);

    const afterRestartRoot = (await (
      await fetch(`${srv.baseUrl}/sync/v4/root`, {
        headers: { Authorization: `Bearer ${tabletToken}` },
      })
    ).json()) as { generation: number; hash: string };
    assert.equal(afterRestartRoot.generation, postRenameRoot.generation);
    assert.equal(afterRestartRoot.hash, postRenameRoot.hash);

    const persistedRmRes = await fetch(`${srv.baseUrl}/sync/v3/files/${rmEntry.hash}`, {
      headers: { Authorization: `Bearer ${tabletToken}` },
    });
    assert.equal(persistedRmRes.status, 200);
    assert.deepEqual(Buffer.from(await persistedRmRes.arrayBuffer()), nbRmBuf);
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Signed URLs (/sync/v2/signed-urls/*) work via /blobstorage without Bearer header and enforce HMAC + generation checks", async () => {
  const srv = await startTestServer(null);
  try {
    const { tabletToken } = await setupAndPairTablet(srv.baseUrl, "signeduser", "StrongSignedPass!12345");

    const payload = Buffer.from("hello sync15 signed blob", "utf8");
    const blobHash = sha256Hex(payload);

    // Request upload signed URL
    const upSignedRes = await fetch(`${srv.baseUrl}/sync/v2/signed-urls/uploads`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tabletToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ relative_path: blobHash, http_method: "PUT" }),
    });
    assert.equal(upSignedRes.status, 200);
    const upSigned = (await upSignedRes.json()) as {
      method: string;
      url: string;
      maxuploadsize_bytes: number;
    };
    assert.equal(upSigned.method, "PUT");
    assert.equal(upSigned.maxuploadsize_bytes, 7000000000);

    // Replace https:// with test server's http:// baseUrl
    const uploadTarget = upSigned.url.replace(/^https:\/\/[^/]+/, srv.baseUrl);
    assert.ok(uploadTarget.includes("/blobstorage?"));

    // PUT blob WITHOUT Authorization header
    const putBlobRes = await fetch(uploadTarget, {
      method: "PUT",
      headers: { "Content-Type": "application/octet-stream" },
      body: payload,
    });
    assert.equal(putBlobRes.status, 200);

    // Request download signed URL
    const dlSignedRes = await fetch(`${srv.baseUrl}/sync/v2/signed-urls/downloads`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tabletToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ relative_path: blobHash, http_method: "GET" }),
    });
    assert.equal(dlSignedRes.status, 200);
    const dlSigned = (await dlSignedRes.json()) as { method: string; url: string };
    const downloadTarget = dlSigned.url.replace(/^https:\/\/[^/]+/, srv.baseUrl);

    // GET blob WITHOUT Authorization header
    const getBlobRes = await fetch(downloadTarget);
    assert.equal(getBlobRes.status, 200);
    const gotBuf = Buffer.from(await getBlobRes.arrayBuffer());
    assert.deepEqual(gotBuf, payload);
    assert.equal(
      getBlobRes.headers.get("x-goog-hash"),
      `crc32c=${computeCrc32cBase64(payload)}`
    );

    // Scope enforcement: read URL cannot be used for PUT
    const wrongScopeRes = await fetch(downloadTarget, { method: "PUT", body: payload });
    assert.equal(wrongScopeRes.status, 403);

    // Tampered signature rejected with 403
    const tamperedUrl = downloadTarget.replace(/signature=[a-f0-9]+/, "signature=" + "0".repeat(64));
    const tamperedRes = await fetch(tamperedUrl);
    assert.equal(tamperedRes.status, 403);
  } finally {
    await srv.close();
  }
});

test("Large library (400+ docs): incremental O(changed) root commits past 64+ items, streaming >256KB blobs, 4000-hash check-files, and on-demand rmdoc download", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rmfc-sync15-large-"));
  let srv = await startTestServer(tmpDir, 5000);

  try {
    const { webToken, tabletToken } = await setupAndPairTablet(
      srv.baseUrl,
      "heavyuser",
      "StrongHeavyPass!12345"
    );

    // Pull initial root (3 seeded docs)
    const initRootRes = await fetch(`${srv.baseUrl}/sync/v4/root`, {
      headers: { Authorization: `Bearer ${tabletToken}` },
    });
    assert.equal(initRootRes.status, 200);
    const initRoot = (await initRootRes.json()) as { generation: number; hash: string };
    const initRootIdx = parseSyncIndex(
      Buffer.from(
        await (
          await fetch(`${srv.baseUrl}/sync/v3/files/${initRoot.hash}`, {
            headers: { Authorization: `Bearer ${tabletToken}` },
          })
        ).arrayBuffer()
      )
    );

    // Seed 402 initial tablet docs directly into the first batch root (matching user's 402-doc library)
    const currentDocs: Array<{
      entryName: string;
      hash: string;
      size: number;
      files: Array<{ entryName: string; hash: string; type: string; subfiles: number; size: number }>;
    }> = initRootIdx.entries.map((e) => ({
      entryName: e.entryName,
      hash: e.hash,
      size: e.size,
      files: new Array(e.subfiles),
    }));

    // Create one large (> 350 KB) PDF blob to exercise streaming file downloads (> 256 KB threshold)
    const largePdfPadding = Buffer.alloc(360 * 1024, 0x20); // 360 KB spaces inside PDF comment
    const largePdfBuf = Buffer.concat([
      Buffer.from("%PDF-1.4\n%", "utf8"),
      largePdfPadding,
      Buffer.from(
        "\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n",
        "utf8"
      ),
    ]);
    const largePdfHash = sha256Hex(largePdfBuf);
    const putLargePdf = await fetch(`${srv.baseUrl}/sync/v3/files/${largePdfHash}`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${tabletToken}`,
        "Content-Type": "application/octet-stream",
      },
      body: largePdfBuf,
    });
    assert.equal(putLargePdf.status, 200);

    // Shared small notebook content/rm blobs (realistic deduplication across 402 docs)
    const sharedContentBuf = Buffer.from(
      JSON.stringify({ fileType: "notebook", pageCount: 1, pages: ["p1"], tags: ["bulk"] }),
      "utf8"
    );
    const sharedContentHash = sha256Hex(sharedContentBuf);
    const sharedRmBuf = Buffer.from("reMarkable .lines file, version=6          BULK_STROKE", "utf8");
    const sharedRmHash = sha256Hex(sharedRmBuf);

    for (const [h, b] of [
      [sharedContentHash, sharedContentBuf],
      [sharedRmHash, sharedRmBuf],
    ] as const) {
      const r = await fetch(`${srv.baseUrl}/sync/v3/files/${h}`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${tabletToken}` },
        body: b,
      });
      assert.equal(r.status, 200);
    }

    // Helper to upload a doc's metadata + docIndex and return root entry descriptor
    const createTabletDoc = async (idx: number, isLargePdf = false) => {
      const docId = crypto.randomUUID();
      const metaBuf = Buffer.from(
        JSON.stringify({
          visibleName: isLargePdf ? "Large Streaming Manual" : `Notebook #${idx}`,
          type: "DocumentType",
          parent: "",
          lastModified: String(Date.now()),
          version: 1,
          deleted: false,
          pinned: false,
          synced: true,
          tags: ["batch-sync"],
        }),
        "utf8"
      );
      const metaHash = sha256Hex(metaBuf);
      const files = isLargePdf
        ? [
            {
              entryName: `${docId}.content`,
              hash: sha256Hex(Buffer.from('{"fileType":"pdf","pageCount":1}', "utf8")),
              type: "0",
              subfiles: 0,
              size: 32,
            },
            { entryName: `${docId}.metadata`, hash: metaHash, type: "0", subfiles: 0, size: metaBuf.length },
            { entryName: `${docId}.pdf`, hash: largePdfHash, type: "0", subfiles: 0, size: largePdfBuf.length },
          ]
        : [
            { entryName: `${docId}.content`, hash: sharedContentHash, type: "0", subfiles: 0, size: sharedContentBuf.length },
            { entryName: `${docId}.metadata`, hash: metaHash, type: "0", subfiles: 0, size: metaBuf.length },
            { entryName: `${docId}/p1.rm`, hash: sharedRmHash, type: "0", subfiles: 0, size: sharedRmBuf.length },
          ];
      if (isLargePdf) {
        const pdfContentBuf = Buffer.from('{"fileType":"pdf","pageCount":1}', "utf8");
        await fetch(`${srv.baseUrl}/sync/v3/files/${sha256Hex(pdfContentBuf)}`, {
          method: "PUT",
          headers: { Authorization: `Bearer ${tabletToken}` },
          body: pdfContentBuf,
        });
      }
      const docHash = hashSyncEntries(files);
      const docIdxBuf = serializeDocIndex(files);

      const [r1, r2] = await Promise.all([
        fetch(`${srv.baseUrl}/sync/v3/files/${metaHash}`, {
          method: "PUT",
          headers: { Authorization: `Bearer ${tabletToken}` },
          body: metaBuf,
        }),
        fetch(`${srv.baseUrl}/sync/v3/files/${docHash}`, {
          method: "PUT",
          headers: { Authorization: `Bearer ${tabletToken}` },
          body: docIdxBuf,
        }),
      ]);
      assert.equal(r1.status, 200);
      assert.equal(r2.status, 200);

      return {
        docId,
        entry: {
          entryName: docId,
          hash: docHash,
          size: files.reduce((s, f) => s + f.size, 0),
          files,
        },
      };
    };

    // Upload 402 initial docs in parallel batches of 32
    let largePdfDocId = "";
    for (let i = 0; i < 402; i += 32) {
      const batchPromises: Array<Promise<{ docId: string; entry: (typeof currentDocs)[number] }>> = [];
      for (let j = i; j < Math.min(i + 32, 402); j += 1) {
        batchPromises.push(createTabletDoc(j, j === 0));
      }
      const created = await Promise.all(batchPromises);
      for (let k = 0; k < created.length; k += 1) {
        if (i + k === 0) largePdfDocId = created[k].docId;
        currentDocs.push(created[k].entry);
      }
    }

    let currentGen = initRoot.generation;
    const commitCurrentRoot = async () => {
      const nextHash = hashSyncEntries(currentDocs);
      const nextIdxBuf = serializeRootIndex(currentDocs, "3");
      const putIdx = await fetch(`${srv.baseUrl}/sync/v3/files/${nextHash}`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${tabletToken}` },
        body: nextIdxBuf,
      });
      assert.equal(putIdx.status, 200);

      const commit = await fetch(`${srv.baseUrl}/sync/v3/root`, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${tabletToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ hash: nextHash, generation: currentGen, broadcast: true }),
      });
      assert.equal(commit.status, 200);
      const body = (await commit.json()) as { generation: number; hash: string };
      assert.equal(body.generation, currentGen + 1);
      currentGen = body.generation;
      return body;
    };

    // Initial 405-doc commit
    await commitCurrentRoot();

    // Now simulate xochitl committing 10 consecutive batches of 8 new items each (80 items > old 64-item crash limit!)
    let sampleTabletNotebookId = "";
    const batchStartMs = Date.now();
    for (let round = 0; round < 10; round += 1) {
      const roundCreated = await Promise.all(
        Array.from({ length: 8 }, (_, k) => createTabletDoc(500 + round * 8 + k, false))
      );
      for (const item of roundCreated) {
        if (!sampleTabletNotebookId) sampleTabletNotebookId = item.docId;
        currentDocs.push(item.entry);
      }
      await commitCurrentRoot();
    }
    const tenBatchesElapsedMs = Date.now() - batchStartMs;
    assert.ok(
      tenBatchesElapsedMs < 15_000,
      `10 incremental commits over 400+ docs took too long: ${tenBatchesElapsedMs}ms`
    );

    // Verify zero binaries are pinned in RAM on disk-backed docs Map
    for (const d of srv.docs.values()) {
      assert.equal(d.content, undefined, `doc ${d.id} must not pin binary content in RAM`);
    }

    // Verify no duplicate files/<id>.bin was written for tablet-synced notebooks
    assert.equal(
      fs.existsSync(path.join(tmpDir, "files", `${sampleTabletNotebookId}.bin`)),
      false,
      "Tablet-synced notebook should live canonically in sync/ without duplicate .bin"
    );

    // Verify large >256KB PDF streams cleanly via /sync/v3/files/:hash AND signed /blobstorage with exact CRC32C
    const expectedLargeCrc = computeCrc32cBase64(largePdfBuf);
    const streamRes = await fetch(`${srv.baseUrl}/sync/v3/files/${largePdfHash}`, {
      headers: { Authorization: `Bearer ${tabletToken}` },
    });
    assert.equal(streamRes.status, 200);
    assert.equal(streamRes.headers.get("x-goog-hash"), `crc32c=${expectedLargeCrc}`);
    assert.equal(Number(streamRes.headers.get("content-length")), largePdfBuf.length);
    const streamedBuf = Buffer.from(await streamRes.arrayBuffer());
    assert.deepEqual(streamedBuf, largePdfBuf);

    const signedDlRes = await fetch(`${srv.baseUrl}/sync/v2/signed-urls/downloads`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tabletToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ relative_path: largePdfHash, http_method: "GET" }),
    });
    assert.equal(signedDlRes.status, 200);
    const signedDl = (await signedDlRes.json()) as { url: string };
    const blobStreamRes = await fetch(signedDl.url.replace(/^https:\/\/[^/]+/, srv.baseUrl));
    assert.equal(blobStreamRes.status, 200);
    assert.equal(blobStreamRes.headers.get("x-goog-hash"), `crc32c=${expectedLargeCrc}`);
    assert.deepEqual(Buffer.from(await blobStreamRes.arrayBuffer()), largePdfBuf);

    // Verify POST /sync/v3/check-files handles 4,000 hashes cleanly without 413 Payload Too Large
    const checkHashes: string[] = [largePdfHash, sharedContentHash, sharedRmHash];
    const missingProbe = sha256Hex("missing-in-4000-probe");
    checkHashes.push(missingProbe);
    for (let i = 0; i < 3996; i += 1) {
      checkHashes.push(sharedContentHash);
    }
    const bigCheckRes = await fetch(`${srv.baseUrl}/sync/v3/check-files`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tabletToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ files: checkHashes }),
    });
    assert.equal(bigCheckRes.status, 200);
    const bigCheckJson = (await bigCheckRes.json()) as { missingFiles: string[] };
    assert.deepEqual(bigCheckJson.missingFiles, [missingProbe]);

    // Verify on-demand Web UI download of tablet-synced notebook & large PDF (even after restart!)
    await srv.close();
    srv = await startTestServer(tmpDir, 5000);
    for (const d of srv.docs.values()) {
      assert.equal(d.content, undefined, "After restart, docs must stay lazy on disk (no RAM pinning)");
    }

    const nbDownloadRes = await fetch(
      `${srv.baseUrl}/ui/api/documents/${sampleTabletNotebookId}?type=rmdoc`,
      { headers: { Authorization: `Bearer ${webToken}` } }
    );
    assert.equal(nbDownloadRes.status, 200);
    const nbZipBuf = Buffer.from(await nbDownloadRes.arrayBuffer());
    const nbEntries = readZipEntries(nbZipBuf);
    assert.deepEqual(nbEntries.get(`${sampleTabletNotebookId}/p1.rm`), sharedRmBuf);

    const pdfDownloadRes = await fetch(`${srv.baseUrl}/ui/api/documents/${largePdfDocId}`, {
      headers: { Authorization: `Bearer ${webToken}` },
    });
    assert.equal(pdfDownloadRes.status, 200);
    assert.deepEqual(Buffer.from(await pdfDownloadRes.arrayBuffer()), largePdfBuf);
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
