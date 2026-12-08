/*
 * drill-worker.js — 何切る問題（drill.js。仕様書 6.13章）をブラウザの裏（Web Worker）で作る。ui.js が new Worker で起こす。
 * 1問を作るのに CPU の対局を数局ぶん回し、むずかしいは期待値も計算するので（数十ミリ秒〜1秒ほど）、画面を止めないためにここで行う。
 *   受け取る: {id, level, seed: 乱数の始まり（URL の ?seed のときだけ。無ければでたらめ）, mortal: Mortal の記録も作るか}
 *   返す: {id, ok: true, view, level, seat, form（変則手の狙う形。ほかは null）, log: {ok, list, seat} | null} または {id, ok: false}
 *     log は mortal.js の Log の中身（Mortal.hint は ok・list・seat だけを読む）。
 */
importScripts("calc.js", "rig.js", "game.js", "cpu.js", "assist.js", "review.js", "mortal.js", "drill.js");
// 期待値の計算（mj_engine.js）も self.MJ に入るので、読んだら calc.js の MJ に戻す（上のファイルは読んだ時点の MJ を持っている。
// calc.js には天和・地和を足してあるので、置き換えたままにしない）
const calcMJ = self.MJ;
importScripts("mj_engine.js");
const Engine = self.MJ;
self.MJ = calcMJ;

self.onmessage = e => {
  const { id, level, seed, mortal } = e.data || {};
  try {
    const p = self.Drill.make({ level, seed, Mortal: mortal ? self.Mortal : null, Engine });
    if (!p) return self.postMessage({ id, ok: false });
    self.postMessage({ id, ok: true, view: p.view, level: p.level, seat: p.seat, form: p.form, log: p.log ? { ok: p.log.ok, list: p.log.list, seat: p.log.seat } : null });
  } catch (err) {
    self.postMessage({ id, ok: false });
  }
};
