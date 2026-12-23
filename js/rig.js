/*
 * rig.js — 牌操作（配牌とツモを意図的に選ぶ）。game.js が配牌（deal）とツモ（pick）のたびに呼ぶ。
 * ブラウザでは window.Rig、node では require。
 *
 * 設定（config）:
 *   enabled: false なら全部ふつうの抽選。
 *   showToAll: 牌操作の内容をほかの参加者の画面にも出すか（画面側が使う。ここでは持つだけ）。
 *   seats[4]: 席ごと。
 *     luck   -3〜4（-3 最悪・-2 悪い・-1 少し悪い・0 ふつう・1 少し良い・2 良い・3 とても良い・4 最高）。配牌の良さと、有効牌・和了牌を引く確率。
 *     shanten 配牌のシャンテン数の指定（null おまかせ・0 テンパイ・1〜5）。指定すると、運による配牌の選び直しの代わりに、その近さの手を配る。
 *     theme  "none" | "tanyao"（2〜8だけ）| "honitsu"（1色＋字牌）| "chinitsu"（1色だけ）| "toitoi"（同じ牌が重なる）| "yakuhai"（役牌の対子から始まる）
 *     suit   "auto" | "m" | "p" | "s"（honitsu・chinitsu の色。auto は局ごとに抽選）
 *     guard  true なら、他家の当たり牌をツモらない（CPU がこの席からロンしない扱いは cpu.js 側）。
 *     hand   配牌の指定（牌の文字列の並び。'1m'〜'9s'・赤は '5mr'・字牌は E S W N P F C。13枚に足りない分は抽選）。
 *     draws  ツモの予約（同じ書き方。毎局、最初のツモから順にこの牌を引く）。
 *            予約した牌は局の最初に取り置きする（this.reserved。袋には入れたまま、ほかの抽選の対象から外す）。
 *     block  出ない牌（同じ書き方。赤は書かない。種類ごと）。この席の配牌の抽選とツモに来ない（配牌の指定・ツモの予約は別。
 *            入れられる牌がほかに無いときだけ来る）。ほかの席には来る。
 *     dora   配牌ドラの枚数（null おまかせ・0〜7）。配牌の13枚のうちドラの牌（表ドラの種類と赤5。画面で光る牌）をこの枚数にする。
 *            どれかの席が指定していると、配る前に1枚目のドラ表示牌を決める（preDora。game.js の _flipDora が使う）。
 *            局の始めの表示牌が2枚以上なら、2枚目からは配ったあとに枚数を崩さない表示牌を選ぶ（startDora）。光る牌は始めの表示牌の全部で数える。
 *            配牌の指定・役牌テーマで先に入った牌も数え、残りの抽選で合わせる。テーマ・出ない牌に合う牌で足りなければ、いちばん近い枚数。
 *     ura    裏ドラの乗る枚数（null おまかせ・0〜4）。この席が立直して和了ったとき、裏ドラ表示牌を和了った手に合わせて選び直す（fixUra。
 *            カンで表示牌が増えていれば合計で数える。合わせられなければ、いちばん近い枚数）。
 *     mult   満貫以上の点数の倍率（MULTS の値。1 ふつう）。この席が満貫以上を和了ったときにもらう点に掛ける（limitRate。game.js の _win が使う。仕様書 4章）。
 *     wild   true なら、毎局の配牌の13枚のうち1枚を万能牌（番号 MJ.WILD + 席）にする（仕様書 4章）。代わりに袋から1枚抜く（_dropOne。山の枚数は変えない）。
 *            配牌の指定はそのぶん12枚まで使う。山にはまぜない。
 *   hand と draws は同じ牌を何枚でも書ける。袋に残っていない牌は写し（_extra。番号 136 以上）を作り、
 *   代わりに袋から別の牌を1枚抜く（山の枚数は変えない）。写しは配牌の指定・ツモの予約のときだけ作る。
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./calc.js"));
  else root.Rig = factory(root.MJ);
})(typeof self !== "undefined" ? self : this, function (MJ) {
  "use strict";

  // 136 以上は牌操作で作った写し（_extraId）。MJ.WILD 以上は万能牌（deal が配る。種類は MJ.WILD_KIND）
  const kindOf = id => (id >= MJ.WILD ? MJ.WILD_KIND : (id % 136) >> 2);
  const isRed = id => { if (id >= MJ.WILD) return false; const b = id % 136; return b === 16 || b === 52 || b === 88; };
  const isDoraTile = (id, d) => kindOf(id) === d || isRed(id); // d: 表ドラの種類。赤5もドラ（画面で光る牌。ui.js の isDora と同じ）
  function shuffle(arr, rand) {
    for (let i = arr.length - 1; i > 0; i--) { const j = rand(i + 1); [arr[i], arr[j]] = [arr[j], arr[i]]; }
    return arr;
  }
  /** 種類ごとの枚数（35 番目は万能牌。calc.js のシャンテン数が数える）。 */
  function countsOf(ids) {
    const c = new Array(35).fill(0);
    for (const t of ids) c[kindOf(t)]++;
    return c;
  }

  // 運ごとの数値。LUCK_RATE（本人が決めた和了率の目安。仕様書「牌操作」）に合うように、tools/luck-rate.js で測って決めた。
  //   tries: 配牌を何回引いて、いちばん良い（運が悪い側は、いちばん悪い）ものを選ぶか
  //   draw : 聴牌前に有効牌を引かせる確率　　win: 聴牌後に和了牌を引かせる確率　　avoid: 有効牌・和了牌を避けさせる確率（運が悪い側）
  const LUCK = {
    "-3": { tries: 1, avoid: 0.75 },
    "-2": { tries: 1, avoid: 0.44 },
    "-1": { tries: 1, avoid: 0.18 },
    "0": { tries: 1 },
    "1": { tries: 1, draw: 0.05, win: 0.02 },
    "2": { tries: 2, draw: 0.075, win: 0.035 },
    "3": { tries: 2, draw: 0.17, win: 0.085 },
    "4": { tries: 2, draw: 0.4, win: 0.24 },
  };
  // 和了率の目安（%）。CPU（強さ ふつう）が打ったときの、その席の1局あたり。ほかの3席の運はふつう。画面の小窓に出す
  const LUCK_RATE = { "-3": 5, "-2": 12, "-1": 18, "0": 24, "1": 30, "2": 36, "3": 50, "4": 75 };
  const FIT_TRIES = 12; // 配牌のシャンテン数の指定: 抜き出す候補を作り直して試す回数
  const TOITOI_RATE = 0.3; // 対々テーマで運がふつうのとき: 手にある牌をもう1枚引かせる確率
  const YAKUHAI_FEED_RATE = 0.25; // 役牌テーマ: 残りの役牌を他家に引かせる確率（切られてポンできるように）

  const LUCKS = [-3, -2, -1, 0, 1, 2, 3, 4];
  const SHANTENS = [0, 1, 2, 3, 4, 5]; // 配牌のシャンテン数として選べる値
  const DORAS = [0, 1, 2, 3, 4, 5, 6, 7]; // 配牌ドラの枚数として選べる値（表ドラ4枚＋赤3枚まで。本人決定 2026-12-08）
  const URAS = [0, 1, 2, 3, 4]; // 裏ドラの乗る枚数として選べる値（本人決定 2026-12-08）
  const MULTS = [0.5, 1, 1.5, 2]; // 満貫以上の点数の倍率として選べる値（本人決定 2026-12-09）
  const THEMES = ["none", "tanyao", "honitsu", "chinitsu", "toitoi", "yakuhai"];
  const SUITS = ["auto", "m", "p", "s"];

  function defaultSeat() { return { luck: 0, theme: "none", suit: "auto", guard: false, shanten: null, hand: [], draws: [], block: [], dora: null, ura: null, mult: 1, wild: false }; }
  function defaultConfig() {
    return { enabled: true, showToAll: false, seats: [defaultSeat(), defaultSeat(), defaultSeat(), defaultSeat()] };
  }
  function validSpec(s) {
    return typeof s === "string" && (/^[1-9][mps]$/.test(s) || /^5[mps]r$/.test(s) || MJ.HONORS.includes(s));
  }
  /** どんな入力でも、決まった形の設定にそろえる。 */
  function normalize(config) {
    const out = defaultConfig();
    if (!config || typeof config !== "object") return out;
    out.enabled = config.enabled !== false;
    out.showToAll = !!config.showToAll;
    for (let s = 0; s < 4; s++) {
      const src = (config.seats && config.seats[s]) || {};
      const dst = out.seats[s];
      if (LUCKS.includes(src.luck)) dst.luck = src.luck;
      if (THEMES.includes(src.theme)) dst.theme = src.theme;
      if (SUITS.includes(src.suit)) dst.suit = src.suit;
      dst.guard = !!src.guard;
      dst.wild = src.wild === true;
      if (SHANTENS.includes(src.shanten)) dst.shanten = src.shanten;
      if (DORAS.includes(src.dora)) dst.dora = src.dora;
      if (URAS.includes(src.ura)) dst.ura = src.ura;
      if (MULTS.includes(src.mult)) dst.mult = src.mult;
      if (Array.isArray(src.hand)) dst.hand = src.hand.filter(validSpec).slice(0, 13);
      if (Array.isArray(src.draws)) dst.draws = src.draws.filter(validSpec).slice(0, 18);
      if (Array.isArray(src.block)) dst.block = src.block.filter(sp => validSpec(sp) && !MJ.isRed(sp)).filter((sp, i, a) => a.indexOf(sp) === i).slice(0, 34);
    }
    return out;
  }
  /** 出ない牌に spec を足せるか（赤は書かない・同じ種類は1回だけ）。 */
  function canBlock(cfg, spec) { return !MJ.isRed(spec) && !cfg.block.includes(spec); }
  /** その席に何か操作が入っているか。 */
  function seatActive(cfg) {
    return cfg.luck !== 0 || cfg.theme !== "none" || cfg.guard || cfg.shanten !== null || cfg.hand.length > 0 || cfg.draws.length > 0 || cfg.block.length > 0 ||
      cfg.dora !== null || cfg.ura !== null || cfg.mult !== 1 || cfg.wild;
  }

  class Rig {
    constructor(config, rng) {
      this.rng = rng;
      this.config = normalize(config);
      // queue: これから引く予約 [{id（袋に無かった予約は null）, spec}]。done: この局で引き終えた予約の spec（順に）
      this.round = [0, 1, 2, 3].map(() => ({ queue: [], done: [], suit: null, yakuhai: null }));
      this.reserved = new Set(); // ツモの予約で取り置きした牌の id
      this.pool = null;
      this.extraSeq = 1; // 写しの番号の通し（136 × extraSeq + 元の番号）
      this.preDora = null; // 配牌ドラの指定のために、配る前に決めた1枚目のドラ表示牌（firstDora で渡す）
      this.doraWants = []; // その局の配牌ドラの指定（deal で決める。startDora が使う）
    }
    /**
     * spec の写しの番号を作る（袋に残っていない牌を配牌の指定・ツモの予約で出すとき）。
     * 写しを手に入れるときは、代わりに袋の牌を1枚抜く（_dropOne。山の枚数を変えないため）。
     */
    _extraId(spec) {
      const k = MJ.tileIndex(spec), red = MJ.isRed(spec);
      return 136 * this.extraSeq++ + k * 4 + (red || !(k < 27 && k % 9 === 4) ? 0 : 1);
    }
    /** 袋から、取り置きしていない牌を1枚抜いて捨てる（写しの代わり）。 */
    _dropOne(pool) {
      const f = this._free(pool);
      this._takeId(pool, f[this._rand(f.length)]);
    }
    /** 対局の途中で設定を替える。運・テーマ・守り・ツモの予約は次のツモから、配牌の指定は次の局から効く。 */
    setConfig(config) {
      this.config = normalize(config);
      this._applySuits();
      if (this.pool) this._reserveQueues(this.pool);
    }
    /** 色を名指ししたら、その局のうちに切り替える（おまかせは配牌のときに決めた色のまま）。 */
    _applySuits() {
      for (let s = 0; s < 4; s++) {
        const suit = this.config.seats[s].suit;
        if (suit !== "auto") this.round[s].suit = "mps".indexOf(suit);
      }
    }
    /**
     * 一手戻した（game.js の restore が、局ごとの状態を戻したあとに呼ぶ）。old: 戻す先の時点の設定。
     * 設定は戻さないので、あとから変えた色とツモの予約を、戻した状態に当て直す。
     * 予約が同じなら取り置きを作り直さない（作り直すと別の牌を取り置いて、戻したあとに同じ牌が来なくなることがある）。
     */
    afterRestore(old) {
      if (old === this.config) return;
      this._applySuits();
      const key = c => JSON.stringify([c.enabled, c.seats.map(x => x.draws)]);
      if (this.pool && key(old) !== key(this.config)) this._reserveQueues(this.pool);
    }
    /**
     * ツモの予約の牌を袋の中から決めて取り置きする（袋に無い牌の予約は、順番が来たときに写しを渡す）。
     * 対局の途中で呼ばれたときは、この局で引き終えた分（done）を引き直さない: 予約の並びのうち done と先頭から
     * 一致している所までを引き終えた分とみなし、その続きから取り置きする。並びを途中から変えたら、変えた所から引く。
     */
    _reserveQueues(pool) {
      this.reserved.clear();
      for (let s = 0; s < 4; s++) {
        const st = this.round[s], queue = st.queue = [];
        if (!this.config.enabled) continue;
        const specs = this.config.seats[s].draws;
        let same = 0;
        while (same < st.done.length && same < specs.length && specs[same] === st.done[same]) same++;
        st.done.length = same;
        for (const spec of specs.slice(same)) {
          const i = this._findSpec(pool, spec);
          if (i >= 0) {
            this.reserved.add(pool[i]);
            queue.push({ id: pool[i], spec });
          } else queue.push({ id: this._extraId(spec), spec, extra: true }); // 袋に無い牌は、引く番が来たら写しを渡す
        }
      }
    }
    /** 取り置きしていない牌の一覧（1枚も無ければ袋の全部）。 */
    _free(pool) {
      if (!this.reserved.size) return pool.slice();
      const f = pool.filter(t => !this.reserved.has(t));
      return f.length ? f : pool.slice();
    }
    /** 牌操作と関係のない抽選（ドラ表示牌など）。取り置きの牌は避ける。 */
    takeRandom(pool) {
      const f = this._free(pool);
      return this._takeId(pool, f[this._rand(f.length)]);
    }
    /** 局の1枚目のドラ表示牌（配牌ドラの指定で配る前に決めてあればそれ。無ければ takeRandom）。game.js の _flipDora が呼ぶ。 */
    firstDora(pool) {
      if (this.preDora === null) return this.takeRandom(pool);
      const id = this.preDora;
      this.preDora = null;
      return id;
    }
    /**
     * 局の始めの2枚目からのドラ表示牌（ルールで始めの表示牌が2枚以上のとき。game.js の _flipDora が呼ぶ。仕様書 3章）。配牌ドラの指定が無ければ takeRandom。
     * 指定があれば、配ったあとの手で、始めの表示牌の全部で光る牌（表ドラの種類と赤5）の数と指定とのずれの合計がいちばん小さい表示牌を選ぶ
     * （1枚目で合わせた枚数を崩さないため）。ずれが同じなら、指定の席の手にある光る牌をドラ2枚分にしないもの（もうドラの種類を指す表示牌を避ける）。
     */
    startDora(game) {
      const r = game.r, pool = r.pool, wants = this.doraWants;
      if (!wants.length) return this.takeRandom(pool);
      const ds = r.doraInd.map(t => MJ.doraOf(kindOf(t)));
      const score = new Map(); // ドラになる種類 → 点（小さいほど良い）
      const scoreOf = d => {
        let gap = 0, doubled = 0;
        for (const { s, n } of wants) {
          const hand = r.hands[s];
          gap += Math.abs(hand.filter(t => isRed(t) || ds.includes(kindOf(t)) || kindOf(t) === d).length - n);
          if (ds.includes(d)) doubled += hand.filter(t => kindOf(t) === d).length;
        }
        return gap * 100 + doubled;
      };
      let best = Infinity, list = [];
      for (const t of this._free(pool)) {
        const d = MJ.doraOf(kindOf(t));
        if (!score.has(d)) score.set(d, scoreOf(d));
        const v = score.get(d);
        if (v < best) { best = v; list = [t]; } else if (v === best) list.push(t);
      }
      return this._takeId(pool, list[this._rand(list.length)]);
    }
    /**
     * 配牌ドラの指定（wants: [{s, n, allow, blocked}]）に合わせられる1枚目のドラ表示牌を袋から決めて取る。
     * 合わせられる = どの席も、先に手に入った牌（配牌の指定・役牌テーマ）のドラが n 枚以下で、足りない分のドラの牌が、手の空き（13 − 先に入った枚数）に収まり、
     * その席のテーマ・出ない牌に合って袋に残る（全部の席の足りない分の合計も袋に残る）。
     * 合わせられる表示牌が無ければ、各席の指定とのずれの合計がいちばん小さい表示牌から選ぶ（仕様書 4章「いちばん近い枚数」）。
     * 手の空きを数えないと、13枚とも指定した席で「あとで引いて足す」前提の表示牌を選び、指定より少なくなる。
     */
    _pickDora(game, wants) {
      const pool = game.r.pool, free = this._free(pool);
      const gapOf = cand => {
        const d = MJ.doraOf(kindOf(cand));
        let gap = 0, total = 0;
        for (const { s, n, allow, blocked } of wants) {
          const hand = game.r.hands[s], have = hand.filter(t => isDoraTile(t, d)).length;
          if (have >= n) { gap += have - n; continue; }
          const supply = free.filter(t => t !== cand && isDoraTile(t, d) && (!allow || allow(kindOf(t))) && !(blocked && blocked.has(kindOf(t)))).length;
          const add = Math.min(n - have, Math.max(0, 13 - hand.length), supply);
          gap += n - have - add;
          total += add;
        }
        return gap + Math.max(0, total - free.filter(t => t !== cand && isDoraTile(t, d)).length);
      };
      let best = Infinity, list = [];
      for (const t of free) {
        const g = gapOf(t);
        if (g < best) { best = g; list = [t]; } else if (g === best) list.push(t);
      }
      return this._takeId(pool, list[this._rand(list.length)]);
    }
    /**
     * 裏ドラの乗る枚数の指定（seats[].ura）: 立直して和了った席に合わせて、裏ドラ表示牌を袋から選び直す（game.js の _win が点数を数える前に呼ぶ）。
     * info: _win の和了の情報（tsumo・tile。ロンの牌は手に足して数える）。和了った人が2人以上なら、指定のある最初の人（放銃者から近い順）に合わせる。
     * 表示牌の枚数（カンで増えた分を含む）は変えず、乗る枚数の合計を合わせる（合わせられなければ、いちばん近い枚数）。
     */
    fixUra(game, winners, info) {
      if (!this.config.enabled) return;
      const r = game.r;
      const w = winners.find(s => r.riichi[s] && this.config.seats[s].ura !== null);
      if (w === undefined || !r.uraInd.length) return;
      const want = this.config.seats[w].ura;
      const tiles = r.hands[w].concat(info.tsumo ? [] : [info.tile]);
      for (const m of r.melds[w]) tiles.push(...m.tiles); // 立直のあとの暗槓
      const have = countsOf(tiles);
      const pool = r.pool;
      pool.push(...r.uraInd); // 前の表示牌を袋へ戻してから選び直す
      const slots = r.uraInd.length;
      // 表示牌になれる牌を「乗る枚数」ごとに分け、枚数の組を小さい順にたどって、合計が want にいちばん近い組を探す
      const byVal = new Map();
      for (const t of pool) {
        const v = have[MJ.doraOf(kindOf(t))];
        if (!byVal.has(v)) byVal.set(v, []);
        byVal.get(v).push(t);
      }
      const vals = [...byVal.keys()].sort((a, b) => a - b), used = new Map(), pick = [];
      let best = null, gap = Infinity, bestSum = -1;
      const dfs = (from, sum) => {
        if (pick.length === slots) {
          // ちょうどにできなければいちばん近い枚数。近い枚数が2つあれば多いほう（接待なので少なく外さない。Claude の判断 2026-12-08）
          const d = Math.abs(sum - want);
          if (d < gap || (d === gap && sum > bestSum)) { gap = d; bestSum = sum; best = pick.slice(); }
          return;
        }
        for (let i = from; i < vals.length && gap > 0; i++) {
          const v = vals[i], u = used.get(v) || 0;
          if (u >= byVal.get(v).length) continue;
          used.set(v, u + 1); pick.push(v);
          dfs(i, sum + v);
          pick.pop(); used.set(v, u);
        }
      };
      dfs(0, 0);
      r.uraInd = shuffle(best, n => this._rand(n)).map(v => {
        const arr = byVal.get(v), id = arr.splice(this._rand(arr.length), 1)[0];
        return this._takeId(pool, id);
      });
    }
    get active() { return this.config.enabled && this.config.seats.some(seatActive); }
    /** 席 seat が満貫以上を和了ったときにもらう点の倍率（「使う」を外していれば 1）。 */
    limitRate(seat) { return this.config.enabled ? this.config.seats[seat].mult : 1; }

    _rand(n) { return Math.floor(this.rng() * n); }
    _take(pool, index) {
      const id = pool[index];
      pool[index] = pool[pool.length - 1];
      pool.pop();
      return id;
    }
    _takeId(pool, id) { return this._take(pool, pool.indexOf(id)); }
    /** 指定の牌を袋から取る。袋に無ければ写しを作る（それもできなければ null）。 */
    _takeSpec(pool, spec) {
      const i = this._findSpec(pool, spec);
      if (i >= 0) return this._take(pool, i);
      this._dropOne(pool);
      return this._extraId(spec);
    }
    /** 袋の中で、取り置きしていない spec の牌（赤かどうかも同じ）の位置。無ければ -1。 */
    _findSpec(pool, spec) {
      const k = MJ.tileIndex(spec), red = MJ.isRed(spec);
      return pool.findIndex(t => kindOf(t) === k && isRed(t) === red && !this.reserved.has(t));
    }
    /** この席の「出ない牌」の種類（無ければ null）。 */
    _blocked(seat) {
      const b = this.config.seats[seat].block;
      return this.config.enabled && b.length ? new Set(b.map(MJ.tileIndex)) : null;
    }
    /** テーマで引いてよい牌の種類（制限なしは null）。 */
    _allow(seat) {
      const cfg = this.config.seats[seat], st = this.round[seat];
      switch (cfg.theme) {
        case "tanyao": return k => k < 27 && k % 9 >= 1 && k % 9 <= 7;
        case "honitsu": return k => k >= 27 || ((k / 9) | 0) === st.suit;
        case "chinitsu": return k => k < 27 && ((k / 9) | 0) === st.suit;
        default: return null;
      }
    }

    // ---------- 配牌 ----------
    deal(game) {
      const r = game.r, pool = r.pool, cfgs = this.config.seats, on = this.config.enabled;
      this.pool = pool;
      this.reserved.clear();
      this.extraSeq = 1;
      for (let s = 0; s < 4; s++) {
        const cfg = cfgs[s], st = this.round[s];
        st.queue = [];
        st.done = [];
        st.suit = cfg.suit === "auto" ? this._rand(3) : "mps".indexOf(cfg.suit);
        st.yakuhai = null;
      }
      if (on) {
        // 1. 万能牌（仕様書 4章）と指定の配牌。万能牌は13枚のうちの1枚なので、代わりに袋から1枚抜き（山の枚数を変えない）、指定は12枚まで使う
        for (let s = 0; s < 4; s++) {
          if (cfgs[s].wild) { r.hands[s].push(MJ.WILD + s); this._dropOne(pool); }
          for (const spec of cfgs[s].hand.slice(0, 13 - r.hands[s].length)) {
            const id = this._takeSpec(pool, spec);
            if (id !== null) r.hands[s].push(id);
          }
        }
        this._reserveQueues(pool);
        // 2. 役牌テーマ: 役牌の対子を先に持たせる
        for (let s = 0; s < 4; s++) {
          if (cfgs[s].theme !== "yakuhai" || r.hands[s].length > 11) continue;
          const free = this._free(pool), blocked = this._blocked(s);
          const kinds = [31, 32, 33, 27 + game.bakaze, game.jikaze(s)].filter(k => !(blocked && blocked.has(k)) && free.filter(t => kindOf(t) === k).length >= 3);
          if (!kinds.length) continue;
          const k = kinds[this._rand(kinds.length)];
          this.round[s].yakuhai = k;
          for (let n = 0; n < 2; n++) r.hands[s].push(this._takeId(pool, this._free(pool).find(t => kindOf(t) === k)));
        }
      }
      // 配牌ドラの指定があれば、配る前に1枚目のドラ表示牌を決める（指定が無ければ今までどおり配ったあとに抽選。乱数の順を変えないため）
      this.preDora = null;
      const wants = on ? [0, 1, 2, 3].filter(s => cfgs[s].dora !== null).map(s => ({ s, n: cfgs[s].dora, allow: this._allow(s), blocked: this._blocked(s) })) : [];
      this.doraWants = wants.map(({ s, n }) => ({ s, n })); // 局の始めの2枚目からのドラ表示牌（startDora）も使う。関数（allow）を入れない（一手戻すの写しを作れなくなる）
      if (wants.length) this.preDora = this._pickDora(game, wants);
      const dk = this.preDora === null ? null : MJ.doraOf(kindOf(this.preDora));
      // 3. 残りを配る。配牌ドラの指定がある席（その中では、引ける牌の限られる席）を先に、あとは運の良い席から選ばせる
      //    （指定の席を後ろにすると、ほかの席にドラを先に取られて枚数が届かない）
      const early = s => (cfgs[s].dora === null ? 0 : this._allow(s) || this._blocked(s) ? 2 : 1);
      const order = [0, 1, 2, 3].sort((a, b) => (on ? early(b) - early(a) || cfgs[b].luck - cfgs[a].luck : 0) || a - b);
      for (const s of order) {
        const need = 13 - r.hands[s].length;
        if (need <= 0) continue;
        const cfg = cfgs[s];
        const luck = on ? cfg.luck : 0;
        const allow = on ? this._allow(s) : null, blocked = this._blocked(s);
        const fit = on && cfg.shanten !== null; // 近さの指定があるときは、選び直しをしない
        const tries = fit ? 1 : LUCK[luck].tries;
        // 配牌ドラ: 抜き出す牌のうちドラの牌を何枚にするか（先に手に入った分を引く）。近さの指定で入れ替えるときもドラかどうかを保つ
        const dora = on && cfg.dora !== null && dk !== null ? { d: dk, n: Math.max(0, cfg.dora - r.hands[s].filter(t => isDoraTile(t, dk)).length) } : null;
        let best = null, bestScore = 0;
        for (let t = 0; t < tries; t++) {
          const sample = this._sample(pool, need, allow, blocked, dora);
          if (tries === 1) { best = sample; break; }
          const c = countsOf(r.hands[s].concat(sample));
          let score;
          if (cfg.theme === "toitoi") {
            score = 0;
            for (let k = 0; k < 34; k++) score -= c[k] >= 3 ? 3 : c[k] === 2 ? 2 : 0;
          } else score = MJ.shanten(c, 0);
          if (luck < 0) score = -score;
          if (best === null || score < bestScore) { best = sample; bestScore = score; }
        }
        if (fit) {
          // 抜き出す候補を作り直しながら、指定の近さになるまで試す（届かなければ、いちばん近かった形）
          let gap = 99;
          for (let t = 0; t < FIT_TRIES && gap > 0; t++) {
            const f = this._fitShanten(pool, r.hands[s], t === 0 ? best : this._sample(pool, need, allow, blocked, dora), cfg.shanten,
              k => (!allow || allow(k)) && !(blocked && blocked.has(k)), dora ? id => isDoraTile(id, dora.d) : null);
            if (Math.abs(f.shanten - cfg.shanten) < gap) { gap = Math.abs(f.shanten - cfg.shanten); best = f.ids; }
          }
        }
        for (const id of best) r.hands[s].push(this._takeId(pool, id));
      }
    }
    /**
     * 配牌のシャンテン数の指定: 抜き出す候補 sample の牌を1枚ずつ袋の牌と入れ替えて、fixed（指定の配牌など、もう手にある牌）と
     * 合わせた手のシャンテン数を target に近づける（袋は変えない）。入れ替える先が無くなったら、そこまでの形で返す。
     * 返すのは {ids: 抜き出す牌, shanten: fixed と合わせた手のシャンテン数}。
     * isD（配牌ドラの指定があるとき）: 牌がドラか。ドラの牌はドラの牌とだけ、ドラでない牌はドラでない牌とだけ入れ替える（ドラの枚数を変えない）。
     */
    _fitShanten(pool, fixed, sample, target, allow, isD) {
      const out = sample.slice();
      const c = countsOf(fixed.concat(out));
      const side = t => (isD ? (isD(t) ? 1 : 0) : 0);
      let s = MJ.shanten(c, 0);
      for (let step = 0; step < 16 && s !== target; step++) {
        const want = s > target ? s - 1 : s + 1;
        const used = new Set(out), avail = new Map(); // 入れられる牌（種類ごとに1枚。isD があれば、種類とドラかどうかごとに1枚）
        for (const t of this._free(pool)) {
          const k = kindOf(t), key = k * 2 + side(t);
          if (!used.has(t) && !avail.has(key) && (!allow || allow(k))) avail.set(key, t);
        }
        const moves = [], tried = new Set();
        for (let i = 0; i < out.length; i++) {
          const ko = kindOf(out[i]), so = side(out[i]);
          if (tried.has(ko * 2 + so)) continue;
          tried.add(ko * 2 + so);
          c[ko]--;
          for (const [key, id] of avail) {
            const ki = key >> 1;
            if (ki === ko || c[ki] >= 4 || (key & 1) !== so) continue;
            c[ki]++;
            if (MJ.shanten(c, 0) === want) moves.push([i, id]);
            c[ki]--;
          }
          c[ko]++;
        }
        if (!moves.length) break;
        const [i, id] = moves[this._rand(moves.length)];
        c[kindOf(out[i])]--;
        c[kindOf(id)]++;
        out[i] = id;
        s = want;
      }
      return { ids: out, shanten: s };
    }
    /**
     * 袋から need 枚を抜き出す候補を作る（袋は変えない）。allow に合い blocked に無い牌で足りなければ、blocked に無い牌、
     * それでも足りなければ残りの牌から。
     * dora（配牌ドラの指定 {d: ドラの種類, n: 枚数}）: 先にドラの牌を n 枚（allow に合い blocked に無い牌から。足りなければそこまで）、
     * 残りをドラでない牌から同じ順で選ぶ（ドラでない牌で足りないときだけ、ドラの牌も使う）。
     */
    _sample(pool, need, allow, blocked, dora) {
      const free = this._free(pool);
      const ok = t => !(blocked && blocked.has(kindOf(t)));
      const out = [];
      const drawFrom = (arr, upto = need) => {
        while (out.length < upto && arr.length) {
          const i = this._rand(arr.length);
          out.push(arr[i]);
          arr[i] = arr[arr.length - 1];
          arr.pop();
        }
      };
      if (dora) {
        const isD = t => isDoraTile(t, dora.d), fits = t => ok(t) && (!allow || allow(kindOf(t)));
        drawFrom(free.filter(t => isD(t) && fits(t)), Math.min(need, dora.n));
        const rest = t => !isD(t) && !out.includes(t);
        drawFrom(free.filter(t => rest(t) && fits(t)));
        if (out.length < need && blocked) drawFrom(free.filter(t => rest(t) && ok(t)));
        if (out.length < need) drawFrom(free.filter(rest));
        if (out.length < need) drawFrom(free.filter(t => !out.includes(t)));
        return out;
      }
      const src = free.filter(t => ok(t) && (!allow || allow(kindOf(t))));
      drawFrom(src);
      if (out.length < need && blocked) drawFrom(this._free(pool).filter(t => ok(t) && !out.includes(t)));
      if (out.length < need) drawFrom(this._free(pool).filter(t => !out.includes(t)));
      return out;
    }

    // ---------- ツモ ----------
    /** seat が次に引く牌を選び、袋から取り出して返す。呼ばれる時点で手は 13 − 3×副露 枚。 */
    pick(game, seat) {
      const r = game.r, pool = r.pool, cfg = this.config.seats[seat], st = this.round[seat];
      if (!this.config.enabled) return this._take(pool, this._rand(pool.length));
      // 1. 予約
      while (st.queue.length) {
        const { id, spec, extra } = st.queue.shift();
        st.done.push(spec);
        if (extra) { this._dropOne(pool); return id; }
        this.reserved.delete(id);
        if (pool.includes(id)) return this._takeId(pool, id);
        // 取り置きした牌が先にほかの席へ引かれていた（袋の残りが全部取り置きのとき、_free は袋の全部から選ぶ）。袋に無い牌と同じく写しを渡す
        this._dropOne(pool);
        return this._extraId(spec);
      }
      const blocked = this._blocked(seat);
      // 守り: 他家の当たり牌を引かない（2 と 3 で使う）
      let danger = null;
      if (cfg.guard) {
        danger = new Set();
        for (let o = 0; o < 4; o++) if (o !== seat) for (const w of game.waits(o, true)) danger.add(w); // ロンの判定と同じ数え方
      }
      const allow = this._allow(seat);
      // 2. 役牌テーマの席が対子で持っている役牌を、ほかの席に引かせる（引く席の守り・テーマに反する牌は引かせない）
      for (let o = 0; o < 4; o++) {
        const k = this.round[o].yakuhai;
        if (o === seat || k === null || this.config.seats[o].theme !== "yakuhai") continue;
        if (r.hands[o].filter(t => kindOf(t) === k).length !== 2) continue;
        if ((danger && danger.has(k)) || (allow && !allow(k)) || (blocked && blocked.has(k))) continue;
        const id = this._free(pool).find(t => kindOf(t) === k);
        if (id !== undefined && !this.reserved.has(id) && this.rng() < YAKUHAI_FEED_RATE) return this._takeId(pool, id);
      }
      let cand = this._free(pool);
      const narrow = pred => {
        const f = cand.filter(pred);
        if (f.length) cand = f;
        return f.length > 0;
      };
      // 3. 出ない牌（守り・テーマ・運より先に絞る）
      if (blocked) narrow(t => !blocked.has(kindOf(t)));
      // 守り
      if (danger && danger.size) narrow(t => !danger.has(kindOf(t)));
      // 4. テーマ
      if (allow) narrow(t => allow(kindOf(t)));
      // 5. 運
      if (cfg.luck !== 0 || cfg.theme === "toitoi") {
        const c = countsOf(r.hands[seat]), nm = r.melds[seat].length;
        const s0 = MJ.shanten(c, nm);
        const eff = new Set();
        for (let k = 0; k < 34; k++) {
          if (c[k] >= 4) continue;
          c[k]++;
          if (MJ.shanten(c, nm) < s0) eff.add(k);
          c[k]--;
        }
        if (cfg.theme === "toitoi" && s0 > 0) {
          // 対子・刻子が育つ牌を有効牌として扱う
          eff.clear();
          for (let k = 0; k < 34; k++) if (c[k] === 1 || c[k] === 2) eff.add(k);
        }
        const L = LUCK[cfg.luck];
        if (cfg.luck > 0) {
          if (this.rng() < (s0 === 0 ? L.win : L.draw)) narrow(t => eff.has(kindOf(t)));
        } else if (cfg.luck < 0) {
          if (this.rng() < L.avoid) narrow(t => !eff.has(kindOf(t)));
        } else if (this.rng() < TOITOI_RATE) narrow(t => eff.has(kindOf(t)));
      }
      return this._takeId(pool, cand[this._rand(cand.length)]);
    }
  }

  Rig.normalize = normalize;
  Rig.defaultConfig = defaultConfig;
  Rig.seatActive = seatActive;
  Rig.canBlock = canBlock;
  Rig.LUCKS = LUCKS;
  Rig.LUCK = LUCK;
  Rig.LUCK_RATE = LUCK_RATE;
  Rig.SHANTENS = SHANTENS;
  Rig.DORAS = DORAS;
  Rig.URAS = URAS;
  Rig.MULTS = MULTS;
  Rig.THEMES = THEMES;
  Rig.SUITS = SUITS;
  return Rig;
});
