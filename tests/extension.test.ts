import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createApp } from "../server";
import { readZipEntries } from "../server/zip";
import {
  buildAuthHeaders,
  buildCdpPrintParams,
  createSamplePdfBytes,
  detectPdfUrlCandidate,
  evaluateInfiniteScrollProbe,
  getPrintableFormatMetrics,
  mapHttpErrorToDiagnostic,
  mapTransportErrorToDiagnostic,
  RmfakecloudUploadError,
  testRmfakecloudConnection,
  tryFetchDirectPdf,
  uploadPdfToRmfakecloud,
} from "../ui/src/extension/pipeline";
import {
  captureTabPdf,
  runPushPipeline,
  type DebuggerAdapter,
  type ScriptAdapter,
} from "../ui/src/extension/background";
import {
  coerceSettings,
  normalizeBaseUrl,
  normalizeFolderPath,
  sanitizePdfFilename,
} from "../ui/src/extension/storage";
import type { ExtensionSettings, PushJobStatus } from "../ui/src/extension/types";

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
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function makeSettings(overrides: Partial<ExtensionSettings>): ExtensionSettings {
  return coerceSettings({
    baseUrl: "http://127.0.0.1:3000",
    uploadPath: "/api/v1/upload",
    defaultFolder: "/Web Articles",
    authMode: "bearer",
    authToken: "",
    authHeaderName: "X-Session-Token",
    rememberLastFolder: true,
    lastUsedFolder: "",
    themePreference: "system",
    ...overrides,
  });
}

test("buildAuthHeaders supports bearer, cookie, header, and basic modes cleanly", () => {
  const bearerNoDup = buildAuthHeaders({
    authMode: "bearer",
    authToken: "Bearer my-jwt-token",
    authHeaderName: "X-Session-Token",
  });
  assert.equal(bearerNoDup.headers["Authorization"], "Bearer my-jwt-token");
  assert.equal(bearerNoDup.credentials, "omit");

  const cookieCfg = buildAuthHeaders({
    authMode: "cookie",
    authToken: "",
    authHeaderName: "X-Session-Token",
  });
  assert.equal(cookieCfg.credentials, "include");
  assert.equal(cookieCfg.headers["X-Requested-With"], "XMLHttpRequest");

  const headerCfg = buildAuthHeaders({
    authMode: "header",
    authToken: "custom-secret-tok",
    authHeaderName: "X-Custom-Auth",
  });
  assert.equal(headerCfg.headers["X-Custom-Auth"], "custom-secret-tok");

  const basicCfg = buildAuthHeaders({
    authMode: "basic",
    authToken: "admin:AdminPass!1234",
    authHeaderName: "X-Session-Token",
  });
  assert.equal(
    basicCfg.headers["Authorization"],
    `Basic ${Buffer.from("admin:AdminPass!1234", "utf8").toString("base64")}`
  );
});

test("storage normalization strips trailing slashes, traversal segments, and unsafe filename characters", () => {
  assert.equal(normalizeBaseUrl("https://cloud.example.com/// "), "https://cloud.example.com");
  assert.equal(normalizeFolderPath("Web Articles/../Research\\2026/"), "/Web Articles/Research/2026");
  assert.equal(sanitizePdfFilename("../Quarterly: Report?.pdf"), "Quarterly Report .pdf".replace(/\s+\.pdf$/, ".pdf"));
  assert.equal(sanitizePdfFilename("Clean Article"), "Clean Article.pdf");
});

