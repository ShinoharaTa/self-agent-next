// 仮の Web（docs/design/m1-core.md §4・§9。issue #25）。ビルド無し・依存無し。本番の画面は #26。
// API（/api）だけを使う。命令・出力・題などの文字列は必ず textContent で入れ、見えない文字は reveal で見える形にする（innerHTML を使わない）。
// SSE は fetch で読み、切れたら Last-Event-ID（最後に受けた行の seq）を付けて繋ぎ直す。
// hello のたびに A2・A3・A4・A9（と開いているセッション）を取り直し、その間に届いたイベントは溜めて、取り直しを当てた後に届いた順に当てる（§4.3）。
"use strict";

// ---- 文言 ----

const DISPLAY = { your_turn: "あなたの番", running: "実行中", quota_wait: "利用枠待ち", failed: "失敗", idle: "待機", offline: "オフライン" };
const DETAIL = {
  approval: "承認待ち", question: "質問", expired: "時間切れ", failed: "失敗", interrupted: "中断", done: "完了",
  running: "実行中", queued: "順番待ち",
};
const NOTICE = { approval: "承認", question: "質問", failed: "失敗", interrupted: "中断", done: "完了", signin_expiry: "サインインの期限" };
const APPROVAL_STATUS = { pending: "待っている", allowed: "許しました", denied: "断りました", expired: "時間切れ", cancelled: "取り消し" };
const QUESTION_STATUS = { ...APPROVAL_STATUS, allowed: "答えました", denied: "答えませんでした" };
const LINE_KIND = { user: "あなた", assistant: "返事", tool: "道具", system: "記録" };
// 承認の型（§5.3）の言い換え。元の語は小さく併記する
const RULE = {
  vcs: "履歴を送る・まとめる", deploy: "公開・配備", priv: "特権・プロセスを止める", listen: "外に待ち受ける", outside: "作業フォルダの外へ書く",
  guard: "フック・設定を書く", secret: "秘密を読む", exec: "任意の命令になる口", self: "この Server 自身を触る", destroy: "消す・戻せない",
  opaque: "読めない形の命令", default: "通す型に無い", question: "質問",
};
const ERROR_KIND = { quota: "利用枠の上限", auth: "サインイン", stopped: "止めた", crashed: "子が落ちた", runtime: "基盤の誤り", unknown: "不明な誤り" };
const LIMIT_NOTE = "許可の組に実行系（npm run・node・make など）を入れるのは、その作業フォルダを信頼する事と同じです。フォルダの中の編集は確認なしで通るので、scripts を書き換えてから許可済みの命令を走らせれば、任意の命令に届きます。";
const NEED_DEVICE = "承認と設定の変更には、この端末の登録が要ります（SSH 先で san device pair を実行し、出た URL をこの端末で開く）。";
const REVOKED = "この端末は登録が切れました。承認するには登録し直してください（SSH 先で san device pair）。";
const RESUMABLE = ["interrupted", "failed", "stopped"];
const STOPPABLE = ["queued", "running", "waiting_approval", "quota_wait"];
const BUSY = ["queued", "running", "waiting_approval"];   // 生きたターンが在る間（送ると turn_active になる）
const GUARD_MS = 700;        // カードの並びが描き直された後、決定のボタンを押させない時間（二重タップで隣のカードを決めない）
const LINES_MAX = 2000;      // 画面に置く行の上限（古い物から外す。「もっと前」で読める）
const LONG_LINES = 40;       // これを超える命令は先頭だけ出し、続きを開くまで決定のボタンを押させない
const LONG_CHARS = 3000;
const NEAR_PX = 100;         // 最下部の近く（新しい承認待ちが来た時に、カードへ寄せるか帯を出すかの境）

// ---- 部品 ----

// 要素を作る。文字列の子は text node（HTML として読まない）。
function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k === "text") el.textContent = String(v);
    else if (k === "value") el.value = v;
    else if (k === "checked" || k === "disabled" || k === "hidden" || k === "required" || k === "selected") el[k] = Boolean(v);
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  append(el, kids);
  return el;
}

// 子を入れ替える（null・false は飛ばす。replaceChildren は null を "null" の文字にする）。
function fill(el, ...kids) {
  el.replaceChildren();
  append(el, kids);
}

function append(el, kids) {
  for (const k of kids.flat(Infinity)) {
    if (k === null || k === undefined || k === false) continue;
    el.append(typeof k === "string" || typeof k === "number" ? document.createTextNode(String(k)) : k);
  }
}

// 向きを変える・見えない・制御の文字（改行とタブは別に扱う）。CLI の visible（src/cli/commands/common.ts）と同じ範囲。
const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f­​-‏‪-‮⁦-⁩﻿]/g;

// 見える形に直す。{text, hidden}（置き換えが在ったか）。multiline なら改行とタブを残し、空の行の連なりは 3 行目から「⏎ × N 行」にまとめる。
// 1 行なら改行を ⏎・タブを空白に。命令・出力・題・発言・名前は全部ここを通す。
function reveal(s, multiline = true) {
  let hidden = false;
  let t = String(s ?? "").replace(/\r\n/g, "\n").replace(HIDDEN, (ch) => {
    hidden = true;
    return `‹U+${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}›`;
  });
  if (!multiline) return { text: t.replace(/\n/g, "⏎").replace(/\t/g, " "), hidden };
  const out = [];
  let blank = 0;
  const flush = () => {
    if (blank > 2) out.push(`⏎ × ${blank - 2} 行`);
    blank = 0;
  };
  for (const line of t.split("\n")) {
    if (line.trim() === "") {
      blank++;
      if (blank <= 2) out.push(line);
      continue;
    }
    flush();
    out.push(line);
  }
  flush();
  t = out.join("\n");
  return { text: t, hidden };
}

const vis = (s) => reveal(s, false).text;   // 1 行の物（題・名前・ラベル）
const visBlock = (s) => reveal(s, true).text;   // 本文（行・知らせ）

let offset = 0;   // Server の今 − 手元の今（残り時間を Server の時計で数える）

function noteNow(v) {
  const n = Number(v);
  if (Number.isFinite(n) && n > 0) offset = n - Date.now();
}

const serverNow = () => Date.now() + offset;
const pad = (n) => String(n).padStart(2, "0");

