// ПРОСТИЙ НЕЙТРАЛЬНИЙ ПРОБІЙНИЙ БОТ (Bybit USDT-перпетуали).
// На кожній монеті два умовні ордери: BUY вище ціни і SELL нижче. Спрацював один — другий знімається.
// Позиція: тейк reduce-only лімітом, стоп-лосс на біржі (ринковий). Закрилась — тригери ставляться знову.
// Жодних доборів, фільтрів, хеджів і розвантажень.
"use strict";

const DEF = { coins: 10, usdt: 10, look: 30, take: 1.5, stop: 1 };
const LIMITS = { coins: [1, 50], usdt: [5, 100], look: [5, 200], take: [0.3, 20], stop: [0.3, 10] };
const SLIP = 0.2;            // лімітна ціна входу не далі 0.2 % за тригером
const REPICK_MS = 15 * 60000;
const COOL_MS = 30 * 60000;    // після мінусової угоди монета відпочиває
const EXCL = new Set("BTC,ETH,BNB,XRP,SOL,ADA,DOGE,TRX,LTC,BCH,LINK,DOT,AVAX,XLM,XAU,XAG,NVDA,MSTR,TSLA,AAPL,COIN,MSFT,GOOGL,AMZN,META,SPX,NDX,SOXL,SOXS,USDC".split(","));