test("testRmfakecloudConnection and uploadPdfToRmfakecloud work across all 4 auth modes against server.ts", async () => {
  await withServer(
    {
      jwtSecret: "test-secret-key-with-more-than-32-chars!!",
      seedEnvAdmin: { user: "admin", pass: "AdminPass!1234" },
      rateLimitMax: 20,
    },
    async (baseUrl, state) => {
      // Obtain valid JWT and HttpOnly session cookie
      const loginRes = await fetch(`${baseUrl}/ui/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "admin", password: "AdminPass!1234" }),
      });
      assert.equal(loginRes.status, 200);
      const token = await loginRes.text();
      const rawSetCookie = loginRes.headers.get("set-cookie") || "";
      const cookieMatch = rawSetCookie.match(/\.Authrmfakecloud=([^;]+)/);
      assert.ok(cookieMatch);
      const authCookie = `.Authrmfakecloud=${cookieMatch[1]}`;

      // 1. Bearer connection test (with trailing slashes in baseUrl)
      const bearerConn = await testRmfakecloudConnection(
        makeSettings({
          baseUrl: `${baseUrl}///`,
          authMode: "bearer",
          authToken: `Bearer ${token}`,
        })
      );
      assert.equal(bearerConn.ok, true);
      assert.equal(bearerConn.httpStatus, 200);
      assert.equal(bearerConn.serverInfo?.user, "admin");
      assert.equal(bearerConn.serverInfo?.authMode, "bearer");

      // 2. Custom header (X-Session-Token) connection test
      const headerConn = await testRmfakecloudConnection(
        makeSettings({
          baseUrl,
          authMode: "header",
          authHeaderName: "X-Session-Token",
          authToken: token,
        })
      );
      assert.equal(headerConn.ok, true);
      assert.equal(headerConn.serverInfo?.authMode, "header");

      // 3. HTTP Basic connection test
      const basicConn = await testRmfakecloudConnection(
        makeSettings({
          baseUrl,
          authMode: "basic",
          authToken: "admin:AdminPass!1234",
        })
      );
      assert.equal(basicConn.ok, true);
      assert.equal(basicConn.serverInfo?.authMode, "basic");

      // 4. Cookie connection test (simulating browser cookie jar via fetchImpl)
      const cookieFetch: typeof fetch = (input, init) => {
        const nextHeaders = new Headers(init?.headers);
        nextHeaders.set("Cookie", authCookie);
        return fetch(input, { ...init, headers: nextHeaders });
      };
      const cookieConn = await testRmfakecloudConnection(
        makeSettings({ baseUrl, authMode: "cookie" }),
        cookieFetch
      );
      assert.equal(cookieConn.ok, true);
      assert.equal(cookieConn.serverInfo?.authMode, "cookie");

      // 5. Invalid credentials return 401 + actionHint
      const badConn = await testRmfakecloudConnection(
        makeSettings({
          baseUrl,
          authMode: "basic",
          authToken: "admin:WrongPassword!",
        })
      );
      assert.equal(badConn.ok, false);
      assert.equal(badConn.httpStatus, 401);
      assert.ok(badConn.actionHint && badConn.actionHint.length > 10);

      // 6. Multipart PDF upload to /api/v1/upload with nested folder & X-RMFC-Folder
      const pdfBytes = createSamplePdfBytes("Distributed Systems Paper", "https://example.org/paper");
      const uploadRes = await uploadPdfToRmfakecloud({
        pdfBytes,
        filename: "Distributed Systems Paper",
        folder: "/Web Articles/2026",
        settings: makeSettings({
          baseUrl: `${baseUrl}/`,
          uploadPath: "/api/v1/upload",
          authMode: "bearer",
          authToken: token,
        }),
      });
      assert.equal(uploadRes.ok, true);
      assert.equal(uploadRes.httpStatus, 201);
      assert.equal(uploadRes.filename, "Distributed Systems Paper.pdf");
      assert.equal(uploadRes.folder, "/Web Articles/2026");
      assert.equal(uploadRes.sizeBytes, pdfBytes.byteLength);
      assert.ok(uploadRes.documentId);

      // Verify document & nested folders exist in server state for admin
      const storedDoc = state.docs.get(uploadRes.documentId!);
      assert.ok(storedDoc);
      assert.equal(storedDoc?.userId, "admin");
      assert.equal(storedDoc?.type, "pdf");

      // 7. Runtime uploadPath override (/ui/api/documents/upload) without rebuild
      const altUpload = await uploadPdfToRmfakecloud({
        pdfBytes,
        filename: "Alternate Endpoint Doc.pdf",
        folder: "/Web Articles",
        settings: makeSettings({
          baseUrl,
          uploadPath: "/ui/api/documents/upload",
          authMode: "header",
          authHeaderName: "X-Session-Token",
          authToken: token,
        }),
      });
      assert.equal(altUpload.ok, true);
      assert.equal(altUpload.httpStatus, 200);
      assert.ok(altUpload.documentId);

      // 8. Spoofed non-PDF content rejected with 422 and actionable hint
      await assert.rejects(
        () =>
          uploadPdfToRmfakecloud({
            pdfBytes: new TextEncoder().encode("<html>not a pdf</html>"),
            filename: "spoof.pdf",
            folder: "/Web Articles",
            settings: makeSettings({
              baseUrl,
              authMode: "bearer",
              authToken: token,
            }),
          }),
        (err: unknown) => {
          assert.ok(err instanceof RmfakecloudUploadError);
          assert.equal(err.diagnostic.httpStatus, 422);
          assert.equal(err.diagnostic.code, "VALIDATION_ERROR");
          assert.ok(err.diagnostic.actionHint.length > 0);
          return true;
        }
      );
    }
  );
});

