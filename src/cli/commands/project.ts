// project list（A6）・add（A7）・set（A8）。add と set は印の在る所から使えない（san.ts が先に断る）。
import { resolve } from "node:path";
import { clip, emit, enc, findProject, parse, UsageError, type Cmd } from "./common.ts";

type Project = { id: string; name: string; path: string; runtime: string; policy: unknown };

const USAGE = "san project list|add <name> <path>|set <name> --policy <json>";

function lines(p: Project): string[] {
  return [`${clip(p.name, 24)} ${p.id}`, `  ${clip(p.path, 36)}`];
}

export async function project(c: Cmd, args: string[]): Promise<void> {
  const sub = args[0];
  const rest = args.slice(1);
  if (sub === "list") {
    parse(rest, {}, { min: 0, max: 0, usage: "san project list" });
    const list = await c.client.call<Project[]>("GET", "/api/projects");
    emit(c, list, () => (list.length === 0 ? ["プロジェクトは無い"] : list.flatMap(lines)));
  } else if (sub === "add") {
    const { positionals } = parse(rest, {}, { min: 2, max: 2, usage: "san project add <name> <path>" });
    // 相対パスは今いる所から解く（Server は絶対パスだけを受ける）
    const p = await c.client.call<Project>("POST", "/api/projects", { name: positionals[0]!, path: resolve(positionals[1]!) });
    emit(c, p, () => ["登録した", ...lines(p)]);
  } else if (sub === "set") {
    const { values, positionals } = parse(rest, { policy: { type: "string" } }, { min: 1, max: 1, usage: "san project set <name> --policy <json>" });
    if (typeof values.policy !== "string") throw new UsageError("使い方: san project set <name> --policy <json>");
    let policy: unknown;
    try {
      policy = JSON.parse(values.policy);
    } catch {
      throw new UsageError("--policy が JSON でない");
    }
    const found = await findProject(c, positionals[0]!);
    const p = await c.client.call<Project>("PATCH", `/api/projects/${enc(found.id)}`, { policy });
    emit(c, p, () => ["変えた", ...lines(p), `  ${clip(JSON.stringify(p.policy), 36)}`]);
  } else {
    throw new UsageError(`使い方: ${USAGE}`);
  }
}
