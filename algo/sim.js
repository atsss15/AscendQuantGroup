import { take, auction, makeRng } from './matching.js';

/**
 * Simulate one trading day.
 *
 * Each tick:
 *   1. The price model moves; maker bots post quotes (the resting book).
 *   2. Every algorithm gets the same snapshot (Prosperity-style TradingState) and answers at once.
 *      Orders that would break a product's position limit are all rejected for that product.
 *   3. Algorithm orders take liquidity from the bot quotes (price priority; at the same price, faster algorithms first).
 *   4. Algorithm orders that cross each other clear in a uniform-price batch auction.
 *      Queue at a price: bot quotes first (posted at the start of the tick), then algorithms in order of the CPU
 *      time their Trader.run took this tick. Ties are broken at random.
 *   5. What's left rests in the book; taker bots trade against bot quotes and algorithm orders alike.
 *   6. Everything is cancelled. Algorithms see their fills and the market's trades next tick.
 *      On their own fills they see who was on the other side (a player's name or a bot's id);
 *      the market's other trades are anonymous.
 * End of day: positions are marked at the products' fair value.
 *
 * Fees (a design with `world.fees(t)` only): between each tick and the next, cash earns (or pays) the design's short
 * rate, and long positions pay the design's storage cost per unit. Cash is the player's balance (opts.balances) plus
 * the day's trade cash in every product except futures (kind 'future': nothing changes hands until settlement). Both
 * accrue after each tick's trades and are settled at the close.
 *
 * @param {object} opts
 * @param {object} opts.config   competition config (products, ticks, model, bots) — see games/algo/config.js
 * @param {number} opts.day      day number (shows up in the data). A product with firstDay / expiryDay is listed only
 *                               from its first day through its expiry day.
 * @param {number} opts.seed     seeds the price model, bots and tie-breaks; same seed + same orders = same day
 * @param {Array<{name: string, label?: string, run: (state) => Promise<{orders?, traderData?, logs?, error?}>}>} opts.agents
 *                               label: the name other players see as their counterparty (defaults to name)
 * @param {boolean} [opts.record] keep the full price/trade record (for data files)
 * @param {object} [opts.carry]  the state the previous day ended in, so this day continues the same series
 *                               (returned as `carry` at the end of each day, if the design supports it)
 * @param {object} [opts.balances] agent name → money held going into the day (earns interest when the design has fees)
 */
