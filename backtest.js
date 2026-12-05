// Прогін входу на пробій по хвилинних свічках. Наближення: рівні беруться з попередніх N закритих хвилин;
// якщо в одній свічці могли спрацювати і стоп, і тейк, рахується стоп.
"use strict";
const FEE = { taker: 0.055, maker: 0.02, slipIn: 0.02, slipStop: 0.05 };   // % від обсягу
const LOOKS = [1, 5, 15, 30, 60], TAKES = [0.5, 1, 1.5, 2, 3], STOPS = [0.5, 1, 2, 3];

// candles: [time, open, high, low, close] від старих до нових; повертає угоди [індекс входу, результат %]
function run(candles, tick, { look, take, stop, fade }) {
  const trades = [];
  let pos = null;
  for (let i = look; i < candles.length; i++) {
    const [, o, h, l, c] = candles[i];
    let fresh = false;
    if (!pos) {
      let hh = -Infinity, ll = Infinity;
      for (let k = i - look; k < i; k++) { if (candles[k][2] > hh) hh = candles[k][2]; if (candles[k][3] < ll) ll = candles[k][3]; }
      const up = h >= hh + tick, dn = l <= ll - tick;
      if (!up && !dn) continue;
      const hiFirst = up && (!dn || Math.abs(hh - o) <= Math.abs(o - ll));
      const level = hiFirst ? Math.max(hh + tick, o) : Math.min(ll - tick, o);
      const d = (hiFirst ? 1 : -1) * (fade ? -1 : 1);
      pos = { d, px: level, i };
      fresh = true;
    }
    const { d, px } = pos, sl = px * (1 - d * stop / 100), tp = px * (1 + d * take / 100);
    const inCost = fade ? FEE.maker : FEE.taker + FEE.slipIn;
    const hitSl = d > 0 ? l <= sl : h >= sl;
    const hitTp = fresh ? (d > 0 ? c >= tp : c <= tp) : (d > 0 ? h >= tp : l <= tp);   // у свічці входу тейк тільки за закриттям
    if (hitSl) trades.push([pos.i, -stop - inCost - FEE.taker - FEE.slipStop]);
    else if (hitTp) trades.push([pos.i, take - inCost - FEE.maker]);
    else continue;
    pos = null;
  }
  return trades;
}

function sum(trades, usdt, from, to) {
  let n = 0, wins = 0, pnl = 0;
  for (const [i, r] of trades) if (i >= from && i < to) { n++; if (r > 0) wins++; pnl += r / 100 * usdt; }
  return { n, wins, pnl: +pnl.toFixed(3) };
}

// підбір на перших 2/3 періоду, перевірка на останній 1/3
function grid(candles, tick, usdt) {
  const cut = Math.floor(candles.length * 2 / 3), rows = [];
  for (const fade of [false, true]) for (const look of LOOKS) for (const take of TAKES) for (const stop of STOPS) {
    const t = run(candles, tick, { look, take, stop, fade });
    rows.push({ fade, look, take, stop, all: sum(t, usdt, 0, candles.length), train: sum(t, usdt, 0, cut), check: sum(t, usdt, cut, candles.length) });
  }
  return rows;
}

function report(candles, tick, cfg) {
  cfg = Object.assign({}, cfg, { look: Math.max(1, Math.round(cfg.look)) });   // тест тільки по хвилинних свічках
  const rows = grid(candles, tick, cfg.usdt), enough = rows.filter(r => r.train.n >= 20);
  const best = (list) => [...list].sort((a, b) => b.train.pnl - a.train.pnl).slice(0, 5);
  const cur = run(candles, tick, { look: cfg.look, take: cfg.take, stop: cfg.stop, fade: cfg.mode === "fade" });
  return {
    days: +((candles.length) / 1440).toFixed(1), usdt: cfg.usdt,
    current: { mode: cfg.mode === "fade" ? "відскок" : "пробій", look: cfg.look, take: cfg.take, stop: cfg.stop, all: sum(cur, cfg.usdt, 0, candles.length) },
    breakout: best(enough.filter(r => !r.fade)), fade: best(enough.filter(r => r.fade)),
    total: rows.length, both: rows.filter(r => r.train.pnl > 0 && r.check.pnl > 0 && r.train.n >= 20).length,
  };
}
module.exports = { run, report, FEE };
