/*
 * net.js — 中継所（relay/）とつなぐ。切れたら自動でつなぎ直す。ブラウザでは window.Net。
 *
 *   n = Net.open({ url, room, role: "host" | "guest", id, key, onStatus, onReady, onSys, onData });
 *     key: 部屋主は部屋の鍵、参加者はその id の鍵（端末ごとの乱数。中継所が id ごとに覚え、違う key の同じ id を断る。部屋主へは渡らない）
 *   n.send(d, to)   部屋主: to の参加者（"*" は全員）へ d を送る。参加者: 部屋主へ d を送る（to は使わない）。
 *                   つながっていない間に送ったものは捨てる（つなぎ直したあと、部屋主がいまの状態を送り直す）。
 *   n.sys(msg)      中継所への指示（部屋主の { sys: "close" } = 部屋を閉じる）
 *   n.close()
 *
 *   onStatus("connecting" | "open" | "retry")、または onStatus("error", code)。error のあとはつなぎ直さない。
 *     code: noroom（部屋が無い）・taken（その名前の部屋は別の部屋主のもの／その id は別の key で入っている）・full・closed（部屋主が閉じた）・
 *           replaced（同じ id で別の画面がつないだ）・bad。slow（つないでから名乗るまでが遅すぎた）は error にせず、つなぎ直す
 *   onReady(msg)    中継所に入れた（つなぎ直すたびに呼ぶ）。部屋主には msg.guests（いまいる参加者の id）、参加者には msg.host（部屋主がいるか）
 *   onSys(msg)      部屋主へ { sys: "join" | "leave", id }、参加者へ { sys: "host", on }
 *   onData(d, from) 相手が send した d（部屋主には from = 参加者の id）
 *
 *   Net.safePacket(p) → 部屋主から届いた packet（table.js の _packet）を画面に出してよいか。画面は packet の値を HTML に組み込むので、
 *     改造した部屋主が HTML を混ぜた値を1つでも含む packet は、丸ごと捨てる（仕様書 5章）。名前（view.names）だけはどんな文字でもよい（ui.js の esc で出す）。
 */
(function (root) {
  "use strict";
  const PING_MS = 25000;

  function open(o) {
    let ws = null, ready = false, closed = false, fatal = null, tries = 0, timer = null, ping = null;

    function connect() {
      const sock = new WebSocket(`${o.url}/room/${o.room}?role=${o.role}`);
      ws = sock;
      o.onStatus(tries ? "retry" : "connecting");
      sock.onopen = () => sock.send(JSON.stringify({ sys: "hello", id: o.id, key: o.key }));
      sock.onmessage = ev => {
        if (sock !== ws || closed || ev.data === "pong") return;
        let m;
        try { m = JSON.parse(ev.data); } catch (e) { return; }
        if (!m || typeof m !== "object") return;
        if (m.sys === "ready") { ready = true; tries = 0; o.onStatus("open"); o.onReady(m); }
        else if (m.sys === "error") { if (m.code !== "slow") fatal = String(m.code); } // slow（名乗るのが遅れた）だけはつなぎ直す
        else if (m.sys) o.onSys(m);
        else o.onData(m.d, m.from);
      };
      sock.onclose = () => {
        if (sock !== ws) return;
        ready = false;
        clearInterval(ping);
        if (closed) return;
        if (fatal) { closed = true; return o.onStatus("error", fatal); }
        tries++;
        o.onStatus("retry");
        timer = setTimeout(connect, Math.min(8000, 500 * 2 ** Math.min(tries, 4)));
      };
      clearInterval(ping);
      ping = setInterval(() => { if (sock.readyState === 1) sock.send("ping"); }, PING_MS);
    }
    function raw(obj) {
      if (!ready || !ws || ws.readyState !== 1) return false;
      ws.send(JSON.stringify(obj));
      return true;
    }
    connect();
    return {
      send: (d, to) => raw(o.role === "host" ? { to, d } : { d }),
      sys: msg => raw(msg),
      close() {
        closed = true;
        clearTimeout(timer);
        clearInterval(ping);
        if (ws) ws.close();
      },
    };
  }

  const SAFE_TEXT = /^[^<>&"'`=\\]{0,60}$/; // タグにも属性の外にも抜けられない文字だけ
  function safePacket(p) {
    const ok = (x, depth) => {
      if (x === null || x === undefined || typeof x === "boolean") return true;
      if (typeof x === "number") return Number.isFinite(x);
      if (typeof x === "string") return SAFE_TEXT.test(x);
      if (typeof x !== "object" || depth > 12) return false;
      if (Array.isArray(x)) return x.every(y => ok(y, depth + 1));
      return Object.keys(x).every(k => SAFE_TEXT.test(k) && ok(x[k], depth + 1));
    };
    if (!p || typeof p !== "object" || !p.view || typeof p.view !== "object" || !Array.isArray(p.events)) return false;
    const names = p.view.names;
    if (!Array.isArray(names) || names.length !== 4 || !names.every(n => typeof n === "string")) return false;
    return ok(Object.assign({}, p, { view: Object.assign({}, p.view, { names: null }) }), 0);
  }

  const Net = { open, safePacket };
  if (typeof module === "object" && module.exports) module.exports = Net;
  else root.Net = Net;
})(typeof self !== "undefined" ? self : this);
