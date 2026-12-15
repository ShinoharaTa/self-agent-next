// 仮の Web の静的ファイル（docs/design/m1-core.md §4.2 A25）。TCP だけ・段 1。中身は #25 が web/ に置く。
// 出すのは web/ の直下の決まった形の名前だけ（下の階層・.. ・隠しファイルは出さない）。
import { readFileSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const WEB_DIR = fileURLToPath(new URL("../../web/", import.meta.url));
export const CSP = "default-src 'self'; frame-ancestors 'none'";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
};
const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)+$/;

// path は "/" か "/assets/<名前>"。出せなければ null（404）。
export function readStatic(webDir: string, path: string): { data: Buffer; type: string } | null {
  const name = path === "/" ? "index.html" : path.startsWith("/assets/") ? path.slice("/assets/".length) : null;
  if (name === null || !NAME.test(name)) return null;
  const type = TYPES[extname(name).toLowerCase()];
  if (!type) return null;
  const file = join(webDir, name);
  try {
    if (!statSync(file).isFile()) return null;
    return { data: readFileSync(file), type };
  } catch {
    return null;
  }
}
