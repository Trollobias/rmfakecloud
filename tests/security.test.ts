import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createApp } from "../server";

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

function extractAuthCookie(res: Response): string {
  const raw = res.headers.get("set-cookie") || "";
  const match = raw.match(/\.Authrmfakecloud=([^;]+)/);
  assert.ok(match, "expected .Authrmfakecloud cookie to be set");
  return `.Authrmfakecloud=${match[1]}`;
}

test("production startup fails closed when JWT_SECRET_KEY is missing or weak", () => {
  const prevEnv = process.env.NODE_ENV;
  const prevSecret = process.env.JWT_SECRET_KEY;
  try {
    process.env.NODE_ENV = "production";
    process.env.JWT_SECRET_KEY = "too-short";
    assert.throws(() => createApp({ seedEnvAdmin: null }), /JWT_SECRET_KEY/);

    process.env.JWT_SECRET_KEY = "a".repeat(32);
    const created = createApp({ seedEnvAdmin: null });
    assert.ok(created.app);
  } finally {
    process.env.NODE_ENV = prevEnv;
    if (prevSecret === undefined) delete process.env.JWT_SECRET_KEY;
    else process.env.JWT_SECRET_KEY = prevSecret;
  }
});

test("first-run setup, fail-closed login, registration limits, and rate limiting", async () => {
  await withServer(
    {
      jwtSecret: "test-secret-key-with-more-than-32-chars!!",
      seedEnvAdmin: null,
      openRegistration: false,
      rateLimitMax: 4,
    },
    async (baseUrl) => {
      // Check setup open
      const setupStatusRes = await fetch(`${baseUrl}/ui/api/setup`);
      assert.equal(setupStatusRes.status, 200);
      assert.deepEqual(await setupStatusRes.json(), {
        needsSetup: true,
        registrationOpen: false,
      });

      // Login must fail closed before setup (never auto-create admin)
      const preLoginRes = await fetch(`${baseUrl}/ui/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "admin", password: "AdminPass!1234" }),
      });
      assert.equal(preLoginRes.status, 401);

      // Setup rejects weak password
      const weakSetupRes = await fetch(`${baseUrl}/ui/api/setup`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "admin", password: "short" }),
      });
      assert.equal(weakSetupRes.status, 400);

      // Setup succeeds once
      const setupRes = await fetch(`${baseUrl}/ui/api/setup`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "admin", password: "AdminPass!1234" }),
      });
      assert.equal(setupRes.status, 201);
      const adminToken = await setupRes.text();
      assert.ok(adminToken.split(".").length === 3);
      extractAuthCookie(setupRes);

      // Second setup attempt locks permanently
      const setupAgainRes = await fetch(`${baseUrl}/ui/api/setup`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "attacker", password: "AttackerPass!123" }),
      });
      assert.equal(setupAgainRes.status, 403);

      // Closed registration blocks sign-ups
      const regClosedRes = await fetch(`${baseUrl}/ui/api/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "bob", password: "BobPassword!123" }),
      });
      assert.equal(regClosedRes.status, 403);

      // Login rate limit triggers after configured threshold
      for (let i = 0; i < 3; i++) {
        const failRes = await fetch(`${baseUrl}/ui/api/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: "admin", password: "wrong-password" }),
        });
        assert.equal(failRes.status, 401);
      }
      const limitedRes = await fetch(`${baseUrl}/ui/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "admin", password: "wrong-password" }),
      });
      assert.equal(limitedRes.status, 429);
      assert.ok(limitedRes.headers.get("retry-after"));
    }
  );

  // Open registration never grants Admin role, enforces 15-char passwords, handles duplicates, and issues session
  await withServer(
    {
      jwtSecret: "test-secret-key-with-more-than-32-chars!!",
      seedEnvAdmin: { user: "admin", pass: "AdminPass!1234" },
      openRegistration: true,
      rateLimitMax: 10,
    },
    async (baseUrl) => {
      const setupOpen = await fetch(`${baseUrl}/ui/api/setup`);
      assert.deepEqual(await setupOpen.json(), {
        needsSetup: false,
        registrationOpen: true,
      });

      // Reject passwords shorter than 15 characters
      const shortPassRes = await fetch(`${baseUrl}/ui/api/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: "shortpass",
          password: "Fourteen12345!",
        }),
      });
      assert.equal(shortPassRes.status, 400);

      // Reject malformed optional email
      const badEmailRes = await fetch(`${baseUrl}/ui/api/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: "bademail",
          email: "not-an-email",
          password: "LongEnoughPass!15",
        }),
      });
      assert.equal(badEmailRes.status, 400);

      // Valid registration ignores privilege escalation fields and returns 201 + cookie + token
      const regRes = await fetch(`${baseUrl}/ui/api/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: "member1",
          email: "member1@example.com",
          password: "MemberPass!1234",
          isAdmin: true,
          Roles: ["Admin"],
        }),
      });
      assert.equal(regRes.status, 201);
      extractAuthCookie(regRes);
      const user = await regRes.json();
      assert.equal(user.isAdmin, false);
      assert.equal(user.userid, "member1");
      assert.equal(user.email, "member1@example.com");
      assert.ok(typeof user.token === "string" && user.token.split(".").length === 3);

      // Returned token works on authenticated endpoint
      const meRes = await fetch(`${baseUrl}/ui/api/me`, {
        headers: { Authorization: `Bearer ${user.token}` },
      });
      assert.equal(meRes.status, 200);
      const me = await meRes.json();
      assert.equal(me.UserID, "member1");
      assert.deepEqual(me.Roles, ["User"]);

      // Duplicate username (case-insensitive) returns 409
      const dupUserRes = await fetch(`${baseUrl}/ui/api/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: "MEMBER1",
          password: "AnotherStrongPass!15",
        }),
      });
      assert.equal(dupUserRes.status, 409);

      // Duplicate email (case-insensitive) returns 409
      const dupEmailRes = await fetch(`${baseUrl}/ui/api/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: "member2",
          email: "MEMBER1@example.com",
          password: "AnotherStrongPass!15",
        }),
      });
      assert.equal(dupEmailRes.status, 409);
    }
  );

  // Registration honors ALLOW_REGISTRATION env var and enforces rate limits
  const prevAllowReg = process.env.ALLOW_REGISTRATION;
  try {
    process.env.ALLOW_REGISTRATION = "true";
    await withServer(
      {
        jwtSecret: "test-secret-key-with-more-than-32-chars!!",
        seedEnvAdmin: { user: "admin", pass: "AdminPass!1234" },
        rateLimitMax: 2,
      },
      async (baseUrl) => {
        const setupEnv = await fetch(`${baseUrl}/ui/api/setup`);
        assert.deepEqual(await setupEnv.json(), {
          needsSetup: false,
          registrationOpen: true,
        });

        const r1 = await fetch(`${baseUrl}/ui/api/register`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ username: "rluser1", password: "ValidPassword!15" }),
        });
        assert.equal(r1.status, 201);

        const r2 = await fetch(`${baseUrl}/ui/api/register`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ username: "rluser2", password: "ValidPassword!15" }),
        });
        assert.equal(r2.status, 201);

        const r3 = await fetch(`${baseUrl}/ui/api/register`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ username: "rluser3", password: "ValidPassword!15" }),
        });
        assert.equal(r3.status, 429);
        assert.ok(r3.headers.get("retry-after"));
      }
    );
  } finally {
    if (prevAllowReg === undefined) delete process.env.ALLOW_REGISTRATION;
    else process.env.ALLOW_REGISTRATION = prevAllowReg;
  }
});

test("deny-by-default auth, RBAC, cross-user isolation, and account deletion invalidation", async () => {
  await withServer(
    {
      jwtSecret: "test-secret-key-with-more-than-32-chars!!",
      seedEnvAdmin: { user: "admin", pass: "AdminPass!1234" },
      openRegistration: true,
    },
    async (baseUrl, state) => {
      // Unauthenticated checks
      for (const ep of [
        "/ui/api/documents",
        "/ui/api/integrations",
        "/ui/api/users",
        "/ui/api/screenshare/room",
        "/ui/api/newcode",
      ]) {
        const r = await fetch(`${baseUrl}${ep}`);
        assert.equal(r.status, 401, `expected 401 for unauthenticated GET ${ep}`);
      }

      // Sign in as admin
      const adminLogin = await fetch(`${baseUrl}/ui/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "admin", password: "AdminPass!1234" }),
      });
      const adminToken = await adminLogin.text();

      // Admin creates alice and bob
      for (const uid of ["alice", "bob"]) {
        const res = await fetch(`${baseUrl}/ui/api/users`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${adminToken}`,
          },
          body: JSON.stringify({
            userid: uid,
            email: `${uid}@example.com`,
            newPassword: "StrongPassword!123",
          }),
        });
        assert.equal(res.status, 201);
      }

      const aliceLogin = await fetch(`${baseUrl}/ui/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "alice", password: "StrongPassword!123" }),
      });
      const aliceToken = await aliceLogin.text();

      const bobLogin = await fetch(`${baseUrl}/ui/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "bob", password: "StrongPassword!123" }),
      });
      const bobToken = await bobLogin.text();

      // Non-admin cannot access admin user list or creation
      const nonAdminUsers = await fetch(`${baseUrl}/ui/api/users`, {
        headers: { Authorization: `Bearer ${aliceToken}` },
      });
      assert.equal(nonAdminUsers.status, 403);

      // Alice creates folder & uploads a PDF & creates an integration
      const folderRes = await fetch(`${baseUrl}/ui/api/folders`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${aliceToken}`,
        },
        body: JSON.stringify({ name: "AlicePrivate" }),
      });
      assert.equal(folderRes.status, 200);
      const aliceFolder = await folderRes.json();

      const form = new FormData();
      form.append("parent", aliceFolder.id);
      form.append(
        "file",
        new Blob(["%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n"], { type: "application/pdf" }),
        "secret-notes.pdf"
      );
      const upRes = await fetch(`${baseUrl}/ui/api/documents/upload`, {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}` },
        body: form,
      });
      assert.equal(upRes.status, 200);
      const [uploadedDoc] = await upRes.json();

      const intRes = await fetch(`${baseUrl}/ui/api/integrations`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${aliceToken}`,
        },
        body: JSON.stringify({
          name: "AliceWebDAV",
          provider: "webdav",
          address: "https://dav.example.com/alice",
          username: "alice",
          password: "SecretDavPassword!",
        }),
      });
      assert.equal(intRes.status, 200);
      const aliceInt = await intRes.json();

      // Bob cannot read, rename, download, or delete Alice's document
      const bobDownload = await fetch(`${baseUrl}/ui/api/documents/${uploadedDoc.id}`, {
        headers: { Authorization: `Bearer ${bobToken}` },
      });
      assert.equal(bobDownload.status, 404);

      const bobMove = await fetch(`${baseUrl}/ui/api/documents`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${bobToken}`,
        },
        body: JSON.stringify({ documentId: uploadedDoc.id, name: "Stolen" }),
      });
      assert.equal(bobMove.status, 404);

      const bobDeleteDoc = await fetch(`${baseUrl}/ui/api/documents/${uploadedDoc.id}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${bobToken}` },
      });
      assert.equal(bobDeleteDoc.status, 404);

      // Bob cannot read or delete Alice's integration
      const bobIntGet = await fetch(`${baseUrl}/ui/api/integrations/${aliceInt.ID}`, {
        headers: { Authorization: `Bearer ${bobToken}` },
      });
      assert.equal(bobIntGet.status, 404);

      const bobIntDel = await fetch(`${baseUrl}/ui/api/integrations/${aliceInt.ID}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${bobToken}` },
      });
      assert.equal(bobIntDel.status, 404);

      // Admin deletes Bob: Bob's active JWT must immediately stop working and docs cleaned up
      const bobDocCountBefore = Array.from(state.docs.values()).filter((d) => d.userId === "bob").length;
      assert.ok(bobDocCountBefore > 0);

      const delBob = await fetch(`${baseUrl}/ui/api/users/bob`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      assert.equal(delBob.status, 202);

      const bobAfterDelete = await fetch(`${baseUrl}/ui/api/documents`, {
        headers: { Authorization: `Bearer ${bobToken}` },
      });
      assert.equal(bobAfterDelete.status, 401);

      const bobDocCountAfter = Array.from(state.docs.values()).filter((d) => d.userId === "bob").length;
      assert.equal(bobDocCountAfter, 0);
    }
  );
});

test("CORS allowlist, CSRF guard on cookie mutations, and Chrome extension origin support", async () => {
  await withServer(
    {
      jwtSecret: "test-secret-key-with-more-than-32-chars!!",
      seedEnvAdmin: { user: "admin", pass: "AdminPass!1234" },
      allowedExtensionIds: ["abcdefghijklmnopabcdefghijklmnop"],
    },
    async (baseUrl) => {
      const loginRes = await fetch(`${baseUrl}/ui/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "admin", password: "AdminPass!1234" }),
      });
      const cookie = extractAuthCookie(loginRes);

      // Disallowed cross-origin preflight
      const badPreflight = await fetch(`${baseUrl}/ui/api/folders`, {
        method: "OPTIONS",
        headers: { Origin: "https://evil.example" },
      });
      assert.equal(badPreflight.status, 403);
      assert.equal(badPreflight.headers.get("access-control-allow-origin"), null);

      // Disallowed cross-origin cookie-only POST without X-Requested-With
      const csrfAttempt = await fetch(`${baseUrl}/ui/api/folders`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: cookie,
          Origin: "https://evil.example",
        },
        body: JSON.stringify({ name: "InjectedFolder" }),
      });
      assert.equal(csrfAttempt.status, 403);

      // Allowed extension origin succeeds CORS preflight
      const extOrigin = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
      const extPreflight = await fetch(`${baseUrl}/ui/api/documents/upload`, {
        method: "OPTIONS",
        headers: { Origin: extOrigin },
      });
      assert.equal(extPreflight.status, 204);
      assert.equal(extPreflight.headers.get("access-control-allow-origin"), extOrigin);
    }
  );
});