export async function simulateDay({ config, day, seed, agents = [], record = true, options = {}, carry = null, balances = {}, onProgress }) {
  // separate random streams, so bots and prices replay identically whatever the algorithms do
  const botRng = makeRng(seed ^ 0x85ebca6b);
  const matchRng = makeRng(seed ^ 0xc2b2ae35);
  const products = listedOn(config.products, day);
  const symbols = products.map((p) => p.symbol);
  const limits = Object.fromEntries(products.map((p) => [p.symbol, p.limit]));
  const known = new Set(symbols);
  const listings = listingsOf(config, products);
  const funded = products.filter((p) => p.kind !== 'future').map((p) => p.symbol); // futures need no cash
  const world = config.model.create({ rng: makeRng(seed ^ 0x9e3779b9), day, ticks: config.ticks, products, options, carry });
  const fees = typeof world.fees === 'function';
  const YEAR_TICKS = 365 * config.ticks;

  const accounts = new Map(); // owner -> { cash: {sym}, pos: {sym}, volume: {sym} }
  const account = (owner) => {
    if (!accounts.has(owner)) accounts.set(owner, { cash: zero(symbols), pos: zero(symbols), volume: zero(symbols) });
    return accounts.get(owner);
  };
  for (const a of agents) account(a.name);
  // the players' fees so far today: interest on the balance and on trade cash, storage per product
  const accrued = new Map(agents.map((a) => [a.name, { balance: Number(balances[a.name]) || 0, onBalance: 0, onTrading: 0, storage: zero(symbols) }]));
  const agentNames = new Set(agents.map((a) => a.name));
  const labels = new Map(agents.map((a) => [a.name, a.label ?? a.name]));
  const labelOf = (owner) => labels.get(owner) ?? owner; // bots go by their id
  const agentState = new Map(agents.map((a) => [a.name, { traderData: '', ownTrades: emptyBySymbol(symbols), marketTrades: emptyBySymbol(symbols), fills: [], logs: [], errors: new Map(), rejected: 0, cpu: { total: 0, max: 0, n: 0 } }]));
  // repeated errors are grouped: first occurrence + count
  const addError = (st, timestamp, msg) => {
    const key = String(msg).trim().split('\n').at(-1).replace(/\(position -?\d+\)/, '');
    const e = st.errors.get(key);
    if (e) e.count++;
    else if (st.errors.size < 50) st.errors.set(key, { timestamp, msg: String(msg), count: 1 });
  };

  const priceRows = [];
  const tradeRows = [];
  const observationRows = [];
  let lastFair = {};

  for (let t = 0; t < config.ticks; t++) {
    const timestamp = t * (config.tickStep ?? 100);
    const fair = world.step(t);
    lastFair = fair;
    // features published with this tick (weather and the like), shown to algorithms as plainValueObservations.
    // playerOpen: the algorithms' open positions per symbol (by size, long or short) as of the tick's start, for a
    // design that publishes them (e.g. in open interest). Every day starts flat, so it starts at 0 each day.
    const playerOpen = agents.length ? Object.fromEntries(symbols.map((s) => [s, agents.reduce((n, a) => n + Math.abs(account(a.name).pos[s]), 0)])) : {};
    const observed = world.observations?.(t, { playerOpen }) ?? {};
    if (record && Object.keys(observed).length) observationRows.push({ day, timestamp, ...observed });
    // world: the price model (bots may read its state); shared: scratch space bots can use to coordinate within a tick
    const ctx = { t, timestamp, fair, rng: botRng, symbols, products: config.products, world, shared: {} };

    // 1. maker bots quote
    const resting = Object.fromEntries(symbols.map((s) => [s, []]));
    for (const bot of config.bots) {
      for (const o of normalize(bot.quote?.({ ...ctx, position: account(bot.name).pos }) ?? [], bot.name, known)) resting[o.symbol].push(o);
    }

    // 2. snapshot + algorithms
    const depths = Object.fromEntries(symbols.map((s) => [s, depthOf(resting[s])]));
    if (record) for (const s of symbols) priceRows.push(priceRow(day, timestamp, s, depths[s]));

    const replies = await Promise.all(agents.map((a) => {
      const st = agentState.get(a.name);
      return a.run({
        timestamp,
        traderData: st.traderData,
        listings,
        order_depths: depths,
        own_trades: st.ownTrades,
        market_trades: st.marketTrades,
        position: Object.fromEntries(symbols.filter((s) => account(a.name).pos[s]).map((s) => [s, account(a.name).pos[s]])),
        observations: { plain: observed },
      });
    }));

    const playerOrders = Object.fromEntries(symbols.map((s) => [s, []]));
    agents.forEach((a, i) => {
      const st = agentState.get(a.name);
      const reply = replies[i] ?? {};
      if (typeof reply.traderData === 'string') st.traderData = reply.traderData.slice(0, 50000);
      if (reply.logs) st.logs.push(...[].concat(reply.logs).map((l) => `[${timestamp}] ${l}`));
      if (reply.error) addError(st, timestamp, reply.error);
      if (Number.isFinite(reply.cpuUs)) {
        st.cpu.total += reply.cpuUs;
        st.cpu.max = Math.max(st.cpu.max, reply.cpuUs);
        st.cpu.n++;
      }
      // faster code queues earlier at the same price (bot quotes have priority 0)
      const priority = 1 + (Number.isFinite(reply.cpuUs) ? reply.cpuUs : 1e9);
      const orders = new Map(); // symbol → this algorithm's orders for it, in the order sent
      for (const o of normalize(reply.orders ?? [], a.name, known, (msg) => addError(st, timestamp, msg))) {
        if (!orders.has(o.symbol)) orders.set(o.symbol, []);
        orders.get(o.symbol).push({ ...o, priority });
      }
      for (const s of symbols) {
        const mine = orders.get(s);
        if (!mine) continue;
        const pos = account(a.name).pos[s];
        const buys = mine.filter((o) => o.qty > 0).reduce((n, o) => n + o.qty, 0);
        const sells = mine.filter((o) => o.qty < 0).reduce((n, o) => n - o.qty, 0);
        if (pos + buys > limits[s] || pos - sells < -limits[s]) {
          st.rejected++;
          addError(st, timestamp, `${s}: orders rejected, they could take your position past the ±${limits[s]} limit (position ${pos})`);
          continue;
        }
        playerOrders[s].push(...mine);
      }
    });

    // 3–5. matching
    const trades = [];
    for (const s of symbols) {
      take(resting[s], playerOrders[s], matchRng, trades);
      const d = depths[s];
      auction(playerOrders[s], d.mid ?? fair[s], matchRng, trades);
      for (const o of playerOrders[s]) if (o.remaining > 0) resting[s].push(o);
    }
    for (const bot of config.bots) {
      if (!bot.take) continue;
      // each symbol's depth is built when the bot first reads it, from what rests at that moment
      const book = lazyBook(resting);
      for (const o of normalize(bot.take({ ...ctx, book, position: account(bot.name).pos }) ?? [], bot.name, known)) {
        // a bot order may carry match(restingOrder) → boolean to choose which resting orders it can trade with
        const pool = typeof o.match === 'function' ? resting[o.symbol].filter(o.match) : resting[o.symbol];
        take(pool, [o], matchRng, trades);
      }
    }

    // 6. settle trades, tell algorithms next tick
    for (const st of agentState.values()) {
      st.ownTrades = emptyBySymbol(symbols);
      st.marketTrades = emptyBySymbol(symbols);
    }
    for (const tr of trades) {
      const b = account(tr.buyer);
      const s = account(tr.seller);
      b.pos[tr.symbol] += tr.qty;
      s.pos[tr.symbol] -= tr.qty;
      b.cash[tr.symbol] -= tr.qty * tr.price;
      s.cash[tr.symbol] += tr.qty * tr.price;
      b.volume[tr.symbol] += tr.qty;
      s.volume[tr.symbol] += tr.qty;
      const reveal = config.revealCounterparties;
      for (const [name, st] of agentState) {
        const own = tr.buyer === name || tr.seller === name;
        // own fills name the counterparty; other trades only if the design reveals them
        const side = (who) => (who === name ? 'SUBMISSION' : own || reveal ? labelOf(who) : '');
        const view = { symbol: tr.symbol, price: tr.price, quantity: tr.qty, buyer: side(tr.buyer), seller: side(tr.seller), timestamp };
        (own ? st.ownTrades : st.marketTrades)[tr.symbol].push(view);
        if (own && st.fills.length < 50000) {
          const bought = tr.buyer === name;
          st.fills.push([timestamp, tr.symbol, bought ? tr.qty : -tr.qty, tr.price, labelOf(bought ? tr.seller : tr.buyer)]);
        }
      }
      if (record) tradeRows.push({ timestamp, buyer: tr.buyer, seller: tr.seller, symbol: tr.symbol, price: tr.price, quantity: tr.qty, botBuyer: !agentNames.has(tr.buyer), botSeller: !agentNames.has(tr.seller) });
    }

    // 7. fees for the time until the next tick (none after the close)
    if (fees && t < config.ticks - 1 && agents.length) {
      const f = world.fees(t);
      const k = (f?.rate ?? 0) / YEAR_TICKS;
      for (const a of agents) {
        const acc = account(a.name);
        const x = accrued.get(a.name);
        let cash = 0;
        for (const s of funded) cash += acc.cash[s];
        x.onBalance += k * x.balance;
        x.onTrading += k * cash;
        for (const s in f?.storage ?? {}) if (acc.pos[s] > 0) x.storage[s] += f.storage[s] * acc.pos[s];
      }
    }
    if (onProgress && t % 100 === 0) onProgress(t / config.ticks);
  }

  // mark to fair value (the model may supply its own end-of-day marks)
  const mark = world.mark?.() ?? lastFair;
  const results = {};
  for (const a of agents) {
    const acc = account(a.name);
    const st = agentState.get(a.name);
    const x = accrued.get(a.name);
    const byProduct = {};
    let total = 0;
    let storage = 0;
    for (const s of symbols) {
      // storage is part of the product's P&L (it's what holding it cost)
      const pnl = acc.cash[s] + acc.pos[s] * (mark[s] ?? 0) - x.storage[s];
      byProduct[s] = { pnl: round2(pnl), position: acc.pos[s], volume: acc.volume[s], ...(x.storage[s] ? { storage: round2(x.storage[s]) } : {}) };
      total += pnl;
      storage += x.storage[s];
    }
    total += x.onBalance + x.onTrading;
    const errors = [...st.errors.values()].map((e) => `[${e.timestamp}] ${e.msg}${e.count > 1 ? `\n    (happened ${e.count} times; first shown)` : ''}`);
    // Trader.run CPU time per call (ms, to 0.1µs)
    const speed = st.cpu.n ? { avgMs: Math.round((st.cpu.total / st.cpu.n) * 10) / 10000, maxMs: Math.round(st.cpu.max * 10) / 10000 } : null;
    const feeLines = fees ? { interest: { balance: round2(x.balance), onBalance: round2(x.onBalance), onTrading: round2(x.onTrading) }, storage: round2(storage) } : {};
    results[a.name] = { pnl: round2(total), byProduct, ...feeLines, errors, logs: st.logs.slice(-200), rejected: st.rejected, fills: st.fills, speed };
  }
  // the bots' own books, for checking a design (never shown to players)
  const bots = {};
  for (const [owner, acc] of accounts) {
    if (agentNames.has(owner)) continue;
    const byProduct = Object.fromEntries(symbols.map((s) => [s, round2(acc.cash[s] + acc.pos[s] * (mark[s] ?? 0))]));
    bots[owner] = { pnl: round2(Object.values(byProduct).reduce((a, b) => a + b, 0)), byProduct, volume: Object.values(acc.volume).reduce((a, b) => a + b, 0) };
  }
  return { day, seed, results, bots, fair: lastFair, mark, priceRows, tradeRows, observationRows, carry: world.carry?.() ?? null };
}

