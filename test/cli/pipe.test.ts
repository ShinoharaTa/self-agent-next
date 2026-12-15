// 読み手が先に閉じた（| true・| head -1）とき、bin/san は EPIPE を受けて静かに 0 で終わる。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { okTurn } from "../helpers/harness.ts";
import { startApp, until, type App } from "../http/app.ts";
import { san } from "./cli.ts";

const SAN = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "bin", "san");

let app: App | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

// bash の管で走らせ、san の終了コード（PIPESTATUS[0]）と stderr を返す。上限つき。
function piped(script: string, env: Record<string, string>, ms = 10_000): { done: Promise<{ status: string; stdout: string; stderr: string }> } {
  const child = spawn("bash", ["-c", `${script}; echo "status=\${PIPESTATUS[0]}" >&2`], {
    env: { ...env, NODE: process.execPath, SAN, PATH: `${dirname(process.execPath)}:/usr/bin:/bin` },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d: Buffer) => (stdout += d));
  child.stderr.on("data", (d: Buffer) => (stderr += d));
  const timer = setTimeout(() => child.kill("SIGKILL"), ms);
  const done = new Promise<{ status: string; stdout: string; stderr: string }>((resolve) => {
    child.on("close", () => {
      clearTimeout(timer);
      resolve({ status: /status=(\d+)/.exec(stderr)?.[1] ?? "killed", stdout, stderr: stderr.replace(/status=\d+\n?/, "") });
    });
  });
  return { done };
}

test("san --help | true と san read <s> --follow --json | head -1 は 0 で静かに終わる", async () => {
  const help = await piped(`"$NODE" "$SAN" --help | true`, {}).done;
  assert.deepEqual([help.status, help.stderr], ["0", ""]);

  app = await startApp({ turns: [okTurn("c1", "一"), okTurn("c1", "二")] });
  const dir = join(app.workDir, "p");
  mkdirSync(dir, { recursive: true });
  await san(app, ["project", "add", "p", dir]);
  const sid = (await san(app, ["--json", "session", "new", "p", "-m", "やあ"])).json.session.id as string;
  await until(async () => (await san(app!, ["--json", "session", "show", sid])).json.session.status === "idle", "idle");

  const run = piped(`"$NODE" "$SAN" read ${sid} --follow --json | head -1`, app.env, 60_000);
  // 出し直しが 2 行以上在ると、head が閉じた直後の 2 行目で EPIPE になり、SSE を張る前後で san が終わる事がある。
  // 「SSE が張られた」か「もう終わった」のどちらかを待つ（張られた瞬間だけを待つと、見逃して時間切れになる）。
  let exited = false;
  void run.done.then(() => (exited = true));
  await until(() => exited || app!.running.http.hub.size === 1, "SSE か終了", 30_000);
  // まだ SSE で追っているなら、行を足して EPIPE を起こす（出し直しの 2 行目でもう終わっている事が多い。そのときは何も起きない）
  await san(app, ["send", sid, "もう一度"]);
  const r = await run.done;
  assert.equal(r.status, "0", r.stderr);
  assert.equal(r.stderr, "");
  assert.equal(JSON.parse(r.stdout.trim()).body.text, "やあ");
});