test("path traversal, upload magic-byte checks, download attachment headers, and folder cycle guard", async () => {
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

      // Path traversal folder names rejected
      for (const badName of ["../etc", "sub\\dir", "bad\x00name", ".."]) {
        const res = await fetch(`${baseUrl}/ui/api/folders`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ name: badName }),
        });
        assert.equal(res.status, 400, `expected 400 for folder name ${JSON.stringify(badName)}`);
      }

      // Path traversal in upload parent rejected
      const travForm = new FormData();
      travForm.append("parent", "../../etc");
      travForm.append(
        "file",
        new Blob(["%PDF-1.4\n%%EOF"], { type: "application/pdf" }),
        "note.pdf"
      );
      const travUp = await fetch(`${baseUrl}/ui/api/documents/upload`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: travForm,
      });
      assert.equal(travUp.status, 400);

      // Spoofed PDF content (HTML disguised as .pdf) rejected
      const spoofForm = new FormData();
      spoofForm.append("parent", "");
      spoofForm.append(
        "file",
        new Blob(["<html><script>alert(1)</script></html>"], { type: "application/pdf" }),
        "spoof.pdf"
      );
      const spoofUp = await fetch(`${baseUrl}/ui/api/documents/upload`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: spoofForm,
      });
      assert.equal(spoofUp.status, 400);

      // Valid PDF upload succeeds and serves Content-Disposition: attachment + nosniff
      const validForm = new FormData();
      validForm.append("parent", "");
      validForm.append(
        "file",
        new Blob(["%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF"], { type: "application/pdf" }),
        "valid-report.pdf"
      );
      const validUp = await fetch(`${baseUrl}/ui/api/documents/upload`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: validForm,
      });
      assert.equal(validUp.status, 200);
      const [doc] = await validUp.json();

      const dlRes = await fetch(`${baseUrl}/ui/api/documents/${doc.id}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(dlRes.status, 200);
      assert.match(dlRes.headers.get("content-disposition") || "", /^attachment; filename="valid-report\.pdf"/);
      assert.equal(dlRes.headers.get("x-content-type-options"), "nosniff");

      // Folder cycle check: create parent -> child, attempt moving parent into child
      const f1Res = await fetch(`${baseUrl}/ui/api/folders`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ name: "ParentFolder" }),
      });
      const f1 = await f1Res.json();

      const f2Res = await fetch(`${baseUrl}/ui/api/folders`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ name: "ChildFolder", parentId: f1.id }),
      });
      const f2 = await f2Res.json();

      const cycleRes = await fetch(`${baseUrl}/ui/api/documents`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ documentId: f1.id, parentId: f2.id }),
      });
      assert.equal(cycleRes.status, 400);
    }
  );
});

test("SSRF blocks private/loopback/metadata hosts and redacts integration secrets", async () => {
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

      // localfs blocked
      const localfsRes = await fetch(`${baseUrl}/ui/api/integrations`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ name: "Disk", provider: "localfs", path: "/etc" }),
      });
      assert.equal(localfsRes.status, 403);

      // SSRF blocked targets
      const ssrfUrls = [
        "http://127.0.0.1:3000/ui/api/users",
        "http://localhost:8080/hook",
        "http://169.254.169.254/latest/meta-data/",
        "http://10.0.0.5/internal",
        "http://172.16.0.10/dav",
        "http://192.168.1.1/dav",
        "http://[::1]/hook",
        "javascript:alert(1)",
      ];
      for (const badUrl of ssrfUrls) {
        const res = await fetch(`${baseUrl}/ui/api/integrations`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify({
            name: "SSRFTest",
            provider: "webhook",
            endpoint: badUrl,
          }),
        });
        assert.equal(res.status, 400, `expected 400 SSRF block for ${badUrl}`);
      }

      // Valid integration stores secret server-side without returning it
      const createRes = await fetch(`${baseUrl}/ui/api/integrations`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          name: "ExternalDAV",
          provider: "webdav",
          address: "https://dav.example.com/library",
          username: "syncuser",
          password: "TopSecretPassword!9",
        }),
      });
      assert.equal(createRes.status, 200);
      const created = await createRes.json();
      assert.equal(created.Password, undefined);
      assert.equal(created.hasPassword, true);

      const listRes = await fetch(`${baseUrl}/ui/api/integrations`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const list = await listRes.json();
      assert.equal(list[0].Password, undefined);
      assert.equal(list[0].hasPassword, true);

      // Updating name with blank password keeps saved secret intact
      const updateRes = await fetch(`${baseUrl}/ui/api/integrations/${created.ID}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          name: "RenamedDAV",
          provider: "webdav",
          address: "https://dav.example.com/library",
          username: "syncuser",
          password: "",
        }),
      });
      assert.equal(updateRes.status, 200);
      const updated = await updateRes.json();
      assert.equal(updated.Name, "RenamedDAV");
      assert.equal(updated.hasPassword, true);
      assert.equal(updated.Password, undefined);
    }
  );
});

