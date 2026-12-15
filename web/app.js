// 仮の Web（docs/design/m1-core.md §4・§9。issue #25）。ビルド無し・依存無し。本番の画面は #26。
// API（/api）だけを使う。命令・出力・題などの文字列は必ず textContent で入れる（innerHTML を使わない）。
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
const APPROVAL_STATUS = { pending: "待っている", allowed: "許した", denied: "断った", expired: "時間切れ", cancelled: "取り消し" };
const LINE_KIND = { user: "あなた", assistant: "返事", tool: "道具", system: "記録" };
const LIMIT_NOTE = "許可の組に実行系（npm run・node・make など）を入れるのは、その作業フォルダを信頼する事と同じです。フォルダの中の編集は確認なしで通るので、scripts を書き換えてから許可済みの命令を走らせれば、任意の命令に届きます。";
const NEED_DEVICE = "承認と設定の変更には、この端末の登録が要ります（SSH 先で san device pair を実行し、出た URL をこの端末で開く）。";
const RESUMABLE = ["interrupted", "failed", "stopped"];
const STOPPABLE = ["queued", "running", "waiting_approval", "quota_wait"];

// ---- 部品 ----

// 要素を作る。文字列の子は text node（HTML として読まない）。
function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k === "text") el.textContent = String(v);
    else if (k === "on") for (const [ev, fn] of Object.entries(v)) el.addEventListener(ev, fn);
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

function showMsg(text, kind = "error") {
  const el = document.getElementById("msg");
  el.textContent = text;
  el.className = `msg ${kind}`;
  el.hidden = false;
  clearTimeout(showMsg.t);
  showMsg.t = setTimeout(() => { el.hidden = true; }, kind === "error" ? 8000 : 3000);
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
  if (!res.ok) throw new ApiError(res.status, data?.error?.code ?? `http_${res.status}`, data?.error?.message ?? `HTTP ${res.status}`);
  return data;
}

// 押したボタンを止めて API を呼び、誤りは上に出す。
async function act(button, fn, done) {
  if (button) button.disabled = true;
  try {
    const r = await fn();
    if (done) showMsg(done, "ok");
    return r;
  } catch (e) {
    showMsg(e instanceof ApiError ? `${e.message}（${e.code}）` : `繋がらない: ${e.message}`);
    return undefined;
  } finally {
    if (button) button.disabled = false;
  }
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
  conn: "connecting",
};

function level() {
  return S.me?.level ?? 0;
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
    if (S.cur && a.session_id === S.cur.id) {
      S.cur.approvals = S.cur.approvals.filter((x) => x.id !== a.id);
      if (a.status === "pending") S.cur.approvals.push(a);
    }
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
    if (S.cur) loadCur(S.cur.id);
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
    if (S.cur) await loadCur(S.cur.id, true);
  } catch (e) {
    showMsg(`取り直せない: ${e.message}`);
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
      S.cur.approvals = r.approvals.map(mergeApproval).filter((a) => a.status === "pending");
      render();
    } catch { /* 次の hello で取り直す */ }
  }, 150);
}

