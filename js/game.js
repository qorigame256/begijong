/*
 * game.js — 対局の進行（四人麻雀・雀魂の段位戦ルール）。画面を持たない。ブラウザでは window.Mahjong、node では require。
 *
 * 牌は 0〜135 の通し番号（id）。種類（kind）= (id % 136) >> 2（calc.js と同じ 0〜33）。赤5は id 16（5m）・52（5p）・88（5s）。
 * 136 以上は、牌操作で同じ牌を5枚以上出すために rig.js が作った写し（136 で割った余りが元の牌）。
 * 山は並びを先に決めない。残りの牌の袋（r.pool）から、引くたびに rig.js が1枚選ぶ（牌操作なしなら等確率＝普通の山と同じ）。
 * ドラ表示牌・嶺上牌も同じ袋から取り、r.liveLeft（残りツモ数。最初 70）で山の終わりを数える。
 *
 * 使い方: g = new Game(opts); g.startRound(); → g.pending[seat] に選べる行動が入る → g.act(seat, action)。
 *   g.phase が "roundEnd" になったら g.result を見せて g.nextRound()。"gameEnd" なら g.final。
 *   席ごとの見える情報は g.view(seat)。
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./calc.js"), require("./rig.js"));
  else root.Mahjong = factory(root.MJ, root.Rig);
})(typeof self !== "undefined" ? self : this, function (MJ, Rig) {
  "use strict";

  // 136 以上は牌操作で作った写し（rig.js の _extra）。MJ.WILD 以上は万能牌（rig.js が配る。種類は MJ.WILD_KIND = 34）
  const kindOf = id => (id >= MJ.WILD ? MJ.WILD_KIND : (id % 136) >> 2);
  const isRed = id => { if (id >= MJ.WILD) return false; const b = id % 136; return b === 16 || b === 52 || b === 88; };
  /** 種類ごとの枚数。35 番目（c[34]）は万能牌の枚数（calc.js のシャンテン数・点数がどれかの牌として数える）。 */
  function countsOf(ids) {
    const c = new Array(35).fill(0);
    for (const t of ids) c[kindOf(t)]++;
    return c;
  }
  /** 牌の並べ替え（写しは元の牌の隣に並ぶ。万能牌は左の端）。 */
  const byTile = (a, b) => (b >= MJ.WILD) - (a >= MJ.WILD) || (a % 136) - (b % 136) || a - b;
  /** 乱数。f.state() でいまの状態を読み、f.state(x) で戻す（一手戻す。仕様書 6.15章）。 */
  function mulberry32(seed) {
    let a = seed >>> 0;
    const f = function () {
      a = (a + 0x6D2B79F5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    f.state = x => (x === undefined ? a : (a = x >>> 0));
    return f;
  }
  // 一手戻す（snapshot）で写さない Game の項目: 乱数（state で別に持つ）・牌操作（RIG_SNAP の項目だけ写す）・できごと（足すだけなので数だけ持つ）
  const SNAP_SKIP = new Set(["rng", "rig", "events"]);
  // 写す牌操作の項目。config（設定）は写さない（戻したあとも、いまの設定のまま効く。仕様書 6.15章）
  const RIG_SNAP = ["round", "reserved", "pool", "extraSeq", "preDora", "doraWants"];
  /** 13枚（副露 nm 組）の手の待ち牌の種類。all: 手に4枚以上ある牌も数える（牌操作の写しで5枚目が出る局のロン・フリテン用）。 */
  function waitsOf(c, nm, all) {
    const out = [];
    for (let k = 0; k < 34; k++) {
      if (c[k] >= 4 && !all) continue;
      c[k]++;
      if (MJ.shanten(c, nm) === -1) out.push(k);
      c[k]--;
    }
    return out;
  }
  /** 同じ種類の牌から2枚（または n 枚）を選ぶ組み合わせ。赤の入り方が違うものだけを別の候補にする。 */
  function pickVariants(ids, n) {
    const reds = ids.filter(isRed), plain = ids.filter(t => !isRed(t));
    const out = [];
    for (let nr = 0; nr <= Math.min(reds.length, n); nr++) {
      if (n - nr > plain.length) continue;
      out.push(reds.slice(0, nr).concat(plain.slice(0, n - nr)));
    }
    return out;
  }
  /** 鳴いた直後に切れない牌の種類（喰い替え）。called: 鳴いた牌の種類、own: 手から出した牌の種類。 */
  function kuikaeKinds(type, called, own) {
    if (type !== "chi") return [called];
    const lo = Math.min(...own), hi = Math.max(...own);
    if (called < lo) return called % 9 <= 5 ? [called, called + 3] : [called];
    if (called > hi) return called % 9 >= 3 ? [called, called - 3] : [called];
    return [called];
  }
  /** 副露の写し（結果と view に渡す）。added は加槓で足した牌（画面が重ねて描くのに使う）。 */
  const copyMeld = m => ({ type: m.type, tiles: m.tiles.slice(), called: m.called, from: m.from, added: m.added });

  const START_SCORE = 25000; // 持ち点の既定
  const GOAL_SCORE = 30000; // 持ち点が既定のときの延長の目標（目標 = 持ち点 + GOAL_OVER。仕様書 3章）
  const GOAL_OVER = GOAL_SCORE - START_SCORE;
  const START_MIN = 1000, START_MAX = 1000000, START_STEP = 1000; // 上限は本人決定 2026-12-09
  const UMA = [15, 5, -5, -15];
  // 対局の長さ: east 東風戦・south 半荘戦・full 全荘戦（東南西北。延長なし）
  const LENGTHS = ["east", "south", "full"];
  const LENGTH_NAME = { east: "東風戦", south: "半荘戦", full: "全荘戦" };
  const cleanLength = x => (LENGTHS.includes(x) ? x : "south");
  // 局の始めにめくるドラ表示牌の枚数（仕様書 3章。本人決定 2026-12-09）。3枚まで: 山のツモ（70）を変えずに、カンが4回あっても袋の牌が足りる上限
  const DORA_STARTS = [1, 2, 3];
  const cleanDoraStart = x => { const n = Number(x); return DORA_STARTS.includes(n) ? n : 1; };
  /** 持ち点を 1,000点刻み・1,000〜1,000,000点にそろえる（読めなければ 25,000点）。 */
  function cleanStart(x) {
    const n = typeof x === "string" && x.trim() !== "" ? Number(x) : x;
    if (typeof n !== "number" || !isFinite(n)) return START_SCORE;
    return Math.min(START_MAX, Math.max(START_MIN, Math.round(n / START_STEP) * START_STEP));
  }
  // 本場（1本場あたりロンで払う点）・ノーテン罰符（場の合計）・立直の供託（1回）の点（仕様書 3章。本人決定 2026-12-09）。既定は雀魂と同じ。
  // 刻みは、本場はツモの3人で、罰符は聴牌・不聴の1〜3人で、100点単位に割り切れる値。上限は持ち点の上限（Claude の判断）
  const POINT_RULES = {
    honbaPts: { def: 300, step: 300 },
    notenPts: { def: 3000, step: 600 },
    kyotakuPts: { def: 1000, step: 100 },
  };
  /** 点のルール name（POINT_RULES のキー）の値を、刻みに丸めて 0〜上限にそろえる（読めなければ既定）。 */
  function cleanPoint(name, x) {
    const { def, step } = POINT_RULES[name];
    const n = typeof x === "string" && x.trim() !== "" ? Number(x) : x;
    if (typeof n !== "number" || !isFinite(n)) return def;
    return Math.min(Math.floor(START_MAX / step) * step, Math.max(0, Math.round(n / step) * step));
  }

  class Game {
    /**
     * opts: {length: "east"|"south"|"full", start: 持ち点, starts: 席ごとの持ち点 [4]（start より優先）, doraStart: 局の始めのドラ表示牌の枚数（1〜3）, suukan: 四槓散了あり（false でなし）,
     *        suucha: 四家立直の途中流局あり（false でなし）, honbaPts・notenPts・kyotakuPts: 本場・ノーテン罰符・立直の供託の点（POINT_RULES）,
     *        seed, names: [4], rig: 牌操作の設定（rig.js）, chicha: 起家の席}
     */
    constructor(opts = {}) {
      this.length = cleanLength(opts.length);
      // 持ち点。starts（席ごと。仕様書 3章。本人決定 2026-12-18）があればそれ、無ければ start を4人に。
      // this.start は4人の平均（延長の目標をここから決める）。終局の点は各自の持ち点（this.starts[席]）から数える
      const base = cleanStart(opts.start === undefined ? START_SCORE : opts.start);
      this.starts = Array.isArray(opts.starts) && opts.starts.length === 4 ? opts.starts.map(cleanStart) : [base, base, base, base];
      this.start = this.starts.reduce((a, b) => a + b, 0) / 4;
      this.doraStart = cleanDoraStart(opts.doraStart);
      for (const name in POINT_RULES) this[name] = cleanPoint(name, opts[name]);
      this.suukan = opts.suukan !== false;
      this.suucha = opts.suucha !== false;
      this.goal = this.start + GOAL_OVER;
      this.seed = opts.seed !== undefined ? opts.seed >>> 0 : (Math.random() * 4294967296) >>> 0;
      this.rng = mulberry32(this.seed);
      this.names = opts.names || ["あなた", "CPU 1", "CPU 2", "CPU 3"];
      this.rig = new Rig(opts.rig, this.rng);
      this.scores = this.starts.slice();
      this.chicha = opts.chicha !== undefined ? opts.chicha : Math.floor(this.rng() * 4);
      this.bakaze = 0; // 0=東 1=南 2=西 3=北
      this.kyoku = 0; // 0〜3
      this.honba = 0;
      this.kyotaku = 0;
      this.events = [];
      this.phase = "idle";
      this.pending = {};
      this.responses = {};
      this.result = null;
      this.final = null;
      this.next = null;
      this.r = null;
    }

    get oya() { return (this.chicha + this.kyoku) % 4; }
    jikaze(seat) { return 27 + (seat - this.oya + 4) % 4; }
    _emit(e) { this.events.push(e); }

    // ---------- 局の開始 ----------
    startRound() {
      const pool = [];
      for (let i = 0; i < 136; i++) pool.push(i);
      this.r = {
        pool, liveLeft: 70,
        hands: [[], [], [], []], melds: [[], [], [], []], river: [[], [], [], []],
        doraInd: [], uraInd: [],
        riichi: [0, 0, 0, 0], ippatsu: [false, false, false, false],
        furitenTemp: [false, false, false, false], furitenRiichi: [false, false, false, false],
        noCalls: true, kanCount: 0, kanSeats: new Set(), pendingKanDora: 0, suukan: false,
        wallToDead: 0, // カンドラの表示牌に回した山のツモの枚数（_flipDora）
        turn: this.oya, drawn: null, rinshan: false, afterCall: false, kuikae: [],
        riichiPending: -1, riichiDouble: false, pao: [{}, {}, {}, {}], last: null,
        robbed: null, // 槍槓で奪われた牌（槓からも手からも外れて、和了った人のもの。ロンの牌が河に残るのと同じく、ここに残す）
      };
      this.rig.deal(this);
      for (const h of this.r.hands) h.sort(byTile);
      for (let i = 0; i < this.doraStart; i++) this._flipDora(true);
      this.result = null;
      this.next = null;
      this._emit({ t: "start", bakaze: this.bakaze, kyoku: this.kyoku, honba: this.honba });
      this._draw(this.oya, false);
    }

    _takeRandom() { return this.rig.takeRandom(this.r.pool); }
    /** ドラ表示牌と裏ドラ表示牌を1枚ずつめくる。atStart: 局の始めの表示牌（doraStart 枚）。 */
    _flipDora(atStart) {
      const r = this.r;
      // カンドラは槓のたびに必ずめくる。袋に山の残り（liveLeft）のほかの牌が2枚無ければ、足りない分を山のツモから回す（残りツモが減る。仕様書 3章。本人決定 2026-12-09）。
      // 山に回せる牌があるかは、槓できるか（_kanRoom）で先に見てある
      if (!atStart) {
        const short = 2 - (r.pool.length - r.liveLeft);
        if (short > 0) {
          if (r.liveLeft < short) return;
          r.liveLeft -= short; r.wallToDead += short;
        }
      }
      // 局の1枚目は、牌操作の配牌ドラの指定があれば配る前に決めてある（rig.js の firstDora）。2枚目からの始めの表示牌も配牌ドラの枚数を崩さないものを選ぶ（startDora）
      r.doraInd.push(!r.doraInd.length ? this.rig.firstDora(r.pool) : atStart ? this.rig.startDora(this) : this._takeRandom());
      r.uraInd.push(this._takeRandom());
      this._emit({ t: "dora", id: r.doraInd[r.doraInd.length - 1] });
    }
    _flipPendingKanDora() {
      const r = this.r;
      while (r.pendingKanDora > 0) { r.pendingKanDora--; this._flipDora(); }
    }

    // ---------- ツモと手番 ----------
    _draw(seat, rinshan) {
      const r = this.r;
      if (!rinshan && r.liveLeft === 0) return this._exhaustive();
      const id = this.rig.pick(this, seat);
      r.liveLeft--;
      r.hands[seat].push(id);
      r.turn = seat; r.drawn = id; r.rinshan = rinshan; r.afterCall = false; r.kuikae = [];
      r.furitenTemp[seat] = false; // 見逃しのフリテンは次のツモで解ける（鳴いて切っても解けない。仕様書 3章）
      this._emit({ t: "draw", seat, rinshan });
      this._setTurn();
    }
    _setTurn() {
      const seat = this.r.turn;
      this.phase = "turn";
      this.pending = { [seat]: this._turnOptions(seat) };
      this.responses = {};
    }
    _turnOptions(seat) {
      const r = this.r, hand = r.hands[seat], melds = r.melds[seat], nm = melds.length;
      const c = countsOf(hand);
      const o = { kind: "turn", discards: [], riichi: [], tsumo: false, ankan: [], kakan: [], kyushu: false };
      const inRiichi = r.riichi[seat] > 0;
      if (!r.afterCall) {
        if (MJ.shanten(c, nm) === -1 && this._score(seat, r.drawn, { tsumo: true })) o.tsumo = true;
        if (r.liveLeft > 0 && this._kanRoom()) {
          for (let k = 0; k < 34; k++) {
            if (c[k] >= 4 && (!inRiichi || this._riichiAnkanOk(seat, k))) o.ankan.push(k);
          }
          if (!inRiichi) {
            for (const id of hand) {
              if (melds.some(m => m.type === "pon" && kindOf(m.tiles[0]) === kindOf(id))) o.kakan.push(id);
            }
          }
        }
        if (r.noCalls && r.river[seat].length === 0) {
          let kinds = 0;
          for (let k = 0; k < 34; k++) if (c[k] && MJ.isYaochu(k)) kinds++;
          if (kinds >= 9) o.kyushu = true;
        }
      }
      if (inRiichi) o.discards = [r.drawn];
      else o.discards = hand.filter(id => !MJ.isWild(id) && !r.kuikae.includes(kindOf(id))); // 万能牌は切れない（本人決定 2026-12-10。仕様書 4章）
      const menzen = melds.every(m => m.type === "ankan");
      if (!inRiichi && !r.afterCall && menzen && this.scores[seat] >= this.kyotakuPts && r.liveLeft >= 4) { // 持ち点が供託の点に足りること（仕様書 3章）
        const ok = new Set();
        for (let k = 0; k < 34; k++) { // 万能牌（c[34]）は切れないので、万能牌を切る立直は無い
          if (!c[k]) continue;
          c[k]--;
          if (MJ.shanten(c, nm) === 0) ok.add(k);
          c[k]++;
        }
        o.riichi = hand.filter(id => ok.has(kindOf(id)));
      }
      return o;
    }
    /**
     * まだ槓できるか。四槓散了ありなら4回まで（5回目は無い）。なしなら回数の上限なし（本人決定 2026-12-09。山が空かは呼ぶ側でも見る）。
     * 山の残りが、嶺上牌1枚と、まだめくっていないカンドラ（この槓の分を含む）の表示牌のうち袋で足りない分を出せるときだけ（_flipDora が山から回す。
     * 袋が足りる間は、山が1枚あればよい＝今までと同じ）。
     */
    _kanRoom() {
      const r = this.r;
      if (this.suukan && r.kanCount >= 4) return false;
      const short = Math.max(0, 2 * (r.pendingKanDora + 1) - (r.pool.length - r.liveLeft));
      return r.liveLeft >= 1 + short;
    }
    /** 槓が成立した数を数え、四槓散了ありなら2人以上で4回目の槓を覚える（打牌が通ったら途中流局）。 */
    _countKan(seat) {
      const r = this.r;
      r.kanCount++; r.kanSeats.add(seat);
      if (this.suukan && r.kanCount === 4 && r.kanSeats.size >= 2) r.suukan = true;
    }
    /** 立直後の暗槓: ツモった牌で、待ちが変わらないときだけ（面子の読み方は変わってもよい。雀魂の段位戦。仕様書 3章）。 */
    _riichiAnkanOk(seat, k) {
      const r = this.r;
      if (r.drawn === null || k !== kindOf(r.drawn)) return false; // 送り槓は不可
      const hand = r.hands[seat], nm = r.melds[seat].length;
      const c13 = countsOf(hand); c13[k]--;
      const before = waitsOf(c13, nm);
      // ツモった牌が当たり牌なら、槓するとその待ちが無くなる（槓のあとの手の数え方では、4枚とも晒した牌も待ちに出てしまうので先に外す）
      if (!before.length || before.includes(k)) return false;
      const cAfter = countsOf(hand); cAfter[k] -= 4;
      return before.join() === waitsOf(cAfter, nm + 1).join();
    }

    /** 席 seat の待ち牌の種類（手番でないとき＝手が 13 − 3×副露 枚のとき）。all は waitsOf と同じ。 */
    waits(seat, all) {
      const r = this.r;
      return waitsOf(countsOf(r.hands[seat]), r.melds[seat].length, all);
    }
    isFuriten(seat) {
      const r = this.r;
      if (r.furitenTemp[seat] || r.furitenRiichi[seat]) return true;
      const w = this.waits(seat, true);
      return r.river[seat].some(e => w.includes(kindOf(e.id)));
    }

    /** 和了の点数（役が無い・和了形でないなら null）。winId: 和了牌。ロンのときは手に足して数える。 */
    _score(seat, winId, { tsumo, chankan }) {
      const r = this.r;
      const ids = r.hands[seat].slice();
      if (!tsumo) ids.push(winId);
      let aka = ids.filter(isRed).length;
      for (const m of r.melds[seat]) aka += m.tiles.filter(isRed).length;
      const melds = r.melds[seat].map(m => ({
        type: m.type === "kakan" ? "minkan" : m.type,
        tile: Math.min(...m.tiles.map(kindOf)),
      }));
      const first = r.noCalls && r.river[seat].length === 0;
      const ctx = {
        tsumo: !!tsumo, oya: seat === this.oya, bakaze: 27 + this.bakaze, jikaze: this.jikaze(seat),
        riichi: r.riichi[seat], ippatsu: r.ippatsu[seat],
        haitei: !!tsumo && r.liveLeft === 0 && !r.rinshan,
        houtei: !tsumo && !chankan && r.liveLeft === 0,
        rinshan: !!tsumo && r.rinshan, chankan: !!chankan,
        dora: r.doraInd.map(kindOf), ura: r.riichi[seat] ? r.uraInd.map(kindOf) : null,
        tenhou: !!tsumo && first && seat === this.oya,
        chiihou: !!tsumo && first && seat !== this.oya,
      };
      const c = countsOf(ids);
      if (!ctx.tenhou) return MJ.scoreHand({ c, aka, melds, win: kindOf(winId) }, ctx);
      // 天和は14枚のどれを和了牌に取ってもよい。いちばん高くなる牌で数える（雀魂の段位戦。例: 純正九蓮宝燈）。万能牌があれば、それがなる牌も和了牌に取れる
      let best = null;
      for (let k = 0; k < 34; k++) {
        if (!c[k] && !c[MJ.WILD_KIND]) continue;
        const res = MJ.scoreHand({ c, aka, melds, win: k }, ctx);
        if (res && (!best || res.points > best.points || (res.points === best.points && res.yakuman > best.yakuman))) best = res;
      }
      return best;
    }
    _canRon(seat, id, { chankan, kokushiOnly }) {
      const r = this.r, k = kindOf(id);
      if (!this.waits(seat, true).includes(k)) return false;
      if (this.isFuriten(seat)) return false;
      if (kokushiOnly) {
        const c = countsOf(r.hands[seat]); c[k]++;
        if (r.melds[seat].length || MJ.kokushiShanten(c) !== -1) return false;
      }
      return !!this._score(seat, id, { tsumo: false, chankan });
    }

    // ---------- 行動の受付 ----------
    act(seat, action) {
      if (!(seat in this.pending)) throw new Error(`席 ${seat} はいま行動できません`);
      if (seat in this.responses) throw new Error(`席 ${seat} は行動済みです`);
      const o = this.pending[seat];
      if (this.phase === "turn") return this._actTurn(seat, o, action);
      if (this.phase !== "call") throw new Error("いまは行動を受け付けていません");
      this._checkCallAction(o, action);
      this.responses[seat] = action;
      if (this.callDecided()) this._resolveCalls();
    }
    /**
     * 鳴きの問いの結果が、答えた席の分（と extra: {席: 行動}）だけで決まるか。まだ答えていない席は、何を選んでも結果が変わらなければ見送りとして扱う
     * （例: 上家のチーを待たずに、対面のポンを通す）。ロンできる席の答えはいつも待つ（ダブロンになりうる）。
     */
    callDecided(extra) {
      if (this.phase !== "call") return false;
      const resp = Object.assign({}, this.responses, extra), from = this.r.last.seat;
      const order = [1, 2, 3].map(d => (from + d) % 4).filter(s => s in this.pending);
      const open = order.filter(s => !(s in resp));
      if (!open.length) return true;
      if (open.some(s => this.pending[s].ron)) return false;
      if (order.some(s => s in resp && resp[s].type === "ron")) return true;
      const big = order.findIndex(s => s in resp && (resp[s].type === "pon" || resp[s].type === "kan"));
      if (big < 0) return false;
      // 打った人に近い席が先に取る（牌操作の写しで、2人がポンできることがある）。それより前でポン・カンできる席の答えは待つ
      return !order.slice(0, big).some(s => !(s in resp) && (this.pending[s].pon.length || this.pending[s].kan));
    }
    _actTurn(seat, o, a) {
      const r = this.r;
      switch (a.type) {
        case "tsumo":
          if (!o.tsumo) throw new Error("ツモ和了できません");
          return this._win([seat], { tsumo: true, tile: r.drawn });
        case "kyushu":
          if (!o.kyushu) throw new Error("九種九牌にできません");
          return this._abort("kyushu", seat);
        case "ankan":
          if (!o.ankan.includes(a.kind)) throw new Error("暗槓できません");
          return this._ankan(seat, a.kind);
        case "kakan":
          if (!o.kakan.includes(a.id)) throw new Error("加槓できません");
          return this._kakan(seat, a.id);
        case "discard":
          if (a.riichi ? !o.riichi.includes(a.id) : !o.discards.includes(a.id)) throw new Error("その牌は切れません");
          return this._discard(seat, a.id, !!a.riichi);
        default:
          throw new Error(`知らない行動: ${a.type}`);
      }
    }
    _checkCallAction(o, a) {
      const sameSet = (x, y) => x.length === y.length && x.slice().sort().join() === y.slice().sort().join();
      if (a.type === "pass") return;
      if (a.type === "ron" && o.ron) return;
      if (a.type === "kan" && o.kan) return;
      if (a.type === "pon" && o.pon.some(v => sameSet(v, a.tiles))) return;
      if (a.type === "chi" && o.chi.some(v => sameSet(v, a.tiles))) return;
      throw new Error(`その鳴きはできません: ${a.type}`);
    }

    // ---------- 打牌 ----------
    _discard(seat, id, declare) {
      const r = this.r, hand = r.hands[seat];
      const tsumogiri = id === r.drawn;
      r.riichiDouble = r.noCalls && r.river[seat].length === 0;
      hand.splice(hand.indexOf(id), 1);
      hand.sort(byTile);
      r.river[seat].push({ id, tsumogiri, riichi: declare, called: false });
      r.drawn = null; r.rinshan = false; r.afterCall = false; r.kuikae = [];
      if (r.riichi[seat]) r.ippatsu[seat] = false;
      if (declare) r.riichiPending = seat;
      this._emit({ t: "discard", seat, id, tsumogiri, riichi: declare });
      this._flipPendingKanDora();
      r.last = { type: "discard", seat, id };

      const k = kindOf(id), pend = {};
      for (let d = 1; d <= 3; d++) {
        const s = (seat + d) % 4;
        const opt = { kind: "call", tile: id, from: seat, ron: false, pon: [], chi: [], kan: false };
        if (this._canRon(s, id, {})) opt.ron = true;
        // 四槓散了になる打牌は、ロンだけを聞く（鳴いても流局する）
        if (!r.suukan && r.liveLeft > 0 && !r.riichi[s] && k !== MJ.WILD_KIND) { // 万能牌は切れない（仕様書 4章）が、河に来ても鳴かせない
          const same = r.hands[s].filter(t => kindOf(t) === k);
          // 鳴いたあとに切れる牌（同じ種類でも万能牌でもない牌）が残ること
          if (same.length >= 2 && r.hands[s].some(t => kindOf(t) !== k && !MJ.isWild(t))) opt.pon = pickVariants(same, 2);
          if (same.length >= 3 && this._kanRoom()) opt.kan = true; // 4枚以上は牌操作の写しがあるとき
          if (d === 1 && k < 27) opt.chi = this._chiVariants(s, k);
        }
        if (opt.ron || opt.pon.length || opt.chi.length || opt.kan) pend[s] = opt;
      }
      if (Object.keys(pend).length) {
        this.pending = pend; this.responses = {}; this.phase = "call";
      } else if (this._discardPassed()) {
        this._draw((seat + 1) % 4, false);
      }
    }
    _chiVariants(seat, k) {
      const hand = this.r.hands[seat], n = k % 9, out = [];
      const shapes = [];
      if (n >= 2) shapes.push([k - 2, k - 1]);
      if (n >= 1 && n <= 7) shapes.push([k - 1, k + 1]);
      if (n <= 6) shapes.push([k + 1, k + 2]);
      for (const [a, b] of shapes) {
        const as = hand.filter(t => kindOf(t) === a), bs = hand.filter(t => kindOf(t) === b);
        if (!as.length || !bs.length) continue;
        const forbidden = kuikaeKinds("chi", k, [a, b]);
        for (const va of pickVariants(as, 1)) {
          for (const vb of pickVariants(bs, 1)) {
            const pair = [va[0], vb[0]];
            // 鳴いたあとに切れる牌（喰い替えでも万能牌でもない牌）が残ること
            if (hand.some(t => !pair.includes(t) && !MJ.isWild(t) && !forbidden.includes(kindOf(t)))) out.push(pair);
          }
        }
      }
      return out;
    }
    /** その牌で和了れたのに和了らなかった人をフリテンにする（役が無い・フリテン中で選べなかった人も含む）。 */
    _markMissed(from, k, kokushiOnly) {
      const r = this.r;
      for (let s = 0; s < 4; s++) {
        if (s === from) continue;
        if (kokushiOnly) { // 暗槓は国士無双でしかロンできないので、国士無双の待ちの人だけ
          const c = countsOf(r.hands[s]); c[k]++;
          if (r.melds[s].length || MJ.kokushiShanten(c) !== -1) continue;
        }
        if (this.waits(s, true).includes(k)) {
          if (r.riichi[s]) r.furitenRiichi[s] = true; else r.furitenTemp[s] = true;
        }
      }
    }
    /** 打牌がロンされずに通ったあとの処理。局が続くなら true。 */
    _discardPassed() {
      const r = this.r, { seat, id } = r.last;
      this._markMissed(seat, kindOf(id));
      if (r.riichiPending === seat) {
        r.riichiPending = -1;
        r.riichi[seat] = r.riichiDouble ? 2 : 1;
        r.ippatsu[seat] = true;
        this.scores[seat] -= this.kyotakuPts;
        this.kyotaku++; // 供託は本数で数え、受け取るときに kyotakuPts を掛ける
        this._emit({ t: "riichi", seat });
        if (this.suucha && r.riichi.every(x => x > 0)) { this._abort("suucha"); return false; }
      }
      if (r.noCalls && r.river.every(v => v.length === 1)) {
        const k0 = kindOf(r.river[0][0].id);
        if (k0 >= 27 && k0 <= 30 && r.river.every(v => kindOf(v[0].id) === k0)) { this._abort("suufon"); return false; }
      }
      if (r.suukan) { this._abort("suukan"); return false; }
      return true;
    }
    _resolveCalls() {
      const r = this.r, last = r.last, from = last.seat;
      const resp = this.responses;
      const order = [1, 2, 3].map(d => (from + d) % 4).filter(s => s in resp); // 答えなかった席は見送り（callDecided）
      this.pending = {};
      const rons = order.filter(s => resp[s].type === "ron");
      if (rons.length) {
        if (last.type === "kan") this._undoRobbedKan(from, last);
        return this._win(rons, { tsumo: false, tile: last.id, from, chankan: last.type === "kan" });
      }
      if (last.type === "kan") return this._afterKanDeclared();
      if (!this._discardPassed()) return;
      const big = order.find(s => resp[s].type === "pon" || resp[s].type === "kan");
      if (big !== undefined) {
        if (resp[big].type === "pon") return this._meldCall(big, "pon", resp[big].tiles);
        return this._meldCall(big, "minkan", r.hands[big].filter(t => kindOf(t) === kindOf(last.id)).slice(0, 3));
      }
      const chi = order.find(s => resp[s].type === "chi");
      if (chi !== undefined) return this._meldCall(chi, "chi", resp[chi].tiles);
      this._draw((from + 1) % 4, false);
    }

    // ---------- 鳴き ----------
    _meldCall(seat, type, own) {
      const r = this.r, { seat: from, id } = r.last, hand = r.hands[seat];
      for (const t of own) hand.splice(hand.indexOf(t), 1);
      const riverTile = r.river[from][r.river[from].length - 1];
      riverTile.called = true;
      r.melds[seat].push({ type, tiles: own.concat([id]).sort(byTile), called: id, from });
      r.noCalls = false;
      r.ippatsu = [false, false, false, false];
      r.turn = seat; r.drawn = null;
      this._emit({ t: "call", seat, type, from });
      if (type !== "chi") this._checkPao(seat, from, kindOf(id));
      if (type === "minkan") {
        this._countKan(seat); r.pendingKanDora++;
        return this._draw(seat, true);
      }
      r.afterCall = true;
      r.kuikae = kuikaeKinds(type, kindOf(id), own.map(kindOf));
      this._setTurn();
    }
    /** 大三元・大四喜を確定させる牌を鳴かせた人を覚える（包）。 */
    _checkPao(seat, from, k) {
      const r = this.r;
      const ks = r.melds[seat].filter(m => m.type !== "chi").map(m => kindOf(m.tiles[0]));
      if (k >= 31 && [31, 32, 33].every(d => ks.includes(d))) r.pao[seat].daisangen = from;
      if (k >= 27 && k <= 30 && [27, 28, 29, 30].every(d => ks.includes(d))) r.pao[seat].daisuushi = from;
    }
    _ankan(seat, k) {
      const r = this.r, hand = r.hands[seat];
      this._flipPendingKanDora();
      const ids = hand.filter(t => kindOf(t) === k).slice(0, 4); // 5枚以上（牌操作の写し）なら残りは手に残す
      r.hands[seat] = hand.filter(t => !ids.includes(t)).sort(byTile); // ツモ牌を右端に残さない
      r.melds[seat].push({ type: "ankan", tiles: ids, called: null, from: null });
      r.noCalls = false; r.drawn = null;
      this._emit({ t: "call", seat, type: "ankan", from: seat });
      r.last = { type: "kan", seat, id: ids[0], ankan: true };
      this._offerChankan(seat, ids[0], true);
    }
    _kakan(seat, id) {
      const r = this.r, hand = r.hands[seat];
      this._flipPendingKanDora();
      const meld = r.melds[seat].find(m => m.type === "pon" && kindOf(m.tiles[0]) === kindOf(id));
      hand.splice(hand.indexOf(id), 1);
      hand.sort(byTile); // ツモ牌を右端に残さない
      meld.type = "kakan"; meld.tiles.push(id); meld.added = id;
      r.noCalls = false; r.drawn = null;
      this._emit({ t: "call", seat, type: "kakan", from: seat });
      r.last = { type: "kan", seat, id, ankan: false };
      this._offerChankan(seat, id, false);
    }
    _offerChankan(seat, id, kokushiOnly) {
      const pend = {};
      for (let d = 1; d <= 3; d++) {
        const s = (seat + d) % 4;
        if (this._canRon(s, id, { chankan: true, kokushiOnly })) {
          pend[s] = { kind: "call", tile: id, from: seat, ron: true, pon: [], chi: [], kan: false, chankan: true };
        }
      }
      if (Object.keys(pend).length) {
        this.pending = pend; this.responses = {}; this.phase = "call";
      } else this._afterKanDeclared();
    }
    /** 槍槓で奪われた槓を戻す（加槓はポンに、暗槓は残りの牌を手に）。奪われた牌は和了った人のもの。 */
    _undoRobbedKan(seat, last) {
      const r = this.r, melds = r.melds[seat];
      const i = melds.findIndex(m => m.tiles.includes(last.id));
      if (i < 0) return;
      const m = melds[i];
      r.robbed = last.id;
      if (last.ankan) {
        melds.splice(i, 1);
        r.hands[seat] = r.hands[seat].concat(m.tiles.filter(t => t !== last.id)).sort(byTile);
      } else {
        m.type = "pon"; m.tiles = m.tiles.filter(t => t !== last.id); delete m.added;
      }
    }
    _afterKanDeclared() {
      const r = this.r, { seat, id, ankan } = r.last;
      this._markMissed(seat, kindOf(id), ankan);
      r.ippatsu = [false, false, false, false];
      this._countKan(seat);
      if (ankan) this._flipDora(); else r.pendingKanDora++;
      this._draw(seat, true);
    }

    // ---------- 和了 ----------
    _win(winners, info) {
      const r = this.r, honba = this.honba, oya = this.oya;
      const deltas = [0, 0, 0, 0], wins = [];
      const before = this.scores.slice();
      this.rig.fixUra(this, winners, info); // 牌操作の裏ドラの指定: 立直して和了った席に合わせて裏ドラ表示牌を選び直す（点数を数える前に）
      winners.forEach((seat, i) => {
        const res = this._score(seat, info.tile, { tsumo: info.tsumo, chankan: info.chankan });
        const isOya = seat === oya, d = [0, 0, 0, 0];
        const hb = i === 0 ? honba : 0; // 本場と供託は、放銃者から数えて最初の和了者が取る
        const paoParts = [];
        if (res.yakuman) {
          const names = res.yaku.map(y => y[0]);
          if (names.includes("大三元") && r.pao[seat].daisangen !== undefined) paoParts.push([r.pao[seat].daisangen, 1]);
          if (names.includes("大四喜") && r.pao[seat].daisuushi !== undefined) paoParts.push([r.pao[seat].daisuushi, 2]);
        }
        const paoN = paoParts.reduce((s, p) => s + p[1], 0);
        const restBase = res.yakuman ? 8000 * (res.yakuman - paoN) : res.base;
        // 牌操作の満貫以上の倍率（仕様書 4章）。満貫以上の和了の点に掛け、払う人ごとに 100点単位に切り上げる。本場・供託には掛けない
        const rate = res.yakuman || res.base >= 2000 ? this.rig.limitRate(seat) : 1;
        const up = amt => Math.ceil(Math.round(amt * rate) / 100) * 100;
        const move = (from, to, amt) => { d[from] -= amt; d[to] += amt; };
        if (info.tsumo) {
          if (restBase > 0) {
            const pay = MJ.payment(restBase, isOya, true);
            for (let o = 0; o < 4; o++) if (o !== seat) move(o, seat, up(isOya ? pay.each : o === oya ? pay.oya : pay.ko));
          }
          for (const [p, n] of paoParts) move(p, seat, up(MJ.payment(8000 * n, isOya, false).total));
          // 本場はロンの点（honbaPts）で数え、ツモは3人がその3分の1ずつ払う（仕様書 3章）
          if (paoParts.length) move(paoParts[0][0], seat, this.honbaPts * hb);
          else for (let o = 0; o < 4; o++) if (o !== seat) move(o, seat, this.honbaPts / 3 * hb);
        } else {
          if (restBase > 0) move(info.from, seat, up(MJ.payment(restBase, isOya, false).total));
          for (const [p, n] of paoParts) {
            const amt = up(MJ.payment(8000 * n, isOya, false).total);
            move(p, seat, amt / 2); move(info.from, seat, amt / 2);
          }
          move(paoParts.length ? paoParts[0][0] : info.from, seat, this.honbaPts * hb);
        }
        const points = d[seat] - this.honbaPts * hb; // 和了の点（倍率を掛けたあと。本場・供託を除く）
        if (i === 0) d[seat] += this.kyotaku * this.kyotakuPts;
        for (let o = 0; o < 4; o++) deltas[o] += d[o];
        wins.push({
          seat, from: info.tsumo ? null : info.from, tsumo: !!info.tsumo, tile: info.tile,
          hand: r.hands[seat].filter(t => !(info.tsumo && t === info.tile)),
          melds: r.melds[seat].map(copyMeld),
          riichi: r.riichi[seat] > 0, oya: isOya,
          yaku: res.yaku, han: res.han, fu: res.fu, yakuman: res.yakuman, base: res.base,
          wild: res.wild || null, // 万能牌を何の牌として数えたか（種類の配列。結果の板が使う）
          rate, points, // 満貫以上の倍率（1 ならふつう）と和了の点。結果の板が「×2」などと点数に使う
          gain: d[seat],
        });
      });
      r.riichiPending = -1;
      this.kyotaku = 0;
      for (let s = 0; s < 4; s++) this.scores[s] += deltas[s];
      const renchan = winners.includes(oya);
      this.result = {
        type: "win", wins, deltas, before, after: this.scores.slice(),
        doraInd: r.doraInd.slice(), uraInd: wins.some(w => w.riichi) ? r.uraInd.slice() : [],
      };
      this._endRound(renchan, renchan ? honba + 1 : 0, renchan);
    }

    // ---------- 流局 ----------
    _exhaustive() {
      const r = this.r, oya = this.oya;
      // 形式聴牌あり。ただし待ちが手に4枚ある牌だけの手はノーテン（waits の all を付けない。仕様書 3章）
      const tenpai = [0, 1, 2, 3].map(s => this.waits(s, false).length > 0);
      // 万能牌は切れない（2026-12-10）ので河に来ないが、来ても流し満貫にしない（1・9・字牌ではない）
      const nagashi = [0, 1, 2, 3].filter(s => r.river[s].length > 0 &&
        r.river[s].every(e => !MJ.isWild(e.id) && MJ.isYaochu(kindOf(e.id)) && !e.called));
      const deltas = [0, 0, 0, 0], before = this.scores.slice();
      if (nagashi.length) {
        for (const s of nagashi) {
          const pay = MJ.payment(2000, s === oya, true);
          for (let o = 0; o < 4; o++) {
            if (o === s) continue;
            const amt = s === oya ? pay.each : o === oya ? pay.oya : pay.ko;
            deltas[o] -= amt; deltas[s] += amt;
          }
        }
      } else {
        const n = tenpai.filter(Boolean).length;
        if (n > 0 && n < 4) {
          for (let s = 0; s < 4; s++) deltas[s] += tenpai[s] ? this.notenPts / n : -this.notenPts / (4 - n); // 罰符は場の合計（仕様書 3章）
        }
      }
      for (let s = 0; s < 4; s++) this.scores[s] += deltas[s];
      this.result = {
        type: "ryukyoku", reason: "exhaustive", tenpai, nagashi, deltas, before, after: this.scores.slice(),
        hands: [0, 1, 2, 3].map(s => (tenpai[s] ? r.hands[s].slice() : null)),
        melds: r.melds.map(ms => ms.map(copyMeld)),
      };
      this._endRound(tenpai[oya], this.honba + 1, tenpai[oya]);
    }
    /** 途中流局。reason: kyushu（九種九牌）・suufon（四風連打）・suukan（四槓散了）・suucha（四家立直） */
    _abort(reason, seat) {
      const r = this.r;
      this.result = {
        type: "ryukyoku", reason, seat: seat === undefined ? null : seat, deltas: [0, 0, 0, 0],
        before: this.scores.slice(), after: this.scores.slice(),
        tenpai: [false, false, false, false], nagashi: [],
        hands: [0, 1, 2, 3].map(s => (s === seat ? r.hands[s].slice() : null)),
        melds: r.melds.map(ms => ms.map(copyMeld)),
      };
      this._endRound(true, this.honba + 1, false);
    }
    /** renchan: 親が続くか。honba: 次の局の本場。stopOk: オーラスの和了止め・聴牌止めの対象になる終わり方か。 */
    _endRound(renchan, honba, stopOk) {
      this.next = { renchan, honba, stopOk };
      this.pending = {}; this.responses = {};
      this.phase = "roundEnd";
      this._emit({ t: "roundEnd" });
    }

    // ---------- 一手戻す（仕様書 6.15章） ----------
    /** いまの状態の写し（restore に渡す）。乱数の状態も入れる（戻したあと同じ牌が来る）。 */
    snapshot() {
      const own = {}, rig = {};
      for (const k of Object.keys(this)) if (!SNAP_SKIP.has(k)) own[k] = this[k];
      for (const k of RIG_SNAP) rig[k] = this.rig[k];
      // 1回の structuredClone で写す（rig.pool と r.pool は同じ配列。別々に写すと、戻したあとで別の袋になる）
      return { data: structuredClone({ own, rig }), events: this.events.length, rng: this.rng.state(), rigConfig: this.rig.config };
    }
    /** snapshot の時点へ戻す。 */
    restore(snap) {
      const d = structuredClone(snap.data); // 同じ写しから何回戻しても、写しの中身が変わらないように
      Object.assign(this, d.own);
      Object.assign(this.rig, d.rig);
      this.rig.afterRestore(snap.rigConfig);
      this.events.length = snap.events;
      this.rng.state(snap.rng);
    }

    // ---------- つづきから（仕様書 6.16章） ----------
    /** 対局の中身（loadData に渡す）。写しは作らない（table.js の save がすぐ文字にする）。できごとと乱数は別に持つ。 */
    saveData() {
      const own = {}, rig = {};
      for (const k of Object.keys(this)) if (!SNAP_SKIP.has(k)) own[k] = this[k];
      for (const k of RIG_SNAP) rig[k] = this.rig[k];
      return { own, rig, rng: this.rng.state(), rigConfig: this.rig.config };
    }
    /** saveData の中身を入れる。牌操作の設定は、作るときに渡したもの（いまの設定）のまま効かせる（一手戻すと同じ）。 */
    loadData(d) {
      Object.assign(this, d.own);
      Object.assign(this.rig, d.rig);
      this.rig.afterRestore(d.rigConfig);
      this.rng.state(d.rng);
    }

    // ---------- 局の移り変わりと終局 ----------
    rankOrder() {
      return [0, 1, 2, 3].sort((a, b) =>
        this.scores[b] - this.scores[a] || ((a - this.chicha + 4) % 4) - ((b - this.chicha + 4) % 4));
    }
    nextRound() {
      if (this.phase !== "roundEnd") throw new Error("局が終わっていません");
      const { renchan, honba, stopOk } = this.next;
      const finalWind = { east: 0, south: 1, full: 3 }[this.length];
      const top = Math.max(...this.scores);
      const allLast = this.bakaze === finalWind && this.kyoku === 3;
      const extension = this.bakaze > finalWind;
      let end = this.scores.some(s => s < 0);
      // 親を含むダブロン・トリプルロンは、延長中に目標を超えた人がいても連荘を優先する（雀魂の段位戦ルール説明。仕様書 3章）
      const multiOya = renchan && this.result && this.result.type === "win" && this.result.wins.length > 1;
      if (!end) {
        if (extension && top >= this.goal && !multiOya) end = true;
        else if (renchan) {
          if (allLast && stopOk && this.rankOrder()[0] === this.oya && this.scores[this.oya] >= this.goal) end = true;
        } else if (allLast && (top >= this.goal || this.length === "full")) end = true; // 全荘は延長しない（北4局で親が流れたら終わり）
        else if (extension && this.kyoku === 3) end = true;
      }
      if (end) return this._finish();
      this.honba = honba;
      if (!renchan) {
        this.kyoku++;
        if (this.kyoku === 4) { this.kyoku = 0; this.bakaze++; }
      }
      this.startRound();
    }
    _finish() {
      const order = this.rankOrder();
      this.scores[order[0]] += this.kyotaku * this.kyotakuPts;
      this.kyotaku = 0;
      this.final = {
        order, scores: this.scores.slice(),
        points: order.map((s, i) => Math.round(((this.scores[s] - this.starts[s]) / 1000 + UMA[i]) * 10) / 10),
      };
      this.phase = "gameEnd";
      this.pending = {};
      this._emit({ t: "gameEnd" });
    }

    // ---------- 席ごとの見える情報 ----------
    /** seat の人に見える情報だけを取り出す（オンラインではこれを各自へ送る）。 */
    view(seat) {
      const r = this.r;
      const v = {
        seat, names: this.names, scores: this.scores.slice(), chicha: this.chicha, oya: this.oya,
        bakaze: this.bakaze, kyoku: this.kyoku, honba: this.honba, kyotaku: this.kyotaku,
        phase: this.phase, length: this.length, start: this.start, starts: this.starts.slice(), doraStart: this.doraStart, suukan: this.suukan, suucha: this.suucha,
        honbaPts: this.honbaPts, notenPts: this.notenPts, kyotakuPts: this.kyotakuPts,
        options: this.pending[seat] && !(seat in this.responses) ? this.pending[seat] : null,
        result: this.result, final: this.final,
      };
      if (!r) return v;
      // 待ちとフリテン: 自分の番でツモった直後は、ツモ牌を除いた13枚で見る（鳴いた直後は出さない）
      const handTurn = r.hands[seat].length % 3 === 2;
      const base = !handTurn ? r.hands[seat] : r.turn === seat && r.drawn !== null ? r.hands[seat].filter(t => t !== r.drawn) : null;
      const waits = base ? waitsOf(countsOf(base), r.melds[seat].length, true) : []; // isFuriten・assist.js と同じ数え方
      // 見逃しのフリテンは、鳴いた直後の番にも入れる（切っても解けない。仕様書 3章。assist.js が切ったあとの待ちに使う）
      const furiten = r.furitenTemp[seat] || r.furitenRiichi[seat] || (!!base && r.river[seat].some(e => waits.includes(kindOf(e.id))));
      Object.assign(v, {
        liveLeft: r.liveLeft, doraInd: r.doraInd.slice(), turn: r.turn,
        hand: r.hands[seat].filter(t => t !== r.drawn || r.turn !== seat),
        drawn: r.turn === seat ? r.drawn : null,
        handCounts: r.hands.map(h => h.length),
        hasDrawn: r.drawn !== null,
        melds: r.melds.map(ms => ms.map(copyMeld)),
        rivers: r.river.map(v2 => v2.map(e => ({ id: e.id, tsumogiri: e.tsumogiri, riichi: e.riichi, called: e.called }))),
        riichi: r.riichi.slice(),
        riichiPending: r.riichiPending,
        last: r.last ? { type: r.last.type, seat: r.last.seat, id: r.last.id } : null,
        waits, furiten,
      });
      return v;
    }
  }

  return { Game, kindOf, isRed, byTile, countsOf, waitsOf, mulberry32, kuikaeKinds, START_SCORE, GOAL_SCORE, LENGTHS, LENGTH_NAME, cleanLength, cleanStart, DORA_STARTS, cleanDoraStart, POINT_RULES, cleanPoint };
});