function hhmm(ms) {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function when(ms) {
  const d = new Date(ms);
  const today = new Date();
  return d.toDateString() === today.toDateString() ? hhmm(ms) : `${d.getMonth() + 1}/${d.getDate()} ${hhmm(ms)}`;
}

function remain(expiresAt) {
  const left = Math.max(0, Math.floor((expiresAt - serverNow()) / 1000));
  return left === 0 ? "時間切れ" : `残り ${Math.floor(left / 60)}:${pad(left % 60)}`;
}

// 上の知らせ。見出し（sticky）の中に出し、下の物に重ねず押し下げる（Chrome のスクロールの固定で覆われないよう、伸びた分だけ戻す）。
// 消す時は下の物を動かさない（時間で消えた瞬間に、指の下の物をずらさない）。
// text は文字列か、部品の並び（誤りの符号を小さく添える時）。
function showMsg(text, kind = "error") {
  const el = document.getElementById("msg");
  pushDown(() => {
    fill(el, text);
    el.className = `msg ${kind}`;
    el.hidden = false;
  });
  clearTimeout(showMsg.t);
  showMsg.t = setTimeout(hideMsg, kind === "error" ? 8000 : 3000);
}

function hideMsg() {
  clearTimeout(showMsg.t);
  const el = document.getElementById("msg");
  if (!el.hidden) pushDown(() => { el.hidden = true; }, true);
}

function pushDown(change, stay = false) {
  const top = document.querySelector(".top");
  const view = document.getElementById("view");
  const h0 = top.offsetHeight;
  const y0 = view.getBoundingClientRect().top;
  change();
  const d = top.offsetHeight - h0;
  const fix = view.getBoundingClientRect().top - (stay ? y0 : y0 + d);
  if (d && fix && window.scrollY > 0) window.scrollBy(0, fix);
  document.documentElement.style.setProperty("--top-h", `${top.offsetHeight}px`);
}

// ---- API ----

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function api(method, path, body) {
  const init = { method, credentials: "same-origin", cache: "no-store", headers: {} };
  if (method !== "GET") {
    init.headers["Content-Type"] = "application/json";
    if (method !== "DELETE") init.body = JSON.stringify(body ?? {});
  }
  const res = await fetch(path, init);
  noteNow(res.headers.get("X-Server-Now"));
  const text = await res.text().catch(() => "");   // 204 でも読み切る（読まずに捨てると取り消しとして記録される）
  if (res.status === 204) return null;
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch { /* JSON でない */ }
  if (!res.ok) {
    const err = new ApiError(res.status, data?.error?.code ?? `http_${res.status}`, vis(data?.error?.message ?? `HTTP ${res.status}`));
    if (err.code === "device_required") revoke();
    throw err;
  }
  return data;
}

// 人に見せる誤りの文。繋がらない時は fetch の素の文（Failed to fetch）を出さない。誤りの符号（turn_active など）は括弧の小さい字に。
function errNodes(e) {
  return e instanceof ApiError ? [e.message, h("small", { class: "muted", text: `（${e.code}）` })] : ["Server に繋がりません"];
}

// 押したボタンを止めて API を呼び、誤りは上に出す。
async function act(button, fn, done) {
  if (button) button.disabled = true;
  try {
    const r = await fn();
    if (done) showMsg(done, "ok");
    return r;
  } catch (e) {
    showMsg(errNodes(e));
    return undefined;
  } finally {
    if (button) button.disabled = false;
  }
}

// ---- 決定のボタンの守り ----
// 決定のボタンには data-decide を付け、押せるかは syncDecide だけが決める（守りの時間・続きを開いたか・送っている最中）。

let guardUntil = 0;
let guardTimer = null;

function armGuard() {
  guardUntil = Date.now() + GUARD_MS;
  syncDecide();
  clearTimeout(guardTimer);
  guardTimer = setTimeout(syncDecide, GUARD_MS + 10);
}

function syncDecide() {
  const guarded = Date.now() < guardUntil;
  for (const b of document.querySelectorAll("[data-decide]")) b.disabled = guarded || b.dataset.ready !== "1" || b.dataset.busy === "1";
}

// ---- 手元の状態 ----

const S = {
  me: null,
  status: null,
  inbox: { waiting: [], info: [] },
  sessions: [],
  handled: new Set(),        // 片付いた知らせの id（取り直しの応答で戻さない）
  approvals: new Map(),      // id → Approval（SSE で届いた最新）
  cur: null,                 // 開いているセッション { id, session, turn, approvals, lines, minSeq, maxSeq, more }
  lastSeq: null,             // Last-Event-ID
  revoked: false,            // 登録が切れた（SSE の 403・device_required）
};

function level() {
  return S.revoked ? 0 : (S.me?.level ?? 0);
}

function revoke() {
  if (S.revoked) return;
  S.revoked = true;
  showMsg(REVOKED);
  render();
}

function setInbox(inbox) {
  const keep = (n) => !S.handled.has(n.id);
  S.inbox = { waiting: inbox.waiting.filter(keep), info: inbox.info.filter(keep) };
  for (const n of [...S.inbox.waiting, ...S.inbox.info]) if (n.approval) mergeApproval(n.approval);
}

// 承認は SSE の方が新しい事がある。決まった物を pending で上書きしない。
function mergeApproval(a) {
  const old = S.approvals.get(a.id);
  if (old && old.status !== "pending" && a.status === "pending") return old;
  S.approvals.set(a.id, a);
  return a;
}

function approvalOf(a) {
  return S.approvals.get(a.id) ?? a;
}

// 開いているセッションのカードの並び。出したカードは決まっても外さない（並びが詰まって、押した位置に次のカードが来ないように）。
// 新しい pending だけを後ろに足す。外すのは画面を開き直した時。
function mergeCurApprovals(c, pending) {
  for (const a of pending) if (!c.approvals.some((x) => x.id === a.id)) c.approvals.push(a);
  c.approvals = c.approvals.map(approvalOf);
}

function upsertSession(s) {
  const i = S.sessions.findIndex((x) => x.id === s.id);
  if (i >= 0) S.sessions[i] = s;
  else S.sessions.unshift(s);
  S.sessions.sort((a, b) => (a.display === "your_turn" ? 0 : 1) - (b.display === "your_turn" ? 0 : 1));
}

// ---- SSE ----

let refetchGen = 0;
let refetching = 0;          // 走っている取り直しの世代（0 = していない）
let held = [];               // 取り直しの間に届いたイベント

function onEvent(type, data, id) {
  if (type === "line" && id !== undefined) S.lastSeq = Math.max(S.lastSeq ?? 0, Number(id));
  if (type === "hello") {
    noteNow(data.server_now);
    if (S.lastSeq === null) S.lastSeq = data.line_seq;
    refetchAll();
    return;
  }
  if (refetching) held.push([type, data]);
  else apply(type, data);
}

function apply(type, data) {
  if (type === "line") {
    const c = S.cur;
    if (c && data.session_id === c.id && data.seq > c.maxSeq) {
      c.lines.push(data);
      c.maxSeq = data.seq;
      view.lineAdded?.(data);
    }
    return;
  }
  if (type === "session") {
    upsertSession(data);
    if (S.cur && S.cur.id === data.id) {
      S.cur.session = data;
      reloadCurSoon();
    }
  } else if (type === "approval") {
    const a = mergeApproval(data);
    for (const n of S.inbox.waiting) if (n.approval?.id === a.id) n.approval = a;
    if (S.cur && a.session_id === S.cur.id) mergeCurApprovals(S.cur, a.status === "pending" ? [a] : []);
  } else if (type === "notice") {
    if (data.handled) {
      S.handled.add(data.id);
      S.inbox.waiting = S.inbox.waiting.filter((n) => n.id !== data.id);
      S.inbox.info = S.inbox.info.filter((n) => n.id !== data.id);
    } else {
      inboxSoon();
    }
  } else if (type === "quota") {
    if (S.status) {
      const q = S.status.quotas.filter((x) => !(x.runtime === data.runtime && x.account === data.account && x.window === data.window));
      S.status.quotas = [...q, data];
    }
  } else if (type === "reset") {
    if (S.cur) loadCur(S.cur.id, "keep");
    return;
  }
  render();
}

async function refetchAll() {
  if (!refetching) held = [];   // 取り直しの途中の hello では、溜めた物を捨てない
  const gen = (refetching = ++refetchGen);
  try {
    const [me, status, inbox, sessions] = await Promise.all([api("GET", "/api/me"), api("GET", "/api/status"), api("GET", "/api/inbox"), api("GET", "/api/sessions")]);
    if (gen !== refetching) return;   // 後から始まった取り直しに任せる
    S.me = me;
    S.status = status;
    setInbox(inbox);
    S.sessions = sessions;
    if (S.cur) await catchUpCur(S.cur.id);
  } catch (e) {
    if (!(e instanceof ApiError)) setConn("down");
    else showMsg(`取り直せない: ${e.message}`);
  } finally {
    if (gen === refetching) {
      refetching = 0;
      const q = held;
      held = [];
      for (const [t, d] of q) apply(t, d);
      render();
    }
  }
}

let inboxTimer = null;
function inboxSoon() {
  clearTimeout(inboxTimer);
  inboxTimer = setTimeout(async () => {
    try {
      const [inbox, status] = await Promise.all([api("GET", "/api/inbox"), api("GET", "/api/status")]);
      setInbox(inbox);
      S.status = status;
      render();
    } catch { /* 次の hello で取り直す */ }
  }, 150);
}

let curTimer = null;
function reloadCurSoon() {
  clearTimeout(curTimer);
  const id = S.cur?.id;
  curTimer = setTimeout(async () => {
    if (!S.cur || S.cur.id !== id) return;
    try {
      const r = await api("GET", `/api/sessions/${id}`);
      if (!S.cur || S.cur.id !== id) return;
      S.cur.turn = r.turn ?? null;
      mergeCurApprovals(S.cur, r.approvals.map(mergeApproval).filter((a) => a.status === "pending"));
      render();
    } catch { /* 次の hello で取り直す */ }
  }, 150);
}

function setConn(c) {
  const el = document.getElementById("conn");
  el.textContent = { open: "接続", connecting: "接続中", down: "Server に繋がりません", denied: "登録が切れました" }[c] ?? c;
  el.className = `conn ${c}`;
}

let wake = null;   // 繋ぎ直しの待ちを今すぐ終える（表に戻った時）

function pause(ms) {
  return new Promise((r) => {
    const t = setTimeout(r, ms);
    wake = () => {
      clearTimeout(t);
      r();
    };
  });
}

async function stream() {
  let wait = 1000;
  for (;;) {
    const ac = new AbortController();
    let lastData = Date.now();
    const dog = setInterval(() => { if (Date.now() - lastData > 60_000) ac.abort(); }, 10_000);   // ping は 25 秒ごと
    let state = "down";
    try {
      setConn("connecting");
      const headers = { Accept: "text/event-stream" };
      if (S.lastSeq !== null) headers["Last-Event-ID"] = String(S.lastSeq);
      const res = await fetch("/api/events", { headers, credentials: "same-origin", cache: "no-store", signal: ac.signal });
      noteNow(res.headers.get("X-Server-Now"));
      if (res.status === 403) {
        state = "denied";
        revoke();
        throw new Error("403");
      }
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      setConn("open");
      wait = 1000;
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        lastData = Date.now();
        buf = (buf + value).replace(/\r\n?/g, "\n");
        let i;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          let event = "message", id, data = "";
          for (const line of block.split("\n")) {
            if (line.startsWith(":")) continue;
            const c = line.indexOf(":");
            const k = c < 0 ? line : line.slice(0, c);
            const v = c < 0 ? "" : line.slice(c + 1).replace(/^ /, "");
            if (k === "event") event = v;
            else if (k === "id") id = v;
            else if (k === "data") data += (data ? "\n" : "") + v;
          }
          if (!data) continue;
          try {
            onEvent(event, JSON.parse(data), id);
          } catch (e) {
            console.warn("SSE を当てられない", event, e);
          }
        }
      }
    } catch { /* 下で繋ぎ直す */ }
    clearInterval(dog);
    setConn(state);
    await pause(wait);
    wait = Math.min(wait * 2, 15_000);
  }
}

