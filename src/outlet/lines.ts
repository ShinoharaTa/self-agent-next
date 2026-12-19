// 作業セッションの行を 1 行に絞る（docs/design/discord.md §4「道具の出力・ファイルの中身は流さない」・§2 の via=hand の読み）。
// Discord の口の進み具合（src/discord/progress.ts。D6）と、右腕に渡す読み（src/http/hand-view.ts。D9a）が同じ物を使う。
import { homedir } from "node:os";

export const LINE_MAX = 200;            // 1 行の字数の上限（system の行）
export const COMMAND_MAX = 120;         // Bash の命令の頭の字数
const PATH_TOOLS = new Set(["Read", "Write", "Edit", "MultiEdit", "NotebookEdit"]);

export function clip(s: string, n: number): string {
  const one = s.replace(/\s+/g, " ").trim();
  return [...one].length > n ? [...one].slice(0, n - 1).join("") + "…" : one;
}

// ホームのパスを ~ に（利用者の名前を出さない）
export function tildeHome(s: string, home: string = homedir()): string {
  let out = home && home !== "/" ? s.split(home).join("~") : s;
  out = out.replace(/\/home\/[^/\s"'`]+/g, "~").replace(/\/Users\/[^/\s"'`]+/g, "~");
  return out;
}

// 道具の 1 行（§4「道具の出力・ファイルの中身は流さない」）。道具の名前 + Bash は命令の頭・Read / Write / Edit はパス・WebFetch は
// URL の origin と道。ほか（MCP・Grep など）は名前だけ。要約は Server が空白を詰めた 1 行なので、here-doc の印より後ろは落とす
export function toolLine(b: { name?: unknown; summary?: unknown; ok?: unknown }, home?: string): string {
  const name = typeof b.name === "string" && b.name !== "" ? b.name : "道具";
  const summary = typeof b.summary === "string" ? b.summary.split(/\r?\n/)[0]!.trim() : "";
  let detail = "";
  if (name === "Bash") {
    // here-string（<<< の後ろ）・here-doc（印より後ろ）・echo / printf の引数を > >> | tee で書く形の中身は落とす
    let cmd = summary;
    const herestr = cmd.indexOf("<<<");
    if (herestr >= 0) cmd = cmd.slice(0, herestr + 3) + " …";
    else {
      const here = /<<-?\s*(['"]?)[A-Za-z_]\w*\1/.exec(cmd);
      if (here) cmd = cmd.slice(0, here.index + here[0].length) + " …";
    }
    cmd = cmd.replace(/\b(echo|printf)\s+(?:(?!\s(?:>>?|\|)).)+?(\s*(?:>>?|\|\s*tee(?:\s+-a)?)\s+\S+)/g, "$1 …$2");
    detail = clip(cmd, COMMAND_MAX);
  } else if (PATH_TOOLS.has(name)) {
    detail = clip(summary, LINE_MAX);
  } else if (name === "WebFetch") {
    try {
      const u = new URL(summary);
      detail = `${u.origin}${u.pathname}`;
    } catch {
      detail = "";
    }
  }
  return clip(tildeHome(`${name}${detail ? ` ${detail}` : ""}${b.ok === false ? "（失敗）" : ""}`, home), LINE_MAX + 40);
}

// system の行（誤りの文など）: 1 行目だけ・ホームは ~
// 分類器の断りの行（Server の形「分類器が止めた: <道具>: <入力の要約>（理由: …）」）は、入力の要約を道具の行と同じに絞る。
// 形から道具の名前と入力を取り出せなければ、道具の名前だけ（それも無理なら頭だけ）
const DENIED = "分類器が止めた";
export function systemLine(text: string, home?: string): string {
  const first = text.split(/\r?\n/)[0]!;
  if (first.startsWith(DENIED)) {
    const m = /^分類器が止めた: ([\w.-]+)(?:: (.*?))?(?:（理由: (.*)）)?$/.exec(first);
    if (!m) {
      const name = /^分類器が止めた: ([\w.-]+)/.exec(first)?.[1];
      return name ? `${DENIED}: ${name}` : DENIED;
    }
    const why = m[3] ? `（理由: ${clip(m[3], 100)}）` : "";
    return clip(tildeHome(`${DENIED}: ${toolLine({ name: m[1], summary: m[2] ?? "" }, home)}${why}`, home), LINE_MAX);
  }
  return clip(tildeHome(first, home), LINE_MAX);
}
