// ЯКОРІ НА ПРОБОЇ — серверний рушій, торгує 24/7 одну монету.
//  • над ціною стоїть якір на пробій ВГОРУ (BUY) на відстані step %, під ціною — якір на пробій ВНИЗ (SELL) на step %;
//  • якір зачепили — відкрилась позиція, і на біржі одразу стоїть лімітка виходу (reduce-only) на ВЕСЬ обсяг: вхід ± step % (тейк);
//  • позиція закрилась тейком — якорі перестановлюються навколо нової ціни (нове коло): ланцюжок ловить весь рух;
//  • розворот: протилежний якір відкриває другу ногу зі своїм тейком, перша чекає свого тейка;
//  • ніколи не закриває в мінус, жодних маркет-ордерів, жодних стопів. Закриття тільки лімітками тейка.
"use strict";

// ГОТОВІ ПАРАМЕТРИ (змінюються тільки змінними на Railway): крок і тейк 1 %, плече 3, залог на ногу = 10 % балансу, монета — найрухливіша зі списку.
const STEP = +process.env.STEP_PCT || 1, LEV = +process.env.LEVERAGE || 3, USDT_PCT = +process.env.USDT_PCT || 10, MIN_TURN = (+process.env.MIN_TURN_M || 30) * 1e6, REPICK_MIN = +process.env.REPICK_MIN || 15;
const DEF = { sym: "", step: STEP, usdt: 5, lev: LEV };
const SLIP = 0.2;   // лімітна ціна входу не далі 0.2 % за тригером

