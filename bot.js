// ЯКОРІ НА ПРОБОЇ — серверний рушій, торгує 24/7 кілька монет разом: 90 % депозиту порівну на всі (лонг+шорт на кожній).
//  • ЛОНГ і ШОРТ відкриті одночасно (нейтраль): ціна йде куди завгодно, дельта ≈ 0;
//  • кожна нога входить лімітом PostOnly по краю стакана (maker) і одразу має reduce-only лімітку тейка на ВЕСЬ обсяг: вхід ± крок;
//  • тейк виконався — нога одразу відкривається знову: у боковику забираємо мікротейки з обох боків, у тренді нога проти руху чекає повернення;
//  • РОЗУМНИЙ крок і тейк рахуються з поточної волатильності монети (середній розмах 1-хв свічок × SMART_K, у межах STEP_MIN..STEP_MAX);
//  • запобіжник: відкритий мінус > MAXDD_PCT % балансу — нові ноги не відкриваються, поки ціна не повернеться;
//  • фільтр BTC: нові входи й добори тільки в бік руху біткоїна;
//  • тейки лімітками (не менше MIN_TAKE_PCT, 1 %); стоп-лосс SL_PCT (3 %) на біржі — ринковий. SL_PCT=0 вимикає стоп.
"use strict";

// ГОТОВІ ПАРАМЕТРИ (змінюються тільки змінними на Railway): крок і тейк 1 %, плече 3, залог на ногу = 10 % балансу, монета — найрухливіша зі списку.
const TOTAL_PCT = +process.env.TOTAL_PCT || 90, NMAX = +process.env.NCOINS || 5, ANCHOR = +process.env.ANCHOR_PCT || 1, FOLLOW = +process.env.ANCHOR_FOLLOW_PCT || 0.15, ESLIP = +process.env.ENTRY_SLIP_PCT || 0.1, TAKE_FAR = +process.env.TAKE_FAR_PCT || 3, ADD_PCT = +process.env.ADD_PCT || 1, MIN_TAKE = +process.env.MIN_TAKE_PCT || 1, SL_PCT = process.env.SL_PCT != null && process.env.SL_PCT !== "" ? +process.env.SL_PCT : 3, UNL_ON = process.env.UNLOAD !== "0", UNL_FRAC = +process.env.UNLOAD_FRAC || 0.8, UNL_MIN = +process.env.UNLOAD_MIN_USDT || 0.3, UNL_TTL = 120000, UNL_COOL = 45000, MIN_ER = process.env.MIN_ER != null && process.env.MIN_ER !== "" ? +process.env.MIN_ER : 0.3, MIN_TREND_VOL = +process.env.MIN_TREND_VOL || 1, CONFIRM_SEC = process.env.CONFIRM_SEC != null && process.env.CONFIRM_SEC !== "" ? +process.env.CONFIRM_SEC : 120, MAX_CHASE = +process.env.MAX_CHASE_PCT || 1.5, REC_PCT = Math.max(MIN_TAKE, +process.env.RECOVER_TAKE_PCT || 0.5), ARM = Math.max(MIN_TAKE, +process.env.BE_ARM_PCT || 0.5), TRAIL_R = +process.env.TRAIL_RATIO || 0.25, MIN_PLUS = Math.max(MIN_TAKE, +process.env.MIN_PLUS_PCT || 0.5), MIN_LEG_NOT = +process.env.MIN_LEG_USDT || 6;   // 90 % депозиту порівну на всі монети; нога не менше ~6 USDT номіналу
const STEP = +process.env.STEP_PCT || 0.5, LEV = +process.env.LEVERAGE || 3, USDT_PCT = +process.env.USDT_PCT || 10, MIN_TURN = (+process.env.MIN_TURN_M || 15) * 1e6, REPICK_MIN = +process.env.REPICK_MIN || 15;
const DEF = { sym: "", step: STEP, usdt: 5, lev: LEV };
const SLIP = 0.2;   // лімітна ціна входу не далі 0.2 % за тригером

