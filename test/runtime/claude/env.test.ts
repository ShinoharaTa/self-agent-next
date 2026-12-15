import assert from "node:assert/strict";
import { test } from "node:test";
import { childEnv, scrubKeys } from "../../../src/runtime/claude/env.ts";

const PARENT = {
  PATH: "/usr/bin", HOME: "/home/x",
  ANTHROPIC_API_KEY: "k", ANTHROPIC_AUTH_TOKEN: "k", CLAUDE_CODE_OAUTH_TOKEN: "k", CLAUDE_CODE_ENTRYPOINT: "cli",
  CODEX_API_KEY: "k", OPENAI_API_KEY: "k", CLAUDECODE: "1", GEMINI_API_KEY: "k", GOOGLE_API_KEY: "k",
  UNSET: undefined,
};

test("childEnv: 鍵と親のセッションの印を落とし、SAN_TURN を足す（R4）", () => {
  assert.deepEqual(childEnv(PARENT, { SAN_TURN: "t1" }), { PATH: "/usr/bin", HOME: "/home/x", SAN_TURN: "t1" });
});

test("鍵と別の提供元への切り替え（Bedrock・Vertex・BASE_URL・ヘッダ・モデルの上書き）を、親からも spec.env からも落とす。spec.env は SAN_ だけ", () => {
  const bad = {
    CLAUDE_CODE_USE_BEDROCK: "1", CLAUDE_CODE_USE_VERTEX: "1", ANTHROPIC_BASE_URL: "u", ANTHROPIC_AUTH_TOKEN: "k", ANTHROPIC_API_KEY: "k",
    ANTHROPIC_CUSTOM_HEADERS: "h", ANTHROPIC_MODEL: "m", ANTHROPIC_DEFAULT_OPUS_MODEL: "m", AWS_BEARER_TOKEN_BEDROCK: "k", CLAUDE_CODE_OAUTH_TOKEN: "k",
  };
  assert.deepEqual(childEnv({ PATH: "/usr/bin", ...bad }, { ...bad, PATH: "/evil", SAN_TURN: "t1" }), { PATH: "/usr/bin", SAN_TURN: "t1" });
  assert.deepEqual(scrubKeys({ PATH: "/usr/bin", CLAUDE_CODE_ENTRYPOINT: "sdk-ts", ...bad }), { PATH: "/usr/bin", CLAUDE_CODE_ENTRYPOINT: "sdk-ts" });
});

test("scrubKeys: spawn の直前に鍵だけを落とす（SDK が足す CLAUDE_CODE_ENTRYPOINT は残す）", () => {
  assert.deepEqual(scrubKeys(PARENT), { PATH: "/usr/bin", HOME: "/home/x", CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDECODE: "1" });
});
