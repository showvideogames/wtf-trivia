// A LOCAL stand-in for the Vercel deployment, used only by the release rehearsal:
// serves a built dist/ and applies vercel.json's rewrites exactly as written,
// with /api/* destinations served by the real api/ handlers. It lets the
// post-cutover smoke checks (release.mjs smoke) run against something shaped
// like the live site without ever contacting it. Never deployed.
import { readFileSync, existsSync, statSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".svg": "image/svg+xml", ".webp": "image/webp", ".json": "application/json", ".ico": "image/x-icon", ".woff2": "font/woff2", ".mp3": "audio/mpeg", ".jpg": "image/jpeg" };

/** vercel.json "source" → a matcher returning the param map, or null. */
export function compileSource(source) {
  const names = [];
  const re = new RegExp("^" + source.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/:(\w+)/g, (_, n) => { names.push(n); return "([^/]+)"; }) + "$");
  return (p) => { const m = re.exec(p); return m ? Object.fromEntries(names.map((n, i) => [n, decodeURIComponent(m[i + 1])])) : null; };
}

export async function startLocalSite({ dist, port, env }) {
  const vercel = JSON.parse(readFileSync(path.join(ROOT, "vercel.json"), "utf8"));
  const rewrites = vercel.rewrites.map((r) => ({ match: compileSource(r.source), destination: r.destination }));
  Object.assign(process.env, env); // the api/ handlers read their configuration from the environment, as on Vercel
  const handlers = { "/api/puzzle": (await import(path.join(ROOT, "api/puzzle.js"))).default, "/api/share": (await import(path.join(ROOT, "api/share.js"))).default };
  const serveFile = (res, file) => {
    res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream" });
    res.end(readFileSync(file));
  };
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host}`);
      const file = path.join(dist, decodeURIComponent(url.pathname));
      if (url.pathname === "/") return serveFile(res, path.join(dist, "index.html"));
      if (file.startsWith(dist) && existsSync(file) && statSync(file).isFile()) return serveFile(res, file);
      for (const r of rewrites) {
        const params = r.match(url.pathname);
        if (!params) continue;
        const dest = r.destination.replace(/:(\w+)/g, (_, n) => encodeURIComponent(params[n]));
        const target = new URL(dest, url);
        if (handlers[target.pathname]) {
          const query = Object.fromEntries(target.searchParams);
          return await handlers[target.pathname]({ url: `${target.pathname}${target.search}`, query, headers: req.headers, method: req.method }, res);
        }
        return serveFile(res, path.join(dist, target.pathname));
      }
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("not found");
    } catch (e) {
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end(String(e.message));
    }
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  return { origin: `http://127.0.0.1:${port}`, close: () => new Promise((resolve) => server.close(resolve)) };
}
