// Нейтральна сітка мікротейків на одній монеті (Hedge): лімітки BUY нижче ціни (лонг), SELL вище (шорт).
// Виконався рівень — ставиться тейк на крок; тейк виконався — рівень виставляється знову.
// Трейлінг сітки: коли на боці немає відкритих рівнів, а ціна відійшла на 2+ кроки, заявки цього боку
// (і його стоп) підтягуються за ціною. Від ціни не відсуваються ніколи.
// Режим «замок» (pair): лонг і шорт тримаються завжди; сторона, що закрилась у плюс, одразу відкривається знову
// біля поточної ціни. Стоп — у % від входу сторони; спрацював — усе закривається.
// За краєм сітки стоп: усе знімається й закривається, сітка вимикається. Ордери з міткою gr_.
"use strict";
const DEF = { levels: 5, step: 0.4, usdt: 5, stop: 1, follow: 1, pair: 0 };
const LIMITS = { levels: [1, 15], step: [0.15, 5], usdt: [5, 200], stop: [0.3, 10], follow: [0, 1], pair: [0, 1] };
const FEE = 0.02;   // % мейкера за сторону

function create(h) {
  const { priv, post, cancel, inst, rnd, prepare, idx, bx, lsGet, lsSet, log, errLog, short, now } = h;
  let G = lsGet("gr.state", null), busy = false;
  const CFG = Object.assign({}, DEF, lsGet("gr.cfg", {}));
  const save = () => lsSet("gr.state", G);
  const link = (k) => `gr_${k}${now().toString(36)}${Math.floor(Math.random() * 1e5)}`;
  const quote = async (sym) => { const x = ((await bx("/v5/market/tickers", { query: { category: "linear", symbol: sym } })).list || [])[0]; return +x.lastPrice; };
  const openOrders = async (sym) => (await priv("GET", "/v5/order/realtime", { category: "linear", symbol: sym, limit: 50 })).list || [];

  function setCfg(o) {
    for (const k of Object.keys(DEF)) {
      const v = Number(String((o || {})[k] ?? "").replace(",", ".") || NaN);
      if (Number.isFinite(v)) CFG[k] = Math.max(LIMITS[k][0], Math.min(LIMITS[k][1], v));
    }
    CFG.levels = Math.round(CFG.levels); lsSet("gr.cfg", CFG);
  }

  function qtyAt(i, price) {
    let qty = +rnd(((G && G.usdt) || CFG.usdt) / +price, i.step);
    if (qty < i.minQty) qty = i.minQty;
    if (qty * +price < i.minNot) qty = +rnd(i.minNot * 1.02 / +price, i.step, true);
    return String(qty);
  }

  // Трейлінг: підтягую порожній бік сітки за ціною (amend, щоб не загубити виконання)
  async function follow(i, last, orders, positions) {
    const sym = G.sym, step = G.step / 100;
    for (const side of ["Buy", "Sell"]) {
      const buy = side === "Buy", d = buy ? 1 : -1;
      const Ls = G.levels.filter(L => L.side === side).sort((a, b) => d * (+b.price - +a.price));
      if (positions.some(p => p.side === side) || Ls.some(L => L.state === "take")) continue;
      if (orders.some(o => o.side === side && /^gr_e/.test(o.orderLinkId || "") && +o.cumExecQty > 0)) continue;
      if (d * (last - +Ls[0].price) / last < 2 * step) continue;
      let moved = 0;
      for (let k = 0; k < Ls.length; k++) {
        const L = Ls[k], price = rnd(last * (1 - d * (k + 1) * step), i.tick, !buy), qty = qtyAt(i, price);
        if (L.link) {
          try { await post("/v5/order/amend", { category: "linear", symbol: sym, orderLinkId: L.link, price, qty }); }
          catch (e) { errLog("gram" + e.code, `СІТКА: не вдалося зсунути рівень: ${e.message}`); break; }
        }
        L.price = price; L.qty = qty; moved++; save();
      }
      if (moved === Ls.length) {
        const edge = +Ls[Ls.length - 1].price * (1 - d * G.stop / 100);
        G[buy ? "stopLong" : "stopShort"] = rnd(edge, i.tick, !buy);
        G.shifts = (G.shifts || 0) + 1; save();
      }
    }
  }

  const book = async (sym) => { const x = ((await bx("/v5/market/tickers", { query: { category: "linear", symbol: sym } })).list || [])[0]; return { Buy: x.bid1Price, Sell: x.ask1Price }; };
  const stopKey = (side) => (side === "Buy" ? "stopLong" : "stopShort");

  async function start(sym, cfg) {
    if (G) throw new Error("Сітка вже стоїть на " + short(G.sym) + ". Спочатку «Прибрати сітку» і дочекайтесь тейків");
    setCfg(cfg);
    const i = await inst(sym);
    const pos = (await priv("GET", "/v5/position/list", { category: "linear", symbol: sym })).list || [];
    if (pos.some(p => +p.size > 0)) throw new Error("На " + short(sym) + " є відкрита позиція — дочекайтесь закриття або закрийте її");
    for (const o of await openOrders(sym)) if (/^br_/.test(o.orderLinkId || "")) await cancel(sym, o.orderId);
    await prepare(sym);
    if (!idx(sym, "Buy")) throw new Error("Не вдалося увімкнути режим Hedge для " + short(sym));
    const mid = await quote(sym), levels = [];
    for (let n = 1; n <= CFG.levels; n++) for (const side of ["Buy", "Sell"]) {
      const d = side === "Buy" ? 1 : -1, price = rnd(mid * (1 - d * n * CFG.step / 100), i.tick, d < 0);
      levels.push({ side, price, qty: qtyAt(i, price), state: "wait", link: "" });
    }
    if (CFG.pair) levels.splice(0, levels.length, ...["Buy", "Sell"].map(side => ({ side, price: rnd(mid, i.tick), qty: qtyAt(i, mid), state: "wait", link: "" })));
    const edge = (CFG.levels * CFG.step + CFG.stop) / 100;
    G = { sym, mid, levels, stopLong: rnd(mid * (1 - edge), i.tick), stopShort: rnd(mid * (1 + edge), i.tick, true), step: CFG.step, stop: CFG.stop, usdt: CFG.usdt, pair: !!CFG.pair, follow: !CFG.pair && !!CFG.follow, shifts: 0, active: true, takes: 0, profit: 0, at: now() };
    if (G.pair) { G.stopLong = G.stopShort = "0"; }
    save();
    if (G.pair) return log(`ЗАМОК ${short(sym)}: лонг і шорт по ${CFG.usdt} USDT · тейк ${CFG.step}% · стоп ${CFG.stop}% від входу`, "ok");
    log(`СІТКА ${short(sym)}: ${CFG.levels}+${CFG.levels} рівнів · крок/тейк ${CFG.step}% · ${CFG.usdt} USDT на рівень · стоп ${G.stopLong} / ${G.stopShort}${G.follow ? " · трейлінг" : ""}`, "ok");
  }

  async function off() {
    if (!G) return;
    G.active = false; save();
    for (const o of await openOrders(G.sym)) if (/^gr_e/.test(o.orderLinkId || "")) await cancel(G.sym, o.orderId);
    log("СІТКА: заявки входу знімаю. Відкриті рівні закриються своїми тейками або стопом.", "ok");
  }

  async function halt(positions) {
    const sym = G.sym;
    for (const o of await openOrders(sym)) if (/^gr_/.test(o.orderLinkId || "")) await cancel(sym, o.orderId);
    for (const p of positions) await post("/v5/order/create", { category: "linear", symbol: sym, side: p.side === "Buy" ? "Sell" : "Buy", orderType: "Market", qty: String(p.size), reduceOnly: true, positionIdx: +p.positionIdx || 0, orderLinkId: link("s") });
    log(`СІТКА ${short(sym)}: 🛑 ціна вийшла за стоп — усе знято й закрито, сітку вимкнено`, "err");
    G = null; save();
  }

  async function status(linkId) {
    const q = { category: "linear", symbol: G.sym, orderLinkId: linkId };
    let o = ((await priv("GET", "/v5/order/realtime", q)).list || [])[0];
    if (!o) o = ((await priv("GET", "/v5/order/history", q)).list || [])[0];
    return o;
  }

  async function tick() {
    if (busy || !G) return; busy = true;
    try {
      const sym = G.sym, i = await inst(sym), last = await quote(sym);
      const orders = await openOrders(sym);
      const open = new Set(orders.filter(o => /^(New|PartiallyFilled)$/.test(o.orderStatus || "New")).map(o => o.orderLinkId));
      const positions = ((await priv("GET", "/v5/position/list", { category: "linear", symbol: sym })).list || []).filter(p => +p.size > 0);
      await prepare(sym);
      if ((+G.stopLong && last <= +G.stopLong) || (+G.stopShort && last >= +G.stopShort)) return await halt(positions);
      for (const p of positions) {   // аварійний стоп лежить на біржі
        const sl = p.side === "Buy" ? G.stopLong : G.stopShort;
        if (+sl && Math.abs((+p.stopLoss || 0) - +sl) >= +i.tick / 2) {
          try { await post("/v5/position/trading-stop", { category: "linear", symbol: sym, positionIdx: +p.positionIdx || 0, stopLoss: sl, tpslMode: "Full", slOrderType: "Market", slTriggerBy: "LastPrice" }); }
          catch (e) { if (e.code !== 34040) errLog("grsl", `СІТКА: не вдалося поставити стоп ${sl}: ${e.message}`); }
        }
      }
      for (const L of G.levels) {
        const buy = L.side === "Buy", d = buy ? 1 : -1;
        if (L.link && open.has(L.link)) {
          if (G.pair && L.state === "entry") {   // вхід замка тримаю біля поточної ціни
            const px = (await book(sym))[L.side];
            if (+px !== +L.price) {
              try { await post("/v5/order/amend", { category: "linear", symbol: sym, orderLinkId: L.link, price: px }); L.price = px; save(); }
              catch (e) { errLog("gram" + e.code, `ЗАМОК: ${e.message}`); }
            }
          }
          continue;
        }
        if (L.link) {   // ордера немає серед відкритих — з'ясовую, що з ним
          const o = await status(L.link);
          if (!o) { if (now() - L.sent < 20000) continue; }
          else if (o.orderStatus === "New" || o.orderStatus === "PartiallyFilled") continue;
          const done = o ? +o.cumExecQty || 0 : 0;
          if (L.state === "entry" && done > 0) {
            L.state = "take"; L.held = String(done);
            if (G.pair) { const d = L.side === "Buy" ? 1 : -1; L.price = rnd(+o.avgPrice || +o.price, i.tick); G[stopKey(L.side)] = rnd(+L.price * (1 - d * G.stop / 100), i.tick, d < 0); }
          }
          else if (L.state === "take") {
            const left = +L.held - done;
            if (done > 0) G.profit += done * +L.price * (G.step - 2 * FEE) / 100;
            if (left <= +i.step / 2) { L.state = "wait"; G.takes++; }
            else if (!positions.some(p => p.side === L.side)) L.state = "wait";   // позицію закрито не тейком
            else L.held = rnd(left, i.step);
          } else L.state = "wait";
          L.link = ""; save();
        }
        if (G.pair && L.state === "wait") G[stopKey(L.side)] = "0";
        let body;
        if (L.state === "take" && !positions.some(p => p.side === L.side)) {
          // позиції цього боку вже немає (закрита стопом чи вручну) — тейк ставити нема на що
          L.gone = (L.gone || 0) + 1;
          if (L.gone >= 3) { L.state = "wait"; L.gone = 0; log(`СІТКА ${short(sym)}: рівень ${L.price} вже закрито на біржі — знімаю з обліку`); }
          save(); continue;
        }
        L.gone = 0;
        if (L.state === "take") {
          const tp = rnd(+L.price * (1 + d * G.step / 100), i.tick, buy);
          const passed = buy ? last >= +tp : last <= +tp;
          body = { side: buy ? "Sell" : "Buy", qty: L.held, price: passed ? rnd(last + d * +i.tick, i.tick, buy) : tp, reduceOnly: true, orderLinkId: link("x") };
        } else if (G.pair) {
          if (!G.active) continue;
          L.price = (await book(sym))[L.side]; L.qty = qtyAt(i, L.price);
          body = { side: L.side, qty: L.qty, price: L.price, orderLinkId: link("e") };
        } else {
          if (!G.active || (buy ? last <= +L.price : last >= +L.price)) continue;   // чекаю, поки ціна повернеться по свій бік рівня
          body = { side: L.side, qty: L.qty, price: L.price, orderLinkId: link("e") };
        }
        try {
          await post("/v5/order/create", Object.assign({ category: "linear", symbol: sym, orderType: "Limit", timeInForce: "PostOnly", positionIdx: idx(sym, L.side) }, body));
          L.link = body.orderLinkId; L.sent = now(); if (L.state === "wait") L.state = "entry"; save();
        } catch (e) { errLog("gr" + e.code, `СІТКА: ${e.message}`); }
      }
      if (G.active && G.follow) await follow(i, last, orders, positions);
      if (!G.active && !G.levels.some(L => L.state === "take")) { log(`СІТКА ${short(sym)}: прибрана (тейків ${G.takes}, ≈${G.profit.toFixed(3)} USDT)`, "ok"); G = null; }
      save();
    } catch (e) { errLog("grid", "СІТКА: " + e.message); }
    finally { busy = false; }
  }

  const view = () => ({ cfg: CFG, on: !!G, active: !!(G && G.active), sym: G ? G.sym : "", takes: G ? G.takes : 0, follow: !!(G && G.follow), pair: !!(G && G.pair), shifts: G ? G.shifts || 0 : 0, profit: G ? +G.profit.toFixed(4) : 0, filled: G ? G.levels.filter(L => L.state === "take").length : 0, stopLong: G && G.stopLong, stopShort: G && G.stopShort });
  return { start, off, tick, view, sym: () => (G ? G.sym : "") };
}
module.exports = { create };
