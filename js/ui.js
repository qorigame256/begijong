/*
 * ui.js — 画面。配られた情報（table.js の packet）だけで自分の席を描き、行動を送り返す。
 *   1人用・部屋主: このブラウザの中に卓の進行役（table.js）を持つ。部屋主は、ほかの人の席の packet を中継所（net.js）へ送る。
 *   参加者: 進行役を持たない。部屋主から届いた packet を描き、行動を中継所へ送る。
 * 盤面（#board）は状態が変わるたびに全部描き直す。発声（#bubbles）は別の層に足して自分で消える。
 */
(function () {
  "use strict";
  const { kindOf, isRed } = Mahjong;
  const WIND = ["東", "南", "西", "北"];
  const NUM_FILES = ["Man", "Pin", "Sou"];
  const HONOR_FILES = ["Ton", "Nan", "Shaa", "Pei", "Haku", "Hatsu", "Chun"];

  const $ = s => document.querySelector(s);
  const PARAMS = new URLSearchParams(location.search);
  const FAST = PARAMS.has("fast"); // 確かめ用: 待ち時間を 1/20 にする
  const speed = ms => (FAST ? ms / 20 : ms);
  const esc = s => String(s).replace(/[&<>"]/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]));
  const clone = o => JSON.parse(JSON.stringify(o)); // 自分の席にも、通信で届くのと同じ形（JSON を通した値）で渡す

  // ---------- 牌の絵 ----------
  function srcOf(kind, red) {
    if (kind >= 27) return `tiles/${HONOR_FILES[kind - 27]}.svg`;
    return `tiles/${NUM_FILES[(kind / 9) | 0]}${kind % 9 + 1}${red ? "-Dora" : ""}.svg`;
  }
  // 牌の絵を全部、ページを開いたときに読み込んでおく。初めて出る種類の牌は、描いた瞬間に絵が届いておらず、
  // 地だけの真っ白な牌（白に見える）が一瞬出るため（本人の注文 2026-12-10）。読み込んだ Image は window に持たせ続ける
  // （どの関数からも読まない変数に入れるだけだと、捨てられて読み込み直しになる）
  const TILE_IMGS = window.SettaiTileImgs = [];
  for (let k = 0; k < 34; k++) for (const red of k < 27 && k % 9 === 4 ? [false, true] : [false]) {
    const img = new Image();
    img.src = srcOf(k, red);
    if (img.decode) img.decode().catch(() => {});
    TILE_IMGS.push(img);
  }
  /** inner: 牌の面の外に重ねる印（手牌の下の「現物」の札など）。万能牌（MJ.WILD_KIND。仕様書 4章）は絵のファイルを持たず、牌の地に印を CSS で描く（.wild-mark）。 */
  function tileBy(kind, red, cls, attr, inner) {
    const wild = kind === MJ.WILD_KIND;
    const face = wild ? '<i class="wild-mark"></i>' : `<img src="${srcOf(kind, red)}" alt="" draggable="false">`;
    return `<div class="tile ${wild ? "wild " : ""}${cls || ""}" data-k="${kind}" ${attr || ""}><div class="face">${face}</div>${inner || ""}</div>`;
  }
  /** 結果の板の万能牌: なった牌（種類 k）の絵に、万能牌の印を隅に重ねる（和了った形がそのまま読めるように）。 */
  const wildAsTile = k => `<div class="tile wild-as" data-k="${k}"><div class="face"><img src="${srcOf(k, false)}" alt="" draggable="false"><i class="wild-badge"></i></div></div>`;
  const tile = (id, cls, attr, inner) => tileBy(kindOf(id), isRed(id), cls, attr, inner);
  const specTile = (spec, cls, attr) => tileBy(MJ.tileIndex(spec), MJ.isRed(spec), cls, attr);
  const back = (cls, attr) => `<div class="tile back ${cls || ""}" ${attr || ""}><div class="face"></div></div>`;

  // ---------- 設定（ブラウザに覚えておく） ----------
  const AS = PARAMS.has("as") ? "-" + PARAMS.get("as") : ""; // 確かめ用: 1つのブラウザで何人分も開くとき、覚える場所を人ごとに分ける
  const STORE = "settai-mahjong-v1" + AS;
  const NAME_MAX = 12;
  const cleanName = (s, fallback) => (typeof s === "string" ? s.trim().slice(0, NAME_MAX) : "") || fallback;

  // アシストの入・切（仕様書 6章 A2）。部屋主（1人用は自分）が席ごとに4つのまとまりを入・切する。参加者は部屋主から届いた値を使い、自分では変えない。
  //   cut 切る牌のヒント（進む牌の印・切る牌に触れたときの帯・期待値）　hand 手の状態（シャンテン数・待ち・役と点数・役なし・狙える役・オーラスの逆転条件）
  //   guard 守りと鳴き（現物・スジ・壁の印・鳴く前の知らせ・鳴くと進む印）　aux 補助ボタン（自動和了・ツモ切り・鳴かない）
  //   ここに無いもの（同じ牌を光らせる・結果の役の説明・フリテンの札・ドラの光・点差・立直後の自動ツモ切り・鳴く牌の強調）は、いつも全員に働く。
  const ASSIST_GROUPS = [["cut", "切る牌のヒント"], ["hand", "手の状態"], ["guard", "守りと鳴き"], ["aux", "補助ボタン"]];
  /** どんな入力でも {cut, hand, guard, aux} の形にそろえる（false と書いてあるものだけ切。ほかは入）。 */
  function cleanAssist(o) {
    const out = {};
    for (const [k] of ASSIST_GROUPS) out[k] = !(o && typeof o === "object" && o[k] === false);
    return out;
  }
  // 和了牌の演出（本人決定 2026-12-04。4案の比較画像から「全部入れて選べる形」。既定は金の光）。各自の端末の設定で、部屋主から送らない
  const WIN_FX = ["gold", "sakura", "flame", "thunder"];
  /** 本場・ノーテン罰符・立直の供託の点（仕様書 3章）を o から読んでそろえる（無ければ既定）。 */
  function pointRules(o) {
    const out = {};
    for (const name in Mahjong.POINT_RULES) out[name] = Mahjong.cleanPoint(name, o[name]);
    return out;
  }
  /** 席ごとの持ち点（仕様書 3章）: startEach（「席ごと」が入）と starts（4席分。無ければ共通の持ち点で埋める。使うのは startEach が入のときだけ）。 */
  function cleanStarts(o) {
    const base = Mahjong.cleanStart(o.start === undefined ? Mahjong.START_SCORE : o.start);
    return { startEach: o.startEach === true, starts: [0, 1, 2, 3].map(s => (Array.isArray(o.starts) ? Mahjong.cleanStart(o.starts[s] === undefined ? base : o.starts[s]) : base)) };
  }
  function loadSettings() {
    try {
      const o = JSON.parse(localStorage.getItem(STORE));
      if (o) {
        const seats = [0, 1, 2, 3].map(s => cleanAssist(Array.isArray(o.assistSeats) ? o.assistSeats[s] : null));
        if (!Array.isArray(o.assistSeats) && o.assist === false) for (const [k] of ASSIST_GROUPS) seats[0][k] = false; // 前の版の「アシストを使う」が切
        return {
          length: Mahjong.cleanLength(o.length), start: Mahjong.cleanStart(o.start), ...cleanStarts(o), doraStart: Mahjong.cleanDoraStart(o.doraStart), suukan: o.suukan !== false, suucha: o.suucha !== false,
          ...pointRules(o), rig: Rig.normalize(o.rig), name: cleanName(o.name, ""), assistSeats: seats,
          cpu: Cpu.LEVELS.includes(o.cpu) || o.cpu === "mortal" ? o.cpu : "normal", openHands: o.openHands === true,
          sound: Sound.LEVELS.includes(o.sound) ? o.sound : "all", mortal: o.mortal === true, winFx: WIN_FX.includes(o.winFx) ? o.winFx : "gold",
          drill: Drill.LEVELS.includes(o.drill) ? o.drill : "easy", rvHands: o.rvHands === true,
        };
      }
    } catch (e) { /* 読めなければ既定 */ }
    return { length: "south", start: Mahjong.START_SCORE, ...cleanStarts({}), doraStart: 1, suukan: true, suucha: true, ...pointRules({}), rig: Rig.defaultConfig(), name: "", assistSeats: [0, 1, 2, 3].map(() => cleanAssist(null)), cpu: "normal", openHands: false, sound: "all", mortal: false, winFx: "gold", drill: "easy", rvHands: false };
  }
  function saveSettings() {
    try { localStorage.setItem(STORE, JSON.stringify(settings)); } catch (e) { /* 保存できなくても続ける */ }
  }
  const settings = loadSettings();

  // ---------- Mortal（部屋主の PC の中で動く麻雀 AI。mortal.js・tools/mortal/bridge.py） ----------
  // CPU の強さ「Mortal」と、打牌のヒント（切る牌のヒントのまとまり）に使う。箱につながるときだけボタンと印を出す
  if (PARAMS.has("mortal")) { settings.mortal = PARAMS.get("mortal") !== "0"; saveSettings(); }
  const mortalCl = Mortal.client(window.SETTAI_CONFIG && window.SETTAI_CONFIG.mortal);
  let mortalOk = false; // 箱につながる
  let mlog = null; // 自分の席の mjai の記録（届いた packet から作る）
  let mh = null; // いまの問いのヒント {ask, session, done, data}
  let mlogSaves = []; // 一手戻す（仕様書 6.15章）ための、自分で答える直前の mlog の写し {ask, log}（この局の分）
  const mortalWanted = () => ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname) || settings.mortal;
  /** 箱につながるかを確かめ直す（はじめの画面を出すたび。対局中は確かめない）。 */
  let mortalProbedAt = -1e9;
  let mortalProbe = null; // 返事を待っている確かめ（Promise）。待っていなければ null
  function probeMortal() {
    if (!mortalWanted() || performance.now() - mortalProbedAt < 3000) return;
    mortalProbedAt = performance.now();
    const p = mortalProbe = mortalCl.health().then(ok => {
      if (mortalProbe === p) mortalProbe = null;
      if (ok === mortalOk) return;
      mortalOk = ok;
      if (!$("#home").classList.contains("hidden")) drawHome();
    });
  }
  /** いま使う CPU の強さ（Mortal を選んでいても、箱につながらなければ「強い」）。 */
  const cpuLevel = () => (settings.cpu === "mortal" && !mortalOk ? "strong" : settings.cpu);

  // 戦績とレート（仕様書 6.6章）。部屋主のブラウザに全員分を名前で記録する（計算は stats.js）
  const STATS_STORE = "settai-mahjong-stats" + AS;
  function loadStats() {
    try { return Stats.normalize(JSON.parse(localStorage.getItem(STATS_STORE))); } catch (e) { return Stats.normalize(null); }
  }
  let statsUnsaved = false; // 最後の保存に失敗した（読み直すと手元の記録が消えるので、手元のまま使う）
  function saveStats() {
    try { localStorage.setItem(STATS_STORE, JSON.stringify(stats)); statsUnsaved = false; } catch (e) { statsUnsaved = true; }
  }
  /** ほかのタブが足した分を消さないよう、変える前に端末の記録を読み直す。 */
  function freshStats() { if (!statsUnsaved) stats = loadStats(); }
  let stats = loadStats();
  let lastRated = null; // 部屋主: いちばん最後に数えた対局 {gid, rows: [{seat, name, before, after}]}

  // 振り返り（仕様書 6.11章）。「迷った」の印を付けた場面を、各自の端末に残す（記録の形は review.js）
  const REVIEW_STORE = "settai-mahjong-review" + AS;
  let reviewsUnsaved = false; // 最後の保存に失敗した（読み直すと手元の場面が消えるので、手元のまま使う）
  function loadReviews() {
    if (reviewsUnsaved) return reviews;
    try { return Review.normalize(JSON.parse(localStorage.getItem(REVIEW_STORE))); } catch (e) { return Review.normalize(null); }
  }
  function saveReviews() {
    try { localStorage.setItem(REVIEW_STORE, JSON.stringify(reviews)); reviewsUnsaved = false; } catch (e) { reviewsUnsaved = true; }
  }
  let reviews = loadReviews();
  // いまの対局の印。game: 記録中の対局（初めて印を付けたときに作る）、pending: 自分が切る番に押した（切ったら印を付ける）、
  // last: 直前に切った場面 {scene, marked}（次に自分が切る番が来るか、次の局が始まるまで印を付け外しできる）、n: 打牌の通し番号
  // round: この局の自分の答え（{scene, marked, auto, checked: 打牌の自動チェックで拾ったか}。古い順。最後が last）。listOpen: 「…」の一覧を開いているか
  // checked: この局の打牌の自動チェックを済ませたか（局に1回。仕様書 6.11章）
  // saved: 端末に残せた場面の番号（保存先に無くなっていたら、ほかのタブで消された場面。saveMark）
  const mark = { game: null, pending: false, last: null, n: 0, round: [], listOpen: false, checked: false, saved: new Set() };

  // ---------- 牌操作の設定パネル ----------
  const SEAT_LABEL = ["あなた", "下家", "対面", "上家"];
  const LUCK_LABEL = { "-3": "最悪", "-2": "悪い", "-1": "少し悪い", "0": "ふつう", "1": "少し良い", "2": "良い", "3": "とても良い", "4": "最高" };
  const SHANTEN_LABEL = { "0": "テンパイ", "1": "1シャンテン", "2": "2シャンテン", "3": "3シャンテン", "4": "4シャンテン", "5": "5シャンテン" };
  const THEME_LABEL = { none: "なし", tanyao: "タンヤオ", honitsu: "ホンイツ", chinitsu: "チンイツ", toitoi: "トイトイ", yakuhai: "役牌" };
  const SUIT_LABEL = { auto: "色おまかせ", m: "萬子", p: "筒子", s: "索子" };
  const MULT_LABEL = m => `満貫以上 ×${m}${m === 1 ? "（ふつう）" : ""}`;
  const MIX = {}; // 「CPU まとめて」で、CPU の席の値がそろっていない項目
  /** 「CPU まとめて」が変える席（自分の席以外で、部屋に人が座っていない席。仕様書 4章） */
  const cpuSeats = () => [1, 2, 3].filter(s => !guestNameAt(s));
  const FIELD_MAX = { hand: 13, draws: 18, block: 34 };
  const PALETTE = ["m", "p", "s"].map(s => {
    const out = [];
    for (let n = 1; n <= 9; n++) { out.push(`${n}${s}`); if (n === 5) out.push(`5${s}r`); }
    return out;
  }).concat([MJ.HONORS.slice()]);
  // 牌を選ぶ板の「まとめて入れる」ボタン（押すと、その仲間の牌を1枚ずつ、入るだけ入れる）
  const BULK = [
    ["萬子", [1, 2, 3, 4, 5, 6, 7, 8, 9].map(n => n + "m")],
    ["筒子", [1, 2, 3, 4, 5, 6, 7, 8, 9].map(n => n + "p")],
    ["索子", [1, 2, 3, 4, 5, 6, 7, 8, 9].map(n => n + "s")],
    ["字牌", MJ.HONORS.slice()],
    ["19牌", ["1m", "9m", "1p", "9p", "1s", "9s"]],
  ];

  /** root の中に設定パネルを作る。変えるたびに保存して onChange を呼ぶ。 */
  function mountRig(root, onChange) {
    let active = null; // 牌を足す先 {seat, field}
    let rates = false; // 和了率の目安の小窓を開いているか
    let count = 1; // 牌を1回押したときに入れる枚数（本人の注文 2026-12-09。仕様書 4章。保存しない）
    // 「くわしく」を開いている箱（"all"・"0"〜"3"。保存しない）。閉じている箱は、運の行と、初期値と違う行だけを出す（本人が見本から選択 2026-12-09。仕様書 6.14章）
    const more = new Set();
    // いま足せる牌か（足す先の枚数の上限。同じ牌は何枚でも足せる。出ない牌だけは赤を除き、同じ種類は1回）
    const addable = sp => {
      if (!active) return false;
      const c = settings.rig.seats[active.seat];
      if (c[active.field].length >= FIELD_MAX[active.field]) return false;
      return active.field !== "block" || Rig.canBlock(c, sp);
    };
    function draw() {
      const cfg = settings.rig;
      // 箱の下の「くわしく」。畳んだ行があるときと、開いているときに出す
      const moreBtn = (open, hidden) => (open || hidden ? `<button type="button" class="more ${open ? "on" : ""}" data-more><span class="chev"></span>くわしく</button>` : "");
      const seatHtml = (c, s) => {
        const open = more.has(String(s));
        let hidden = 0;
        const fold = (isDefault, html) => (open || !isDefault ? html : (hidden++, "")); // 初期値のままの行は、「くわしく」を開くまで出さない
        const row = (field, label) => {
          const on = active && active.seat === s && active.field === field;
          const list = c[field];
          return fold(!on && !list.length && (field !== "hand" || c.shanten === null), `<div class="row tiles-row ${on ? "on" : ""}" data-field="${field}">
            <span class="lab">${label}</span>
            <div class="chosen">${list.length ? list.map((sp, i) => specTile(sp, "", `data-i="${i}"`)).join("") : '<span class="none">指定なし</span>'}</div>
            ${list.length ? `<button type="button" class="clr" data-clear="${field}">消す</button>` : ""}
            ${field === "hand" ? `<select data-k="shanten"><option value="">近さおまかせ</option>${Rig.SHANTENS.map(n =>
              `<option value="${n}" ${c.shanten === n ? "selected" : ""}>${SHANTEN_LABEL[n]}</option>`).join("")}</select>` : ""}
          </div>`);
        };
        const needSuit = c.theme === "honitsu" || c.theme === "chinitsu";
        const who = s > 0 ? guestNameAt(s) : null; // 部屋にいる人の名前（その席に人がいるとき）
        const rows = [
          fold(c.theme === "none" && !c.guard, `<div class="row"><span class="lab">役</span>
            <select data-k="theme">${Rig.THEMES.map(t => `<option value="${t}" ${c.theme === t ? "selected" : ""}>${THEME_LABEL[t]}</option>`).join("")}</select>
            ${needSuit ? `<select data-k="suit">${Rig.SUITS.map(t => `<option value="${t}" ${c.suit === t ? "selected" : ""}>${SUIT_LABEL[t]}</option>`).join("")}</select>` : ""}
            <label class="chk"><input type="checkbox" data-k="guard" ${c.guard ? "checked" : ""}>放銃しにくく</label>
          </div>`),
          fold(c.dora === null && c.ura === null, `<div class="row"><span class="lab">ドラ</span>
            <select data-k="dora"><option value="">配牌ドラ おまかせ</option>${Rig.DORAS.map(n => `<option value="${n}" ${c.dora === n ? "selected" : ""}>配牌ドラ ${n}枚</option>`).join("")}</select>
            <select data-k="ura"><option value="">裏ドラ おまかせ</option>${Rig.URAS.map(n => `<option value="${n}" ${c.ura === n ? "selected" : ""}>裏ドラ ${n}枚</option>`).join("")}</select>
          </div>`),
          fold(c.mult === 1, `<div class="row"><span class="lab">点数</span>
            <select data-k="mult">${Rig.MULTS.map(m => `<option value="${m}" ${c.mult === m ? "selected" : ""}>${MULT_LABEL(m)}</option>`).join("")}</select>
          </div>`),
          fold(!c.wild, `<div class="row"><span class="lab">万能牌</span>
            <label class="chk"><input type="checkbox" data-k="wild" ${c.wild ? "checked" : ""}>配牌に1枚</label>
          </div>`),
          row("hand", "配牌"), row("draws", "ツモ"), row("block", "出ない"),
        ].join("");
        return `<section class="rig-seat ${s === 0 ? "rig-me" : ""} ${active && active.seat === s ? "active" : ""}" data-seat="${s}">
          <h3>${SEAT_LABEL[s]}${who ? `<span class="who">${esc(who)}</span>` : ""}</h3>
          <div class="row"><span class="lab">運</span><div class="seg luck">${Rig.LUCKS.map(l =>
            `<button type="button" data-luck="${l}" class="${c.luck === l ? "on" : ""}">${LUCK_LABEL[l]}</button>`).join("")}</div></div>
          ${rows}
          ${moreBtn(open, hidden)}
        </section>`;
      };
      // CPU まとめて（本人の注文 2026-12-09。仕様書 4章）: 変えると CPU の席全部に入る。席の値がそろっていない項目は「ばらばら」（何も選ばない形）で出す
      const allHtml = ts => {
        const pick = k => { const a = ts.map(s => cfg.seats[s][k]); return a.every(x => x === a[0]) ? a[0] : MIX; };
        const sel = (k, cur, opts) => `<select data-k="${k}">${cur === MIX ? '<option value="mix" selected disabled>ばらばら</option>' : ""}${opts.map(([val, lab]) =>
          `<option value="${val}" ${cur !== MIX && String(cur === null ? "" : cur) === String(val) ? "selected" : ""}>${lab}</option>`).join("")}</select>`;
        const luck = pick("luck"), theme = pick("theme"), guards = ts.filter(s => cfg.seats[s].guard).length, wilds = ts.filter(s => cfg.seats[s].wild).length;
        const needSuit = theme === "honitsu" || theme === "chinitsu";
        // 席の箱と同じく、初期値のままの行は「くわしく」を開くまで出さない（席の値がそろっていない「ばらばら」は初期値でない側に数える）
        const open = more.has("all");
        let hidden = 0;
        const fold = (isDefault, html) => (open || !isDefault ? html : (hidden++, ""));
        const dora = pick("dora"), ura = pick("ura"), shanten = pick("shanten"), mult = pick("mult");
        const rows = [
          fold(theme === "none" && !guards, `<div class="row"><span class="lab">役</span>
              ${sel("theme", theme, Rig.THEMES.map(t => [t, THEME_LABEL[t]]))}
              ${needSuit ? sel("suit", pick("suit"), Rig.SUITS.map(t => [t, SUIT_LABEL[t]])) : ""}
              <label class="chk"><input type="checkbox" data-k="guard" ${guards === ts.length ? "checked" : ""} ${guards && guards < ts.length ? "data-mixed" : ""}>放銃しにくく</label>
            </div>`),
          fold(dora === null && ura === null, `<div class="row"><span class="lab">ドラ</span>
              ${sel("dora", dora, [["", "配牌ドラ おまかせ"]].concat(Rig.DORAS.map(n => [n, `配牌ドラ ${n}枚`])))}
              ${sel("ura", ura, [["", "裏ドラ おまかせ"]].concat(Rig.URAS.map(n => [n, `裏ドラ ${n}枚`])))}
            </div>`),
          fold(shanten === null && mult === 1, `<div class="row"><span class="lab">配牌</span>
              ${sel("shanten", shanten, [["", "近さおまかせ"]].concat(Rig.SHANTENS.map(n => [n, SHANTEN_LABEL[n]])))}
              ${sel("mult", mult, Rig.MULTS.map(m => [m, MULT_LABEL(m)]))}
            </div>`),
          fold(!wilds, `<div class="row"><span class="lab">万能牌</span>
              <label class="chk"><input type="checkbox" data-k="wild" ${wilds === ts.length ? "checked" : ""} ${wilds && wilds < ts.length ? "data-mixed" : ""}>配牌に1枚</label>
            </div>`),
        ].join("");
        return `<section class="rig-seat rig-all" data-seat="all">
          <h3>CPU まとめて<span class="who">${ts.map(s => SEAT_LABEL[s]).join("・")}</span></h3>
          <div class="rows">
            <div class="row"><span class="lab">運</span><div class="seg luck">${Rig.LUCKS.map(l =>
              `<button type="button" data-luck="${l}" class="${luck === l ? "on" : ""}">${LUCK_LABEL[l]}</button>`).join("")}</div></div>
            ${rows}
          </div>
          ${moreBtn(open, hidden)}
        </section>`;
      };
      // 並びは 人の席（あなた・部屋にいる人）→ CPU の席を1つの枠にまとめたもの（先頭に「CPU まとめて」）。本人の注文 2026-12-10（仕様書 4章）
      const cpus = cpuSeats();
      root.innerHTML = `<div class="rig ${cfg.enabled ? "" : "off"}">
        <div class="rig-head">
          <span class="ttl">牌操作</span>
          <label class="chk"><input type="checkbox" data-g="enabled" ${cfg.enabled ? "checked" : ""}>使う</label>
          <label class="chk"><input type="checkbox" data-g="showToAll" ${cfg.showToAll ? "checked" : ""}>ほかの参加者にも見せる</label>
          <button type="button" class="pill rates-btn ${rates ? "on" : ""}" data-rates="toggle">和了率</button>
          <button type="button" class="pill" data-reset>初期値に戻す</button>
          ${rates ? `<div class="rates">
            <div class="rates-head"><span>運ごとの和了率</span><button type="button" class="clr" data-rates="close">閉じる</button></div>
            <table>${Rig.LUCKS.map(l => `<tr><th>${LUCK_LABEL[l]}</th><td><i style="width:${Rig.LUCK_RATE[l] / Math.max(...Object.values(Rig.LUCK_RATE)) * 100}%"></i></td><td>${Rig.LUCK_RATE[l]}%</td></tr>`).join("")}</table>
            <div class="rates-note">1局あたり・CPU が打った場合の目安</div>
          </div>` : ""}
        </div>
        <div class="rig-seats">${[0, 1, 2, 3].filter(s => !cpus.includes(s)).map(s => seatHtml(cfg.seats[s], s)).join("")}${cpus.length ? `<div class="rig-cpus">
          <div class="cap">CPU の席</div>${allHtml(cpus)}${cpus.map(s => seatHtml(cfg.seats[s], s)).join("")}</div>` : ""}</div>
        ${active ? `<div class="palette">
          <div class="bulk"><div class="seg count">${[1, 2, 3, 4].map(n =>
            `<button type="button" data-count="${n}" class="${count === n ? "on" : ""}">${n}枚</button>`).join("")}</div>${BULK.map((b, i) => `<button type="button" class="pill" data-bulk="${i}">${b[0]}</button>`).join("")}</div>
          ${PALETTE.map(g => `<div class="grp">${g.map(sp => specTile(sp, addable(sp) ? "" : "used", `data-spec="${sp}"`)).join("")}</div>`).join("")}</div>` : ""}
      </div>`;
      for (const el of root.querySelectorAll("[data-mixed]")) el.indeterminate = true; // 「CPU まとめて」の放銃しにくくが一部の席だけ入
    }
    function changed() { saveSettings(); if (onChange) onChange(); draw(); }
    const targetsOf = seatEl => (seatEl.dataset.seat === "all" ? cpuSeats() : [+seatEl.dataset.seat]); // 変える席（「CPU まとめて」は CPU の席全部）
    root.addEventListener("click", e => {
      const cfg = settings.rig;
      const rt = e.target.closest("[data-rates]");
      if (rt) { rates = rt.dataset.rates === "toggle" ? !rates : false; return draw(); }
      // 4席の運・役・放銃しにくく・配牌・ツモ・出ない牌・配牌の近さ・配牌ドラ・裏ドラを初期値へ戻す（本人の注文 2026-12-01）。「使う」「ほかの参加者にも見せる」は残す
      if (e.target.closest("[data-reset]")) {
        if (!confirm("4人分の牌操作（運・役・配牌・ツモ・出ない牌など）を初期値に戻します。")) return;
        cfg.seats = Rig.defaultConfig().seats;
        active = null;
        return changed();
      }
      const bulk = e.target.closest(".palette [data-bulk]");
      if (bulk && active) {
        // 仲間の牌を1枚ずつ、入るだけ入れる（枚数の上限を超える分と、出ない牌にもう入っている牌は入れない）
        let added = 0;
        for (const sp of BULK[+bulk.dataset.bulk][1]) if (addable(sp)) { cfg.seats[active.seat][active.field].push(sp); added++; }
        if (added) changed();
        return;
      }
      const cnt = e.target.closest(".palette [data-count]");
      if (cnt) { count = +cnt.dataset.count; return draw(); }
      const pal = e.target.closest(".palette [data-spec]");
      if (pal && active) {
        // 選んだ枚数だけ同じ牌を入れる（枚数の上限で止まる。出ない牌は同じ種類1回なので1枚で止まる）
        let added = 0;
        for (let i = 0; i < count && addable(pal.dataset.spec); i++) { cfg.seats[active.seat][active.field].push(pal.dataset.spec); added++; }
        if (added) changed();
        return;
      }
      const seatEl = e.target.closest(".rig-seat");
      if (!seatEl) return;
      if (e.target.closest("[data-more]")) { // 「くわしく」の開け閉め
        const k = seatEl.dataset.seat;
        if (more.has(k)) more.delete(k); else more.add(k);
        return draw();
      }
      const luck = e.target.closest("[data-luck]");
      if (luck) { for (const t of targetsOf(seatEl)) cfg.seats[t].luck = +luck.dataset.luck; return changed(); }
      if (seatEl.dataset.seat === "all") return;
      const s = +seatEl.dataset.seat, c = cfg.seats[s];
      const clr = e.target.closest("[data-clear]");
      if (clr) { c[clr.dataset.clear] = []; return changed(); }
      const rowEl = e.target.closest(".tiles-row");
      if (!rowEl || e.target.closest("select")) return; // 行の中の選択欄（配牌の近さ）は、牌を選ぶ板を開け閉めしない
      const field = rowEl.dataset.field;
      const chosen = e.target.closest(".chosen [data-i]");
      if (chosen) { c[field].splice(+chosen.dataset.i, 1); active = { seat: s, field }; return changed(); }
      active = active && active.seat === s && active.field === field ? null : { seat: s, field };
      draw();
    });
    root.addEventListener("change", e => {
      const cfg = settings.rig, el = e.target;
      if (el.dataset.g) { cfg[el.dataset.g] = el.checked; return changed(); }
      const seatEl = el.closest(".rig-seat");
      if (!seatEl || !el.dataset.k) return;
      const k = el.dataset.k;
      const val = ["shanten", "dora", "ura"].includes(k) ? (el.value === "" ? null : +el.value) // 「おまかせ」は null
        : k === "mult" ? +el.value : el.type === "checkbox" ? el.checked : el.value;
      for (const t of targetsOf(seatEl)) cfg.seats[t][k] = val;
      changed();
    });
    draw();
    return { draw };
  }

  // ---------- 対局の画面（配られた packet を描く） ----------
  let mode = "solo"; // solo（1人用）| host（部屋主）| guest（参加者）
  let table = null; // 卓の進行役（solo・host だけ）
  let port = null; // 自分の行動の送り先。null のときは対局の画面を出していない
  let pkt = null, v = null; // 最後に届いた packet と、その view
  let ME = 0; // 自分の席
  let session = 0; // 対局の画面を出し直すたびに増やす（古い待ちを止める）
  let lastAsk = -1, sentAsk = -1; // 最後に見た問い・答えを送った問い
  let shownRound = -1, confirmedRound = -1, resultRound = -1; // 結果を出した局・「次へ」を押した局・いま結果を出している局
  let seenRound = -1; // 最後に届いた packet の局（局が変わったら補助ボタンと「迷った」の一覧を戻す）
  let finalShown = false;
  let uiMode = "normal"; // normal | riichi（立直で切る牌を選ぶ）| choose（鳴き方・槓する牌を選ぶ）
  let choices = [];
  let selected = null; // タッチで1回目に選んだ牌
  let showDiff = false; // 他家の点数の札に、自分との点差を出しているか（中央の四角を押すと出し、DIFF_MS（逆転条件も出すときは COME_MS）たつと点数に戻る）
  let diffTimer = null;
  let diffAt = 0; // 点差を出した時刻
  const DIFF_MS = 3000; // 点差を出してから点数に戻るまで（仕様書 6.5章）
  const COME_MS = 6000; // 最後の局で、点差と一緒に逆転条件も出すとき（仕様書 6章⑲）
  // アシスト（仕様書 6章）。計算は assist.js が、届いた view だけから行う
  let guestAssist = cleanAssist(null); // 参加者: 部屋主から届いた自分の席の入・切
  const myAssist = () => (mode === "guest" ? guestAssist : settings.assistSeats[0]); // 部屋主・1人用の自分は席0
  let asst = null, callAsst = null; // いまの packet の計算結果（手の分・鳴きの問いの分）。使うまとまりが無いときは null（callAsst は guard が切でも null）
  let hoverId = null, hoverKind = null; // マウスが乗っている自分の手牌の id と、乗っている牌の種類（手牌以外も）
  let focusWait = null; // 役と点数を出している待ち牌の種類
  let focusUkeId = null; // focusUke を選んだときに触れていた切る牌の id
  let focusUke = null; // シャンテン戻しの牌に触れている間、聴牌に戻ったときの待ちを出している「進む牌」の種類（仕様書 6章 A2。触れる牌が変わったら外す）
  const ukeMemo = new Map(); // その待ちの計算結果（"切る牌の id:引く牌の種類" ごと。packet が変わったら捨てる）
  const riichiMemo = new Map(); // 立直して切ったときの待ち（切る牌の id ごと。packet が変わったら捨てる）
  let undoneAsk = -1; // 一手戻して出し直された問いの番号。補助ボタンで自動で答えない（答えると、選び直す前にまた進む。仕様書 6.15章）
  const auto = { win: true, tsumogiri: false, noCall: false }; // 補助ボタン。局が始まるたびに戻す（resetAuto。自動和了は入、ほかは切）
  /** 補助ボタンを局の始まりの状態へ戻す（自動和了だけ入。本人決定 2026-12-01。仕様書 6章⑫） */
  function resetAuto() { auto.win = true; auto.tsumogiri = auto.noCall = false; undoneAsk = -1; }
  const DEF_CLS = ["", "kabe", "suji", "gen"], DEF_LABEL = ["", "壁", "スジ", "現物"]; // 手牌の下の守りの印（Assist.DEF の値ごと）
  const UKE_TILES_MAX = 24; // 帯の「進む牌」に牌を並べる上限の枚数。25枚以上は枚数だけ（仕様書 6章）
  // 期待値（仕様書 6章⑬）。自分が切る番ごとに、裏の Worker（ev-worker.js）で計算する
  const EV_MAX_SHANTEN = 3; // これより遠い手は計算しない（計算が終わらないことが多い）
  let ev = null; // いまの問いの期待値 {id, ask, session, done, map: Map<Assist.evKey, {ev, win, choice}> | null, top: Set<Assist.evKey> | null}
  let evWorker = null, evBusy = false, evSeq = 0;

  const board = $("#board"), bubbles = $("#bubbles");
  const posOf = seat => (seat - ME + 4) % 4;
  const canInput = () => !!(v && v.options && sentAsk !== pkt.ask);
  /**
   * 問いを画面に出すか。補助ボタンが決まった答えを返す問いは出さない（autoAct が少しあとで答えるので、出すとボタンが一瞬だけ見えてちらつく）:
   * 「鳴かない」ですぐ見送る問いと、「自動和了」で和了る問い（ロン・ツモ）。
   */
  const asking = () => {
    if (!canInput()) return false;
    const c = autoChoice();
    return !(c && (c.wait === 0 || c.action.type === "ron" || c.action.type === "tsumo"));
  };

  function bubble(seat, text, cls) {
    const el = document.createElement("div");
    el.className = `bubble ${seat < 0 ? "pc" : "p" + posOf(seat)} ${cls || ""}`;
    el.textContent = text;
    bubbles.appendChild(el);
    setTimeout(() => el.remove(), 1200);
  }

  // ---------- 演出（仕様書 6.12章。本人が見本 tools/fx-sample で選んだ案。長さ・寸法は見本と同じ） ----------
  // 盤面は状態が変わるたびに作り直すので、一度きりの動きは、できごとを受けた時刻（fxT）からの経過で決め、描き直しても続きから動かす（dropOf と同じ考え）。
  // 局の始まり: 手牌は親から順に、席ごとに 70ms・1枚ごとに 24ms ずらして 250ms から 0.3秒で起き上がる。ドラ表示牌は手牌が出そろってから（952ms）めくる
  const RISE = { at: 250, seat: 70, tile: 24, dur: 300 }, RISE_END = 250 + 3 * 70 + 14 * 24 + 300, DORA_FLIP = 952, FLIP_MS = 330;
  const DORA_STEP = 140; // 局の始めのドラ表示牌が2枚以上のとき、2枚目から1枚ごとに遅らせてめくる長さ（Claude が置いた値）
  /** 中央の四角のドラ表示牌の置き場の数（伏せた牌を含めて5つ。カンで5枚を超えたらその数。style.css の .dora.n6・.n7 が牌を小さくし、8枚からは .many で2段にする）。 */
  const doraSlots = n => Math.max(5, n);
  const doraClass = n => `dora n${n}${n >= 8 ? " many" : ""}`;
  const DRAW_MS = 150, STICK_MS = 800, OYA_MS = 1750; // ツモ牌が入る・立直棒が溝へ（光るまで）・親の札が光る長さ
  const STICK_AFTER_BAND = 550; // 立直の帯が出てから棒が滑り始めるまで（見本の場面1の C）
  const fxT = new Map();
  /** できごとの時刻を覚える。later ミリ秒あとに始める動きは、その分だけ先の時刻にする */
  function fxMark(key, later) {
    const now = performance.now();
    if (fxT.size > 60) for (const [k, t] of fxT) if (now - t > 5000) fxT.delete(k);
    fxT.set(key, now + Math.max(0, later || 0));
  }
  const fxAge = key => (fxT.has(key) ? performance.now() - fxT.get(key) : Infinity);
  const faStyle = age => `--fa:${-Math.round(age)}ms`; // style.css の --fa（動きの遅れ）。経過が負ならまだ始まっていない
  /** 盤面の上の層（#bubbles）に足して、ms ミリ秒で消す（描き直しで消えない） */
  function fxLayer(html, ms) {
    bubbles.insertAdjacentHTML("beforeend", html);
    const el = bubbles.lastElementChild;
    setTimeout(() => el.remove(), ms);
  }
  const CALL_FX = { chi: "chi", pon: "pon", minkan: "kan", ankan: "kan", kakan: "kan" };
  /** 発声の色の札（ポン青・チー緑・カン紫・ロン赤・ツモ金。和了は 1.3倍） */
  function callFx(seat, text, kind, win) {
    fxLayer(`<div class="callfx p${posOf(seat)} cf-${kind} ${win ? "win" : ""}"><i class="bst"></i><i class="pl"></i><b>${text}</b></div>`, 1300);
  }
  /** 手牌の i 枚目の動き（局の始まりに起き上がる・ツモ牌が上から入る）。[足すクラス, 足す属性] */
  function handFx(seat, i, drawn) {
    const age = fxAge(`start:${pkt.round}`);
    if (age < RISE_END) return [" rise", `style="${faStyle(age - (RISE.at + ((seat - v.oya + 4) % 4) * RISE.seat + i * RISE.tile))}"`];
    const d = drawn ? fxAge(`draw:${pkt.round}:${seat}`) : Infinity;
    return d < DRAW_MS ? [" drawin", `style="${faStyle(d)}"`] : ["", ""];
  }
  // 位置の差から決める動き（切ったあとに手牌が横に滑る・鳴いた牌が河から副露へ滑る）は Web Animations で付け、描き直したら新しい牌に続きから付け直す。
  // fxQ は receive が積むその packet のできごと、liveAnims は動いている途中のもの {find: 牌を探す関数, frames, ms, easing, at: 始めた時刻}
  let fxQ = [], liveAnims = [];
  function addLive(find, frames, ms, easing) { liveAnims.push({ find, frames, ms, easing, at: performance.now() }); }
  function replayLive() {
    const now = performance.now();
    liveAnims = liveAnims.filter(a => now - a.at < a.ms);
    for (const a of liveAnims) {
      const el = a.find();
      if (!el) continue;
      el.animate(a.frames, { duration: a.ms, easing: a.easing, fill: "backwards" }).currentTime = now - a.at;
    }
  }
  /** 画面の上の移動量（px）を、el の向き（席ごとに回してある・縦持ちのスマホは body ごと回してある）での translate の量へ直す。el を少し動かして測る */
  function toLocal(el, dx, dy) {
    const r0 = el.getBoundingClientRect();
    el.style.translate = "100px 0px";
    const rx = el.getBoundingClientRect();
    el.style.translate = "0px 100px";
    const ry = el.getBoundingClientRect();
    el.style.translate = "";
    const a = (rx.left - r0.left) / 100, b = (rx.top - r0.top) / 100, c = (ry.left - r0.left) / 100, d = (ry.top - r0.top) / 100, det = a * d - b * c;
    return Math.abs(det) < 1e-6 ? null : [(d * dx - c * dy) / det, (-b * dx + a * dy) / det];
  }
  const midOf = el => { const r = el.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; };
  /** 描き直す前に、動かす元の位置を測る（自分の手牌の牌の位置・鳴かれる捨て牌の位置） */
  function fxBefore() {
    const b = { hand: null, src: new Map() };
    for (const q of fxQ) {
      if (q.t === "sort" && !b.hand) b.hand = new Map([...board.querySelectorAll(".pos0 .hand .tile[data-id]")].map(t => [t.dataset.id, t.offsetLeft]));
      if (q.t === "call" && q.from !== q.seat && q.prev) {
        // 前の盤面の、鳴かれた人の河の最後の牌が、鳴かれた牌のときだけ（同じ packet で切って鳴かれたときは、前の盤面にその牌が無い）
        const rv = q.prev.rivers[q.from], e = rv && rv[rv.length - 1], m = v.melds[q.seat][v.melds[q.seat].length - 1];
        const el = [...board.querySelectorAll(`.seat.pos${posOf(q.from)} .river .tile`)].pop();
        if (e && !e.called && m && e.id === m.called && el) b.src.set(q, midOf(el));
      }
    }
    return b;
  }
  /** 描き直したあとで、位置の差から動きを付ける（見本の場面7の B: 0.16秒・0.2秒） */
  function fxAfter(b) {
    const u = $("#table").offsetWidth / 100;
    for (const q of fxQ) {
      if (q.t === "sort" && b.hand) {
        for (const t of board.querySelectorAll(".pos0 .hand .tile[data-id]")) {
          const id = t.dataset.id, d = b.hand.has(id) ? b.hand.get(id) - t.offsetLeft : 0;
          if (Math.abs(d) < 0.5) continue;
          addLive(() => board.querySelector(`.pos0 .hand .tile[data-id="${id}"]`), [{ translate: `${d}px 0px` }, { translate: "0px 0px" }], 160, "cubic-bezier(.2,.8,.3,1)");
        }
      }
      if (q.t !== "call") continue;
      const pos = posOf(q.seat), melds = v.melds[q.seat];
      let idx = melds.length - 1;
      if (q.type === "kakan" && q.prev) idx = melds.findIndex((m, i) => m.type === "kakan" && q.prev.melds[q.seat][i] && q.prev.melds[q.seat][i].type !== "kakan");
      if (idx < 0) continue;
      const meldEl = () => { const ms = board.querySelector(`.seat.pos${pos} .melds`); return ms ? ms.children[idx] : null; };
      const inFrames = [{ translate: `${-7 * u}px 0px`, opacity: 0 }, { translate: "0px 0px", opacity: 1 }];
      const me = meldEl();
      if (!me) continue;
      if (q.type === "kakan") { addLive(() => { const m = meldEl(); return m && m.querySelector(".stack .tile"); }, inFrames, 200, "ease-out"); continue; }
      const others = q.type === "ankan" ? [...me.querySelectorAll(":scope > .tile")] : [...me.querySelectorAll(":scope > .tile:not(.side)")];
      others.forEach((_, k) => addLive(() => {
        const m = meldEl();
        return m && (q.type === "ankan" ? m.querySelectorAll(":scope > .tile") : m.querySelectorAll(":scope > .tile:not(.side)"))[k];
      }, inFrames, 200, "ease-out"));
      const side = me.querySelector(":scope > .tile.side"), src = b.src.get(q);
      if (!side) continue;
      if (!src) { addLive(() => { const m = meldEl(); return m && m.querySelector(":scope > .tile.side"); }, inFrames, 200, "ease-out"); continue; }
      const [tx, ty] = midOf(side), l = toLocal(side, src[0] - tx, src[1] - ty);
      if (l) addLive(() => { const m = meldEl(); return m && m.querySelector(":scope > .tile.side"); }, [{ translate: `${l[0]}px ${l[1]}px` }, { translate: "0px 0px" }], 200, "cubic-bezier(.3,.7,.3,1)");
    }
    fxQ = [];
  }

  function ryukyokuName(r) {
    if (r.reason === "exhaustive") return r.nagashi.length ? "流し満貫" : "流局";
    return { kyushu: "九種九牌", suufon: "四風連打", suukan: "四槓散了", suucha: "四家立直" }[r.reason];
  }
  const roundName = o => `${WIND[o.bakaze]}${o.kyoku + 1}局`;

  /**
   * 補助ボタンが卓の左に並ぶ置き方で、卓の左の空きがボタンの幅（ふつうの大きさで約 100px ＋ 卓との間 10px）より狭ければ、
   * body に aux-tight を付けて小さくする（style.css。仕様書 6章⑫）。卓は真ん中に置いてあるので、空き＝(body の幅 − 卓の幅) ÷ 2。
   * どちらも回転（縦持ちのスマホ）の影響を受けない clientWidth・offsetWidth で測る。
   */
  function fitAux() {
    const aux = $("#aux"), tbl = $("#table");
    if (!aux || !tbl) return;
    document.body.classList.remove("aux-tight");
    // 卓の左に右寄せで並べる置き方だけ align-items が stretch でない（左上・下の置き方は stretch。flex-end は Chrome が別の名前で返すことがあるので、stretch で見分ける。
    // right は位置を決めた部品だと auto でも px で返るので見ない）
    const leftSide = getComputedStyle(aux).alignItems !== "stretch";
    document.body.classList.toggle("aux-tight", leftSide && (document.body.clientWidth - tbl.offsetWidth) / 2 < 112);
  }
  window.addEventListener("resize", () => { fitAux(); placeMarkList(); fitHands(); });
  /** 結果の板の手牌が1段に収まらないとき（大きい画面の門前の手・副露の多い手）だけ、牌を縮めて1段にする。 */
  function fitHands() {
    for (const el of overlay.querySelectorAll(".res-hand")) {
      el.style.removeProperty("--fit");
      if (el.scrollWidth <= el.clientWidth) continue;
      let fit = 1;
      for (let i = 0; i < 4 && el.scrollWidth > el.clientWidth; i++) {
        fit = Math.floor(fit * el.clientWidth / el.scrollWidth * 995) / 1000;
        el.style.setProperty("--fit", fit);
      }
    }
  }

  /** 対局の画面を出して、packet を受け取れるようにする。send: 自分の行動の送り先。 */
  function openGame(send) {
    requestAnimationFrame(fitAux); // 画面を出したあとで測る
    session++;
    port = send;
    pkt = v = null;
    lastAsk = sentAsk = -1;
    shownRound = confirmedRound = resultRound = seenRound = -1;
    finalShown = false;
    uiMode = "normal"; choices = []; selected = null; setDiff(false);
    asst = callAsst = null; hoverId = hoverKind = focusWait = focusUke = null;
    stopEv();
    mlog = mh = null; mlogSaves = [];
    fxQ = []; liveAnims = [];
    resetAuto();
    mark.game = mark.last = null; mark.pending = false; mark.n = 0; mark.round = []; mark.listOpen = false; mark.checked = false; mark.saved.clear();
    fxStart.clear(); // 前の対局の同じ局・同じ席の和了から数えない
    $("#reviewModal").classList.add("hidden");
    $("#statsModal").classList.add("hidden"); // 参加者が戦績を見ている間に、部屋主が対局を始めたとき
    closeDrill(); // 参加者が何切る問題を解いている間に、部屋主が対局を始めたとき
    drawAux();
    bubbles.innerHTML = "";
    board.innerHTML = '<div class="felt"></div>';
    hideOverlay();
    $("#rigModal").classList.add("hidden");
    $("#assistModal").classList.add("hidden");
    $("#rigBtn").classList.toggle("hidden", mode === "guest");
    drawOpenBtn();
    $("#rigBadge").classList.add("hidden");
    $("#home").classList.add("hidden");
    $("#game").classList.remove("hidden");
    document.body.classList.add("in-game"); // スマホを縦に持っている間は、対局の画面だけを回して描く（style.css の body.in-game）
  }
  function closeGame() {
    session++;
    port = null;
    Sound.bgm(null);
    stopEv();
    hideOverlay();
    $("#rigModal").classList.add("hidden");
    $("#assistModal").classList.add("hidden");
    $("#openModal").classList.add("hidden"); // 手牌を開ける確かめの窓（開いたまま対局を閉じると、ホームに残って次の対局の設定を変えてしまう）
    $("#game").classList.add("hidden");
    $("#home").classList.remove("hidden");
    document.body.classList.remove("in-game");
  }
  /** packet が1つ届いた。 */
  function receive(p) {
    if (!port) return;
    const CALL = { chi: "チー", pon: "ポン", minkan: "カン", ankan: "カン", kakan: "カン" };
    const prev = v, prevAsk = pkt ? pkt.ask : null; // 1つ前の packet の view と問いの番号（立直後に進行役が代わりに切った番を、振り返りの一覧に入れるのに使う）
    pkt = p; v = p.view; ME = v.seat;
    // 局が変わった。つなぎ直しで局の始まりのできごとが飛んでも、補助ボタンと「迷った」の一覧を戻す（仕様書 6章⑫・6.11章）
    if (p.round !== seenRound) {
      seenRound = p.round;
      resetAuto();
      autoCheck(); // 前の局の結果を受け取らずに次の局へ進んだ（つなぎ直し）ときも、前の局の打牌を見てから空にする
      mark.pending = false; mark.last = null; mark.round = []; mark.listOpen = false; mark.checked = false; // 前の局の打牌には、もう印を付けない
      mlogSaves = [];
      drawAux();
    }
    if (p.retry) sentAsk = -1;
    if (p.undone !== null && p.undone !== undefined) { sentAsk = -1; undoneAsk = p.ask; fxStart.clear(); dropUndone(p.undone); } // 一手戻した（仕様書 6.15章）
    if (p.ask !== lastAsk || !v.options) { lastAsk = p.ask; uiMode = "normal"; selected = null; choices = []; }
    if (mortalOk) {
      if (!mlog || mlog.seat !== v.seat) mlog = new Mortal.Log(v.seat);
      if (p.retry && !p.events.length) mlog.breakOff(); // つなぎ直して途中のできごとが飛んだ（次の局から）
      if (p.undone !== null && p.undone !== undefined) {
        // 一手戻した: 取り消した答えの直前の記録へ戻す（写しが無ければ、この局は聞かない）
        const sv = mlogSaves.find(x => x.ask === p.undone);
        if (sv) mlog.load(sv.log); else mlog.breakOff();
        mlogSaves = mlogSaves.filter(x => x.ask < p.undone);
      }
      mlog.feed(p.events, v);
    }
    refreshAssist();
    let ended = false;
    for (const e of p.events) {
      if (e.t === "start") {
        // 局の名前の帯が滑り込み、手牌が起き上がる（仕様書 6.12章 6。handFx・centerHtml・seatHtml が start の時刻を見る）
        fxLayer(`<div class="roundband"><b>${roundName(e) + (e.honba ? ` ${e.honba}本場` : "")}</b></div>`, 1500);
        fxMark(`start:${p.round}`);
        Sound.se("start");
      } else if (e.t === "call") {
        callFx(e.seat, CALL[e.type], CALL_FX[e.type]);
        fxQ.push({ t: "call", seat: e.seat, type: e.type, from: e.from, prev });
        if (e.seat === ME) fxQ.push({ t: "sort" });
        Sound.se("call");
      } else if (e.t === "draw") fxMark(`draw:${p.round}:${e.seat}`);
      else if (e.t === "riichi") {
        // 棒は立直が通ったときに出す（いまのまま）。帯と同時に通ったとき（ロンできる人がいない）は、見本と同じく帯が出て 0.55秒後に滑らせる
        const band = fxT.get(`rband:${p.round}:${e.seat}`);
        fxMark(`stick:${p.round}:${e.seat}`, band === undefined ? 0 : band + STICK_AFTER_BAND - performance.now());
      }
      else if (e.t === "dora") fxMark(`dora:${p.round}:${e.id}`);
      else if (e.t === "discard") {
        Sound.se("discard");
        if (e.seat === ME) fxQ.push({ t: "sort" });
        // 立直後で選ぶことの無い番は、進行役が問いを出さずにツモ切りする（table.js の _auto）。その番も「自動で切り」として一覧に入れる（仕様書 6.11章）
        if (e.seat === ME && e.tsumogiri && prev && prev.seat === ME && prev.turn === ME && !prev.options && prev.drawn === e.id && prev.riichi[ME]) {
          const o = { kind: "turn", discards: [e.id], riichi: [], tsumo: false, ankan: [], kakan: [], kyushu: false };
          noteAnswer({ type: "discard", id: e.id }, true, Object.assign({}, prev, { options: o }), prevAsk);
        }
        if (e.riichi) { fxLayer(`<div class="rband p${posOf(e.seat)}"><b>リーチ</b></div>`, 1300); fxMark(`rband:${p.round}:${e.seat}`); Sound.se("riichi"); }
      } else if (e.t === "roundEnd" && v.result) {
        ended = true;
        if (v.result.type === "win") for (const w of v.result.wins) callFx(w.seat, w.tsumo ? "ツモ" : "ロン", w.tsumo ? "tsumo" : "ron", true);
        else bubble(-1, ryukyokuName(v.result), "round");
        Sound.se(v.result.type === "win" ? "win" : "ryukyoku");
      }
    }
    if (p.rvHands) fillOthers(p.rvHands);
    if (v.phase === "roundEnd" || v.phase === "gameEnd") autoCheck(); // 終局の板の「振り返り」より先に（showFinal は下）
    // BGM: 誰かの立直が通っている間はリーチの BGM（Claude の判断 2026-11-22）。局の結果の間はそのまま、終局で止める
    if (v.phase === "gameEnd") Sound.bgm(null);
    else if (v.phase !== "roundEnd") Sound.bgm(v.riichi.some(x => x) ? "riichi" : "normal");
    render();
    const atEnd = v.phase === "roundEnd";
    if (resultRound !== -1 && !(atEnd && p.round === resultRound)) { resultRound = -1; hideOverlay(); }
    if (atEnd && p.needNext) {
      if (confirmedRound === p.round) port({ t: "next" }); // 押したのに届いていなかった（通信が切れていた）
      else if (shownRound !== p.round) {
        shownRound = p.round;
        const my = session, round = p.round;
        setTimeout(() => { if (my === session && pkt.round === round && v.phase === "roundEnd") showResult(round); }, ended ? speed(1100) : 0);
      }
    }
    if (v.phase === "gameEnd" && !finalShown) { finalShown = true; Sound.se("end"); showFinal(); }
    autoAct();
  }

  // ---------- 盤面を描く ----------
  /**
   * くり返す動き（ドラの光など）を、作り直しても続きから動かす（style.css の --sync）。中身を作り直す直前に、その入れ物へ入れる。
   * 盤面のほか、マウスが乗るたびに描き直す振り返り・何切る問題の板も使う（入れないと、牌に触れ直すたびにドラの光が最初に戻ってちかちかする）。
   */
  function syncLoops(el) { el.style.setProperty("--sync", `${-Math.round(performance.now())}ms`); }
  function render() {
    if (!v || !v.hand) { board.innerHTML = '<div class="felt"></div>'; fxQ = []; return; }
    // マウスが乗っていた手牌が無くなっていたら（切った・鳴いた）、乗っていない扱いに戻す
    if (hoverId !== null && !v.hand.includes(hoverId) && v.drawn !== hoverId) hoverId = hoverKind = null;
    const dora = v.doraInd.map(t => MJ.doraOf(kindOf(t)));
    let h = '<div class="felt"></div>' + centerHtml();
    const come = comeNow();
    for (let pos = 0; pos < 4; pos++) h += seatHtml((ME + pos) % 4, pos, dora, come);
    h += `<div class="assist">${assistInner()}</div>` + callNoteHtml() + actionsHtml();
    syncLoops(board);
    const fxb = fxQ.length ? fxBefore() : null;
    board.innerHTML = h;
    if (fxb) fxAfter(fxb);
    replayLive();
    applySame();
    fitBand();
    $("#rigBadge").classList.toggle("hidden", !pkt.rigShown);
    drawMark();
    drawUndo();
  }
  /** 帯の札が行動のボタンの下に入るときだけ、帯の幅をボタンの左までにして折り返す。回して描く画面でも同じ値になる offset で測る。 */
  function fitBand() {
    const band = $("#board .assist"), act = $("#board .actions");
    if (!band) return;
    band.style.maxWidth = "";
    if (!act) return;
    const room = act.offsetLeft - band.offsetLeft, gap = act.offsetHeight * 0.15;
    if ([...band.children].some(c => c.offsetLeft + c.offsetWidth > room - gap)) band.style.maxWidth = `${Math.floor(room - gap)}px`;
  }
  function centerHtml() {
    const doraTiles = [], n = doraSlots(v.doraInd.length), first = v.doraStart || 1;
    for (let i = 0; i < n; i++) {
      if (i >= v.doraInd.length) { doraTiles.push(back()); continue; }
      // めくる（仕様書 6.12章: 局の始まりは手牌が出そろってから・カンドラはめくったとき）。始まる前は伏せた面を被せておく（style.css の .flip）
      // 局の始めの表示牌が2枚以上なら、左から DORA_STEP ずつ遅らせて順にめくる（仕様書 3章「ドラ表示牌の枚数」）
      const id = v.doraInd[i], age = i < first ? fxAge(`start:${pkt.round}`) - DORA_FLIP - i * DORA_STEP : fxAge(`dora:${pkt.round}:${id}`);
      doraTiles.push(age < FLIP_MS ? tile(id, "flip", `style="${faStyle(age)}"`) : tile(id));
    }
    return `<div class="center"><div class="core">
      <div class="round">${roundName(v)}</div>
      <div class="sub">${v.honba}本場　供託 ${v.kyotaku}</div>
      <div class="${doraClass(n)}">${doraTiles.join("")}</div>
      <div class="sub">残り ${v.liveLeft}</div>
    </div></div>`;
  }
  /** いま出す逆転条件（仕様書 6章⑲）。点差を出している間だけ。最後の局でないとき・「手の状態」が切の席では null（点差だけになる）。 */
  function comeNow() {
    if (!(showDiff && v && myAssist().hand)) return null;
    try { return Assist.comeback(v); } catch (e) { console.error(e); return null; } // アシストの計算でつまずいても、対局は止めない
  }
  /** 逆転条件の札（立直棒の溝の上）。come は comeNow() の結果。自分の側はツモ、ほかの席の側はその人からのロンで、1位で終わるのに要る和了の大きさ。 */
  function comeHtml(come, seat, pos) {
    if (!come) return "";
    const c = pos === 0 ? come.tsumo : come.ron[seat];
    return `<div class="come"><small>${pos === 0 ? "ツモ" : "ロン"}</small><b>${!c ? "届かない" : c.any ? "どれでも" : c.limit || c.points.toLocaleString("en-US")}</b></div>`;
  }
  const isDora = (id, dora) => dora.includes(kindOf(id)) || isRed(id);
  // 最後の捨て牌が落ちて着く動き（style.css の .drop）。新しい捨て牌を初めて描いた時刻を覚え、動いている間に描き直しても続きから動かす
  let dropKey = "", dropAt = 0;
  function dropOf(seat, len) {
    const key = `${v.bakaze}:${v.kyoku}:${v.honba}:${seat}:${len}`, now = performance.now();
    if (key !== dropKey) { dropKey = key; dropAt = now; }
    const t = now - dropAt;
    return t < 300 ? `style="--drop:${-Math.round(t)}ms"` : "";
  }
  // ロンの和了牌が放銃した人の河の最後にあるか（槍槓の牌は河に無い）
  function ronInRiver(w) {
    if (w.tsumo || w.from === null || w.from === undefined) return false;
    const rv = v.rivers[w.from], e = rv[rv.length - 1];
    return !!e && !e.called && e.id === w.tile;
  }
  function riverHtml(seat, dora) {
    const rv = v.rivers[seat], cells = [];
    let side = false;
    // 鳴き（ポン・チー・カン・ロン）を聞かれている間、その捨て牌を強調する（仕様書 6章⑭。槍槓の牌は河に無い）
    const o = asking() && v.options.kind === "call" && !v.options.chankan && v.options.from === seat ? v.options : null;
    // 局の結果の間、ロンされた牌に和了牌の演出をかける（ダブロンでも牌は1枚なので1つ）
    const ron = v.phase === "roundEnd" && v.result && v.result.type === "win" ? v.result.wins.find(w => w.from === seat && ronInRiver(w)) : null;
    const fx = settings.winFx;
    rv.forEach((e, i) => {
      if (e.riichi) side = true; // 宣言牌が鳴かれたら、次の牌を横にする
      if (e.called) return;
      const last = v.last && v.last.type === "discard" && v.last.seat === seat && i === rv.length - 1 && v.phase !== "roundEnd";
      const ask = !!o && e.id === o.tile && i === rv.length - 1;
      const win = !!ron && i === rv.length - 1;
      const drop = last ? dropOf(seat, rv.length) : "";
      cells.push(tile(e.id, (side ? "side " : "") + (last ? "last " : "") + (drop ? "drop " : "") + (ask ? "ask " : "") + (win ? `win ${fx} ` : "") + (e.tsumogiri ? "tg " : "") + (isDora(e.id, dora) ? "dora" : ""),
        win ? fxStyle(`${pkt.round}:r${seat}`) : drop, (ask ? '<i class="ask-mk"></i>' : "") + (win ? fxHtml(fx) : "")));
      side = false;
    });
    const rows = [cells.slice(0, 6), cells.slice(6, 12), cells.slice(12)];
    return `<div class="river">${rows.map(r => `<div class="row">${r.join("")}</div>`).join("")}</div>`;
  }
  /** 副露を描く。dc は牌に足すドラの光のクラス（id → " dora" | ""。本人の注文 2026-12-09「副露牌にもドラの光」）。結果の板は手牌と同じく光らせないので渡さない */
  function meldHtml(m, seat, cls, dc) {
    const d = dc || (() => "");
    if (m.type === "ankan") {
      const t = m.tiles.slice().sort((a, b) => (isRed(b) ? 1 : 0) - (isRed(a) ? 1 : 0));
      return `<div class="meld ${cls || ""}">${back()}${tile(t[0], d(t[0]))}${tile(t[1], d(t[1]))}${back()}</div>`;
    }
    const rel = (m.from - seat + 4) % 4; // 3 = 上家（左）・2 = 対面・1 = 下家（右）
    const own = m.tiles.filter(t => t !== m.called && t !== m.added);
    const calledHtml = m.type === "kakan"
      ? `<div class="stack">${tile(m.added, "side" + d(m.added))}${tile(m.called, "side" + d(m.called))}</div>` : tile(m.called, "side" + d(m.called));
    const parts = own.map(t => tile(t, d(t)));
    parts.splice(rel === 3 ? 0 : rel === 2 ? 1 : own.length, 0, calledHtml);
    return `<div class="meld ${cls || ""}">${parts.join("")}</div>`;
  }
  // 和了牌の演出（style.css の .wfx。本人の注文 2026-12-04「雀魂のように」）。牌の後ろの層（光・炎の本体）と前の層（輪・粒・稲妻）に分ける
  function fxHtml(kind) {
    const P = (n, f) => Array.from({ length: n }, (_, i) => f(i)).join("");
    if (kind === "sakura") return `<i class="wfx back sakura"><b class="glow"></b></i><i class="wfx front sakura"><b class="ring"></b>${P(14, i => `<b class="p" style="--a:${Math.round(i * 360 / 14 + (i % 3) * 7)}deg;--r:${(1.2 + (i * 7 % 5) * 0.2).toFixed(2)};--pd:${(i % 3) * 0.05}s"></b>`)}</i>`;
    if (kind === "flame") return `<i class="wfx back flame"><b class="glow"></b><b class="fl f1"></b><b class="fl f2"></b><b class="fl f3"></b></i><i class="wfx front flame">${P(10, i => `<b class="p" style="--x:calc(var(--tw) * ${((i * 37 % 11) / 10 - 0.5).toFixed(2)});--pd:${(-i * 0.11).toFixed(2)}s"></b>`)}</i>`;
    if (kind === "thunder") return `<i class="wfx back thunder"><b class="glow"></b></i><i class="wfx front thunder"><b class="flash"></b><b class="bolt"></b><b class="bolt b2"></b>${P(10, i => `<b class="p" style="--a:${i * 36 + 10}deg"></b>`)}</i>`;
    return `<i class="wfx back gold"><b class="rays"></b><b class="glow"></b></i><i class="wfx front gold"><b class="ring"></b><b class="ring r2"></b>${P(12, i => `<b class="p" style="--a:${i * 30 + (i % 2 ? 9 : 0)}deg;--r:${i % 2 ? 1.25 : 1.9}"></b>`)}</i>`;
  }
  // 卓の上の演出は、和了を初めて描いた時刻からの経過を --fxd に入れる（盤面を描き直しても最初に戻らない。dropOf と同じ考え）
  const fxStart = new Map();
  function fxStyle(key) {
    const now = performance.now();
    if (!fxStart.has(key)) { if (fxStart.size > 8) fxStart.clear(); fxStart.set(key, now); }
    return `style="--fxd:${-Math.round(now - fxStart.get(key))}ms"`;
  }
  function seatHtml(seat, pos, dora, come) {
    let hand;
    // 和了った人の手は、局の結果の間、卓の上で開けて和了牌に演出をかける。ツモの和了牌は手の右に離して置く。
    // ロンの和了牌は河に置いたまま、河の牌に演出をかける（riverHtml。本人の注文 2026-12-07）。槍槓の牌は河に無いので手の右に置く
    const won = v.phase === "roundEnd" && v.result && v.result.type === "win" ? v.result.wins.find(w => w.seat === seat) : null;
    if (won) {
      const fx = settings.winFx, cls = id => (isDora(id, dora) ? "dora" : "");
      hand = won.hand.map(id => tile(id, cls(id))).join("") +
        (ronInRiver(won) ? "" : tile(won.tile, `drawn win ${fx} ${cls(won.tile)}`, fxStyle(`${pkt.round}:${seat}`), fxHtml(fx)));
    } else if (pos === 0) {
      const o = canInput() && v.options.kind === "turn" ? v.options : null;
      const can = o ? new Set(uiMode === "riichi" ? o.riichi : uiMode === "choose" ? [] : o.discards) : null;
      const a = myAssist();
      const def = a.guard && asst && asst.defense ? asst.defense : null; // 現物・スジ・壁（立直者がいるときだけ）
      const top = a.cut && can && ev && ev.top ? ev.top : null; // 期待値がいちばん高い牌（同じ値は全部）
      const isTop = id => !!top && can.has(id) && top.has(Assist.evKey(kindOf(id), isRed(id)));
      const hints = can ? hintTiles() : new Map(); // Mortal のおすすめ {id → 順位}
      const cls = id => {
        const d = a.cut && can && can.has(id) && asst && asst.discards ? asst.discards.get(id) : null; // 切れる牌にだけ、進む印を付ける
        return [
          // 万能牌はいつも切れないので暗くしない。ただし立直を選んでいる間と立直後は、ほかの牌と同じく暗くする（本人の注文 2026-12-10）
          can ? (can.has(id) ? "can" : MJ.isWild(id) && uiMode !== "riichi" && !v.riichi[seat] ? "" : "dim") : "",
          selected === id ? "sel" : "",
          isDora(id, dora) ? "dora" : "",
          d && d.mark ? "keep" : "", d && d.best ? "best" : "",
          isTop(id) ? "evtop" : "",
        ].join(" ");
      };
      const marks = id => {
        const lv = def ? def[kindOf(id)] : 0;
        const r = hints.get(id);
        return (lv ? `<i class="def ${DEF_CLS[lv]}">${DEF_LABEL[lv]}</i>` : "") + (isTop(id) ? '<i class="ev-mk"></i>' : "") +
          (r ? `<i class="m-mk r${r}">${r}</i>` : "");
      };
      const one = (id, i, drawn) => { const [fc, fs] = handFx(seat, i, drawn); return tile(id, (drawn ? "drawn " : "") + cls(id) + fc, `data-id="${id}" ${fs}`, marks(id)); };
      hand = v.hand.map((id, i) => one(id, i, false)).join("");
      if (v.drawn !== null) hand += one(v.drawn, v.hand.length, true);
    } else if (pkt.open && pkt.open[seat]) { // 手牌を開けている（仕様書 6.7章）
      const o = pkt.open[seat];
      const one = (id, i, drawn) => { const [fc, fs] = handFx(seat, i, drawn); return tile(id, (drawn ? "drawn " : "") + (isDora(id, dora) ? "dora" : "") + fc, fs); };
      hand = o.hand.map((id, i) => one(id, i, false)).join("") + (o.drawn !== null ? one(o.drawn, o.hand.length, true) : "");
    } else {
      const n = v.handCounts[seat];
      const hasDraw = v.turn === seat && v.hasDrawn && n % 3 === 2;
      const one = (i, drawn) => { const [fc, fs] = handFx(seat, i, drawn); return back((drawn ? "drawn" : "") + fc, fs); };
      hand = Array.from({ length: n - (hasDraw ? 1 : 0) }, (_, i) => one(i, false)).join("") + (hasDraw ? one(n - 1, true) : "");
    }
    const wind = WIND[(seat - v.oya + 4) % 4];
    const turn = v.phase === "turn" && v.turn === seat;
    // 点差の表示中は、他家の札に「その人の点数 − 自分の点数」を出す
    const d = v.scores[seat] - v.scores[ME];
    const score = showDiff && pos !== 0
      ? `<span class="score diff ${d > 0 ? "plus" : d < 0 ? "minus" : ""}">${d > 0 ? "+" + d : d < 0 ? d : "±0"}</span>`
      : `<span class="score">${v.scores[seat]}</span>`;
    // 局の始まりに親の札が光る・立直が通ったら棒が溝へ滑って置かれ、着いたとき溝が光る（仕様書 6.12章 6・1）
    const sa = fxAge(`start:${pkt.round}`), oyaFx = seat === v.oya && sa < OYA_MS ? ` oyafx" style="${faStyle(sa)}` : "";
    const ka = fxAge(`stick:${pkt.round}:${seat}`);
    const stick = !v.riichi[seat] ? "" : ka < STICK_MS ? `<div class="stick fly" style="${faStyle(ka)}"></div><i class="slotflash" style="${faStyle(ka)}"></i>` : '<div class="stick"></div>';
    return `<div class="seat pos${pos}">
      ${riverHtml(seat, dora)}
      <div class="plate ${seat === v.oya ? "oya" : ""} ${turn ? "turn" : ""}${oyaFx}"><span class="wind">${wind}</span>${score}</div>
      <div class="stick-slot"></div>${stick}${comeHtml(come, seat, pos)}
      <div class="hand">${hand}</div>
      <div class="melds">${v.melds[seat].map(m => meldHtml(m, seat, "", id => (isDora(id, dora) ? " dora" : ""))).join("")}</div>
      ${pos !== 0 && mode !== "solo" ? `<div class="pname"><span>${esc(v.names[seat])}</span></div>` : ""}
    </div>`;
  }

  // ---------- アシストの表示（手牌の上の帯・鳴きの前の知らせ） ----------
  function refreshAssist() {
    asst = callAsst = null;
    riichiMemo.clear();
    ukeMemo.clear();
    const a = myAssist();
    if (v) requestHint(); // 振り返りに残すため、アシストが全部切でも聞く
    if (!v || !(a.cut || a.hand || a.guard)) return stopEv(); // 全部切なら計算中の期待値も止める（仕様書 6章「切にすると計算もしない」）
    // アシストの計算でつまずいても、対局は止めない（表示だけを出さない）
    try { asst = Assist.analyze(v); if (a.guard) callAsst = Assist.callInfo(v); } catch (e) { console.error(e); asst = callAsst = null; }
    requestEv();
  }

  // ---------- Mortal の打牌のヒント（切る牌のヒントのまとまり。箱につながるときだけ） ----------
  // 切る牌のヒントが切の席でも、自分が切る番・鳴きの問いには聞いておく（振り返りに残すため。画面には出さない。仕様書 6.11章）
  function requestHint() {
    if (!(mortalOk && mlog && canInput())) { mh = null; return; } // 切の席でも、切る番・鳴きの問いには聞く（振り返りに残すため）
    if (mh && mh.ask === pkt.ask && mh.session === session) return;
    const my = mh = { ask: pkt.ask, session, done: false, data: null };
    Mortal.hint(mortalCl, mlog, v).then(d => { my.data = d; }).catch(e => console.warn("Mortal:", e.message)).finally(() => {
      my.done = true;
      if (mh === my && port && v && v.hand) render();
    });
  }
  /** いまの問いのヒント（届いていなければ null）。 */
  const hintNow = () => (mh && mh.done && mh.data && mh.ask === pkt.ask && mh.session === session && canInput() ? mh.data : null);
  /** 画面に出すヒント（切る牌のヒントが切なら出さない）。 */
  const hintShown = () => (myAssist().cut ? hintNow() : null);
  /**
   * ヒントの印を付ける牌 {id → 順位}。切る牌の評価の高い順に上から3つへ 1〜3（本人決定 2026-11-25。仕様書 6.10章）。
   * 立直の牌を選んでいる間は、Mortal が立直で切るとした牌だけに 1。
   */
  function hintTiles() {
    const d = hintShown();
    const out = new Map();
    if (!d || d.kind !== "turn") return out;
    if (uiMode === "riichi") { if (d.riichi !== null) out.set(d.riichi, 1); return out; }
    d.discards.slice(0, 3).forEach((x, i) => out.set(x.id, i + 1));
    return out;
  }

  // ---------- 期待値（裏の Worker で計算する。仕様書 6章⑬） ----------
  /** いまの問いの期待値を頼む（同じ問いで頼み済みなら何もしない）。切る牌のヒントが切・切る番でない・手が遠いときは出さない。 */
  function requestEv() {
    // 鳴きの問い（仕様書 6章⑱）は、見送りを自動で答える問い（asking() が false）では計算しない
    const callAsk = myAssist().cut && v.options && v.options.kind === "call" && asking();
    if (!(callAsk || (myAssist().cut && asst && asst.turn && canInput() && v.options.kind === "turn" && asst.shanten <= EV_MAX_SHANTEN))) return stopEv();
    if (ev && ev.ask === pkt.ask && ev.session === session) return;
    ev = null;
    let inp = null, call = null;
    if (callAsk) {
      let x = null;
      try { x = Assist.callEvInputs(v); } catch (e) { console.error(e); }
      // 遠い手は計算しない（鳴かない手が遠ければ比べない。鳴き方ごとに、鳴いたあとの手が遠ければその鳴き方を外す）
      const calls = x && x.pass.shanten <= EV_MAX_SHANTEN ? x.calls.filter(c => c.shanten <= EV_MAX_SHANTEN) : [];
      if (!calls.length) return;
      call = { pass: x.pass, calls };
      inp = { jobs: [x.pass].concat(calls) };
    } else {
      try { inp = Assist.evInput(v); } catch (e) { console.error(e); }
    }
    if (!inp || typeof Worker === "undefined") return;
    // 前の計算が終わっていなければ止める（Worker は計算の途中で別の頼みを受けられないので、作り直す）
    if (evWorker && evBusy) { evWorker.terminate(); evWorker = null; }
    if (!evWorker) {
      try { evWorker = new Worker("js/ev-worker.js"); } catch (e) { return; }
      evWorker.onmessage = e => evDone(e.data);
      evWorker.onerror = () => { evBusy = false; evWorker = null; evDone(null); };
    }
    ev = { id: ++evSeq, ask: pkt.ask, session, done: false, map: null, top: null, call, rows: null };
    evBusy = true;
    evWorker.postMessage(call ? { id: ev.id, jobs: inp.jobs } : { id: ev.id, input: inp.input, exclude: inp.exclude });
  }
  /** 期待値を出さない（切る牌のヒントを切にした・切る番が終わった・対局を閉じた）。計算中なら Worker ごと止める（仕様書 6章⑬「切にすると計算もしない」）。 */
  function stopEv() {
    ev = null;
    if (evWorker && evBusy) { evWorker.terminate(); evWorker = null; evBusy = false; }
  }
  /** Worker から結果が届いた（d が null なら計算に失敗した）。 */
  function evDone(d) {
    if (d) evBusy = false;
    if (!ev || ev.done || (d && d.id !== ev.id)) return;
    ev.done = true;
    if (ev.call) {
      if (d && d.ok) ev.rows = callEvRows(ev.call, d.results);
    } else if (d && d.ok && !d.tooMany) {
      ev.map = new Map();
      for (const c of d.candidates) if (c.ev !== null) ev.map.set(Assist.evKey(c.index, c.red), c);
      const best = Math.max(0, ...[...ev.map.values()].map(c => c.ev));
      if (best > 0) ev.top = new Set([...ev.map].filter(([, c]) => c.ev >= best - 1e-6).map(([k]) => k));
    }
    if (port && v && v.hand) render();
  }
  /**
   * 鳴く・鳴かないの比較（仕様書 6章⑱）の行 [{type: "pass"|"pon"|"chi", win, ev, top}]。results は Worker の答え（pass、calls の順）。
   * 鳴かないは聞かれている牌を切る候補の値、鳴くは鳴き方と切る牌のうち期待値がいちばん高いもの（同じ種類の鳴き方は1行にまとめる）。
   * 計算を打ち切った（tooMany）鳴き方は行に入れない。鳴かないを計算できなければ比べられないので null。期待値のいちばん高い行（同じ値は全部）が top。
   */
  function callEvRows(call, results) {
    const pass = results[0] && !results[0].tooMany && results[0].candidates.find(c => Assist.evKey(c.index, c.red) === call.pass.key);
    if (!pass || pass.ev === null) return null;
    const rows = [{ type: "pass", win: pass.win, ev: pass.ev }];
    call.calls.forEach((c, i) => {
      const r = results[i + 1];
      if (!r || r.tooMany) return;
      for (const x of r.candidates) {
        if (x.ev === null) continue;
        const row = rows.find(y => y.type === c.type);
        if (!row) rows.push({ type: c.type, win: x.win, ev: x.ev });
        else if (x.ev > row.ev) Object.assign(row, { win: x.win, ev: x.ev });
      }
    });
    if (rows.length < 2) return null;
    const best = Math.max(...rows.map(r => Math.round(r.ev)));
    for (const r of rows) r.top = Math.round(r.ev) === best;
    return rows;
  }
  /** 鳴きの知らせの欄に出す、鳴く・鳴かないの比較（仕様書 6章⑱）。切る牌のヒントが切・比べられない問いなら空。 */
  function callEvHtml() {
    if (!myAssist().cut || !ev || !ev.call || ev.ask !== pkt.ask) return "";
    if (!ev.done) return '<div class="call-ev"><span class="a-ev wait">期待値 計算中</span></div>';
    if (!ev.rows) return "";
    const name = { pass: "鳴かない", pon: "ポン", chi: "チー" };
    return `<div class="call-ev">${ev.rows.map(r => `<span class="a-ev ${r.top ? "top" : ""}"><span class="a-lab">${name[r.type]}</span>` +
      `和了率 <b>${(r.win * 100).toFixed(1)}</b>%　期待値 <b>${Math.round(r.ev)}</b>点</span>`).join("")}</div>`;
  }
  /** 帯に出す、触れている切る牌 d の期待値。 */
  function evHtml(d) {
    if (!ev || ev.ask !== pkt.ask) return "";
    if (!ev.done) return '<span class="a-ev wait">期待値 計算中</span>';
    const key = Assist.evKey(d.k, d.red), c = ev.map && ev.map.get(key);
    if (!c) return "";
    const top = ev.top && ev.top.has(key);
    return `<span class="a-ev ${top ? "top" : ""}">${c.choice === "riichi" ? '<span class="a-rc">リーチ</span>' : ""}` +
      `和了率 <b>${(c.win * 100).toFixed(1)}</b>%　期待値 <b>${Math.round(c.ev)}</b>点</span>`;
  }
  /** 自分の席の入・切が変わった（部屋主が切り替えた・参加者に届いた）。 */
  function assistChanged() {
    if (!myAssist().aux) auto.win = auto.tsumogiri = auto.noCall = false; // 見えないボタンで自動に答え続けない
    refreshAssist();
    drawAux();
    armDiff();
    if (port && v) render();
  }
  /**
   * いま触れている「切る牌」の計算結果。触れていない・切れない牌なら null。
   * 切る牌のヒントが切なら、手の状態が入のときに、切ると聴牌になる牌（立直の牌を選んでいる間は立直で切れる牌）だけ（仕様書 6章 A2）。
   */
  function focusDiscard() {
    const a = myAssist();
    if (!(a.cut || a.hand) || !asst || !asst.discards || !canInput()) return null;
    const o = v.options;
    if (o.kind !== "turn" || uiMode === "choose") return null;
    const id = hoverId !== null ? hoverId : selected;
    if (id === null || !(uiMode === "riichi" ? o.riichi : o.discards).includes(id)) return null;
    const d = asst.discards.get(id);
    if (!d) return null;
    // 切る牌のヒントが切のふだんの番は、切ると聴牌になる牌だけ（ほかの牌はいつもの帯のまま。本人決定 2026-12-02）
    if (uiMode !== "riichi") return !a.cut && !d.tenpai ? null : { d, id, tenpai: d.tenpai };
    if (!riichiMemo.has(id)) riichiMemo.set(id, Assist.tenpaiAfter(v, id, true)); // 立直の役と点数を入れて出す
    return { d, id, tenpai: riichiMemo.get(id) };
  }
  const kindTile = k => tileBy(k, false);
  function yakuPills(res) {
    return res.yaku.filter(y => y[1] > 0).map(y => {
      const info = Assist.yakuInfo(y[0]);
      const count = y[0] === "ドラ" || y[0] === "赤ドラ" || y[0] === "裏ドラ" ? y[1] : "";
      return `<span class="a-yaku sure" title="${info ? esc(info[1]) : ""}">${esc(info ? info[0] : y[0])}${count}</span>`;
    }).join("");
  }
  /** 待ち牌（残り枚数・ロンの点数）と、選んでいる待ち牌の役・ツモの点数。 */
  function waitsHtml(t) {
    if (!t.waits.some(w => w.k === focusWait)) focusWait = t.waits[0].k;
    const chips = t.waits.map(w => {
      const tag = w.ron ? w.ron.points : w.tsumo ? "ツモのみ" : "役なし";
      const cls = (w.k === focusWait ? "on " : "") + (w.ron ? "" : w.tsumo ? "weak" : "bad");
      return `<span class="a-wait ${cls}" data-wait="${w.k}">${kindTile(w.k)}<i>${w.left}</i><b>${tag}</b></span>`;
    }).join("");
    const w = t.waits.find(x => x.k === focusWait), res = w.ron || w.tsumo;
    const warn = t.noYaku ? '<span class="a-pill bad">役なし</span>' : t.noRon ? '<span class="a-pill bad">ロンは役なし</span>' : "";
    const detail = res ? `<span class="a-detail">${yakuPills(res)}${w.tsumo ? `<span class="a-pt">ツモ <b>${w.tsumo.points}</b></span>` : ""}</span>` : "";
    return `<span class="a-detail"><span class="a-lab">待ち</span>${chips}</span>${warn}${detail}`;
  }
  function assistInner() {
    if (v.phase === "roundEnd" || v.phase === "gameEnd") return "";
    const a = myAssist();
    let h = "";
    if (asst && a.hand) h += `<span class="a-badge ${asst.shanten <= 0 ? "tenpai" : ""}">${asst.shanten <= 0 ? "テンパイ" : asst.shanten + "シャンテン"}</span>`;
    if (v.furiten && v.waits.length) h += '<span class="a-pill bad">フリテン</span>';
    if (!asst) return h;
    // 押し引きの目安（仕様書 6章 A7）。立直を受けているときだけ。「守りと鳴き」が入の席
    const pp = a.guard ? asst.pushPull : null;
    if (pp) {
      const word = { push: "押し", watch: "様子見", fold: "降り" }[pp.verdict];
      h += `<span class="a-pill pp pp-${pp.verdict}" title="立直を受けているときの目安です。自分のシャンテン数だけで決めています">${word}${pp.verdict === "fold" ? ` <i>現物${pp.safe}枚</i>` : ""}</span>`;
    }
    const f = focusDiscard();
    if (f) {
      // 切る牌に触れている間: 切ったあとの待ち、または引けば進む牌。
      // 進む牌・シャンテン戻し・期待値は「切る牌のヒント」、切ると聴牌になる牌の待ち・役・点数は「手の状態」（仕様書 6章 A2）
      if (a.cut && f.d.shanten > asst.shanten) h += '<span class="a-pill bad">シャンテン戻し</span>';
      if (a.cut) h += evHtml(f.d);
      if (f.tenpai && a.hand) return h + (f.tenpai.furiten ? '<span class="a-pill bad">フリテンになる</span>' : "") + waitsHtml(f.tenpai);
      if (!a.cut) return h;
      // 進む牌が多いとき（UKE_TILES_MAX 枚を超える）は、牌を並べず枚数だけ（本人決定 2026-11-20）
      // 切ると聴牌になる牌では、和了牌は残り0枚でも出す（仕様書 6章 A2「和了牌と残り枚数」）
      const uke = f.d.total > UKE_TILES_MAX ? [] : f.d.uke.filter(u => u.left > 0 || f.tenpai);
      // テンパイからのシャンテン戻し（仕様書 6章 A2。本人決定 2026-12-18）: 進む牌に触れる・押すと、その牌を引いて聴牌に戻ったときの待ちを出す
      const back = asst.shanten === 0 && f.d.shanten === 1;
      if (focusUkeId !== f.id) { focusUkeId = f.id; focusUke = null; }
      if (!back || !uke.some(u => u.k === focusUke)) focusUke = null;
      const chip = u => back
        ? `<span class="a-uke pick ${u.k === focusUke ? "on" : ""}" data-uke="${u.k}">${kindTile(u.k)}<i>${u.left}</i></span>`
        : `<span class="a-uke">${kindTile(u.k)}<i>${u.left}</i></span>`;
      h += `<span class="a-lab">進む牌</span>${uke.map(chip).join("")}<span class="a-sum">${f.d.total}枚</span>`;
      if (focusUke === null) return h;
      const key = `${f.id}:${focusUke}`;
      if (!ukeMemo.has(key)) ukeMemo.set(key, Assist.tenpaiByDraw(v, f.id, focusUke));
      const t = ukeMemo.get(key);
      if (!t) return h;
      return h + `<span class="a-lab a-via">${kindTile(focusUke)}を引いて${kindTile(t.cut)}を切ると</span>` +
        (t.furiten ? '<span class="a-pill bad">フリテン</span>' : "") + waitsHtml(t);
    }
    if (!a.hand) return h;
    if (asst.now) return h + waitsHtml(asst.now);
    if (asst.chances.length) {
      h += `<span class="a-lab">狙える役</span>` + asst.chances.map(c => {
        const info = Assist.yakuInfo(c.yaku);
        return `<span class="a-yaku ${c.sure ? "sure" : ""}" title="${info ? esc(info[1]) : ""}">${esc(c.label)}</span>`;
      }).join("");
    }
    return h;
  }
  /** 帯の中身だけを描き直す（マウスを動かすたびに盤面全体を作り直さない）。 */
  function updateAssist() {
    const el = board.querySelector(".assist");
    if (el && v && v.hand) { el.innerHTML = assistInner(); fitBand(); }
  }
  /** 触れている牌と同じ種類の牌（河・副露・ドラ表示牌・手牌）を光らせる。 */
  function applySame() {
    for (const el of board.querySelectorAll(".tile.same")) el.classList.remove("same");
    const k = hoverKind !== null ? hoverKind : selected !== null ? kindOf(selected) : null;
    if (k === null) return;
    for (const el of board.querySelectorAll(`.seat .tile[data-k="${k}"], .center .tile[data-k="${k}"]`)) el.classList.add("same");
  }
  /** 鳴きの前の知らせ（立直できなくなる・役が無くなる・鳴いたあと狙える役＝守りと鳴き。鳴く・鳴かないの期待値＝切る牌のヒント）。 */
  function callNoteHtml() {
    if (!asking() || v.options.kind !== "call") return "";
    const evRow = callEvHtml();
    if (!callAsst) return evRow ? `<div class="call-note">${evRow}</div>` : "";
    const lines = [];
    if (callAsst.loseRiichi) lines.push(["soft", "鳴くとリーチできなくなります"]);
    const types = [["ポン", callAsst.pon], ["チー", callAsst.chi], ["カン", callAsst.kan ? [callAsst.kan] : []]].filter(x => x[1].length);
    const bad = types.filter(x => x[1].every(c => c.noYaku));
    if (bad.length) {
      const exact = bad.every(x => x[1].every(c => c.exact));
      const who = bad.length === types.length ? "鳴く" : bad.map(x => x[0] + "する").join("・");
      lines.push(["", `${who}と役がなくな${exact ? "ります" : "りそうです"}`]);
    }
    // 鳴いたあと狙える役（仕様書 6章⑮）: 鳴きの種類ごとに1行。札の見た目は帯の「狙える役」と同じ（実線＝どう和了っても付く）
    const rows = types.map(([name, list]) => {
      const ys = Assist.callYaku(list);
      return ys.length ? `<div class="call-yaku"><span class="a-lab">${name}して狙える役</span>${ys.map(y => {
        const info = Assist.yakuInfo(y.yaku);
        return `<span class="a-yaku ${y.sure ? "sure" : ""}" title="${info ? esc(info[1]) : ""}">${esc(y.label)}</span>`;
      }).join("")}</div>` : "";
    }).join("");
    return lines.length || rows || evRow ? `<div class="call-note">${lines.map(l => `<span class="${l[0]}">${l[1]}</span>`).join("")}${rows}${evRow}</div>` : "";
  }

  function actionsHtml() {
    if (!asking()) return "";
    const o = v.options;
    const b = [];
    const hd = hintShown(); // Mortal のおすすめの行動のボタンに「AI」の印
    const aiAct = !hd ? null : hd.kind === "call" ? { ron: "ron", pon: "pon", chi: "chi", kan: "minkan", pass: "pass" }[hd.best] : hd.best === "reach" ? "riichi" : hd.best === "hora" ? "tsumo" : null;
    const btn = (act, label, cls) => b.push(`<button type="button" class="abtn ${cls}${act === aiAct && uiMode === "normal" ? " ai" : ""}" data-act="${act}">${label}</button>`);
    const adv = list => (callAsst && list.some(c => c.advances) ? " adv" : ""); // 鳴くと手が進む印
    if (uiMode === "choose") {
      // 鳴くと進む印は、描くたびにいまの計算（callAsst。守りと鳴きが切なら null）から決める（選んでいる途中で切り替えられてもすぐ効く）
      const advOf = c => !!(c.call && callAsst && callAsst[c.call[0]][c.call[1]] && callAsst[c.call[0]][c.call[1]].advances);
      choices.forEach((c, i) => b.push(`<button type="button" class="abtn choice${advOf(c) ? " adv" : ""}" data-act="choose" data-i="${i}">${c.tiles.map(t => tile(t)).join("")}</button>`));
      btn("cancel", "戻る", "");
    } else if (uiMode === "riichi") {
      btn("cancel", "戻る", "");
    } else if (o.kind === "turn") {
      if (o.tsumo) btn("tsumo", "ツモ", "win");
      if (o.riichi.length) btn("riichi", "リーチ", "riichi");
      if (o.ankan.length || o.kakan.length) btn("kan", "カン", "call");
      if (o.kyushu) btn("kyushu", "九種九牌", "call");
    } else {
      if (o.ron) btn("ron", "ロン", "win");
      if (o.pon.length) btn("pon", "ポン", "call" + (callAsst ? adv(callAsst.pon) : ""));
      if (o.chi.length) btn("chi", "チー", "call" + (callAsst ? adv(callAsst.chi) : ""));
      if (o.kan) btn("minkan", "カン", "call" + (callAsst && callAsst.kan ? adv([callAsst.kan]) : ""));
      btn("pass", "スキップ", "");
    }
    return b.length ? `<div class="actions">${b.join("")}</div>` : "";
  }

  // ---------- 補助ボタン（自動和了・ツモ切り・鳴かない）と、立直後の自動ツモ切り ----------
  // 「迷った」（仕様書 6.11章）は補助ボタンの並びの先頭に、補助ボタンのまとまりが切の席にも出す
  function drawAux() {
    const ax = myAssist().aux;
    for (const b of document.querySelectorAll("#aux [data-auto]")) { b.classList.toggle("hidden", !ax); b.classList.toggle("on", auto[b.dataset.auto]); }
    drawMark();
  }

  // ---------- 「迷った」の印（仕様書 6.11章） ----------
  // 切る番と鳴きの問い（ポン・チー・カン・ロン）のどちらでも、答える前に押せば答えた場面に付く（仕様書 6.11章「鳴きの判断の振り返り」）
  // 直前の場面に印が付いたら、ボタンは未選択の見た目に戻し（付いたことは右上の小さな印 .done）、他家の番に押すと次の自分の判断への予約（mark.pending）に
  // なる（本人決定 2026-11-27。前は押すと直前の印が外れ、他家の番に次の判断へ付けようとすると「付いている」に見えた）。直前の印を外すのは局の結果の板と振り返り
  const myTurn = () => asking() && (v.options.kind === "turn" || v.options.kind === "call");
  const lastMarked = () => !!(mark.last && mark.last.marked);
  /** 押すと何が起きるか（"pending" 予約の付け外し・"last" 直前の場面の付け外し・null 押せない）と、ボタンを点けるか・直前に付いた印を出すか。 */
  function markState() {
    const playing = !!v && v.phase !== "roundEnd" && v.phase !== "gameEnd";
    if (myTurn() || (playing && (!mark.last || mark.last.marked))) return { act: "pending", on: mark.pending, done: !myTurn() && lastMarked() };
    if (mark.last) return { act: "last", on: lastMarked(), done: false };
    return { act: null, on: false, done: false };
  }
  function drawMark() {
    const st = markState(), b = $("#markBtn");
    b.disabled = !st.act;
    b.classList.toggle("on", !!st.act && st.on);
    b.classList.toggle("done", st.done);
    for (const r of document.querySelectorAll("#overlay [data-mark]")) r.classList.toggle("on", lastMarked());
    drawMarkList();
  }
  // 「…」の一覧（本人決定 2026-11-27。3案から本人が選んだ）: この局の自分の判断（打牌・鳴きの問いへの答え）を新しい順に並べ、押すとその場面に印を付ける・外す
  const CALL_ANS = { pass: "見送り", ron: "ロン", pon: "ポン", chi: "チー", minkan: "カン" };
  function drawMarkList() {
    const lb = $("#markListBtn"), box = $("#markList");
    lb.disabled = !mark.round.length;
    if (!mark.round.length) mark.listOpen = false;
    lb.classList.toggle("on", mark.listOpen);
    box.classList.toggle("hidden", !mark.listOpen);
    if (!mark.listOpen) return;
    let turn = 0;
    const rows = mark.round.map((e, i) => {
      const sc = e.scene;
      let what;
      if (sc.kind === "call") what = `<span class="ml-k">鳴き</span>${tile(sc.view.options.tile)}<span>${CALL_ANS[sc.act.type] || ""}</span>`;
      else what = `<span class="ml-k">${++turn}打目</span>${tile(sc.cut)}<span>${sc.riichi ? "リーチ" : e.auto ? "自動で切り" : "切り"}</span>`;
      return `<button type="button" class="ml-row ${e.marked ? "on" : ""}" data-ml="${i}">${what}<i class="ml-mk">迷った</i></button>`;
    }).reverse();
    const list = box.querySelector(".ml-list"), top = list ? list.scrollTop : 0;
    box.innerHTML = `<div class="ml-head">この局の判断<button type="button" class="ml-x" data-ml-close>×</button></div><div class="ml-list">${rows.join("")}</div>`;
    placeMarkList();
    box.querySelector(".ml-list").scrollTop = top; // 描き直しても見ていた位置のまま
  }
  /**
   * 「…」の一覧を画面の中に置く。補助ボタンの上か下に広いほうの空きがあればそこ、狭ければ（低い画面）ボタンの右に画面の高さいっぱいで出す。
   * 縦に持ったスマホは body を回して描くので、回転の影響を受けない offset・client の値で測る。
   */
  function placeMarkList() {
    const box = $("#markList"), aux = $("#aux"), list = box.querySelector(".ml-list");
    if (!mark.listOpen || !list) return;
    const W = document.body.clientWidth, H = document.body.clientHeight, M = 8, base = box.offsetParent === aux ? aux : box.offsetParent;
    const up = aux.offsetTop - M * 2, down = H - aux.offsetTop - aux.offsetHeight - M * 2, need = 220;
    const side = Math.max(up, down) < need, room = side ? H - M * 2 : Math.max(up, down);
    list.style.maxHeight = `${Math.max(60, Math.min(330, room - (box.offsetHeight - list.offsetHeight)))}px`;
    const h = box.offsetHeight, w = box.offsetWidth;
    const x = side ? aux.offsetLeft + aux.offsetWidth + M : Math.max(M, aux.offsetLeft + aux.offsetWidth - w);
    const y = side ? Math.max(M, Math.min(aux.offsetTop, H - M - h)) : up >= down ? aux.offsetTop - M - h : aux.offsetTop + aux.offsetHeight + M;
    const ox = base === aux ? aux.offsetLeft : 0, oy = base === aux ? aux.offsetTop : 0;
    box.style.left = `${Math.min(x, W - M - w) - ox}px`;
    box.style.top = `${y - oy}px`;
  }
  /** 直前に切った場面に印を付ける（外す）。 */
  const setMarked = on => setEntry(mark.last, on);
  /** 場面を記録中の対局に入れる（対局が無ければ作る）。入っていれば何もしない。入れられなければ（SCENES_MAX）false。 */
  function addScene(sc) {
    if (!mark.game) mark.game = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), at: Date.now(), seat: ME, names: v.names.slice(), length: v.length, scenes: [] };
    if (mark.game.scenes.includes(sc)) return true;
    if (mark.game.scenes.length >= Review.SCENES_MAX) return false;
    mark.game.scenes.push(sc);
    mark.saved.delete(sc.n);
    mark.game.scenes.sort((a, b) => a.n - b.n);
    return true;
  }
  /** ほかのタブで消した分を書き戻さないよう、保存先を読み直してから記録中の対局を入れる。その対局の、ほかのタブで書いたメモ・消した場面も手元に合わせる。 */
  function saveMark() {
    if (!mark.game) return;
    const store = loadReviews(), old = store.games.find(g => g.id === mark.game.id);
    if (old !== mark.game && !reviewsUnsaved) {
      const at = n => old && old.scenes.find(s => s.n === n);
      mark.game.scenes = mark.game.scenes.filter(sc => {
        const s = at(sc.n);
        if (s) { sc.memo = s.memo; return true; }
        if (!mark.saved.has(sc.n)) return true; // まだ残していない場面
        for (const l of mark.round) if (l.scene === sc) l.marked = l.checked = false;
        return false;
      });
    }
    reviews = Review.put(store, mark.game);
    saveReviews();
    if (!reviewsUnsaved) mark.saved = new Set(mark.game.scenes.map(s => s.n));
  }
  /** この局の答え l の場面に印を付ける（外す）。付けた・外したら端末に残す。自動で拾った場面は、印を外しても振り返りに残す。 */
  function setEntry(l, on) {
    if (!l || l.marked === on) return;
    if (on) { if (!addScene(l.scene)) return; }
    else if (mark.game && !l.checked) mark.game.scenes = mark.game.scenes.filter(s => s !== l.scene);
    l.marked = on;
    l.scene.marked = on;
    saveMark();
    saveSolo(); // つづきからで、付けた印が一覧に残るように
  }
  /**
   * 打牌の自動チェック（仕様書 6.11章）: この局の本人が切った打牌（立直後・補助ボタンの自動の打牌を除く）から、差のいちばん大きい1つを振り返りに入れる。
   * 局の結果を受けたときに1回だけ（mark.checked）。「迷った」を付けた場面なら、その場面に拾った理由を足す。
   */
  function autoCheck() {
    if (mark.checked) return;
    mark.checked = true;
    const list = mark.round.filter(l => !l.auto && l.scene.kind !== "call");
    let p = null;
    try { p = Review.pick(list.map(l => l.scene)); } catch (e) { console.error(e); return; }
    const l = p && list.find(x => x.scene === p.scene);
    if (!l || !addScene(l.scene)) return;
    l.scene.check = p.check;
    l.checked = true;
    saveMark();
  }
  function onMark() {
    const st = markState();
    if (st.act === "pending") mark.pending = !mark.pending;
    else if (st.act === "last") setMarked(!mark.last.marked);
    drawMark();
  }
  /** 自分が切った・鳴きの問いに答えた（submit から。auto: 立直後のツモ切り・補助ボタンが答えた）。その場面を覚え、答える前に押していたら印を付ける。 */
  function noteAnswer(action, auto, view, ask) {
    const note = makeNote(action, auto, view);
    if (note) note.ask = ask;
    addNote(note);
  }
  /** 答えた場面を作る（まだ覚えない。送れたときだけ addNote で覚える）。作れなければ null。 */
  function makeNote(action, auto, view) {
    try { return { scene: Review.scene(view || v, action, view ? null : hintNow()), auto: !!auto }; } catch (e) { console.error(e); return null; }
  }
  function addNote(note) {
    if (!note) return;
    note.scene.n = ++mark.n;
    mark.last = { scene: note.scene, marked: false, auto: note.auto, ask: note.ask };
    mark.round.push(mark.last);
    if (mark.pending) { mark.pending = false; setMarked(true); }
  }
  /**
   * 局の結果が出てから届いた相手の手（packet の rvHands = {問いの番号: 相手の手}）を、この局の場面に入れる（仕様書 6.11章「相手の手」）。
   * 印が付いている場面があれば端末に残し直す。
   */
  function fillOthers(hands) {
    let changed = false;
    for (const l of mark.round) {
      if (l.scene.others || l.ask === undefined || l.ask === null || !hands[l.ask]) continue;
      const o = Review.cleanOthers(hands[l.ask], l.scene.view.seat);
      if (!o) continue;
      l.scene.others = o;
      if (l.marked || l.checked) changed = true;
    }
    if (changed) saveMark();
  }
  /** いまの問いに補助ボタンの設定で自動で答えるなら {action, wait}。答えないなら null（一手戻した問いは、本人が選び直すので答えない）。 */
  function autoChoice() {
    if (!canInput() || pkt.ask === undoneAsk) return null;
    const o = v.options, ax = myAssist().aux; // 補助ボタンが切の席は、立直後のツモ切りだけ
    let action = null, wait = 450;
    if (o.kind === "turn") {
      const plain = v.drawn !== null && !o.tsumo && !o.ankan.length && !o.kakan.length && !o.kyushu && o.discards.includes(v.drawn);
      if (o.tsumo) { if (ax && auto.win) action = { type: "tsumo" }; }
      else if (plain && v.riichi[ME]) action = { type: "discard", id: v.drawn }; // 立直後は、選ぶことが無ければツモ切り
      else if (plain && ax && auto.tsumogiri && !o.riichi.length) action = { type: "discard", id: v.drawn };
    } else if (o.ron) {
      if (ax && auto.win) action = { type: "ron" };
    } else if (ax && auto.noCall) { action = { type: "pass" }; wait = 0; }
    return action && { action, wait };
  }
  /** いまの問いに、補助ボタンの設定で自動で答えられるなら答える。 */
  function autoAct() {
    const first = autoChoice();
    if (!first) return;
    const ask = pkt.ask, my = session;
    // 少し待ってから答える（ツモった牌が見えるように）。待つ間に問いが変わっていたら何もしない。
    // 待つ間に補助ボタンを切り替えたかもしれないので、待ったあとの設定で決め直す
    setTimeout(() => {
      if (my !== session || !pkt || pkt.ask !== ask) return;
      const now = autoChoice();
      if (now) submit(now.action, true);
    }, speed(first.wait));
  }

  // ---------- 一手戻す（仕様書 6.15章。人が1人の対局だけ。戻せるかは進行役が packet の canUndo で知らせる） ----------
  /** 補助ボタンの並びの「一手戻す」。局の結果の間は結果の板の側に出す。 */
  function drawUndo() {
    $("#undoBtn").classList.toggle("hidden", !(pkt && pkt.canUndo && v && v.phase !== "roundEnd" && v.phase !== "gameEnd"));
  }
  function doUndo() {
    if (!port || !pkt || !pkt.canUndo) return;
    uiMode = "normal"; selected = null; choices = [];
    port({ t: "undo" });
  }
  /**
   * 一手戻した。問いの番号 ask 以上の答えの場面を、この局の判断の一覧と振り返りから消す。
   * 局の結果から戻したときは、打牌の自動チェックで拾った場面も外し、局の結果が出たときに選び直す（autoCheck）。
   */
  function dropUndone(ask) {
    const gone = mark.round.filter(l => typeof l.ask === "number" && l.ask >= ask);
    const drop = new Set(gone.map(l => l.scene));
    for (const l of mark.round) {
      if (!l.checked) continue;
      l.checked = false;
      delete l.scene.check;
      if (!l.marked) drop.add(l.scene);
    }
    mark.round = mark.round.filter(l => !gone.includes(l));
    mark.last = mark.round.length ? mark.round[mark.round.length - 1] : null;
    mark.checked = false;
    if (mark.game) { mark.game.scenes = mark.game.scenes.filter(s => !drop.has(s)); saveMark(); }
    shownRound = -1; // 局の結果から戻した: 次に局が終わったら、結果の板をまた出す
  }

  // ---------- 自分の入力 ----------
  /** auto: 補助ボタン・立直後のツモ切りが答えた。「鳴かない」の自動の見送りは振り返りの場面にしない（本人が判断していないため。押すと直前の本人の答えに付く） */
  function submit(action, auto) {
    if (!canInput()) return;
    const ask = pkt.ask;
    // 場面は答える前の view で作り、送れたときだけ覚える（送れなかった答えは、つなぎ直したあとで答え直す。仕様書 6.11章）
    let note = null;
    if (action.type === "discard" && v.options.kind === "turn") note = makeNote(action, auto);
    else if (v.options.kind === "call" && !(auto && action.type === "pass")) note = makeNote(action, auto); // 除くのは自動の見送りだけ（自動和了のロンは場面にする。仕様書 6.11章の鳴きの対象）
    sentAsk = ask; uiMode = "normal"; selected = null; choices = [];
    stopEv(); // 答えたら期待値の計算も止める（次の packet を待たない）
    render();
    // 参加者は net.send がつながっていないと false。1人用・部屋主は送り先が卓なので必ず届く。
    // 送れなかったときは「迷った」の予約（mark.pending）も残り、答え直した場面に付く
    // 自分で答えた手だけが「一手戻す」の戻る先になる（auto を送る。仕様書 6.15章）。Mortal のヒントの記録も、戻せるように答える前の形を取っておく
    if (!auto && mortalOk && mlog && mode !== "guest") mlogSaves.push({ ask, log: mlog.save() });
    const sent = port({ t: "act", ask, action, auto: !!auto }) !== false;
    if (note) note.ask = ask; // 局の結果が出てから届く相手の手（rvHands）と突き合わせる
    if (sent && note) { addNote(note); drawMark(); }
  }
  function choose(list) {
    if (list.length === 1) return submit(list[0].action);
    choices = list; uiMode = "choose"; render();
  }
  function onAct(act, i) {
    if (!canInput()) return;
    const o = v.options;
    switch (act) {
      case "tsumo": return submit({ type: "tsumo" });
      case "kyushu": return submit({ type: "kyushu" });
      case "ron": return submit({ type: "ron" });
      case "pass": return submit({ type: "pass" });
      case "minkan": return submit({ type: "kan" });
      case "riichi": uiMode = "riichi"; selected = null; return render();
      case "cancel": uiMode = "normal"; choices = []; return render();
      case "choose": return choices[+i] && submit(choices[+i].action);
      case "pon": return choose(o.pon.map((t, n) => ({ tiles: t, call: ["pon", n], action: { type: "pon", tiles: t } })));
      case "chi": return choose(o.chi.map((t, n) => ({ tiles: t.slice().sort(Mahjong.byTile), call: ["chi", n], action: { type: "chi", tiles: t } })));
      case "kan": {
        const all = v.hand.concat(v.drawn !== null ? [v.drawn] : []);
        return choose(o.ankan.map(k => ({ tiles: [all.find(t => kindOf(t) === k)], action: { type: "ankan", kind: k } }))
          .concat(o.kakan.map(id => ({ tiles: [id], action: { type: "kakan", id } }))));
      }
    }
  }
  function onTile(id, pointerType) {
    if (!canInput()) return;
    const o = v.options;
    if (o.kind !== "turn" || uiMode === "choose") return;
    const riichi = uiMode === "riichi";
    if (!(riichi ? o.riichi : o.discards).includes(id)) return;
    // マウスは1回で切る。タッチは1回目で選び、同じ牌をもう1回で切る
    if (pointerType !== "mouse" && pointerType !== undefined && pointerType !== "" && selected !== id) { selected = id; return render(); }
    submit(riichi ? { type: "discard", id, riichi: true } : { type: "discard", id });
  }
  function setFocusWait(k) {
    if (k === focusWait) return;
    focusWait = k;
    updateAssist();
  }
  function setFocusUke(k) {
    if (k === focusUke) return;
    focusUke = k;
    updateAssist();
  }
  board.addEventListener("click", e => {
    const btn = e.target.closest("[data-act]");
    if (btn) return onAct(btn.dataset.act, btn.dataset.i);
    const w = e.target.closest(".a-wait[data-wait]");
    if (w) return setFocusWait(+w.dataset.wait);
    const u = e.target.closest(".a-uke[data-uke]");
    if (u) return setFocusUke(+u.dataset.uke);
    const t = e.target.closest(".pos0 .hand .tile[data-id]");
    if (t) return onTile(+t.dataset.id, e.pointerType);
    // 中央の四角（四隅の点数の札も中央の四角の中にある）: 自分との点差を出す。出している間に押すと、すぐ点数に戻る
    if (e.target.closest(".center, .plate")) { setDiff(!showDiff); render(); }
  });
  /** 点差を出す・やめる。出したら DIFF_MS（逆転条件も出すときは COME_MS）たって点数に戻す（盤面を描き直す）。 */
  function setDiff(on) {
    showDiff = on;
    diffAt = performance.now();
    armDiff();
  }
  /** 点差を点数に戻す時刻を決め直す（出した時刻から数える。出している間に「手の状態」の入・切が変わったときも呼ぶ）。 */
  function armDiff() {
    clearTimeout(diffTimer);
    diffTimer = null;
    if (!showDiff) return;
    const my = session;
    diffTimer = setTimeout(() => {
      diffTimer = null;
      if (my !== session || !showDiff) return;
      showDiff = false;
      if (port && v && v.hand) render();
    }, diffAt + (comeNow() ? COME_MS : DIFF_MS) - performance.now());
  }
  // マウスが乗っている牌: 自分の手牌なら帯に「切ったあと」を出し、どの牌でも同じ種類の牌を光らせる（タッチは1回目のタップで選んだ牌が同じ役目）
  function setHover(id, k) {
    clearTimeout(hoverOff);
    hoverOff = null;
    const idChanged = id !== hoverId, kChanged = k !== hoverKind;
    hoverId = id; hoverKind = k;
    if (idChanged) { focusUke = null; updateAssist(); }
    if (kChanged) applySame();
  }
  // 手牌から帯へマウスを動かす間（間の卓の上を通る）、触れていた切る牌をすぐには外さない。帯に着いたら、触れていた牌の帯のまま、帯の札（待ち・進む牌）を選べる
  const HOVER_KEEP_MS = 400;
  let hoverOff = null;
  board.addEventListener("pointerover", e => {
    if (e.pointerType !== "mouse") return;
    // 先に場所を調べる（帯の札を選ぶと帯が描き直され、e.target が盤面から外れて closest が効かなくなる）
    const w = e.target.closest(".a-wait[data-wait]"), u = e.target.closest(".a-uke[data-uke]"), inBand = !!e.target.closest(".assist");
    const t = e.target.closest(".tile[data-k]");
    const own = t && t.dataset.id !== undefined && t.closest(".pos0 .hand") ? +t.dataset.id : null;
    if (w) setFocusWait(+w.dataset.wait);
    if (u) setFocusUke(+u.dataset.uke);
    if (inBand && hoverId !== null) {
      clearTimeout(hoverOff); hoverOff = null;
      if ((t ? +t.dataset.k : null) !== hoverKind) { hoverKind = t ? +t.dataset.k : null; applySame(); }
      return;
    }
    if (own === null && hoverId !== null) {
      // 手牌の外へ出た: 同じ種類の光はすぐ変え、帯は少し待ってから戻す
      const k = t ? +t.dataset.k : null;
      if (k !== hoverKind) { hoverKind = k; applySame(); }
      if (!hoverOff) hoverOff = setTimeout(() => { hoverOff = null; setHover(null, hoverKind); }, HOVER_KEEP_MS);
      return;
    }
    setHover(own, t ? +t.dataset.k : null);
  });
  board.addEventListener("pointerleave", () => setHover(null, null));
  $("#markBtn").addEventListener("click", () => onMark());
  $("#undoBtn").addEventListener("click", () => doUndo());
  $("#markListBtn").addEventListener("click", () => { mark.listOpen = !mark.listOpen; drawMark(); });
  $("#markList").addEventListener("click", e => {
    if (e.target.closest("[data-ml-close]")) { mark.listOpen = false; return drawMark(); }
    const r = e.target.closest("[data-ml]"), l = r && mark.round[+r.dataset.ml];
    if (l) { setEntry(l, !l.marked); drawMark(); }
  });
  $("#aux").addEventListener("click", e => {
    const b = e.target.closest("[data-auto]");
    if (!b) return;
    const k = b.dataset.auto;
    auto[k] = !auto[k];
    if (auto[k] && pkt && pkt.ask === undoneAsk) {
      // 一手戻した問いを見ている間に入れた補助ボタンは、その問いから効かせる（前から入っていたボタンでは答えない）
      undoneAsk = -1;
      const c = autoChoice(), kinds = { win: ["tsumo", "ron"], tsumogiri: ["discard"], noCall: ["pass"] };
      if (!c || !kinds[k].includes(c.action.type)) undoneAsk = pkt.ask;
    }
    drawAux();
    if (port && v) render(); // 盤面の問い（ツモ・ロン・鳴きのボタン）は asking() で出し分けているので描き直す（自動和了を切にしたらツモのボタンを出す）
    autoAct();
  });

  // ---------- アシストの入・切の表（部屋主・1人用。部屋の枠と、対局中の「アシスト」の板） ----------
  /** cols: [{seat, lab, name}]。行＝4つのまとまり、列＝席。 */
  function assistTableHtml(cols) {
    const head = cols.map(c => `<th><span class="lab">${c.lab}</span>${c.name ? `<span class="nm">${esc(c.name)}</span>` : ""}</th>`).join("");
    const rows = ASSIST_GROUPS.map(([k, label]) => `<tr><th>${label}</th>${cols.map(c => {
      const on = settings.assistSeats[c.seat][k];
      return `<td><button type="button" class="as-tg ${on ? "on" : ""}" data-as-seat="${c.seat}" data-as-key="${k}">${on ? "入" : "切"}</button></td>`;
    }).join("")}</tr>`).join("");
    return `<table class="as-table"><tr><th></th>${head}</tr>${rows}</table>`;
  }
  /** 対局中の板に出す列: 自分と、いまの対局で人が座っている席。 */
  function gameAssistCols() {
    const cols = [{ seat: 0, lab: SEAT_LABEL[0] }];
    if (mode === "host" && table) for (let s = 1; s < 4; s++) if (table.human[s]) cols.push({ seat: s, lab: SEAT_LABEL[s], name: v ? v.names[s] : "" });
    return cols;
  }
  function drawAssistModal() {
    $("#assistTable").innerHTML = mode === "guest" ? "" : assistTableHtml(gameAssistCols()); // 参加者は印の意味の一覧だけ
  }
  document.addEventListener("click", e => {
    const b = e.target.closest("[data-as-seat]");
    if (!b || mode === "guest") return;
    const s = +b.dataset.asSeat, k = b.dataset.asKey, flags = settings.assistSeats[s];
    if (!flags || !(k in flags)) return;
    flags[k] = !flags[k];
    saveSettings();
    if (s === 0) assistChanged();
    if (room) sendLobby(); // 参加者の席の分は、部屋の様子と一緒に送る
    drawAssistModal();
    drawHome();
  });

  // ---------- 結果の表示 ----------
  const overlay = $("#overlay");
  let overlayResolve = null;
  function modal(html) {
    overlay.innerHTML = html;
    overlay.classList.remove("hidden");
    fitHands();
    return new Promise(res => { overlayResolve = res; });
  }
  function hideOverlay() {
    overlay.classList.add("hidden");
    overlay.innerHTML = "";
    overlayResolve = null;
    stopReveal();
  }
  overlay.addEventListener("click", e => {
    // 役を1つずつ出している途中に板（ボタンの外）を押すと、残りを一度に出す
    const card = e.target.closest(".card");
    if (card && revealTimers.length && !card.classList.contains("skip") && !e.target.closest("button")) {
      card.classList.add("skip");
      stopReveal();
      return;
    }
    // 役の名前を押すと、読みと一言の説明を出す（同じ役をもう一度押すと消す）
    const y = e.target.closest(".yaku li[data-yaku]");
    if (y) {
      const win = y.closest(".res-win"), box = win.querySelector(".yaku-desc"), info = Assist.yakuInfo(y.dataset.yaku);
      const open = !y.classList.contains("on") && !!info;
      for (const li of win.querySelectorAll(".yaku li.on")) li.classList.remove("on");
      y.classList.toggle("on", open);
      box.innerHTML = open ? `<b>${esc(info[0])}</b>${esc(info[1])}` : "";
      return;
    }
    if (e.target.closest("[data-mark]")) {
      if (mark.last) setMarked(!mark.last.marked);
      return drawMark();
    }
    if (e.target.closest("[data-review]")) return mark.game && openReview(mark.game.id);
    if (e.target.closest("[data-undo]")) return doUndo();
    const b = e.target.closest("[data-close]");
    if (!b) return;
    if (b.dataset.close === "next") {
      // 局の結果: 押したことを送り、次の局の情報が届くまで板は出したままにする（ほかの人を待つことがある）
      if (resultRound === -1 || !port) return;
      confirmedRound = resultRound;
      b.disabled = true;
      b.textContent = "待っています";
      return port({ t: "next" });
    }
    if (!overlayResolve) return;
    const res = overlayResolve, val = b.dataset.close;
    hideOverlay();
    res(val);
  });

  function limitName(w) {
    if (w.yakuman) return w.yakuman >= 2 ? `${w.yakuman}倍役満` : "役満";
    if (w.han >= 13) return "数え役満";
    if (w.base >= 6000) return "三倍満";
    if (w.base >= 4000) return "倍満";
    if (w.base >= 3000) return "跳満";
    if (w.base >= 2000) return "満貫";
    return "";
  }
  /** 和了の点数（本場・供託を除く）。ツモも3人から受け取る合計を出す（誰がいくら払ったかは下の点数の表に出る）。 */
  // 牌操作の満貫以上の倍率（仕様書 4章）を掛けたあとの点は w.points（無ければ倍率の無い前の版の部屋主から届いた結果）
  const pointsText = w => [String(Number.isFinite(w.points) ? w.points : MJ.payment(w.base, w.oya, w.tsumo).total), "点"];
  function scoresHtml(res, tags) {
    const cells = [0, 1, 2, 3].map(pos => {
      const s = (ME + pos) % 4, d = Number(res.deltas[s]), to = Number(res.after[s]); // 参加者には部屋主から届いた値なので、数として出す（文字を HTML として読ませない）
      // 局の前の点数から数え上げる（countScores）。数え始めるまでは前の点数を出す
      return `<div class="cell" data-from="${to - d}" data-to="${to}">
        <div class="name">${WIND[(s - v.oya + 4) % 4]}　${esc(v.names[s])}</div>
        <div class="val">${to - d}</div>
        <div class="delta ${d > 0 ? "plus" : d < 0 ? "minus" : ""}">${d > 0 ? "+" + d : d < 0 ? d : ""}</div>
        ${tags ? `<div class="tag">${tags[s] || ""}</div>` : ""}
      </div>`;
    });
    return `<div class="scores">${cells.join("")}</div>`;
  }
  /**
   * 結果の板の点数の表を、局の前の点数から変わったあとの点数へ数え上げる（仕様書 6.12章 4。見本の場面4の B）。
   * delay ミリ秒後から 0.8秒、終わりへ向けてゆっくり、100点単位で動く。動く間（と終わって 0.1秒）、増える席は緑・減る席は赤。
   * 板を押して残りを一度に出したら（.skip）、すぐ終わりの値にする。
   */
  function countScores(delay) {
    const card = overlay.querySelector(".card");
    if (!card) return;
    const cells = [...card.querySelectorAll(".scores .cell[data-to]")].filter(c => c.dataset.from !== c.dataset.to);
    const t0 = performance.now() + delay, dur = speed(800), tail = dur + speed(100);
    // 数え始める時に音（仕様書 6.12章）。数える前に板を押して飛ばした・閉じたら鳴らさない（stopReveal が止める）
    if (cells.length) sfxTimers.push(setTimeout(() => { if (card.isConnected && !card.classList.contains("skip")) Sound.se("count"); }, Math.max(0, delay)));
    const step = () => {
      if (!card.isConnected) return;
      const t = card.classList.contains("skip") ? Infinity : performance.now() - t0;
      const p = Math.max(0, Math.min(1, t / dur)), e = 1 - Math.pow(1 - p, 3);
      for (const c of cells) {
        const from = Number(c.dataset.from), to = Number(c.dataset.to), on = t >= 0 && t < tail;
        c.querySelector(".val").textContent = p >= 1 ? to : Math.round((from + (to - from) * e) / 100) * 100;
        c.classList.toggle("up", on && to > from);
        c.classList.toggle("down", on && to < from);
      }
      if (t < tail) requestAnimationFrame(step);
    };
    step();
  }
  // 結果の板で役を1つずつ出す（本人の注文 2026-12-04。雀魂の形）。時刻は板が出てからの秒。style.css の .rv が --d だけ待って出す
  const REVEAL = { first: 0.5, step: 0.45, total: 0.55, scores: 0.6 };
  let revealTimers = [];
  let sfxTimers = []; // 板の動きに合わせた音（数え上がり・終局の行）。revealTimers と違い、残っていても板を押して飛ばす対象にしない
  function stopReveal() { for (const id of revealTimers.concat(sfxTimers)) clearTimeout(id); revealTimers = []; sfxTimers = []; }
  /** 役の出る時刻を決める。返すのは {at: [役ごとの秒], total: 点数の秒, end: 次の和了の始まりの秒}。 */
  function revealPlan(w, t0) {
    const n = w.yaku.filter(y => y[1] > 0).length;
    const at = Array.from({ length: n }, (_, i) => t0 + REVEAL.first + i * REVEAL.step);
    const total = (n ? at[n - 1] : t0) + REVEAL.step + REVEAL.total;
    return { at, total, end: total + REVEAL.step };
  }
  const sec = s => `${(speed(s * 1000) / 1000).toFixed(3)}s`;
  /** 結果の板の和了った手。万能牌は、点数を数えたときになった牌（w.wild。game.js の _win）の絵で出す（届いた値が崩れていれば万能牌のまま）。 */
  function handWithWild(w) {
    let i = 0;
    return w.hand.map(t => {
      if (!MJ.isWild(t)) return tile(t);
      const k = Array.isArray(w.wild) ? w.wild[i++] : null;
      return Number.isInteger(k) && k >= 0 && k < 34 ? wildAsTile(k) : tile(t);
    }).join("");
  }
  function winHtml(w, res, plan) {
    const yaku = w.yaku.filter(y => y[1] > 0).map((y, i) =>
      `<li class="rv" style="--d:${sec(plan.at[i])}" data-yaku="${esc(y[0])}"><span>${esc(y[0])}</span><b>${w.yakuman ? "役満" : y[1] + "飜"}</b></li>`).join("");
    const name = limitName(w);
    const [pts, unit] = pointsText(w);
    // 満貫〜役満の文字の色（本人の注文 2026-11-27。style.css の .lim）。数え役満も役満と同じ見た目
    const rate = Number(w.rate) > 0 && Number(w.rate) !== 1 ? Number(w.rate) : 0; // 牌操作の満貫以上の倍率（参加者には届いた値なので数にして出す）
    const lim = !name ? "" : `<span class="lim ${w.yakuman || w.han >= 13 ? "yakuman" : { 満貫: "mangan", 跳満: "haneman", 倍満: "baiman", 三倍満: "sanbaiman" }[name]}">${name}</span>` +
      (rate ? `<span class="lim-rate">×${rate}</span>` : "");
    const head = w.yakuman ? lim : `${w.fu}符${w.han}飜${lim ? "　" + lim : ""}`;
    return `<div class="res-win">
      <div class="res-title"><span class="how">${w.tsumo ? "ツモ" : "ロン"}</span><span class="who">${esc(v.names[w.seat])}</span>
        ${w.tsumo ? "" : `<span class="from">← ${esc(v.names[w.from])}</span>`}</div>
      <div class="res-hand">
        <div class="grp">${handWithWild(w)}</div>
        <div class="grp">${tile(w.tile)}</div>
        ${w.melds.map(m => meldHtml(m, w.seat, "grp")).join("")}
      </div>
      <div class="res-dora"><span>ドラ</span><div class="grp">${res.doraInd.map(t => tile(t)).join("")}</div>
        ${w.riichi ? `<span>裏ドラ</span><div class="grp">${res.uraInd.map(t => tile(t)).join("")}</div>` : ""}</div>
      <ul class="yaku">${yaku}</ul>
      <div class="yaku-desc"></div>
      <div class="res-total rv stamp" style="--d:${sec(plan.total)}">${head}<b>${pts}</b>${unit}</div>
    </div>`;
  }
  function showResult(round) {
    const res = v.result;
    let body, scoresAt = 0;
    stopReveal();
    if (res.type === "win") {
      let t = 0;
      const parts = res.wins.map(w => {
        const plan = revealPlan(w, t);
        t = plan.end;
        // 役ごとに鈴、点数で和音（音も雀魂の形に合わせて足した。Claude の判断 2026-12-04）
        plan.at.forEach((s, i) => revealTimers.push(setTimeout(() => Sound.se("yaku" + Math.min(i, 7)), speed(s * 1000))));
        revealTimers.push(setTimeout(() => Sound.se(w.yakuman || w.base >= 2000 ? "totalBig" : "total"), speed(plan.total * 1000)));
        return winHtml(w, res, plan);
      });
      scoresAt = t - REVEAL.step + REVEAL.scores;
      body = parts.join("") + scoresHtml(res).replace('class="scores"', `class="scores rv" style="--d:${sec(scoresAt)}"`);
      revealTimers.push(setTimeout(() => { revealTimers = []; }, speed((scoresAt + 0.4) * 1000))); // 出し終えたら、板を押しても飛ばさない
    } else {
      let tags = null;
      if (res.reason === "exhaustive") {
        tags = [0, 1, 2, 3].map(s => (res.nagashi.includes(s) ? "流し満貫" : res.tenpai[s] ? "聴牌" : "ノーテン"));
      }
      const hands = [0, 1, 2, 3].filter(s => res.hands[s]).map(s =>
        `<div class="res-title"><span class="who">${esc(v.names[s])}</span></div>
         <div class="res-hand"><div class="grp">${res.hands[s].map(t => tile(t)).join("")}</div>${res.melds[s].map(m => meldHtml(m, s, "grp")).join("")}</div>`).join("");
      body = `<div class="res-head">${ryukyokuName(res)}</div>${hands}${scoresHtml(res, tags)}`;
    }
    resultRound = round;
    // 「迷った」: 局が終わる前に切った牌（放銃した牌など）に、板が出たあとでも印を付けられる（仕様書 6.11章）
    const mk = mark.last ? `<button type="button" class="bigbtn small ghost mark-res ${mark.last.marked ? "on" : ""}" data-mark>迷った</button>` : "";
    // 一手戻す（仕様書 6.15章）: 放銃・相手の和了・流局の前へ戻せる
    const ud = pkt.canUndo ? `<button type="button" class="bigbtn small ghost" data-undo>一手戻す</button>` : "";
    modal(`<div class="card res">${body}<div class="card-foot">${mk}${ud}<button type="button" class="bigbtn small" data-close="next">次へ</button></div></div>`);
    // 点数の表が出てから 0.4秒で数え始める（流局の板は表がはじめから出ているので 0.4秒）
    countScores(res.type === "win" ? speed((scoresAt + 0.4) * 1000) : speed(400));
  }
  function showFinal() {
    const f = v.final;
    // 順位の行を 4位 → 1位の順に 0.45秒おきに出し、1位の前だけ 0.3秒溜める（仕様書 6.12章 5。見本の場面5の B）
    const lineMs = i => 350 + (3 - i) * 450 + (i === 0 ? 300 : 0), lineAt = i => sec(lineMs(i) / 1000);
    const lines = f.order.map((s, i) => `<div class="line linein ${s === ME ? "me" : ""}" style="--d:${lineAt(i)}" data-seat="${Number(s)}">
      <span class="no">${i + 1}位</span><span class="nm">${esc(v.names[s])}<span class="rt"></span></span>
      <span class="sc">${Number(f.scores[s])}</span><span class="pt">${f.points[i] > 0 ? "+" : ""}${Number(f.points[i]).toFixed(1)}</span></div>`).join(""); // 参加者には部屋主から届いた値なので、数として出す（文字を HTML として読ませない）
    const my = session;
    modal(`<div class="card res"><div class="res-head">終局</div><div class="rank">${lines}</div>
      <div class="card-foot">
        ${mark.game && mark.game.scenes.length ? `<button type="button" class="bigbtn small ghost" data-review>振り返り</button>` : ""}
        <button type="button" class="bigbtn small ${mode === "guest" ? "" : "ghost"}" data-close="home">${mode === "solo" ? "はじめの画面へ" : "部屋へ戻る"}</button>
        ${mode === "guest" ? "" : '<button type="button" class="bigbtn small" data-close="again">もう一度</button>'}
      </div></div>`).then(val => {
      if (my !== session) return;
      if (val === "again") startGame(); else goHome();
    });
    // 行が出るたびに音（仕様書 6.12章）。出る前に板を閉じたら残りは鳴らさない（hideOverlay → stopReveal）
    f.order.forEach((s, i) => sfxTimers.push(setTimeout(() => Sound.se("row" + i), speed(lineMs(i)))));
    fillRates();
  }
  /** 終局の板に、戦績に数えた対局ならレートと増減を入れる（部屋主は記録したあと、参加者は部屋主から届いたあと）。 */
  function fillRates() {
    const r = mode === "guest" ? guest && guest.lobby && guest.lobby.rated : lastRated;
    const gid = mode === "guest" ? guest && guest.gid : room && room.gid;
    if (!r || r.gid !== gid || !Array.isArray(r.rows)) return;
    for (const row of r.rows) {
      const el = overlay.querySelector(`.rank .line[data-seat="${Number(row.seat)}"] .rt`);
      const a = Math.round(Number(row.after)), d = a - Math.round(Number(row.before));
      if (!el || !isFinite(a) || !isFinite(d)) continue;
      el.innerHTML = `R ${a}<i class="${d > 0 ? "plus" : d < 0 ? "minus" : ""}">${d > 0 ? "+" + d : d < 0 ? d : "±0"}</i>`;
    }
  }
  /** 終局した（部屋主）。人が2人以上座っていた対局なら、戦績とレートに入れる。 */
  function recordStats(sum, gid) {
    freshStats();
    const res = Stats.record(stats, sum);
    if (!res.rows.length) return;
    stats = res.store;
    saveStats();
    lastRated = { gid, rows: res.rows };
    fillRates();
  }

  // ---------- 戦績の表 ----------
  /** 表に出す行。部屋主は記録した全員、参加者は部屋主から届いた分（部屋にいる人と部屋主）。 */
  function statsRows() {
    if (mode === "guest" || JOIN_CODE) return guest && guest.lobby && guest.lobby.stats ? Stats.list(guest.lobby.stats) : [];
    return Stats.list(stats);
  }
  function drawStats() {
    const rows = statsRows(), canDelete = !JOIN_CODE;
    const pct = x => (x === null ? "—" : (x * 100).toFixed(1) + "%");
    const sign = x => (x > 0 ? "plus" : x < 0 ? "minus" : "");
    $("#statsTable").innerHTML = !rows.length ? '<div class="st-none">まだ記録がありません</div>' : `<div class="st-wrap"><table class="st-table">
      <tr><th>名前</th><th>レート</th><th>対局</th><th>平均順位</th><th>1位/2位/3位/4位</th><th>通算</th><th>和了率</th><th>放銃率</th>${canDelete ? "<th></th>" : ""}</tr>
      ${rows.map(r => `<tr><th>${esc(r.name)}</th><td class="rate">${Math.round(r.rate)}</td><td>${r.games}</td>
        <td>${r.avgRank === null ? "—" : r.avgRank.toFixed(2)}</td><td>${r.ranks.join(" / ")}</td>
        <td class="${sign(r.points)}">${r.points > 0 ? "+" : ""}${r.points.toFixed(1)}</td><td>${pct(r.winRate)}</td><td>${pct(r.dealinRate)}</td>
        ${canDelete ? `<td><button type="button" class="clr" data-st-del="${esc(r.name)}">消す</button></td>` : ""}</tr>`).join("")}
    </table></div>`;
  }
  $("#statsTable").addEventListener("click", e => {
    const b = e.target.closest("[data-st-del]");
    if (!b || JOIN_CODE) return;
    const name = b.dataset.stDel;
    if (!confirm(`「${name}」の戦績を消しますか？（元に戻せません）`)) return;
    freshStats();
    stats = Stats.remove(stats, name);
    saveStats();
    drawStats();
    drawHome();
    if (room) sendLobby();
  });
  // ---------- 振り返り（仕様書 6.11章）。印を付けた場面の盤面と、切る牌ごとの受け入れ・期待値・Mortal のおすすめの表 ----------
  const rv = { gid: null, idx: 0, fromList: false, sel: null }; // 見ている対局（null は一覧）・場面の番号・一覧から開いたか・詳しく見る行（Assist.evKey）
  const rvEv = new WeakMap(); // 場面 → 期待値 {done, map: Map<Assist.evKey, {ev, win, choice}> | null}
  let rvWorker = null, rvPending = null; // 期待値を計算している Worker と、その場面
  const rvGame = () => reviews.games.find(g => g.id === rv.gid) || null;
  /** gid: 開く対局（null なら一覧から）。 */
  function openReview(gid) {
    reviews = loadReviews(); // ほかのタブで増えた・消した分も見えるように読み直す（対局中の分も setEntry で保存済み）
    syncMark();
    rv.gid = gid; rv.idx = 0; rv.fromList = !gid; rv.sel = null;
    drawReview();
    $("#reviewModal").classList.remove("hidden");
  }
  /** 振り返りの記録を読み直した・変えたあと、対局中の印（mark）を記録の側に合わせる
   *  （古い写しを Review.put で入れ直すと、消した場面が戻り、書いたメモが消えるため）。 */
  function syncMark() {
    if (!mark.game) return;
    const g = reviews.games.find(x => x.id === mark.game.id) || null;
    mark.game = g;
    for (const l of mark.round) {
      if (!l.marked && !l.checked) continue;
      const s = g && g.scenes.find(x => x.n === l.scene.n);
      if (s) l.scene = s; else l.marked = l.checked = false;
    }
    drawMark();
  }
  function closeReview() {
    $("#reviewModal").classList.add("hidden");
    stopRvEv();
    // 終局の板から開いて場面を全部消したら、終局の板の「振り返り」も消す（押しても開く対局が無い）
    if (!(mark.game && mark.game.scenes.length)) for (const b of overlay.querySelectorAll("[data-review]")) b.remove();
  }
  function stopRvEv() {
    if (rvWorker) { rvWorker.terminate(); rvWorker = null; }
    if (rvPending) { rvEv.delete(rvPending); rvPending = null; } // 途中で止めた分は、次に開いたとき計算し直す
  }
  /** 場面の期待値を裏で計算する（対局中の帯と同じ計算。遠い手・立直のあとは出さない）。 */
  function startRvEv(sc, rows) {
    if (rvEv.has(sc) || !rows.length || Math.min(...rows.map(r => r.shanten)) > EV_MAX_SHANTEN || typeof Worker === "undefined") return;
    let inp = null;
    try { inp = Assist.evInput(sc.view); } catch (e) { console.error(e); }
    if (!inp) return;
    stopRvEv();
    const st = { done: false, map: null };
    rvEv.set(sc, st);
    rvPending = sc;
    const finish = d => {
      st.done = true;
      if (d && d.ok && !d.tooMany) {
        st.map = new Map();
        for (const c of d.candidates) if (c.ev !== null) st.map.set(Assist.evKey(c.index, c.red), c);
      }
      if (rvWorker) { rvWorker.terminate(); rvWorker = null; }
      rvPending = null;
      if (!$("#reviewModal").classList.contains("hidden")) drawReview();
      if (!$("#drillModal").classList.contains("hidden")) drawDrill();
    };
    try { rvWorker = new Worker("js/ev-worker.js"); } catch (e) { rvEv.delete(sc); rvPending = null; return; }
    rvWorker.onmessage = e => finish(e.data);
    rvWorker.onerror = () => finish(null);
    rvWorker.postMessage({ id: 1, input: inp.input, exclude: inp.exclude });
  }
  const whenText = t => {
    const d = new Date(t), p = n => String(n).padStart(2, "0");
    return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
  };
  function reviewListHtml() {
    if (!reviews.games.length) return '<div class="st-none">まだ記録がありません</div>';
    return `<div class="rv-list">${reviews.games.map(g => `<div class="rv-item" data-rv-open="${esc(g.id)}">
      <span class="dt">${whenText(g.at)}</span><span class="len">${Mahjong.LENGTH_NAME[g.length] || "半荘戦"}</span>
      <span class="nm">${g.names.filter((n, s) => s !== g.seat).map(esc).join("・")}</span>
      <span class="ct">${g.scenes.length}場面${g.scenes.some(s => s.check) ? `（自動 ${g.scenes.filter(s => s.check).length}）` : ""}</span>
      <button type="button" class="clr" data-rv-del="${esc(g.id)}">消す</button></div>`).join("")}</div>`;
  }
  const AI_BEST = { hora: "ツモ", ankan: "カン", kakan: "カン", ryukyoku: "九種九牌" };
  /** 打牌の自動チェックで拾った場面の札（「自動」と理由。仕様書 6.11章）。「迷った」も付けていれば並べる。拾っていなければ空。 */
  function checkTag(sc) {
    const c = sc.check;
    if (!c) return "";
    const why = c.by === "ai" ? "AI の評価と大差" : c.back ? "シャンテン戻し" : `進む牌 −${c.loss}枚`;
    return `<span class="rv-auto"><b>自動</b>${why}</span>${sc.marked ? '<span class="rv-auto mk"><b>迷った</b></span>' : ""}`;
  }
  /** 場面の牌に付けるドラの印のクラス（牌 id → " dora" | ""）。 */
  function doraCls(sv) {
    const dora = sv.doraInd.map(t => MJ.doraOf(kindOf(t)));
    return id => (isDora(id, dora) ? " dora" : "");
  }
  /** 場面の見出しの行（局・何打目・残り・ドラ表示牌）。tail は行の終わりに足すもの。 */
  function rvInfoHtml(sv, tail) {
    return `<div class="rv-info">${roundName(sv)}${sv.honba ? ` ${sv.honba}本場` : ""}<span>この局の${sv.rivers[sv.seat].length + 1}打目</span><span>残り ${sv.liveLeft}</span>
        <span class="rv-dora">ドラ表示 ${sv.doraInd.map(t => tile(t)).join("")}</span>${tail || ""}</div>`;
  }
  /**
   * 振り返りの盤面（本人の注文 2026-12-10「対局の卓の画面で振り返り」。仕様書 6.11章）。何切る問題と同じ卓の部品（drTableHtml）に、相手3人の手と名前を足し、
   * 卓の上から自分の河・副露の下（88u）までを見せる（自分の手牌は盤面の下に別に並べる。sceneHtml）。
   * 相手の手（6.11章「相手の手」）は settings.rvHands が入のときだけ表で出し、切なら裏の牌で出す（本人決定 2026-12-10。始めは切）。
   * 局の結果が出る前に終わった局・古い記録の場面は相手の手が無いので、いつも裏の牌。
   */
  function rvBoardHtml(sc, dc) {
    const sv = sc.view;
    const oth = new Map((Review.others(sc) || []).map(o => [o.seat, o]));
    const hands = {};
    for (let s = 0; s < 4; s++) {
      if (s === sv.seat) continue;
      const o = settings.rvHands ? oth.get(s) : null;
      let st = "";
      if (o) st = o.shanten < 0 ? '<span class="st">和了の形</span>'
        : o.shanten === 0 ? `<span class="st tp">テンパイ</span>${o.waits.length ? `<span class="wt">待ち</span>${o.waits.map(k => kindTile(k)).join("")}` : ""}`
        : `<span class="st">${o.shanten}シャンテン</span>`;
      hands[s] = {
        tiles: o ? o.hand.map(id => tile(id, dc(id))).join("") + (o.drawn !== null ? tile(o.drawn, "drawn" + dc(o.drawn)) : "")
          : Array.from({ length: sv.handCounts[s] }, () => back()).join(""),
        st: o ? `<div class="rv-ost">${st}</div>` : "",
      };
    }
    return drTableHtml(sv, dc, { asked: sc.kind === "call" ? sv.options.tile : null, hands });
  }
  /** 相手の手を見る・隠すのボタン（相手の手が記録にある場面だけ）。 */
  function rvHandsBtn(sc) {
    if (!Review.others(sc)) return "";
    return `<button type="button" class="pill rv-ohbtn ${settings.rvHands ? "on" : ""}" data-rv-hands>${settings.rvHands ? "相手の手を隠す" : "相手の手を見る"}</button>`;
  }
  /**
   * 何切る問題の盤面（本人の注文 2026-12-08「対局中と同じように相手の捨て牌を河に並べる」。仕様書 6.13章）。
   * 対局中の卓（render の centerHtml・seatHtml）と同じ部品と置き方（.center・.seat.posN・.river・.plate・.melds）で、卓の中ほど（14u〜86u）だけを切り取って描く。
   * 手牌は盤面の下に別に並べる（押して答える。drawDrill）。相手の手（裏の牌）と名前は描かない。長さの単位は .dr-table の幅から決める（style.css）。
   * opt（振り返りの盤面。rvBoardHtml）: asked 河で光らせる鳴かれた牌・hands 席ごとの相手の手 {tiles, st}。hands があると、窓を広げて（.rv-tbl）相手の手と名前も描く。
   */
  function drTableHtml(sv, dc, opt) {
    const o = opt || {}, hands = o.hands || null;
    const me = sv.seat;
    const nd = doraSlots(sv.doraInd.length);
    const doraTiles = Array.from({ length: nd }, (_, i) => (i < sv.doraInd.length ? tile(sv.doraInd[i]) : back())).join("");
    const center = `<div class="center"><div class="core">
      <div class="round">${roundName(sv)}</div>
      <div class="sub">${sv.honba}本場　供託 ${sv.kyotaku}</div>
      <div class="${doraClass(nd)}">${doraTiles}</div>
      <div class="sub">残り ${sv.liveLeft}</div>
    </div></div>`;
    const seat = (s, pos) => {
      const rv = sv.rivers[s], cells = [];
      let side = false;
      rv.forEach((e, i) => {
        if (e.riichi) side = true; // 宣言牌が鳴かれたら、次の牌を横にする（riverHtml と同じ）
        if (e.called) return;
        const last = !!sv.last && sv.last.type === "discard" && sv.last.seat === s && i === rv.length - 1;
        cells.push(tile(e.id, (side ? "side " : "") + (last ? "last " : "") + (e.tsumogiri ? "tg" : "") + dc(e.id) + (e.id === o.asked ? " asked" : "")));
        side = false;
      });
      const rows = [cells.slice(0, 6), cells.slice(6, 12), cells.slice(12)];
      const h = hands && hands[s];
      return `<div class="seat pos${pos}">
        <div class="river">${rows.map(r => `<div class="row">${r.join("")}</div>`).join("")}</div>
        <div class="plate ${s === sv.oya ? "oya" : ""} ${s === me ? "turn" : ""}"><span class="wind">${WIND[(s - sv.oya + 4) % 4]}</span><span class="score">${sv.scores[s]}</span></div>
        <div class="stick-slot"></div>${sv.riichi[s] ? '<div class="stick"></div>' : ""}
        ${h ? `<div class="hand">${h.tiles}</div>${h.st}<div class="pname"><span>${esc(sv.names[s])}</span></div>` : ""}
        <div class="melds">${sv.melds[s].map(m => meldHtml(m, s, "", dc)).join("")}</div>
      </div>`;
    };
    let seats = "";
    for (let pos = 0; pos < 4; pos++) seats += seat((me + pos) % 4, pos);
    return `<div class="dr-table ${hands ? "rv-tbl" : ""}"><div class="dr-full"><div class="felt"></div>${center}${seats}</div></div>`;
  }
  /** 場面の手牌（とツモ牌）。答えたあと（振り返り・答えた何切る問題）は、切った牌を目立たせ、牌に触れると表のその牌の行を選ぶ。 */
  function rvHandHtml(sc, dc) {
    const sv = sc.view;
    const cutCls = id => (id === sc.cut ? " cut" : "");
    // 手牌の牌に触れると、表のその牌の行を選ぶ（下の「切ると、待ち」の行が変わる。本人決定 2026-12-02）
    const rowAttr = id => `data-rv-row="${Assist.evKey(kindOf(id), isRed(id))}"`;
    return sv.hand.map(id => tile(id, cutCls(id) + dc(id), rowAttr(id))).join("") +
      (sv.drawn !== null && sv.drawn !== undefined ? tile(sv.drawn, "drawn" + cutCls(sv.drawn) + dc(sv.drawn), rowAttr(sv.drawn)) : "");
  }
  function sceneHtml(sc) {
    const sv = sc.view;
    const dc = doraCls(sv);
    const board = rvBoardHtml(sc, dc);
    const memo = `<textarea class="rv-memo" data-rv-memo rows="2" maxlength="${Review.MEMO_MAX}" placeholder="メモ">${esc(sc.memo || "")}</textarea>`;
    if (sc.kind === "call") return callSceneHtml(sc, board, memo, dc);
    const rows = Review.rows(sc);
    startRvEv(sc, rows);
    return `${rvInfoHtml(sv, checkTag(sc) + rvHandsBtn(sc))}
      <div class="rv-board">${board}</div>
      <div class="rv-hand">${rvHandHtml(sc, dc)}${copyHtml(sv)}</div>
      ${memo}
      ${rvTableHtml(sc, rows, rv.sel, null)}`;
  }
  /**
   * 切る牌ごとの表（受け入れ・和了率・期待値・Mortal の順位）と、選んだ行の「切ると、待ち（進む牌）」の行。
   * selKey: 選んだ行（無ければ切った牌の行）。correct: 何切る問題の正解の行の key の配列（振り返りは null）。
   */
  function rvTableHtml(sc, rows, selKey, correct) {
    const e = rvEv.get(sc);
    const hasAi = Array.isArray(sc.ai);
    const topUke = Math.max(0, ...rows.filter(r => r.keep).map(r => r.total));
    const evOf = r => (e && e.done && e.map ? e.map.get(r.key) : null);
    const topEv = Math.max(0, ...rows.map(r => { const c = evOf(r); return c ? c.ev : 0; }));
    const aiRiichiKey = sc.aiRiichi !== null ? Assist.evKey(kindOf(sc.aiRiichi), isRed(sc.aiRiichi)) : null;
    const sel = rows.find(r => r.key === selKey) || rows.find(r => r.cut) || rows[0];
    const isOk = r => !!correct && correct.includes(r.key);
    const evCells = r => {
      if (!e) return "<td>—</td><td>—</td>";
      if (!e.done) return '<td class="wait" colspan="2">計算中</td>';
      const c = evOf(r);
      if (!c) return "<td>—</td><td>—</td>";
      return `<td>${(c.win * 100).toFixed(1)}%</td><td class="${c.ev >= topEv - 1e-6 && topEv > 0 ? "top" : ""}">${c.choice === "riichi" ? '<span class="rv-rc">リーチ</span>' : ""}${Math.round(c.ev)}点</td>`;
    };
    const table = !rows.length ? "" : `<div class="st-wrap"><table class="rv-table">
      <tr><th>切る牌</th><th>切ったあと</th><th>受け入れ</th><th>和了率</th><th>期待値</th>${hasAi ? "<th>AI</th>" : ""}</tr>
      ${rows.map(r => `<tr class="${r.cut ? "cut" : ""} ${r === sel ? "sel" : ""}" data-rv-row="${r.key}">
        <th><span class="rv-k">${tileBy(r.k, r.red)}${isOk(r) ? '<span class="dr-ok">正解</span>' : ""}${r.cut ? `<span class="rv-cut">${sc.riichi ? "リーチで切った" : "切った"}</span>` : ""}</span></th>
        <td class="${r.keep ? "" : "back"}">${r.shanten <= 0 ? "テンパイ" : r.shanten + "シャンテン"}${r.keep ? "" : "（戻し）"}</td>
        <td class="${r.keep && r.total === topUke && topUke > 0 ? "top" : ""}">${r.total}枚</td>
        ${evCells(r)}
        ${hasAi ? `<td>${r.ai ? `<i class="rv-ai r${r.ai}">${r.ai}</i>` : ""}${r.key === aiRiichiKey ? '<span class="rv-rc">リーチ</span>' : ""}</td>` : ""}
      </tr>`).join("")}</table></div>`;
    const ukeLine = !sel ? "" : `<div class="rv-uke"><span class="lab">${tileBy(sel.k, sel.red)}を切ると、${sel.shanten <= 0 ? "待ち" : "進む牌"}（${sel.total}枚）</span>
      <div class="tiles">${sel.uke.map(u => `<span class="u">${kindTile(u.k)}<b>${u.left}</b></span>`).join("") || "なし"}</div></div>`;
    const aiNote = sc.aiBest && AI_BEST[sc.aiBest] ? `<div class="rv-note">AI のいちばんは「${AI_BEST[sc.aiBest]}」</div>` : "";
    return `${table}${ukeLine}${aiNote}`;
  }
  /** 「牌姿をコピー」のボタン（手牌を mpsz 形式でクリップボードへ。仕様書 6.11章）。押したあとの文言は rv.copied に覚える（描き直しで消えないように）。 */
  function copyHtml(sv) {
    const t = Review.mpsz(sv), done = rv.copied && rv.copied.text === t ? rv.copied : null;
    return `<span class="rv-copy"><button type="button" class="pill" data-rv-copy="${esc(t)}">${done ? (done.ok ? "コピーしました" : "コピーできませんでした") : "牌姿をコピー"}</button>` +
      `${done ? `<code>${esc(t)}</code>` : ""}</span>`;
  }
  async function copyText(t) {
    try { await navigator.clipboard.writeText(t); return true; } catch (e) {
      // クリップボードの API が使えないとき（http の参加者の画面など）
      const ta = document.createElement("textarea");
      ta.value = t; ta.style.position = "fixed"; ta.style.opacity = "0";
      document.body.appendChild(ta); ta.select();
      let ok = false; try { ok = document.execCommand("copy"); } catch (e2) { /* 下で失敗と出す */ }
      ta.remove(); return ok;
    }
  }
  const CALL_NAME = { pass: "鳴かない", ron: "ロン", pon: "ポン", chi: "チー", minkan: "カン" };
  /** 鳴きの場面（仕様書 6.11章「鳴きの判断の振り返り」）: 盤面・聞かれた牌・答え方ごとの表。期待値は出さない。 */
  function callSceneHtml(sc, board, memo, dc) {
    const sv = sc.view, me = sv.seat, o = sv.options;
    const rows = Review.callRows(sc);
    const hasAi = !!sc.aiBest;
    const topUke = Math.max(0, ...rows.filter(r => r.type !== "ron" && r.shanten === Math.min(...rows.filter(x => x.type !== "ron").map(x => x.shanten))).map(r => r.total));
    const yakuHtml = list => list.map(y => {
      const info = Assist.yakuInfo(y.yaku);
      return `<span class="a-yaku ${y.sure ? "sure" : ""}" title="${info ? esc(info[1]) : ""}">${esc(y.label)}</span>`;
    }).join("");
    const yakuCell = r => {
      if (r.type === "ron") return r.ron ? `<span class="rv-pt">${r.ron.points}</span>${yakuPills(r.ron)}` : '<span class="rv-bad">役なし</span>';
      if (r.noYaku) return '<span class="rv-bad">役なし</span>';
      return yakuHtml(r.yaku) || "—";
    };
    const table = !rows.length ? "" : `<div class="st-wrap"><table class="rv-table rv-call">
      <tr><th>答え</th><th>鳴いたあと</th><th>受け入れ</th><th>役</th>${hasAi ? "<th>AI</th>" : ""}</tr>
      ${rows.map(r => `<tr class="${r.act ? "cut" : ""}">
        <th><span class="rv-k"><span class="rv-cn">${CALL_NAME[r.type]}</span>${r.own.length && r.type !== "minkan" ? `<span class="rv-own">${r.own.slice().sort(Mahjong.byTile).map(t => tile(t)).join("")}</span>` : ""}${r.act ? '<span class="rv-cut">答えた</span>' : ""}</span></th>
        <td>${r.type === "ron" ? "和了" : r.shanten <= 0 ? "テンパイ" : r.shanten + "シャンテン"}</td>
        <td class="${r.type !== "ron" && r.total === topUke && topUke > 0 ? "top" : ""}">${r.type === "ron" ? "—" : r.total + "枚"}</td>
        <td class="rv-yk">${yakuCell(r)}</td>
        ${hasAi ? `<td>${r.ai ? '<i class="rv-ai r1">1</i>' : ""}</td>` : ""}
      </tr>`).join("")}</table></div>`;
    const from = (o.from - me + 4) % 4;
    const hand = sv.hand.map(id => tile(id, dc(id))).join("");
    return `<div class="rv-info">${roundName(sv)}${sv.honba ? ` ${sv.honba}本場` : ""}<span>鳴きの判断</span><span>残り ${sv.liveLeft}</span>
        <span class="rv-dora">ドラ表示 ${sv.doraInd.map(t => tile(t)).join("")}</span>${rvHandsBtn(sc)}</div>
      <div class="rv-board">${board}</div>
      <div class="rv-hand">${hand}<span class="rv-asked"><span class="lab">${SEAT_LABEL[from]}の</span>${tile(o.tile, "asked" + dc(o.tile))}</span>${copyHtml(sv)}</div>
      ${memo}
      ${table}`;
  }
  // メモを日本語で変換している間は板を描き直さない（入力欄が作り直されると変換が切れて、文字が二重に入る）。変換が終わってから1回描く
  const memoIme = { on: false, redraw: false };
  function memoImeEnd() {
    if (!memoIme.on) return;
    memoIme.on = false;
    if (memoIme.redraw) setTimeout(() => { if (memoIme.redraw && !memoIme.on) drawReview(); }, 0); // 確定した文字の input（保存）が先
  }
  $("#reviewBody").addEventListener("compositionstart", e => { if (e.target.closest("[data-rv-memo]")) memoIme.on = true; });
  $("#reviewBody").addEventListener("compositionend", memoImeEnd);
  $("#reviewBody").addEventListener("focusout", memoImeEnd);
  function drawReview() {
    if (memoIme.on && document.activeElement && document.activeElement.matches("#reviewBody [data-rv-memo]")) { memoIme.redraw = true; return; }
    memoIme.on = memoIme.redraw = false;
    const g = rv.gid ? rvGame() : null;
    if (rv.gid && !g) rv.gid = null;
    let h;
    if (!g) {
      stopRvEv();
      h = `<div class="as-head"><span class="ttl">振り返り</span></div>${reviewListHtml()}`;
    } else {
      rv.idx = Math.max(0, Math.min(rv.idx, g.scenes.length - 1));
      const n = g.scenes.length;
      h = `<div class="as-head rv-head"><span class="ttl">振り返り</span>
          ${rv.fromList ? '<button type="button" class="pill" data-rv-list>一覧へ</button>' : ""}
          <span class="rv-nav"><button type="button" class="pill" data-rv-step="-1" ${rv.idx === 0 ? "disabled" : ""}>前</button>
          <span>${rv.idx + 1} / ${n}</span><button type="button" class="pill" data-rv-step="1" ${rv.idx >= n - 1 ? "disabled" : ""}>次</button></span>
          <button type="button" class="clr" data-rv-drop>この場面を消す</button></div>
        ${sceneHtml(g.scenes[rv.idx])}`;
    }
    // 期待値の計算が終わると描き直すので、メモを書いている途中なら入力の位置を戻す
    const a = document.activeElement, typing = a && a.matches && a.matches("#reviewBody [data-rv-memo]");
    const caret = typing ? [a.selectionStart, a.selectionEnd, a.scrollTop] : null;
    syncLoops($("#reviewBody")); // マウスが行・牌に乗るたびに描き直すので
    $("#reviewBody").innerHTML = h;
    const m = typing && $("#reviewBody [data-rv-memo]");
    if (m) { m.focus(); m.setSelectionRange(caret[0], caret[1]); m.scrollTop = caret[2]; }
  }
  $("#reviewBody").addEventListener("input", e => {
    const t = e.target.closest("[data-rv-memo]"), g = rvGame();
    if (!t || !g || !g.scenes[rv.idx]) return;
    const sc = g.scenes[rv.idx];
    sc.memo = Review.memoText(t.value);
    // 保存は読み直した記録のその場面にだけ当てる（ほかのタブで消した場面を書き戻さない）。
    // 画面の記録（reviews）は差し替えない（差し替えると場面の期待値を打つたびに計算し直す）
    const fresh = loadReviews(), fg = fresh.games.find(x => x.id === g.id), fs = fg && fg.scenes.find(x => x.n === sc.n);
    if (!fs) return;
    fs.memo = sc.memo;
    try { localStorage.setItem(REVIEW_STORE, JSON.stringify(fresh)); } catch (err) { /* 保存できなくても続ける */ }
  });
  $("#reviewBody").addEventListener("click", e => {
    memoIme.on = false; // 押した操作の描き直しは止めない
    const del = e.target.closest("[data-rv-del]");
    if (del) {
      if (!confirm("この対局の振り返りを消しますか？（元に戻せません）")) return;
      reviews = { v: 1, games: loadReviews().games.filter(g => g.id !== del.dataset.rvDel) };
      saveReviews();
      syncMark();
      drawReview();
      return drawHome();
    }
    if (e.target.closest("[data-rv-drop]")) {
      const g = rvGame(), sc = g && g.scenes[rv.idx];
      if (!sc || !confirm("この場面を振り返りから消しますか？（元に戻せません）")) return;
      stopRvEv();
      reviews = Review.drop(loadReviews(), g.id, sc.n);
      saveReviews();
      syncMark();
      if (!rvGame()) { rv.gid = null; rv.fromList = true; } // 最後の場面だったら対局ごと消えるので一覧へ（そこから開いた対局にも「一覧へ」を出す）
      else rv.idx = Math.min(rv.idx, rvGame().scenes.length - 1);
      rv.sel = null;
      drawReview();
      return drawHome();
    }
    const open = e.target.closest("[data-rv-open]");
    if (open) { rv.gid = open.dataset.rvOpen; rv.idx = 0; rv.sel = null; return drawReview(); }
    if (e.target.closest("[data-rv-list]")) { rv.gid = null; return drawReview(); }
    if (e.target.closest("[data-rv-hands]")) { settings.rvHands = !settings.rvHands; saveSettings(); return drawReview(); }
    const step = e.target.closest("[data-rv-step]");
    if (step) { stopRvEv(); rv.idx += +step.dataset.rvStep; rv.sel = null; return drawReview(); }
    const row = e.target.closest("[data-rv-row]");
    if (row) { rv.sel = +row.dataset.rvRow; return drawReview(); }
    const cp = e.target.closest("[data-rv-copy]");
    if (cp) {
      const t = cp.dataset.rvCopy;
      copyText(t).then(ok => { rv.copied = { text: t, ok }; drawReview(); });
    }
  });
  // マウスが表の行・手牌の牌に乗ったら、その切る牌を選ぶ（押さなくても下の「切ると、待ち」が変わる。本人決定 2026-12-02）
  $("#reviewBody").addEventListener("pointerover", e => {
    if (e.pointerType !== "mouse") return; // 指で触る画面は押したときだけ（触れた瞬間に描き直すと押した行がずれる）
    const row = e.target.closest("[data-rv-row]");
    if (!row || +row.dataset.rvRow === rv.sel) return;
    rv.sel = +row.dataset.rvRow;
    drawReview();
  });
  $("#reviewClose").addEventListener("click", () => closeReview());

  // ---------- 何切る問題（仕様書 6.13章）。問題は drill.js を drill-worker.js（裏の Worker）で作る。成績は板を開いている間だけ ----------
  const DRILL_LABEL = { easy: "やさしい", normal: "ふつう", hard: "むずかしい", irregular: "変則手" };
  // sc: いまの問題の場面（振り返りの場面と同じ形。答える前は cut が null）、grade: Drill.grade の答え、ok: 正解したか
  // next: 先に作っておく次の問題 {level, promise}、token: 問題を替えるたびに増やす（古い答え・ヒントを捨てる）、failed: 作れなかった
  // redo: 解き直し中か、redoSeen: 解き直しで出した問題の鍵、cur: いまの問題（間違えた問題の記録 drMiss の元）
  const dr = { sc: null, grade: null, ok: false, sel: null, solved: 0, right: 0, next: null, token: 0, seq: 0, failed: false, redo: false, redoSeen: new Set(), cur: null };
  let drWorker = null;
  // 間違えた問題の記録（仕様書 6.13章「解き直し」）。各自の端末の localStorage に、新しい順でなく古い順に最大 DRILL_MISS_MAX 件。正解したら消す
  const DRILL_MISS_KEY = "settai-mahjong-drill-miss", DRILL_MISS_MAX = 20;
  const missKey = p => JSON.stringify([p.view.seat, p.view.hand, p.view.drawn, p.view.doraInd, p.form || null]);
  function loadMiss() {
    try {
      const a = JSON.parse(localStorage.getItem(DRILL_MISS_KEY));
      return Array.isArray(a) ? a.filter(m => m && m.view && Array.isArray(m.view.hand) && Array.isArray(m.view.doraInd) && Array.isArray(m.view.rivers) && typeof m.view.seat === "number") : [];
    } catch (e) { return []; }
  }
  function saveMiss(list) { try { localStorage.setItem(DRILL_MISS_KEY, JSON.stringify(list.slice(-DRILL_MISS_MAX))); } catch (e) { /* 保存できなくても続ける */ } }
  function noteMiss(p, wrong) {
    if (!p) return;
    const key = missKey(p), rest = loadMiss().filter(m => missKey(m) !== key);
    saveMiss(wrong ? rest.concat([{ view: p.view, level: p.level, seat: p.seat, form: p.form || null }]) : rest);
  }
  // URL の ?seed=<数> で、問題の乱数も固定する（確かめる用。作る順に seed, seed+1, …）
  const drSeed = PARAMS.has("seed") ? +PARAMS.get("seed") : null;
  /**
   * 問題を1つ作る → {view, level, seat, form, log} | null。Worker が使えなければ、この画面で作る
   * （そのときは期待値の計算 mj_engine.js を読めない（calc.js の MJ を上書きする）ので、期待値で見て外す場面（evWorse・むずかしいの evClash）を外さない）。
   */
  function drillFetch(level) {
    if (!drWorker && typeof Worker !== "undefined") {
      try { drWorker = new Worker("js/drill-worker.js"); } catch (e) { drWorker = null; }
    }
    const seed = drSeed === null ? undefined : drSeed + dr.seq;
    if (!drWorker) {
      dr.seq++;
      try {
        const p = Drill.make({ level, seed, Mortal: mortalOk ? Mortal : null });
        return Promise.resolve(p && { view: p.view, level: p.level, seat: p.seat, form: p.form, log: p.log });
      } catch (e) { console.error(e); return Promise.resolve(null); }
    }
    const w = drWorker, id = ++dr.seq;
    return new Promise(res => {
      const done = d => { w.removeEventListener("message", on); w.removeEventListener("error", fail); res(d); };
      const on = e => { if (e.data && e.data.id === id) done(e.data.ok ? e.data : null); };
      const fail = () => { // 起動できなかった Worker は答えを返さないので捨てる（次の頼みで作り直す）
        w.terminate();
        if (drWorker === w) drWorker = null;
        done(null);
      };
      w.addEventListener("message", on);
      w.addEventListener("error", fail);
      w.postMessage({ id, level, seed, mortal: mortalOk });
    });
  }
  function openDrill() {
    dr.solved = dr.right = 0; dr.redo = false; dr.redoSeen = new Set();
    $("#drillModal").classList.remove("hidden");
    drillNext();
  }
  function closeDrill() {
    if ($("#drillModal").classList.contains("hidden")) return;
    $("#drillModal").classList.add("hidden");
    dr.token++; dr.next = null; dr.sc = null; dr.cur = null;
    stopRvEv();
    if (drWorker) { drWorker.terminate(); drWorker = null; }
  }
  /** 次の問題を出す（先に作ってあればすぐ。答える前に押したら、いまの問題は数えずに替える）。 */
  function drillNext() {
    const token = ++dr.token, level = settings.drill;
    stopRvEv();
    dr.sc = null; dr.failed = false; dr.sel = null; dr.cur = null;
    if (dr.redo) {
      // 解き直し: 間違えた問題を古い順に、まだ出していないものを1つずつ。無くなったらふつうの問題へ戻る
      const m = loadMiss().find(x => !dr.redoSeen.has(missKey(x)));
      if (m) {
        dr.redoSeen.add(missKey(m));
        try { return drillShow(m, token, true); } catch (e) { console.error(e); noteMiss(m, false); dr.sc = null; return drillNext(); }
      }
      dr.redo = false;
    }
    const pr = dr.next && dr.next.level === level ? dr.next.promise : drillFetch(level);
    dr.next = null;
    drawDrill(); // 「問題を作っています」で板が短くなるので、答えたときに下へ送った板（drillAnswer）は上へ戻る
    pr.then(p => {
      if (token !== dr.token) return;
      if (!p) { dr.failed = true; return drawDrill(); }
      drillShow(p, token);
    });
  }
  function drillShow(p, token, redo) {
    // form: 変則手の狙う形（表のシャンテン数と受け入れを、その形だけで数える。Review.rows が見る）
    const sc = { n: 0, view: p.view, cut: null, riichi: false, ai: null, aiRiichi: null, aiBest: null, aiGap: null, memo: "", others: null, marked: false, check: null, form: p.form || null };
    dr.grade = Drill.grade(p.view, sc.form); dr.ok = false;
    if (redo && !dr.grade) throw new Error("問題を採点できません"); // 解き直しの記録が壊れていたとき（呼び出し側で捨てる）
    dr.sc = sc; dr.cur = p;
    startRvEv(sc, dr.grade ? dr.grade.rows : []); // 期待値は答える前から裏で計算しておく（出すのは答えたあと）
    if (redo) return drawDrill(); // 解き直しの問題には Mortal の記録が無い。次の問題も先に作らない
    if (p.log && mortalOk) {
      Mortal.hint(mortalCl, p.log, p.view).then(h => {
        if (token !== dr.token || !h) return;
        const s = Review.scene(p.view, { id: -1 }, h); // Mortal のおすすめを場面の形（ai・aiRiichi・aiBest）にそろえる
        sc.ai = s.ai; sc.aiRiichi = s.aiRiichi; sc.aiBest = s.aiBest;
        if (sc.cut !== null) drawDrill();
      }).catch(e => console.warn("Mortal:", e.message));
    }
    dr.next = { level: p.level, promise: drillFetch(p.level) }; // 次の問題を裏で作っておく
    drawDrill();
  }
  function drillAnswer(id) {
    const sc = dr.sc;
    if (!sc || sc.cut !== null || !dr.grade) return;
    sc.cut = id;
    dr.ok = dr.grade.correct.includes(Assist.evKey(kindOf(id), isRed(id)));
    dr.solved++;
    if (dr.ok) dr.right++;
    noteMiss(dr.cur, !dr.ok); // 間違えたら記録・正解したら（記録にあれば）消す
    Sound.se("discard");
    drawDrill();
    // 盤面が大きいので、答え（正解・不正解の札と表）は板の下へはみ出す。手牌を板の上の端まで送って、答えを見せる（盤面は戻せば見える）
    const hand = $("#drillBody .rv-hand");
    if (hand) hand.scrollIntoView({ block: "start", behavior: "smooth" });
  }
  function drawDrill() {
    const sc = dr.sc, answered = !!sc && sc.cut !== null;
    const lv = `<span class="seg dr-lv">${Drill.LEVELS.map(l => `<button type="button" data-dr-lv="${l}" class="${l === settings.drill && !dr.redo ? "on" : ""}">${DRILL_LABEL[l]}</button>`).join("")}</span>`;
    const missN = loadMiss().length;
    const redoBtn = dr.redo ? '<button type="button" class="pill dr-redo on" data-dr-redo>解き直し中（やめる）</button>' : missN ? `<button type="button" class="pill dr-redo" data-dr-redo>解き直し ${missN}問</button>` : "";
    const head = `<div class="as-head rv-head"><span class="ttl">何切る問題</span>${lv}${redoBtn}
      ${sc ? `<span class="dr-nth">この局の${sc.view.rivers[sc.view.seat].length + 1}打目</span>` : ""}
      ${dr.solved ? `<span class="dr-score">${dr.solved}問中${dr.right}問正解</span>` : ""}
      <button type="button" class="pill dr-next" data-dr-next ${sc || dr.failed ? "" : "disabled"}>次の問題</button></div>`;
    let body;
    if (!sc) body = `<div class="st-none">${dr.failed ? "問題を作れませんでした" : "問題を作っています"}</div>`;
    else {
      const sv = sc.view, dc = doraCls(sv);
      const hand = answered ? rvHandHtml(sc, dc)
        : sv.hand.map(id => tile(id, dc(id), `data-dr-cut="${id}"`)).join("") + (sv.drawn !== null ? tile(sv.drawn, "drawn" + dc(sv.drawn), `data-dr-cut="${sv.drawn}"`) : "");
      let after = "";
      if (answered) {
        // 外れたら正解の牌を、当たったら同じ受け入れのほかの正解の牌を並べる
        const rows = Review.rows(sc), okRows = rows.filter(r => dr.grade.correct.includes(r.key) && !(dr.ok && r.cut));
        const list = !okRows.length ? "" : `<span class="lab">${dr.ok ? "ほかの正解" : "正解は"}</span>${okRows.map(r => tileBy(r.k, r.red)).join("")}`;
        // 変則手は、狙う形の名前を答えたあとに出す（本人決定 2026-12-08。表はその形で数えている）
        const form = sc.form ? `<span class="dr-form"><span class="lab">狙う形</span><i>${Drill.FORM_LABEL[Drill.formFamily(sc.form)]}</i></span>` : "";
        // 「次の問題」は札の横にも置く（答えると板を手牌まで送るので、見出しのボタンは画面の外へ出る。本人の注文 2026-12-08）
        after = `<div class="dr-verdict ${dr.ok ? "ok" : "ng"}"><b>${dr.ok ? "正解" : "不正解"}</b>${form}${list}
            <button type="button" class="bigbtn small" data-dr-next>次の問題</button></div>
          ${rvTableHtml(sc, rows, dr.sel, dr.grade.correct)}`;
      }
      // 局・ドラ表示・残りは盤面の中央の四角に出す（対局中と同じ）。何打目は見出しの行
      body = `${drTableHtml(sv, dc)}
        <div class="rv-hand ${answered ? "" : "dr-ask"}">${hand}</div>${after}`;
    }
    syncLoops($("#drillBody"));
    $("#drillBody").innerHTML = head + body;
  }
  $("#drillBody").addEventListener("click", e => {
    if (e.target.closest("[data-dr-redo]")) {
      dr.redo = !dr.redo; dr.redoSeen = new Set();
      return drillNext();
    }
    const lv = e.target.closest("[data-dr-lv]");
    if (lv) {
      if (lv.dataset.drLv === settings.drill && !dr.redo) return;
      dr.redo = false;
      settings.drill = lv.dataset.drLv;
      saveSettings();
      dr.next = null; // 先に作った問題は前の難しさのもの
      return drillNext();
    }
    if (e.target.closest("[data-dr-next]")) return drillNext();
    const cut = e.target.closest("[data-dr-cut]");
    if (cut) return drillAnswer(+cut.dataset.drCut);
    const row = e.target.closest("[data-rv-row]");
    if (row && dr.sc && dr.sc.cut !== null) { dr.sel = +row.dataset.rvRow; drawDrill(); }
  });
  // 答えたあとは、振り返りと同じく、マウスが表の行・手牌の牌に乗ったらその切る牌を選ぶ
  $("#drillBody").addEventListener("pointerover", e => {
    if (e.pointerType !== "mouse" || !dr.sc || dr.sc.cut === null) return;
    const row = e.target.closest("[data-rv-row]");
    if (!row || +row.dataset.rvRow === dr.sel) return;
    dr.sel = +row.dataset.rvRow;
    drawDrill();
  });
  $("#drillClose").addEventListener("click", () => closeDrill());

  function showError(err) {
    console.error(err);
    modal(`<div class="card"><div class="res-head">エラー</div><p>${esc(err && err.message)}</p>
      <div class="card-foot"><button type="button" class="bigbtn small" data-close="home">はじめの画面へ</button></div></div>`).then(() => quitGame());
  }

  // ---------- 卓の進行役を持つ側（1人用・部屋主） ----------
  function tableTiming() {
    const t = {};
    for (const k of Object.keys(Table.TIMING)) t[k] = speed(Table.TIMING[k]);
    return t;
  }
  function stopTable() {
    if (table) table.stop();
    table = null;
  }
  // ---------- つづきから（仕様書 6.16章。1人用の対局だけ） ----------
  // 端末に1つだけ残す。1行目は見出し（はじめの画面のボタンに出す分）、2行目が対局の中身（Table.pack）。
  // 対局の持ち方（game.js・table.js の save・下の ui の形）を変えて前の保存を読めなくしたら SOLO_V を上げる（前の版の保存はボタンを出さない）
  const SOLO_STORE = "settai-mahjong-solo" + AS, SOLO_V = 1;
  let soloId = null; // いまの1人用の対局の番号（ほかのタブの対局の保存を消さないため）
  /** 保存の見出し {v, id, length, bakaze, kyoku, honba, score}。無い・読めない・前の版なら null。 */
  function soloHead() {
    try {
      const s = localStorage.getItem(SOLO_STORE), h = s && JSON.parse(s.slice(0, s.indexOf("\n")));
      return h && h.v === SOLO_V ? h : null;
    } catch (e) { return null; }
  }
  /** いまの1人用の対局を端末に残す（packet を受けるたび）。自分で1回答えるまでは残さない（間違えて「対局開始」を押しても、前の対局の続きが消えないように）。 */
  function saveSolo() {
    if (mode !== "solo" || !table || !table.moved || !v) return;
    try {
      const t = table.save();
      if (!t) return;
      const g = table.g;
      const head = { v: SOLO_V, id: soloId, length: g.length, bakaze: g.bakaze, kyoku: g.kyoku, honba: g.honba, score: g.scores[0] };
      const ui = { seenRound, mark: Object.assign({}, mark, { listOpen: false }), mlog: mlog ? mlog.save() : null, mlogSaves, undoneAsk };
      localStorage.setItem(SOLO_STORE, JSON.stringify(head) + "\n" + Table.pack({ t, ui }));
    } catch (e) { console.error(e); } // 残せなくても対局は続ける
  }
  function dropSolo() {
    const h = soloHead();
    if (h && h.id !== soloId) return;
    try { localStorage.removeItem(SOLO_STORE); } catch (e) { /* 何もしない */ }
  }
  /** 1人用の卓の、画面とのつなぎ。 */
  const soloWire = () => ({
    mortal: mortalCl, Mortal, openHands: settings.openHands, timing: tableTiming(), onError: showError,
    send(seat, p) { receive(clone(p)); saveSolo(); },
    onEnd: dropSolo, // 1人用は戦績に数えない
  });
  /**
   * 「つづきから」を押した。CPU が Mortal の対局で、箱につながるかの返事がまだなら、返事を待ってから開く
   * （待たずに開くと「強い」に替わり、その強さで保存し直されて Mortal に戻らない。仕様書 6.16章）。
   */
  async function pressResume() {
    const btn = $("#resumeBtn"), my = session;
    homeNote = "";
    if (mortalProbe) {
      let cpu = null;
      try { const s = localStorage.getItem(SOLO_STORE); cpu = Table.unpack(s.slice(s.indexOf("\n") + 1)).t.cpu; } catch (e) { /* 読めない保存は resumeGame が知らせる */ }
      if (cpu === "mortal") {
        btn.disabled = true;
        try { await mortalProbe; } finally { btn.disabled = false; }
        if (my !== session || $("#home").classList.contains("hidden")) return; // 待つ間にほかの対局を始めた
      }
    }
    resumeGame();
  }
  /** 保存した対局の続きを始める。 */
  function resumeGame() {
    const head = soloHead();
    if (!head || room || mode === "guest") return drawHome();
    let d, t, log = null;
    try {
      const s = localStorage.getItem(SOLO_STORE);
      d = Table.unpack(s.slice(s.indexOf("\n") + 1));
      const cpu = d.t.cpu === "mortal" && !mortalOk ? "strong" : d.t.cpu; // 箱につながらなければ「強い」（対局を始めるときと同じ）
      t = Table.resume(d.t, Object.assign(soloWire(), { cpu, game: { rig: settings.rig } }));
      // 画面の分も、対局の画面へ移る前に確かめる（移ったあとで読めないと、空の卓で止まる）
      const u = d.ui, m = u && u.mark;
      if (!(m && Array.isArray(m.round) && m.saved instanceof Set && Array.isArray(u.mlogSaves) && Number.isInteger(u.seenRound))) throw new Error("保存の画面の分を読めません");
      if (mortalOk && u.mlog) { log = new Mortal.Log(0); log.load(u.mlog); }
    } catch (e) {
      console.error(e);
      try { localStorage.removeItem(SOLO_STORE); } catch (err) { /* 何もしない */ } // 開けない保存のボタンを残さない
      homeNote = "対局の続きを開けませんでした";
      return drawHome();
    }
    stopTable();
    mode = "solo";
    soloId = head.id;
    openGame(msg => table && table.submit(0, msg));
    seenRound = d.ui.seenRound; // 同じ局の続きなので、受け取ったときに「迷った」の一覧などを空にしない
    Object.assign(mark, d.ui.mark);
    if (d.ui.undoneAsk !== undefined) undoneAsk = d.ui.undoneAsk; // 一手戻して選び直す問いには、続けたあとも自動で答えない（仕様書 6.15章。この欄が無い前の版の保存も読む）
    if (log) { mlog = log; mlogSaves = d.ui.mlogSaves; }
    table = t;
    table.start();
  }

  /** 対局を始める（1人用、または部屋主として）。 */
  function startGame() {
    if (mode === "guest") return;
    stopTable();
    $("#openModal").classList.add("hidden"); // 前の対局の終局で開いたままの「手牌を開ける」の窓を、「もう一度」の対局へ持ち越さない
    mode = room ? "host" : "solo";
    const game = { length: settings.length, start: settings.start, starts: settings.startEach ? settings.starts.slice() : undefined, doraStart: settings.doraStart, suukan: settings.suukan, suucha: settings.suucha, ...pointRules(settings), rig: settings.rig };
    if (PARAMS.has("seed")) game.seed = +PARAMS.get("seed");
    const humans = [0];
    lastRated = null; // 前の対局の増減を、この対局の終局の板に出さない
    if (room) {
      // 席1〜3: 部屋にいる人はその人、いない席は CPU
      let cpu = 0;
      room.seatId = [null, null, null, null];
      game.names = [cleanName(settings.name, "部屋主")];
      for (let s = 1; s < 4; s++) {
        const m = room.members.find(x => x.seat === s);
        if (m) { room.seatId[s] = m.id; humans.push(s); game.names.push(m.name); }
        else game.names.push(`CPU ${++cpu}`);
      }
      room.playing = true;
      room.gid = randomText(12, "abcdefghijklmnopqrstuvwxyz0123456789"); // 数で数えると、部屋主が読み込み直したあとの対局が、前の対局と同じ番号になる
      room.missed.clear(); // 前の対局の最後の画面は、次の対局を始めたら送らない
    } else game.names = ["あなた", "CPU 下家", "CPU 対面", "CPU 上家"];
    const my = { gid: room ? room.gid : 0 };
    openGame(msg => table && table.submit(0, msg));
    if (!room) {
      soloId = randomText(12, "abcdefghijklmnopqrstuvwxyz0123456789");
      table = new Table(Object.assign(soloWire(), { game, humans, cpu: cpuLevel() }));
      return table.start();
    }
    table = new Table({
      game, humans, cpu: cpuLevel(), mortal: mortalCl, Mortal, openHands: settings.openHands, timing: tableTiming(), onError: showError,
      send(seat, p) {
        if (seat === 0) receive(clone(p));
        else if (room && room.seatId[seat]) room.net.send({ t: "state", gid: my.gid, p }, room.seatId[seat]);
      },
      onEnd(sum) {
        if (!room) return;
        try { recordStats(sum, my.gid); } catch (e) { console.error(e); } // 戦績でつまずいても、部屋は対局の終わりへ進める
        // 席にいた人へ、最後の画面を届いたと返事（got）が来るまで、名乗り直すたびに送る（仕様書 5章。
        // 終局のとき切れていた人と、部屋主の回線が切れていて届かなかった人のため。つながっている人はすぐ got を返す）
        const ended = table.endPackets();
        for (const s of Object.keys(ended)) if (room.seatId[s]) room.missed.set(room.seatId[s], { gid: my.gid, p: ended[s] });
        room.playing = false; dropOffline(); sendLobby();
      },
    });
    table.start();
    sendLobby();
  }
  /** 対局をやめて、はじめの画面（部屋があれば部屋）へ戻る。 */
  function quitGame() {
    if (mode === "guest") return leaveRoom();
    stopTable();
    if (room && room.playing) {
      room.playing = false;
      room.net.send({ t: "end" }, "*");
      dropOffline();
      sendLobby();
    }
    goHome();
  }
  function goHome() {
    closeGame();
    drawHome();
  }

  // ---------- 部屋（部屋主の側） ----------
  // room.members: 部屋にいる参加者 {id, name, seat（1〜3。席が無いときは 0）, online}
  // room.seatId[席]: いまの対局でその席に座っている参加者の id（対局の途中で入った人は入らない）
  let room = null;
  const ROOM_STORE = "settai-mahjong-room"; // 部屋主がページを読み込み直しても同じ部屋を開き直すため（タブごと）
  const relayUrl = () => {
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
    if (local && PARAMS.has("relay")) return PARAMS.get("relay");
    return (window.SETTAI_CONFIG && window.SETTAI_CONFIG.relay) || (local ? "ws://localhost:8787" : "");
  };
  function randomText(n, chars) {
    const a = new Uint32Array(n);
    crypto.getRandomValues(a);
    return Array.from(a, x => chars[x % chars.length]).join("");
  }
  const guestNameAt = seat => {
    const m = room && room.members.find(x => x.seat === seat);
    return m ? m.name : null;
  };
  const inviteUrl = () => `${location.origin}${location.pathname}?room=${room.code}`;
  const STATUS_TEXT = {
    connecting: "接続中", retry: "つなぎ直しています", open: "",
    noroom: "部屋が見つかりません", taken: "この部屋は使えません", full: "満員です",
    closed: "部屋が閉じられました", replaced: "ほかの画面で開いています", bad: "接続できません",
  };
  const BADGE_RETRY = "つなぎ直しています";
  const HOST_AWAY = "部屋主を待っています";
  /** 右上の接続の札（text が空なら隠す）。 */
  function setBadge(text) {
    const el = $("#netBadge");
    if (text) el.textContent = text;
    el.classList.toggle("hidden", !text);
  }

  function openRoom(saved) {
    if (room || !relayUrl()) return;
    room = {
      code: saved ? saved.code : randomText(6, "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"),
      key: saved ? saved.key : randomText(32, "abcdefghijklmnopqrstuvwxyz0123456789"),
      members: [], seatId: [null, null, null, null], playing: false, gid: null, status: "connecting", pick: 0, net: null,
      missed: new Map(), // 参加者の id → 届いたと返事が来ていない最後の画面 {gid, p}
    };
    try { sessionStorage.setItem(ROOM_STORE, JSON.stringify({ code: room.code, key: room.key })); } catch (e) { /* 覚えられなくても続ける */ }
    const mine = room;
    room.net = Net.open({
      url: relayUrl(), room: room.code, role: "host", id: room.key.slice(0, 16), key: room.key,
      onStatus(st, code) {
        if (room !== mine) return;
        if (st === "error") return closeRoom(STATUS_TEXT[code] || STATUS_TEXT.bad);
        room.status = st;
        setBadge(st === "open" ? "" : BADGE_RETRY);
        drawHome();
      },
      onReady(m) {
        if (room !== mine) return;
        // つなぎ直す間にいなくなった人を外す（残っている人は、あらためて名乗ってくる）
        const here = new Set(m.guests || []);
        for (const x of room.members.slice()) if (!here.has(x.id)) memberLeft(x.id, false);
      },
      onSys(m) { if (room === mine && m.sys === "leave") memberLeft(m.id, false); },
      onData(d, from) { if (room === mine) onGuestData(from, d); },
    });
    drawHome();
  }
  function closeRoom(message) {
    if (!room) return;
    const r = room;
    room = null;
    stopTable();
    r.net.sys({ sys: "close" });
    r.net.close();
    setBadge("");
    try { sessionStorage.removeItem(ROOM_STORE); } catch (e) { /* 何もしない */ }
    homeNote = message || "";
    mode = "solo";
    goHome();
  }
  /** 席の無い参加者を、入った順に空いた席へ着ける（席が空くたびに呼ぶ。仕様書 5章）。 */
  function seatWaiting() {
    for (const m of room.members) if (!m.seat && m.online) m.seat = freeSeat();
  }
  const freeSeat = () => [1, 2, 3].find(s => !room.members.some(m => m.seat === s)) || 0;
  const gameSeatOf = id => (room.playing ? room.seatId.indexOf(id) : -1);
  function onGuestData(id, d) {
    if (typeof id !== "string" || !d || typeof d !== "object") return;
    if (d.t === "hello") {
      let m = room.members.find(x => x.id === id);
      if (!m) { m = { id, name: "", seat: freeSeat(), online: true }; room.members.push(m); }
      m.name = cleanName(d.name, "ゲスト");
      m.online = true;
      const seat = gameSeatOf(id);
      if (seat > 0 && table) { table.setConnected(seat, true); table.resync(seat); } // 戻ってきた人へ、いまの状態を送り直す
      else if (!room.playing && room.missed.has(id)) {
        // 最後の画面がまだ届いていない人へ送る（部屋の様子より先に送る。参加者は対局が終わった画面なら部屋へ戻らない）。
        // 消すのは got が来たとき（送ってすぐ切れると届かないため）
        const x = room.missed.get(id);
        room.net.send({ t: "state", gid: x.gid, p: x.p }, id);
      }
      sendLobby();
      return drawHome();
    }
    if (d.t === "got") { // 最後の画面が届いた
      const x = room.missed.get(id);
      if (x && x.gid === d.gid) room.missed.delete(id);
      return;
    }
    if (d.t === "bye") return memberLeft(id, true);
    const seat = gameSeatOf(id);
    if (seat > 0 && table) table.submit(seat, d);
  }
  /** 参加者がいなくなった。対局中の席は CPU が代わりに打ち、戻ってきたら返す（自分から抜けた人には返さない）。 */
  function memberLeft(id, forGood) {
    const m = room.members.find(x => x.id === id);
    if (!m) return;
    const seat = gameSeatOf(id);
    if (seat > 0 && table) table.setConnected(seat, false);
    if (seat > 0 && !forGood) m.online = false;
    else {
      room.members.splice(room.members.indexOf(m), 1);
      if (seat > 0) room.seatId[seat] = null;
      seatWaiting();
    }
    sendLobby();
    drawHome();
  }
  function dropOffline() {
    room.members = room.members.filter(m => m.online);
    seatWaiting();
  }
  /** その参加者の席のアシストの入・切（対局中はその対局の席、そうでなければ部屋の席。席が無ければ全部入）。 */
  function assistOf(m) {
    const s = gameSeatOf(m.id) > 0 ? gameSeatOf(m.id) : m.seat;
    return s > 0 ? settings.assistSeats[s] : cleanAssist(null);
  }
  /**
   * 参加者ひとりずつに、部屋のいまの様子を送る:
   *   { t: "lobby", names: 席0〜3の名前（人がいない席は null）, you: 部屋の席（無ければ 0）, playing, inGame: いまの対局に席があるか,
   *     assist: その人の席のアシストの入・切 {cut, hand, guard, aux},
   *     stats: 部屋主と部屋にいる人の戦績（stats.js の記録の形）, rated: いちばん最後に戦績に数えた対局 {gid, rows} | null }
   */
  function sendLobby() {
    if (!room) return;
    const names = [cleanName(settings.name, "部屋主")];
    for (let s = 1; s < 4; s++) names.push(guestNameAt(s));
    const players = Object.create(null); // 「__proto__」などの名前も、ただの名前として入れる
    for (const n of [names[0]].concat(room.members.map(m => m.name))) if (stats.players[n]) players[n] = stats.players[n];
    const shared = { stats: { v: 1, players }, rated: lastRated && lastRated.gid === room.gid ? lastRated : null };
    for (const m of room.members) {
      if (m.online) room.net.send(Object.assign({ t: "lobby", names, you: m.seat, playing: room.playing, inGame: gameSeatOf(m.id) > 0, assist: assistOf(m) }, shared), m.id);
    }
  }

  // ---------- 部屋（参加者の側） ----------
  const JOIN_CODE = /^[A-Z2-9]{6}$/.test(PARAMS.get("room") || "") ? PARAMS.get("room") : null;
  let guest = null; // {net, status, lobby, gid}
  const JOIN_STORE = "settai-mahjong-joined"; // 参加したあとでページを読み込み直したら、そのまま入り直すため（タブごと）
  /** 端末に覚えた乱数の文字列（無ければ作って覚える。覚えられなければ毎回作る）。 */
  function storedRandom(key, n) {
    const make = () => randomText(n, "abcdefghijklmnopqrstuvwxyz0123456789");
    try {
      let s = localStorage.getItem(key);
      if (!/^[a-z0-9]{16,64}$/.test(s || "")) { s = make(); localStorage.setItem(key, s); }
      return s;
    } catch (e) { return make(); }
  }
  // 同じ端末なら、つなぎ直しても同じ席へ戻れるように覚えておく。id は部屋主へ渡る。
  // 鍵（guestKey）は中継所だけが見て、同じ id でも鍵が違えば入れない（仕様書 5章。ほかの部屋の部屋主が id を知っても席を引き継げないように）
  const guestId = () => storedRandom("settai-mahjong-id" + AS, 24);
  const guestKey = () => storedRandom("settai-mahjong-gkey" + AS, 32);
  function joinRoom() {
    if (guest || !JOIN_CODE || !relayUrl()) return;
    mode = "guest";
    guest = { net: null, status: "connecting", lobby: null, gid: -1, endGid: -1, hostOn: true };
    try { sessionStorage.setItem(JOIN_STORE, JOIN_CODE); } catch (e) { /* 覚えられなくても続ける */ }
    const mine = guest;
    const hello = () => guest.net.send({ t: "hello", name: cleanName(settings.name, "ゲスト") });
    // 右上の札: 自分がつなぎ直している間と、部屋主の接続が切れている間（仕様書 5章）
    // 部屋の画面（drawHome）にも同じ文を出すので、札を変えるたびに描き直す
    const badge = () => { setBadge(guest.status !== "open" ? BADGE_RETRY : guest.hostOn ? "" : HOST_AWAY); drawHome(); };
    guest.net = Net.open({
      url: relayUrl(), room: JOIN_CODE, role: "guest", id: guestId(), key: guestKey(),
      onStatus(st, code) {
        if (guest !== mine) return;
        if (st === "error") return leaveRoom(STATUS_TEXT[code] || STATUS_TEXT.bad);
        guest.status = st;
        badge();
        drawHome();
      },
      onReady(m) {
        if (guest !== mine) return;
        guest.hostOn = !!m.host;
        badge();
        hello();
      },
      onSys(m) {
        if (guest !== mine || m.sys !== "host") return;
        guest.hostOn = !!m.on;
        badge();
        if (m.on) hello();
      },
      onData(d) {
        if (guest !== mine || !d || typeof d !== "object") return;
        if (d.t === "lobby") {
          d.stats = Stats.normalize(d.stats); // 届いた戦績は決まった形にそろえてから使う
          guest.lobby = d;
          const a = cleanAssist(d.assist); // 部屋主が決めた、自分の席のアシストの入・切
          if (ASSIST_GROUPS.some(([k]) => a[k] !== guestAssist[k])) { guestAssist = a; assistChanged(); }
          if (finalShown) fillRates();
          if (!$("#statsModal").classList.contains("hidden")) drawStats();
          // 部屋主が対局を持っていない（読み込み直したなど）のに対局の画面にいたら、部屋へ戻る
          if (!d.inGame && port && !(v && v.phase === "gameEnd")) goHome();
          drawHome();
        } else if (d.t === "state" && Net.safePacket(d.p)) {
          if (d.p.view.phase === "gameEnd") {
            guest.net.send({ t: "got", gid: d.gid }); // 最後の画面が届いた（部屋主は返事が来るまで送り直す。仕様書 5章）
            if (guest.endGid === d.gid) return; // 同じ対局の最後の画面を、もう受け取っている（送り直しの重なり）。部屋に戻った人を引き戻さない
            guest.endGid = d.gid;
          }
          if (d.gid !== guest.gid || !port) { guest.gid = d.gid; openGame(msg => guest && guest.net.send(msg)); }
          receive(d.p);
        } else if (d.t === "end") goHome();
      },
    });
    drawHome();
  }
  function leaveRoom(message) {
    if (!guest) return;
    const g = guest;
    guest = null;
    g.net.send({ t: "bye" });
    g.net.close();
    try { sessionStorage.removeItem(JOIN_STORE); } catch (e) { /* 何もしない */ }
    setBadge("");
    homeNote = message || "";
    goHome();
  }

  // ---------- はじめの画面 ----------
  let homeNote = ""; // 部屋が閉じたときなどの知らせ
  const homeRig = mountRig($("#homeRig"), () => drawFolds());
  // 畳む行（本人が見本から選択 2026-12-09。仕様書 6.14章）: ルール・表示・牌操作を1行ずつに畳み、見出しの行を押すとその場で開く。
  // 開け閉めは覚えない（読み込み直すと全部畳んだ形に戻る）。畳んだ行には、初期値と違う設定だけを小さく出す
  const foldOpen = new Set();
  const POINT_LABEL = { honbaPts: "本場", notenPts: "罰符", kyotakuPts: "供託" }; // 畳んだ行の要約の名前
  function foldSums() {
    const rule = [], look = [];
    if (settings.startEach) rule.push(`持ち点 ${settings.starts.map(v => v.toLocaleString("ja-JP")).join("・")}`); // 席ごと: あなた・下家・対面・上家の順
    else if (settings.start !== Mahjong.START_SCORE) rule.push(`持ち点 ${settings.start.toLocaleString("ja-JP")}`);
    for (const el of document.querySelectorAll(".pt-input")) { // 本場・罰符・供託（初期値と違うときだけ。0 は「なし」）
      const name = el.dataset.rule, v = settings[name];
      if (v !== Mahjong.POINT_RULES[name].def) rule.push(`${POINT_LABEL[name]} ${v ? v.toLocaleString("ja-JP") : "なし"}`);
    }
    if (settings.doraStart !== 1) rule.push(`ドラ表示 ${settings.doraStart}枚`);
    if (!settings.suukan) rule.push("四槓散了 なし");
    if (!settings.suucha) rule.push("四家立直 なし");
    if (settings.openHands) look.push("手牌 開ける");
    if (settings.winFx !== "gold") look.push(`和了の演出 ${$(`#fxSeg [data-v="${settings.winFx}"]`).textContent}`);
    const seats = settings.rig.seats.map((c, s) => {
      const a = [];
      if (c.luck !== 0) a.push(`運 ${LUCK_LABEL[c.luck]}`);
      if (c.theme !== "none") a.push(`役 ${THEME_LABEL[c.theme]}`);
      if (c.guard) a.push("放銃しにくく");
      if (c.dora !== null) a.push(`配牌ドラ ${c.dora}枚`);
      if (c.ura !== null) a.push(`裏ドラ ${c.ura}枚`);
      if (c.mult !== 1) a.push(`点数 ×${c.mult}`);
      if (c.wild) a.push("万能牌");
      if (c.hand.length) a.push(`配牌 ${c.hand.length}枚`);
      if (c.shanten !== null) a.push(SHANTEN_LABEL[c.shanten]);
      if (c.draws.length) a.push(`ツモ ${c.draws.length}枚`);
      if (c.block.length) a.push(`出ない ${c.block.length}枚`);
      return a.length ? `${SEAT_LABEL[s]} ${a.join("・")}` : "";
    }).filter(Boolean);
    return { rule: rule.join("・"), look: look.join("・"), rig: settings.rig.enabled ? seats.join(" ／ ") : "使わない" };
  }
  function drawFolds() {
    const sums = foldSums();
    for (const f of document.querySelectorAll("#folds .fold")) {
      f.classList.toggle("open", foldOpen.has(f.dataset.fold));
      f.classList.toggle("plain", !!JOIN_CODE); // 参加者の画面は畳まない（出すのは和了の演出の1行だけ）
      f.querySelector(".fold-sum").textContent = sums[f.dataset.fold];
    }
  }
  $("#folds").addEventListener("click", e => {
    const bar = e.target.closest(".fold-bar");
    if (!bar) return;
    const k = bar.parentElement.dataset.fold;
    if (foldOpen.has(k)) foldOpen.delete(k); else foldOpen.add(k);
    drawFolds();
  });
  const modalRig = mountRig($("#modalRig"), () => { if (table) table.setRig(settings.rig); });
  const chip = (label, name, cls, attr) =>
    `<button type="button" class="chip ${cls || ""}" ${attr || ""}><span class="lab">${label}</span><span class="nm">${name === null ? "CPU" : esc(name)}</span></button>`;
  const nameInput = id => `<input type="text" id="${id}" class="name-input" maxlength="${NAME_MAX}" placeholder="名前" value="${esc(settings.name)}">`;
  /** innerHTML を入れ替える（名前を打っている途中なら、打った文字とカーソルを残す）。 */
  function setHtml(root, html) {
    const a = document.activeElement;
    const keep = a && a.classList.contains("name-input") && root.contains(a) ? { id: a.id, value: a.value, at: a.selectionStart } : null;
    root.innerHTML = html;
    if (keep) {
      const el = document.getElementById(keep.id);
      if (el) { el.value = keep.value; el.focus(); el.setSelectionRange(keep.at, keep.at); }
    }
  }
  function drawHome() {
    probeMortal();
    const asGuest = !!JOIN_CODE;
    for (const el of document.querySelectorAll(".host-only")) el.classList.toggle("hidden", asGuest);
    $("#guestBox").classList.toggle("hidden", !asGuest);
    for (const b of document.querySelectorAll("#lengthSeg button")) b.classList.toggle("on", b.dataset.v === settings.length);
    if (document.activeElement !== $("#startInput")) $("#startInput").value = settings.start; // 打っている途中は書き換えない
    $("#startEach").checked = settings.startEach;
    $("#startInput").classList.toggle("hidden", settings.startEach); // 席ごとのときは共通の欄を隠し、4席の欄を出す
    $("#startSeats").classList.toggle("hidden", !settings.startEach);
    for (const el of document.querySelectorAll("#startSeats input")) if (document.activeElement !== el) el.value = settings.starts[+el.dataset.seat];
    for (const el of document.querySelectorAll(".pt-input")) if (document.activeElement !== el) el.value = settings[el.dataset.rule];
    for (const b of document.querySelectorAll("#doraSeg button")) b.classList.toggle("on", +b.dataset.v === settings.doraStart);
    for (const b of document.querySelectorAll("#suukanSeg button")) b.classList.toggle("on", (b.dataset.v === "on") === settings.suukan);
    for (const b of document.querySelectorAll("#suuchaSeg button")) b.classList.toggle("on", (b.dataset.v === "on") === settings.suucha);
    for (const b of document.querySelectorAll("#cpuSeg button")) b.classList.toggle("on", b.dataset.v === cpuLevel());
    $('#cpuSeg [data-v="mortal"]').classList.toggle("hidden", !mortalOk);
    for (const b of document.querySelectorAll("#openSeg button")) b.classList.toggle("on", (b.dataset.v === "open") === settings.openHands);
    for (const b of document.querySelectorAll("#fxSeg button")) b.classList.toggle("on", b.dataset.v === settings.winFx);
    drawFolds();
    $("#statsBtn").classList.toggle("hidden", !statsRows().length); // 記録が1人分以上あるとき
    reviews = loadReviews();
    $("#reviewBtn").classList.toggle("hidden", !reviews.games.length); // 印を付けた・自動で拾った場面のある対局が1つ以上あるとき（何切る問題はいつも出す）
    const note = homeNote ? `<div class="room-note">${esc(homeNote)}</div>` : "";
    if (asGuest) {
      let h;
      if (!guest) {
        h = `${note}<div class="join">${nameInput("guestName")}<button type="button" class="bigbtn" data-guest="join">参加する</button></div>`;
      } else {
        const l = guest.lobby;
        // 部屋主の接続が切れている間は、ほかの状態より先に出す（仕様書 5章。対局の画面の右上の札と同じ文）
        const st = guest.status !== "open" ? STATUS_TEXT[guest.status] || STATUS_TEXT.connecting
          : !guest.hostOn ? HOST_AWAY : !l ? STATUS_TEXT.connecting
          : !l.you ? "満席です" : l.playing && !l.inGame ? "対局中です" : "部屋主が始めるのを待っています";
        h = `<div class="room">
          ${l ? `<div class="room-seats">${l.names.map((n, s) => chip("", n, s === l.you ? "me" : n === null ? "cpu" : "", "disabled")).join("")}</div>` : ""}
          <div class="room-note">${st}</div>
          <div class="join"><button type="button" class="bigbtn small ghost" data-guest="leave">抜ける</button></div>
        </div>`;
      }
      return setHtml($("#guestBox"), h);
    }
    $("#roomBtn").classList.toggle("hidden", !!room || !relayUrl());
    // つづきから（仕様書 6.16章）: 途中の1人用の対局が残っているとき。部屋を開いている間は出さない
    const solo = room ? null : soloHead();
    $("#resumeBtn").classList.toggle("hidden", !solo);
    if (solo) $("#resumeInfo").textContent = `${Mahjong.LENGTH_NAME[solo.length] || ""} ${roundName(solo)}${solo.honba ? ` ${solo.honba}本場` : ""}　${Number(solo.score).toLocaleString("ja-JP")}点`;
    let h = note;
    if (room) {
      const seats = [1, 2, 3].map(s => {
        const m = room.members.find(x => x.seat === s);
        return chip(SEAT_LABEL[s], m ? m.name : null, (m ? "" : "cpu ") + (room.pick === s ? "sel" : ""), `data-seat="${s}"`);
      }).join("");
      h = `<div class="room">
        <div class="room-head">
          <span class="ttl">部屋</span>
          <span class="st">${STATUS_TEXT[room.status] || ""}</span>
          <button type="button" class="pill" data-room="copy">招待 URL をコピー</button>
          <button type="button" class="pill" data-room="close">部屋を閉じる</button>
        </div>
        <div class="room-url">${esc(inviteUrl())}</div>
        <div class="room-seats"><div class="chip me"><span class="lab">${SEAT_LABEL[0]}</span>${nameInput("hostName")}</div>${seats}</div>
        <div class="room-assist"><div class="sub-ttl">アシスト</div>${assistTableHtml([{ seat: 0, lab: SEAT_LABEL[0] }].concat(
          [1, 2, 3].filter(s => guestNameAt(s) !== null).map(s => ({ seat: s, lab: SEAT_LABEL[s], name: guestNameAt(s) }))))}</div>
      </div>`;
    }
    setHtml($("#roomBox"), h);
    homeRig.draw();
  }
  function onName(el) {
    settings.name = cleanName(el.value, "");
    saveSettings();
    if (room) sendLobby();
  }
  $("#home").addEventListener("change", e => { if (e.target.classList.contains("name-input")) onName(e.target); });
  $("#roomBox").addEventListener("click", e => {
    if (!room) return;
    const act = e.target.closest("[data-room]");
    if (act && act.dataset.room === "close") return closeRoom();
    if (act && act.dataset.room === "copy") {
      const done = () => { act.textContent = "コピーしました"; setTimeout(drawHome, 1200); };
      return navigator.clipboard ? navigator.clipboard.writeText(inviteUrl()).then(done, () => {}) : undefined;
    }
    // 席を2つ続けて押すと、座っている人を入れ替える
    const seatEl = e.target.closest("[data-seat]");
    if (!seatEl) return;
    const s = +seatEl.dataset.seat;
    if (!room.pick) { room.pick = s; return drawHome(); }
    const a = room.pick;
    room.pick = 0;
    if (a !== s) {
      for (const m of room.members) m.seat = m.seat === a ? s : m.seat === s ? a : m.seat;
      sendLobby();
    }
    drawHome();
  });
  $("#guestBox").addEventListener("click", e => {
    const b = e.target.closest("[data-guest]");
    if (!b) return;
    if (b.dataset.guest === "leave") return leaveRoom();
    onName($("#guestName"));
    homeNote = "";
    joinRoom();
  });
  $("#lengthSeg").addEventListener("click", e => {
    const b = e.target.closest("button");
    if (!b) return;
    settings.length = b.dataset.v;
    saveSettings(); drawHome();
  });
  // 持ち点（仕様書 3章）。決めたとき（change）に 1,000点刻み・1,000〜1,000,000点へそろえて欄にも書き戻す
  $("#startInput").addEventListener("change", e => {
    settings.start = Mahjong.cleanStart(e.target.value === "" ? settings.start : e.target.value);
    e.target.value = settings.start;
    saveSettings(); drawFolds(); // 畳んだ行の要約の持ち点を合わせる
  });
  // 席ごとの持ち点（仕様書 3章。本人決定 2026-12-18）。入れたときは、共通の持ち点で4席を埋め直す（前に席ごとに決めた値が残っていても、いまの共通の値から始める）
  $("#startEach").addEventListener("change", e => {
    settings.startEach = e.target.checked;
    if (settings.startEach) settings.starts = [0, 1, 2, 3].map(() => settings.start);
    saveSettings(); drawHome();
  });
  for (const el of document.querySelectorAll("#startSeats input")) {
    el.addEventListener("change", () => {
      const s = +el.dataset.seat;
      settings.starts[s] = Mahjong.cleanStart(el.value === "" ? settings.starts[s] : el.value);
      el.value = settings.starts[s];
      saveSettings(); drawFolds();
    });
  }
  // 本場・ノーテン罰符・立直の供託の点（仕様書 3章）。持ち点と同じく、決めたときに刻みへそろえて欄にも書き戻す（空にしたら前の値のまま）
  for (const el of document.querySelectorAll(".pt-input")) {
    el.addEventListener("change", () => {
      const name = el.dataset.rule;
      settings[name] = Mahjong.cleanPoint(name, el.value === "" ? settings[name] : el.value);
      el.value = settings[name];
      saveSettings(); drawFolds();
    });
  }
  $("#cpuSeg").addEventListener("click", e => {
    const b = e.target.closest("button");
    if (!b) return;
    settings.cpu = b.dataset.v;
    saveSettings(); drawHome();
  });
  // 局の始めのドラ表示牌の枚数と四槓散了の入・切（仕様書 3章）。対局の長さ・持ち点と同じく、部屋主（1人用は自分）が対局の前に決める
  $("#doraSeg").addEventListener("click", e => {
    const b = e.target.closest("button");
    if (!b) return;
    settings.doraStart = Mahjong.cleanDoraStart(b.dataset.v);
    saveSettings(); drawHome();
  });
  $("#suukanSeg").addEventListener("click", e => {
    const b = e.target.closest("button");
    if (!b) return;
    settings.suukan = b.dataset.v === "on";
    saveSettings(); drawHome();
  });
  // 四家立直の入・切（仕様書 3章）。なしなら4人目の立直でも流局せず続ける
  $("#suuchaSeg").addEventListener("click", e => {
    const b = e.target.closest("button");
    if (!b) return;
    settings.suucha = b.dataset.v === "on";
    saveSettings(); drawHome();
  });
  // ルールのまとまりを初期値へ戻す（本人の注文 2026-12-18。仕様書 3章）。持ち点（席ごとも）・本場・罰符・供託・ドラ表示・四槓散了・四家立直。対局の長さは畳む行の外なので戻さない
  $("#ruleReset").addEventListener("click", () => {
    if (!confirm("ルール（持ち点・本場・罰符・供託・ドラ表示・四槓散了・四家立直）を初期値に戻します。")) return;
    Object.assign(settings, { start: Mahjong.START_SCORE, ...cleanStarts({}), doraStart: 1, suukan: true, suucha: true, ...pointRules({}) });
    saveSettings(); drawHome();
  });
  // 手牌を開ける（仕様書 6.7章）。はじめの画面と、対局中の右上のボタン（部屋主・1人用だけ）。対局中に変えたらすぐ効く
  function setOpenHands(on) {
    settings.openHands = !!on;
    saveSettings();
    if (table) table.setOpenHands(settings.openHands);
    drawOpenBtn();
  }
  function drawOpenBtn() {
    const b = $("#openBtn");
    b.classList.toggle("hidden", mode === "guest");
    b.classList.toggle("on", settings.openHands);
    b.querySelector("span").textContent = settings.openHands ? "手牌を隠す" : "手牌を開ける";
  }
  $("#fxSeg").addEventListener("click", e => {
    const b = e.target.closest("button");
    if (!b || !WIN_FX.includes(b.dataset.v)) return;
    settings.winFx = b.dataset.v;
    saveSettings(); drawHome();
  });
  $("#openSeg").addEventListener("click", e => {
    const b = e.target.closest("button");
    if (!b) return;
    setOpenHands(b.dataset.v === "open");
    drawHome();
  });
  // 対局中に開けるときだけ、押す前に確かめる（本人決定 2026-11-22。隠すときは確かめない）
  $("#openBtn").addEventListener("click", () => {
    if (settings.openHands) setOpenHands(false);
    else $("#openModal").classList.remove("hidden");
  });
  $("#openYes").addEventListener("click", () => { $("#openModal").classList.add("hidden"); setOpenHands(true); });
  $("#openNo").addEventListener("click", () => $("#openModal").classList.add("hidden"));
  // 音（sound.js）。ブラウザは人が押すまで音を出させないので、押すたびに起こす。雰囲気は SOUND_STYLE、鳴らす範囲は右上のボタンで端末ごとに選ぶ
  const SOUND_STYLE = "chime";
  const SOUND_TEXT = { all: "音 すべて", se: "音 効果音だけ", off: "音 なし" };
  Sound.setStyle(SOUND_STYLE);
  Sound.setLevel(settings.sound);
  for (const ev of ["pointerdown", "keydown"]) document.addEventListener(ev, () => Sound.unlock(), true);
  function drawSoundBtn() {
    const b = $("#soundBtn");
    b.textContent = SOUND_TEXT[settings.sound];
    b.classList.toggle("off", settings.sound === "off");
  }
  drawSoundBtn();
  $("#soundBtn").addEventListener("click", () => {
    const L = Sound.LEVELS;
    settings.sound = L[(L.indexOf(settings.sound) + 1) % L.length];
    saveSettings();
    Sound.setLevel(settings.sound);
    drawSoundBtn();
  });
  $("#startBtn").addEventListener("click", () => { homeNote = ""; startGame(); });
  $("#resumeBtn").addEventListener("click", () => pressResume());
  $("#roomBtn").addEventListener("click", () => { homeNote = ""; openRoom(null); });
  $("#rigBtn").addEventListener("click", () => { modalRig.draw(); $("#rigModal").classList.remove("hidden"); });
  $("#rigClose").addEventListener("click", () => $("#rigModal").classList.add("hidden"));
  $("#assistBtn").addEventListener("click", () => { drawAssistModal(); $("#assistModal").classList.remove("hidden"); });
  $("#assistClose").addEventListener("click", () => $("#assistModal").classList.add("hidden"));
  $("#quitBtn").addEventListener("click", () => quitGame());
  $("#statsBtn").addEventListener("click", () => { drawStats(); $("#statsModal").classList.remove("hidden"); });
  $("#statsClose").addEventListener("click", () => $("#statsModal").classList.add("hidden"));
  $("#reviewBtn").addEventListener("click", () => openReview(null));
  $("#drillBtn").addEventListener("click", () => openDrill());

  if (JOIN_CODE) {
    mode = "guest";
    let joined = null;
    try { joined = sessionStorage.getItem(JOIN_STORE); } catch (e) { /* 無ければ名前を聞く */ }
    if (joined === JOIN_CODE) joinRoom();
  } else {
    // 部屋主が読み込み直したときは、同じ部屋を開き直す（対局の途中だった分は戻らない）
    let saved = null;
    try { saved = JSON.parse(sessionStorage.getItem(ROOM_STORE)); } catch (e) { /* 無ければ開かない */ }
    if (saved && typeof saved.code === "string" && typeof saved.key === "string") openRoom(saved);
  }
  drawHome();

  // 確かめ用（コンソールから対局の中を見る）
  window.SettaiDebug = { get game() { return table && table.g; }, get table() { return table; }, get room() { return room; }, get guest() { return guest; }, get assist() { return myAssist(); }, get mortal() { return { ok: mortalOk, hint: mh, log: mlog }; }, get drill() { return dr; }, settings };
})();
