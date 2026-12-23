/*
 * ev-worker.js — 期待値の計算をブラウザの裏で行う（仕様書 6章⑬⑱）。ui.js が new Worker で起こす。
 * 計算は mj_engine.js（../麻雀分析/tools/mj_engine.js の写し）の evaluateDiscards。重い計算（数秒かかることがある）で画面を止めないため、ここで行う。
 *   受け取る: {id, input, exclude}（input と exclude は assist.js の evInput の形）
 *   返す: {id, ok: true, candidates: [{index, red, ev, win, choice}], tooMany} または {id, ok: false}
 *   鳴く・鳴かないの比較（⑱）は {id, jobs: [{input, exclude, noRiichi, extra}, …]}（assist.js の callEvInputs の pass と calls）を受け取り、
 *   {id, ok: true, results: [{candidates, tooMany}, …]}（jobs と同じ順）を返す。1つでも計算に失敗したら {id, ok: false}。
 *   noRiichi: 打牌候補の値を、その牌を切って立直しないとき（dama）の値にする（次のツモからの立直は入る）。
 *   extra: mj_engine.js の手変わりを探す範囲（省くと既定の 1。assist.js の callEvInputs が、足す牌が無いときだけ 2 を渡す）。
 */
importScripts("mj_engine.js");

function evaluate(input, exclude, noRiichi, extra) {
  const res = self.MJ.evaluateDiscards(input, extra ? { exclude, extra } : { exclude });
  return {
    tooMany: !!res.tooMany,
    candidates: res.candidates.map(c => {
      const x = noRiichi ? c.dama : c;
      return { index: c.index, red: c.red, ev: x.ev, win: x.win, choice: noRiichi ? "dama" : c.choice };
    }),
  };
}

self.onmessage = e => {
  const { id, input, exclude, jobs } = e.data || {};
  try {
    if (Array.isArray(jobs)) self.postMessage({ id, ok: true, results: jobs.map(j => evaluate(j.input, j.exclude, j.noRiichi, j.extra)) });
    else self.postMessage(Object.assign({ id, ok: true }, evaluate(input, exclude)));
  } catch (err) {
    self.postMessage({ id, ok: false });
  }
};
