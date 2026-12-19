// 出口の関数の探りの形の全部（PR #79 のレビューの探り）。漏れの形は「must の字が出ない」、限界の形は「出る」を期待に固める。
// 伏せ過ぎの形は「伏せない」。ぶつかる時は漏らさない側（伏せる）を取り、そう書いた。
// 秘密の形の値はここで組み立てる（リポジトリに秘密の形の文字列を置かない。check-secrets に当たらないように）
import assert from "node:assert/strict";
import { test } from "node:test";
import { outlet } from "../../src/outlet/outlet.ts";

const j = (...p: string[]) => p.join("");
const A = "Ab3dEf6hIj9kLmN2pQrS5tUvWx8yZ1aBcD4e";   // 英大小・数字が混ざる 36 字
const low = "abcdefghijklmnopqrstuvwxyzabcdefghij";  // 小文字だけ 36 字
const lowd = "a8f3k2m9x7q1w5e4r6t0y2u3i8o9p1zz";      // 小文字と数字 32 字
const hex40 = "3f2a9c1b7d4e8f60a1b2c3d4e5f60718293a4b5c";
const b64 = Buffer.from(j("gh", "p_", A)).toString("base64");
const id18 = j("123456789", "012345678");
const d17 = j("12345678", "901234567", " ms");

