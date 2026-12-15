// san device pair・list・revoke（§7）。pair の URL は 1 回だけ有効。合言葉は URL の中でだけ出る。
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { okTurn } from "../helpers/harness.ts";
import { PUBLIC_ORIGIN, startApp, type App } from "../http/app.ts";
import { san } from "./cli.ts";

let app: App | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

function codeOf(url: string): string {
  const m = /#pair=([A-Za-z0-9_-]+)$/.exec(url);
  assert.ok(m, url);
  return m[1]!;
}

test("device pair の URL は 1 回だけ有効。合言葉は URL の行にだけ出る", async () => {
  app = await startApp({ turns: [okTurn("c1")] });
  const r = await san(app, ["device", "pair"]);
  assert.equal(r.code, 0, r.err.join("\n"));
  const url = r.out.find((l) => l.startsWith(PUBLIC_ORIGIN))!;
  const code = codeOf(url);
  assert.equal(r.out.filter((l) => l.includes(code)).length, 1);
  assert.equal(r.err.length, 0);

  // その端末のブラウザで開く（A21）。1 回目は Cookie、2 回目は 403
  const first = await app.call("POST", "/api/devices/pair", { body: { code, label: "phone" }, cookie: null });
  assert.equal(first.status, 204);
  assert.match(String(first.headers["set-cookie"]?.[0]), /^san_device=/);
  const again = await app.call("POST", "/api/devices/pair", { body: { code, label: "phone" }, cookie: null });
  assert.equal(again.status, 403);

  // --json は {url,expires_at}（code を別に出さない）。出し直すと前の URL は無効
  const j1 = await san(app, ["--json", "device", "pair"]);
  const j2 = await san(app, ["--json", "device", "pair"]);
  assert.deepEqual(Object.keys(j1.json).sort(), ["expires_at", "url"]);
  const old = await app.call("POST", "/api/devices/pair", { body: { code: codeOf(j1.json.url), label: "x" }, cookie: null });
  assert.equal(old.status, 403);
  const fresh = await app.call("POST", "/api/devices/pair", { body: { code: codeOf(j2.json.url), label: "tablet" }, cookie: null });
  assert.equal(fresh.status, 204);

  // 一覧と失効（DELETE に本文を付けない）。失効の後は一覧から消え、2 度目は 404 で 1
  const list = await san(app, ["--json", "device", "list"]);
  assert.deepEqual(list.json.map((d: { label: string }) => d.label), ["phone", "tablet"]);
  const id = list.json[0].id as string;
  const human = await san(app, ["device", "list"]);
  assert.ok(human.out.some((l) => l.includes(id)));
  assert.ok(human.out.every((l) => !l.includes("san_device")));
  assert.equal((await san(app, ["device", "revoke", id])).code, 0);
  assert.deepEqual((await san(app, ["--json", "device", "list"])).json.map((d: { label: string }) => d.label), ["tablet"]);
  const twice = await san(app, ["device", "revoke", id]);
  assert.equal(twice.code, 1);
  assert.equal(twice.err.length, 1);
});