// 表に戻ったら、繋ぎ直しの待ちを飛ばし、すぐ取り直す（スマホは裏で SSE が止まる）。
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") return;
  wake?.();
  refetchAll();
});

// ---- 開いているセッション ----

// 開いた時: 最新の 100 行と、承認待ち。
async function loadCur(id, mode) {
  try {
    const [r, l] = await Promise.all([api("GET", `/api/sessions/${id}`), api("GET", `/api/sessions/${id}/lines?limit=100`)]);
    if (!S.cur || S.cur.id !== id) return;
    const lines = l.lines;
    const c = S.cur;
    c.session = r.session;
    c.turn = r.turn ?? null;
    mergeCurApprovals(c, r.approvals.map(mergeApproval).filter((a) => a.status === "pending"));
    Object.assign(c, { lines, more: l.more, minSeq: lines[0]?.seq ?? 0, maxSeq: lines.at(-1)?.seq ?? Math.max(c.maxSeq, 0) });
    render();
    view.linesReset?.(mode ?? "open");
  } catch (e) {
    if (S.cur?.id === id) S.cur.error = errNodes(e);
    render();
  }
}

// 繋ぎ直しの取り直し: 手元に在る行より後だけを足す（読んでいる位置を保つ）。間が大きければ読み直す。
async function catchUpCur(id) {
  const c = S.cur;
  if (!c.session) return loadCur(id);
  const [r, l] = await Promise.all([api("GET", `/api/sessions/${id}`), api("GET", `/api/sessions/${id}/lines?after=${c.maxSeq}&limit=500`)]);
  if (S.cur !== c) return;
  c.session = r.session;
  c.turn = r.turn ?? null;
  mergeCurApprovals(c, r.approvals.map(mergeApproval).filter((a) => a.status === "pending"));
  if (l.more) return loadCur(id, "keep");
  for (const line of l.lines) {
    if (line.seq <= c.maxSeq) continue;
    c.lines.push(line);
    c.maxSeq = line.seq;
    view.lineAdded?.(line);
  }
}

// ---- 表示 ----

function displayText(s) {
  const d = DISPLAY[s.display] ?? s.display;
  if (s.display === "quota_wait" && s.retry_due_at) return `${d}（${hhmm(s.retry_due_at)} ごろ再開）`;
  const det = s.detail ? DETAIL[s.detail] : null;
  return det && det !== d ? `${d}・${det}` : d;
}

function lineText(l) {
  let b = l.body ?? {};
  if (typeof b === "string") {
    try {
      b = JSON.parse(b);
    } catch {
      b = { text: b };
    }
  }
  if (l.kind === "tool") return `${b.name ?? "?"}: ${b.summary ?? ""}${b.ok === false ? "（失敗）" : ""}`;
  return typeof b.text === "string" ? b.text : JSON.stringify(b);
}

function badge(text, cls) {
  return h("span", { class: `badge ${cls ?? ""}`, text });
}

// 言い換え + 元の語を括弧の小さい字で。
function term(map, key) {
  const jp = map[key];
  return h("span", { class: "term" }, jp ?? vis(key), jp ? h("small", { class: "muted", text: `（${vis(key)}）` }) : null);
}

function section(title, ...kids) {
  return h("section", { class: "sec" }, h("h2", { text: title }), ...kids);
}

function empty(text) {
  return h("p", { class: "empty", text });
}

function sessionOf(id) {
  return S.sessions.find((s) => s.id === id) ?? (S.cur?.id === id ? S.cur.session : null);
}

// 命令の全文。Bash は command、ほかは入力を JSON で（description は別に出す）。
function commandText(a) {
  const input = { ...(a.input ?? {}) };
  if (typeof input.command === "string") return input.command;
  delete input.description;
  return JSON.stringify(input, null, 2);
}

