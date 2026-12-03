// A LOCAL, test-only stand-in for the shared sign-in (WorkOS AuthKit), so the
// isolated rehearsal can run Supabase Auth's REAL custom OIDC flow end to end:
//
//   app ─signInWithOAuth─▶ GoTrue /authorize ─▶ THIS /authorize ─▶ GoTrue /callback
//   GoTrue ─code─▶ THIS /token (id_token RS256, JWKS-verified by GoTrue) ─▶ app /auth/callback (PKCE)
//
// It speaks just enough OpenID Connect for GoTrue: discovery, authorize (code
// flow with PKCE pass-through), token, userinfo, JWKS. It serves HTTPS with a
// throwaway CA generated per run, because GoTrue refuses non-HTTPS issuers;
// only the local GoTrue container and the test browser are told to trust it.
// Identities are fixtures chosen by the test (`next`), shaped like WorkOS users
// (sub "user_…"). It holds no real account, key or secret, and listens only
// for the duration of a test. NOT a WorkOS replacement and never deployed.

import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, createSign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";

const b64url = (buf) => Buffer.from(buf).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");

/** A throwaway CA and a server certificate for `ip` (valid one day). */
export function makeCertificates(ip) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wtf-mock-idp-"));
  const run = (args) => execFileSync("openssl", args, { cwd: dir, stdio: "ignore" });
  try {
    run(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=WTF fixture CA (local test only)", "-keyout", "ca.key", "-out", "ca.pem"]);
    run(["req", "-newkey", "rsa:2048", "-nodes", "-subj", `/CN=${ip}`, "-keyout", "server.key", "-out", "server.csr"]);
    writeFileSync(path.join(dir, "ext.cnf"), `subjectAltName=IP:${ip},IP:127.0.0.1\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n`);
    run(["x509", "-req", "-in", "server.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-days", "1", "-extfile", "ext.cnf", "-out", "server.pem"]);
    return { ca: readFileSync(path.join(dir, "ca.pem"), "utf8"), key: readFileSync(path.join(dir, "server.key"), "utf8"), cert: readFileSync(path.join(dir, "server.pem"), "utf8") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function startMockIdp({ ip, port = 0, clientId, clientSecret }) {
  const certs = makeCertificates(ip);
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const kid = b64url(randomBytes(8));
  const jwk = { ...publicKey.export({ format: "jwk" }), kid, use: "sig", alg: "RS256" };
  const codes = new Map();
  const tokens = new Map();
  const log = [];
  let next = null;
  let issuer = null;
  const redirectUris = new Set();

  const sign = (claims) => {
    const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid }));
    const body = b64url(JSON.stringify(claims));
    const s = createSign("RSA-SHA256");
    s.update(`${head}.${body}`);
    return `${head}.${body}.${b64url(s.sign(privateKey))}`;
  };
  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers });
    res.end(typeof body === "string" ? body : JSON.stringify(body));
  };
  const readBody = (req) => new Promise((resolve) => { let b = ""; req.on("data", (c) => { b += c; }); req.on("end", () => resolve(b)); });

  const server = https.createServer({ key: certs.key, cert: certs.cert }, async (req, res) => {
    const url = new URL(req.url, issuer);
    log.push({ method: req.method, path: url.pathname });
    try {
      if (url.pathname === "/.well-known/openid-configuration") {
        return send(res, 200, {
          issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, userinfo_endpoint: `${issuer}/userinfo`, jwks_uri: `${issuer}/jwks`,
          response_types_supported: ["code"], subject_types_supported: ["public"], id_token_signing_alg_values_supported: ["RS256"],
          scopes_supported: ["openid", "email", "profile"], token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"],
          code_challenge_methods_supported: ["S256"], claims_supported: ["sub", "email", "email_verified"],
        }, { "Access-Control-Allow-Origin": "*" });
      }
      if (url.pathname === "/jwks") return send(res, 200, { keys: [jwk] });
      if (url.pathname === "/authorize") {
        const p = url.searchParams;
        if (p.get("client_id") !== clientId) return send(res, 400, { error: "unauthorized_client" });
        const redirect = p.get("redirect_uri");
        if (!redirectUris.has(redirect)) return send(res, 400, { error: "invalid_redirect_uri", redirect });
        if (!next) return send(res, 409, { error: "no fixture identity chosen" });
        const code = b64url(randomBytes(24));
        codes.set(code, { identity: next, nonce: p.get("nonce"), redirect, challenge: p.get("code_challenge"), method: p.get("code_challenge_method"), at: Date.now() });
        const to = new URL(redirect);
        to.searchParams.set("code", code);
        if (p.get("state")) to.searchParams.set("state", p.get("state"));
        res.writeHead(302, { Location: to.toString() });
        return res.end();
      }
      if (url.pathname === "/token" && req.method === "POST") {
        const form = new URLSearchParams(await readBody(req));
        let id = form.get("client_id"), secret = form.get("client_secret");
        const basic = /^Basic (.+)$/.exec(req.headers.authorization || "");
        if (basic) [id, secret] = Buffer.from(basic[1], "base64").toString().split(":").map(decodeURIComponent);
        if (id !== clientId || secret !== clientSecret) return send(res, 401, { error: "invalid_client" });
        const entry = codes.get(form.get("code"));
        codes.delete(form.get("code"));
        if (!entry || entry.redirect !== form.get("redirect_uri") || Date.now() - entry.at > 60000) return send(res, 400, { error: "invalid_grant" });
        if (entry.challenge) {
          const v = form.get("code_verifier") || "";
          const expect = entry.method === "S256" ? b64url(createHash("sha256").update(v).digest()) : v;
          if (expect !== entry.challenge) return send(res, 400, { error: "invalid_grant", reason: "pkce" });
        }
        const now = Math.floor(Date.now() / 1000);
        const claims = { iss: issuer, sub: entry.identity.sub, aud: clientId, iat: now, exp: now + 600, email: entry.identity.email, email_verified: true, ...(entry.nonce ? { nonce: entry.nonce } : {}) };
        const access = b64url(randomBytes(24));
        tokens.set(access, claims);
        return send(res, 200, { access_token: access, token_type: "Bearer", expires_in: 600, id_token: sign(claims), scope: "openid email profile" });
      }
      if (url.pathname === "/userinfo") {
        const claims = tokens.get((req.headers.authorization || "").replace(/^Bearer /, ""));
        if (!claims) return send(res, 401, { error: "invalid_token" });
        return send(res, 200, { sub: claims.sub, email: claims.email, email_verified: true });
      }
      return send(res, 404, { error: "not_found" });
    } catch (e) {
      return send(res, 500, { error: String(e.message) });
    }
  });
  await new Promise((resolve) => server.listen(port, "0.0.0.0", resolve));
  issuer = `https://${ip}:${server.address().port}`;
  return {
    issuer,
    ca: certs.ca,
    log,
    allowRedirect(uri) { redirectUris.add(uri); },
    /** The fixture identity the next /authorize hands out (a WorkOS-shaped user). */
    next(identity) { next = identity; },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** Make a local GoTrue container trust the throwaway CA (appended to its bundle), then restart it. */
export function trustInContainer(container, caPem) {
  const tmp = path.join(mkdtempSync(path.join(os.tmpdir(), "wtf-ca-")), "bundle.crt");
  const current = execFileSync("docker", ["exec", container, "cat", "/etc/ssl/certs/ca-certificates.crt"], { encoding: "utf8" });
  const marker = "# --- WTF fixture CA (local test only) ---";
  const cleaned = current.split(marker)[0].trimEnd();
  writeFileSync(tmp, `${cleaned}\n${marker}\n${caPem}`);
  execFileSync("docker", ["cp", tmp, `${container}:/etc/ssl/certs/ca-certificates.crt`]);
  execFileSync("docker", ["restart", container], { stdio: "ignore" });
  rmSync(path.dirname(tmp), { recursive: true, force: true });
}

/** The gateway address through which a container reaches this machine. */
export function containerGateway(container) {
  const nets = JSON.parse(execFileSync("docker", ["inspect", container, "--format", "{{json .NetworkSettings.Networks}}"], { encoding: "utf8" }));
  return Object.values(nets)[0].Gateway;
}

// GoTrue refuses issuers on private addresses (an SSRF guard that hosted
// projects keep, with WorkOS on the public internet). For the LOCAL stand-in
// only, a dedicated Docker network in a documentation range (TEST-NET-2,
// RFC 5737) gives the stand-in a non-private address that both the GoTrue
// container (through the network) and this machine (its gateway) reach.
// Reversible: removeIdpNetwork disconnects and deletes it.
export const IDP_NETWORK = "wtf-fixture-idp";
export const IDP_GATEWAY = "198.51.100.1";

export function ensureIdpNetwork(container) {
  const docker = (args) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const existing = docker(["network", "ls", "--filter", `name=^${IDP_NETWORK}$`, "--format", "{{.Name}}"]);
  if (!existing) docker(["network", "create", "--subnet", "198.51.100.0/24", "--gateway", IDP_GATEWAY, IDP_NETWORK]);
  const attached = docker(["inspect", container, "--format", "{{json .NetworkSettings.Networks}}"]);
  if (!JSON.parse(attached)[IDP_NETWORK]) docker(["network", "connect", IDP_NETWORK, container]);
  return IDP_GATEWAY;
}

export function removeIdpNetwork(container) {
  const run = (args) => { try { execFileSync("docker", args, { stdio: "ignore" }); } catch { /* already gone */ } };
  run(["network", "disconnect", IDP_NETWORK, container]);
  run(["network", "rm", IDP_NETWORK]);
}

/** Undo trustInContainer: the container's CA bundle without the fixture CA, then a restart. */
export function untrustInContainer(container) {
  const marker = "# --- WTF fixture CA (local test only) ---";
  const current = execFileSync("docker", ["exec", container, "cat", "/etc/ssl/certs/ca-certificates.crt"], { encoding: "utf8" });
  if (!current.includes(marker)) return false;
  const tmp = path.join(mkdtempSync(path.join(os.tmpdir(), "wtf-ca-")), "bundle.crt");
  writeFileSync(tmp, current.split(marker)[0].trimEnd() + "\n");
  execFileSync("docker", ["cp", tmp, `${container}:/etc/ssl/certs/ca-certificates.crt`]);
  execFileSync("docker", ["restart", container], { stdio: "ignore" });
  rmSync(path.dirname(tmp), { recursive: true, force: true });
  return true;
}