/** Validate orders from a bot or algorithm: integer price, non-zero integer quantity, known symbol (`known`: a Set). */
function normalize(orders, owner, known, warn, bot = !warn) {
  const out = [];
  for (const o of Array.isArray(orders) ? orders : []) {
    const symbol = o?.symbol;
    const price = Number(o?.price);
    const qty = Number(o?.quantity ?? o?.qty);
    if (!known.has(symbol)) {
      warn?.(`unknown product ${JSON.stringify(symbol)}`);
      continue;
    }
    if (!Number.isInteger(price) || !Number.isInteger(qty) || qty === 0) {
      warn?.(`${symbol}: order needs an integer price and a non-zero integer quantity (got ${o?.price}, ${o?.quantity ?? o?.qty})`);
      continue;
    }
    out.push({ owner, symbol, price, qty, remaining: Math.abs(qty), agent: !bot, priority: 0, ...(bot && typeof o.match === 'function' ? { match: o.match } : {}) });
  }
  return out;
}

/**
 * What algorithms get as `state.listings`: Prosperity's {symbol, product, denomination}, plus a product's optional
 * contract terms (underlying, kind, strike, expiryDay) when the design gives them. Built once per day.
 */
function listingsOf(config, products) {
  const denomination = config.currency ?? 'SEASHELLS';
  return Object.fromEntries(products.map((p) => {
    const listing = { symbol: p.symbol, product: p.symbol, denomination };
    for (const k of LISTING_TERMS) if (p[k] != null) listing[k] = p[k];
    return [p.symbol, listing];
  }));
}
export const LISTING_TERMS = ['underlying', 'kind', 'strike', 'expiryDay', 'firstDay'];

