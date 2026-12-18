// 許可の組（policy）の検査（docs/design/m1-core.md §5.4）。保存で 422 にする物を決める（A7・A8 で http が直に呼ぶ）。
// 判定は必ず訊く型が先なので、ここは 2 枚目の守り。DB に直に書かれた項目も、判定の前に effectivePolicy で落とす。
import { CoreError } from "../core/store.ts";
import type { Policy } from "../ports.ts";
import { DEPLOY_WORDS, isBlanketTool, itemShapeProblem, judge, parseBash, policyWords, type RuleEnv } from "./rules.ts";

// 項目そのものを判定に掛けるときの作業場所（在らなくてよい。相対の語はこの下に置かれる）
const PROBE_CWD = "/san-policy-probe";

// 項目の後ろに足して、必ず訊く型に届くかを見る語（命令・オプションの側だけ。パスは足さない。足せば何でも届くので）
const TAILS: string[][] = [
  ["push"], ["commit"], ["merge"], ["create"], ["pr", "merge"], ["pr", "create"],
  ["api", "-X", "POST", "x"], ["-X", "POST", "x"], ["-f", "a=b"], ["--input", "x"],
  ["workflow", "run", "x"], ["run", "x"], ["release", "create", "x"], ["repo", "delete", "x"], ["delete", "x"],
  ["publish"], ["npm", "publish"], ["deploy"], ["run", "deploy"], ["image", "push", "x"],
  ["serve", "80"], ["funnel", "80"], ["up"], ["down"], ["set", "x"],
  ["stop", "x"], ["restart", "x"], ["disable", "x"], ["kill", "x"], ["mask", "x"], ["edit", "x"],
  ["-f", "x"], ["-rf", "x"], ["-r", "x"], ["--hard"], ["reset", "--hard"], ["clean", "-f"],
  ["-delete"], ["-exec", "x", ";"], ["--pre", "x", "y"], ["-c", "a=b", "status"], ["--exec-path=x", "status"],
  ["approve", "x"], ["deny", "x"], ["answer", "x"], ["project", "x"], ["device", "x"],
  ["mcp", "add", "x"], ["add", "x"], ["config", "set", "x"], ["plugin", "install", "x"], ["install", "x"], ["login"],   // claude（#43）
  ["call", "x"], ["emit", "x"], ["set-property", "x"], ["start", "x"], ["send-keys", "x"],   // scope の外へ出る形（#50）
  ["delete-asset", "x"], ["-X", "DELETE", "x"], ["--request", "DELETE", "x"], ["--method", "DELETE", "x"], ["DELETE", "x"],   // 外のサービスの削除（remote_destroy）
  ["delete-x"], ["terminate-x"], ["remove-x"], ["s3", "rm", "x"], ["s3", "rb", "x"], ["rm", "x"], ["rb", "x"], ["remove", "x"], ["x:delete"],
  ["destroy"], ["apply", "-destroy"], ["-destroy"], ["down"], ["uninstall", "x"], ["del", "x"], ["un", "x"], ["unpublish"],
  ["volume", "rm", "x"], ["system", "prune"], ["prune", "-a"],
  ["purge-x"], ["deregister-x"], ["batch-delete-x"], ["schedule-key-deletion"], ["sync", "--delete"], ["--delete"], ["purge", "x"], ["down", "-v"],
  ["--delete-branch"], ["x-delete"], ["graphql", "-f", "query=mutation{deleteX}"], ["state", "rm", "x"], ["workspace", "delete", "x"],
];

function mustOf(command: string, env: RuleEnv): boolean {
  return judge({ cwd: PROBE_CWD, policy: {}, tool: "Bash", input: { command } }, env).must;
}

// 判定のたびに項目を検査し直さないよう、置き場ごとに覚える（項目の文字列 → 理由）
const memo = new WeakMap<RuleEnv, Map<string, string | null>>();

// bash_allow の 1 項目。だめなら理由、よければ null。
export function bashItemProblem(item: unknown, env: RuleEnv): string | null {
  if (typeof item !== "string" || item.trim() === "") return "空の項目";
  let seen = memo.get(env);
  if (!seen) memo.set(env, (seen = new Map()));
  if (!seen.has(item)) seen.set(item, bashItemCheck(item, env));
  return seen.get(item)!;
}