function create(host) {
  const { bx, lsGet, lsSet, keys } = host;
  const now = () => Date.now(), sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const CFG = Object.assign({}, DEF, lsGet("an.cfg", {}));
  CFG.step = STEP; CFG.lev = LEV;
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
  function qtyFor(i, px) {
    let q = +rnd(CFG.usdt * CFG.lev / px, i.step, "down");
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
  async function refreshAcc() {
    if (now() - accAt < 30000) return; accAt = now();
    try { const w = await priv("GET", "/v5/account/wallet-balance", { accountType: "UNIFIED" }); const a = (w.list || [])[0] || {}; EQ = +a.totalEquity || EQ; if (EQ > 0) CFG.usdt = Math.max(1, +(EQ * USDT_PCT / 100).toFixed(2)); } catch (e) { /* лишаю старе */ }
  }
  async function pickCoin() {
    const t = await bx("/v5/market/tickers", { query: { category: "linear" } });
    const mv = (x) => Math.max(Math.abs(+x.price24hPcnt || 0) * 100 / 4, +x.prevPrice1h > 0 ? Math.abs(+x.lastPrice / +x.prevPrice1h - 1) * 100 : 0);
    const pool = (t.list || []).filter(x => x.symbol.endsWith("USDT") && +x.turnover24h >= MIN_TURN && +x.lastPrice > 0).sort((a, b) => mv(b) - mv(a));
    if (!pool.length) return false;
    const sym = pool[0].symbol; pickedAt = now(); lsSet("an.pickedAt", pickedAt);
    if (sym !== CFG.sym) { CFG.sym = sym; saveCfg(); for (const c of Object.values(C)) c.levSet = false; log(`⭐ Автовибір монети: ${short(sym)} (найрухливіша: рух ${mv(pool[0]).toFixed(2)}%)`, "ok"); }
    return true;
  }

  // ---------------- один цикл (кожні 3 с) ----------------
  async function tick() {
    if (busy || !hasKeys()) return; busy = true;
    try {
      await refreshAcc();
      if (running && !CFG.sym) await pickCoin();
      const syms = [...new Set([CFG.sym, ...HELD].filter(Boolean))];
      if (!syms.length) { VIEW.rows = []; return; }
      const tk = await bx("/v5/market/tickers", { query: { category: "linear" } });
      const last = {}; for (const x of tk.list || []) if (syms.includes(x.symbol)) last[x.symbol] = +x.lastPrice;
      const pr = await priv("GET", "/v5/position/list", { category: "linear", settleCoin: "USDT", limit: 200 });
      const rows = [];
      for (const sym of syms) {
        const c = coin(sym), px = last[sym]; c.last = px || c.last; if (!c.last) continue;
        const i = await inst(sym), s = CFG.step / 100;
        const legs = { Buy: null, Sell: null };
        for (const p of pr.list || []) if (p.symbol === sym && +p.size > 0) legs[p.side] = { size: +p.size, avg: +p.avgPrice, upnl: +p.unrealisedPnl || 0, idx: +p.positionIdx || 0 };
        const od = (await priv("GET", "/v5/order/realtime", { category: "linear", symbol: sym, limit: 50 })).list || [];
        const anchors = { Buy: [], Sell: [] }, exits = { Buy: [], Sell: [] };   // exits[S] — виходи ноги S
        for (const o of od) {
          if (!/^an_/.test(o.orderLinkId || "")) continue;
          if (o.reduceOnly) exits[o.side === "Sell" ? "Buy" : "Sell"].push(o);   // Sell reduce-only закриває лонг
          else if (+o.triggerPrice > 0) anchors[o.side].push(o);
        }
        const mine = sym === CFG.sym;
        if (mine || legs.Buy || legs.Sell) { HELD.add(sym); }
        // ---- закрилась нога: переставляю якорі навколо нової ціни (нове коло)
        const prev = c.prev; c.prev = { Buy: !!legs.Buy, Sell: !!legs.Sell };
        const closed = prev && ((prev.Buy && !legs.Buy) || (prev.Sell && !legs.Sell));
        if (closed) {
          if (mine) log(`${short(sym)}: ✅ тейк виконано — нове коло: якорі навколо ${fmt(c.last)}`, "ok");
          for (const S of ["Buy", "Sell"]) if (!legs[S]) { for (const o of anchors[S]) await cancel(sym, o.orderId); anchors[S] = []; }
          refreshPnl(true);
        }
        await ensureHedge(sym, c);
        for (const S of ["Buy", "Sell"]) {
          const L = S === "Buy", d = L ? 1 : -1, leg = legs[S];
          if (leg) {
            if (!prev || !prev[S]) log(`${short(sym)}: 🚀 ${L ? "пробій ВГОРУ → лонг" : "пробій ВНИЗ → шорт"} ${leg.size} @ ${fmt(leg.avg)} · тейк +${CFG.step}% @ ${fmt(leg.avg * (1 + d * s))}`, "ok");
            for (const o of anchors[S]) await cancel(sym, o.orderId);   // на цій стороні вже є позиція — другий якір не потрібен
            // постійна лімітка виходу на весь обсяг: вхід ± step %, тільки в плюс
            const price = rnd(leg.avg * (1 + d * s), i.tick, L ? "up" : "down"), ex = exits[S];
            for (let k = 1; k < ex.length; k++) await cancel(sym, ex[k].orderId);   // зайві виходи
            if (!ex.length) {
              try { await post("/v5/order/create", { category: "linear", symbol: sym, side: L ? "Sell" : "Buy", orderType: "Limit", qty: String(leg.size), price, timeInForce: "GTC", reduceOnly: true, positionIdx: leg.idx, orderLinkId: "an_x" + now() + Math.floor(Math.random() * 1e4) }); }
              catch (e) { if (e.code !== 110017) errLog(c, "x" + S, `${short(sym)}: лімітка тейка: ${e.message}`); }
            } else if (Math.abs(+ex[0].price - +price) >= +i.tick / 2 || Math.abs(+ex[0].qty - leg.size) > 1e-9) {
              try { await post("/v5/order/amend", { category: "linear", symbol: sym, orderId: ex[0].orderId, price, qty: String(leg.size) }); } catch (e) { /* виконалась */ }
            }
          } else {
            for (const o of exits[S]) await cancel(sym, o.orderId);   // позиції нема — залишок reduce-only зайвий
            if (running && mine && !anchors[S].length) {
              await ensureLev(sym, c);
              const trig = +rnd(c.last * (1 + d * s), i.tick, L ? "up" : "down");
              const price = rnd(trig * (1 + d * SLIP / 100), i.tick, L ? "down" : "up"), qty = qtyFor(i, trig);
              try { await post("/v5/order/create", { category: "linear", symbol: sym, side: S, orderType: "Limit", price, timeInForce: "GTC", qty: String(qty), triggerPrice: String(trig), triggerDirection: L ? 1 : 2, triggerBy: "LastPrice", positionIdx: idxFor(c, S), orderLinkId: "an_a" + now() + Math.floor(Math.random() * 1e4) }); }
              catch (e) { errLog(c, "a" + S, `${short(sym)}: якір ${L ? "↑" : "↓"} @ ${trig}: ${e.message}`); }
            }
          }
        }
        // ---- монета вільна (нема ні ноги, ні якорів-позицій) і давно вибрана — беру найрухливішу
        if (running && mine && !legs.Buy && !legs.Sell && now() - pickedAt > REPICK_MIN * 60000) {
          const old = CFG.sym; if (await pickCoin() && CFG.sym !== old) { for (const S of ["Buy", "Sell"]) for (const o of anchors[S]) await cancel(old, o.orderId); }
        }
        // ---- дані для сторінки
        const up = anchors.Buy[0] ? +anchors.Buy[0].triggerPrice : null, dn = anchors.Sell[0] ? +anchors.Sell[0].triggerPrice : null;
        rows.push({ sym, last: c.last, up, dn, hi: 0, lo: 0, pos: ["Buy", "Sell"].filter(S => legs[S]).map(S => ({ side: S, size: legs[S].size, avg: legs[S].avg, upnl: legs[S].upnl, exit: exits[S][0] ? +exits[S][0].price : legs[S].avg * (1 + (S === "Buy" ? 1 : -1) * CFG.step / 100), lock: null, beOn: false, trail: null })) });
        if (!mine && !legs.Buy && !legs.Sell && !od.some(o => /^an_/.test(o.orderLinkId || ""))) HELD.delete(sym);
      }
      VIEW.rows = rows; VIEW.err = ""; saveHeld();
      await refreshPnl(false);
    } catch (e) { VIEW.err = e.message; if (!tick.last || now() - tick.last > 30000) { tick.last = now(); log("Цикл: " + e.message, "err"); } }
    finally { busy = false; }
  }
  async function refreshPnl(force) {
    if (!ST.since || (!force && now() - realAt < 30000)) return; realAt = now();
    try {
      let sum = 0, n = 0, cursor;
      for (let page = 0; page < 10; page++) {
        const r = await priv("GET", "/v5/position/closed-pnl", { category: "linear", startTime: ST.since, limit: 100, cursor });
        for (const x of r.list || []) if (HELD.has(x.symbol) || x.symbol === CFG.sym) { sum += +x.closedPnl || 0; n++; }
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
    try { await refreshAcc(); if (!CFG.sym) await pickCoin(); if (!CFG.sym) return "Не знайшов монету для торгівлі"; await inst(CFG.sym); } catch (e) { return e.message; }
    running = true; lsSet("an.run", true);
    if (!ST.since) { ST.since = now(); saveSt(); }
    HELD.add(CFG.sym); saveHeld();
    log(`СТАРТ (авто): ${short(CFG.sym)} · якорі ±${CFG.step}% · тейк ${CFG.step}% · залог ${CFG.usdt} USDT (${USDT_PCT}% балансу) × плече ${CFG.lev}`, "ok");
    tick().catch(() => {});
    return "Запущено: " + short(CFG.sym);
  }
  async function stop() {
    running = false; lsSet("an.run", false);
    for (const sym of [...HELD]) {   // знімаю тільки якорі; позиції і їх тейк-лімітки лишаються
      try { const od = (await priv("GET", "/v5/order/realtime", { category: "linear", symbol: sym, limit: 50 })).list || []; for (const o of od) if (/^an_a/.test(o.orderLinkId || "")) await cancel(sym, o.orderId); } catch (e) { /* ок */ }
    }
    log("СТОП: якорі зняті. Відкриті позиції лишаються з лімітками тейка — закриваються тільки в плюс.", "info");
    return "Зупинено";
  }
  function view() {
    const unreal = VIEW.rows.reduce((a, r) => a + r.pos.reduce((b, p) => b + (p.upnl || 0), 0), 0);
    return { running, cfg: Object.assign({ pickSym: CFG.sym }, CFG), rows: VIEW.rows, cand: [], err: VIEW.err,
      pnl: { since: ST.since, realized: ST.realized || 0, unreal: +unreal.toFixed(4), total: +((ST.realized || 0) + unreal).toFixed(4), closed: ST.closed || 0 }, log: LOG.slice(0, 60) };
  }
  timer = setInterval(() => { tick().catch(() => {}); }, 3000);
  return { start, stop, setCfg: () => {}, view };
}

module.exports = { create };