/** The products trading on `day`: those without dates always; a dated one from its firstDay through its expiryDay. */
export function listedOn(products, day) {
  if (!Number.isFinite(day)) return products;
  return products.filter((p) => (p.firstDay == null || day >= p.firstDay) && (p.expiryDay == null || day <= p.expiryDay));
}

/**
 * A taker bot's view of the book, { [symbol]: OrderDepth }, read-only. A symbol's depth is built the first time the
 * bot reads it (nothing trades while a bot decides, so that is the book as it stood when the bot was asked), so a bot
 * that looks at a few symbols doesn't pay for all of them. A view read after its bot's turn shows the book then.
 */
function lazyBook(resting) {
  const listed = (key) => typeof key === 'string' && Object.hasOwn(resting, key);
  const build = (built, key) => {
    if (listed(key) && !Object.hasOwn(built, key)) built[key] = depthOf(resting[key]);
  };
  const readOnly = () => {
    throw new TypeError('the book is read-only');
  };
  return new Proxy({}, {
    get(built, key, receiver) {
      build(built, key);
      return Reflect.get(built, key, receiver);
    },
    getOwnPropertyDescriptor(built, key) {
      build(built, key);
      return Reflect.getOwnPropertyDescriptor(built, key);
    },
    has: (built, key) => listed(key) || Reflect.has(built, key),
    ownKeys: () => Reflect.ownKeys(resting), // same keys, in the same order, as the book a plain object would be
    set: readOnly,
    defineProperty: readOnly,
    deleteProperty: readOnly,
  });
}

