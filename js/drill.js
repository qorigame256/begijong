/*
 * drill.js — 何切る問題（仕様書 6.13章）。CPU 4人を裏で打たせて、途中の自分の番の盤面を問題にする。画面を持たない。
 * ブラウザでは window.Drill、node では require。
 *
 *   Drill.make({level, seed, Mortal, Engine}) → 問題 {view, level, seat, log, tries, form}
 *     level: "easy" | "normal" | "hard" | "irregular"（変則手）。seed: 乱数の始まり（無ければ Math.random）。
 *     Mortal: mortal.js の中身（渡したときだけ、自分の席の mjai の記録 log を作る。ヒントは呼び手が Mortal.hint(client, log, view) で聞く）。
 *     Engine: mj_engine.js の中身（渡したときだけ、どの難しさでも evWorse の場面を、むずかしいではさらに evClash の場面を外す。期待値の計算に1問あたり数百ミリ秒かかる）。
 *     view: 問題の場面の自分の席の view（game.view と同じ形。result・final は除く）。tries: 問題を探すのに見た自分の番の数。
 *     form: 変則手の問題だけ、狙う形（Assist.FORMS の1つ）。ほかは null。答え合わせは grade(view, form)。
 *   Drill.grade(view, form) → 答え合わせ {rows, correct: 正解の行の key の配列, shanten, top, runner, margin, keepKinds, correctKinds}。問題に向かない場面は null
 *     rows = Review.rows の表の行（form があれば、その形だけで数えたシャンテン数と受け入れ）。
 *     正解 = シャンテン数を保ったまま受け入れがいちばん多い牌（同じ枚数なら全部）。
 *     runner = シャンテン数を保つ外れの牌のうち、いちばん多い受け入れ（無ければ 0）。margin = (top − runner) / top。
 *   Drill.levelOf(view) → その場面の難しさ "easy" | "normal" | "hard"、問題に向かなければ null（変則手は formOf で見る）
 *   Drill.formOf(view) → 変則手の問題にできる場面なら {form, grade}、できなければ null
 *   Drill.evClash(view, Engine) → 正解の牌より期待値が EV_GAP 点以上高く、受け入れの差が EV_NEAR 枚以内の外れの牌があるか
 *     （受け入れで決めた正解と、答え合わせの表の期待値が逆に見える。むずかしいの問題に出さない。仕様書 6.13章）
 *   Drill.evWorse(view, Engine, form) → 正解の牌より和了率も期待値も高い外れの牌（シャンテン戻しの牌も含む）があるか
 *     （受け入れが多いのに、表の和了率と期待値の両方で正解が負けて見える。どの難しさの問題にも出さない。仕様書 6.13章）
 *   Drill.FORM_LABEL[形の家族] → 画面に出す形の名前（家族は formFamily(form)。honitsu-m などは honitsu）
 *
 * 正解を受け入れで決めるので、守り（他家の立直）・鳴いた手の役が絡む場面（suits）と、正解の牌がドラ・赤ドラの場面（plain）は問題にしない。
 * 1問を作るのに数十ミリ秒〜数秒（Engine を渡せば期待値の計算を含む）かかるので、画面は drill-worker.js（裏の Worker）で作らせる。
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./calc.js"), require("./game.js"), require("./cpu.js"), require("./review.js"), require("./assist.js"));
  else root.Drill = factory(root.MJ, root.Mahjong, root.Cpu, root.Review, root.Assist);
})(typeof self !== "undefined" ? self : this, function (MJ, Mahjong, Cpu, Review, Assist) {
  "use strict";

  const LEVELS = ["easy", "normal", "hard", "irregular"];
  // 難しさの目安（Claude が置いた値。tools/drill-rate.js で測る）
  const EASY_MARGIN = 0.4; // やさしい: 正解と、次に良い牌（シャンテン数を保つ外れ）の受け入れの差が、正解の枚数のこの割合以上
  const HARD_MARGIN = 0.15; // むずかしい: 差がこの割合未満で、
  const HARD_KEEPS = 4; //                シャンテン数を保つ牌の種類がこれ以上（迷う牌が多い）
  const HARD_PAIRS_MAX = 3; // むずかしい: 対子（同じ牌2枚以上）がこれより多い手は出さない（本人の注文 2026-12-08「4トイツ以上の問題を出さない」）
  const SHANTEN_MAX = 2; // 切ったあとのシャンテン数がこれより遠い場面は出さない
  const CORRECT_MAX = 2; // 正解の牌の種類がこれより多い場面は出さない（どれを切ってもよい問題になる）
  // むずかしいで出さない場面（本人決定 2026-12-08）: 受け入れの差がこの枚数以内の外れの牌が、正解の牌より期待値がこの点数以上高い
  const EV_NEAR = 2;
  const EV_GAP = 100;
  const RIVER_MIN = 2; // 自分の河にこれだけ牌がある番から出す（盤面に河が見えるように）
  const PICK = 0.5; // 条件に合う番を問題にする確率（局の早い番にばかり寄らないように）
  const SKIP_MAX = 4; // 問題を探す前に、CPU だけで進める局の数の上限（0〜この数未満。点数と場風をばらけさせる）
  const GAMES_MAX = 200; // 見つからないときに打ち直す対局の数の上限
  // 変則手（本人の注文 2026-12-08。仕様書 6.13章）: 狙う形の家族と、画面に出す名前
  const FORM_LABEL = { chiitoi: "七対子", kokushi: "国士無双", honitsu: "混一色", chanta: "チャンタ" };
  const FAMILIES = Object.keys(FORM_LABEL);
  const formFamily = form => String(form).split("-")[0];

  const kindOf = id => (id >= MJ.WILD ? MJ.WILD_KIND : (id % 136) >> 2); // 問題の対局は万能牌を配らないが、ほかの部品と同じ数え方にそろえる
  const specOf = k => (k < 27 ? `${k % 9 + 1}${"mps"[(k / 9) | 0]}` : MJ.HONORS[k - 27]);

  /** 問題にできる場面か（難しさを見る前の条件）。 */
  function suits(view) {
    const o = view.options;
    if (!o || o.kind !== "turn" || !o.discards.length) return false;
    if (o.tsumo || o.ankan.length || o.kakan.length || o.kyushu) return false; // 和了・カン・九種九牌を選べる番は「何を切るか」の問題にしない
    if (view.melds[view.seat].length) return false; // 鳴いた手は役の有無が絡む
    if (view.riichi.some(r => r)) return false; // 立直がある場面は守りが絡む（自分の立直のあとは切る牌を選べない）
    return view.rivers[view.seat].length >= RIVER_MIN;
  }
  /** 手の14枚（ツモ牌を含む）の種類ごとの枚数。 */
  function handCounts(view) {
    const c = new Array(34).fill(0);
    for (const id of view.hand.concat(view.drawn !== null && view.drawn !== undefined ? [view.drawn] : [])) c[kindOf(id)]++;
    return c;
  }
  /** 孤立牌か（手の枚数 c で、対子でなく、同じ色で2つ以内に牌が無い。字牌は1枚だけのもの）。 */
  function isolated(c, k) {
    if (c[k] !== 1) return false;
    if (k >= 27) return true;
    const base = k - k % 9;
    for (let j = Math.max(base, k - 2); j <= Math.min(base + 8, k + 2); j++) if (j !== k && c[j]) return false;
    return true;
  }
  const pairsOf = c => c.filter(n => n >= 2).length;

  function grade(view, form) {
    if (!view || !view.options || view.options.kind !== "turn") return null;
    const rows = Review.rows({ view, cut: null, ai: null, form: form || null });
    if (!rows.length) return null;
    const best = rows[0];
    const keeps = rows.filter(r => r.shanten === best.shanten);
    const correct = keeps.filter(r => r.total === best.total);
    const runner = Math.max(0, ...keeps.filter(r => r.total < best.total).map(r => r.total));
    return {
      rows, correct: correct.map(r => r.key), shanten: best.shanten, top: best.total, runner,
      margin: best.total > 0 ? (best.total - runner) / best.total : 0,
      keepKinds: new Set(keeps.map(r => r.k)).size, correctKinds: new Set(correct.map(r => r.k)).size, // 赤5と黒5は同じ種類
    };
  }
  /** 答え合わせ g が問題にできる形か（どの難しさにも共通の条件）。 */
  function plain(view, g) {
    if (!g || g.top === 0 || g.shanten > SHANTEN_MAX || g.correctKinds > CORRECT_MAX) return false;
    // 正解の牌がドラ・赤ドラの場面は出さない（受け入れの正解と、打点を残す判断がぶつかる）
    const dora = view.doraInd.map(t => MJ.doraOf((t % 136) >> 2));
    return !g.rows.some(r => g.correct.includes(r.key) && (r.red || dora.includes(r.k)));
  }

  function levelOf(view) {
    if (!suits(view)) return null;
    const g = grade(view);
    if (!plain(view, g)) return null;
    if (g.margin >= EASY_MARGIN) return "easy";
    if (g.margin >= HARD_MARGIN) return "normal";
    if (g.keepKinds < HARD_KEEPS) return null;
    // むずかしいで出さない手（本人の注文 2026-12-08「孤立牌選択の問題を出さない」「4トイツ以上の問題を出さない」）:
    // 正解の牌が孤立牌（正解の範囲は本人決定。正解も次点も孤立牌、の形は採らない）・対子が4組以上
    const c = handCounts(view);
    if (g.correct.some(key => isolated(c, key >> 1))) return null; // key = 種類 × 2 + 赤
    if (pairsOf(c) > HARD_PAIRS_MAX) return null;
    return "hard";
  }

  /**
   * 変則手の問題にできる場面か（本人の注文 2026-12-08。正解の決め方は本人決定）。できれば {form, grade}。
   * 当てはまる形: その形だけで数えたシャンテン数が、ふつうの数え方（七対子・国士無双を含めていちばん近い形）と同じ（その形を狙っても遅くならない）。
   * 七対子・国士無双は、4面子1雀頭より近いときだけ（同じなら両方を残す手になり、その形だけの受け入れで正解を決められない。Claude の判断）。
   * 2つ以上の形が当てはまって正解が違う場面は出さない（形の名前は答えたあとに出すので、どちらの形で答えるか決まらない。Claude の判断）。
   */
  function formOf(view) {
    if (!suits(view)) return null;
    const c = handCounts(view), s = MJ.shanten(c, 0);
    if (s > SHANTEN_MAX) return null; // 14枚のシャンテン数 = いちばん良い切り方をしたあとの数
    const reg = MJ.regularShanten(c, 0);
    const base = grade(view);
    if (!base) return null;
    const hits = [];
    for (const form of Assist.FORMS) {
      if (Assist.formShanten(form, c) !== s) continue; // 14枚で見て先にふるい落とす（表を数えるより速い）
      if ((form === "chiitoi" || form === "kokushi") && !(s < reg)) continue;
      const g = grade(view, form);
      if (g && g.shanten === base.shanten) hits.push({ form, grade: g });
    }
    if (!hits.length) return null;
    const key = h => h.grade.correct.slice().sort((x, y) => x - y).join(",");
    if (hits.some(h => key(h) !== key(hits[0]))) return null;
    return plain(view, hits[0].grade) ? hits[0] : null;
  }

  /** 切る牌ごとの和了率と期待値 {Assist.evKey → {ev: 点, win: 0〜1}}（ui.js の startRvEv と同じ入力。答え合わせの表の数と同じになる）。計算できなければ null。 */
  function evMap(view, Engine) {
    const inp = Assist.evInput(view);
    if (!inp) return null;
    const res = Engine.evaluateDiscards(inp.input, { exclude: inp.exclude });
    if (!res || res.tooMany) return null;
    const m = new Map();
    for (const c of res.candidates) if (c.ev !== null && c.ev !== undefined) m.set(Assist.evKey(c.index, c.red), { ev: c.ev, win: c.win });
    return m;
  }

  /** 受け入れの差が EV_NEAR 枚以内の外れの牌の行（シャンテン数を保つものだけ。シャンテン戻しの受け入れは、遠い手から数えた枚数で比べられない）。 */
  const nearRows = g => g.rows.filter(r => r.shanten === g.shanten && !g.correct.includes(r.key) && g.top - r.total <= EV_NEAR);
  function clashIn(g, ev) {
    const cs = g.correct.filter(k => ev.has(k)).map(k => ev.get(k).ev), ns = nearRows(g).filter(r => ev.has(r.key)).map(r => ev.get(r.key).ev);
    if (!cs.length || !ns.length) return false;
    return Math.max(...ns) - Math.min(...cs) >= EV_GAP; // 正解が2種類なら、低いほうの正解と比べる
  }
  function evClash(view, Engine) {
    const g = grade(view);
    if (!g || !nearRows(g).length) return false; // 期待値を計算しないで済ませる（重いので）
    const ev = evMap(view, Engine);
    return !!ev && clashIn(g, ev); // 計算できない場面は、表にも期待値が出ないので逆に見えない
  }
  /**
   * 正解の牌より和了率も期待値も高い外れの牌があるか（g: grade の答え合わせ、ev: evMap）。シャンテン戻しの牌とも比べる。
   * 当たる場面はどの難しさでも出さない（本人の注文 2026-12-08。全部の難しさに効かせること・戻しの牌とも比べることは本人決定）。
   * 表に出る桁（和了率 0.1%・期待値 1点）に丸めて比べる（表で同じに見える差では外さない）。正解が2種類なら、どちらか一方でも負けていれば当たる。
   */
  function worseIn(g, ev) {
    const win = c => Math.round(c.win * 1000), pt = c => Math.round(c.ev);
    const cs = g.correct.filter(k => ev.has(k)).map(k => ev.get(k));
    return g.rows.some(r => {
      const n = !g.correct.includes(r.key) && ev.get(r.key);
      return !!n && cs.some(c => win(n) > win(c) && pt(n) > pt(c));
    });
  }
  function evWorse(view, Engine, form) {
    const g = grade(view, form);
    const ev = g && evMap(view, Engine);
    return !!ev && worseIn(g, ev);
  }

  // ---------- 変則手の問題の作り方（Claude の判断 2026-12-08） ----------
  // ふつうの CPU は受け入れだけで打つので、混一色・チャンタ・国士無双の形がそろう番はめったに来ない。
  // そこで、問題にする席にだけ、局ごとに狙う形の種を配り（牌操作の配牌の指定。13枚とも決める）、その席はその形の受け入れで打たせる（鳴かない）。
  /** 狙う形の種の13枚（牌操作の書き方の配列。1種類4枚まで・赤は使わない）。 */
  function seedHand(form, rng) {
    const fam = formFamily(form), pick = arr => arr[Math.floor(rng() * arr.length)];
    const c = new Array(34).fill(0), out = [];
    const put = k => { if (c[k] >= 4) return false; c[k]++; out.push(specOf(k)); return true; };
    const draw = (kinds, n) => { // kinds から n 枚（同じ種類の4枚の中から、でたらめに）
      for (let tries = 0; out.length < n && tries < 400; tries++) {
        const w = kinds.flatMap(k => Array(4 - c[k]).fill(k));
        if (!w.length) break;
        put(pick(w));
      }
    };
    const all = [...Array(34).keys()];
    if (fam === "chiitoi") {
      const pairs = 4 + Math.floor(rng() * 2); // 対子 4〜5組と、残りは別々の種類
      const kinds = all.slice();
      for (let i = kinds.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [kinds[i], kinds[j]] = [kinds[j], kinds[i]]; }
      kinds.slice(0, pairs).forEach(k => { put(k); put(k); });
      kinds.slice(pairs, pairs + 13 - pairs * 2).forEach(put);
    } else if (fam === "kokushi") {
      const yao = all.filter(k => MJ.isYaochu(k));
      for (let i = yao.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [yao[i], yao[j]] = [yao[j], yao[i]]; }
      yao.slice(0, 10 + Math.floor(rng() * 2)).forEach(put); // 么九牌 10〜11種類
      draw(all.filter(k => !MJ.isYaochu(k)), 13);
    } else {
      const ok = fam === "chanta" ? k => k >= 27 || [0, 1, 2, 6, 7, 8].includes(k % 9) : k => k >= 27 || `honitsu-${"mps"[(k / 9) | 0]}` === form;
      draw(all.filter(ok), 9 + Math.floor(rng() * 2)); // その形に使える牌 9〜10枚
      draw(all.filter(k => !ok(k)), 13);
    }
    return out;
  }
  /** 変則手を狙う席の行動: その形で数えた受け入れのいちばん多い牌を切る。鳴かない（ロン・ツモはする）。 */
  function formAct(view, o, form) {
    if (o.kind === "call") return o.ron ? { type: "ron" } : { type: "pass" };
    if (o.tsumo) return { type: "tsumo" };
    const rows = Review.rows({ view, cut: null, ai: null, form });
    return rows.length ? { type: "discard", id: rows[0].id } : Cpu.decide(view, o, { level: "normal" });
  }

  function make(opts) {
    const o = opts || {};
    const level = LEVELS.includes(o.level) ? o.level : "easy";
    // 期待値で見て出さない場面か（期待値の計算は1回だけ。計算できない場面は、表にも期待値が出ないので外さない）
    const evOk = (v, form, Engine) => {
      const g = grade(v, form), ev = g && evMap(v, Engine);
      if (!ev) return true;
      if (level === "hard" && clashIn(g, ev)) return false; // むずかしいの form は null
      return !worseIn(g, ev);
    };
    const rng = Mahjong.mulberry32(o.seed !== undefined ? o.seed >>> 0 : (Math.random() * 4294967296) >>> 0);
    const extra = { level: "normal" }; // ふつうの CPU（乱数を使わない）。河が本物の対局らしくなるように
    const irregular = level === "irregular";
    let tries = 0;
    for (let n = 0; n < GAMES_MAX; n++) {
      const seat = Math.floor(rng() * 4);
      let target = null; // 変則手: この対局で問題にする席が狙う形（家族を同じ割合で選び、混一色は色も選ぶ）
      if (irregular) {
        const fam = FAMILIES[Math.floor(rng() * FAMILIES.length)];
        target = fam === "honitsu" ? `honitsu-${"mps"[Math.floor(rng() * 3)]}` : fam;
      }
      const g = new Mahjong.Game({ length: "south", seed: (rng() * 4294967296) >>> 0, names: ["", "", "", ""] });
      const seedRound = () => { // 局ごとに配り直す種（配牌の指定は次の局の配牌から効く）
        if (!target) return;
        const cfg = g.rig.config;
        cfg.seats[seat].hand = seedHand(target, rng);
        g.rig.setConfig(cfg);
      };
      const log = o.Mortal ? new o.Mortal.Log(seat) : null;
      let fed = 0, skip = Math.floor(rng() * SKIP_MAX);
      seedRound();
      g.startRound();
      for (;;) {
        if (g.phase === "gameEnd") break;
        if (g.phase === "roundEnd") { skip--; seedRound(); g.nextRound(); continue; }
        const s = Object.keys(g.pending).map(Number).filter(x => !(x in g.responses))[0];
        const v = g.view(s);
        if (s === seat && skip <= 0) {
          if (log) { log.feed(g.events.slice(fed), v); fed = g.events.length; }
          if (v.options.kind === "turn" && suits(v)) {
            tries++;
            let form = null, ok;
            if (irregular) {
              // 狙わせた形の家族の問題だけを出す（ほかの形も拾うと、対子の多い種から七対子ばかりになる。形の割合をそろえるため）
              const f = formOf(v);
              ok = !!f && formFamily(f.form) === formFamily(target) && rng() < PICK;
              if (ok) form = f.form;
            } else ok = levelOf(v) === level && rng() < PICK;
            if (ok && o.Engine) ok = evOk(v, form, o.Engine);
            if (ok) {
              const view = JSON.parse(JSON.stringify(v));
              delete view.result; delete view.final;
              return { view, level, seat, log, tries, form };
            }
          }
        }
        g.act(s, target && s === seat ? formAct(v, g.pending[s], target) : Cpu.decide(v, g.pending[s], extra));
      }
    }
    return null;
  }

  return { make, grade, levelOf, formOf, suits, evClash, evWorse, isolated, seedHand, formFamily, LEVELS, FORM_LABEL, EASY_MARGIN, HARD_MARGIN, HARD_KEEPS, HARD_PAIRS_MAX, SHANTEN_MAX, CORRECT_MAX, EV_NEAR, EV_GAP };
});
