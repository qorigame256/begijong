/*
 * table.js — 卓の進行役。対局（game.js）を1つ持ち、CPU の席を打たせ、人の席にはその席から見える情報を配って行動を受け取る。
 * 画面も通信も持たない（1人用と部屋主のブラウザ、node のテストで動く）。ブラウザでは window.Table、node では require。
 *
 * 使い方:
 *   t = new Table({ game: Game の opts, humans: [人が座る席], cpu: CPU の強さ（"weak" | "normal" | "strong" | "mortal"。mortal のときは mortal: Mortal.client と Mortal: mortal.js も渡す）, openHands: 全員の手牌を開けるか, send(seat, packet), timing, onEnd, onError });
 *     onEnd(summary) は終局したときに1回。summary は戦績の記録に使う {names, humans, length, final, tally: {rounds, wins[4], dealins[4]}}。
 *   t.start();
 *   t.submit(seat, { t: "act", ask, action, auto })  人の行動（ask は packet.ask をそのまま返す。古い問いへの答えは捨てる。auto: 補助ボタン・立直後のツモ切りが答えた）
 *   t.submit(seat, { t: "undo" })             一手戻す（仕様書 6.15章。人が1人の対局だけ）
 *   t.submit(seat, { t: "next" })              局の結果を見終えた
 *   t.setConnected(seat, bool)                 切断中の人の席は CPU が代わりに打つ。戻ったらいまの状態を送り直す
 *   t.resync(seat)                             その席へいまの状態を送り直す
 *   t.endPackets()                             人の席（席0を除く）の最後の packet {席: packet}（届いたと返事が来るまで、名乗り直すたびに送る）
 *   t.save()                                   つづきから（仕様書 6.16章）: いまの対局の中身（Table.pack で文字にする）。続けられない間は null
 *   Table.resume(data, opts)                   save の中身から卓を作り直す（opts は new Table と同じ。start() で続きから進む）
 *   t.setRig(config) / t.setOpenHands(bool) / t.stop()
 *
 * 人の席へ送る packet（JSON にできる値だけ。袋の中身は入れない。ほかの席の手は open だけ）:
 *   view      game.view(seat)。その席が何もしなくても進むとき（立直後のツモ切り）は options を null にする
 *   events    前回この席へ送ったあとに起きたできごと（game.events。全員に見えるものだけ）
 *   ask       いまの問い（view.options）の番号
 *   round     何局目か（対局の最初から数える。結果を1回だけ見せるのに使う）
 *   needNext  局の結果を見終えた合図をまだ受け取っていない
 *   retry     入力をやり直させる（直前の行動を受け付けなかった・つなぎ直した）
 *   rigShown  「牌操作あり」の札を出すか
 *   open      手牌を開けている間（仕様書 6.7章）だけ、席ごとの {hand: ツモった牌を除いた手（小さい順）, drawn: ツモった牌 | null}。受け取る席の分は null。
 *             開けていないとき・局の前は null。view には入れない（CPU とアシストは view だけを見るので、開いた手を使わない）。
 *   canUndo   一手戻せるか（仕様書 6.15章。人が1人の対局で、この局に戻せる手があるとき）
 *   undone    一手戻した直後の1回だけ、取り消した答えの問いの番号（ask）。その番号以上の答えは無かったことになる。ほかは null
 *   rvHands   局の結果が出てから（phase が roundEnd・gameEnd の間）だけ、この局でこの席に出した問いの番号ごとの、問いを出した時点の相手の手
 *             {ask: open と同じ形}（振り返り用。仕様書 6.11章「相手の手」）。局の途中は null（対局中に手がもれないように）。
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./game.js"), require("./cpu.js"));
  else root.Table = factory(root.Mahjong, root.Cpu);
})(typeof self !== "undefined" ? self : this, function (Mahjong, Cpu) {
  "use strict";
  const { Game, mulberry32, byTile } = Mahjong;

  // 待ち時間（ミリ秒）
  const TIMING = {
    announce: 1000, // 局の始まりを見せる
    cpuThink: 400, // CPU がツモってから切るまで
    afterDiscard: 200, // 打牌のあと、次の人が動くまで
    afterCall: 100, // CPU だけで鳴き・見送りが決まったあと
    autoDiscard: 600, // 立直後のツモ切り
  };

  /** 人から届いた行動を、選択肢 o にあるものだけで作り直す（届いた値をそのまま対局に入れない）。合わなければ null。 */
  function cleanAction(o, a) {
    if (!o || !a || typeof a !== "object") return null;
    const variant = list => Array.isArray(a.tiles) && list.find(v => v.length === a.tiles.length && v.every(t => a.tiles.includes(t)));
    if (o.kind === "turn") {
      switch (a.type) {
        case "tsumo": case "kyushu": return { type: a.type };
        case "ankan": return { type: "ankan", kind: a.kind };
        case "kakan": return { type: "kakan", id: a.id };
        case "discard": return a.riichi ? { type: "discard", id: a.id, riichi: true } : { type: "discard", id: a.id };
        default: return null;
      }
    }
    switch (a.type) {
      case "pass": case "ron": case "kan": return { type: a.type };
      case "pon": case "chi": {
        const v = variant(o[a.type]);
        return v ? { type: a.type, tiles: v } : null;
      }
      default: return null;
    }
  }

  // ---------- つづきから（仕様書 6.16章）: 対局の中身を文字にする ----------
  // JSON だけでは Set・undefined が消え、2か所から指している同じもの（袋の r.pool と rig.pool、問いの g.pending と askObj など）が別々になるので、
  // もの1つずつに番号を付けて並べる。値の形: 数・文字・true/false・null はそのまま、[番号] はもの、[] は undefined
  function pack(value) {
    const nodes = [], seen = new Map();
    const enc = x => {
      if (x === undefined) return [];
      if (x === null || typeof x === "string" || typeof x === "boolean") return x;
      if (typeof x === "number") { if (!isFinite(x)) throw new Error("保存できない数です"); return x; }
      if (typeof x !== "object") throw new Error("保存できない値です");
      if (seen.has(x)) return [seen.get(x)];
      const i = nodes.length, node = [];
      seen.set(x, i); nodes.push(node);
      if (Array.isArray(x)) { node.push("a"); for (let k = 0; k < x.length; k++) node.push(enc(x[k])); }
      else if (x instanceof Set) { node.push("s"); for (const y of x) node.push(enc(y)); }
      else if (Object.getPrototypeOf(x) === Object.prototype) { node.push("o"); for (const k of Object.keys(x)) node.push(k, enc(x[k])); }
      else throw new Error("保存できないものです");
      return [i];
    };
    const root = enc(value);
    return JSON.stringify([root, nodes]);
  }
  function unpack(text) {
    const [root, nodes] = JSON.parse(text);
    const objs = nodes.map(n => (n[0] === "a" ? [] : n[0] === "s" ? new Set() : {}));
    const dec = x => (!Array.isArray(x) ? x : x.length ? objs[x[0]] : undefined);
    nodes.forEach((n, i) => {
      const o = objs[i];
      if (n[0] === "a") for (let k = 1; k < n.length; k++) o.push(dec(n[k]));
      else if (n[0] === "s") for (let k = 1; k < n.length; k++) o.add(dec(n[k]));
      else for (let k = 1; k < n.length; k += 2) o[n[k]] = dec(n[k + 1]);
    });
    return dec(root);
  }
  // save がそのまま残す卓の項目
  const SAVE_KEYS = ["ask", "askObj", "askHands", "round", "tally", "tallied", "confirmed", "cpuCall", "hold", "moved"];

  class Table {
    constructor(opts) {
      this.g = new Game(opts.game);
      this.cpuLevel = Cpu.LEVELS.includes(opts.cpu) || opts.cpu === "mortal" ? opts.cpu : "normal"; // CPU の強さ（全席まとめて）
      // "mortal": 部屋主の PC の Mortal（opts.mortal = Mortal.client。opts.Mortal = mortal.js の中身）に打たせる。聞けないときは "strong" で打つ
      this.mortal = this.cpuLevel === "mortal" && opts.mortal && opts.Mortal ? { client: opts.mortal, M: opts.Mortal, logs: [0, 1, 2, 3].map(s => new opts.Mortal.Log(s)), fed: [0, 0, 0, 0] } : null;
      this.mortalStats = { asked: 0, fallback: 0, errors: [], misses: [] }; // Mortal に聞いた回数・聞けずに今の CPU で打った回数（確かめ用）
      this.cpuRng = mulberry32((this.g.seed ^ 0x5bd1e995) >>> 0); // CPU が使う乱数（対局の乱数とは分ける。同じ seed なら同じ打ち方）
      this.openHands = !!opts.openHands; // 全員の手牌を開けるか（仕様書 6.7章）
      this.send = opts.send;
      this.onEnd = opts.onEnd || null;
      this.onError = opts.onError || null;
      this.timing = Object.assign({}, TIMING, opts.timing);
      this.human = [false, false, false, false];
      for (const s of opts.humans || []) this.human[s] = true;
      this.connected = this.human.slice();
      this.evSent = [0, 0, 0, 0];
      this.ask = [0, 0, 0, 0];
      this.askObj = [null, null, null, null];
      this.askHands = [{}, {}, {}, {}]; // この局の、席ごとの問いの番号 → その問いを出した時点の相手の手（packet の rvHands。局の結果が出てから送る）
      this.round = 0;
      this.tally = { rounds: 0, wins: [0, 0, 0, 0], dealins: [0, 0, 0, 0] }; // 戦績に使う局ごとの集計（打った局・和了・放銃）
      this.tallied = 0; // 集計に入れた局（this.round の値）
      this.confirmed = new Set(); // 局の結果を見終えた席
      this.alive = false;
      this.token = 0;
      this.dirty = false; // 前に配ったあとで状態が変わった
      this.pause = false; // 打牌の直後
      this.thought = null; // 待ち時間を済ませた問い
      this.cpuCall = null; // 鳴きの問いへの CPU の答え {pend: g.pending, acts: {席: 行動}}（配る前に決める。_planCpuCalls）
      this.hold = null; // CPU の答えだけで結果が決まる鳴きの問い（g.pending）。人の席へは問いを出さない
      this.waker = null;
      this.undos = []; // 一手戻す先（仕様書 6.15章）。この局の、人が自分で答える直前の状態 {g, ask, ...}。局が変わったら空にする
      this.undone = [null, null, null, null]; // 次に配る packet の undone
      this.undoSeq = 0; // 一手戻した回数（Mortal の答えを待つ間に戻したかを見分ける）
      this.moved = false; // 人が自分で1回でも答えた・局の結果を見終えた（つづきからの保存を始める目印。仕様書 6.16章）
      this.resumed = false; // 保存した対局の続き（resume が作った卓）
      this.dropWait = null; // Mortal の答えを待つのをやめさせる（_cpuAnswer）
    }

    start() {
      this.alive = true;
      const my = ++this.token;
      this._loop(my).catch(err => {
        if (my !== this.token) return;
        this.alive = false;
        if (this.onError) this.onError(err); else throw err;
      });
    }
    stop() { this.alive = false; this.token++; this._wake(); }

    _isHuman(seat) { return this.human[seat] && this.connected[seat]; }
    /** 立直していて、ツモ和了も暗槓もできない番（何も選べないので、少し待ってツモ切りする）。 */
    _auto(seat, o) { return o.kind === "turn" && this.g.r.riichi[seat] > 0 && !o.tsumo && !o.ankan.length; }
    _cpuExtra() {
      const cfg = this.g.rig.config;
      return { noRonFrom: cfg.enabled ? [0, 1, 2, 3].filter(s => cfg.seats[s].guard) : [], level: this.cpuLevel === "mortal" ? "strong" : this.cpuLevel, rng: this.cpuRng };
    }
    /** CPU の席 s の行動。Mortal の席は Mortal に聞く（待つので、呼び手は待ったあとに状態を見直す）。 */
    async _cpuDecide(s, o, extra) {
      const g = this.g, mo = this.mortal, seq = this.undoSeq;
      if (mo) {
        const view = g.view(s);
        mo.logs[s].feed(g.events.slice(mo.fed[s]), view);
        mo.fed[s] = g.events.length;
        this.mortalStats.asked++;
        try {
          const a = await mo.M.decide(mo.client, mo.logs[s], view, o, extra);
          if (seq !== this.undoSeq) return undefined;
          if (a) return a;
          // 理由ごとに 20 件まで残す（全体で 20 件にすると、許している「記録なし」で埋まり、あとの想定外の理由を tools/mortal-check.js が見落とす）
          const miss = mo.M.lastMiss, why = miss ? miss.why : "?";
          if (this.mortalStats.misses.filter(m => (m ? m.why : "?") === why).length < 20) this.mortalStats.misses.push(miss);
        } catch (e) {
          if (seq !== this.undoSeq) return undefined;
          if (this.mortalStats.errors.length < 20) this.mortalStats.errors.push(String(e && e.message || e).slice(0, 300));
        }
        this.mortalStats.fallback++;
      }
      return Cpu.decide(g.view(s), o, extra);
    }
    /** _cpuDecide の答えを待つ。待つ間に一手戻したら、取り消した問いの答えを待たずに undefined で返る（仕様書 6.15章）。 */
    _cpuAnswer(s, o, extra) {
      return new Promise((res, rej) => {
        this.dropWait = () => res(undefined);
        this._cpuDecide(s, o, extra).then(res, rej);
      });
    }
    _held() { return this.hold !== null && this.hold === this.g.pending; }
    /**
     * 鳴きの問いへの CPU の答えを、人の席へ配る前に決めておく（Mortal のときは聞くのに時間がかかるので、ここでは決めない）。
     * CPU の答えだけで結果が決まる（例: CPU のポンと、人のチー）なら、人の席へは問いを出さない（出すと、答える前に消える問いが一瞬見える）。
     */
    _planCpuCalls() {
      const g = this.g;
      if (g.phase !== "call" || this.mortal || (this.cpuCall && this.cpuCall.pend === g.pending)) return;
      const extra = this._cpuExtra(), acts = {}, seats = this._pendingSeats();
      for (const s of seats) if (!this._isHuman(s)) acts[s] = Cpu.decide(g.view(s), g.pending[s], extra);
      this.cpuCall = { pend: g.pending, acts };
      this.hold = seats.some(s => this._isHuman(s)) && g.callDecided(acts) ? g.pending : null;
    }
    _pendingSeats() {
      const g = this.g;
      return Object.keys(g.pending).map(Number).filter(s => !(s in g.responses));
    }
    _sleep(ms) { return new Promise(res => setTimeout(res, ms)); }
    _wait() { return new Promise(res => { this.waker = res; }); }
    _wake() {
      const w = this.waker;
      this.waker = null;
      if (w) w();
    }

    // ---------- 配る ----------
    _packet(seat, retry) {
      const g = this.g, view = g.view(seat), o = view.options;
      if (o) {
        if (o !== this.askObj[seat]) { this.askObj[seat] = o; this.ask[seat]++; this.askHands[seat][this.ask[seat]] = this._hands(seat); }
        if (this._auto(seat, o) || this._held()) view.options = null;
      }
      const events = g.events.slice(this.evSent[seat]);
      this.evSent[seat] = g.events.length;
      return {
        view, events, ask: this.ask[seat], round: this.round,
        needNext: g.phase === "roundEnd" && !this.confirmed.has(seat),
        retry: !!retry,
        rigShown: !!(g.rig.config.showToAll && g.rig.active),
        open: this._openHands(seat),
        canUndo: this._undoOk() && this.undos.length > 0,
        undone: this._takeUndone(seat),
        // 振り返りの相手の手（仕様書 6.11章）。局の結果が出るまでは送らない（対局中に手がもれないように）
        rvHands: g.phase === "roundEnd" || g.phase === "gameEnd" ? this.askHands[seat] : null,
      };
    }
    /** packet の open（仕様書 6.7章）。 */
    _openHands(seat) {
      return this.openHands ? this._hands(seat) : null;
    }
    /** いまの相手3人の手（受け取る席 seat の分は null）。局の前は null。 */
    _hands(seat) {
      const r = this.g.r;
      if (!r) return null;
      return [0, 1, 2, 3].map(s => {
        if (s === seat) return null;
        const drawn = r.turn === s && r.drawn !== null && r.hands[s].includes(r.drawn) ? r.drawn : null;
        return { hand: r.hands[s].filter(t => t !== drawn).sort(byTile), drawn };
      });
    }
    _sendTo(seat, retry) {
      if (this._isHuman(seat)) this.send(seat, this._packet(seat, retry));
    }
    _push() {
      if (!this.dirty) return;
      this.dirty = false;
      for (let s = 0; s < 4; s++) this._sendTo(s);
    }

    // ---------- 人の席からの入力 ----------
    submit(seat, msg) {
      if (!this.alive || !this._isHuman(seat) || !msg || typeof msg !== "object") return;
      const g = this.g;
      if (msg.t === "next") {
        if (g.phase === "roundEnd") { this.confirmed.add(seat); this.moved = true; this._wake(); }
        return;
      }
      if (msg.t === "undo") { this.undo(seat); return; }
      if (msg.t !== "act") return;
      const o = g.pending[seat];
      if (!o || seat in g.responses || o !== this.askObj[seat] || msg.ask !== this.ask[seat] || this._auto(seat, o) || this._held()) return; // 古い問いへの答え
      const action = cleanAction(o, msg.action);
      // 自分で答えた手だけを戻す先にする（自動で答えた番へ戻すと、すぐまた自動で進むため。仕様書 6.15章）
      const save = action && !msg.auto && this._undoOk() ? this._undoPoint(msg.ask) : null;
      try {
        if (!action) throw new Error("行動の形が合いません");
        g.act(seat, action);
      } catch (e) {
        return this._sendTo(seat, true);
      }
      if (save) this.undos.push(save);
      if (!msg.auto) this.moved = true;
      if (action.type === "discard") this.pause = true;
      this.dirty = true;
      this._wake();
    }
    // ---------- 一手戻す（仕様書 6.15章） ----------
    /** 人が1人の対局か（人が2人以上だと、ほかの人の手番も巻き戻るので使わない）。 */
    _undoOk() { return this.human.filter(Boolean).length === 1; }
    _takeUndone(seat) { const n = this.undone[seat]; this.undone[seat] = null; return n; }
    /** いまの状態を、問い ask に答える直前の戻す先として写す（卓が持つ CPU の乱数・Mortal の記録・集計も）。写せなければ null。 */
    _undoPoint(ask) {
      try {
        const mo = this.mortal;
        return {
          g: this.g.snapshot(), ask, cpuRng: this.cpuRng.state(),
          tally: structuredClone(this.tally), tallied: this.tallied,
          mortal: mo ? { logs: mo.logs.map(l => l.save()), fed: mo.fed.slice() } : null,
        };
      } catch (e) {
        console.error(e); // 写せないときは戻す先を作らないだけで、対局は止めない
        return null;
      }
    }
    /** 一手戻す。戻せたら true。戻した状態を、できごとを送り直さずに配る（packet の undone で、取り消した答えを知らせる）。 */
    undo(seat) {
      if (!this.alive || !this._isHuman(seat) || !this._undoOk() || !this.undos.length) return false;
      if (this.g.phase === "gameEnd") return false;
      const u = this.undos.pop(), g = this.g, mo = this.mortal;
      g.restore(u.g);
      this.cpuRng.state(u.cpuRng);
      this.tally = u.tally; this.tallied = u.tallied;
      if (mo && u.mortal) { u.mortal.logs.forEach((s, i) => mo.logs[i].load(s)); mo.fed = u.mortal.fed.slice(); }
      // 進行役が待つ前に決めていたこと（打牌の直後の間・CPU の鳴きの答え・考える間）は捨てる。_loop は起きたあと最初から見直す
      this.confirmed.clear();
      this.cpuCall = null; this.hold = null; this.pause = false; this.thought = null;
      for (let s = 0; s < 4; s++) { this.evSent[s] = g.events.length; this.undone[s] = this.human[s] ? u.ask : null; }
      this.dirty = true;
      this._push();
      this.undoSeq++;
      if (this.dropWait) this.dropWait();
      this._wake();
      return true;
    }

    // ---------- つづきから（仕様書 6.16章） ----------
    /** いまの対局の中身（同じものを指すままなので、すぐ Table.pack で文字にする）。対局が動いていなければ null。 */
    save() {
      const g = this.g, mo = this.mortal, u = this.undos;
      if (!this.alive || !g.r || g.phase === "gameEnd") return null;
      // できごとは、まだ配っていない分・Mortal に渡していない分と、一手戻す先から後ろだけを残す（番号は base を引いて詰める）
      const seats = [0, 1, 2, 3].filter(s => this.human[s]);
      const base = Math.min(g.events.length, ...seats.map(s => this.evSent[s]), ...(mo ? mo.fed : []),
        ...u.map(x => Math.min(x.g.events, ...(x.mortal ? x.mortal.fed : []))));
      const out = {
        g: g.saveData(), events: g.events.slice(base), evSent: this.evSent.map(n => Math.max(0, n - base)),
        humans: seats, cpu: this.cpuLevel, cpuRng: this.cpuRng.state(),
        mortal: mo ? { logs: mo.logs.map(l => l.save()), fed: mo.fed.map(n => n - base) } : null,
        undos: u.map(x => Object.assign({}, x, {
          g: Object.assign({}, x.g, { events: x.g.events - base }),
          mortal: x.mortal ? { logs: x.mortal.logs, fed: x.mortal.fed.map(n => n - base) } : null,
        })),
      };
      for (const k of SAVE_KEYS) out[k] = this[k];
      return out;
    }
    static resume(d, opts) {
      const t = new Table(Object.assign({}, opts, { humans: d.humans }));
      t.g.loadData(d.g);
      t.g.events = d.events;
      t.evSent = d.evSent;
      t.cpuRng.state(d.cpuRng);
      t.undos = d.undos;
      if (t.mortal && d.mortal) { d.mortal.logs.forEach((s, i) => t.mortal.logs[i].load(s)); t.mortal.fed = d.mortal.fed; }
      for (const k of SAVE_KEYS) t[k] = d[k];
      t.resumed = true;
      return t;
    }

    setConnected(seat, on) {
      if (!this.human[seat] || this.connected[seat] === !!on) return;
      this.connected[seat] = !!on;
      if (on) {
        // 代打ちの答えだけで決まる問いを伏せている間に戻ったら、決め直す（そのままだと、誰にも問いが出ず、誰も答えずに止まる）
        if (this._held()) { this.cpuCall = null; this.hold = null; this.dirty = true; this._planCpuCalls(); }
        this.resync(seat);
      }
      this._wake();
    }
    /** その席へ、いまの状態を送り直す（つなぎ直した人向け。いない間のできごとは飛ばし、入力はやり直させる）。 */
    resync(seat) {
      if (!this._isHuman(seat) || !this.g.r) return;
      this.evSent[seat] = this.g.events.length;
      this._sendTo(seat, true);
    }
    /**
     * 人の席（席0を除く）へ、届いたと分かるまで送り直す最後の状態 {席: packet}（最終順位を見せるため。仕様書 5章）。終局していなければ空。
     * つながっている席も入れる（部屋主の回線が切れている間に終局すると、送ったつもりの最後の画面が届いていない）。
     */
    endPackets() {
      const out = {};
      if (this.g.phase !== "gameEnd") return out;
      for (let s = 1; s < 4; s++) {
        if (!this.human[s]) continue;
        this.evSent[s] = this.g.events.length; // いない間のできごとは飛ばす（resync と同じ）
        out[s] = this._packet(s, true);
      }
      return out;
    }
    setRig(config) {
      this.g.rig.setConfig(config);
      this.dirty = true;
      if (this.alive) this._push();
    }
    /** 手牌を開ける・隠す（すぐ全員へ配り直す）。 */
    setOpenHands(on) {
      if (this.openHands === !!on) return;
      this.openHands = !!on;
      this.dirty = true;
      if (this.alive) this._push();
    }

    // ---------- 進行 ----------
    /** 終わった局を集計に入れる（1局に1回）。ダブロンの放銃は1回と数える。 */
    _tally() {
      if (this.tallied === this.round) return;
      this.tallied = this.round;
      const res = this.g.result, t = this.tally;
      t.rounds++;
      if (!res || res.type !== "win") return;
      const from = new Set();
      for (const w of res.wins) {
        t.wins[w.seat]++;
        if (!w.tsumo && w.from !== null) from.add(w.from);
      }
      for (const s of from) t.dealins[s]++;
    }
    /** 終局したときに onEnd へ渡す、戦績の記録に使う中身。 */
    summary() {
      const g = this.g;
      return {
        names: g.names.slice(), humans: [0, 1, 2, 3].filter(s => this.human[s]), length: g.length,
        final: g.final ? JSON.parse(JSON.stringify(g.final)) : null, tally: JSON.parse(JSON.stringify(this.tally)),
      };
    }
    _startRound(first) {
      const g = this.g;
      if (first) g.startRound(); else g.nextRound();
      this.confirmed.clear();
      this.undos = []; // 次の局へ進んだら、前の局へは戻れない（仕様書 6.15章）
      this.dirty = true;
      if (g.phase !== "gameEnd") { this.round++; this.askHands = [{}, {}, {}, {}]; } // 終局なら最後の局の分を残す（最後の画面の送り直しにも載せる）
    }
    async _loop(my) {
      const g = this.g, T = this.timing;
      if (this.resumed) this.dirty = true; else this._startRound(true);
      this._push();
      await this._sleep(T.announce);
      // 待ったあとは必ず最初から状態を見直す（待つ間に、人の行動・切断・復帰で状態が変わる）
      while (my === this.token) {
        this._planCpuCalls();
        this._push();
        if (g.phase === "gameEnd") {
          this.alive = false;
          if (this.onEnd) this.onEnd(this.summary());
          return;
        }
        if (g.phase === "roundEnd") {
          this._tally();
          if (![0, 1, 2, 3].every(s => !this._isHuman(s) || this.confirmed.has(s))) { await this._wait(); continue; }
          this._startRound(false);
          if (g.phase !== "gameEnd") { this._push(); await this._sleep(T.announce); }
          continue;
        }
        const seats = this._pendingSeats();
        if (this.pause) {
          this.pause = false;
          if (!(g.phase === "call" && !this._held() && seats.some(s => this._isHuman(s)))) { await this._sleep(T.afterDiscard); continue; }
        }
        if (g.phase === "call") {
          const pend = g.pending, extra = this._cpuExtra();
          const cpus = seats.filter(s => !this._isHuman(s));
          if (this.mortal && cpus.length) {
            // Mortal に聞く間に、人の答え・切断・対局の止めで状態が変わることがある。待ったあと、問いが同じ席の分だけ答える
            const acts = {};
            let undone = false;
            for (const s of cpus) {
              acts[s] = await this._cpuAnswer(s, pend[s], extra);
              if (my !== this.token) return;
              if (acts[s] === undefined) { undone = true; break; }
            }
            if (undone) continue; // 一手戻した
            // 待つ間に「放銃しにくく」（guard）が入った席からのロンは、いまの設定で決め直す（仕様書 6.10章。Mortal の答えより優先）
            const now = this._cpuExtra();
            for (const s of cpus) {
              if (acts[s] && acts[s].type === "ron" && pend[s] && now.noRonFrom.includes(pend[s].from)) acts[s] = Cpu.decide(g.view(s), pend[s], now);
            }
            // 1人の答えで結果が決まると、残りの席の問いは消える（g.callDecided）ので、問いが同じかを1人ずつ見る
            for (const s of cpus) if (g.pending === pend && pend[s] && !(s in g.responses) && !this._isHuman(s)) g.act(s, acts[s]);
            this.dirty = true;
            if (g.pending === pend && this._pendingSeats().some(s => this._isHuman(s))) await this._wait();
            else await this._sleep(T.afterCall);
            continue;
          }
          const plan = this.cpuCall && this.cpuCall.pend === pend ? this.cpuCall.acts : {}; // 配る前に決めた答え（_planCpuCalls）
          for (const s of cpus) if (g.pending === pend && !(s in g.responses)) g.act(s, plan[s] || Cpu.decide(g.view(s), pend[s], extra));
          if (g.pending !== pend || cpus.length === seats.length) { this.dirty = true; await this._sleep(T.afterCall); }
          else await this._wait();
          continue;
        }
        const s = seats[0], o = g.pending[s];
        const human = this._isHuman(s);
        if (human && !this._auto(s, o)) { await this._wait(); continue; }
        if (this.thought !== o) {
          this.thought = o;
          await this._sleep(human ? T.autoDiscard : T.cpuThink);
          continue;
        }
        let a;
        if (!human && this.mortal) {
          a = await this._cpuAnswer(s, o, this._cpuExtra());
          if (my !== this.token) return;
          if (a === undefined) continue; // 一手戻した
          if (g.pending[s] !== o || s in g.responses || this._isHuman(s)) continue; // 待つ間に問いが変わった
        } else a = human ? { type: "discard", id: o.discards[0] } : Cpu.decide(g.view(s), o, this._cpuExtra());
        g.act(s, a);
        this.dirty = true;
        if (a.type === "discard") this.pause = true;
      }
    }
  }

  Table.TIMING = TIMING;
  Table.cleanAction = cleanAction;
  Table.pack = pack;
  Table.unpack = unpack;
  return Table;
});
