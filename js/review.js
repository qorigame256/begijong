/*
 * review.js — 振り返り（仕様書 6.11章）。「迷った」の印を付けた場面の記録と、振り返りの表の計算。画面も保存も持たない
 * （記録は ui.js が各自の端末の localStorage に保存する）。ブラウザでは window.Review、node では require。
 *
 *   記録（store）: {v: 1, games: [対局]}（新しい対局が先）
 *     対局: {id, at: 始めて印を付けた時刻（ミリ秒）, seat: 自分の席, names[4], length, scenes: [場面]}
 *     場面: {n: 対局の中の打牌の通し番号, view: 切る番の自分の席の view（result・final は除く）, cut: 切った牌の id, riichi: 立直して切ったか,
 *           ai: Mortal のおすすめの切る牌の id を評価の高い順に3つまで（聞けなかったら null）, aiRiichi: Mortal が立直で切るとした牌の id | null,
 *           aiBest: Mortal のいちばんの行動（"dahai" | "reach" | "hora" | "ankan" など。聞けなかったら null）,
 *           aiGap: Mortal のいちばんの行動と実際の答えの評価の差（聞けなかったら null）,
 *           memo: 本人が振り返りで書いたメモ（MEMO_MAX 文字まで。無ければ ""）,
 *           check: 打牌の自動チェックで拾った理由（checkOf の答え。拾っていなければ null）}
 *     鳴きの場面（仕様書 6.11章「鳴きの判断の振り返り」）: {kind: "call", n, view: 鳴きの問いの自分の席の view,
 *           act: 答え {type: "pass"|"ron"|"pon"|"chi"|"minkan", own: 手から出した牌の id（pass・ron は []）},
 *           aiBest: Mortal のおすすめ（"pass"|"ron"|"pon"|"chi"|"kan"。聞けなかったら null）, aiOwn: Mortal が鳴くとした手の牌の id（無ければ null）, memo}
 *     打牌の場面には kind が無い（v1 のまま。古い記録もそのまま読める）。
 *     どちらの場面にも marked: 本人が「迷った」を付けたか（自動で拾っただけの場面は false。この欄が無い古い記録は true）。
 *     どちらの場面にも others: その場面の時点の相手の手 [4]（自分の席は null。席ごとに {hand: ツモった牌を除いた手, drawn: ツモった牌 | null}）。
 *           局の結果が出てから部屋主が送る（packet の rvHands。仕様書 6.11章「相手の手」）。届く前・古い記録は null。
 *   Review.others(scene) → 相手の席ごとの [{seat, hand, drawn, shanten, waits}]（others が無ければ null）
 *   Review.normalize(何でも) → 決まった形の記録（読めない分は捨てる）
 *   Review.scene(view, action, hint) → 場面（hint は mortal.js の hint の答え。無ければ null）。鳴きの問いの答えなら鳴きの場面
 *   Review.callRows(scene) → 鳴きの場面の表の行（Assist.callRows に、答えた行 act と Mortal の行 ai の印を足したもの）
 *   Review.put(store, game) → game を先頭に入れ直した記録（場面が空なら外す。「迷った」のある対局・自動の場面だけの対局を、それぞれ GAMES_MAX 対局まで）
 *   Review.checkOf(scene) → 打牌の自動チェックで拾う差（{by: "ai", gap} | {by: "uke", back, loss}）か null
 *   Review.pick(scenes) → 1局の打牌の場面から振り返りに入れる1つ {scene, check}（無ければ null）
 *   Review.drop(store, gid, n) → 対局 gid から通し番号 n の場面を外した記録（場面が空になれば対局ごと外す。並びは変えない）
 *   Review.memoText(何でも) → メモに残す形の文字列（MEMO_MAX 文字まで）
 *   Review.rows(scene) → 表の行 [{key, id, k, red, shanten, total, uke, keep, cut, ai}]（切ったあとのシャンテン数の小さい順 → 受け入れの多い順）
 *     ai = Mortal の順位 1〜3（無ければ 0）。期待値は ui.js が Worker で計算して key（Assist.evKey）で突き合わせる。
 *     場面に form（何切る問題の変則手の形。Assist.FORMS）があれば、シャンテン数と受け入れをその形だけで数える（振り返りの場面には無い）。
 *   Review.mpsz(view) → 手牌（とツモ牌）の mpsz 形式の文字列（「牌姿をコピー」に使う）
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./assist.js"), require("./calc.js"));
  else root.Review = factory(root.Assist, root.MJ);
})(typeof self !== "undefined" ? self : this, function (Assist, MJ) {
  "use strict";

  const GAMES_MAX = 20; // 端末に残す対局の数（「迷った」を付けた対局と、自動で拾った場面だけの対局を、それぞれ新しい方から）
  const SCENES_MAX = 40; // 1対局に残す場面の数
  // 打牌の自動チェック（仕様書 6.11章）の目安。tools/check-rate.js で測って Claude が置いた値
  const CHECK_AI = 3; // Mortal に聞けた場面: いちばんの行動と実際の答えの評価の差がこれ以上
  const CHECK_LOSS = 4; // 聞けなかった場面: シャンテン戻しか、進む牌がこの枚数以上、
  const CHECK_RATIO = 0.3; //   かつ いちばん多く進む切り方の枚数のこの割合以上 減った打牌（他家の立直がある場面は拾わない）
  const AI_MAX = 3; // Mortal のおすすめを残す数（手牌の 1〜3 の印と同じ）
  const MEMO_MAX = 200; // 1場面のメモの文字数
  const memoText = x => (typeof x === "string" ? [...x].slice(0, MEMO_MAX).join("") : "");

  // 136 以上は牌操作で作った写し（rig.js の _extraId）。MJ.WILD 以上は万能牌（種類 MJ.WILD_KIND）
  const kindOf = id => (id >= MJ.WILD ? MJ.WILD_KIND : (id % 136) >> 2);
  const isRed = id => { if (id >= MJ.WILD) return false; const b = id % 136; return b === 16 || b === 52 || b === 88; };
  const isId = x => Number.isInteger(x) && x >= 0;

  const CALL_ACTS = ["pass", "ron", "pon", "chi", "minkan"];
  const AI_CALL = ["pass", "ron", "pon", "chi", "kan"];
  function scene(view, action, hint) {
    const snap = JSON.parse(JSON.stringify(view));
    delete snap.result; delete snap.final;
    if (view.options && view.options.kind === "call") {
      const type = action.type === "kan" ? "minkan" : action.type;
      const own = type === "pon" || type === "chi" ? action.tiles.slice() : type === "minkan" ? view.hand.filter(t => kindOf(t) === kindOf(view.options.tile)) : [];
      const h = hint && hint.kind === "call" ? hint : null;
      return { kind: "call", n: 0, view: snap, act: { type, own }, aiBest: h ? String(h.best) : null, aiOwn: h && Array.isArray(h.own) ? h.own.slice() : null, memo: "", others: null, marked: false, check: null };
    }
    const h = hint && hint.kind === "turn" ? hint : null;
    return {
      n: 0, view: snap, cut: action.id, riichi: !!action.riichi,
      ai: h ? h.discards.slice(0, AI_MAX).map(x => x.id) : null,
      aiRiichi: h && isId(h.riichi) ? h.riichi : null,
      aiBest: h ? String(h.best) : null, aiGap: aiGapOf(h, action), memo: "", others: null, marked: false, check: null,
    };
  }
  /**
   * Mortal のいちばんの行動と、実際の答えの評価の差（0 以上。聞けなかった・突き合わせられなければ null）。
   * 立直して切ったときは立直の評価と比べる（立直で切る牌の選び方は見ない）。
   */
  function aiGapOf(h, action) {
    if (!h || !Number.isFinite(h.qBest)) return null;
    let q = null;
    if (action.riichi) q = h.qReach;
    else {
      const d = h.discards.find(x => kindOf(x.id) === kindOf(action.id) && isRed(x.id) === isRed(action.id));
      if (d) q = d.q;
    }
    return Number.isFinite(q) ? Math.round(Math.max(0, h.qBest - q) * 1000) / 1000 : null;
  }

  function okView(v) {
    return !!v && Array.isArray(v.hand) && Array.isArray(v.rivers) && Array.isArray(v.melds) && Array.isArray(v.scores) &&
      Array.isArray(v.doraInd) && Array.isArray(v.names) && !!v.options;
  }
  function okScene(s) {
    if (!s || !okView(s.view)) return false;
    if (s.kind === "call") {
      const o = s.view.options;
      return o.kind === "call" && isId(o.tile) && !!s.act && CALL_ACTS.includes(s.act.type) && Array.isArray(s.act.own) && s.act.own.every(isId);
    }
    return Array.isArray(s.view.options.discards) && isId(s.cut);
  }
  function normScene(s) {
    const n = Number.isInteger(s.n) ? s.n : 0;
    const marked = s.marked !== false; // この機能より前の記録には無い（入っているのは「迷った」の場面だけだった）
    if (s.kind === "call") {
      return {
        kind: "call", n, view: s.view, act: { type: s.act.type, own: s.act.own.slice() },
        aiBest: AI_CALL.includes(s.aiBest) ? s.aiBest : null,
        aiOwn: Array.isArray(s.aiOwn) && s.aiOwn.every(isId) ? s.aiOwn.slice() : null,
        memo: memoText(s.memo), others: cleanOthers(s.others, s.view.seat), marked, check: null,
      };
    }
    return {
      n, view: s.view, cut: s.cut, riichi: s.riichi === true,
      ai: Array.isArray(s.ai) ? s.ai.filter(isId).slice(0, AI_MAX) : null,
      aiRiichi: isId(s.aiRiichi) ? s.aiRiichi : null, aiBest: typeof s.aiBest === "string" ? s.aiBest : null,
      aiGap: Number.isFinite(s.aiGap) && s.aiGap >= 0 ? s.aiGap : null,
      memo: memoText(s.memo), others: cleanOthers(s.others, s.view.seat), marked, check: cleanCheck(s.check), // 打牌の場面
    };
  }
  /** 自動で拾った理由（場面の check）を決まった形にする。読めなければ null。 */
  function cleanCheck(c) {
    if (!c || typeof c !== "object") return null;
    if (c.by === "ai" && Number.isFinite(c.gap)) return { by: "ai", gap: c.gap };
    if (c.by === "uke" && Number.isInteger(c.loss)) return { by: "uke", back: c.back === true, loss: c.loss };
    return null;
  }

  // ---------- 打牌の自動チェック（仕様書 6.11章） ----------
  /**
   * 打牌の場面1つの差。基準を超えたら {by: "ai", gap: Mortal の評価の差} か {by: "uke", back: シャンテン戻しか, loss: 減った進む牌の枚数}、
   * 超えなければ null。Mortal に聞けた場面は Mortal で、聞けなかった場面は受け入れで見る（他家の立直がある場面は守りの判断があるので受け入れでは拾わない）。
   */
  function checkOf(sc) {
    if (sc.kind === "call") return null;
    if (sc.aiGap !== null && sc.aiGap !== undefined) return sc.aiGap >= CHECK_AI ? { by: "ai", gap: sc.aiGap } : null;
    const v = sc.view;
    if (v.riichi.some((r, s) => r && s !== v.seat)) return null;
    const list = rows(sc), best = list[0], cut = list.find(r => r.cut);
    if (!best || !cut) return null;
    const loss = Math.max(0, best.total - cut.total);
    if (cut.shanten > best.shanten) return { by: "uke", back: true, loss };
    return loss >= CHECK_LOSS && loss >= CHECK_RATIO * best.total ? { by: "uke", back: false, loss } : null;
  }
  /**
   * 1局の打牌の場面（自動の打牌を除いた、本人が切った場面）から、振り返りに入れる1つを選ぶ → {scene, check} | null。
   * Mortal で見た場面を先に（差の大きい順）、無ければ受け入れで見た場面（シャンテン戻しを先に、減った枚数の多い順）。同じなら先の打牌。
   */
  function pick(scenes) {
    const score = c => (c.by === "ai" ? [2, c.gap] : [1, (c.back ? 1000 : 0) + c.loss]);
    let out = null, top = null;
    for (const sc of scenes) {
      const c = checkOf(sc);
      if (!c) continue;
      const s = score(c);
      if (!top || s[0] > top[0] || (s[0] === top[0] && s[1] > top[1])) { out = { scene: sc, check: c }; top = s; }
    }
    return out;
  }
  /** 相手の手（場面の others・packet の rvHands の1件）を決まった形にする。自分の席 me は null。読めなければ null。 */
  function cleanOthers(x, me) {
    if (!Array.isArray(x) || x.length !== 4) return null;
    const out = [0, 1, 2, 3].map(s => {
      const o = x[s];
      if (s === me || !o || !Array.isArray(o.hand) || !o.hand.every(isId) || o.hand.length > 14) return null;
      return { hand: o.hand.slice(), drawn: isId(o.drawn) ? o.drawn : null };
    });
    return out.some(o => o) ? out : null;
  }
  function others(sc) {
    if (!sc.others) return null;
    const v = sc.view;
    return [0, 1, 2, 3].filter(s => sc.others[s]).map(s => {
      const o = sc.others[s], st = Assist.handState(o.hand.concat(o.drawn !== null ? [o.drawn] : []), (v.melds[s] || []).length);
      return { seat: s, hand: o.hand, drawn: o.drawn, shanten: st.shanten, waits: st.waits };
    });
  }

  function normalize(o) {
    const games = [];
    if (o && Array.isArray(o.games)) {
      for (const g of o.games) {
        if (!g || typeof g !== "object" || !Array.isArray(g.scenes)) continue;
        const scenes = g.scenes.filter(okScene).slice(0, SCENES_MAX).map(normScene);
        if (!scenes.length) continue;
        games.push({
          id: String(g.id), at: Number(g.at) || 0, seat: [0, 1, 2, 3].includes(g.seat) ? g.seat : scenes[0].view.seat,
          names: Array.isArray(g.names) ? g.names.map(String).slice(0, 4) : scenes[0].view.names.map(String),
          length: ["east", "full"].includes(g.length) ? g.length : "south", scenes,
        });
      }
    }
    return { v: 1, games: trim(games) };
  }

  /** 「迷った」を付けた場面がある対局と、自動で拾った場面だけの対局を、それぞれ新しい方から GAMES_MAX 対局まで残す（並びは変えない）。 */
  function trim(games) {
    let m = 0, a = 0;
    return games.filter(g => (g.scenes.some(s => s.marked !== false) ? ++m : ++a) <= GAMES_MAX);
  }

  function put(store, game) {
    const games = store.games.filter(g => g.id !== game.id);
    if (game.scenes.length) games.unshift(game);
    return { v: 1, games: trim(games) };
  }

  function drop(store, gid, n) {
    const games = [];
    for (const g of store.games) {
      if (g.id !== gid) { games.push(g); continue; }
      const scenes = g.scenes.filter(s => s.n !== n);
      if (scenes.length) games.push(Object.assign({}, g, { scenes }));
    }
    return { v: 1, games };
  }

  function rows(sc) {
    if (sc.kind === "call") return [];
    const a = Assist.analyze(sc.view, sc.form || null);
    if (!a || !a.discards) return [];
    const byKey = new Map();
    for (const [id, d] of a.discards) {
      const key = Assist.evKey(d.k, d.red);
      if (!byKey.has(key)) byKey.set(key, { key, id, k: d.k, red: d.red, shanten: d.shanten, total: d.total, uke: d.uke, keep: d.keep, cut: false, ai: 0 });
    }
    const at = id => byKey.get(Assist.evKey(kindOf(id), isRed(id)));
    const cut = isId(sc.cut) ? at(sc.cut) : null; // 何切る問題（drill.js）は答える前に cut が null
    if (cut) cut.cut = true;
    (sc.ai || []).forEach((id, i) => { const r = at(id); if (r && !r.ai) r.ai = i + 1; });
    return [...byKey.values()].sort((x, y) => x.shanten - y.shanten || y.total - x.total || x.k - y.k || (x.red ? 1 : 0) - (y.red ? 1 : 0));
  }

  /** 鳴きの場面の表の行。Assist.callRows の各行に act（実際に答えた行）と ai（Mortal のおすすめの行）を足す。 */
  function callRows(sc) {
    const list = Assist.callRows(sc.view);
    if (!list) return [];
    const same = (a, b) => a.length === b.length && a.slice().sort((x, y) => x - y).every((x, i) => x === b.slice().sort((p, q) => p - q)[i]);
    const kinds = ids => ids.map(kindOf).sort((x, y) => x - y).join(",");
    const aiType = sc.aiBest === "kan" ? "minkan" : sc.aiBest;
    return list.map(r => {
      const own = r.type === "pon" || r.type === "chi";
      const act = r.type === sc.act.type && (!own || same(r.own, sc.act.own));
      // Mortal の答えは牌の種類で選択肢を選んでいる（mortal.js の sameTiles）。赤の違いで行が分かれたら id で、合わなければ種類で突き合わせる
      const ai = !!aiType && r.type === aiType && (!own || !sc.aiOwn || same(r.own, sc.aiOwn) ||
        (!list.some(x => x.type === r.type && same(x.own, sc.aiOwn)) && kinds(r.own) === kinds(sc.aiOwn)));
      return Object.assign({}, r, { act, ai });
    });
  }

  /**
   * 場面の手牌を mpsz 形式の文字列にする（萬子 m・筒子 p・索子 s・字牌 z（1z〜7z = 東南西北白發中）、赤5は 0）。
   * 色ごとに数の順に並べ、ツモ牌は末尾に別に付ける。副露・ドラは入れない（`../麻雀分析/` の問題集の「牌姿をコピー」と同じ形。本人決定 2026-12-02）。
   * 万能牌は入れない（mpsz に書き方が無い。Claude の判断 2026-12-09）。
   */
  function mpsz(view) {
    const one = ids => {
      const g = [[], [], [], []];
      for (const id of ids) { const k = kindOf(id); if (k !== MJ.WILD_KIND) g[Math.floor(k / 9)].push(isRed(id) ? 0 : k % 9 + 1); }
      return g.map((a, i) => (a.length ? a.sort((x, y) => (x || 5) - (y || 5) || x - y).join("") + "mpsz"[i] : "")).join("");
    };
    const drawn = isId(view.drawn) ? view.drawn : null;
    return one(view.hand) + (drawn !== null ? one([drawn]) : "");
  }

  return { normalize, scene, put, drop, rows, callRows, memoText, mpsz, others, cleanOthers, checkOf, pick, GAMES_MAX, SCENES_MAX, MEMO_MAX, CHECK_AI, CHECK_LOSS, CHECK_RATIO };
});