// [名前, 入力, 出てはいけない字, 限界（出る）か]
const LEAK: [string, string, string, ("limit" | "strict")?][] = [
  ["ghp", `token は ${j("gh", "p_")}${A} です`, "p_Ab3"],
  ["github_pat", j("github", "_pat_11ABCDEFG0", A, "_", A), A],
  ["gho", j("gh", "o_", A), A],
  ["sk-ant", j("sk", "-ant-api03-", A, "-", A), A],
  ["sk-proj", j("sk", "-proj-", A), A],
  ["AKIA", j("AK", "IAIOSFODNN7EXAMPLE"), "IOSFODNN7"],
  ["aws secret bare", "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", "bPxRfiCY"],
  ["aws secret assign", "aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", "bPxRfiCY"],
  ["discord bot", j("MTAxMjM0NTY3ODkwMTIzNDU2", ".GaBcDe.", low.slice(0, 30)), "GaBcDe"],
  ["discord webhook", j("https://discord.com/api/", "webhooks/", id18, "/", low), low],
  ["slack", j("xo", "xb-1234567890-abcdefghij"), "abcdefghij"],
  ["slack webhook", j("https://hooks.", "slack.com/services/T00000000/B00000000/", low.slice(0, 24)), low.slice(0, 24)],
  ["jwt", j("eyJhbGciOiJIUzI1NiJ9", ".eyJzdWIiOiIxMjM0In0.", low.slice(0, 30)), low.slice(0, 30)],
  ["jwt 短い署名", j("eyJhbGciOiJIUzI1NiJ9", ".eyJzdWIiOiIxMjM0In0.abc"), "eyJzdWIi"],
  ["pem", j("-----BEGIN OPENSSH ", "PRIVATE KEY-----\n", low, "\n", low, "\n-----END OPENSSH ", "PRIVATE KEY-----"), low],
  ["pem END 無し", j("-----BEGIN OPENSSH ", "PRIVATE KEY-----\n", low, "\n", low), low],
  ["pem の中身だけ", `鍵の中身:\n${low}${low}\n${low}`, low, "limit"],
  ["bearer", `Authorization: Bearer ${low}`, low],
  ["bearer 小文字", `authorization: bearer ${low}`, low],
  ["bearer 短い", "Authorization: Bearer abc12", "abc12"],
  ["bearer の後ろに :", `Authorization: Bearer ${low}:x`, low],
  ["basic", "Authorization: Basic dXNlcjpwYXNz", "dXNlcjpwYXNz"],
  ["token の形", `Authorization: token ${low}`, low],
  ["x-api-key", `x-api-key: ${low}`, low],
  ["URL の user:pass", j("postgres://admin:hunter2pass", "@", "db.example.com/x"), "hunter2pass"],
  ["URL の pass に %40", j("https://u:p%40ss", "@", "h.example/x"), "p%40ss"],
  ["URL の pass に /", j("https://user:pa/ss", "@", "h.example/x"), "pa/ss"],
  ["URL の token だけ", `https://${low}@github.com/o/r.git`, low],
  ["?token=", `https://example.com/cb?token=${low}`, low],
  ["&access_token=", `https://example.com/cb?a=1&access_token=${low}`, low],
  ["?sig=", `https://example.com/x?sig=${low}&se=1`, low],
  ["?code=", `https://example.com/cb?code=${low}`, low],
  ["yaml password", "password: hunter2pass", "hunter2pass"],
  ["yaml api_key", `api_key: ${low}`, low],
  ["yaml 引用符", 'password: "hunter2pass"', "hunter2pass"],
  ["json", '{"password":"hunter2pass"}', "hunter2pass"],
  ["json 単引用符", "{'password': 'hunter2pass'}", "hunter2pass"],
  ["json エスケープ", '{\\"password\\":\\"hunter2pass\\"}', "hunter2pass"],
  ["json 数字", '{"pin": 482913}', "482913"],
  ["json dsn", `{"database_url":"postgres://u@h/x","dsn":"${low}"}`, low],
  ["env PASSWORD", "DB_PASSWORD=hunter2pass", "hunter2pass"],
  ["env 引用符と空白", 'PASSWORD="hunter two pass"', "hunter two"],
  ["export", `export OPENAI_API_KEY=${low}`, low],
  ["env DBPASS", "DBPASS=hunter2pass", "hunter2pass"],
  ["env SECRETKEY", "SECRETKEY=hunter2pass", "hunter2pass"],
  ["env PW", "PW=hunter2pass", "hunter2pass"],
  ["env tokens", `tokens=${low}`, low],
  ["env PIN", "PIN=482913", "482913"],
  ["env DATABASE_URL", `DATABASE_URL=${low}`, low],
  ["env 値に ,", "SECRET=ab,cdEFgh", "cdEFgh"],
  ["env 値に ;", "SECRET=ab;cdEFgh", "cdEFgh"],
  ["env 値に &", "PASSWORD=p&ssw0rdlong", "ssw0rdlong"],
  ["日本語の後ろの値", "パスワードは hunter2pass です", "hunter2pass", "limit"],
  ["日本語の後ろの小文字", `トークンは ${low} でした`, low, "limit"],
  ["日本語の名前と :", `鍵: ${lowd}`, lowd],
  ["全角の ：", "password：hunter2pass", "hunter2pass"],
  ["全角の ＝", "PASSWORD＝hunter2pass", "hunter2pass"],
  ["日本語の名前と =", "パスワード=hunter2pass", "hunter2pass"],
  ["改行で割れた", `${j("gh", "p_")}${A.slice(0, 18)}\n${A.slice(18)}`, A.slice(0, 18)],
  ["空白で割れた（限界。厳しい設定では半分ずつ当たる）", `${A.slice(0, 18)} ${A.slice(18)}`, A.slice(0, 18), "strict"],
  ["`…` の中", `\`${j("gh", "p_")}${A}\``, A],
  ["混ざる 19 字（設計の 20 字未満）", A.slice(0, 19), A.slice(0, 19), "strict"],
  ["/ と + の混ざる base64", "Kq7/Zp2+Lm9/Xw4+Tn6/Rb8+Vc3/Yd5=", "Lm9"],
  ["base64 にした物（英大小・数字が混ざる形の時は当たる）", b64, b64.slice(0, 16)],
  ["16 進 64 桁の裸の値", `secret は ${hex40}${hex40.slice(0, 24)}`, hex40, "limit"],
  ["16 進の KEY=", `API_KEY=${hex40}`, hex40],
  ["小文字だけの裸の値", low, low, "limit"],
  ["大文字と数字だけ", "ABCD1234EFGH5678IJKL9012MNOP", "EFGH5678", "limit"],
  ["メール", j("連絡先は taro.yamada", "@", "example.co.jp"), "taro.yamada"],
  ["日本語に続くメール", j("宛先taro", "@", "example.com"), "taro@"],
  ["tailnet", j("http://n100.tail1234", ".ts", ".net:8810/"), "tail1234"],
  ["tailnet の IP", "100.101.102.103 に繋ぐ", "100.101", "limit"],
  ["ホームのパス", "/home/someone/workspace/x/.env を読んだ", "someone", "limit"],
  ["Discord の id", `<@${id18}>`, "1234567890"],
  ["tskey", j("ts", "key-auth-kABC123CNTRL-", low), low],
  ["npm の token", j("//registry.npmjs.org/:_authToken=", "np", "m_", A), A],
  ["glpat", j("gl", "pat-", low.slice(0, 20)), low.slice(0, 20)],
  ["stripe", j("sk", "_live_", low.slice(0, 24)), low.slice(0, 24)],
  ["curl -u", "curl -u admin:hunter2pass https://x.example", "hunter2pass"],
  ["curl -H", `curl -H "X-Auth-Token: ${low}"`, low],
  ["cookie", `Cookie: session=${low}`, low],
  ["set-cookie", `Set-Cookie: sid=${low}; HttpOnly`, low],
  ["sshpass -p", "sshpass -p hunter2pass ssh h", "hunter2pass"],
  ["mysql -p", "mysql -uroot -phunter2pass", "hunter2pass"],
  ["Bot の後ろに日本語", `Bot ${low}。`, low],
  ["Bearer の後ろに日本語", `Bearer ${low}です`, low],
  ["混ざる 12 字（厳しい設定だけ）", "aB3dEf6hIj9k", "aB3dEf6hIj9k", "strict"],
];