// 命令の欄。見えない文字は見える形にして警告。長い物は先頭だけ出し、続きを開くまで決定のボタンを押させない（onOpen で知らせる）。
function commandBlock(text, onOpen) {
  const { text: shown, hidden } = reveal(text, true);
  const lineCount = shown.split("\n").length;
  const long = lineCount > LONG_LINES || shown.length > LONG_CHARS;
  const box = h("div", { class: "cmd-box" });
  if (hidden) box.append(h("p", { class: "hidden-warn", text: "見えない文字が含まれています（‹U+…› の形で出しています）。実際の並びはこの表示のとおりです。" }));
  if (long) box.append(h("p", { class: "cmd-stat", text: `全 ${lineCount} 行・${shown.length} 字` }));
  const pre = h("pre", { class: "cmd" });
  box.append(pre);
  if (!long) {
    pre.textContent = shown;
    return { el: box, opened: true };
  }
  const head = shown.split("\n").slice(0, LONG_LINES).join("\n").slice(0, LONG_CHARS);
  pre.textContent = `${head}\n…`;
  const more = h("button", { class: "btn", type: "button", text: `続きを開く（残り ${shown.length - head.length} 字）。開くまで決められません` });
  more.addEventListener("click", () => {
    pre.textContent = shown;
    more.remove();
    onOpen();
  });
  box.append(more);
  return { el: box, opened: false };
}

// この画面から送った質問の答え（id → answers）。Server は答えを返さないので、決まったカードに残すために手元で持つ。
const sentAnswers = new Map();

function statusText(a) {
  return (a.kind === "question" ? QUESTION_STATUS : APPROVAL_STATUS)[a.status] ?? a.status;
}

// 承認カード。決まった後も同じ位置・同じ高さの行で結果を出す（外さない）。
// 危険の印が在る物は、許すを押すと 2 段目の確認を別の位置（カードの上）に出す。onDecided は決めた（送れた）後に呼ぶ。
function approvalCard(a0, { link, onDecided } = {}) {
  const a = approvalOf(a0);
  const pending = a.status === "pending";
  const isQ = a.kind === "question";
  const card = h("article", { class: `card approval${a.danger ? " danger" : ""}${pending ? "" : " decided"}`, "data-approval": a.id });
  const confirmBox = h("div", { class: "confirm", hidden: true });
  const s = sessionOf(a.session_id);
  // 質問は道具名（AskUserQuestion）と型を出さない
  const head = h("div", { class: "card-head" },
    badge(isQ ? "質問" : "許可の確認"),
    a.danger ? badge("危険・戻せない", "red") : null,
    isQ ? null : h("span", { class: "rule" }, "型: ", term(RULE, a.rule)),
  );
  const timer = pending
    ? h("span", { class: "remain", "data-expires": String(a.expires_at), text: remain(a.expires_at) })
    : h("span", { class: "remain done", text: statusText(a) });
  card.append(confirmBox, head,
    h("p", { class: "ctx" }, h("strong", { text: s ? vis(s.title) : "セッション" }), h("span", { class: "muted", text: s ? ` ${vis(s.project.name)}` : "" })),
    h("p", { class: "tool" }, isQ ? null : [h("strong", { text: vis(a.tool) }), " "], timer));

  const ready = [];   // 続きを開くまで押せないボタン
  let answers = null;
  let opened = true;
  if (isQ) {
    answers = questionForm(a, pending ? null : (sentAnswers.get(a.id) ?? {}));
    card.append(answers.el);
  } else {
    if (a.summary && typeof a.input?.command !== "string" && a.summary !== a.tool) card.append(h("p", { class: "summary", text: vis(a.summary) }));
    const cmd = commandBlock(commandText(a), () => {
      for (const b of ready) b.dataset.ready = "1";
      syncDecide();
    });
    opened = cmd.opened;
    card.append(cmd.el);
    if (typeof a.input?.description === "string") {
      card.append(h("div", { class: "desc" }, h("p", { class: "desc-head", text: "基盤（AI）が書いた説明" }), h("p", { text: visBlock(a.input.description) })));
    }
    card.append(h("p", { class: "limit", text: LIMIT_NOTE }));
  }

  if (pending && level() < 2) card.append(h("p", { class: "note", text: S.revoked ? REVOKED : NEED_DEVICE }));
  if (pending && level() >= 2) {
    const mk = (text, cls) => {
      const b = h("button", { class: `btn ${cls}`, type: "button", text, "data-decide": "1" });
      b.dataset.ready = opened ? "1" : "0";
      ready.push(b);
      return b;
    };
    const deny = mk(isQ ? "答えない" : "断る", "");
    const allow = mk(isQ ? "答える" : "許す", a.danger ? "warn" : "primary");
    const decide = async (btn, body) => {
      if (Date.now() < guardUntil || btn.disabled) return;
      for (const b of ready) b.dataset.busy = "1";
      syncDecide();
      try {
        const r = await api("POST", `/api/approvals/${a.id}/decision`, body);
        if (body.answers) sentAnswers.set(a.id, body.answers);
        showMsg("送りました", "ok");
        mergeApproval(r);
        apply("approval", r);
        onDecided?.(r);
      } catch (e) {
        if (!(e instanceof ApiError)) showMsg("Server に繋がりません");
        else if (e.code !== "device_required") showMsg(errNodes(e));   // 登録が切れた時は revoke が出す
        if (e instanceof ApiError && e.code === "already_decided") api("GET", `/api/approvals/${a.id}`).then((r) => apply("approval", r), () => {});
      } finally {
        for (const b of ready) b.dataset.busy = "0";
        armGuard();
      }
    };
    deny.addEventListener("click", () => decide(deny, { behavior: "deny" }));
    allow.addEventListener("click", () => {
      if (Date.now() < guardUntil) return;
      const body = { behavior: "allow" };
      if (answers) {
        const got = answers.collect();
        if (!got) return showMsg("答えを選んでください");
        body.answers = got;
      }
      if (!a.danger) return decide(allow, body);
      // 2 段目: カードの上に確認を出す。押した位置には「やめる」が来る（2 度押しで通らない）
      if (!confirmBox.hidden) {
        confirmBox.hidden = true;
        allow.textContent = "許す";
        return;
      }
      const yes = mk("本当に許す", "red");
      yes.addEventListener("click", () => decide(yes, { ...body, confirm: true }));
      fill(confirmBox, h("p", { text: "戻せない操作です。命令の全文を読んでから、本当に許すか決めてください。" }), yes);
      confirmBox.hidden = false;
      allow.textContent = "やめる";
      confirmBox.scrollIntoView({ block: "nearest" });
      armGuard();
    });
    card.append(h("div", { class: "actions" }, deny, allow));
  } else if (!pending) {
    // 決定のボタンと同じ高さの行に結果を出す（カードの高さを変えない）
    card.append(h("div", { class: "actions" }, h("p", { class: "decided-row", text: `${statusText(a)}${a.decided_at ? `（${hhmm(a.decided_at)}）` : ""}` })));
  }
  if (link) card.append(h("p", {}, h("a", { class: "link", href: `#/s/${a.session_id}`, text: "セッションを開く" })));
  return card;
}

// 質問の欄。given（決まった後: 問いの文 → 答え）が在れば、選んだ答えを残して入力を止める。
// 決まったカードを畳んだ 1 行: 道具名（質問は「質問」）・要点・結果。質問の要点は選んだ答え（切らずに折り返す）。
function decidedRow(a) {
  const isQ = a.kind === "question";
  const given = sentAnswers.get(a.id);
  const gist = isQ ? (given ? Object.values(given).flat().join(", ") : "") : commandText(a).split("\n")[0];
  return h("article", { class: "card approval decided folded", "data-approval": a.id },
    h("p", { class: "folded-row" },
      h("strong", { class: "folded-tool", text: isQ ? "質問" : vis(a.tool) }),
      h("span", { class: `folded-gist${isQ ? " answer" : ""}`, text: vis(gist) }),
      h("span", { class: "folded-result", text: `${statusText(a)}${a.decided_at ? `（${hhmm(a.decided_at)}）` : ""}` })));
}

