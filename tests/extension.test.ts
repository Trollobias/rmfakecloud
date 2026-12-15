import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createApp } from "../server";
import {
  buildAuthHeaders,
  createSamplePdfBytes,
  mapHttpErrorToDiagnostic,
  mapTransportErrorToDiagnostic,
  RmfakecloudUploadError,
  testRmfakecloudConnection,
  uploadPdfToRmfakecloud,
} from "../ui/src/extension/pipeline";
import {
  captureTabPdf,
  runPushPipeline,
  type DebuggerAdapter,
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
