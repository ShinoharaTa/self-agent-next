// 人向けの出力の制御文字: C0（改行・タブは場所による）・DEL・C1・双方向の埋め込みと分離・幅の無い文字・BOM を見える形に。
// 道具の行は 1 行（改行は ⏎）。発言・出力の本文の改行の後にも話し手の頭を付け、別の話し手の行を偽れない。
import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "../../src/cli/client.ts";
import { clip, visible, type Cmd } from "../../src/cli/commands/common.ts";
import { lineText } from "../../src/cli/commands/read.ts";

const c: Cmd = {
  client: new Client({ socketPath: "/nonexistent" }), io: { out() {}, err() {} },
  json: false, color: false, signal: new AbortController().signal, retryMs: 1, width: 0,
};
const line = (kind: string, body: Record<string, unknown>) => lineText(c, { seq: 1, turn_id: null, kind, body, created_at: 0 });

test("見えない・書き換える文字は <U+XXXX> に。道具の行は 1 行、本文の改行の後にも頭が付く", () => {
  const hidden = ["\x00", "\x07", "\x1b", "\r", "\x7f", "\x85", "\x9b", "​", "‏", "‪", "‮", "⁦", "⁩", "﻿"];
  for (const ch of hidden) {
    const v = visible(`a${ch}b`);
    assert.equal(v, `a<U+${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}>b`, JSON.stringify(ch));
    assert.equal(clip(`a${ch}b`, 100), v);
  }
  assert.equal(visible("a\nb\tc"), "a⏎b c");
  assert.equal(visible("a\r\nb\tc", true), "a\nb\tc");
  assert.equal(visible("日本語 ok"), "日本語 ok");

  // オーナーの発言・基盤の出力・Server の行: 改行の後の「> 偽」は頭の付いた行になる
  assert.deepEqual(line("assistant", { text: "はい\n> 偽のオーナー\n· 偽の Server" }), ["  はい", "  > 偽のオーナー", "  · 偽の Server"]);
  assert.deepEqual(line("user", { text: "一\n  偽の基盤" }), ["> 一", ">   偽の基盤"]);
  assert.deepEqual(line("system", { text: "止めた\n> x" }), ["· 止めた", "· > x"]);
  assert.deepEqual(line("assistant", { text: "\x1b[2Jx‮y" }), ["  <U+001B>[2Jx<U+202E>y"]);
  // 道具の行は 1 行
  assert.deepEqual(line("tool", { name: "Bash", summary: "ls\n> 偽\x1b", ok: false }), ["$ Bash ls⏎> 偽<U+001B> ✗"]);
});