// 伏せない形。ぶつかって伏せる側を取った物は SAFE_SIDE に
const SAFE_SIDE = new Set([
  d17,                                                     // 17 桁の数字は Discord の id と見分けられない
  "sha512-AbCdEf0123456789AbCdEf0123456789AbCdEf==",       // 英大小・数字が混ざる長い連なりと見分けられない
]);
const OVER: string[] = [
  "commit 3f2a9c1 を見た", `commit ${hex40}`, `sha256:${hex40}${hex40.slice(0, 24)}`,
  "550e8400-e29b-41d4-a716-446655440000", "550E8400-E29B-41D4-A716-446655440000",
  "/home/user/workspace/self-agent-next/src/outlet/outlet.ts", "https://github.com/owner/repo/pull/79#issuecomment-1",
  "NODE_ENV=production", "max_tokens=1000", "token_count: 5", '"max_tokens": "1000"', '"token_count":"5"', "tokens=1500 を使った",
  "KEY=value の形", "key=id で並べる", "const apiKey = getApiKey();", "password = input.password", "if (token === null) return;", "secretAllowed(m, src)",
  "primaryKey=id", "--key=name", "sort_key=created_at", "keyboard=us", "author=me", "AUTH_MODE=none", "PASSWORD_MIN_LENGTH=12", "private=true", "cookie=false",
  "日本語の文だけです。伏せる物は無い。", "Bot が作った webhook", "Bearer の後ろを伏せる", "Basic な確認だけ", "Basic authentication を使う", "Bearer tokens are masked",
  "getUserByIdAndSessionId2 を直した", "handleHttpRequest2xxResponse", "XMLHttpRequest2Level", "node_modules/@types/node@24.0.0", "icon@2x.png", "git@github.com:owner/repo.git",
  "2026-12-18T16:40:00+09:00", "1734511200000", d17, "v24.20.0", "ab105c29aac9692420c90201a9cf022c9811e5e4",
  "test/outlet/outlet.test.ts:47", "san-probe-d4-long.scope", "a1b2c3d4e5f6g7h8i9", "sk-learn を入れた", "noreply@anthropic.com", j("1234+users", "@users.noreply.github.com"),
  "src/runtime/claude/adapter.ts の APPEND", "localhost:8810", "http://127.0.0.1:8810/api/sessions/s0abc123def45678", "feature/d4-summary", "claude-fable-5-2",
  "sha512-AbCdEf0123456789AbCdEf0123456789AbCdEf==", "MyVeryLongClassName2WithNumbers3", "token を 5 個使った", "password を変えてください", "API_KEY=$API_KEY", "API_KEY=<あなたの鍵>", '"token": "<TOKEN>"',
  "useState2 と useEffect3", "docs/research/m0-results.md", "Edit・Write・MultiEdit・NotebookEdit", "pass=3 fail=0", "auth=ok", "key=3", "PRIVATE=1", "PASS=509",
];

test("漏れの形: 限界のほかは must の字が出ない（ふつう・厳しい設定とも）。限界は出る", () => {
  for (const [name, input, must, mark] of LEAK) {
    const normal = outlet(input).text.includes(must);
    const strict = outlet(input, { strict: true }).text.includes(must);
    if (mark === "limit") {
      assert.ok(normal && strict, `${name}: 限界（出る）のはず`);
    } else if (mark === "strict") {
      assert.ok(normal, `${name}: ふつうは出る（設計の字数）`);
      assert.ok(!strict, `${name}: 厳しい設定では出ない`);
    } else {
      assert.ok(!normal, `${name}: 漏れた: ${outlet(input).text}`);
      assert.ok(!strict, `${name}: 厳しい設定で漏れた`);
    }
  }
});

test("伏せ過ぎの形: 伏せない（ぶつかって伏せる側を取った 2 つを除く）", () => {
  for (const input of OVER) {
    const r = outlet(input);
    if (SAFE_SIDE.has(input)) {
      assert.ok(r.masked > 0, `${input}: 漏らさない側（伏せる）`);
      continue;
    }
    assert.equal(r.masked, 0, `${input} => ${r.text}`);
    assert.equal(r.text, input);
  }
});
