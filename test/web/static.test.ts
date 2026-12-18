// 仮の Web（web/。docs/design/m1-core.md §4.2 A25・§9 の #25）。実物の web/ を Server で配って、形と決まりを確かめる。
// 画面の操作（1 周）は ui-check の手順で手で確かめる（Playwright は依存に足さない）。
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { CSP, WEB_DIR } from "../../src/http/static.ts";
import { startApp, type App } from "../http/app.ts";

const FILES = readdirSync(WEB_DIR).sort();
const read = (name: string): string => readFileSync(join(WEB_DIR, name), "utf8");
const TYPES: Record<string, string> = { html: "text/html; charset=utf-8", js: "text/javascript; charset=utf-8", css: "text/css; charset=utf-8" };

let app: App;
before(async () => {
  app = await startApp({ turns: [[]] }, { boot: { webDir: WEB_DIR } });
});
after(async () => {
  await app.close();
});

test("web/ は index.html・app.js・app.css の 3 つ（§9）", () => {
  assert.deepEqual(FILES, ["app.css", "app.js", "index.html"]);
});

test("全部のファイルが 200 と正しい Content-Type・CSP で配られる", async () => {
  for (const name of FILES) {
    const path = name === "index.html" ? "/" : `/assets/${name}`;
    const r = await app.call("GET", path);
    assert.equal(r.status, 200, `${path}: ${r.status}`);
    assert.equal(r.headers["content-type"], TYPES[name.split(".").pop()!], path);
    assert.equal(r.headers["content-security-policy"], CSP, path);
    assert.equal(r.text, read(name), path);
  }
});

test("Tailscale のヘッダが無ければ画面も 403（段 1）", async () => {
  const r = await app.call("GET", "/", { owner: false });
  assert.equal(r.status, 403);
});

test("index.html: inline の script・style・on 属性が無く、読む物は配られる /assets/ だけ", () => {
  const html = read("index.html");
  assert.match(html, /<meta charset="utf-8">/);
  assert.match(html, /<meta name="viewport"[^>]*width=device-width/);
  for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)) {
    assert.match(m[1]!, /\bsrc="\/assets\/[^"]+"/, "script は src だけ");
    assert.equal(m[2]!.trim(), "", "script の中身は空");
  }
  assert.doesNotMatch(html, /<style\b/i);
  assert.doesNotMatch(html, /\sstyle\s*=/i);
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i);
  const refs = [...html.matchAll(/\b(?:src|href)="([^"]+)"/g)].map((m) => m[1]!).filter((u) => !u.startsWith("#"));
  assert.ok(refs.length >= 2);
  for (const u of refs) {
    assert.match(u, /^\/assets\/[^/]+$/, `外のファイルを読まない: ${u}`);
    assert.ok(FILES.includes(u.slice("/assets/".length)), `在るファイル: ${u}`);
  }
  assert.match(html, />仮</, "「仮」と出す（V3）");
});

test("外の CDN・フォント・画像を読まない", () => {
  for (const name of FILES) {
    const text = read(name);
    assert.doesNotMatch(text, /https?:\/\//, name);
    assert.doesNotMatch(text, /url\(/, name);
    assert.doesNotMatch(text, /@import/, name);
  }
});

test("app.js: 文字列を HTML として入れない・評価しない", () => {
  const js = read("app.js");
  for (const bad of [/\.innerHTML\b/, /\.outerHTML\b/, /insertAdjacentHTML/, /document\.write/, /\beval\(/, /new Function\(/, /setAttribute\(\s*["']style/, /setTimeout\(\s*["'`]/]) {
    assert.doesNotMatch(js, bad, String(bad));
  }
});

test("app.js: SSE は Last-Event-ID で繋ぎ直し、hello のたびに取り直す（§4.3）", () => {
  const js = read("app.js");
  assert.match(js, /"Last-Event-ID"/);
  assert.match(js, /\/api\/events/);
  for (const p of ["/api/status", "/api/inbox", "/api/sessions"]) assert.ok(js.includes(`"${p}"`), p);
});

test("承認カードと許可の組に、設計の限界の文を出す（§5.4）", () => {
  const js = read("app.js");
  assert.match(js, /その作業フォルダを信頼する事と同じ/);
  assert.match(js, /function approvalCard[\s\S]*LIMIT_NOTE/);
  assert.match(js, /policyForm[\s\S]*LIMIT_NOTE/);
  assert.match(js, /confirm: true/, "危険な物の許可は confirm:true を付ける");
});

test("app.css: 文字は 16px 以上・押す所の高さは 44px 以上", () => {
  const css = read("app.css");
  const sizes = [...css.matchAll(/font(?:-size)?\s*:[^;]*?(\d+(?:\.\d+)?)px/g)].map((m) => Number(m[1]));
  assert.ok(sizes.length > 0);
  for (const s of sizes) assert.ok(s >= 16, `font ${s}px`);
  for (const m of css.matchAll(/min-height:\s*(\d+)px/g)) assert.ok(Number(m[1]) >= 44, `min-height ${m[1]}px`);
  assert.match(css, /\.btn\s*\{[^}]*min-height:\s*44px/);
});

test("見えない文字の範囲は CLI の visible と同じ（改行・タブは本文では残す）", async () => {
  const { visible } = await import("../../src/cli/commands/common.ts");
  const src = /const HIDDEN = (\/\[[^\n]+\]\/g);/.exec(read("app.js"))?.[1];
  assert.ok(src, "app.js に HIDDEN が在る");
  const web = new RegExp(src.slice(1, -2));
  for (let cp = 0; cp <= 0xffff; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    const ch = String.fromCharCode(cp);
    const cli = visible(ch, true) !== ch;
    assert.equal(web.test(ch), cli, `U+${cp.toString(16).padStart(4, "0")}`);
  }
});

test("セッションの画面: カードは流れと入力欄の間・実行中は送れない・題に件数（#56）", () => {
  const js = read("app.js");
  assert.match(js, /fill\(root\(\), head, h\("section"[^\n]*list\), cards, band, bar, form\)/, "並びは 題・流れ・カード・帯・状態・入力欄");
  assert.match(js, /実行中は送れません/);
  assert.match(js, /document\.title = asks \?/);
  assert.match(js, /あなたの番に戻る（残り/);
  assert.doesNotMatch(read("index.html"), /<\/header>\s*<p id="msg"/, "知らせは見出しの中（下の物に重ねない）");
});