function setConn(c) {
  S.conn = c;
  const el = document.getElementById("conn");
  el.textContent = c === "open" ? "接続" : c === "connecting" ? "接続中" : "切断・繋ぎ直し中";
  el.className = `conn ${c}`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function stream() {
  let wait = 1000;
  for (;;) {
    const ac = new AbortController();
    let lastData = Date.now();
    const dog = setInterval(() => { if (Date.now() - lastData > 60_000) ac.abort(); }, 10_000);   // ping は 25 秒ごと
    try {
      setConn("connecting");
      const headers = { Accept: "text/event-stream" };
      if (S.lastSeq !== null) headers["Last-Event-ID"] = String(S.lastSeq);
      const res = await fetch("/api/events", { headers, credentials: "same-origin", cache: "no-store", signal: ac.signal });
      noteNow(res.headers.get("X-Server-Now"));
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
    setConn("closed");
    await sleep(wait);
    wait = Math.min(wait * 2, 15_000);
  }
}

// ---- 開いているセッション ----

async function loadCur(id, quiet) {
  try {
    const [r, l] = await Promise.all([api("GET", `/api/sessions/${id}`), api("GET", `/api/sessions/${id}/lines?limit=100`)]);
    if (!S.cur || S.cur.id !== id) return;
    const lines = l.lines;
    Object.assign(S.cur, {
      session: r.session, turn: r.turn ?? null, approvals: r.approvals.map(mergeApproval).filter((a) => a.status === "pending"),
      lines, more: l.more, minSeq: lines[0]?.seq ?? 0, maxSeq: lines.at(-1)?.seq ?? Math.max(S.cur.maxSeq, 0),
    });
    view.linesReset?.();
    if (!quiet) render();
  } catch (e) {
    if (S.cur?.id === id) S.cur.error = e.message;
    render();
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
    // 一覧（A9）の last_line は body が JSON の文字列のまま来る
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

function section(title, ...kids) {
  return h("section", { class: "sec" }, h("h2", { text: title }), ...kids);
}

function empty(text) {
  return h("p", { class: "empty", text });
}

// 命令の全文。Bash は command、ほかは入力を JSON で。
function commandText(a) {
  const input = a.input ?? {};
  return typeof input.command === "string" ? input.command : JSON.stringify(input, null, 2);
}

// 承認カード。危険の印が在る物は、許すを押すと 2 段目の確認を別の位置（カードの上）に出す。
function approvalCard(a0, { link } = {}) {
  const a = approvalOf(a0);
  const pending = a.status === "pending";
  const card = h("article", { class: `card approval${a.danger ? " danger" : ""}`, "data-approval": a.id });
  const confirmBox = h("div", { class: "confirm", hidden: true });
  const head = h("div", { class: "card-head" },
    badge(a.kind === "question" ? "質問" : "許可の確認"),
    a.danger ? badge("危険・戻せない", "red") : null,
    h("span", { class: "rule", text: `型: ${a.rule}` }),
  );
  const timer = pending
    ? h("span", { class: "remain", "data-expires": String(a.expires_at), text: remain(a.expires_at) })
    : h("span", { class: "remain done", text: APPROVAL_STATUS[a.status] ?? a.status });
  card.append(confirmBox, head, h("p", { class: "tool" }, h("strong", { text: a.tool }), " ", timer));
  // 要約は、全文を下に出す物（Bash の command・質問）では繰り返さない
  if (a.summary && a.kind !== "question" && typeof a.input?.command !== "string") card.append(h("p", { class: "summary", text: a.summary }));
  if (typeof a.input?.description === "string") card.append(h("p", { class: "desc", text: a.input.description }));

  let answers = null;
  if (a.kind === "question") {
    answers = questionForm(a);
    card.append(answers.el);
  } else {
    card.append(h("pre", { class: "cmd", text: commandText(a) }));
  }
  if (a.kind !== "question") card.append(h("p", { class: "limit", text: LIMIT_NOTE }));

  if (pending && level() < 2) card.append(h("p", { class: "note", text: NEED_DEVICE }));
  if (pending && level() >= 2) {
    const deny = h("button", { class: "btn", type: "button", text: "断る" });
    const allow = h("button", { class: `btn ${a.danger ? "warn" : "primary"}`, type: "button", text: a.kind === "question" ? "答える" : "許す" });
    const decide = async (btn, body) => {
      const r = await act(btn, () => api("POST", `/api/approvals/${a.id}/decision`, body), "送りました");
      if (r) {
        mergeApproval(r);
        apply("approval", r);
      }
    };
    deny.addEventListener("click", () => decide(deny, { behavior: "deny" }));
    allow.addEventListener("click", () => {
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
      const yes = h("button", { class: "btn red", type: "button", text: "本当に許す" });
      yes.addEventListener("click", () => decide(yes, { ...body, confirm: true }));
      fill(confirmBox, h("p", { text: "戻せない操作です。命令の全文を読んでから、本当に許すか決めてください。" }), yes);
      confirmBox.hidden = false;
      allow.textContent = "やめる";
      confirmBox.scrollIntoView({ block: "nearest" });
    });
    card.append(h("div", { class: "actions" }, deny, allow));
  }
  if (link) card.append(h("p", {}, h("a", { class: "link", href: `#/s/${a.session_id}`, text: "セッションを開く" })));
  return card;
}

function questionForm(a) {
  const qs = Array.isArray(a.questions) ? a.questions : [];
  const parts = qs.map((q, qi) => {
    const name = `q-${a.id}-${qi}`;
    const opts = (q.options ?? []).map((o) =>
      h("label", { class: "opt" },
        h("input", { type: q.multiSelect ? "checkbox" : "radio", name, value: o.label }),
        h("span", {}, h("strong", { text: o.label }), o.description ? h("span", { class: "muted", text: ` ${o.description}` }) : null)));
    const other = h("input", { type: "text", class: "input", placeholder: "ほかの答え（書けばこちらを使う）", "aria-label": "ほかの答え" });
    const el = h("fieldset", { class: "question" },
      h("legend", { text: q.header || "質問" }), h("p", { text: q.question }), opts, other);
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
  const title = n.session ? `${n.session.title}` : "";
  const where = n.session ? `${n.session.project.name}・${n.session.server.name}` : "";
  const card = h("article", { class: `card notice${a?.danger ? " danger" : ""}` });
  const head = h("div", { class: "card-head" }, badge(NOTICE[n.kind] ?? n.kind, n.kind === "failed" || n.kind === "interrupted" ? "red" : ""));
  if (a) {
    if (a.danger) head.append(badge("危険", "red"));
    head.append(a.status === "pending"
      ? h("span", { class: "remain", "data-expires": String(a.expires_at), text: remain(a.expires_at) })
      : h("span", { class: "remain done", text: APPROVAL_STATUS[a.status] ?? a.status }));
  }
  head.append(h("span", { class: "time", text: when(n.created_at) }));
  card.append(head);
  if (title) card.append(h("p", { class: "title" }, h("strong", { text: title }), h("span", { class: "muted", text: ` ${where}` })));
  card.append(h("p", { class: "body", text: n.body }));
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
  const parts = [st.server.name, `実行中 ${c.running}`, `順番待ち ${c.queued}`, `枠待ち ${c.quota_wait}`];
  const warn = [];
  for (const q of st.quotas) if (q.status !== "allowed") warn.push(`${q.runtime} の枠: ${q.status === "rejected" ? "上限" : "残り少"}${q.resets_at ? `（${hhmm(q.resets_at)} に解ける）` : ""}`);
  for (const s of st.signin) if (!s.signed_in) warn.push(`${s.runtime}: サインインが切れている`);
  return h("div", { class: "status" }, h("p", { text: parts.join("・") }), warn.map((w) => h("p", { class: "warn", text: w })));
}

// ---- 画面 ----

let view = {};   // 今の画面 { update, lineAdded, linesReset }
const root = () => document.getElementById("view");

function viewInbox() {
  const box = h("div");
  fill(root(), box);
  return {
    update() {
      const { waiting, info } = S.inbox;
      fill(box,
        statusLine(),
        level() === 1 ? h("p", { class: "note", text: NEED_DEVICE }) : null,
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
            h("span", { class: "row-top" }, h("strong", { class: "row-title", text: s.title }), badge(displayText(s), s.display === "your_turn" ? "red" : s.display)),
            h("span", { class: "muted row-sub", text: `${s.project.name}・${s.runtime}${s.pending_approvals ? `・承認 ${s.pending_approvals}` : ""}` }),
            s.last_line ? h("span", { class: "row-last", text: lineText(s.last_line) }) : null))))));
    },
  };
}

function lineEl(l) {
  return h("li", { class: `line ${l.kind}${l.kind === "tool" && l.body?.ok === false ? " bad" : ""}` },
    h("span", { class: "line-kind", text: `${LINE_KIND[l.kind] ?? l.kind} ${hhmm(l.created_at)}` }),
    h("span", { class: "line-text", text: lineText(l) }));
}

function viewSession(id) {
  S.cur = { id, session: null, turn: null, approvals: [], lines: [], minSeq: 0, maxSeq: 0, more: false };
  const head = h("div", { class: "s-head" });
  const cards = h("div");
  const older = h("button", { class: "btn small", type: "button", text: "もっと前", hidden: true });
  const list = h("ol", { class: "lines" });
  const text = h("textarea", { class: "input", rows: "3", placeholder: "発言", "aria-label": "発言" });
  const send = h("button", { class: "btn primary", type: "submit", text: "送る" });
  const form = h("form", { class: "composer" }, text, send);
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!text.value.trim()) return;
    const r = await act(send, () => api("POST", `/api/sessions/${id}/messages`, { text: text.value }));
    if (r) text.value = "";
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
  fill(root(), head, cards, h("section", { class: "sec" }, h("h2", { text: "流れ" }), older, list), form);
  loadCur(id);

  let cardsShown = [];
  const nearBottom = () => window.innerHeight + window.scrollY >= document.body.scrollHeight - 120;
  return {
    linesReset() {
      fill(list, ...S.cur.lines.map(lineEl));
      older.hidden = !S.cur.more;
      window.scrollTo(0, document.body.scrollHeight);
    },
    lineAdded(l) {
      const stick = nearBottom();
      list.append(lineEl(l));
      if (stick) window.scrollTo(0, document.body.scrollHeight);
    },
    update() {
      const c = S.cur;
      if (!c.session) {
        fill(head, h("p", { class: "muted", text: c.error ? `読めない: ${c.error}` : "読み込み中…" }));
        return;
      }
      const s = c.session;
      const btns = h("div", { class: "actions" });
      const post = (label, path, cls) => {
        const b = h("button", { class: `btn ${cls ?? ""}`, type: "button", text: label });
        b.addEventListener("click", () => act(b, () => api("POST", `/api/sessions/${id}/${path}`)));
        btns.append(b);
      };
      if (STOPPABLE.includes(s.status)) post("止める", "stop", "red");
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
        h("h1", { class: "s-title", text: s.title }),
        h("p", { class: "muted", text: `${s.project.name}・${s.runtime}・${s.server.name}` }),
        h("p", {}, badge(displayText(s), s.display === "your_turn" ? "red" : s.display),
          c.turn?.error_kind ? h("span", { class: "muted", text: ` 誤りの種類: ${c.turn.error_kind}` }) : null),
        btns.childElementCount ? btns : null,
      );
      // 承認が変わった時だけ描き直す（押しかけの 2 段目を消さない）
      const shown = c.approvals.map(approvalOf);
      if (shown.length !== cardsShown.length || shown.some((a, i) => a !== cardsShown[i])) {
        cardsShown = shown;
        fill(cards, ...shown.map((a) => approvalCard(a)));
      }
    },
  };
}

