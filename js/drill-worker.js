/*
 * drill-worker.js — 何切る問題（drill.js。仕様書 6.13章）をブラウザの裏（Web Worker）で作る。ui.js が new Worker で起こす。
 * 1問を作るのに CPU の対局を数局ぶん回すので（数十〜数百ミリ秒）、画面を止めないためにここで行う。
 *   受け取る: {id, level, mortal: Mortal の記録も作るか}
 *   返す: {id, ok: true, view, level, seat, log: {ok, list, seat} | null} または {id, ok: false}
 *     log は mortal.js の Log の中身（Mortal.hint は ok・list・seat だけを読む）。
 */
importScripts("calc.js", "rig.js", "game.js", "cpu.js", "assist.js", "review.js", "mortal.js", "drill.js");

self.onmessage = e => {
  const { id, level, mortal } = e.data || {};
  try {
    const p = self.Drill.make({ level, Mortal: mortal ? self.Mortal : null });
    if (!p) return self.postMessage({ id, ok: false });
    self.postMessage({ id, ok: true, view: p.view, level: p.level, seat: p.seat, log: p.log ? { ok: p.log.ok, list: p.log.list, seat: p.log.seat } : null });
  } catch (err) {
    self.postMessage({ id, ok: false });
  }
};
