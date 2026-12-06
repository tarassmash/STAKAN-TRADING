// ПРОСТИЙ НЕЙТРАЛЬНИЙ ПРОБІЙНИЙ БОТ (Bybit USDT-перпетуали).
// Пробій: Buy Stop Limit над максимумом і Sell Stop Limit під мінімумом. Спрацював один — другий знімаю.
// Позиція: тейк reduce-only лімітом, стоп-лосс на біржі (ринковий). Закрилась — тригери ставляться знову.
// Жодних доборів, фільтрів, хеджів і розвантажень.
"use strict";

const DEF = { usdt: 10, look: 1, take: 1.5, stop: 1, trail: 0.5, add: 2 };
const LIMITS = { usdt: [5, 100], look: [0.5, 200], trail: [0, 10], take: [0.3, 20], stop: [0.3, 10], add: [0, 10] };
const HARD_GAP = 0.5;        // аварійний ринковий стоп на стільки % далі за лімітний
const SLIP = 0.2;            // лімітна ціна входу не далі 0.2 % за тригером

function create(host) {
  const { bx, lsGet, lsSet, keys } = host;
  // мітка ордерів цього бота; другий такий самий бот на тому ж акаунті має іншу і займає інші монети
  const TAG = process.env.BOT_TAG || "br";
  const RE_MINE = new RegExp(`^${TAG}_`), RE_E = new RegExp(`^${TAG}_e`), RE_X = new RegExp(`^${TAG}_x`);
  const isTwin = (o) => /^(br|gg)_/.test(o.orderLinkId || "") && !RE_MINE.test(o.orderLinkId);
  const now = () => Date.now(), sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const LEV = +process.env.LEVERAGE || 5, TICK_MS = +process.env.TICK_MS || 3000;
  const CFG = Object.assign({}, DEF, lsGet("br.cfg", {}));
  let running = !!lsGet("br.run", false), coins = lsGet("br.coins", []), pickedAt = 0, busy = false, cleaned = false;
  if (!lsGet("br.add2", false)) { CFG.add = 2; lsSet("br.cfg", CFG); lsSet("br.add2", true); }   /* разово: добір при відході на 2% від входу */
  if (!CFG.coin) { running = false; lsSet("br.run", false); }   // без вписаної монети не торгую
  const OPEN = lsGet("br.open", {});   // "SYM|Buy" -> { at }
  const ST = Object.assign({ realized: 0, wins: 0, losses: 0 }, lsGet("br.st2", {}));
  ST.seen = ST.seen || [];
  const LOG = lsGet("br.log", []);
  const VIEW = { rows: [], err: "" };
  const TR = lsGet("br.trades", []);   // журнал угод для статистики
  const HL = {};
  if (!lsGet("br.look1", false)) { CFG.look = 1; lsSet("br.cfg", CFG); lsSet("br.look1", true); }
  // рівні пробою: максимум і мінімум за останні CFG.look хвилин
  async function levels(sym) {
    const c = HL[sym];
    if (c && now() - c.at < (CFG.look < 1 ? 2000 : 5000) && c.look === CFG.look) return c;
    let hi, lo;
    if (CFG.look < 1) {   // менше хвилини: рівні з угод ринку за останні секунди
      const t = ((await bx("/v5/market/recent-trade", { query: { category: "linear", symbol: sym, limit: 1000 } })).list || []).filter(x => +x.time >= now() - CFG.look * 60000).map(x => +x.price);
      hi = t; lo = t;
    } else {
      const k = (await bx("/v5/market/kline", { query: { category: "linear", symbol: sym, interval: "1", limit: Math.round(CFG.look) + 1 /* попередні хвилини + поточна */ } })).list || [];
      hi = k.map(x => +x[2]); lo = k.map(x => +x[3]);
    }
    if (!hi.length) return null;
    return (HL[sym] = { at: now(), look: CFG.look, hh: Math.max(...hi), ll: Math.min(...lo) });
  }
  if (!lsGet("br.look05", false)) { CFG.look = 0.5; lsSet("br.cfg", CFG); lsSet("br.look05", true); }
  const INST = {}, MODE = {}, LEVSET = {}, ERRAT = {};
  const save = () => { lsSet("br.coins", coins); lsSet("br.open", OPEN); lsSet("br.st2", ST); };
  function log(msg, cls) { LOG.unshift([now(), String(msg), cls || "info"]); LOG.length = Math.min(LOG.length, 150); lsSet("br.log", LOG); host.log && host.log(msg); }
  const errLog = (key, msg) => { if (!ERRAT[key] || now() - ERRAT[key] > 60000) { ERRAT[key] = now(); log(msg, "err"); } };
  const short = (s) => s.replace(/USDT$/, "");

  async function priv(method, p, params) {
    const call = () => bx(p, { method, query: method === "GET" ? params : null, body: method === "POST" ? params : null, auth: true });
    try { return await call(); } catch (e) { if (e.code === 10006) { await sleep(1500); return call(); } throw e; }
  }
  let chain = Promise.resolve();   // ордери по одному
  const post = (p, params) => { const r = chain.then(() => priv("POST", p, params)); chain = r.catch(() => {}).then(() => sleep(120)); return r; };
  const cancel = async (sym, orderId) => { try { await post("/v5/order/cancel", { category: "linear", symbol: sym, orderId }); } catch (e) { /* уже немає */ } };
  async function all(p, params) { const out = []; let cursor; for (let k = 0; k < 10; k++) { const r = await priv("GET", p, Object.assign({ category: "linear", settleCoin: "USDT", limit: 50, cursor }, params)); out.push(...(r.list || [])); cursor = r.nextPageCursor; if (!cursor) break; } return out; }

  async function inst(sym) {
    if (INST[sym]) return INST[sym];
    const x = ((await bx("/v5/market/instruments-info", { query: { category: "linear", symbol: sym } })).list || [])[0];
    if (!x) throw new Error("немає монети " + sym);
    return (INST[sym] = { tick: x.priceFilter.tickSize, step: x.lotSizeFilter.qtyStep, minQty: +x.lotSizeFilter.minOrderQty, minNot: +(x.lotSizeFilter.minNotionalValue || 5), maxLev: +((x.leverageFilter || {}).maxLeverage || 10) });
  }
  const decs = (s) => (String(s).split(".")[1] || "").length;
  const rnd = (v, step, up) => { const s = +step, f = up ? Math.ceil : Math.floor; return (f(v / s + (up ? -1e-9 : 1e-9)) * s).toFixed(decs(step)); };
  function qtyFor(i, px) {
    let q = +rnd(CFG.usdt / px, i.step);
    if (q < i.minQty) q = i.minQty;
    if (q * px < i.minNot) q = +rnd(i.minNot * 1.02 / px, i.step, true);
    return String(q);
  }
  // режим Hedge і плече — разово на монету
  async function prepare(sym) {
    if (MODE[sym] == null) {
      const r = await priv("GET", "/v5/position/list", { category: "linear", symbol: sym });
      let hedge = (r.list || []).some(p => +p.positionIdx > 0);
      if (!hedge && !(r.list || []).some(p => +p.size > 0)) { try { await post("/v5/position/switch-mode", { category: "linear", symbol: sym, mode: 3 }); hedge = true; } catch (e) { hedge = e.code === 110025 ? hedge : false; } }
      MODE[sym] = hedge;
    }
    if (!LEVSET[sym]) {
      const i = await inst(sym), lev = String(Math.max(1, Math.min(LEV, i.maxLev)));
      try { await post("/v5/position/set-leverage", { category: "linear", symbol: sym, buyLeverage: lev, sellLeverage: lev }); } catch (e) { if (e.code !== 110043) throw e; }
      LEVSET[sym] = true;
    }
  }
  const idx = (sym, side) => (MODE[sym] ? (side === "Buy" ? 1 : 2) : 0);

  // тільки одна монета — та, що вписана в полі
  async function pick(positions, orders) {
    const sym = CFG.coin;
    for (const o of orders) if (RE_E.test(o.orderLinkId || "") && o.symbol !== sym) await cancel(o.symbol, o.orderId);
    const mine = coins.includes(sym) || OPEN[sym + "|Buy"] || OPEN[sym + "|Sell"];
    const busyCoin = !mine && (positions.some(p => p.symbol === sym && +p.size > 0) || orders.some(o => o.symbol === sym && !RE_MINE.test(o.orderLinkId || "")));
    if (busyCoin) { coins = []; errLog("busy", `${short(sym)}: на монеті вже є чужа позиція або ордери — не торгую, поки вони не зникнуть`); save(); return; }
    coins = [sym]; pickedAt = now(); save();
  }

  // пробій: умовні Buy Stop Limit над максимумом і Sell Stop Limit під мінімумом за CFG.look хвилин (баланс не резервують)
  async function arm(sym, last, side, mineOrders) {
    // пробій: BUY над максимумом, SELL під мінімумом; відскок: навпаки — BUY під мінімумом, SELL над максимумом
    const fade = false, d = side === "Buy" ? 1 : -1, up = (side === "Buy") !== fade, i = await inst(sym);
    const list = mineOrders.filter(o => o.side === side && !o.reduceOnly && RE_E.test(o.orderLinkId || ""));
    for (const o of list.slice(1)) await cancel(sym, o.orderId);
    let cur = list[0];
    if (cur && cur.triggerDirection && +cur.triggerDirection !== (up ? 1 : 2)) { await cancel(sym, cur.orderId); cur = null; }   // змінили режим
    if (cur && (!(+cur.triggerPrice > 0) || cur.orderStatus === "New" || cur.orderStatus === "PartiallyFilled")) {   // тригер спрацював, а ліміт не виконався
      if (now() - +cur.updatedTime > 30000) await cancel(sym, cur.orderId);
      return null;
    }
    const lv = await levels(sym); if (!lv) return cur ? cur.triggerPrice : null;
    const trig = rnd(up ? lv.hh + +i.tick : lv.ll - +i.tick, i.tick, up);
    if (up ? +trig <= last : +trig >= last) return cur ? cur.triggerPrice : null;
    const price = fade ? trig : rnd(+trig * (1 + d * SLIP / 100), i.tick, d > 0);
    const sl = rnd(+trig * (1 - d * (CFG.stop + HARD_GAP) / 100), i.tick, d > 0);
    if (!cur) {
      await prepare(sym);
      await post("/v5/order/create", { category: "linear", symbol: sym, side, orderType: "Limit", qty: qtyFor(i, +trig), price, timeInForce: "GTC", triggerPrice: trig, triggerDirection: up ? 1 : 2, triggerBy: "LastPrice", positionIdx: idx(sym, side), stopLoss: sl, slTriggerBy: "LastPrice", orderLinkId: TAG + "_e" + now() + Math.floor(Math.random() * 1e4) });
      return trig;
    }
    if (Math.abs(+cur.triggerPrice - +trig) > +trig * 0.001) { try { await post("/v5/order/amend", { category: "linear", symbol: sym, orderId: cur.orderId, triggerPrice: trig, price, stopLoss: sl }); return trig; } catch (e) { /* спрацював */ } }
    return cur.triggerPrice;
  }

  // вхід по Supertrend: PostOnly ліміт по найкращій ціні в бік тренду, переставляється за ціною
  async function armST(sym, dir, mineOrders, q) {
    const side = dir > 0 ? "Buy" : "Sell", d = dir, i = await inst(sym);
    const raw = side === "Buy" ? q.bid : q.ask; if (!(raw > 0)) return null;
    const price = rnd(raw, i.tick, side === "Sell");
    const list = mineOrders.filter(o => o.side === side && !o.reduceOnly && RE_E.test(o.orderLinkId || ""));
    for (const o of list.slice(1)) await cancel(sym, o.orderId);
    if (list[0]) {
      if (Math.abs(+list[0].price - +price) >= +i.tick / 2) { try { await post("/v5/order/amend", { category: "linear", symbol: sym, orderId: list[0].orderId, price, stopLoss: rnd(+price * (1 - d * (CFG.stop + HARD_GAP) / 100), i.tick, d > 0) }); } catch (e) { /* виконалась */ } }
      return price;
    }
    await prepare(sym);
    const sl = rnd(+price * (1 - d * (CFG.stop + HARD_GAP) / 100), i.tick, d > 0);
    await post("/v5/order/create", { category: "linear", symbol: sym, side, orderType: "Limit", qty: qtyFor(i, +price), price, timeInForce: "PostOnly", positionIdx: idx(sym, side), stopLoss: sl, slTriggerBy: "LastPrice", orderLinkId: TAG + "_e" + now() + Math.floor(Math.random() * 1e4) });
    return price;
  }
  // статистика по журналу угод
  function summary(list) {
    const L = list.filter(t => t.pnl != null), n = L.length, W = L.filter(t => t.pnl > 0), Ls = L.filter(t => t.pnl <= 0);
    const sum = a => a.reduce((x, t) => x + t.pnl, 0), gw = sum(W), gl = -sum(Ls);
    let cum = 0, peak = 0, dd = 0, streak = 0, maxStreak = 0;
    for (const t of L) { cum += t.pnl; peak = Math.max(peak, cum); dd = Math.max(dd, peak - cum); streak = t.pnl <= 0 ? streak + 1 : 0; maxStreak = Math.max(maxStreak, streak); }
    const grp = (f) => { const o = {}; for (const t of L) { const k = f(t); (o[k] = o[k] || { n: 0, wins: 0, pnl: 0 }); o[k].n++; o[k].pnl += t.pnl; if (t.pnl > 0) o[k].wins++; } for (const k in o) o[k].pnl = +o[k].pnl.toFixed(4); return o; };
    return { n, wins: W.length, winrate: n ? +(W.length / n * 100).toFixed(1) : 0, net: +sum(L).toFixed(4), fees: +L.reduce((a, t) => a + (t.fees || 0), 0).toFixed(4),
      avgWin: W.length ? +(gw / W.length).toFixed(4) : 0, avgLoss: Ls.length ? +(-gl / Ls.length).toFixed(4) : 0, pf: gl ? +(gw / gl).toFixed(2) : (gw ? 999 : 0),
      expect: n ? +(sum(L) / n).toFixed(4) : 0, best: n ? Math.max(...L.map(t => t.pnl)) : 0, worst: n ? Math.min(...L.map(t => t.pnl)) : 0, maxDD: +dd.toFixed(4), maxLossStreak: maxStreak,
      avgSec: n ? Math.round(L.reduce((a, t) => a + (t.t1 - t.t0), 0) / n / 1000) : 0, bySide: grp(t => t.side === "Buy" ? "лонг" : "шорт"), byWhy: grp(t => t.why), byMode: grp(t => t.mode === "st" ? "Supertrend" : "пробій"), byAdd: grp(t => t.added ? "з добором" : "без добору") };
  }
  async function resetStats() { TR.length = 0; lsSet("br.trades", TR); return "Статистику скинуто"; }

  // супровід позиції: тейк і стоп — лімітки мейкера; на біржі лише аварійний ринковий стоп на HARD_GAP % далі
  const STOPPING = {};
  const PEAK = lsGet("br.peak", {});   // найкраща ціна позиції, коли трейлінг увімкнувся
  async function manage(sym, p, last, mineOrders, q) {
    const side = p.side, up = side === "Buy", d = up ? 1 : -1, i = await inst(sym), avg = +p.avgPrice, key = sym + "|" + side;
    const sl = rnd(avg * (1 - d * CFG.stop / 100), i.tick, up), tp = rnd(avg * (1 + d * CFG.take / 100), i.tick, up);
    let hard = rnd(avg * (1 - d * (CFG.stop + HARD_GAP) / 100), i.tick, up);
    // трейлінг: дійшли до тейка — фіксований тейк не ставлю, тягну за ціною
    let trailAt = null;
    if (CFG.trail > 0 && (PEAK[key] || (up ? last >= +tp : last <= +tp))) {
      if (!PEAK[key]) log(`${short(sym)}: 📈 +${CFG.take}% досягнуто — вмикаю трейлінг ${CFG.trail}%`, "ok");
      if (!PEAK[key] || (up ? last > PEAK[key] : last < PEAK[key])) { PEAK[key] = last; lsSet("br.peak", PEAK); }
      trailAt = rnd(PEAK[key] * (1 - d * CFG.trail / 100), i.tick, up);
      const lock = rnd(PEAK[key] * (1 - d * (CFG.trail + HARD_GAP) / 100), i.tick, up);   // аварійний теж підтягується
      if (up ? +lock > +hard && +lock < last : +lock < +hard && +lock > last) hard = lock;
    }
    const exitSide = up ? "Sell" : "Buy";
    const exits = mineOrders.filter(o => o.reduceOnly && o.side === exitSide && RE_X.test(o.orderLinkId || ""));
    const has = +p.stopLoss || 0;
    if (up ? last <= (has || +hard) : last >= (has || +hard)) {   // ціна вже за аварійним стопом
      if (!has) { await post("/v5/order/create", { category: "linear", symbol: sym, side: exitSide, orderType: "Market", qty: String(p.size), reduceOnly: true, positionIdx: +p.positionIdx || 0, orderLinkId: TAG + "_s" + now() }); log(`${short(sym)}: 🛑 ціна за аварійним стопом — закриваю ринком`, "err"); }
      return { tp: +tp, sl: +sl };
    }
    const better = !has || (up ? +hard > has : +hard < has);
    if (Math.abs(has - +hard) >= +i.tick / 2 && (!PEAK[key] || better)) {
      try { await post("/v5/position/trading-stop", { category: "linear", symbol: sym, positionIdx: +p.positionIdx || 0, stopLoss: hard, tpslMode: "Full", slOrderType: "Market", slTriggerBy: "LastPrice" }); }
      catch (e) { if (e.code !== 34040) errLog("s" + key, `${short(sym)}: НЕ вдалося поставити аварійний стоп ${hard}: ${e.message}`); }
    }
    for (const o of exits.slice(1)) await cancel(sym, o.orderId);
    if (!STOPPING[key] && (up ? last <= +sl : last >= +sl)) { STOPPING[key] = true; if (OPEN[key]) OPEN[key].why = "стоп"; log(`${short(sym)}: 🛑 стоп ${sl} — виходжу лімітом по найкращій ціні`, "err"); }
    if (!STOPPING[key] && trailAt && (up ? last <= +trailAt : last >= +trailAt)) { STOPPING[key] = true; if (OPEN[key]) OPEN[key].why = "трейлінг"; log(`${short(sym)}: 🎯 трейлінг ${trailAt} — фіксую лімітом`, "ok"); }
    if (trailAt && !STOPPING[key]) {   // поки тягнемо — лімітки тейка немає
      if (exits[0]) await cancel(sym, exits[0].orderId);
      return { tp: +trailAt, sl: +hard };
    }
    let px;
    if (STOPPING[key]) {          // лімітка стоїть першою в стакані і переставляється за ціною
      px = rnd((up ? q.ask : q.bid) || last + d * +i.tick, i.tick, up);
    } else {                      // тейк; якщо ціна вже за ним — на крок далі від ринку
      const passed = up ? last >= +tp : last <= +tp;
      px = passed ? rnd(last + d * +i.tick, i.tick, up) : tp;
      if (passed && exits[0] && +exits[0].qty === +p.size) return { tp: +tp, sl: +sl };
    }
    if (!exits[0]) await post("/v5/order/create", { category: "linear", symbol: sym, side: exitSide, orderType: "Limit", qty: String(p.size), price: px, timeInForce: "PostOnly", reduceOnly: true, positionIdx: +p.positionIdx || 0, orderLinkId: TAG + "_x" + now() + Math.floor(Math.random() * 1e4) });
    else if (+exits[0].qty !== +p.size || Math.abs(+exits[0].price - +px) >= +i.tick / 2) await post("/v5/order/amend", { category: "linear", symbol: sym, orderId: exits[0].orderId, price: px, qty: String(p.size) });
    return { tp: +tp, sl: +sl };
  }

  async function closed(sym, side) {
    let pnl = null, exit = null, fees = 0;
    try {
      const r = await priv("GET", "/v5/position/closed-pnl", { category: "linear", symbol: sym, limit: 20 });
      const since = OPEN[sym + "|" + side].at - 60000, want = side === "Buy" ? "Sell" : "Buy";
      const rows = (r.list || []).filter(x => x.side === want && +x.updatedTime >= since && !ST.seen.includes(x.orderId));
      ST.seen = [...ST.seen, ...rows.map(x => x.orderId)].slice(-300);
      if (rows.length) { pnl = rows.reduce((a, x) => a + +x.closedPnl, 0); exit = +rows[0].avgExitPrice || null; fees = rows.reduce((a, x) => a + (+x.openFee || 0) + (+x.closeFee || 0), 0); }
    } catch (e) { /* без суми */ }
    const o = OPEN[sym + "|" + side] || {};
    TR.push({ sym, side, t0: o.at || now(), t1: now(), entry: o.entry || null, exit, size: o.size || null, pnl: pnl == null ? null : +pnl.toFixed(4), fees: +fees.toFixed(4), why: o.why || "тейк", mode: o.mode || "break", added: !!o.added });
    if (TR.length > 500) TR.splice(0, TR.length - 500);
    lsSet("br.trades", TR);
    if (pnl != null) { ST.realized = +(ST.realized + pnl).toFixed(4); if (pnl >= 0) ST.wins++; else ST.losses++; }
    log(`${short(sym)}: ${side === "Buy" ? "лонг" : "шорт"} закрито ${pnl == null ? "(суму дивись у Bybit)" : (pnl >= 0 ? "+" : "") + pnl.toFixed(4) + " USDT"}`, pnl != null && pnl < 0 ? "err" : "ok");
    delete OPEN[sym + "|" + side]; delete STOPPING[sym + "|" + side]; delete PEAK[sym + "|" + side]; lsSet("br.peak", PEAK); save();
  }

  async function tick() {
    if (busy || !keys()) return; busy = true;
    try {
      const orders = [...await all("/v5/order/realtime"), ...await all("/v5/order/realtime", { orderFilter: "StopOrder" })].filter((o, k, a) => a.findIndex(q => q.orderId === o.orderId) === k);
      const positions = await all("/v5/position/list", { limit: 200 });   // після заявок, щоб не подвоїти вхід
      if (!cleaned) {   // разово: знімаю заявки входу/добору старої версії (виходи й стопи старих позицій лишаю)
        for (const o of orders) if (/^an_[tea]/.test(o.orderLinkId || "")) await cancel(o.symbol, o.orderId);
        const old = positions.filter(p => +p.size > 0 && !coins.includes(p.symbol) && !OPEN[p.symbol + "|" + p.side]);
        if (old.length) log(`Позиції не цього бота (не чіпаю): ${old.map(p => `${short(p.symbol)} ${p.side === "Buy" ? "лонг" : "шорт"} ${p.size}, ${+p.stopLoss ? "стоп " + +p.stopLoss : "БЕЗ СТОПА"}`).join("; ")}`, "err");
        else log("Чужих/старих позицій на акаунті немає");
        cleaned = true;
      }
      if (running && (!pickedAt || !coins.length)) await pick(positions, orders);
      const syms = [...new Set([...coins, ...Object.keys(OPEN).map(k => k.split("|")[0])])];
      if (!syms.length) { VIEW.rows = []; return; }
      const tk = await bx("/v5/market/tickers", { query: { category: "linear" } });
      const last = {}, quote = {}; for (const x of tk.list || []) { last[x.symbol] = +x.lastPrice; quote[x.symbol] = { bid: +x.bid1Price, ask: +x.ask1Price }; }
      const rows = [];
      for (const sym of syms) {
        try {
          const px = last[sym]; if (!(px > 0)) continue;
          const mine = orders.filter(o => o.symbol === sym && RE_MINE.test(o.orderLinkId || ""));
          const open = OPEN[sym + "|Buy"] || OPEN[sym + "|Sell"];
          const twin = !open && orders.some(o => o.symbol === sym && isTwin(o));   // монету зайняв другий бот
          if (twin) coins = coins.filter(c => c !== sym);
          const known = !twin && (coins.includes(sym) || open);
          const pos = known ? positions.filter(p => p.symbol === sym && +p.size > 0) : [];
          const row = { sym, last: px, up: null, dn: null, pos: [] };
          for (const side of ["Buy", "Sell"]) if (OPEN[sym + "|" + side] && !pos.some(p => p.side === side)) await closed(sym, side);
          for (const p of pos) {
            const key = sym + "|" + p.side;
            if (!OPEN[key]) { OPEN[key] = { at: now(), entry: +p.avgPrice, size: +p.size, base: +p.size, mode: CFG.entry === "st" ? "st" : "break" }; save(); log(`${short(sym)}: ${p.side === "Buy" ? "🟢 лонг" : "🔴 шорт"} ${p.size} @ ${+p.avgPrice} · тейк +${CFG.take}% · стоп −${CFG.stop}%`, "ok"); }
            MODE[sym] = +p.positionIdx > 0;
            if (CFG.entry === "st" && !STOPPING[key]) {   // Supertrend розвернувся проти позиції — виходжу
              const sd = await superDir(sym);
              if (sd && sd !== (p.side === "Buy" ? 1 : -1)) { STOPPING[key] = true; OPEN[key].why = "розворот ST"; log(`${short(sym)}: 🔄 Supertrend розвернувся — виходжу лімітом`, "ok"); }
            }
            if (CFG.entry === "st" && CFG.add > 0 && !OPEN[key].added && !STOPPING[key]) {   // один добір ×2 при відкаті проти позиції, поки Supertrend ще в бік позиції
              const sd = await superDir(sym), buy = p.side === "Buy", ref = OPEN[key].entry || +p.avgPrice;
              if (sd === (buy ? 1 : -1) && (buy ? px <= ref * (1 - CFG.add / 100) : px >= ref * (1 + CFG.add / 100))) {
                OPEN[key].added = true; save();
                try {
                  const i = await inst(sym), q = quote[sym] || {}, raw = buy ? q.bid : q.ask, qty = rnd(2 * (OPEN[key].base || +p.size), i.step);
                  if (raw > 0 && +qty >= +i.minQty) {
                    await post("/v5/order/create", { category: "linear", symbol: sym, side: p.side, orderType: "Limit", qty: String(qty), price: rnd(raw, i.tick, !buy), timeInForce: "PostOnly", positionIdx: idx(sym, p.side), orderLinkId: TAG + "_e" + now() + Math.floor(Math.random() * 1e4) });
                    OPEN[key].addAt = now(); log(`${short(sym)}: ➕ відкат ${CFG.add}% проти тренду — добір ×2 (${qty})`, "ok");
                  }
                } catch (e) { log(`${short(sym)}: добір не вдався: ${e.message}`, "err"); }
              }
            }
            const m = await manage(sym, p, px, mine, quote[sym] || {});
            row.pos.push({ side: p.side, size: +p.size, avg: +p.avgPrice, upnl: +p.unrealisedPnl || 0, tp: m.tp, sl: m.sl });
          }
          for (const o of mine) if (o.reduceOnly && RE_X.test(o.orderLinkId) && !pos.some(p => p.side !== o.side)) await cancel(sym, o.orderId);
          if (pos.length || !running || !coins.includes(sym)) {
            for (const o of mine) {
              if (!RE_E.test(o.orderLinkId) || o.reduceOnly) continue;
              /* позиція ще добирається: частково виконану заявку входу лишаю до 90 с, а в режимі Supertrend тягну за ціною */
              const key = sym + "|" + o.side, p = pos.find(x => x.side === o.side), fill = /^(New|PartiallyFilled)$/.test(o.orderStatus || "");
              if (running && p && fill && !STOPPING[key] && OPEN[key] && (now() - OPEN[key].at < 90000 || (OPEN[key].addAt && now() - OPEN[key].addAt < 90000))) {
                const q = quote[sym] || {}, raw = o.side === "Buy" ? q.bid : q.ask, i = await inst(sym);
                if (CFG.entry === "st" && raw > 0) {
                  const price = rnd(raw, i.tick, o.side === "Sell");
                  if (Math.abs(+o.price - +price) >= +i.tick / 2) { try { await post("/v5/order/amend", { category: "linear", symbol: sym, orderId: o.orderId, price }); } catch (e) { /* виконалась */ } }
                }
                continue;
              }
              await cancel(sym, o.orderId);
            }
          }
          else if (CFG.entry === "st") {
            const sd = await superDir(sym); row.ma = sd; row.st = sd;
            for (const o of mine) if (RE_E.test(o.orderLinkId) && !o.reduceOnly && o.side !== (sd > 0 ? "Buy" : "Sell")) await cancel(sym, o.orderId);
            if (sd) { const p = await armST(sym, sd, mine, quote[sym] || {}); row[sd > 0 ? "up" : "dn"] = p; }
          }
          else {
            const ma = await maDir(sym), st = await superDir(sym), dir = ma === st ? ma : 0;   /* входжу тільки коли МА 9/12 і Supertrend в один бік */
            row.ma = dir; row.st = st; row.m9 = ma;
            for (const [side, ok] of [["Buy", dir === 2 || dir === 1], ["Sell", dir === 2 || dir === -1]]) {
              if (ok) row[side === "Buy" ? "up" : "dn"] = await arm(sym, px, side, mine);
              else for (const o of mine) if (o.side === side && RE_E.test(o.orderLinkId) && !o.reduceOnly) await cancel(sym, o.orderId);
            }
          }
          rows.push(row);
        } catch (e) { errLog(sym, `${short(sym)}: ${e.message}`); }
      }
      save(); VIEW.rows = rows; VIEW.err = "";
    } catch (e) { VIEW.err = e.message; errLog("tick", "Цикл: " + e.message); }
    finally { busy = false; }
  }

  function setCfg(o) {
    for (const k of Object.keys(DEF)) {
      const v = Number(o && o[k]);
      if (o && o[k] !== "" && o[k] != null && Number.isFinite(v)) CFG[k] = Math.max(LIMITS[k][0], Math.min(LIMITS[k][1], v));
    }
    if (o && o.coin != null) { const c = String(o.coin).toUpperCase().replace(/[^A-Z0-9]/g, ""); CFG.coin = !c ? "" : c.endsWith("USDT") ? c : c + "USDT"; }
    if (o && o.stab != null) { CFG.stab = String(o.stab) === "1"; for (const k in STC) delete STC[k]; chartCache = null; }
    if (o && o.entry != null) CFG.entry = o.entry === "st" ? "st" : "break";
    CFG.mode = "break"; CFG.ma = true; delete CFG.auto;
    lsSet("br.cfg", CFG); pickedAt = 0;
  }
  async function start(cfg) {
    if (!keys()) return "Немає BYBIT_API_KEY / BYBIT_API_SECRET";
    if (cfg) setCfg(cfg);
    if (!CFG.coin) throw new Error("Впишіть монету в поле «Монета»");
    try { await inst(CFG.coin); } catch (e) { throw new Error("Немає такої монети на Bybit: " + CFG.coin); }
    coins = coins.filter(c => OPEN[c + "|Buy"] || OPEN[c + "|Sell"]);
    running = true; lsSet("br.run", true); pickedAt = 0;
    log(`СТАРТ: ${short(CFG.coin)} · ${CFG.usdt} USDT на позицію · ПРОБІЙ по МА 9/12 + Supertrend за ${CFG.look} хв · тейк ${CFG.take}% · стоп ${CFG.stop}% · трейлінг ${CFG.trail || "вимк"}${CFG.trail ? "%" : ""}`, "ok");
    tick().catch(() => {});
    return "Запущено";
  }
  async function stop() {
    running = false; lsSet("br.run", false);
    log("СТОП: заявки входу знімаю. Відкриті позиції лишаються з тейком і стопом.", "ok");
    tick().catch(() => {});
    return "Зупинено";
  }
  // дані для графіка: свічки, живі заявки, позиція і виконання по вписаній монеті
  let acct = null;                      // заявки/позиція/виконання, кеш 3 с
  const TRADES = { sym: "", list: [], ids: new Set() };   // угоди ринку для секундних свічок
  // напрямок за двома середніми (SMA 9 і 12) по секундних свічках: 1 вгору, -1 вниз, 0 нема даних / рівні
  async function maDir(sym) {
    const c = (await secondCandles(sym, 1)).map(x => x[4]);
    if (c.length < 12) return 0;
    const avg = n => c.slice(-n).reduce((a, b) => a + b, 0) / n, a = avg(9), b = avg(12);
    return a > b ? 1 : a < b ? -1 : 0;
  }
  // Supertrend (ATR 10, множник 3) по 1-секундних свічках: 1 вгору, -1 вниз, 0 нема даних. Кеш 10 с.
  const STC = {};   /* кеш 3 с: свічки секундні */
  function supertrend(k) {   // k = [[time, high, low, close]], старі → нові; повертає [{t, v, dir}] (v = лінія, dir 1/-1)
    /* мега-стабілізація: довший ATR (30), ширші смуги (×5) і розворот лише після 3 закриттів підряд за смугою */
    const P = CFG.stab ? 30 : 10, M = CFG.stab ? 5 : 3, NEED = CFG.stab ? 3 : 1, out = [];
    let atr = 0, fu = 0, fl = 0, dir = 1, cnt = 0;
    for (let n = 0; n < k.length; n++) {
      const [t, h, l, cl] = k[n], pc = n ? k[n - 1][3] : cl, tr = Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
      atr = n < P ? (atr * n + tr) / (n + 1) : (atr * (P - 1) + tr) / P;
      const mid = (h + l) / 2, bu = mid + M * atr, bl = mid - M * atr;
      fu = n && !(bu < fu || pc > fu) ? fu : bu;
      fl = n && !(bl > fl || pc < fl) ? fl : bl;
      if (n >= P) {
        const against = dir === 1 ? cl < fl : cl > fu;
        cnt = against ? cnt + 1 : 0;
        if (cnt >= NEED) { dir = -dir; cnt = 0; }
        out.push({ t, v: dir === 1 ? fl : fu, dir });
      }
    }
    return out;
  }
  const minuteKlines = async (sym) => ((await bx("/v5/market/kline", { query: { category: "linear", symbol: sym, interval: "1", limit: 200 } })).list || []).map(x => [+x[0], +x[2], +x[3], +x[4]]).reverse();
  async function superDir(sym) {
    const c = STC[sym];
    if (c && now() - c.at < 3000) return c.v;
    const k = (await secondCandles(sym, 1)).map(x => [x[0], x[2], x[3], x[4]]), st = k.length >= 40 ? supertrend(k) : [];   /* 1-секундні свічки, як на графіку */
    const v = st.length ? st[st.length - 1].dir : 0;
    STC[sym] = { at: now(), v };
    return v;
  }
  async function secondCandles(sym, sec) {
    const r = (await bx("/v5/market/recent-trade", { query: { category: "linear", symbol: sym, limit: 1000 } })).list || [];
    const fresh = r.map(t => ({ id: t.execId, t: +t.time, p: +t.price })).sort((a, b) => a.t - b.t);
    const lastT = TRADES.list.length ? TRADES.list[TRADES.list.length - 1].t : 0;
    if (TRADES.sym !== sym || (fresh.length && lastT && fresh[0].t > lastT)) { TRADES.sym = sym; TRADES.list = []; TRADES.ids = new Set(); }   // інша монета або розрив
    for (const t of fresh) if (!TRADES.ids.has(t.id)) { TRADES.ids.add(t.id); TRADES.list.push(t); }
    TRADES.list.sort((a, b) => a.t - b.t);
    if (TRADES.list.length > 20000) for (const t of TRADES.list.splice(0, TRADES.list.length - 20000)) TRADES.ids.delete(t.id);
    const out = [];
    for (const t of TRADES.list) {
      const at = Math.floor(t.t / (sec * 1000)) * sec * 1000, c = out[out.length - 1];
      if (c && c[0] === at) { c[2] = Math.max(c[2], t.p); c[3] = Math.min(c[3], t.p); c[4] = t.p; }
      else out.push([at, c ? c[4] : t.p, Math.max(t.p, c ? c[4] : t.p), Math.min(t.p, c ? c[4] : t.p), t.p]);
    }
    return out.slice(-600);
  }
  let chartCache = null;
  const sma = (cs, n) => cs.map((c, k) => k < n - 1 ? null : [c[0], cs.slice(k - n + 1, k + 1).reduce((a, x) => a + x[4], 0) / n]).filter(Boolean);
  async function chart(tf) {
    const sym = CFG.coin, secs = { "1s": 1, "5s": 5, "15s": 15 }[String(tf)];
    const interval = secs ? String(tf) : ["1", "5", "15", "60"].includes(String(tf)) ? String(tf) : "1";
    if (!sym) return { sym: "" };
    const key = sym + interval + (CFG.stab ? "s" : "");
    if (chartCache && chartCache.key === key && now() - chartCache.at < (secs ? 700 : 2000)) return chartCache.data;
    const q = { category: "linear", symbol: sym };
    if (!acct || acct.sym !== sym || now() - acct.at >= 3000) acct = { sym, at: now(), data: await Promise.all([
      keys() ? priv("GET", "/v5/order/realtime", q) : {},
      keys() ? priv("GET", "/v5/order/realtime", { ...q, orderFilter: "StopOrder" }) : {},
      keys() ? priv("GET", "/v5/position/list", q) : {},
      keys() ? priv("GET", "/v5/execution/list", { ...q, limit: 100 }) : {},
    ]) };
    const [o1, o2, p, e] = acct.data, i = await inst(sym);
    const candles = secs ? await secondCandles(sym, secs)
      : ((await bx("/v5/market/kline", { query: { ...q, interval, limit: 300 } })).list || []).map(c => [+c[0], +c[1], +c[2], +c[3], +c[4]]).reverse();
    const orders = [...(o1.list || []), ...(o2.list || [])].filter((o, n, a) => a.findIndex(x => x.orderId === o.orderId) === n);
    const lines = [];
    for (const o of orders) {
      if (o.reduceOnly && !RE_X.test(o.orderLinkId || "")) continue;   // стоп біржі беру з позиції
      const trig = +o.triggerPrice || 0, buy = o.side === "Buy";
      const addOrd = !o.reduceOnly && OPEN[sym + "|" + o.side] && OPEN[sym + "|" + o.side].added;   // заявка входу при відкритій позиції з добором
      lines.push({ price: trig || +o.price, kind: o.reduceOnly ? "take" : buy ? "buy" : "sell", title: o.reduceOnly ? "ТЕЙК" : addOrd ? "ДОБІР ×2" : (buy ? "BUY" : "SELL") + (trig ? " STOP" : " LIMIT") });
    }
    for (const x of (p.list || []).filter(x => +x.size > 0)) {
      const ok = OPEN[sym + "|" + x.side];
      if (CFG.entry === "st" && CFG.add > 0 && ok && !ok.added) {   // де спрацює добір ×2
        const ref = ok.entry || +x.avgPrice, dd = x.side === "Buy" ? -1 : 1;
        lines.push({ price: rnd(ref * (1 + dd * CFG.add / 100), i.tick, dd > 0), kind: x.side === "Buy" ? "buy" : "sell", title: `ДОБІР ×2 (${CFG.add}%)` });
      }
      lines.push({ price: +x.avgPrice, kind: "entry", title: (x.side === "Buy" ? "ЛОНГ " : "ШОРТ ") + x.size });
      if (+x.stopLoss) lines.push({ price: +x.stopLoss, kind: "stop", title: "АВАРІЙНИЙ" });
      lines.push({ price: +x.avgPrice * (1 - (x.side === "Buy" ? 1 : -1) * CFG.stop / 100), kind: "stop", title: "СТОП" });
      const peak = PEAK[sym + "|" + x.side];
      if (peak && CFG.trail > 0) lines.push({ price: peak * (1 - (x.side === "Buy" ? 1 : -1) * CFG.trail / 100), kind: "take", title: "ТРЕЙЛ" });
    }
    const data = {
      sym, tf: interval, tick: i.tick,
      candles,
      lines: lines.filter(l => l.price > 0),
      ma9: sma(candles, 9), ma12: sma(candles, 12),
      st: supertrend(candles.map(x => [x[0], x[2], x[3], x[4]])).map(x => [x.t, x.v, x.dir]),   /* на тому ж таймфреймі, що й свічки */
      fills: (e.list || []).filter(x => (x.execType || "Trade") === "Trade").map(x => [+x.execTime, x.side, +x.execPrice]).reverse(),
    };
    chartCache = { key, at: now(), data };
    return data;
  }
  // тест на історії: тільки читає свічки, нічого не торгує
  async function backtest(coin, days = 7) {
    let sym = String(coin || CFG.coin || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (!sym) throw new Error("Впишіть монету");
    if (!sym.endsWith("USDT")) sym += "USDT";
    const i = await inst(sym), got = new Map();
    let end;
    for (let k = 0; k < 20 && got.size < days * 1440; k++) {
      const l = (await bx("/v5/market/kline", { query: { category: "linear", symbol: sym, interval: "1", limit: 1000, end } })).list || [];
      if (!l.length) break;
      for (const c of l) got.set(+c[0], [+c[0], +c[1], +c[2], +c[3], +c[4]]);
      end = Math.min(...l.map(c => +c[0])) - 1;
    }
    const candles = [...got.values()].sort((a, b) => a[0] - b[0]).slice(-days * 1440);
    if (candles.length < 500) throw new Error("замало історії по " + sym);
    return Object.assign({ sym }, require("./backtest").report(candles, +i.tick, CFG));
  }
  // пошук тренду: сильний рух за 4 години з малими відкатами (тільки читає ринок)
  async function scan() {
    const t = (await bx("/v5/market/tickers", { query: { category: "linear" } })).list || [];
    const cand = t.filter(x => x.symbol.endsWith("USDT") && +x.turnover24h >= 5e6)
      .sort((a, b) => Math.abs(+b.price24hPcnt) - Math.abs(+a.price24hPcnt)).slice(0, 80);
    const out = [];
    for (let n = 0; n < cand.length; n += 8) {
      await Promise.all(cand.slice(n, n + 8).map(async (x) => {
        try {
          const c = ((await bx("/v5/market/kline", { query: { category: "linear", symbol: x.symbol, interval: "5", limit: 48 } })).list || []).map(k => +k[4]).reverse();
          const r = trend(c);
          if (r) out.push(Object.assign({ sym: x.symbol, turn: Math.round(+x.turnover24h / 1e6) }, r));
        } catch (e) { /* пропускаю монету */ }
      }));
    }
    return { list: out.filter(r => Math.abs(r.move) >= 2).sort((a, b) => b.score - a.score).slice(0, 10) };
  }
  function trend(c) {
    if (c.length < 40) return null;
    const move = (c[c.length - 1] / c[0] - 1) * 100, d = move >= 0 ? 1 : -1;
    let path = 0, ext = c[0], back = 0;
    for (let k = 1; k < c.length; k++) {
      path += Math.abs(c[k] - c[k - 1]);
      if (d * (c[k] - ext) > 0) ext = c[k];
      back = Math.max(back, d * (ext - c[k]) / ext * 100);
    }
    const eff = path ? Math.abs(c[c.length - 1] - c[0]) / path : 0;   // 1 = рівно в один бік
    return { move: +move.toFixed(2), back: +back.toFixed(2), eff: +eff.toFixed(2), score: +(Math.abs(move) * eff / (1 + back)).toFixed(3) };
  }
  const view = () => ({ running, cfg: CFG, stat: ST, rows: VIEW.rows, err: VIEW.err, log: LOG, trades: TR.slice(-40).reverse(), sum: summary(TR) });

  const timer = setInterval(() => { tick().catch(() => {}); }, TICK_MS);
  if (timer.unref && process.env.BOT_UNREF) timer.unref();
  return { start, stop, setCfg, view, tick, chart, backtest, scan, resetStats };
}
module.exports = { create };