test("MV3 background pipeline detaches debugger in finally BEFORE uploading and persists lastUsedFolder on 2xx", async () => {
  await withServer(
    {
      jwtSecret: "test-secret-key-with-more-than-32-chars!!",
      seedEnvAdmin: { user: "admin", pass: "AdminPass!1234" },
    },
    async (baseUrl) => {
      const loginRes = await fetch(`${baseUrl}/ui/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "admin", password: "AdminPass!1234" }),
      });
      const token = await loginRes.text();

      const timeline: string[] = [];
      const sampleBytes = createSamplePdfBytes("MV3 Captured Page", "https://example.com");
      const sampleBase64 = Buffer.from(sampleBytes).toString("base64");

      const mockDebugger: DebuggerAdapter = {
        async attach(_target, version) {
          timeline.push(`attach:${version}`);
        },
        async sendCommand(_target, method, params) {
          timeline.push(`cmd:${method}:${String(params?.media ?? "")}`);
          if (method === "Page.printToPDF") {
            return { data: sampleBase64 };
          }
          return {};
        },
        async detach() {
          timeline.push("detach");
        },
      };

      const wrappedFetch: typeof fetch = (input, init) => {
        timeline.push("fetch:upload");
        return fetch(input, init);
      };

      const publishedStatuses: PushJobStatus[] = [];
      let persistedFolder = "";
      const settings = makeSettings({
        baseUrl,
        authMode: "bearer",
        authToken: token,
        rememberLastFolder: true,
        lastUsedFolder: "",
      });

      const finalStatus = await runPushPipeline({
        tabId: 42,
        filename: "MV3 Captured Page",
        folder: "/Reading List",
        settings,
        debuggerAdapter: mockDebugger,
        fetchImpl: wrappedFetch,
        publishStatus: async (s) => {
          publishedStatuses.push(s);
        },
        persistSettings: async (partial) => {
          persistedFolder = partial.lastUsedFolder || "";
          return { ...settings, ...partial };
        },
      });

      // Exact lifecycle order: attach -> print media -> printToPDF -> restore media -> detach -> upload!
      assert.deepEqual(timeline, [
        "attach:1.3",
        "cmd:Emulation.setEmulatedMedia:print",
        "cmd:Page.printToPDF:",
        "cmd:Emulation.setEmulatedMedia:",
        "detach",
        "fetch:upload",
      ]);

      assert.deepEqual(
        publishedStatuses.map((s) => s.phase),
        ["capturing", "uploading", "uploaded"]
      );
      assert.equal(publishedStatuses[1].sizeBytes, sampleBytes.byteLength);
      assert.equal(finalStatus.phase, "uploaded");
      assert.equal(finalStatus.httpStatus, 201);
      assert.equal(finalStatus.debuggerDetached, true);
      assert.equal(finalStatus.folder, "/Reading List");
      assert.equal(persistedFolder, "/Reading List");

      // Verify debugger still restores & detaches when Page.printToPDF throws
      const failTimeline: string[] = [];
      const failingDebugger: DebuggerAdapter = {
        async attach() {
          failTimeline.push("attach");
        },
        async sendCommand(_t, method, params) {
          failTimeline.push(`cmd:${method}:${String(params?.media ?? "")}`);
          if (method === "Page.printToPDF") {
            throw new Error("Target tab crashed");
          }
          return {};
        },
        async detach() {
          failTimeline.push("detach");
        },
      };

      await assert.rejects(() => captureTabPdf(7, failingDebugger), /Target tab crashed/);
      assert.deepEqual(failTimeline, [
        "attach",
        "cmd:Emulation.setEmulatedMedia:print",
        "cmd:Page.printToPDF:",
        "cmd:Emulation.setEmulatedMedia:",
        "detach",
      ]);
    }
  );
});

test("HTTP and transport error diagnostics provide actionable hints for all failure classes", () => {
  for (const [status, expectedCode] of [
    [401, "AUTH_UNAUTHORIZED"],
    [403, "AUTH_FORBIDDEN"],
    [404, "ENDPOINT_NOT_FOUND"],
    [405, "ENDPOINT_NOT_FOUND"],
    [413, "PAYLOAD_TOO_LARGE"],
    [400, "VALIDATION_ERROR"],
    [422, "VALIDATION_ERROR"],
    [502, "SERVER_ERROR"],
  ] as const) {
    const diag = mapHttpErrorToDiagnostic(status, "", "upload");
    assert.equal(diag.code, expectedCode);
    assert.equal(diag.httpStatus, status);
    assert.ok(diag.message.length > 0);
    assert.ok(diag.actionHint.length > 0);
  }

  const abortErr = new Error("The operation was aborted");
  abortErr.name = "AbortError";
  const timeoutDiag = mapTransportErrorToDiagnostic(abortErr, 45_000);
  assert.equal(timeoutDiag.code, "TIMEOUT");
  assert.match(timeoutDiag.message, /45s/);

  const netDiag = mapTransportErrorToDiagnostic(new TypeError("Failed to fetch"), 45_000);
  assert.equal(netDiag.code, "NETWORK_ERROR");
  assert.ok(netDiag.actionHint.length > 0);
});

test("pre-configured Chrome extension ZIP download includes manifest, PNG icons, working token, and supports raw-PDF PUT uploads", async () => {
  await withServer(
    {
      jwtSecret: "extension-download-secret-key-at-least-32-chars!!",
      seedEnvAdmin: { user: "admin", pass: "AdminPass!1234" },
    },
    async (baseUrl) => {
      // Unauthenticated download fails closed
      const unauth = await fetch(`${baseUrl}/ui/api/extension/download`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(unauth.status, 401);

      const loginRes = await fetch(`${baseUrl}/ui/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "admin", password: "AdminPass!1234" }),
      });
      const adminToken = await loginRes.text();

      // 1. Download pre-configured Bearer ZIP
      const zipRes = await fetch(`${baseUrl}/ui/api/extension/download`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          baseUrl,
          defaultFolder: "/Saved Web",
          authMode: "bearer",
        }),
      });
      assert.equal(zipRes.status, 200);
      assert.match(zipRes.headers.get("content-type") || "", /application\/zip/);
      assert.match(zipRes.headers.get("cache-control") || "", /no-store/);

      const zipBuf = Buffer.from(await zipRes.arrayBuffer());
      const entries = readZipEntries(zipBuf);

      for (const requiredFile of [
        "manifest.json",
        "background.js",
        "shared.js",
        "popup.html",
        "popup.js",
        "options.html",
        "options.js",
        "styles.css",
        "README.txt",
        "icons/icon-16.png",
        "icons/icon-32.png",
        "icons/icon-48.png",
        "icons/icon-128.png",
      ]) {
        assert.ok(entries.has(requiredFile), `Missing ${requiredFile} in extension ZIP`);
      }

      // Verify manifest JSON is valid MV3 and PNG icons have valid PNG magic headers
      const manifest = JSON.parse(entries.get("manifest.json")!.toString("utf8"));
      assert.equal(manifest.manifest_version, 3);
      assert.equal(manifest.name, "rmfakecloud PDF Pusher");
      for (const sz of [16, 32, 48, 128]) {
        const iconBuf = entries.get(`icons/icon-${sz}.png`)!;
        assert.equal(iconBuf.subarray(0, 4).toString("hex"), "89504e47");
      }

      // Extract serialized DEFAULT_SETTINGS from shared.js
      const sharedJs = entries.get("shared.js")!.toString("utf8");
      const match = sharedJs.match(/export const DEFAULT_SETTINGS = (\{[\s\S]*?\n\});/);
      assert.ok(match && match[1], "DEFAULT_SETTINGS must be present in shared.js");
      const embeddedDefaults = JSON.parse(match[1]) as {
        baseUrl: string;
        uploadPath: string;
        defaultFolder: string;
        authMode: string;
        authToken: string;
      };
      assert.equal(embeddedDefaults.baseUrl, baseUrl);
      assert.equal(embeddedDefaults.uploadPath, "/api/v1/upload");
      assert.equal(embeddedDefaults.defaultFolder, "/Saved Web");
      assert.equal(embeddedDefaults.authMode, "bearer");
      assert.equal(embeddedDefaults.authToken.split(".").length, 3);

      // Verify the embedded Bearer token works against the server's connection probe & raw-PDF PUT upload
      const probeRes = await fetch(`${baseUrl}/`, {
        headers: {
          Authorization: `Bearer ${embeddedDefaults.authToken}`,
          "X-RMFC-Connection-Test": "1",
        },
      });
      assert.equal(probeRes.status, 200);
      const probeBody = (await probeRes.json()) as { ok: boolean; user: string };
      assert.equal(probeBody.ok, true);
      assert.equal(probeBody.user, "admin");

      const samplePdf = Buffer.from(createSamplePdfBytes("Raw PUT Extension Test"));
      const rawPutRes = await fetch(`${baseUrl}/api/v1/upload`, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${embeddedDefaults.authToken}`,
          "Content-Type": "application/pdf",
          "X-Filename": "Raw PUT Article.pdf",
          "X-RMFC-Folder": "/Saved Web",
        },
        body: samplePdf,
      });
      assert.equal(rawPutRes.status, 201);
      const putJson = (await rawPutRes.json()) as { filename: string; folder: string };
      assert.equal(putJson.filename, "Raw PUT Article.pdf");
      assert.equal(putJson.folder, "/Saved Web");

      // 2. Download cookie-mode ZIP and verify NO token is embedded
      const cookieZipRes = await fetch(`${baseUrl}/ui/api/extension/download`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          baseUrl,
          authMode: "cookie",
        }),
      });
      assert.equal(cookieZipRes.status, 200);
      const cookieEntries = readZipEntries(Buffer.from(await cookieZipRes.arrayBuffer()));
      const cookieShared = cookieEntries.get("shared.js")!.toString("utf8");
      const cookieMatch = cookieShared.match(/export const DEFAULT_SETTINGS = (\{[\s\S]*?\n\});/);
      assert.ok(cookieMatch && cookieMatch[1]);
      const cookieDefaults = JSON.parse(cookieMatch[1]) as { authMode: string; authToken: string };
      assert.equal(cookieDefaults.authMode, "cookie");
      assert.equal(cookieDefaults.authToken, "");
      assert.equal(manifest.version, "1.2.1");
      assert.match(entries.get("background.js")!.toString("utf8"), /preparePageForFullCapture/);
      assert.match(entries.get("background.js")!.toString("utf8"), /tryFetchDirectPdf/);
      assert.match(entries.get("background.js")!.toString("utf8"), /fetchPdfInTabInPage/);
      assert.match(entries.get("background.js")!.toString("utf8"), /extractPdfViaCdp/);
      assert.match(entries.get("background.js")!.toString("utf8"), /PDF_EXTRACTION_FAILED/);
      assert.match(entries.get("background.js")!.toString("utf8"), /evaluateInfiniteScrollProbe/);
      assert.match(entries.get("background.js")!.toString("utf8"), /IO\.read/);
    }
  );
});

test("Chrome extension print layout centers shifted views, auto-scales wide sites, and enforces Paper Pro/A4/Letter + optional page cap", async () => {
  const shared = (await import("../chrome-extension/shared.js")) as {
    getPrintableDimensions: (opts?: Record<string, unknown>) => {
      paperWidth: number;
      paperHeight: number;
      landscape: boolean;
      margin: number;
      printableWidthPx: number;
      printableHeightPx: number;
    };
    computeCenteredPrintLayout: (
      bounds: { hasMeasuredContent: boolean; minLeft: number; maxRight: number; scrollWidth: number },
      printableWidthPx: number
    ) => { scale: number; effectiveLayoutWidth: number; shiftX: number; contentWidth: number };
    buildPrintToPdfParams: (opts?: Record<string, unknown>) => Record<string, unknown>;
    concatUint8Arrays: (chunks: Uint8Array[]) => Uint8Array;
  };

  // 1. Unlimited pages, ReturnAsStream, preferCSSPageSize disabled, symmetric margins
  const a4Portrait = shared.buildPrintToPdfParams({ paperFormat: "a4", landscape: false });
  assert.equal(a4Portrait.preferCSSPageSize, false);
  assert.equal(a4Portrait.pageRanges, "");
  assert.equal(a4Portrait.transferMode, "ReturnAsStream");
  assert.equal(a4Portrait.marginLeft, a4Portrait.marginRight);
  assert.equal(a4Portrait.marginTop, a4Portrait.marginBottom);

  const cappedParams = shared.buildPrintToPdfParams({
    paperFormat: "remarkable-paper-pro",
    maxPages: 15,
  });
  assert.equal(cappedParams.pageRanges, "1-15");
  assert.equal(cappedParams.paperWidth, 7.08);
  assert.equal(cappedParams.paperHeight, 9.45);

  const a4Dims = shared.getPrintableDimensions({ paperFormat: "a4", landscape: false });
  assert.equal(a4Dims.printableWidthPx, 717);
  const a4LandscapeDims = shared.getPrintableDimensions({ paperFormat: "a4", landscape: true });
  assert.equal(a4LandscapeDims.printableWidthPx, 1045);
  const rmDims = shared.getPrintableDimensions({ paperFormat: "remarkable-paper-pro", landscape: false });
  assert.equal(rmDims.margin, 0.3);
  assert.equal(rmDims.printableWidthPx, 622);

  // 2. Right-shifted page (e.g. hidden left sidebar leaving content at x=280..960) centers at scale 1
  const rightShifted = shared.computeCenteredPrintLayout(
    { hasMeasuredContent: true, minLeft: 280, maxRight: 960, scrollWidth: 980 },
    717
  );
  assert.equal(rightShifted.scale, 1);
  assert.equal(rightShifted.contentWidth, 680);
  // Centered left should be ~18..19px -> shiftX ≈ 18.5 - 280 = -261
  const centeredLeft = 280 + rightShifted.shiftX;
  const centeredRight = 960 + rightShifted.shiftX;
  assert.ok(Math.abs(centeredLeft - (717 - centeredRight)) <= 2);

  // 3. Flush-left narrow article centers symmetrically
  const narrowLeft = shared.computeCenteredPrintLayout(
    { hasMeasuredContent: true, minLeft: 0, maxRight: 480, scrollWidth: 717 },
    717
  );
  assert.equal(narrowLeft.scale, 1);
  assert.equal(narrowLeft.shiftX, 119);

  // 4. Wide desktop layout (1440px) scales down to fit printable width and centers
  const wideDesktop = shared.computeCenteredPrintLayout(
    { hasMeasuredContent: true, minLeft: 0, maxRight: 1440, scrollWidth: 1440 },
    717
  );
  assert.ok(wideDesktop.scale < 0.51 && wideDesktop.scale >= 0.49);
  assert.ok(1440 * wideDesktop.scale <= 717);

  // 5. Wide AND shifted layout (x=300..1700) scales down AND pulls left into center
  const wideShifted = shared.computeCenteredPrintLayout(
    { hasMeasuredContent: true, minLeft: 300, maxRight: 1700, scrollWidth: 1700 },
    717
  );
  assert.ok(wideShifted.scale < 0.52 && wideShifted.scale >= 0.5);
  assert.ok(wideShifted.shiftX < -280);
  const finalLeft = 300 + wideShifted.shiftX;
  const finalRight = 1700 + wideShifted.shiftX;
  assert.ok(finalLeft >= 0 && finalRight <= wideShifted.effectiveLayoutWidth);

  // 6. Stream chunk concatenation preserves exact bytes
  const merged = shared.concatUint8Arrays([
    new Uint8Array([1, 2, 3]),
    new Uint8Array([4, 5]),
    new Uint8Array([6]),
  ]);
  assert.deepEqual(Array.from(merged), [1, 2, 3, 4, 5, 6]);
});

test("direct PDF detection, retrieval with CORS omit retry, and seamless CDP fallback work cleanly", async () => {
  // 1. URL & viewer & embedded DOM detection
  assert.equal(
    detectPdfUrlCandidate("https://storage.example.com/signed/report.pdf?X-Amz-Signature=abc").isPdf,
    true
  );
  const viewerCandidate = detectPdfUrlCandidate(
    "https://mozilla.github.io/pdf.js/web/viewer.html?file=https%3A%2F%2Farxiv.org%2Fpdf%2F2401.00001.pdf"
  );
  assert.equal(viewerCandidate.isPdf, true);
  assert.equal(viewerCandidate.pdfUrl, "https://arxiv.org/pdf/2401.00001.pdf");

  const embeddedCandidate = detectPdfUrlCandidate("https://portal.example.com/view/42", {
    contentType: "text/html",
    embeddedPdfUrl: "https://cdn.example.com/files/doc-42.pdf?sig=1",
  });
  assert.equal(embeddedCandidate.isPdf, true);
  assert.equal(embeddedCandidate.pdfUrl, "https://cdn.example.com/files/doc-42.pdf?sig=1");

  assert.equal(detectPdfUrlCandidate("https://news.example.com/articles/story").isPdf, false);

  // 2. Direct PDF retrieval retries with credentials:'omit' when credentials:'include' fails CORS
  const rawPdf = createSamplePdfBytes("Vector Paper", "https://arxiv.org/pdf/2401.00001.pdf");
  const credModes: string[] = [];
  const corsRetryFetch: typeof fetch = async (_url, init) => {
    credModes.push(String(init?.credentials || ""));
    if (init?.credentials === "include") {
      throw new TypeError("Failed to fetch (wildcard CORS)");
    }
    return new Response(rawPdf.buffer.slice(0) as ArrayBuffer, {
      status: 200,
      headers: { "Content-Type": "application/pdf" },
    });
  };
  const directFetchRes = await tryFetchDirectPdf("https://arxiv.org/pdf/2401.00001.pdf", {
    fetchImpl: corsRetryFetch,
  });
  assert.equal(directFetchRes.ok, true);
  assert.deepEqual(credModes, ["include", "omit"]);
  assert.equal(directFetchRes.pdfBytes?.byteLength, rawPdf.byteLength);

  // 3. Direct PDF capture bypasses debugger completely
  let debuggerAttached = false;
  const unusedDebugger: DebuggerAdapter = {
    async attach() {
      debuggerAttached = true;
    },
    async sendCommand() {
      return {};
    },
    async detach() {},
  };
  const directCapture = await captureTabPdf(9, unusedDebugger, {
    pageUrl: "https://arxiv.org/pdf/2401.00001.pdf?sig=1",
    fetchImpl: corsRetryFetch,
  });
  assert.equal(debuggerAttached, false);
  assert.equal(directCapture.captureMode, "direct-pdf");
  assert.equal(directCapture.debuggerDetached, true);
  assert.equal(directCapture.pdfBytes?.byteLength, rawPdf.byteLength);

  // 4. For a regular HTML page with an embedded third-party PDF iframe that returns 403,
  //    falling back to full-page CDP capture IS allowed (not a PDFium viewer shell).
  const fallbackTimeline: string[] = [];
  const fallbackSample = createSamplePdfBytes("Fallback Print", "https://portal.example.com/article");
  const fallbackDebugger: DebuggerAdapter = {
    async attach() {
      fallbackTimeline.push("attach");
    },
    async sendCommand(_t, method) {
      fallbackTimeline.push(method);
      if (method === "Page.printToPDF") {
        return { data: Buffer.from(fallbackSample).toString("base64") };
      }
      return {};
    },
    async detach() {
      fallbackTimeline.push("detach");
    },
  };
  const fallbackScript: ScriptAdapter = {
    async inspectPdfHint() {
      return {
        contentType: "text/html",
        embeddedPdfUrl: "https://cdn.example.com/private.pdf?token=expired",
        isPdfViewer: false,
      };
    },
    async prepareAndProbePage() {
      return { savedScrollX: 0, savedScrollY: 0, heightSamples: [1200], scrollWidth: 800, scrollHeight: 1200 };
    },
    async measureVisibleBounds() {
      return { hasMeasuredContent: true, minLeft: 40, maxRight: 760, scrollWidth: 800 };
    },
    async applyCenterShift() {},
    async waitForLayoutSettle() {},
    async restorePage() {},
  };
  const forbiddenFetch: typeof fetch = async () =>
    new Response("<html>Login required</html>", {
      status: 403,
      headers: { "Content-Type": "text/html" },
    });

  const fallbackCapture = await captureTabPdf(10, fallbackDebugger, {
    pageUrl: "https://portal.example.com/article",
    scriptAdapter: fallbackScript,
    fetchImpl: forbiddenFetch,
  });
  assert.equal(fallbackCapture.captureMode, "cdp-fallback");
  assert.match(fallbackCapture.fallbackNote || "", /HTTP 403/);
  assert.equal(fallbackCapture.debuggerDetached, true);
  assert.equal(fallbackTimeline[fallbackTimeline.length - 1], "detach");
});

test("PDF viewer tabs use Strategies A/B/C (in-tab, background force-cache, CDP resource/network) and NEVER fall back to black-box Page.printToPDF", async () => {
  const scienceDirectUrl =
    "https://pdf.sciencedirectassets.com/271605/1-s2.0-S000437022400001X/main.pdf?X-Amz-Security-Token=expired-single-use";
  const realMultiPagePdf = createSamplePdfBytes("ScienceDirect Full Paper", scienceDirectUrl);
  const realPdfBase64 = Buffer.from(realMultiPagePdf).toString("base64");

  // 1. Confirmed PDF tab detection covers direct .pdf URL, application/pdf content-type, and Chrome PDFium extension URL
  assert.equal(detectPdfUrlCandidate(scienceDirectUrl).isConfirmedPdfTab, true);
  assert.equal(
    detectPdfUrlCandidate("https://publisher.example.com/download?id=99", {
      contentType: "application/pdf",
      isPdfViewer: true,
    }).isConfirmedPdfTab,
    true
  );
  assert.equal(
    detectPdfUrlCandidate(
      "chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html?src=https%3A%2F%2Fexample.com%2Fpaper.pdf"
    ).isConfirmedPdfTab,
    true
  );

  // 2. Strategy A — In-tab page-context force-cache fetch succeeds without attaching debugger
  let strategyADebuggerAttached = false;
  const neverAttachDebugger: DebuggerAdapter = {
    async attach() {
      strategyADebuggerAttached = true;
    },
    async sendCommand() {
      return {};
    },
    async detach() {},
  };
  const strategyAScript: ScriptAdapter = {
    async inspectPdfHint() {
      return { contentType: "application/pdf", embeddedPdfUrl: "", isPdfViewer: true };
    },
    async fetchPdfInTab(_tabId, url) {
      assert.equal(url, scienceDirectUrl);
      return {
        ok: true,
        pdfBytes: realMultiPagePdf,
        httpStatus: 200,
        contentType: "application/pdf",
      };
    },
    async prepareAndProbePage() {
      throw new Error("Should not run HTML prep for PDF tab");
    },
    async measureVisibleBounds() {
      return null;
    },
    async applyCenterShift() {},
    async waitForLayoutSettle() {},
    async restorePage() {},
  };
  const resA = await captureTabPdf(21, neverAttachDebugger, {
    pageUrl: scienceDirectUrl,
    scriptAdapter: strategyAScript,
  });
  assert.equal(strategyADebuggerAttached, false);
  assert.equal(resA.captureMode, "direct-pdf");
  assert.equal(resA.extractionStrategy, "in-tab-fetch");
  assert.equal(resA.pdfBytes?.byteLength, realMultiPagePdf.byteLength);

  // 3. Strategy C1 — ScienceDirect single-use signed URL returns 200 text/html on re-fetch,
  //    so Strategy C extracts the already-loaded binary from Blink via Page.getResourceTree + Page.getResourceContent
  const c1Timeline: string[] = [];
  let c1PrintCalled = false;
  const c1Debugger: DebuggerAdapter = {
    async attach() {
      c1Timeline.push("attach");
    },
    async sendCommand(_t, method, params) {
      c1Timeline.push(method);
      if (method === "Page.printToPDF") {
        c1PrintCalled = true;
      }
      if (method === "Page.getResourceTree") {
        return {
          frameTree: {
            frame: { id: "frame-main", url: scienceDirectUrl, mimeType: "application/pdf" },
            resources: [{ url: scienceDirectUrl, mimeType: "application/pdf" }],
          },
        };
      }
      if (method === "Page.getResourceContent") {
        assert.equal(params?.frameId, "frame-main");
        assert.equal(params?.url, scienceDirectUrl);
        return { content: realPdfBase64, base64Encoded: true };
      }
      return {};
    },
    async detach() {
      c1Timeline.push("detach");
    },
  };
  const htmlExpiredFetch: typeof fetch = async (_url, init) => {
    assert.equal(init?.cache, "force-cache");
    return new Response("<html><body>Single-use S3 link expired</body></html>", {
      status: 200,
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  };
  const resC1 = await captureTabPdf(22, c1Debugger, {
    pageUrl: scienceDirectUrl,
    fetchImpl: htmlExpiredFetch,
  });
  assert.equal(c1PrintCalled, false);
  assert.equal(resC1.captureMode, "direct-pdf");
  assert.equal(resC1.extractionStrategy, "cdp-resource");
  assert.equal(resC1.debuggerDetached, true);
  assert.equal(resC1.pdfBytes?.byteLength, realMultiPagePdf.byteLength);
  assert.equal(c1Timeline[c1Timeline.length - 1], "detach");

  // 4. Strategy C3 — CDP Network.enable + Network.getResponseBody captures PDF when resource tree has no cached body
  const c3Timeline: string[] = [];
  let c3Listener: ((source: { tabId: number }, method: string, params?: Record<string, unknown>) => void) | null = null;
  let c3ListenerRemoved = false;
  const c3Debugger: DebuggerAdapter = {
    async attach() {
      c3Timeline.push("attach");
    },
    onEvent(listener) {
      c3Listener = listener;
    },
    offEvent(listener) {
      if (c3Listener === listener) {
        c3Listener = null;
        c3ListenerRemoved = true;
      }
    },
    async sendCommand(_t, method) {
      c3Timeline.push(method);
      if (method === "Page.getResourceTree") {
        return { frameTree: { frame: { id: "frame-net", url: scienceDirectUrl }, resources: [] } };
      }
      if (method === "Page.getResourceContent") {
        throw new Error("No cached resource content");
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { ok: false, status: 403 } } };
      }
      if (method === "Page.reload") {
        queueMicrotask(() => {
          c3Listener?.({ tabId: 23 }, "Network.responseReceived", {
            requestId: "req-pdf-1",
            response: {
              url: scienceDirectUrl,
              status: 200,
              mimeType: "application/pdf",
            },
          });
          c3Listener?.({ tabId: 23 }, "Network.loadingFinished", {
            requestId: "req-pdf-1",
          });
        });
        return {};
      }
      if (method === "Network.getResponseBody") {
        return { body: realPdfBase64, base64Encoded: true };
      }
      return {};
    },
    async detach() {
      c3Timeline.push("detach");
    },
  };
  const resC3 = await captureTabPdf(23, c3Debugger, {
    pageUrl: scienceDirectUrl,
    fetchImpl: htmlExpiredFetch,
  });
  assert.equal(resC3.captureMode, "direct-pdf");
  assert.equal(resC3.extractionStrategy, "cdp-network");
  assert.equal(resC3.pdfBytes?.byteLength, realMultiPagePdf.byteLength);
  assert.equal(c3ListenerRemoved, true);
  assert.equal(c3Timeline[c3Timeline.length - 1], "detach");

  // 5. Strategy D — When ALL strategies (A, B, C) fail on a confirmed PDF tab,
  //    NEVER invoke Page.printToPDF; fail cleanly with actionable error and detach debugger
  const dTimeline: string[] = [];
  let dPrintCalled = false;
  const dDebugger: DebuggerAdapter = {
    async attach() {
      dTimeline.push("attach");
    },
    async sendCommand(_t, method) {
      dTimeline.push(method);
      if (method === "Page.printToPDF") {
        dPrintCalled = true;
      }
      if (method === "Page.getResourceTree") {
        return { frameTree: { frame: { id: "frame-expired", url: scienceDirectUrl }, resources: [] } };
      }
      if (method === "Page.getResourceContent") {
        throw new Error("Resource not in cache");
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { ok: false, ct: "text/html; charset=utf-8" } } };
      }
      return {};
    },
    async detach() {
      dTimeline.push("detach");
    },
  };

  let uploadAttempted = false;
  const settings = makeSettings({
    baseUrl: "https://rmfakecloud.local",
    authMode: "bearer",
    authToken: "test-token",
  });
  const errorStatus = await runPushPipeline({
    tabId: 24,
    pageUrl: scienceDirectUrl,
    filename: "ScienceDirect Paper",
    folder: "/Papers",
    settings,
    debuggerAdapter: dDebugger,
    fetchImpl: async (input, init) => {
      if (String(input).includes("rmfakecloud.local")) {
        uploadAttempted = true;
      }
      return htmlExpiredFetch(input, init);
    },
    publishStatus: async () => {},
  });

  assert.equal(dPrintCalled, false, "Page.printToPDF must NEVER be called on a confirmed PDF viewer tab");
  assert.equal(uploadAttempted, false, "Must NOT upload a black-box screenshot when PDF extraction fails");
  assert.equal(errorStatus.phase, "error");
  assert.equal(errorStatus.debuggerDetached, true);
  assert.match(errorStatus.message || "", /text\/html|original PDF binary/i);
  assert.match(errorStatus.actionHint || "", /Download|Documents|Reload/i);
  assert.equal(dTimeline[dTimeline.length - 1], "detach");
});

test("infinite-scroll detection pauses cleanly with guaranteed cleanup, then supports capped and unlimited exports", async () => {
  // 1. Unit checks for Paper Pro / A4 / Letter format metrics & probe detector
  assert.equal(getPrintableFormatMetrics("remarkable-paper-pro", false).printableWidthPx, 622);
  assert.equal(getPrintableFormatMetrics("a4", false).printableWidthPx, 717);
  assert.equal(getPrintableFormatMetrics("letter", false).printableWidthPx, 739);
  assert.equal(
    buildCdpPrintParams({ paperFormat: "remarkable-paper-pro", maxPages: 12 }).pageRanges,
    "1-12"
  );
  assert.equal(
    buildCdpPrintParams({ paperFormat: "remarkable-paper-pro", maxPages: null }).pageRanges,
    ""
  );

  const staticProbe = evaluateInfiniteScrollProbe([3200, 3250, 3250], 850);
  assert.equal(staticProbe.detected, false);
  const feedProbe = evaluateInfiniteScrollProbe([2200, 4800, 7600, 11000], 850);
  assert.equal(feedProbe.detected, true);
  assert.ok(feedProbe.growthEvents >= 2);
  assert.equal(feedProbe.estimatedPages, Math.ceil(11000 / 850));

  // 2. End-to-end infinite-scroll pause -> capped export -> unlimited export
  await withServer(
    {
      jwtSecret: "infinite-scroll-test-secret-key-32-chars!!",
      seedEnvAdmin: { user: "admin", pass: "AdminPass!1234" },
    },
    async (baseUrl) => {
      const loginRes = await fetch(`${baseUrl}/ui/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "admin", password: "AdminPass!1234" }),
      });
      const token = await loginRes.text();
      const settings = makeSettings({
        baseUrl,
        authMode: "bearer",
        authToken: token,
        paperFormat: "remarkable-paper-pro",
        infiniteScrollPolicy: "ask",
      });

      const samplePdf = createSamplePdfBytes("Feed Capture", "https://feed.example.com");
      const sampleB64 = Buffer.from(samplePdf).toString("base64");

      const makeHarness = () => {
        const events: string[] = [];
        let lastPrintParams: Record<string, unknown> | undefined;
        const debuggerAdapter: DebuggerAdapter = {
          async attach() {
            events.push("attach");
          },
          async sendCommand(_t, method, params) {
            events.push(method);
            if (method === "Page.printToPDF") {
              lastPrintParams = params;
              return { data: sampleB64 };
            }
            return {};
          },
          async detach() {
            events.push("detach");
          },
        };
        const scriptAdapter: ScriptAdapter = {
          async inspectPdfHint() {
            return { contentType: "text/html", embeddedPdfUrl: "" };
          },
          async prepareAndProbePage() {
            events.push("prepare");
            return {
              savedScrollX: 0,
              savedScrollY: 250,
              heightSamples: [2200, 4800, 7800, 11400],
              scrollWidth: 1100,
              scrollHeight: 11400,
            };
          },
          async measureVisibleBounds() {
            events.push("measure");
            return {
              hasMeasuredContent: true,
              minLeft: 120,
              maxRight: 1020,
              scrollWidth: 1100,
            };
          },
          async applyCenterShift() {
            events.push("center");
          },
          async waitForLayoutSettle() {
            events.push("settle");
          },
          async restorePage(_tabId, sx, sy) {
            events.push(`restore:${sx},${sy}`);
          },
        };
        return {
          events,
          getLastPrintParams: () => lastPrintParams,
          debuggerAdapter,
          scriptAdapter,
        };
      };

      // Step A: Initial push pauses cleanly with infinite-scroll-warning, restores scroll & detaches debugger, does NOT upload
      let uploadCalls = 0;
      const countingFetch: typeof fetch = (input, init) => {
        uploadCalls += 1;
        return fetch(input, init);
      };
      const h1 = makeHarness();
      const warnStatus = await runPushPipeline({
        tabId: 11,
        pageUrl: "https://feed.example.com/timeline",
        filename: "Timeline Feed",
        folder: "/Feeds",
        settings,
        debuggerAdapter: h1.debuggerAdapter,
        scriptAdapter: h1.scriptAdapter,
        fetchImpl: countingFetch,
        publishStatus: async () => {},
      });
      assert.equal(warnStatus.phase, "infinite-scroll-warning");
      assert.equal(warnStatus.debuggerDetached, true);
      assert.equal(warnStatus.infiniteScroll?.detected, true);
      assert.equal(uploadCalls, 0);
      assert.ok(h1.events.includes("restore:0,250"));
      assert.ok(h1.events.includes("Emulation.clearDeviceMetricsOverride"));
      assert.equal(h1.events[h1.events.length - 1], "detach");

      // Step B: User chooses capped export (10 pages)
      const h2 = makeHarness();
      const cappedStatus = await runPushPipeline({
        tabId: 11,
        pageUrl: "https://feed.example.com/timeline",
        filename: "Timeline Feed",
        folder: "/Feeds",
        settings,
        captureOptions: { maxPages: 10, ignoreInfiniteScrollWarning: true },
        debuggerAdapter: h2.debuggerAdapter,
        scriptAdapter: h2.scriptAdapter,
        fetchImpl: countingFetch,
        publishStatus: async () => {},
        persistSettings: async (p) => ({ ...settings, ...p }),
      });
      assert.equal(cappedStatus.phase, "uploaded");
      assert.equal(cappedStatus.cappedAtPages, 10);
      assert.equal(cappedStatus.paperFormat, "remarkable-paper-pro");
      assert.equal(h2.getLastPrintParams()?.pageRanges, "1-10");
      assert.ok(h2.events.includes("restore:0,250"));
      assert.equal(h2.events[h2.events.length - 1], "detach");

      // Step C: User chooses "Capture without limit"
      const h3 = makeHarness();
      const unlimitedStatus = await runPushPipeline({
        tabId: 11,
        pageUrl: "https://feed.example.com/timeline",
        filename: "Timeline Feed Unlimited",
        folder: "/Feeds",
        settings,
        captureOptions: { maxPages: null, ignoreInfiniteScrollWarning: true },
        debuggerAdapter: h3.debuggerAdapter,
        scriptAdapter: h3.scriptAdapter,
        fetchImpl: countingFetch,
        publishStatus: async () => {},
        persistSettings: async (p) => ({ ...settings, ...p }),
      });
      assert.equal(unlimitedStatus.phase, "uploaded");
      assert.equal(unlimitedStatus.cappedAtPages, null);
      assert.equal(h3.getLastPrintParams()?.pageRanges, "");
      assert.equal(h3.events[h3.events.length - 1], "detach");
    }
  );
});