test("pairing codes are single-use, security headers are applied, and malformed JSON fails safely", async () => {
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

      // Security headers & no-store check
      const meRes = await fetch(`${baseUrl}/ui/api/me`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(meRes.status, 200);
      const csp = meRes.headers.get("content-security-policy-report-only") || "";
      assert.match(csp, /script-src 'self'/);
      assert.match(csp, /object-src 'none'/);
      assert.equal(meRes.headers.get("x-content-type-options"), "nosniff");
      assert.equal(meRes.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
      assert.match(meRes.headers.get("cache-control") || "", /no-store/);

      // Malformed pairing code rejected
      const badCode = await fetch(`${baseUrl}/token/json/2/device/new`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: "invalid!" }),
      });
      assert.equal(badCode.status, 400);

      // Generate valid pairing code, redeem once, then verify replay fails
      const codeRes = await fetch(`${baseUrl}/ui/api/newcode`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const code = await codeRes.json();
      assert.match(code, /^[a-z]{8}$/);

      const redeem1 = await fetch(`${baseUrl}/token/json/2/device/new`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, deviceDesc: "rm2" }),
      });
      assert.equal(redeem1.status, 200);
      const devJwt = await redeem1.text();
      assert.equal(devJwt.split(".").length, 3);

      const redeem2 = await fetch(`${baseUrl}/token/json/2/device/new`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, deviceDesc: "rm2" }),
      });
      assert.equal(redeem2.status, 400);

      // Malformed JSON error handler does not leak stack traces
      const badJsonRes = await fetch(`${baseUrl}/ui/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{not-valid-json",
      });
      assert.equal(badJsonRes.status, 400);
      const badJsonBody = await badJsonRes.json();
      assert.equal(badJsonBody.error, "Malformed JSON request");
      assert.equal(JSON.stringify(badJsonBody).includes("SyntaxError"), false);
    }
  );
});

test("tablet pairing handshake matches upstream ddvk/rmfakecloud claims, discovery, sync v3/v4, and unpair revocation", async () => {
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
      const adminToken = await loginRes.text();

      // 1. Generate 8-letter code (a-z) and submit formatted (uppercase + hyphen) via text/plain
      const codeRes = await fetch(`${baseUrl}/ui/api/newcode`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      const code = (await codeRes.json()) as string;
      assert.match(code, /^[a-z]{8}$/);
      const formattedCode = `${code.slice(0, 4).toUpperCase()}-${code.slice(4).toUpperCase()}`;

      const devRes = await fetch(`${baseUrl}/token/json/2/device/new`, {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: JSON.stringify({
          code: formattedCode,
          deviceDesc: "reMarkable Paper Pro",
          deviceID: "rm-pair-test-01",
        }),
      });
      assert.equal(devRes.status, 200);
      const deviceJwt = await devRes.text();
      assert.equal(deviceJwt.split(".").length, 3);

      // Verify exact upstream DeviceClaims structure (kid=1, auth0-userid, device-desc, device-id, aud=api, no exp)
      const devHeader = JSON.parse(
        Buffer.from(deviceJwt.split(".")[0], "base64url").toString("utf8")
      ) as { kid?: string; alg?: string };
      assert.equal(devHeader.alg, "HS256");
      assert.equal(devHeader.kid, "1");
      const devPayload = JSON.parse(
        Buffer.from(deviceJwt.split(".")[1], "base64url").toString("utf8")
      ) as Record<string, unknown>;
      assert.equal(devPayload["auth0-userid"], "admin");
      assert.equal(devPayload["device-desc"], "reMarkable Paper Pro");
      assert.equal(devPayload["device-id"], "rm-pair-test-01");
      assert.equal(devPayload.aud, "api");
      assert.equal(devPayload.exp, undefined);

      // Device status endpoint confirms active pairing (200)
      const statusPairedRes = await fetch(`${baseUrl}/token/json/2/device/status`, {
        headers: { Authorization: `Bearer ${deviceJwt}` },
      });
      assert.equal(statusPairedRes.status, 200);
      assert.equal(((await statusPairedRes.json()) as { paired: boolean }).paired, true);

      // 2. Raw device token must be blocked from accessing UI or sync endpoints directly
      const rawUiBlocked = await fetch(`${baseUrl}/ui/api/documents`, {
        headers: { Authorization: `Bearer ${deviceJwt}` },
      });
      assert.equal(rawUiBlocked.status, 401);

      const rawSyncBlocked = await fetch(`${baseUrl}/sync/v3/root`, {
        headers: { Authorization: `Bearer ${deviceJwt}` },
      });
      assert.equal(rawSyncBlocked.status, 401);

      // 3. Exchange device token for upstream-compatible UserClaims via /token/json/2/user/new
      const userTokRes = await fetch(`${baseUrl}/token/json/2/user/new`, {
        method: "POST",
        headers: { Authorization: `Bearer ${deviceJwt}` },
      });
      assert.equal(userTokRes.status, 200);
      const tabletUserJwt = await userTokRes.text();
      assert.equal(tabletUserJwt.split(".").length, 3);
      const userHeader = JSON.parse(
        Buffer.from(tabletUserJwt.split(".")[0], "base64url").toString("utf8")
      ) as { kid?: string };
      assert.equal(userHeader.kid, "1");
      const userPayload = JSON.parse(
        Buffer.from(tabletUserJwt.split(".")[1], "base64url").toString("utf8")
      ) as Record<string, any>;
      assert.equal(userPayload.iss, "rM WebApp");
      assert.equal(userPayload.version, 10);
      assert.equal(userPayload.level, "connect");
      assert.equal(userPayload.tectonic, "eu");
      assert.equal(userPayload["device-id"], "rm-pair-test-01");
      assert.equal(userPayload["device-desc"], "reMarkable Paper Pro");
      assert.equal(userPayload["auth0-profile"]?.UserID, "admin");
      assert.equal(userPayload["auth0-profile"]?.EmailVerified, true);
      assert.match(String(userPayload.scopes || ""), /sync:tortoise/);
      assert.ok(userPayload.jti);
      assert.ok(typeof userPayload.nbf === "number");

      // 4. Discovery & wildcard service host endpoints match upstream lowercase/PascalCase schemas
      const discoveryRes = await fetch(`${baseUrl}/discovery/v1/endpoints`);
      assert.equal(discoveryRes.status, 200);
      const discovery = (await discoveryRes.json()) as {
        notifications: string;
        webapp: string;
      };
      assert.ok(discovery.notifications);
      assert.ok(discovery.webapp);

      const serviceRes = await fetch(`${baseUrl}/service/json/1/document-storage`);
      assert.equal(serviceRes.status, 200);
      const serviceBody = (await serviceRes.json()) as { Status: string; Host: string };
      assert.equal(serviceBody.Status, "OK");
      assert.ok(serviceBody.Host);

      const blobSvcRes = await fetch(`${baseUrl}/service/json/1/blob-storage`);
      assert.equal(blobSvcRes.status, 200);
      const blobSvcBody = (await blobSvcRes.json()) as { Status: string; Host: string };
      assert.equal(blobSvcBody.Status, "OK");
      assert.ok(blobSvcBody.Host.startsWith("https://"));

      const analyticsRes = await fetch(`${baseUrl}/analytics/v2/events`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ event: "pair" }),
      });
      assert.equal(analyticsRes.status, 201);

      // 5. Tablet user token reads Sync v3/v4 root (with CRC32C header on v4), root hash blob, integrations & docs
      const syncV3Res = await fetch(`${baseUrl}/sync/v3/root`, {
        headers: { Authorization: `Bearer ${tabletUserJwt}` },
      });
      assert.equal(syncV3Res.status, 200);
      const syncV3 = (await syncV3Res.json()) as { hash: string; generation: number };
      assert.match(syncV3.hash, /^[a-f0-9]{64}$/);
      assert.equal(syncV3.generation, 1);

      const syncV4Res = await fetch(`${baseUrl}/sync/v4/root`, {
        headers: { Authorization: `Bearer ${tabletUserJwt}` },
      });
      assert.equal(syncV4Res.status, 200);
      assert.match(syncV4Res.headers.get("x-goog-hash") || "", /^crc32c=[A-Za-z0-9+/=]+$/);
      const syncV4 = (await syncV4Res.json()) as {
        hash: string;
        generation: number;
        schemaVersion: number;
      };
      assert.equal(syncV4.hash, syncV3.hash);
      assert.equal(syncV4.schemaVersion, 3);

      const rootBlobRes = await fetch(`${baseUrl}/sync/v3/files/${syncV3.hash}`, {
        headers: { Authorization: `Bearer ${tabletUserJwt}` },
      });
      assert.equal(rootBlobRes.status, 200);
      assert.match(rootBlobRes.headers.get("x-goog-hash") || "", /^crc32c=[A-Za-z0-9+/=]+$/);
      const rootIndexText = await rootBlobRes.text();
      assert.ok(rootIndexText.startsWith("3\n"));

      const intgRes = await fetch(`${baseUrl}/integrations/v2/instances`, {
        headers: { Authorization: `Bearer ${tabletUserJwt}` },
      });
      assert.equal(intgRes.status, 200);
      assert.deepEqual(await intgRes.json(), { integrations: [] });

      const docsRes = await fetch(`${baseUrl}/document-storage/json/2/docs`, {
        headers: { Authorization: `Bearer ${tabletUserJwt}` },
      });
      assert.equal(docsRes.status, 200);
      assert.ok(Array.isArray(await docsRes.json()));

      // 6. Explicit tablet unpair via /token/json/2/device/delete returns 204 and revokes access + HTTP 410 on device/status
      const delDevRes = await fetch(`${baseUrl}/token/json/2/device/delete`, {
        method: "POST",
        headers: { Authorization: `Bearer ${deviceJwt}` },
      });
      assert.equal(delDevRes.status, 204);

      const statusUnpairedRes = await fetch(`${baseUrl}/token/json/2/device/status`, {
        headers: { Authorization: `Bearer ${deviceJwt}` },
      });
      assert.equal(statusUnpairedRes.status, 410);
      assert.equal(((await statusUnpairedRes.json()) as { paired: boolean }).paired, false);

      const revokedSyncRes = await fetch(`${baseUrl}/sync/v3/root`, {
        headers: { Authorization: `Bearer ${tabletUserJwt}` },
      });
      assert.equal(revokedSyncRes.status, 401);

      const revokedRefreshRes = await fetch(`${baseUrl}/token/json/2/user/refresh`, {
        method: "POST",
        headers: { Authorization: `Bearer ${deviceJwt}` },
      });
      assert.equal(revokedRefreshRes.status, 401);
    }
  );
});