function create(host) {
  const { bx, lsGet, lsSet, keys } = host;
  // мітка ордерів цього бота; другий такий самий бот на тому ж акаунті має іншу і займає інші монети
  const TAG = process.env.BOT_TAG || "br";
  const RE_MINE = new RegExp(`^${TAG}_`), RE_E = new RegExp(`^${TAG}_e`), RE_X = new RegExp(`^${TAG}_x`);
  const isTwin = (o) => /^(br|gg)_/.test(o.orderLinkId || "") && !RE_MINE.test(o.orderLinkId);
  const now = () => Date.now(), sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const LEV = +process.env.LEVERAGE || 5, MIN_TURN = (+process.env.MIN_TURN_M || 15) * 1e6, TICK_MS = +process.env.TICK_MS || 3000;
  const CFG = Object.assign({}, DEF, lsGet("br.cfg", {}));
  let running = !!lsGet("br.run", false), coins = lsGet("br.coins", []), pickedAt = 0, busy = false, cleaned = false;
  const OPEN = lsGet("br.open", {});   // "SYM|Buy" -> { at }
  const ST = Object.assign({ realized: 0, wins: 0, losses: 0 }, lsGet("br.st2", {}));
  ST.seen = ST.seen || [];
  const LOG = lsGet("br.log", []);
  const VIEW = { rows: [], err: "" };
  const COOL = lsGet("br.cool", {}), HL = {};
  // рівні пробою: максимум і мінімум за останні CFG.look хвилин
  async function levels(sym) {
    const c = HL[sym];
    if (c && now() - c.at < 10000 && c.look === CFG.look) return c;
    const k = (await bx("/v5/market/kline", { query: { category: "linear", symbol: sym, interval: "1", limit: CFG.look } })).list || [];
    if (!k.length) return null;
    return (HL[sym] = { at: now(), look: CFG.look, hh: Math.max(...k.map(x => +x[2])), ll: Math.min(...k.map(x => +x[3])) });
  }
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

  // монети: найрухливіші за добу серед ліквідних; чужі позиції й ордери не чіпаю
  async function pick(positions, orders) {
    const t = await bx("/v5/market/tickers", { query: { category: "linear" } });
    const held = new Set(positions.filter(p => +p.size > 0).map(p => p.symbol));
    const mine = new Set([...Object.keys(OPEN).map(k => k.split("|")[0]), ...coins.filter(c => held.has(c))]);
    const foreign = new Set([...positions.filter(p => +p.size > 0).map(p => p.symbol), ...orders.filter(o => !RE_MINE.test(o.orderLinkId || "")).map(o => o.symbol)].filter(s => !mine.has(s) && !coins.includes(s)));
    for (const o of orders) if (isTwin(o) && !mine.has(o.symbol)) foreign.add(o.symbol);
    const rng = (x) => +x.highPrice24h / (+x.lowPrice24h || 1) - 1;
    const best = (t.list || []).filter(x => x.symbol.endsWith("USDT") && +x.turnover24h >= MIN_TURN && !foreign.has(x.symbol) && !EXCL.has(x.symbol.replace(/USDT$/, "")))
      .sort((a, b) => rng(b) - rng(a)).map(x => x.symbol);
    const next = [...mine, ...best.filter(s => !mine.has(s))].slice(0, Math.max(CFG.coins, mine.size));
    for (const o of orders) if (RE_E.test(o.orderLinkId || "") && !next.includes(o.symbol)) await cancel(o.symbol, o.orderId);
    if (next.join() !== coins.join()) log(`Монети (${next.length}): ${next.map(short).join(", ")}`);
    coins = next; pickedAt = now(); save();
  }

  // тригери стоять на пробої: BUY над максимумом, SELL під мінімумом за останні CFG.look хвилин
  async function arm(sym, last, side, mineOrders) {
    const up = side === "Buy", d = up ? 1 : -1, i = await inst(sym);
    const list = mineOrders.filter(o => o.side === side && !o.reduceOnly && RE_E.test(o.orderLinkId || ""));
    for (const o of list.slice(1)) await cancel(sym, o.orderId);
    const cur = list[0];
    if (cur && (!(+cur.triggerPrice > 0) || cur.orderStatus === "New" || cur.orderStatus === "PartiallyFilled")) {   // тригер спрацював, а ліміт не виконався
      if (now() - +cur.updatedTime > 30000) await cancel(sym, cur.orderId);
      return null;
    }
    const lv = await levels(sym); if (!lv) return cur ? cur.triggerPrice : null;
    const trig = rnd(up ? lv.hh + +i.tick : lv.ll - +i.tick, i.tick, up);
    if (up ? +trig <= last : +trig >= last) return cur ? cur.triggerPrice : null;
    const price = rnd(+trig * (1 + d * SLIP / 100), i.tick, up);
    const sl = rnd(+trig * (1 - d * CFG.stop / 100), i.tick, up);
    if (!cur) {
      await prepare(sym);
      await post("/v5/order/create", { category: "linear", symbol: sym, side, orderType: "Limit", qty: qtyFor(i, +trig), price, timeInForce: "GTC", triggerPrice: trig, triggerDirection: up ? 1 : 2, triggerBy: "LastPrice", positionIdx: idx(sym, side), stopLoss: sl, slTriggerBy: "LastPrice", orderLinkId: TAG + "_e" + now() + Math.floor(Math.random() * 1e4) });
      return trig;
    }
    if (Math.abs(+cur.triggerPrice - +trig) > +trig * 0.001) { try { await post("/v5/order/amend", { category: "linear", symbol: sym, orderId: cur.orderId, triggerPrice: trig, price, stopLoss: sl }); return trig; } catch (e) { /* спрацював */ } }
    return cur.triggerPrice;
  }

  // супровід позиції: стоп на біржі + тейк лімітом
  async function manage(sym, p, last, mineOrders) {
    const side = p.side, up = side === "Buy", d = up ? 1 : -1, i = await inst(sym), avg = +p.avgPrice;
    const sl = rnd(avg * (1 - d * CFG.stop / 100), i.tick, up), tp = rnd(avg * (1 + d * CFG.take / 100), i.tick, up);
    const exitSide = up ? "Sell" : "Buy";
    const exits = mineOrders.filter(o => o.reduceOnly && o.side === exitSide && RE_X.test(o.orderLinkId || ""));
    const has = +p.stopLoss || 0;
    if (up ? last <= (has || +sl) : last >= (has || +sl)) {   // ціна вже за стопом
      if (!has || now() - (ERRAT["m" + sym + side] || 0) > 10000) {
        ERRAT["m" + sym + side] = now();
        if (!has) { await post("/v5/order/create", { category: "linear", symbol: sym, side: exitSide, orderType: "Market", qty: String(p.size), reduceOnly: true, positionIdx: +p.positionIdx || 0, orderLinkId: TAG + "_s" + now() }); log(`${short(sym)}: 🛑 ціна за стопом — закриваю ринком`, "err"); }
      }
      return { tp: +tp, sl: has || +sl };
    }
    if (Math.abs(has - +sl) >= +i.tick / 2) {
      try { await post("/v5/position/trading-stop", { category: "linear", symbol: sym, positionIdx: +p.positionIdx || 0, stopLoss: sl, tpslMode: "Full", slOrderType: "Market", slTriggerBy: "LastPrice" }); }
      catch (e) { if (e.code !== 34040) errLog("s" + sym + side, `${short(sym)}: НЕ вдалося поставити стоп ${sl}: ${e.message}`); }
    }
    for (const o of exits.slice(1)) await cancel(sym, o.orderId);
    if (!exits[0]) await post("/v5/order/create", { category: "linear", symbol: sym, side: exitSide, orderType: "Limit", qty: String(p.size), price: tp, timeInForce: "GTC", reduceOnly: true, positionIdx: +p.positionIdx || 0, orderLinkId: TAG + "_x" + now() + Math.floor(Math.random() * 1e4) });
    else if (Math.abs(+exits[0].price - +tp) >= +i.tick / 2 || +exits[0].qty !== +p.size) await post("/v5/order/amend", { category: "linear", symbol: sym, orderId: exits[0].orderId, price: tp, qty: String(p.size) });
    return { tp: +tp, sl: +sl };
  }

  async function closed(sym, side) {
    let pnl = null;
    try {
      const r = await priv("GET", "/v5/position/closed-pnl", { category: "linear", symbol: sym, limit: 20 });
      const since = OPEN[sym + "|" + side].at - 60000, want = side === "Buy" ? "Sell" : "Buy";
      const rows = (r.list || []).filter(x => x.side === want && +x.updatedTime >= since && !ST.seen.includes(x.orderId));
      ST.seen = [...ST.seen, ...rows.map(x => x.orderId)].slice(-300);
      if (rows.length) pnl = rows.reduce((a, x) => a + +x.closedPnl, 0);
    } catch (e) { /* без суми */ }
    if (pnl != null) { ST.realized = +(ST.realized + pnl).toFixed(4); if (pnl >= 0) ST.wins++; else ST.losses++; }
    log(`${short(sym)}: ${side === "Buy" ? "лонг" : "шорт"} закрито ${pnl == null ? "(суму дивись у Bybit)" : (pnl >= 0 ? "+" : "") + pnl.toFixed(4) + " USDT"}`, pnl != null && pnl < 0 ? "err" : "ok");
    if (pnl != null && pnl < 0) { COOL[sym] = now() + COOL_MS; lsSet("br.cool", COOL); log(`${short(sym)}: пауза 30 хв після мінуса`); }
    delete OPEN[sym + "|" + side]; save();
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
      if (running && (now() - pickedAt > REPICK_MS || !coins.length)) await pick(positions, orders);
      const syms = [...new Set([...coins, ...Object.keys(OPEN).map(k => k.split("|")[0])])];
      if (!syms.length) { VIEW.rows = []; return; }
      const tk = await bx("/v5/market/tickers", { query: { category: "linear" } });
      const last = {}; for (const x of tk.list || []) last[x.symbol] = +x.lastPrice;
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
            if (!OPEN[key]) { OPEN[key] = { at: now() }; save(); log(`${short(sym)}: ${p.side === "Buy" ? "🟢 лонг" : "🔴 шорт"} ${p.size} @ ${+p.avgPrice} · тейк +${CFG.take}% · стоп −${CFG.stop}%`, "ok"); }
            MODE[sym] = +p.positionIdx > 0;
            const m = await manage(sym, p, px, mine);
            row.pos.push({ side: p.side, size: +p.size, avg: +p.avgPrice, upnl: +p.unrealisedPnl || 0, tp: m.tp, sl: m.sl });
          }
          for (const o of mine) if (o.reduceOnly && RE_X.test(o.orderLinkId) && !pos.some(p => p.side !== o.side)) await cancel(sym, o.orderId);
          if (pos.length || !running || !coins.includes(sym) || COOL[sym] > now()) { for (const o of mine) if (RE_E.test(o.orderLinkId) && !o.reduceOnly) await cancel(sym, o.orderId); }
          else { row.up = await arm(sym, px, "Buy", mine); row.dn = await arm(sym, px, "Sell", mine); }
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
    CFG.coins = Math.round(CFG.coins); lsSet("br.cfg", CFG); pickedAt = 0;
  }
  async function start(cfg) {
    if (!keys()) return "Немає BYBIT_API_KEY / BYBIT_API_SECRET";
    if (cfg) setCfg(cfg);
    running = true; lsSet("br.run", true); pickedAt = 0;
    log(`СТАРТ: ${CFG.coins} монет · ${CFG.usdt} USDT на позицію · пробій за ${CFG.look} хв · тейк ${CFG.take}% · стоп ${CFG.stop}%`, "ok");
    tick().catch(() => {});
    return "Запущено";
  }
  async function stop() {
    running = false; lsSet("br.run", false);
    log("СТОП: тригери знімаю. Відкриті позиції лишаються з тейком і стопом.", "ok");
    tick().catch(() => {});
    return "Зупинено";
  }
  const view = () => ({ running, cfg: CFG, stat: ST, rows: VIEW.rows, err: VIEW.err, log: LOG });

  const timer = setInterval(() => { tick().catch(() => {}); }, TICK_MS);
  if (timer.unref && process.env.BOT_UNREF) timer.unref();
  return { start, stop, setCfg, view, tick };
}
module.exports = { create };