function questionForm(a, given) {
  const qs = Array.isArray(a.questions) ? a.questions : [];
  const parts = qs.map((q, qi) => {
    const name = `q-${a.id}-${qi}`;
    const got = given ? [given[q.question] ?? []].flat().map(String) : [];
    const labels = (q.options ?? []).map((o) => o.label);
    const opts = (q.options ?? []).map((o) =>
      h("label", { class: "opt" },
        h("input", { type: q.multiSelect ? "checkbox" : "radio", name, value: o.label, checked: got.includes(o.label) }),
        h("span", { class: "opt-text" }, h("strong", { text: vis(o.label) }), o.description ? h("span", { class: "opt-desc", text: vis(o.description) }) : null)));
    const free = got.filter((v) => !labels.includes(v)).join(", ");
    const other = h("input", { type: "text", class: "input", placeholder: given ? "" : "ほかの答え（書けばこちらを使う）", "aria-label": "ほかの答え", value: free });
    const el = h("fieldset", { class: "question", disabled: Boolean(given) },
      h("legend", { text: vis(q.header || "質問") }), h("p", { class: "pre", text: visBlock(q.question) }), opts, other);
    return { q, el, name, other };
  });
  return {
    el: h("div", {}, parts.map((p) => p.el)),
    collect() {
      const out = {};
      for (const p of parts) {
        const free = p.other.value.trim();
        const picked = [...p.el.querySelectorAll(`input[name="${p.name}"]:checked`)].map((i) => i.value);
        const v = free ? [free] : picked;
        if (v.length === 0) return null;
        out[p.q.question] = v;
      }
      return out;
    },
  };
}

function noticeCard(n) {
  const a = n.approval ? approvalOf(n.approval) : null;
  const card = h("article", { class: `card notice${a?.danger ? " danger" : ""}` });
  const head = h("div", { class: "card-head" }, badge(NOTICE[n.kind] ?? n.kind, n.kind === "failed" || n.kind === "interrupted" ? "red" : ""));
  if (a) {
    if (a.danger) head.append(badge("危険", "red"));
    head.append(a.status === "pending"
      ? h("span", { class: "remain", "data-expires": String(a.expires_at), text: remain(a.expires_at) })
      : h("span", { class: "remain done", text: statusText(a) }));
  }
  head.append(h("span", { class: "time", text: when(n.created_at) }));
  card.append(head);
  if (n.session) card.append(h("p", { class: "title" }, h("strong", { text: vis(n.session.title) }), h("span", { class: "muted", text: ` ${vis(n.session.project.name)}・${vis(n.session.server.name)}` })));
  card.append(h("p", { class: "body pre", text: visBlock(n.body) }));
  const actions = h("div", { class: "actions" });
  if (a && a.status === "pending") actions.append(h("a", { class: "btn primary", href: `#/a/${a.id}`, text: a.kind === "question" ? "答える" : "見て決める" }));
  else {
    const ack = h("button", { class: "btn", type: "button", text: "片付ける" });
    ack.addEventListener("click", async () => {
      const r = await act(ack, () => api("POST", `/api/notices/${n.id}/ack`));
      if (r !== undefined) apply("notice", { id: n.id, handled: true });
    });
    actions.append(ack);
  }
  if (n.session) actions.append(h("a", { class: "btn", href: `#/s/${n.session.id}`, text: "セッション" }));
  card.append(actions);
  return card;
}

function statusLine() {
  const st = S.status;
  if (!st) return h("p", { class: "status muted", text: "読み込み中…" });
  const c = st.counts;
  const parts = [`Server: ${vis(st.server.name)}`, `実行中 ${c.running}`, `順番待ち ${c.queued}`, `枠待ち ${c.quota_wait}`];
  const warn = [];
  for (const q of st.quotas) if (q.status !== "allowed") warn.push(`${vis(q.runtime)} の枠: ${q.status === "rejected" ? "上限" : "残り少"}${q.resets_at ? `（${hhmm(q.resets_at)} に解ける）` : ""}`);
  for (const s of st.signin) if (!s.signed_in) warn.push(`${vis(s.runtime)}: サインインが切れている`);
  return h("div", { class: "status" }, h("p", { text: parts.join("・") }), warn.map((w) => h("p", { class: "warn", text: w })));
}

// ---- 画面 ----

let view = {};   // 今の画面 { update, lineAdded, linesReset, scrolled }
const root = () => document.getElementById("view");

function viewInbox() {
  const box = h("div");
  fill(root(), box);
  return {
    update() {
      const { waiting, info } = S.inbox;
      fill(box,
        statusLine(),
        level() < 2 && S.me ? h("p", { class: "note", text: S.revoked ? REVOKED : NEED_DEVICE }) : null,
        section(`待っている物（${waiting.length}）`, waiting.length ? waiting.map(noticeCard) : empty("あなたの番はありません")),
        section(`知らせ（${info.length}）`, info.length ? info.map(noticeCard) : empty("知らせはありません")),
      );
    },
  };
}

function viewSessions() {
  const box = h("div");
  fill(root(), box);
  return {
    update() {
      fill(box, section(`セッション（${S.sessions.length}）`,
        S.sessions.length === 0 ? empty("まだありません。「新しく」から始めます。") : h("ul", { class: "list" }, S.sessions.map((s) =>
          h("li", {}, h("a", { class: `row${s.display === "your_turn" ? " hot" : ""}`, href: `#/s/${s.id}` },
            h("span", { class: "row-top" }, h("strong", { class: "row-title", text: vis(s.title) }), badge(displayText(s), s.display === "your_turn" ? "red" : s.display)),
            h("span", { class: "muted row-sub", text: `${vis(s.project.name)}・${vis(s.runtime)}${s.pending_approvals ? `・承認 ${s.pending_approvals}` : ""}` }),
            s.last_line ? h("span", { class: "row-last", text: vis(lineText(s.last_line)) }) : null))))));
    },
  };
}

function lineEl(l) {
  return h("li", { class: `line ${l.kind}${l.kind === "tool" && l.body?.ok === false ? " bad" : ""}` },
    h("span", { class: "line-kind", text: `${LINE_KIND[l.kind] ?? l.kind} ${hhmm(l.created_at)}` }),
    h("span", { class: "line-text", text: visBlock(lineText(l)) }));
}

