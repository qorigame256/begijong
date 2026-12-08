/*
 * drill.js — 何切る問題（仕様書 6.13章）。CPU 4人を裏で打たせて、途中の自分の番の盤面を問題にする。画面を持たない。
 * ブラウザでは window.Drill、node では require。
 *
 *   Drill.make({level, seed, Mortal}) → 問題 {view, level, seat, log, tries}
 *     level: "easy" | "normal" | "hard"。seed: 乱数の始まり（無ければ Math.random）。
 *     Mortal: mortal.js の中身（渡したときだけ、自分の席の mjai の記録 log を作る。ヒントは呼び手が Mortal.hint(client, log, view) で聞く）。
 *     view: 問題の場面の自分の席の view（game.view と同じ形。result・final は除く）。tries: 問題を探すのに見た自分の番の数。
 *   Drill.grade(view) → 答え合わせ {rows, correct: 正解の行の key の配列, shanten, top, runner, margin, keepKinds, correctKinds}。問題に向かない場面は null
 *     rows = Review.rows の表の行。正解 = シャンテン数を保ったまま受け入れがいちばん多い牌（同じ枚数なら全部）。
 *     runner = シャンテン数を保つ外れの牌のうち、いちばん多い受け入れ（無ければ 0）。margin = (top − runner) / top。
 *   Drill.levelOf(view) → その場面の難しさ "easy" | "normal" | "hard"、問題に向かなければ null
 *
 * 正解を受け入れで決めるので、守り（他家の立直）・鳴いた手の役が絡む場面（suits）と、正解の牌がドラ・赤ドラの場面（levelOf）は問題にしない。
 * 1問を作るのに数十〜数百ミリ秒かかるので、画面は drill-worker.js（裏の Worker）で作らせる。
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./calc.js"), require("./game.js"), require("./cpu.js"), require("./review.js"));
  else root.Drill = factory(root.MJ, root.Mahjong, root.Cpu, root.Review);
})(typeof self !== "undefined" ? self : this, function (MJ, Mahjong, Cpu, Review) {
  "use strict";

  const LEVELS = ["easy", "normal", "hard"];
  // 難しさの目安（Claude が置いた値。tools/drill-rate.js で測る）
  const EASY_MARGIN = 0.4; // やさしい: 正解と、次に良い牌（シャンテン数を保つ外れ）の受け入れの差が、正解の枚数のこの割合以上
  const HARD_MARGIN = 0.15; // むずかしい: 差がこの割合未満で、
  const HARD_KEEPS = 4; //                シャンテン数を保つ牌の種類がこれ以上（迷う牌が多い）
  const SHANTEN_MAX = 2; // 切ったあとのシャンテン数がこれより遠い場面は出さない
  const CORRECT_MAX = 2; // 正解の牌の種類がこれより多い場面は出さない（どれを切ってもよい問題になる）
  const RIVER_MIN = 2; // 自分の河にこれだけ牌がある番から出す（盤面に河が見えるように）
  const PICK = 0.5; // 条件に合う番を問題にする確率（局の早い番にばかり寄らないように）
  const SKIP_MAX = 4; // 問題を探す前に、CPU だけで進める局の数の上限（0〜この数未満。点数と場風をばらけさせる）
  const GAMES_MAX = 200; // 見つからないときに打ち直す対局の数の上限

  /** 問題にできる場面か（難しさを見る前の条件）。 */
  function suits(view) {
    const o = view.options;
    if (!o || o.kind !== "turn" || !o.discards.length) return false;
    if (o.tsumo || o.ankan.length || o.kakan.length || o.kyushu) return false; // 和了・カン・九種九牌を選べる番は「何を切るか」の問題にしない
    if (view.melds[view.seat].length) return false; // 鳴いた手は役の有無が絡む
    if (view.riichi.some(r => r)) return false; // 立直がある場面は守りが絡む（自分の立直のあとは切る牌を選べない）
    return view.rivers[view.seat].length >= RIVER_MIN;
  }

  function grade(view) {
    if (!view || !view.options || view.options.kind !== "turn") return null;
    const rows = Review.rows({ view, cut: null, ai: null });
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

  function levelOf(view) {
    if (!suits(view)) return null;
    const g = grade(view);
    if (!g || g.top === 0 || g.shanten > SHANTEN_MAX || g.correctKinds > CORRECT_MAX) return null;
    // 正解の牌がドラ・赤ドラの場面は出さない（受け入れの正解と、打点を残す判断がぶつかる）
    const dora = view.doraInd.map(t => MJ.doraOf((t % 136) >> 2));
    if (g.rows.some(r => g.correct.includes(r.key) && (r.red || dora.includes(r.k)))) return null;
    if (g.margin >= EASY_MARGIN) return "easy";
    if (g.margin >= HARD_MARGIN) return "normal";
    return g.keepKinds >= HARD_KEEPS ? "hard" : null;
  }

  function make(opts) {
    const o = opts || {};
    const level = LEVELS.includes(o.level) ? o.level : "easy";
    const rng = Mahjong.mulberry32(o.seed !== undefined ? o.seed >>> 0 : (Math.random() * 4294967296) >>> 0);
    const extra = { level: "normal" }; // ふつうの CPU（乱数を使わない）。河が本物の対局らしくなるように
    let tries = 0;
    for (let n = 0; n < GAMES_MAX; n++) {
      const seat = Math.floor(rng() * 4);
      const g = new Mahjong.Game({ length: "south", seed: (rng() * 4294967296) >>> 0, names: ["", "", "", ""] });
      const log = o.Mortal ? new o.Mortal.Log(seat) : null;
      let fed = 0, skip = Math.floor(rng() * SKIP_MAX);
      g.startRound();
      for (;;) {
        if (g.phase === "gameEnd") break;
        if (g.phase === "roundEnd") { skip--; g.nextRound(); continue; }
        const s = Object.keys(g.pending).map(Number).filter(x => !(x in g.responses))[0];
        const v = g.view(s);
        if (s === seat && skip <= 0) {
          if (log) { log.feed(g.events.slice(fed), v); fed = g.events.length; }
          if (v.options.kind === "turn" && suits(v)) {
            tries++;
            if (levelOf(v) === level && rng() < PICK) {
              const view = JSON.parse(JSON.stringify(v));
              delete view.result; delete view.final;
              return { view, level, seat, log, tries };
            }
          }
        }
        g.act(s, Cpu.decide(v, g.pending[s], extra));
      }
    }
    return null;
  }

  return { make, grade, levelOf, suits, LEVELS, EASY_MARGIN, HARD_MARGIN, HARD_KEEPS, SHANTEN_MAX, CORRECT_MAX };
});