function viewApproval(id) {
  const box = h("div", {}, h("p", { class: "muted", text: "読み込み中…" }));
  fill(root(), box);
  let a = null;
  api("GET", `/api/approvals/${id}`).then((r) => {
    a = mergeApproval(r);
    render();
  }, (e) => fill(box, h("p", { class: "warn", text: `読めない: ${e.message}` })));
  let shown = null;
  return {
    update() {
      if (!a) return;
      const cur = approvalOf(a);
      if (shown === cur) return;   // 押しかけの 2 段目を消さない
      shown = cur;
      fill(box, approvalCard(cur, { link: true }));
    },
  };
}

function viewNew() {
  const sel = h("select", { class: "input", "aria-label": "プロジェクト", required: true });
  const title = h("input", { class: "input", type: "text", placeholder: "題（空なら発言の頭から）", "aria-label": "題" });
  const text = h("textarea", { class: "input", rows: "5", placeholder: "最初の発言", "aria-label": "最初の発言", required: true });
  const model = h("input", { class: "input", type: "text", placeholder: "モデル（空なら既定）", "aria-label": "モデル" });
  const effort = h("select", { class: "input", "aria-label": "effort" },
    h("option", { value: "", text: "effort は既定" }), ["low", "medium", "high", "xhigh", "max"].map((e) => h("option", { value: e, text: e })));
  const go = h("button", { class: "btn primary", type: "submit", text: "始める" });
  const form = h("form", { class: "form" },
    h("label", { class: "field" }, h("span", { text: "プロジェクト" }), sel),
    h("label", { class: "field" }, h("span", { text: "題" }), title),
    h("label", { class: "field" }, h("span", { text: "最初の発言" }), text),
    h("details", {}, h("summary", { text: "モデルと effort（後から変えられない）" }),
      h("label", { class: "field" }, h("span", { text: "モデル" }), model),
      h("label", { class: "field" }, h("span", { text: "effort" }), effort)),
    go);
  const note = h("div");
  fill(root(), section("新しいセッション", note, form));
  api("GET", "/api/projects").then((ps) => {
    fill(sel, ...ps.map((p) => h("option", { value: p.id, text: `${p.name}（${p.path}）` })));
    fill(note, ps.length ? null : h("p", { class: "note", text: "プロジェクトがありません。設定で登録します。" }));
    go.disabled = ps.length === 0;
  }, (e) => showMsg(e.message));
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
    h("p", {}, h("strong", { text: p.name }), " ", h("span", { class: "muted path", text: p.path })),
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
    fill(me, can ? h("p", { text: `登録済み: ${S.me.device?.label ?? ""}` }) : h("p", { class: "note", text: NEED_DEVICE }));
    add.disabled = !can;
    try {
      const ps = await api("GET", "/api/projects");
      fill(projs, ...(ps.length ? ps.map((p) => policyForm(p, can)) : [empty("まだありません")]));
    } catch (e) {
      fill(projs, h("p", { class: "warn", text: e.message }));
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
          if (!confirm(`端末「${d.label}」を失効させますか`)) return;
          if ((await act(rm, () => api("DELETE", `/api/devices/${d.id}`), "失効させました")) !== undefined) load();
        });
        return h("li", { class: "row dev" },
          h("span", {}, h("strong", { text: d.label }), d.current ? badge("この端末") : null,
            h("span", { class: "muted", text: ` 登録 ${when(d.created_at)}${d.last_seen_at ? `・最後 ${when(d.last_seen_at)}` : ""}` })), rm);
      })));
    } catch (e) {
      fill(devs, h("p", { class: "warn", text: e.message }));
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
      S.me = await api("GET", "/api/me").catch(() => S.me);
      location.hash = "#/";
    }
  });
  fill(root(), section("端末の登録", form));
  return {};
}

let pairCode = null;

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
}

function render() {
  const n = S.inbox.waiting.length;
  document.getElementById("inbox-count").textContent = n ? ` ${n}` : "";
  view.update?.();
}

// 残り時間を 1 秒ごとに書き直す（描き直さない）。
setInterval(() => {
  for (const el of document.querySelectorAll("[data-expires]")) el.textContent = remain(Number(el.dataset.expires));
}, 1000);

window.addEventListener("hashchange", route);
route();
stream();