// セッションの画面。並びは「題・流れ・カード・帯・状態の行・入力欄」（カードは最新の行と入力欄の間）。
// 新しい承認待ちが来た時、最下部の近くに居ればカードの頭へ寄せ、離れていれば動かさずに帯（承認待ち N 件 → 見る）を出す。
function viewSession(id) {
  S.cur = { id, session: null, turn: null, approvals: [], lines: [], minSeq: 0, maxSeq: 0, more: false };
  const head = h("div", { class: "s-head" });
  const cards = h("div", { class: "cards" });
  const band = h("button", { class: "band", type: "button", hidden: true });
  const bar = h("div", { class: "state-bar" });
  const older = h("button", { class: "btn small", type: "button", text: "もっと前", hidden: true });
  const list = h("ol", { class: "lines" });
  const text = h("textarea", { class: "input", rows: "3", placeholder: "発言", "aria-label": "発言" });
  const send = h("button", { class: "btn primary", type: "submit", text: "送る" });
  const form = h("form", { class: "composer" }, text, send);
  let sending = false;
  // 生きたターンが在る間は送れない（送ると turn_active）。書いた本文は残す
  const busy = () => BUSY.includes(S.cur?.session?.status);
  const syncSend = () => {
    send.disabled = sending || busy();
    text.placeholder = busy() ? "実行中は送れません" : "発言";
  };
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!text.value.trim() || sending || busy()) return;
    sending = true;
    follow = false;   // 前の決定の後の追いかけを、次の発言に持ち越さない
    syncSend();
    let sent = false;
    try {
      await api("POST", `/api/sessions/${id}/messages`, { text: text.value });
      text.value = "";
      sent = true;
      // 決まったカードは、次の発言を送れた時に外す
      if (S.cur?.id === id) S.cur.approvals = S.cur.approvals.filter((a) => approvalOf(a).status === "pending");
    } catch (err) {
      showMsg(errNodes(err));
    } finally {
      sending = false;
      render();
      if (sent && S.cur?.id === id) toBottom();
    }
  });
  older.addEventListener("click", async () => {
    const c = S.cur;
    const r = await act(older, () => api("GET", `/api/sessions/${id}/lines?before=${c.minSeq}&limit=100`));
    if (!r || S.cur !== c) return;
    c.lines = [...r.lines, ...c.lines];
    c.minSeq = r.lines[0]?.seq ?? c.minSeq;
    c.more = r.more;
    list.prepend(...r.lines.map(lineEl));
    older.hidden = !c.more;
  });
  fill(root(), head, h("section", { class: "sec" }, h("h2", { text: "流れ" }), older, list), cards, band, bar, form);
  loadCur(id);

  let cardsShown = [];
  let cardsLevel = null;
  let opened = false;        // 最初の読み込みが済んだ（その時の承認待ちは「新しい」に数えない）
  const seen = new Set();    // 出した事の在る承認待ちの id
  let bandOn = false;
  let follow = false;        // 決めた後、結果の行を追う（上へ戻されたら止める）
  let followY = 0;
  const nearBottom = (px) => window.innerHeight + window.scrollY >= document.body.scrollHeight - px;
  const toBottom = () => window.scrollTo(0, document.body.scrollHeight);
  // 最新の行が見える所まで下げる（決まったカードが行と入力欄の間に残るので、最下部だけでは行が隠れる）
  const toLatest = () => {
    toBottom();
    const last = list.lastElementChild;
    if (last && last.getBoundingClientRect().top < document.querySelector(".top").offsetHeight) last.scrollIntoView({ block: "end" });
    followY = window.scrollY;
  };
  const firstPending = () => cards.querySelector("article.approval:not(.decided)");
  const onScreen = (el) => {
    const r = el.getBoundingClientRect();
    return r.top < window.innerHeight && r.bottom > 0;
  };
  // カードの頭へ寄せる。寄せた直後は、指の下に来た決定のボタンを押させない
  const showCard = (el) => {
    el.scrollIntoView({ block: "start" });
    bandOn = false;
    band.hidden = true;
    armGuard();
  };
  const syncBand = () => {
    const pend = cards.querySelectorAll("article.approval:not(.decided)");
    if (pend.length === 0 || pend[0].getBoundingClientRect().top < window.innerHeight - 60) bandOn = false;
    band.hidden = !bandOn;
    if (bandOn) band.textContent = `承認待ち ${pend.length} 件 → 見る`;
  };
  band.addEventListener("click", () => {
    const el = firstPending();
    if (el) showCard(el);
  });
  // 決めた後: まだ待っている物が在れば動かさない（押した位置に次のカードを動かさない）。無ければ結果の行を追う
  const onDecided = () => {
    if (S.cur?.id !== id || firstPending()) return;
    follow = true;
    toLatest();
  };
  // 状態と次の操作（入力欄の上の 1 行）
  const stateBar = (c) => {
    const s = c.session;
    const t = c.turn;
    const idle = s.status === "idle";
    let label = "待機";
    let cls = "";
    let hint = null;
    let op = null;
    if (s.status === "running" || s.status === "queued") {
      label = s.status === "running" ? "実行中" : "順番待ち";
      cls = "running";
      op = ["止める", "stop", "quiet-red"];
    } else if (s.status === "waiting_approval") {
      label = "承認待ち";
      cls = "red";
      hint = "上のカードで決めます";
    } else if (s.status === "quota_wait") {
      label = s.retry_due_at ? `枠待ち（${hhmm(s.retry_due_at)} ごろ再開）` : "枠待ち";
      cls = "quota_wait";
    } else if (s.status === "failed" || (idle && t?.status === "failed")) {
      label = "失敗";
      cls = "failed";
      op = ["続ける", "continue", "primary"];
    } else if (s.status === "interrupted" || (idle && (t?.status === "interrupted" || t?.status === "stopped"))) {
      label = "中断";
      cls = "failed";
      op = ["続ける", "continue", "primary"];
    } else if (idle && t?.status === "done") {
      label = "完了";
    }
    let btn = null;
    if (op) {
      // 決定のボタンと同じ守りに入れる（カードを決めた直後に、寄った先のこのボタンを押させない）
      btn = h("button", { class: `btn ${op[2]}`, type: "button", text: op[0], "data-decide": "1", "data-ready": "1" });
      btn.addEventListener("click", () => act(btn, () => api("POST", `/api/sessions/${id}/${op[1]}`)));
    }
    return [h("span", { class: "state-label" }, badge(label, cls), hint ? h("span", { class: "muted", text: ` ${hint}` }) : null), btn];
  };
  // 上限を超えた古い行を外す（読んでいる位置がずれないように、外した高さだけ戻す）
  const trim = () => {
    const c = S.cur;
    let removed = 0;
    while (list.childElementCount > LINES_MAX) {
      removed += list.firstElementChild.getBoundingClientRect().height;
      list.firstElementChild.remove();
      c.lines.shift();
    }
    if (removed) {
      c.minSeq = c.lines[0]?.seq ?? c.minSeq;
      c.more = true;
      older.hidden = false;
      window.scrollBy(0, -removed);
    }
  };
  return {
    // open: 承認待ちが在ればカードを見せ、無ければ最下部。keep: 最下部に居た時だけ最下部、ほかは位置を保つ。
    linesReset(mode) {
      const stick = nearBottom(120);
      const y = window.scrollY;
      fill(list, ...S.cur.lines.map(lineEl));
      older.hidden = !S.cur.more;
      if (!opened) {
        opened = true;
        for (const a of cardsShown) if (a.status === "pending") seen.add(a.id);
      }
      if (mode === "open") {
        const pending = firstPending();
        if (pending) showCard(pending);
        else toBottom();
      } else if (stick) toBottom();
      else window.scrollTo(0, y);
      syncBand();
    },
    // 承認待ちのカードが画面に在る間は、行が足されてもカードを動かさない（画面の外へ押し出さない）
    lineAdded(l) {
      const stick = nearBottom(120);
      const pend = firstPending();
      const keep = pend && onScreen(pend) ? pend.getBoundingClientRect().top : null;
      list.append(lineEl(l));
      trim();
      if (keep !== null) {
        const d = pend.getBoundingClientRect().top - keep;
        if (d) window.scrollBy(0, d);
      } else if (!pend && follow) toLatest();
      else if (!pend && stick) toBottom();
      syncBand();
    },
    scrolled() {
      if (follow && window.scrollY < followY - 50) follow = false;
      syncBand();
    },
    update() {
      const c = S.cur;
      syncSend();
      if (!c.session) {
        fill(head, h("p", { class: "muted" }, c.error ? ["読めない: ", c.error] : "読み込み中…"));
        return;
      }
      const s = c.session;
      const btns = h("div", { class: "actions head-actions" });
      const post = (label, path, cls) => {
        const b = h("button", { class: `btn ${cls ?? ""}`, type: "button", text: label });
        b.addEventListener("click", () => act(b, () => api("POST", `/api/sessions/${id}/${path}`)));
        btns.append(b);
      };
      if (STOPPABLE.includes(s.status)) post("止める", "stop", "quiet-red");
      if (s.status === "quota_wait") post("やり直さない", "cancel-retry");
      if (RESUMABLE.includes(s.status) || (c.turn && RESUMABLE.includes(c.turn.status) && s.status === "idle")) post("続ける", "continue", "primary");
      for (const n of [...S.inbox.waiting, ...S.inbox.info]) {
        if (n.session?.id !== id || (n.approval && approvalOf(n.approval).status === "pending")) continue;
        const b = h("button", { class: "btn", type: "button", text: `片付ける（${NOTICE[n.kind] ?? n.kind}）` });
        b.addEventListener("click", async () => {
          const r = await act(b, () => api("POST", `/api/notices/${n.id}/ack`));
          if (r !== undefined) apply("notice", { id: n.id, handled: true });
        });
        btns.append(b);
      }
      fill(head,
        h("h1", { class: "s-title", text: vis(s.title) }),
        h("p", { class: "muted", text: `${vis(s.project.name)}・${vis(s.runtime)}・${vis(s.server.name)}` }),
        h("p", {}, badge(displayText(s), s.display === "your_turn" ? "red" : s.display),
          c.turn?.error_kind ? h("span", { class: "muted" }, " 誤りの種類: ", term(ERROR_KIND, c.turn.error_kind)) : null),
        btns.childElementCount ? btns : null,
      );
      fill(bar, stateBar(c));
      // 承認が変わった時だけ描き直す（押しかけの 2 段目を消さない）。描き直したら決定のボタンを少しの間止める
      const shown = c.approvals.map(approvalOf);
      if (shown.length !== cardsShown.length || shown.some((a, i) => a !== cardsShown[i]) || cardsLevel !== level()) {
        // 待ちのカードが既に画面に在れば寄せない（見ているカードを上へ押し出さない）
        const stick = nearBottom(NEAR_PX) && ![...cards.querySelectorAll("article.approval:not(.decided)")].some(onScreen);
        cardsShown = shown;
        cardsLevel = level();
        // 待ちが 0 件なら、決まったカードは 1 行に畳む（状態の行と入力欄を画面に戻す）。待ちが在る間は高さを変えない
        const fold = !shown.some((a) => a.status === "pending");
        fill(cards, ...shown.map((a) => (fold ? decidedRow(a) : approvalCard(a, { onDecided }))));
        armGuard();
        const fresh = opened ? shown.filter((a) => a.status === "pending" && !seen.has(a.id)) : [];
        for (const a of shown) if (a.status === "pending") seen.add(a.id);
        if (fresh.length) {
          follow = false;
          if (stick) showCard(cards.querySelector(`[data-approval="${fresh[0].id}"]`));
          else bandOn = true;
        }
      }
      syncBand();
    },
  };
}