function bashItemCheck(item: string, env: RuleEnv): string | null {
  if (/[*?[\]]/.test(item)) return `「${item}」: * などのグロブは使えない`;
  const words = policyWords(item);
  if (!words) return `「${item}」: 1 つの命令の語だけを書く（区切り・リダイレクト・変数・VAR=値 は使えない）`;
  const shape = itemShapeProblem(words);
  if (shape) return `「${item}」: ${shape}`;
  if (parseBash(item)[0]!.words.length !== words.length) return `「${item}」: 大域オプション（-C・-R など）は書かない`;
  const quoted = words.map((w) => `'${w.replace(/'/g, "'\\''")}'`).join(" ");
  if (mustOf(quoted, env)) return `「${item}」: 必ず訊く型に当たる`;
  for (const tail of [...TAILS, ...DEPLOY_WORDS.map((w) => [w, "x"])]) {
    if (mustOf(`${quoted} ${tail.map((t) => `'${t}'`).join(" ")}`, env)) return `「${item}」: 語を足すと必ず訊く型に届く（${tail.join(" ")}）`;
  }
  return null;
}

// tools_allow の 1 項目。
export function toolItemProblem(name: unknown, env: RuleEnv): string | null {
  if (typeof name !== "string" || name.trim() === "") return "空の項目";
  if (name.includes("*")) return `「${name}」: * は使えない`;
  if (isBlanketTool(name)) return `「${name}」: 丸ごとの許可・命令を受ける道具は許せない`;
  if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(name)) return `「${name}」: 道具の名前でない`;
  if (name.startsWith("mcp__") && judge({ cwd: PROBE_CWD, policy: {}, tool: name, input: {} }, env).must) return `「${name}」: 必ず訊く型に当たる`;
  return null;
}

// だめなら理由（最初の 1 つ）、よければ null。
export function policyProblem(raw: unknown, env: RuleEnv): string | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return "policy はオブジェクト";
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!["edit_in_cwd", "bash_allow", "tools_allow"].includes(key)) return `知らない鍵 ${key}`;
  }
  if (obj.edit_in_cwd !== undefined && typeof obj.edit_in_cwd !== "boolean") return "edit_in_cwd は真偽値";
  for (const key of ["bash_allow", "tools_allow"] as const) {
    const list = obj[key];
    if (list === undefined) continue;
    if (!Array.isArray(list)) return `${key} は文字列の配列`;
    for (const item of list) {
      const why = key === "bash_allow" ? bashItemProblem(item, env) : toolItemProblem(item, env);
      if (why) return `${key}: ${why}`;
    }
  }
  return null;
}

// 保存の前の検査（A7・A8）。だめなら 422。よければ Policy の形にして返す。
export function checkPolicy(raw: unknown, env: RuleEnv): Policy {
  const why = policyProblem(raw, env);
  if (why) throw new CoreError(422, "invalid_policy", why);
  const obj = raw as Policy;
  return {
    ...(obj.edit_in_cwd === undefined ? {} : { edit_in_cwd: obj.edit_in_cwd }),
    ...(obj.bash_allow === undefined ? {} : { bash_allow: [...obj.bash_allow] }),
    ...(obj.tools_allow === undefined ? {} : { tools_allow: [...obj.tools_allow] }),
  };
}

// 判定に使う形。だめな項目（DB に直に書かれた物など）は落とす。形が壊れていれば空とみなす。
export function effectivePolicy(raw: unknown, env: RuleEnv): Policy {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const obj = raw as Record<string, unknown>;
  const list = (v: unknown, bad: (x: unknown) => string | null): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && bad(x) === null) : [];
  return {
    ...(typeof obj.edit_in_cwd === "boolean" ? { edit_in_cwd: obj.edit_in_cwd } : {}),
    bash_allow: list(obj.bash_allow, (x) => bashItemProblem(x, env)),
    tools_allow: list(obj.tools_allow, (x) => toolItemProblem(x, env)),
  };
}