/**
 * Aggregate resting orders into a Prosperity OrderDepth: buy_orders {price: vol}, sell_orders {price: -vol}. The
 * price levels, best first, ride along as non-enumerable `bids` / `asks` (not sent to algorithms).
 */
function depthOf(orders) {
  // a book has a handful of levels: plain arrays beat a Map here
  const bids = [];
  const bidVol = [];
  const asks = [];
  const askVol = [];
  for (const o of orders) {
    if (o.remaining <= 0) continue;
    const [px, vol] = o.qty > 0 ? [bids, bidVol] : [asks, askVol];
    const k = px.indexOf(o.price);
    if (k >= 0) vol[k] += o.remaining;
    else {
      px.push(o.price);
      vol.push(o.remaining);
    }
  }
  const bidOrder = bids.map((_, k) => k).sort((a, b) => bids[b] - bids[a]);
  const askOrder = asks.map((_, k) => k).sort((a, b) => asks[a] - asks[b]);
  const buyOrders = {};
  const sellOrders = {};
  const bidsSorted = bidOrder.map((k) => bids[k]);
  const asksSorted = askOrder.map((k) => asks[k]);
  for (const k of bidOrder) buyOrders[bids[k]] = bidVol[k];
  for (const k of askOrder) sellOrders[asks[k]] = -askVol[k];
  const mid = bids.length && asks.length ? (bidsSorted[0] + asksSorted[0]) / 2 : null;
  const depth = { buy_orders: buyOrders, sell_orders: sellOrders, mid };
  Object.defineProperty(depth, 'bids', { value: bidsSorted });
  Object.defineProperty(depth, 'asks', { value: asksSorted });
  return depth;
}

const LEVEL_KEYS = [1, 2, 3].map((n) => [`bid_price_${n}`, `bid_volume_${n}`, `ask_price_${n}`, `ask_volume_${n}`]);
function priceRow(day, timestamp, symbol, depth) {
  const { bids, asks } = depth;
  const row = { day, timestamp, product: symbol };
  for (let i = 0; i < 3; i++) {
    row[LEVEL_KEYS[i][0]] = bids[i] ?? '';
    row[LEVEL_KEYS[i][1]] = i < bids.length ? depth.buy_orders[bids[i]] : '';
  }
  for (let i = 0; i < 3; i++) {
    row[LEVEL_KEYS[i][2]] = asks[i] ?? '';
    row[LEVEL_KEYS[i][3]] = i < asks.length ? -depth.sell_orders[asks[i]] : '';
  }
  row.mid_price = depth.mid ?? '';
  row.profit_and_loss = 0;
  return row;
}

const zero = (symbols) => Object.fromEntries(symbols.map((s) => [s, 0]));
const emptyBySymbol = (symbols) => Object.fromEntries(symbols.map((s) => [s, []]));
const round2 = (n) => Math.round(n * 100) / 100;

export const PRICE_COLUMNS = ['day', 'timestamp', 'product', 'bid_price_1', 'bid_volume_1', 'bid_price_2', 'bid_volume_2', 'bid_price_3', 'bid_volume_3', 'ask_price_1', 'ask_volume_1', 'ask_price_2', 'ask_volume_2', 'ask_price_3', 'ask_volume_3', 'mid_price', 'profit_and_loss'];

/** Prosperity-style semicolon CSV. */
export function toCsv(rows, columns) {
  return [columns.join(';'), ...rows.map((r) => columns.map((c) => r[c] ?? '').join(';'))].join('\n') + '\n';
}