function viewApproval(id) {
  const box = h("div", {}, h("p", { class: "muted", text: "読み込み中…" }));
  const back = h("p", { hidden: true });   // 決めた後: あなたの番に戻る（残り N）
  fill(root(), box, back);
  let a = null;
  api("GET", `/api/approvals/${id}`).then((r) => {
    a = mergeApproval(r);
    render();
  }, (e) => fill(box, h("p", { class: "warn" }, "読めない: ", errNodes(e))));
  let shown = null;
  let shownLevel = null;
  return {
    update() {
      if (!a) return;
      const cur = approvalOf(a);
      back.hidden = cur.status === "pending";
      if (!back.hidden) {
        const left = S.inbox.waiting.filter((n) => n.approval?.id !== id).length;
        fill(back, h("a", { class: "btn primary", href: "#/", text: `あなたの番に戻る（残り ${left}）` }));
      }
      if (shown === cur && shownLevel === level()) return;   // 押しかけの 2 段目を消さない
      shown = cur;
      shownLevel = level();
      fill(box, approvalCard(cur, { link: true }));
      armGuard();
    },
  };
}

function viewNew() {
  const sel = h("select", { class: "input", "aria-label": "プロジェクト", required: true });
  const where = h("p", { class: "muted path small" });
  const title = h("input", { class: "input", type: "text", placeholder: "題（空なら発言の頭から）", "aria-label": "題" });
  const text = h("textarea", { class: "input", rows: "5", placeholder: "最初の発言", "aria-label": "最初の発言", required: true });
  const model = h("input", { class: "input", type: "text", placeholder: "モデル（空なら既定）", "aria-label": "モデル" });
  const effort = h("select", { class: "input", "aria-label": "考える深さ" },
    h("option", { value: "", text: "既定" }), ["low", "medium", "high", "xhigh", "max"].map((e) => h("option", { value: e, text: e })));
  const go = h("button", { class: "btn primary", type: "submit", text: "始める" });
  const form = h("form", { class: "form" },
    h("label", { class: "field" }, h("span", { text: "プロジェクト" }), sel), where,
    h("label", { class: "field" }, h("span", { text: "題" }), title),
    h("label", { class: "field" }, h("span", { text: "最初の発言" }), text),
    h("details", {}, h("summary", { text: "モデルと考える深さ（後から変えられない）" }),
      h("label", { class: "field" }, h("span", { text: "モデル" }), model),
      h("label", { class: "field" }, h("span", {}, "考える深さ", h("small", { class: "muted", text: " effort" })), effort)),
    go);
  const note = h("div");
  fill(root(), section("新しいセッション", note, form));
  let projects = [];
  const showPath = () => {
    const p = projects.find((x) => x.id === sel.value);
    where.textContent = p ? vis(p.path) : "";
  };
  sel.addEventListener("change", showPath);
  api("GET", "/api/projects").then((ps) => {
    projects = ps;
    fill(sel, ...ps.map((p) => h("option", { value: p.id, text: vis(p.name) })));
    fill(note, ps.length ? null : h("p", { class: "note", text: "プロジェクトがありません。設定で登録します。" }));
    go.disabled = ps.length === 0;
    showPath();
  }, (e) => showMsg(errNodes(e)));
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const body = { project_id: sel.value, text: text.value };
    if (title.value.trim()) body.title = title.value;
    if (model.value.trim()) body.model = model.value;
    if (effort.value) body.effort = effort.value;
    const r = await act(go, () => api("POST", "/api/sessions", body));
    if (r) location.hash = `#/s/${r.session.id}`;
  });
  return {};
}

function lines(v) {
  return v.split("\n").map((s) => s.trim()).filter(Boolean);
}