function create(host) {
  const { bx, lsGet, lsSet, keys } = host;
  const now = () => Date.now(), sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const CFG = Object.assign({}, DEF, lsGet("an.cfg", {}));
  CFG.step = STEP; CFG.lev = LEV;
  const SYMS = () => (Array.isArray(CFG.syms) && CFG.syms.length ? CFG.syms : (CFG.sym ? [CFG.sym] : []));
  const saveCfg = () => lsSet("an.cfg", CFG);
  let running = !!lsGet("an.run", false);
  const ST = Object.assign({ since: 0, realized: 0, closed: 0 }, lsGet("an.st", {}));
  const saveSt = () => lsSet("an.st", ST);
  const LOG = lsGet("an.log", []);
  let logSaved = 0;
  function log(msg, cls) {
    LOG.unshift([now(), String(msg), cls || "info"]); LOG.length = Math.min(LOG.length, 120);
    if (now() - logSaved > 2000) { logSaved = now(); lsSet("an.log", LOG); }
    host.log && host.log(msg);
  }

  // ---------------- Bybit ----------------
  async function priv(method, p, params) {
    const call = () => bx(p, { method, query: method === "GET" ? params : null, body: method === "POST" ? params : null, auth: true });
    try { return await call(); } catch (e) { if (e.code === 10006) { await sleep(1500); return call(); } throw e; }
  }
  let chain = Promise.resolve();   // ордери по одному
  const post = (p, params) => { const r = chain.then(() => priv("POST", p, params)); chain = r.catch(() => {}).then(() => sleep(120)); return r; };
  const INST = {};
  async function inst(sym) {
    if (INST[sym]) return INST[sym];
    const r = await bx("/v5/market/instruments-info", { query: { category: "linear", symbol: sym } });
    const x = (r.list || [])[0]; if (!x) throw new Error("немає монети " + sym + " на Bybit");
    return (INST[sym] = { tick: x.priceFilter.tickSize, step: x.lotSizeFilter.qtyStep, minQty: +x.lotSizeFilter.minOrderQty, minNot: +(x.lotSizeFilter.minNotionalValue || 5), maxLev: +(x.leverageFilter && x.leverageFilter.maxLeverage) || 50 });
  }
  const decs = (s) => (String(s).split(".")[1] || "").length;
  const rnd = (v, step, mode) => { const s = +step, f = mode === "up" ? Math.ceil : Math.floor; return (f(v / s + (mode === "up" ? -1e-9 : 1e-9)) * s).toFixed(decs(step)); };
  function qtyFor(i, px, nt) {
    let q = +rnd((nt || CFG.usdt * CFG.lev) / px, i.step, "down");
    if (q < i.minQty) q = i.minQty;
    if (q * px < i.minNot) q = +rnd(i.minNot * 1.02 / px, i.step, "up");
    return q;
  }
  const short = (s) => s.replace(/USDT$/, "");
  const fmt = (v) => v == null || !Number.isFinite(+v) ? "—" : String(+(+v).toPrecision(6));
  const hasKeys = () => !!keys();

  // ---------------- стан ----------------
  const C = {};          // sym -> { hedge, levSet, last, prev:{Buy,Sell}, errAt:{} }
  const coin = (sym) => C[sym] || (C[sym] = { hedge: null, levSet: false, last: 0, prev: null, errAt: {} });
  const HELD = new Set(lsGet("an.held", []));   // монети, по яких ще можуть бути позиції — їх лімітки виходу веду далі
  const saveHeld = () => lsSet("an.held", [...HELD]);
  const VIEW = { rows: [], err: "" };
  let busy = false, timer = null, realAt = 0;
  const idxFor = (c, side) => (c.hedge ? (side === "Buy" ? 1 : 2) : 0);
  const errLog = (c, key, msg) => { if (!c.errAt[key] || now() - c.errAt[key] > 30000) { c.errAt[key] = now(); log(msg, "err"); } };

  async function ensureHedge(sym, c) {
    if (c.hedge != null) return;
    const r = await priv("GET", "/v5/position/list", { category: "linear", symbol: sym });
    c.hedge = (r.list || []).some(p => +p.positionIdx > 0);
    if (!c.hedge && !(r.list || []).some(p => +p.size > 0)) {   // one-way без позицій — перемикаю на Hedge (потрібні лонг і шорт одночасно)
      try { await post("/v5/position/switch-mode", { category: "linear", symbol: sym, mode: 3 }); c.hedge = true; log(`${short(sym)}: режим позицій Bybit перемкнено на Hedge`, "info"); } catch (e) { log(`${short(sym)}: не вдалося перемкнути на Hedge: ${e.message}`, "err"); }
    }
  }
  async function ensureLev(sym, c) {
    if (c.levSet) return;
    const i = await inst(sym), lev = String(Math.max(1, Math.min(CFG.lev, i.maxLev)));
    try { await post("/v5/position/set-leverage", { category: "linear", symbol: sym, buyLeverage: lev, sellLeverage: lev }); } catch (e) { if (e.code !== 110043) throw e; }
    c.levSet = true;
  }
  const cancel = async (sym, id) => { try { await post("/v5/order/cancel", { category: "linear", symbol: sym, orderId: id }); } catch (e) { /* уже немає */ } };

  // ---------------- авто: баланс -> залог, вибір найрухливішої монети ----------------
  let accAt = 0, EQ = 0, pickedAt = lsGet("an.pickedAt", 0);
  // скільки монет і який залог на ногу: TOTAL_PCT % балансу ділиться порівну на 2·N ніг (лонг+шорт на кожній монеті)
  const nCoins = () => Math.max(1, NMAX);   // N монет одночасно
  const TOTAL_M = +process.env.TOTAL_MARGIN_USDT || 25;   // МАРЖА на всі монети разом; на монету = TOTAL_M / NMAX, номінал позиції = маржа × плече (≤ макс. плеча монети)
  const WTS = (process.env.TRANCHE_WEIGHTS || "0.24,0.32,0.44").split(",").map(Number).filter(x => x > 0), WSUM = WTS.reduce((a, x) => a + x, 0) || 1;
  const TRANCHES = WTS.length, ADD2 = +process.env.ADD2_PCT || 3;   // вхід малий, перший добір більший, найдальший «крайній» добір — найбільший лот
  const MAX_POS = +process.env.MAX_POS_USDT || 25;   // жорстка стеля НОМІНАЛУ однієї позиції (вхід + добори), незалежно від плеча
  const posCap = (i) => MULT * Math.min(MAX_POS, TOTAL_M / Math.max(1, NMAX) * Math.max(1, Math.min(CFG.lev || 1, i.maxLev || 1))), sizesFor = (i) => { const cap = posCap(i); return WTS.map(w => cap * w / WSUM); };
  const filledOfS = (used, sz) => { let c = 0, n = 0; for (const x of sz) { c += x; if (used >= c * 0.85) n++; } return n; };
  const ENTRYPX = {};
  let MODE = ["buy", "sell"].includes(lsGet("an.mode", "both")) ? lsGet("an.mode", "both") : "both";   // напрям входів: both / buy (тільки лонги) / sell (тільки шорти)
  let MULT = [1, 2, 4].includes(+lsGet("an.mult", 1)) ? +lsGet("an.mult", 1) : 1;   // множник розміру позиції 1× / 2× / 4× (кнопки в панелі)
  if (!lsGet("an.sl.init", false)) { MULT = 1; lsSet("an.mult", 1); lsSet("an.sl.init", true); }   // разово при вмиканні стопа: розмір ×1 (кнопками можна змінити)
  const maxLeg = () => TOTAL_M / Math.max(1, NMAX) * WTS[0] / WSUM;   // маржа першого входу (для показу)
  const legUsdt = () => Math.max(1, +maxLeg().toFixed(2));
  async function refreshAcc() {
    if (now() - accAt < 30000) return; accAt = now();
    try { const w = await priv("GET", "/v5/account/wallet-balance", { accountType: "UNIFIED" }); const a = (w.list || [])[0] || {}; EQ = +a.totalEquity || EQ; if (EQ > 0) CFG.usdt = legUsdt(); } catch (e) { /* лишаю старе */ }
  }
  // скан «ось-ось пампить/дампить»: беру ліквідні монети, дивлюсь 5-хв свічки — обсяг останніх 2 свічок проти звичайного (прискорення) + стиснення діапазону перед цим (пружина). Без сплеску обсягу монету не торгую.
  const SCAN_N = +process.env.SCAN_N || 150, MIN_SPIKE = +process.env.MIN_SPIKE || 1.8, MIN_RANGE24 = +process.env.MIN_RANGE24_PCT || 6;
  // «важкі» монети й токенізовані акції/метали не торгую — вони не дають великих відсотків; можна доповнити змінною EXCLUDE (через кому)
  const EXCL = new Set(("BTC,ETH,BNB,XRP,SOL,ADA,DOGE,TRX,LTC,BCH,LINK,DOT,AVAX,XLM,HBAR,UNI,AAVE,ATOM,ETC,XMR,TON,SHIB,NEAR,APT,ARB,OP,FIL,INJ,SUI,TAO,HYPE,ZEC,XAU,XAG,NVDA,MSTR,SNDK,NBIS,KORU,SOXL,SOXS,TSLA,AAPL,COIN,MSFT,GOOGL,AMZN,META,SPX,NDX" + (process.env.EXCLUDE ? "," + process.env.EXCLUDE : "")).split(",").map(x => x.trim().toUpperCase()).filter(Boolean));
  const baseOf = (sym) => sym.replace(/USDT$/, "").replace(/^1000+/, "");
  async function scanHot(list) {
    const mean = (a) => a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0, out = [];
    for (let k = 0; k < list.length; k += 10) {
      await Promise.all(list.slice(k, k + 10).map(async (x) => {
        try {
          const r = await bx("/v5/market/kline", { query: { category: "linear", symbol: x.symbol, interval: "5", limit: 30 } });
          const c = (r.list || []).map(a => ({ h: +a[2], l: +a[3], c: +a[4], t: +a[6] }));   // найновіша спочатку
          if (c.length < 20 || !(c[0].c > 0)) return;
          const rec = c.slice(0, 2), prev = c.slice(2, 26), rg = (a) => mean(a.map(q => (q.h - q.l) / q.c * 100));
          const spike = mean(rec.map(q => q.t)) / (mean(prev.map(q => q.t)) || 1), tight = rg(c.slice(2, 8)) / (rg(prev) || 1), moved = Math.abs(c[0].c / c[2].c - 1) * 100;
          let path = 0; for (let k = 0; k < 11; k++) path += Math.abs(c[k].c - c[k + 1].c);
          const er = path > 0 ? Math.abs(c[0].c - c[11].c) / path : 0;   // ефективність руху за ~1 год (12×5хв): 1 = пряма в один бік, ~0 = пила
          out.push({ sym: x.symbol, spike, tight, moved, er, score: spike * (1 + Math.max(0, 1 - tight)) * (0.5 + er) });
        } catch (e) { /* пропускаю */ }
      }));
    }
    return out;
  }
  async function pickCoins(busy) {
    busy = busy || {};
    const t = await bx("/v5/market/tickers", { query: { category: "linear" } });
    const cand = (t.list || []).filter(x => x.symbol.endsWith("USDT") && +x.turnover24h >= MIN_TURN && +x.lastPrice > 0 && !EXCL.has(baseOf(x.symbol)) && (+x.highPrice24h / (+x.lowPrice24h || 1) - 1) * 100 >= MIN_RANGE24).sort((a, b) => +b.turnover24h - +a.turnover24h).slice(0, SCAN_N);   // тільки ті, що за добу ходять ≥ MIN_RANGE24 %
    if (!cand.length) return false;
    const all = await scanHot(cand), TR = new Map(all.map(h => [h.sym, h])), trendOk = (h) => !!h && h.er >= MIN_ER && h.spike >= MIN_TREND_VOL;   // тільки монети з трендом: рух в один бік (не пила) і об'єм не затухає
    const hot = all.filter(h => h.spike >= MIN_SPIKE && h.er >= MIN_ER).sort((a, b) => b.score - a.score);
    const N = nCoins(), old = SYMS(), keep = old.filter(sy => busy[sy]).slice(0, N);   // монети з відкритими ногами не міняю
    const rng = (x) => (+x.highPrice24h / (+x.lowPrice24h || 1) - 1) * 100;
    const warm = cand.slice().sort((a, b) => rng(b) - rng(a)).map(x => x.symbol).filter(sy => trendOk(TR.get(sy)));   // решта слотів — найрухливіші за добу (тригери маржу не займають, поки не спрацюють)
    const fill = [...hot.map(h => h.sym), ...warm].filter((sy, k, arr) => arr.indexOf(sy) === k && !keep.includes(sy)).slice(0, Math.max(0, N - keep.length));
    const next = [...keep, ...fill];
    pickedAt = now(); lsSet("an.pickedAt", pickedAt);
    if (next.join() !== old.join()) {
      CFG.syms = next; CFG.sym = next[0] || ""; saveCfg(); for (const c of Object.values(C)) c.levSet = false;
      for (const sy of old.filter(x => !next.includes(x))) {   // монета випала зі списку — знімаю її входи і тригери (позиції і тейки лишаю)
        try {
          for (const flt of [null, "StopOrder"]) { const od = (await priv("GET", "/v5/order/realtime", Object.assign({ category: "linear", symbol: sy, limit: 50 }, flt ? { orderFilter: flt } : {}))).list || []; for (const o of od) if (/^an_[eat]/.test(o.orderLinkId || "") && !o.reduceOnly) await cancel(sy, o.orderId); }
        } catch (e) { /* ок */ }
      }
      log(`🔥 Монети з тригерами (${next.length}; зі сплеском обсягу ${next.filter(sy => hot.some(q => q.sym === sy)).length}): ${next.map(sy => { const h = hot.find(q => q.sym === sy); return short(sy) + (h ? ` ×${h.spike.toFixed(1)}` : busy[sy] ? " (є позиція)" : ""); }).join(", ") || "немає"} · сплеск обсягу ≥ ×${MIN_SPIKE} за 5-хв свічками`, "ok");
    }
    return true;
  }

  // ---------------- розумний крок: з поточної волатильності монети (середній розмах 1-хв свічок) ----------------
  const SMART_K = +process.env.SMART_K || 1.5, STEP_MIN = +process.env.STEP_MIN || 0.15, STEP_MAX = +process.env.STEP_MAX || 2, MAXDD = +process.env.MAXDD_PCT || 10;
  const STEPS = {}, LEGSTEP = lsGet("an.legstep", {});
  async function smartStep(sym) {
    if (process.env.STEP_PCT) return +process.env.STEP_PCT;   // фіксований крок, якщо заданий вручну
    if (ANCHOR > 0) return ANCHOR;   // одна монета: якір і тейк по ANCHOR % (1 %)
    const m = STEPS[sym]; if (m && now() - m.at < 60000) return m.v;
    try {
      const r = await bx("/v5/market/kline", { query: { category: "linear", symbol: sym, interval: "1", limit: 30 } });
      const l = (r.list || []).map(k => (+k[2] - +k[3]) / +k[4] * 100).filter(Number.isFinite);
      if (l.length >= 10) { const avg = l.reduce((a, x) => a + x, 0) / l.length, v = +Math.max(STEP_MIN, Math.min(STEP_MAX, avg * SMART_K)).toFixed(2); STEPS[sym] = { v, at: now(), rng: +avg.toFixed(3) }; return v; }
    } catch (e) { /* лишаю попередній */ }
    return m ? m.v : STEP;
  }
  let paused = false;
  // фільтр BTC: нові входи й добори тільки в бік біткоїна (ціна BTC проти EMA на 5-хв свічках). Виходи з відкритих позицій фільтр не чіпає.
  const BTC_ON = process.env.BTC_FILTER !== "0", BTC_EMA = +process.env.BTC_EMA || 20, BTC_BAND = +process.env.BTC_BAND_PCT || 0.1;
  let btcDir = 0, btcAt = 0, btcTry = 0;   // 1 — вгору (тільки лонги), -1 — вниз (тільки шорти), 0 — ще невідомо (нічого нового)
  async function refreshBtc() {
    if (!BTC_ON || now() - btcTry < 15000) return; btcTry = now();
    try {
      const r = await bx("/v5/market/kline", { query: { category: "linear", symbol: "BTCUSDT", interval: "5", limit: 100 } });
      const cl = (r.list || []).map(k => +k[4]).filter(x => x > 0).reverse();   // від старої до нової
      if (cl.length < BTC_EMA) throw new Error("мало свічок BTC");
      const a = 2 / (BTC_EMA + 1), ema = cl.reduce((e, x) => e + a * (x - e), cl[0]), px = cl[cl.length - 1];
      const dir = px > ema * (1 + BTC_BAND / 100) ? 1 : px < ema * (1 - BTC_BAND / 100) ? -1 : btcDir;   // у вузькій смузі біля EMA напрям не міняю
      if (dir !== btcDir) log(`₿ BTC ${dir > 0 ? "вгору — нові входи й добори тільки в ЛОНГ" : "вниз — нові входи й добори тільки в ШОРТ"} (${fmt(px)} проти EMA${BTC_EMA} ${fmt(ema)})`, "ok");
      btcDir = dir; btcAt = now();
    } catch (e) { if (now() - btcAt > 120000) btcDir = 0; }   // даних про BTC нема понад 2 хв — нового не відкриваю
  }
  const btcOk = (L) => !BTC_ON || btcDir === (L ? 1 : -1);
  const PEAK = {}, EXITING = {}, HP = {}, HD = {}, HALF_ON = process.env.HALF_TAKE !== "0", HALF_PCT = +process.env.HALF_PCT || 1, HALF_FRAC = +process.env.HALF_FRAC || 0.5;
  // трейлінг-тейк: далекий ліміт (TAKE_FAR %), а коли рух дав ≥ ARM % і ціна відкотилась на TRAIL_R від піку — виходжу лімітом по краю стакана, але тільки в плюс (≥ MIN_PLUS %)
  function exitPx(key, leg, L, d, i, sym, bidPx, askPx, rec) {
    if (rec) return rnd(leg.avg * (1 + d * REC_PCT / 100), i.tick, L ? "up" : "down");   // після добору проти руху — швидкий вихід у плюс від середньої
    const last = c_last(sym), pk = PEAK[key] = L ? Math.max(PEAK[key] || 0, last, leg.avg) : Math.min(PEAK[key] || 1e18, last, leg.avg);
    const gain = d * (pk / leg.avg - 1) * 100, lock = leg.avg * (1 + d * Math.max(MIN_PLUS, gain * (1 - TRAIL_R)) / 100);
    if (gain >= ARM && (L ? last <= lock : last >= lock)) EXITING[key] = true;
    if (EXITING[key]) { const edge = L ? askPx : bidPx, floor = leg.avg * (1 + d * MIN_PLUS / 100); return rnd(L ? Math.max(edge || 0, floor) : Math.min(edge || 1e18, floor), i.tick, L ? "up" : "down"); }
    return rnd(leg.avg * (1 + d * TAKE_FAR / 100), i.tick, L ? "up" : "down");
  }
  const c_last = (sym) => (C[sym] && C[sym].last) || 0;
  // пробійний тригер входу: умовна лімітка за ANCHOR % від ціни (BUY вище, SELL нижче), слідує за ціною; поки є нога — тригерів нема
  const BRK = {};   // підтвердження пробою: { lvl — рівень, since — відколи ціна за рівнем }
  async function trigLeg(sym, c, i, S, L, d, anyLeg, trigs, entries, bidPx, askPx) {
    if (CONFIRM_SEC <= 0) for (const o of entries[S]) await cancel(sym, o.orderId);
    const tg = trigs[S];
    if (!running || paused || anyLeg || (MODE === "buy" && !L) || (MODE === "sell" && L) || !btcOk(L)) { for (const o of tg) await cancel(sym, o.orderId); if (CONFIRM_SEC > 0) { for (const o of entries[S]) await cancel(sym, o.orderId); if (BRK[sym + "|" + S]) BRK[sym + "|" + S].since = 0; } return; }   // режим «тільки BUY/SELL» — тригери протилежної сторони не ставлю
    const last = c.last; if (!(last > 0)) return;
    if (CONFIRM_SEC > 0) {   // вхід ТІЛЬКИ після підтвердження: ціна має тримається за рівнем CONFIRM_SEC секунд (кожен тік перевіряю), тоді maker-вхід PostOnly біля краю стакана; рівень слідує за ціною, поки пробою нема
      for (const o of tg) await cancel(sym, o.orderId);
      const key = sym + "|" + S, B = BRK[key] || (BRK[key] = {});
      const beyond = B.lvl && (L ? last >= B.lvl : last <= B.lvl);
      if (!beyond || d * (last / B.lvl - 1) * 100 > MAX_CHASE) {   // ціна не за рівнем (або втекла надто далеко) — підтвердження скидаю, рівень перераховую від поточної ціни
        B.since = 0; B.lvl = rnd(last * (1 + d * ANCHOR / 100), i.tick, L ? "up" : "down");
        for (const o of entries[S]) await cancel(sym, o.orderId); return;
      }
      if (!B.since) B.since = now();
      if (now() - B.since < CONFIRM_SEC * 1000) { for (const o of entries[S]) await cancel(sym, o.orderId); return; }
      const edge = L ? bidPx : askPx; if (!(edge > 0)) return;
      const px = rnd(L ? edge * (1 - 0.0005) : edge * (1 + 0.0005), i.tick, L ? "down" : "up");
      const cur = entries[S][0];
      if (cur && Math.abs(+cur.price - +px) < +i.tick * 3) return;   // заявка вже стоїть біля краю — лишаю (щоб не втрачати чергу)
      for (const o of entries[S]) await cancel(sym, o.orderId);
      await ensureLev(sym, c);
      try { await post("/v5/order/create", { category: "linear", symbol: sym, side: S, orderType: "Limit", price: px, timeInForce: "PostOnly", qty: String(qtyFor(i, +px, sizesFor(i)[0])), positionIdx: idxFor(c, S), orderLinkId: "an_e" + now() + Math.floor(Math.random() * 1e4) }); }
      catch (e) { errLog(c, "e" + S, `${short(sym)}: вхід ${L ? "BUY" : "SELL"} @ ${px}: ${e.message}`); }
      return;
    }
    const trig = rnd(last * (1 + d * ANCHOR / 100), i.tick, L ? "up" : "down"), price = rnd(+trig * (1 + d * ESLIP / 100), i.tick, L ? "down" : "up");
    for (let k = 1; k < tg.length; k++) await cancel(sym, tg[k].orderId);
    const en = tg[0];
    if (!en) {
      await ensureLev(sym, c);
      try { await post("/v5/order/create", { category: "linear", symbol: sym, side: S, orderType: "Limit", price, timeInForce: "GTC", qty: String(qtyFor(i, +trig, sizesFor(i)[0])), triggerPrice: trig, triggerDirection: L ? 1 : 2, triggerBy: "LastPrice", positionIdx: idxFor(c, S), orderLinkId: "an_t" + now() + Math.floor(Math.random() * 1e4) }); }
      catch (e) { errLog(c, "t" + S, `${short(sym)}: тригер ${L ? "BUY" : "SELL"} @ ${trig}: ${e.message}`); }
    } else if (Math.abs(+en.triggerPrice - +trig) >= Math.max(+i.tick * 2, +trig * FOLLOW / 100) && now() - (+en.createdTime || 0) > 4000) {
      try { await post("/v5/order/amend", { category: "linear", symbol: sym, orderId: en.orderId, triggerPrice: trig, price }); } catch (e) { /* спрацював */ }
    }
  }

  // стоп-лосс на біржі (ринковий, на всю позицію): повна позиція — SL_PCT % від середньої; неповна — SL_PCT % за рівнем крайнього добору від входу. Тільки наближається, ніколи не відсувається.
  async function guardStop(sym, c, i, S, L, d, leg, key) {
    if (!(SL_PCT > 0)) return false;
    const full = filledOfS(leg.size * leg.avg, sizesFor(i)) >= TRANCHES;
    let sl = full ? leg.avg * (1 - d * SL_PCT / 100) : (ENTRYPX[key] || leg.avg) * (1 - d * (ADD2 + SL_PCT) / 100);
    if (leg.sl > 0) sl = L ? Math.max(sl, leg.sl) : Math.min(sl, leg.sl);
    const px = rnd(sl, i.tick, L ? "up" : "down");
    if (L ? c.last <= +px : c.last >= +px) {   // ціна вже за стопом — біржа такий стоп не прийме, закриваю ринком одразу
      try { await post("/v5/order/create", { category: "linear", symbol: sym, side: L ? "Sell" : "Buy", orderType: "Market", qty: String(leg.size), reduceOnly: true, positionIdx: leg.idx, orderLinkId: "an_s" + now() + Math.floor(Math.random() * 1e4) }); log(`${short(sym)}: 🛑 СТОП — ціна вже за ${px}, закриваю ${L ? "лонг" : "шорт"} ринком`, "err"); }
      catch (e) { errLog(c, "s" + S, `${short(sym)}: стоп ринком: ${e.message}`); }
      return true;
    }
    if (leg.sl > 0 && Math.abs(leg.sl - +px) < +i.tick / 2) return false;
    try { await post("/v5/position/trading-stop", { category: "linear", symbol: sym, positionIdx: leg.idx, stopLoss: px, tpslMode: "Full", slOrderType: "Market", slTriggerBy: "LastPrice" }); log(`${short(sym)}: 🛡 стоп ${L ? "лонг" : "шорт"} @ ${px} (середня ${fmt(leg.avg)})`, "info"); }
    catch (e) { if (e.code !== 34040) errLog(c, "s" + S, `${short(sym)}: НЕ вдалося поставити стоп @ ${px}: ${e.message}`); }
    return false;
  }
  async function logClosed(sym, L) {
    let res = "результат дивись у Bybit";
    try { await sleep(1500); const r = await priv("GET", "/v5/position/closed-pnl", { category: "linear", symbol: sym, limit: 1 }); const x = (r.list || [])[0]; if (x && now() - +x.updatedTime < 60000) res = `останнє закриття ${+x.closedPnl >= 0 ? "+" : ""}${(+x.closedPnl).toFixed(4)} USDT`; } catch (e) { /* ок */ }
    log(`${short(sym)}: ${L ? "лонг" : "шорт"} закрито, ${res} — шукаю новий пробій`, "ok");
  }

  // ---------------- один цикл (кожні 3 с): нейтральний хедж ----------------
  async function tick() {
    if (busy || !hasKeys()) return; busy = true;
    try {
      await refreshAcc();
      await refreshBtc();
      if (running && !SYMS().length && now() - pickedAt > 60000) await pickCoins(Object.fromEntries([...HELD].map(x => [x, true])));
      const syms = [...new Set([...SYMS(), ...HELD].filter(Boolean))];
      if (!syms.length) { VIEW.rows = []; return; }
      const tk = await bx("/v5/market/tickers", { query: { category: "linear" } });
      const last = {}, bid = {}, ask = {}; for (const x of tk.list || []) if (syms.includes(x.symbol)) { last[x.symbol] = +x.lastPrice; bid[x.symbol] = +x.bid1Price; ask[x.symbol] = +x.ask1Price; }
      const pr = await priv("GET", "/v5/position/list", { category: "linear", settleCoin: "USDT", limit: 200 });
      const fetchAll = async (filter) => { const out = []; let cursor; for (let pg = 0; pg < 10; pg++) { const r = await priv("GET", "/v5/order/realtime", Object.assign({ category: "linear", settleCoin: "USDT", limit: 50, cursor }, filter ? { orderFilter: filter } : {})); out.push(...(r.list || [])); cursor = r.nextPageCursor; if (!cursor) break; } return out; };
      const allOd = await fetchAll(), allSo = await fetchAll("StopOrder");   // усі заявки двома запитами (а не по монеті) — щоб не впертись у ліміти Bybit на 50 монетах
      const rows = [], busyNow = {};
      if (EQ > 0) {   // запобіжник на весь рахунок: сума відкритих мінусів усіх ніг > MAXDD % балансу — нові ноги на паузу
        const dd = -(pr.list || []).filter(p => +p.size > 0 && syms.includes(p.symbol)).reduce((a, p) => a + (+p.unrealisedPnl < 0 ? +p.unrealisedPnl : 0), 0) / EQ * 100;
        if (!paused && dd >= MAXDD) { paused = true; log(`⛔ Запобіжник: відкритий мінус ${dd.toFixed(1)}% балансу ≥ ${MAXDD}% — нові ноги не відкриваю, чекаю повернення ціни`, "err"); }
        else if (paused && dd < MAXDD / 2) { paused = false; log(`✅ Запобіжник знято: мінус ${dd.toFixed(1)}% балансу`, "ok"); }
      }
      ULEG.length = 0;
      for (const sym of syms) {
        const c = coin(sym), px = last[sym]; c.last = px || c.last; if (!c.last) continue;
        const i = await inst(sym), mine = SYMS().includes(sym);
        const legs = { Buy: null, Sell: null };
        for (const p of pr.list || []) if (p.symbol === sym && +p.size > 0) legs[p.side] = { size: +p.size, avg: +p.avgPrice, upnl: +p.unrealisedPnl || 0, idx: +p.positionIdx || 0, sl: +p.stopLoss || 0 };
        const od = allOd.filter(o => o.symbol === sym);
        const entries = { Buy: [], Sell: [] }, exits = { Buy: [], Sell: [] };   // exits[S] — виходи ноги S
        for (const o of od) {
          if (!/^an_/.test(o.orderLinkId || "")) continue;
          if (o.reduceOnly) exits[o.side === "Sell" ? "Buy" : "Sell"].push(o);   // Sell reduce-only закриває лонг
          else if (!(+o.triggerPrice > 0)) entries[o.side].push(o);
        }
        const trigs = { Buy: [], Sell: [] };
        if (mine) { const so = allSo.filter(o => o.symbol === sym); for (const o of so) if (/^an_t/.test(o.orderLinkId || "") && !o.reduceOnly) trigs[o.side].push(o); }
        if (mine || legs.Buy || legs.Sell) HELD.add(sym);
        const step = await smartStep(sym);
        const prev = c.prev; c.prev = { Buy: !!legs.Buy, Sell: !!legs.Sell };
        await ensureHedge(sym, c);
        busyNow[sym] = !!(legs.Buy || legs.Sell);
        for (const S of ["Buy", "Sell"]) {
          const L = S === "Buy", d = L ? 1 : -1, leg = legs[S], key = sym + "|" + S;
          if (leg) {
            if (!prev || !prev[S]) { LEGSTEP[key] = step; lsSet("an.legstep", LEGSTEP); delete PEAK[key]; delete EXITING[key]; delete HP[key]; delete HD[key]; ENTRYPX[key] = leg.avg; log(mine ? `${short(sym)}: ${L ? "🟢 лонг" : "🔴 шорт"} ПРОБІЙ ${leg.size} @ ${fmt(leg.avg)} · трейлінг-тейк (старт +${ARM}%, відкат ${TRAIL_R * 100}% від піку, мін. плюс +${MIN_PLUS}%)` : `${short(sym)}: ${L ? "🟢 лонг" : "🔴 шорт"} ${leg.size} @ ${fmt(leg.avg)} · тейк +${step}% @ ${fmt(leg.avg * (1 + d * step / 100))}`, "ok"); }
            for (const o of entries[S]) if (!(mine && /^an_a/.test(o.orderLinkId || ""))) await cancel(sym, o.orderId);   // нога є — другу заявку входу знімаю (добір лишаю)
            if (await guardStop(sym, c, i, S, L, d, leg, key)) continue;
            const st = Math.max(MIN_TAKE, LEGSTEP[key] || step), price = mine ? exitPx(key, leg, L, d, i, sym, bid[sym], ask[sym], filledOfS(leg.size * leg.avg, sizesFor(i)) >= 2) : rnd(leg.avg * (1 + d * st / 100), i.tick, L ? "up" : "down"), ex = exits[S];
            if (mine) {   // добір ПРОТИ руху: PostOnly-лімітка на ADD_PCT % гірше за вхід (знижує середню → вихід у плюс швидший); частин ≤ TRANCHES, номінал ≤ MAX_POS
              const used = leg.size * leg.avg, sz = sizesFor(i), filled = Math.max(1, filledOfS(used, sz)), nxt = sz[filled] || 0, ref = ENTRYPX[key] || leg.avg;   // used — номінал позиції; filled — скільки частин набрано
              const canAdd = running && !paused && btcOk(L) && filled >= 1 && filled < TRANCHES && used + nxt <= posCap(i) * 1.05, lvl = filled >= 2 ? ADD2 : ADD_PCT;   // 1-й добір на ADD_PCT %, «крайній» на ADD2_PCT % від входу
              const adds = entries[S].filter(o => /^an_a/.test(o.orderLinkId || "")), edge = L ? bid[sym] : ask[sym];
              const at = rnd(L ? Math.min(ref * (1 - lvl / 100), (edge || 1e18) * 0.9995) : Math.max(ref * (1 + lvl / 100), (edge || 0) * 1.0005), i.tick, L ? "down" : "up");   // запас 0.05% від краю стакана: на швидкому русі застаріла ціна не перетинає книгу і PostOnly не відхиляється
              for (const o of trigs[S]) await cancel(sym, o.orderId);
              for (let k = canAdd ? 1 : 0; k < adds.length; k++) await cancel(sym, adds[k].orderId);
              if (canAdd && !adds.length && edge > 0) {
                try { await post("/v5/order/create", { category: "linear", symbol: sym, side: S, orderType: "Limit", price: at, timeInForce: "PostOnly", qty: String(qtyFor(i, +at, nxt)), positionIdx: idxFor(c, S), orderLinkId: "an_a" + now() + Math.floor(Math.random() * 1e4) }); log(`${short(sym)}: ${filled >= 2 ? "КРАЙНІЙ добір" : "добір"} ${L ? "лонг" : "шорт"} @ ${at} лотом ${nxt.toFixed(1)} USDT (номінал зараз ${used.toFixed(1)} з ${posCap(i).toFixed(0)}) — вихід +${REC_PCT}% від середньої`, "info"); }
                catch (e) { errLog(c, "a" + S, `${short(sym)}: добір @ ${at}: ${e.message}`); }
              } else if (canAdd && adds.length && Math.abs(+adds[0].price - +at) >= +i.tick * 2 && +at !== +adds[0].price && !(L ? +at > +adds[0].price : +at < +adds[0].price)) { try { await post("/v5/order/amend", { category: "linear", symbol: sym, orderId: adds[0].orderId, price: at }); } catch (e) { /* виконався */ } }
            }
            // виходи: (1) половина позиції — фіксований maker-тейк HALF_PCT % заздалегідь (дрібні рухи гарантовано в плюс); (2) решта — трейлінг/швидкий вихід
            const isH = (o) => /^an_h/.test(o.orderLinkId || ""), isU = (o) => /^an_u/.test(o.orderLinkId || ""), exU = ex.filter(isU), exH = ex.filter(isH), exT = ex.filter(o => !isH(o) && !isU(o));
            const ul = exU.length ? +exU[0].qty : 0, sz = Math.max(0, leg.size - ul);   // частина позиції під розвантаження (an_u) — тейки рахую від решти
            if (mine) ULEG.push({ sym, S, L, d, leg, i, c, key, exU, ex });
            if (UNL[key] && !exU.length) { delete UNL[key]; ULAST = now(); refreshPnl(true); }   // розвантаження виконалось/знялось — оновлюю реалізований результат
            const rec = mine && filledOfS(leg.size * leg.avg, sizesFor(i)) >= 2;   // після добору проти руху — один швидкий вихід на весь обсяг
            if (mine) { if (exH.length) HP[key] = true; else if (HP[key]) HD[key] = true; }
            let hq = 0;
            if (mine && HALF_ON && !rec && !HD[key]) { hq = exH.length ? +exH[0].qty : +rnd(sz * HALF_FRAC, i.step, "down"); if (!(hq >= i.minQty) || sz - hq < i.minQty - 1e-12) hq = 0; }
            for (const o of exH) if (!hq) await cancel(sym, o.orderId);
            for (let k = 1; k < exH.length; k++) await cancel(sym, exH[k].orderId);
            if (hq) {
              const ph = rnd(leg.avg * (1 + d * HALF_PCT / 100), i.tick, L ? "up" : "down");
              if (!exH.length) { try { await post("/v5/order/create", { category: "linear", symbol: sym, side: L ? "Sell" : "Buy", orderType: "Limit", qty: String(hq), price: ph, timeInForce: "GTC", reduceOnly: true, positionIdx: leg.idx, orderLinkId: "an_h" + now() + Math.floor(Math.random() * 1e4) }); HP[key] = true; } catch (e) { errLog(c, "h" + S, `${short(sym)}: половинний тейк @ ${ph}: ${e.message}`); hq = 0; HD[key] = true; } }
              else if (Math.abs(+exH[0].price - +ph) >= +i.tick / 2) { try { await post("/v5/order/amend", { category: "linear", symbol: sym, orderId: exH[0].orderId, price: ph }); } catch (e) { /* виконалась */ } }
            }
            const tq = +rnd(Math.max(0, sz - hq), i.step, "down") || sz;   // решта (якщо половина виконалась — leg.size вже менший)
            for (let k = 1; k < exT.length; k++) await cancel(sym, exT[k].orderId);   // зайві виходи
            if (!exT.length && tq >= i.minQty) {
              try { await post("/v5/order/create", { category: "linear", symbol: sym, side: L ? "Sell" : "Buy", orderType: "Limit", qty: String(tq), price, timeInForce: "GTC", reduceOnly: true, positionIdx: leg.idx, orderLinkId: "an_x" + now() + Math.floor(Math.random() * 1e4) }); }
              catch (e) { if (e.code !== 110017) errLog(c, "x" + S, `${short(sym)}: лімітка тейка: ${e.message}`); }
            } else if (exT.length && tq >= i.minQty && (Math.abs(+exT[0].price - +price) >= +i.tick / 2 || Math.abs(+exT[0].qty - tq) > 1e-9)) {
              try { await post("/v5/order/amend", { category: "linear", symbol: sym, orderId: exT[0].orderId, price, qty: String(tq) }); } catch (e) { /* виконалась */ }
            }
          } else {
            if (prev && prev[S] && mine) { await logClosed(sym, L); refreshPnl(true); }
            for (const o of exits[S]) await cancel(sym, o.orderId);   // позиції нема — залишок reduce-only зайвий
            if (mine) await trigLeg(sym, c, i, S, L, d, !!(legs.Buy || legs.Sell), trigs, entries, bid[sym], ask[sym]);
          }
        }
        rows.push({ sym, last: c.last, up: trigs.Buy[0] ? +trigs.Buy[0].triggerPrice : (entries.Buy[0] ? +entries.Buy[0].price : ((BRK[sym + "|Buy"] || {}).lvl || null)), dn: trigs.Sell[0] ? +trigs.Sell[0].triggerPrice : (entries.Sell[0] ? +entries.Sell[0].price : ((BRK[sym + "|Sell"] || {}).lvl || null)), hi: 0, lo: 0, step,
          pos: ["Buy", "Sell"].filter(S => legs[S]).map(S => ({ side: S, size: legs[S].size, avg: legs[S].avg, upnl: legs[S].upnl, exit: exits[S][0] ? +exits[S][0].price : legs[S].avg * (1 + (S === "Buy" ? 1 : -1) * (LEGSTEP[sym + "|" + S] || step) / 100), lock: null, beOn: false, trail: null })) });
        if (!mine && !legs.Buy && !legs.Sell && !od.some(o => /^an_/.test(o.orderLinkId || ""))) HELD.delete(sym);
      }
      if (running && UNL_ON) await unloadStep(bid, ask);
      if (running && (SYMS().length > nCoins() || now() - pickedAt > REPICK_MIN * 60000)) await pickCoins(busyNow);   // добираю монети до N / оновлюю вільні
      VIEW.rows = rows; VIEW.err = ""; saveHeld();
      await refreshPnl(false);
    } catch (e) { VIEW.err = e.message; if (!tick.last || now() - tick.last > 30000) { tick.last = now(); log("Цикл: " + e.message, "err"); } }
    finally { busy = false; }
  }
  // РОЗВАНТАЖЕННЯ: прибуток від закритих тейків (з моменту деплою) = «банк»; з нього частинами (maker-лімітом PostOnly reduce-only, без ринкових) закриваю найгіршу збиткову позицію, щоб сума по рахунку не йшла в мінус
  const ULEG = [], UNL = {}; let ULAST = 0;
  async function unloadStep(bidM, askM) {
    if (ST.since && lsGet("an.ub", null) == null) lsSet("an.ub", ST.realized || 0);
    const base = +lsGet("an.ub", 0) || 0, bank = Math.max(0, (ST.realized || 0) - base), allowed = bank * UNL_FRAC;
    const act = ULEG.find(x => x.exU.length);   // одне розвантаження за раз
    if (act) {
      const o = act.exU[0], edge = act.L ? askM[act.sym] : bidM[act.sym], q = +o.qty, perU = act.d * (act.leg.avg - edge);
      if (!(edge > 0)) return;
      if (now() - (+o.createdTime || now()) > UNL_TTL || perU * q > allowed * 1.15 + 1e-9) { await cancel(act.sym, o.orderId); return; }   // не виконалось довго або збиток виріс понад банк — знімаю
      const px = rnd(edge, act.i.tick, act.L ? "up" : "down");
      if (Math.abs(+o.price - +px) >= +act.i.tick * 2) { try { await post("/v5/order/amend", { category: "linear", symbol: act.sym, orderId: o.orderId, price: px }); } catch (e) { /* виконалась */ } }
      return;
    }
    if (now() - ULAST < UNL_COOL || allowed < UNL_MIN) return;
    const cands = ULEG.filter(x => x.leg.upnl < 0 && !(UNL[x.key] && now() - UNL[x.key] < UNL_COOL)).sort((a, b) => a.leg.upnl - b.leg.upnl);
    for (const x of cands) {
      const edge = x.L ? askM[x.sym] : bidM[x.sym]; if (!(edge > 0)) continue;
      const perU = x.d * (x.leg.avg - edge); if (!(perU > 0)) continue;   // вже не в збитку по цій ціні
      let q = Math.min(x.leg.size, allowed / perU); q = +rnd(q, x.i.step, "down");
      const rest = x.leg.size - q;
      if (rest * edge < x.i.minNot * 1.02) { if (x.leg.size * perU <= allowed) q = x.leg.size; else q = +rnd(Math.max(0, x.leg.size - x.i.minNot * 1.02 / edge), x.i.step, "down"); }
      if (!(q >= x.i.minQty) || q * edge < x.i.minNot * 1.02) continue;   // банку ще замало на осмислену частину — чекаю
      const px = rnd(edge, x.i.tick, x.L ? "up" : "down");
      for (const o of x.ex) await cancel(x.sym, o.orderId);   // тейки перевиставлю наступного тіку вже від решти позиції
      try {
        await post("/v5/order/create", { category: "linear", symbol: x.sym, side: x.L ? "Sell" : "Buy", orderType: "Limit", qty: String(q), price: px, timeInForce: "PostOnly", reduceOnly: true, positionIdx: x.leg.idx, orderLinkId: "an_u" + now() + Math.floor(Math.random() * 1e4) });
        UNL[x.key] = now(); log(`${short(x.sym)}: ♻️ розвантаження ${x.L ? "лонга" : "шорта"} ${q} з ${x.leg.size} @ ${px} — збиток ≈${(q * perU).toFixed(2)} USDT покриває банк тейків ${bank.toFixed(2)} USDT`, "info");
      } catch (e) { errLog(x.c, "u" + x.S, `${short(x.sym)}: розвантаження @ ${px}: ${e.message}`); }
      return;
    }
  }
  async function refreshPnl(force) {
    if (!ST.since || (!force && now() - realAt < 30000)) return; realAt = now();
    try {
      let sum = 0, n = 0, cursor;
      for (let page = 0; page < 10; page++) {
        const r = await priv("GET", "/v5/position/closed-pnl", { category: "linear", startTime: ST.since, limit: 100, cursor });
        for (const x of r.list || []) if (HELD.has(x.symbol) || SYMS().includes(x.symbol)) { sum += +x.closedPnl || 0; n++; }
        cursor = r.nextPageCursor; if (!cursor) break;
      }
      ST.realized = +sum.toFixed(4); ST.closed = n; saveSt();
    } catch (e) { /* наступного разу */ }
  }

  // ---------------- керування ----------------
  function setCfg(o) {
    if (!o) return;
    if (typeof o.sym === "string") { const s = o.sym.trim().toUpperCase().replace(/[^A-Z0-9]/g, ""); if (s) CFG.sym = /USDT$/.test(s) ? s : s + "USDT"; }
    for (const k of ["step", "usdt", "lev"]) if (o[k] != null && o[k] !== "" && Number.isFinite(Number(o[k]))) CFG[k] = Number(o[k]);
    CFG.step = Math.max(0.05, Math.min(20, CFG.step)); CFG.usdt = Math.max(1, CFG.usdt); CFG.lev = Math.max(1, Math.min(100, Math.round(CFG.lev)));
    if (+process.env.LEVERAGE > 0) CFG.lev = +process.env.LEVERAGE;
    for (const c of Object.values(C)) c.levSet = false;
    saveCfg();
  }
  async function start() {
    if (!hasKeys()) return "Немає BYBIT_API_KEY / BYBIT_API_SECRET у Railway → Variables";
    try { await refreshAcc(); await pickCoins(Object.fromEntries([...HELD].map(x => [x, true]))); if (!SYMS().length) log("Поки немає монет зі сплеском обсягу — шукаю далі кожні " + REPICK_MIN + " хв", "info"); for (const sy of SYMS()) await inst(sy); } catch (e) { return e.message; }
    running = true; lsSet("an.run", true);
    if (!ST.since) { ST.since = now(); saveSt(); }
    for (const sy of SYMS()) HELD.add(sy); saveHeld();
    log(`СТАРТ (нейтральний хедж): ${SYMS().map(short).join(", ")} · лонг і шорт одночасно · крок/тейк за волатильністю (${STEP_MIN}–${STEP_MAX}%) · ${TOTAL_PCT}% балансу порівну: ${CFG.usdt} USDT на ногу × плече ${CFG.lev}`, "ok");
    tick().catch(() => {});
    return "Запущено: " + SYMS().map(short).join(", ");
  }
  async function stop() {
    running = false; lsSet("an.run", false);
    for (const sym of [...HELD]) {   // знімаю тільки якорі; позиції і їх тейк-лімітки лишаються
      try { const od = (await priv("GET", "/v5/order/realtime", { category: "linear", symbol: sym, limit: 50 })).list || []; for (const o of od) if (/^an_[ea]/.test(o.orderLinkId || "")) await cancel(sym, o.orderId); const so = (await priv("GET", "/v5/order/realtime", { category: "linear", symbol: sym, orderFilter: "StopOrder", limit: 50 })).list || []; for (const o of so) if (/^an_t/.test(o.orderLinkId || "")) await cancel(sym, o.orderId); } catch (e) { /* ок */ }
    }
    log("СТОП: заявки входу зняті. Відкриті ноги лишаються з лімітками тейка — закриваються тільки в плюс.", "info");
    return "Зупинено";
  }
  function view() {
    const unreal = VIEW.rows.reduce((a, r) => a + r.pos.reduce((b, p) => b + (p.upnl || 0), 0), 0);
    return { running, cfg: Object.assign({ pickSym: SYMS()[0] || "" }, CFG), rows: VIEW.rows, cand: [], err: VIEW.err, paused, step: (VIEW.rows[0] && VIEW.rows[0].step) || STEP,
      mode: MODE, mult: MULT, posCap: +(MULT * Math.min(MAX_POS, TOTAL_M / Math.max(1, NMAX) * (CFG.lev || 1))).toFixed(1), pnl: { since: ST.since, realized: ST.realized || 0, unreal: +unreal.toFixed(4), total: +((ST.realized || 0) + unreal).toFixed(4), closed: ST.closed || 0 }, log: LOG.slice(0, 60) };
  }
  timer = setInterval(() => { tick().catch(() => {}); }, 3000);
  function setMult(m) { m = +m; if (![1, 2, 4].includes(m)) return "Множник: 1, 2 або 4"; MULT = m; lsSet("an.mult", m); log(`Розмір позиції ×${m} (стеля ${MAX_POS * m} USDT номіналу на монету; діє для нових входів і добирів)`, "info"); return "Розмір позиції ×" + m; }
  function setMode(m) { if (!["both", "buy", "sell"].includes(m)) return "Режим: both, buy або sell"; MODE = m; lsSet("an.mode", m); log(m === "both" ? "Режим: BUY і SELL (обидва напрямки)" : m === "buy" ? "Режим: ТІЛЬКИ BUY — нові входи лише в лонг (шорт-тригери знімаю; відкриті позиції веду як раніше)" : "Режим: ТІЛЬКИ SELL — нові входи лише в шорт (лонг-тригери знімаю; відкриті позиції веду як раніше)", "info"); return "Режим: " + m; }
  return { start, stop, setCfg: () => {}, setMult, setMode, view };
}

module.exports = { create };