function policyForm(p, can) {
  const pol = p.policy ?? {};
  const edit = h("input", { type: "checkbox", checked: pol.edit_in_cwd !== false, disabled: !can });
  const bash = h("textarea", { class: "input", rows: "3", placeholder: "例: npm test（1 行に 1 つ）", "aria-label": "通す命令", value: (pol.bash_allow ?? []).join("\n"), disabled: !can });
  const tools = h("textarea", { class: "input", rows: "2", placeholder: "例: WebFetch（1 行に 1 つ）", "aria-label": "通す道具", value: (pol.tools_allow ?? []).join("\n"), disabled: !can });
  const save = h("button", { class: "btn primary", type: "submit", text: "保存", disabled: !can });
  const form = h("form", { class: "card form" },
    h("p", {}, h("strong", { text: vis(p.name) }), " ", h("span", { class: "muted path", text: vis(p.path) })),
    h("label", { class: "check" }, edit, h("span", { text: "フォルダの中の編集を確認なしで通す" })),
    h("label", { class: "field" }, h("span", { text: "通す命令（命令 + 副コマンド）" }), bash),
    h("label", { class: "field" }, h("span", { text: "通す道具" }), tools),
    h("p", { class: "limit", text: LIMIT_NOTE }),
    save);
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const policy = { edit_in_cwd: edit.checked, bash_allow: lines(bash.value), tools_allow: lines(tools.value) };
    await act(save, () => api("PATCH", `/api/projects/${p.id}`, { policy }), "保存しました");
  });
  return form;
}

function viewSettings() {
  const me = h("div");
  const devs = h("div");
  const projs = h("div");
  const name = h("input", { class: "input", type: "text", placeholder: "名前", "aria-label": "プロジェクトの名前" });
  const path = h("input", { class: "input", type: "text", placeholder: "フォルダの絶対パス", "aria-label": "フォルダの絶対パス", autocapitalize: "off", spellcheck: "false" });
  const add = h("button", { class: "btn primary", type: "submit", text: "登録" });
  const addForm = h("form", { class: "form" }, h("label", { class: "field" }, h("span", { text: "名前" }), name), h("label", { class: "field" }, h("span", { text: "フォルダ" }), path), add);
  fill(root(), section("この端末", me), section("端末", devs), section("プロジェクトと許可の組", projs), section("プロジェクトを登録", addForm));

  const load = async () => {
    const can = level() >= 2;
    fill(me, can ? h("p", { text: `登録済み: ${vis(S.me.device?.label ?? "")}` }) : h("p", { class: "note", text: S.revoked ? REVOKED : NEED_DEVICE }));
    add.disabled = !can;
    try {
      const ps = await api("GET", "/api/projects");
      fill(projs, ...(ps.length ? ps.map((p) => policyForm(p, can)) : [empty("まだありません")]));
    } catch (e) {
      fill(projs, h("p", { class: "warn" }, errNodes(e)));
    }
    if (!can) {
      fill(devs, empty("端末の一覧は、登録した端末で見られます"));
      return;
    }
    try {
      const ds = await api("GET", "/api/devices");
      fill(devs, h("ul", { class: "list" }, ds.map((d) => {
        const rm = h("button", { class: "btn small red", type: "button", text: "失効" });
        rm.addEventListener("click", async () => {
          if (!confirm(`端末「${vis(d.label)}」を失効させますか`)) return;
          if ((await act(rm, () => api("DELETE", `/api/devices/${d.id}`), "失効させました")) !== undefined) load();
        });
        return h("li", { class: "row dev" },
          h("span", {}, h("strong", { text: vis(d.label) }), d.current ? badge("この端末") : null,
            h("span", { class: "muted", text: ` 登録 ${when(d.created_at)}${d.last_seen_at ? `・最後 ${when(d.last_seen_at)}` : ""}` })), rm);
      })));
    } catch (e) {
      fill(devs, h("p", { class: "warn" }, errNodes(e)));
    }
  };
  addForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const r = await act(add, () => api("POST", "/api/projects", { name: name.value, path: path.value }), "登録しました");
    if (r) {
      name.value = "";
      path.value = "";
      load();
    }
  });
  let loaded = false;
  return {
    update() {
      if (loaded || !S.me) return;
      loaded = true;
      load();
    },
  };
}

// #pair=<合言葉>（SSH 先の san device pair が出す URL）。合言葉は URL から先に消し、メモリにだけ持つ。
function viewPair(code) {
  const label = h("input", { class: "input", type: "text", value: /iPhone|iPad/.test(navigator.userAgent) ? "iPhone" : /Android/.test(navigator.userAgent) ? "Android" : "ブラウザ", "aria-label": "端末の名前", maxlength: "64" });
  const go = h("button", { class: "btn primary", type: "submit", text: "この端末を登録" });
  const form = h("form", { class: "form" },
    h("p", { text: "この端末を登録すると、承認と設定の変更ができるようになります。合言葉は 1 回きり・10 分で切れます。" }),
    h("label", { class: "field" }, h("span", { text: "端末の名前" }), label), go);
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const r = await act(go, () => api("POST", "/api/devices/pair", { code, label: label.value }), "登録しました");
    if (r !== undefined) {
      S.revoked = false;
      S.me = await api("GET", "/api/me").catch(() => S.me);
      keepMsg = true;
      location.hash = "#/";
    }
  });
  fill(root(), section("端末の登録", form));
  return {};
}

let pairCode = null;
let keepMsg = false;   // 次の画面の移りで上の知らせを消さない（登録しました、など移る前に出す物）

function route() {
  const hash = location.hash;
  const m = /^#pair=([A-Za-z0-9_-]{1,64})$/.exec(hash);
  if (m) {
    pairCode = m[1];
    history.replaceState(null, "", `${location.pathname}#/pair`);
  }
  const path = location.hash.replace(/^#/, "") || "/";
  let tab = "inbox";
  if (path !== "/pair") pairCode = null;
  if (S.cur && !path.startsWith(`/s/${S.cur.id}`)) S.cur = null;
  if (keepMsg) keepMsg = false;
  else hideMsg();   // 画面を移ったら上の知らせを消す
  let r;
  if (path === "/pair" && pairCode) {
    r = viewPair(pairCode);
    tab = "settings";
  } else if (path === "/sessions") {
    r = viewSessions();
    tab = "sessions";
  } else if (/^\/s\/[a-z0-9]+$/.test(path)) {
    r = viewSession(path.slice(3));
    tab = "sessions";
  } else if (/^\/a\/[a-z0-9]+$/.test(path)) {
    r = viewApproval(path.slice(3));
  } else if (path === "/new") {
    r = viewNew();
    tab = "new";
  } else if (path === "/settings") {
    r = viewSettings();
    tab = "settings";
  } else {
    r = viewInbox();
  }
  view = r;
  for (const a of document.querySelectorAll(".tabs a")) a.setAttribute("aria-current", a.dataset.tab === tab ? "page" : "false");
  window.scrollTo(0, 0);
  render();
  armGuard();
}

const TITLE = document.title;

function render() {
  const n = S.inbox.waiting.length;
  document.getElementById("inbox-count").textContent = n ? ` ${n}` : "";
  // タブの題の頭に、承認待ち・質問の件数
  const asks = S.inbox.waiting.filter((x) => x.approval && approvalOf(x.approval).status === "pending").length;
  document.title = asks ? `(${asks}) ${TITLE}` : TITLE;
  view.update?.();
  syncDecide();
}

// 残り時間を 1 秒ごとに書き直す（描き直さない）。
setInterval(() => {
  for (const el of document.querySelectorAll("[data-expires]")) el.textContent = remain(Number(el.dataset.expires));
}, 1000);

window.addEventListener("hashchange", route);
window.addEventListener("scroll", () => view.scrolled?.(), { passive: true });
document.documentElement.style.setProperty("--top-h", `${document.querySelector(".top").offsetHeight}px`);
route();
stream();
