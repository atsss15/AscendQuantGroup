/* global CodeMirror */
/** Ascend Algo client: code editor, backtests, submissions, results, market data, admin controls. */
(() => {
  'use strict';

  // ------------------------------------------------------------------ helpers

  const $ = (sel) => document.querySelector(sel);

  function h(tag, props, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props ?? {})) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'style') el.style.cssText = v;
      else if (k in el && typeof el[k] !== 'function') el[k] = v;
      else el.setAttribute(k, v);
    }
    for (const c of children.flat(Infinity)) if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
    return el;
  }

  /** replaceChildren that accepts nested arrays and skips empty values. */
  const fill = (el, ...kids) => el.replaceChildren(...kids.flat(Infinity).filter((c) => c != null && c !== false && c !== ''));

  const storage = {
    get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
    set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
    del: (k) => { try { localStorage.removeItem(k); } catch { /* private mode */ } },
  };
  // shared with the exchange, so signing in on either page signs you in on both
  const TOKEN_KEY = 'xchg:ascend:token';

  function toast(msg, kind = 'info') {
    const el = h('div', { class: `toast ${kind}` }, msg);
    $('#toasts').append(el);
    setTimeout(() => el.classList.add('out'), 3500);
    setTimeout(() => el.remove(), 4000);
  }

  async function api(method, url, body) {
    const res = await fetch(`/algo/api${url}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${storage.get(TOKEN_KEY) ?? ''}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) {
      showLogin();
      throw new Error(data.error ?? 'Please sign in');
    }
    if (!res.ok) throw new Error(data.error ?? `Request failed (${res.status})`);
    return data;
  }
  const fileUrl = (url) => `/algo/api${url}${url.includes('?') ? '&' : '?'}token=${encodeURIComponent(storage.get(TOKEN_KEY) ?? '')}`;

  const fmt = (n, d = 2) => (n == null ? '–' : Number(n).toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d }));
  const signed = (n) => (n == null ? '–' : `${n > 0 ? '+' : ''}${fmt(n)}`);
  const cls = (n) => (n > 0 ? 'up' : n < 0 ? 'down' : '');
  const time = (ts) => (ts ? new Date(ts).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '');
  // a scheduled time, shown in the schedule's time zone (e.g. "Wed, Nov 4, 12:00 PM EST")
  const when = (ms, timeZone) => new Date(ms).toLocaleString([], { timeZone, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
  const duration = (ms) => (ms < 1 ? `${(ms * 1000).toFixed(1)}µs` : `${ms.toFixed(2)}ms`);
  const COLORS = ['#58a6ff', '#3fb950', '#f85149', '#d29922', '#bc8cff', '#39c5cf', '#ff7b72', '#ffa657', '#7ee787', '#f778ba', '#a5d6ff', '#e3b341', '#56d364', '#8b949e'];

  function download(name, text, type = 'text/csv') {
    const a = h('a', { href: URL.createObjectURL(new Blob([text], { type })), download: name });
    document.body.append(a);
    a.click();
    a.remove();
  }
  // data days: bots only, released for study; practice days: everyone trades but it doesn't count
  const dayLabel = (d) => (d.practice ? `Data day ${d.day}` : `Day ${d.day}${d.counts === false ? ' (practice)' : ''}`);

  function table(head, rows, empty, numCols = []) {
    if (!rows.length) return h('p', { class: 'muted small' }, empty);
    return h('div', { class: 'scroll-x' }, h('table', { class: 'list' },
      h('thead', {}, h('tr', {}, head.map((t, i) => h('th', { class: numCols.includes(i) ? 'num' : '' }, t)))),
      h('tbody', {}, rows)));
  }

  // ------------------------------------------------------------------ state

  // md.data: `${day}:${ranAt}:${product}` → that product's price rows (the most recent few)
  const store = { me: null, admin: null, editor: null, dirty: false, saving: null, open: new Set(), md:{ day: null, product: null, feature: null, rows: [], data: new Map(), obs: new Map() } };
  const FEATURES = '__features'; // the market-data tab showing the published features instead of a product

  // ------------------------------------------------------------------ sign in

  async function showLogin() {
    $('#login').hidden = false;
    try {
      const { names } = await fetch('/algo/api/accounts').then((r) => r.json());
      const sel = $('#login-name');
      if (!sel.options.length) fill(sel, h('option', { value: '' }, 'Who are you?'), names.map((n) => h('option', { value: n }, n)));
    } catch { /* offline */ }
  }

  $('#login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const res = await fetch('/algo/api/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: $('#login-name').value, password: $('#login-password').value }),
      }).then((r) => r.json());
      if (res.error) throw new Error(res.error);
      storage.set(TOKEN_KEY, res.token);
      $('#login').hidden = true;
      $('#login-password').value = '';
      if (res.firstSignIn) toast('Password saved. Use it next time (on the exchange too).');
      await load(true);
    } catch (err) {
      $('#login-error').textContent = err.message;
    }
  });

  $('#signout').addEventListener('click', () => {
    storage.del(TOKEN_KEY);
    location.reload();
  });

  // ------------------------------------------------------------------ editor

  function setupEditor(code) {
    const host = $('#editor-host');
    if (window.CodeMirror) {
      store.editor = CodeMirror(host, {
        value: code,
        mode: 'python',
        theme: 'material-darker',
        lineNumbers: true,
        indentUnit: 4,
        tabSize: 4,
        indentWithTabs: false,
        matchBrackets: true,
        extraKeys: {
          Tab: (cm) => (cm.somethingSelected() ? cm.indentSelection('add') : cm.replaceSelection('    ', 'end')),
          'Shift-Tab': (cm) => cm.indentSelection('subtract'),
          'Cmd-S': () => saveDraft(),
          'Ctrl-S': () => saveDraft(),
        },
      });
      store.editor.on('change', onEdit);
    } else {
      // CDN unavailable: plain textarea
      const ta = h('textarea', { class: 'fallback', spellcheck: false, value: code });
      ta.addEventListener('input', onEdit);
      ta.addEventListener('keydown', (e) => {
        if (e.key === 'Tab') {
          e.preventDefault();
          ta.setRangeText('    ', ta.selectionStart, ta.selectionEnd, 'end');
          onEdit();
        }
      });
      host.append(ta);
      store.editor = { getValue: () => ta.value, setValue: (v) => (ta.value = v) };
    }
  }

  const code = () => store.editor.getValue();

  let saveTimer = null;
  function onEdit() {
    store.dirty = true;
    $('#save-state').textContent = 'unsaved changes';
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveDraft, 1500);
  }

  async function saveDraft() {
    clearTimeout(saveTimer);
    if (!store.dirty) return;
    store.dirty = false;
    try {
      const d = await api('PUT', '/draft', { code: code() });
      $('#save-state').textContent = `saved ${new Date(d.savedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
    } catch (err) {
      store.dirty = true;
      $('#save-state').textContent = `not saved: ${err.message}`;
    }
  }
  window.addEventListener('beforeunload', (e) => {
    if (store.dirty) e.preventDefault();
  });

  $('#reset-template').addEventListener('click', () => {
    if (!confirm('Replace your code with the starting template? (Your submitted code is not affected.)')) return;
    store.editor.setValue(store.me.template);
    onEdit();
  });

  $('#download-code').addEventListener('click', () => download('trader.py', code(), 'text/x-python'));

  // ------------------------------------------------------------------ backtest + submit

  $('#bt-run').addEventListener('click', async () => {
    const day = $('#bt-day').value;
    if (day === '') return toast('No data to backtest on yet', 'error');
    const btn = $('#bt-run');
    btn.disabled = true;
    btn.textContent = 'Running…';
    fill($('#bt-output'), h('p', { class: 'muted' }, 'Running your algorithm through the day…'));
    saveDraft();
    try {
      renderBacktest(await api('POST', '/backtest', { code: code(), day: Number(day) }));
    } catch (err) {
      fill($('#bt-output'), h('pre', { class: 'log err' }, err.message));
    } finally {
      btn.disabled = false;
      btn.textContent = 'Run backtest';
    }
  });

  function renderBacktest(r) {
    const { rows: products, hidden } = productRows(r.byProduct ?? {});
    fill($('#bt-output'), 
      h('div', { class: 'toolbar' },
        h('span', { class: `pnl-big ${cls(r.pnl)}` }, signed(r.pnl)),
        h('span', { class: 'muted' }, `P&L on ${dayLabel(store.me.days.find((d) => d.day === r.day) ?? { day: r.day })} · ran in ${r.seconds.toFixed(1)}s`),
        r.speed ? h('span', { class: 'muted', title: 'CPU time per Trader.run call. At the same price, faster algorithms are earlier in the queue.' }, ` · Trader.run CPU ${duration(r.speed.avgMs)} avg, ${duration(r.speed.maxMs)} max`) : ''),
      table(['product', 'P&L', 'end position', 'volume'], products, '', [1, 2, 3]),
      hidden ? h('p', { class: 'muted small' }, `${hidden} contract${hidden === 1 ? '' : 's'} you didn’t trade aren’t shown.`) : '',
      feesText(r),
      r.rejected ? h('p', { class: 'muted small' }, `${r.rejected} order batches were rejected for breaking position limits.`) : '',
      counterparties(r),
      r.errors?.length ? [h('h3', {}, 'Errors'), h('pre', { class: 'log err' }, r.errors.join('\n'))] : '',
      r.logs?.length ? [h('h3', {}, 'Your prints (last 200)'), h('pre', { class: 'log' }, r.logs.join('\n'))] : '',
    );
  }

  /**
   * The backtest's P&L table rows. Products with an underlying are grouped under it: a total for the group, then the
   * underlying itself and the contracts on it that you traded (by strike). Returns the rows and how many were left out.
   */
  function productRows(byProduct) {
    const row = (label, v, style) => h('tr', {}, h('td', { style }, label), h('td', { class: `num ${cls(v.pnl)}` }, signed(v.pnl)),
      h('td', { class: 'num' }, v.position ?? ''), h('td', { class: 'num' }, v.volume));
    const meta = new Map((store.me?.products ?? []).map((p) => [p.symbol, p]));
    const symbols = Object.keys(byProduct);
    if (!symbols.some((s) => meta.get(s)?.underlying != null)) return { rows: symbols.map((s) => row(s, byProduct[s])), hidden: 0 };
    const groups = new Map(); // group (an underlying, or a product on its own) → its symbols
    for (const s of symbols) {
      const g = meta.get(s)?.underlying ?? s;
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(s);
    }
    const rows = [];
    let hidden = 0;
    for (const [g, members] of groups) {
      const contracts = members.filter((s) => s !== g).sort((a, b) => (meta.get(a)?.strike ?? 0) - (meta.get(b)?.strike ?? 0) || a.localeCompare(b));
      if (!contracts.length) {
        rows.push(row(g, byProduct[g]));
        continue;
      }
      const sum = (k) => members.reduce((n, s) => n + (byProduct[s][k] ?? 0), 0);
      rows.push(row(h('b', {}, `${g} (all)`), { pnl: Math.round(sum('pnl') * 100) / 100, volume: sum('volume') }));
      if (byProduct[g]) rows.push(row(g, byProduct[g], 'padding-left:18px'));
      for (const s of contracts) {
        if (!byProduct[s].volume && !byProduct[s].position) hidden++;
        else rows.push(row(s, byProduct[s], 'padding-left:18px'));
      }
    }
    return { rows, hidden };
  }

  /** The day's interest and storage lines (a round with fees only). The P&L above already includes both. */
  function feesText(r) {
    if (!r.interest) return '';
    const i = r.interest;
    return h('p', { class: 'muted small' },
      `Interest: ${signed(i.onBalance)} on your balance of ${Math.round(i.balance).toLocaleString()}, ${signed(i.onTrading)} on your trading cash. `,
      `Storage paid: ${signed(-(r.storage ?? 0))} (already in the products' P&L). Both are included in the total.`);
  }

  /** Who you traded with in a backtest: volume by counterparty, and all fills as a CSV. */
  function counterparties(r) {
    const fills = r.fills ?? [];
    if (!fills.length) return '';
    const by = {};
    for (const [, , q, , cp] of fills) {
      const x = (by[cp] ??= { bought: 0, sold: 0, fills: 0 });
      if (q > 0) x.bought += q;
      else x.sold -= q;
      x.fills++;
    }
    const rows = Object.entries(by)
      .sort((a, b) => b[1].bought + b[1].sold - (a[1].bought + a[1].sold))
      .map(([cp, x]) => h('tr', {}, h('td', {}, cp), h('td', { class: 'num' }, x.fills), h('td', { class: 'num' }, x.bought), h('td', { class: 'num' }, x.sold)));
    const csv = () => ['timestamp;product;quantity;price;counterparty', ...fills.map((f) => f.join(';'))].join('\n') + '\n';
    return [
      h('div', { class: 'toolbar' }, h('h3', {}, 'Who you traded with'), h('span', { class: 'grow' }),
        h('button', { type: 'button', class: 'small ghost', onclick: () => download(`backtest_fills_day_${r.day}.csv`, csv()) }, `Download fills (${fills.length})`)),
      table(['counterparty', 'fills', 'you bought', 'you sold'], rows, '', [1, 2, 3]),
    ];
  }

  $('#submit').addEventListener('click', async () => {
    const me = store.me;
    const at = me.schedule?.nextRunAt ? ` at ${when(me.schedule.nextRunAt, me.schedule.timeZone)}` : ' when the admin simulates the day';
    if (!confirm(`Submit this code for Day ${me.nextDay}? It replaces any earlier submission and runs${at}, and every day after until you submit again.`)) return;
    try {
      await saveDraft();
      const s = await api('POST', '/submit', { code: code() });
      toast(`Submitted for Day ${s.forDay}`);
      await load();
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  // ------------------------------------------------------------------ results

  function renderResults() {
    const me = store.me;
    const comp = me.days.filter((d) => !d.practice);
    let cum = 0;
    const mine = comp.map((d) => {
      if (d.counts) cum += d.mine?.pnl ?? 0;
      return h('tr', {},
        h('td', {}, dayLabel(d)),
        h('td', { class: `num ${cls(d.mine?.pnl)}` }, d.entered ? signed(d.mine?.pnl) : 'no entry'),
        h('td', { class: `num ${cls(cum)}` }, d.counts ? signed(cum) : h('span', { class: 'muted small' }, 'not counted')),
        h('td', { class: 'muted small' }, d.mine?.errors?.length ? `${d.mine.errors.length} errors` : ''),
        h('td', {}, d.entered && !d.archived ? [h('a', { href: fileUrl(`/days/${d.day}/own.csv`) }, 'trades'), ' ', h('a', { href: fileUrl(`/days/${d.day}/log.txt`) }, 'log')] : ''));
    });
    const latest = me.latestDay;
    const latestRows = (latest?.results ?? []).map((r, i) => h('tr', { class: r.name === me.name ? 'me' : '' },
      h('td', { class: 'num muted' }, i + 1), h('td', {}, r.name), h('td', { class: `num ${cls(r.pnl)}` }, signed(r.pnl))));
    const board = me.leaderboard.map((r, i) => h('tr', { class: r.name === me.name ? 'me' : '' },
      h('td', { class: 'num muted' }, i + 1), h('td', {}, r.name), h('td', { class: `num ${cls(r.total)}` }, signed(r.total))));
    const without = (me.without ?? []).map((w) => [
      h('h3', {}, `${daysText(w.days)} without ${listText(w.players.map((p) => p.name))}`),
      table(['#', 'player', 'P&L', 'change'], w.board.map((r, i) => h('tr', { class: r.name === me.name ? 'me' : '' },
        h('td', { class: 'num muted' }, i + 1), h('td', {}, r.name), h('td', { class: `num ${cls(r.total)}` }, signed(r.total)),
        h('td', { class: `num ${cls(r.total - r.actual)}` }, signed(r.total - r.actual)))), '', [0, 2, 3]),
    ]);
    fill($('#results'),
      me.practiceMode ? h('p', { class: 'small', style: 'color:var(--amber)' }, 'Practice week: days run as normal, but results don’t count toward the leaderboard yet.') : '',
      h('h3', {}, 'Leaderboard'),
      me.leaderboard.length ? [
        h('div', { class: 'lb-wrap' }, h('canvas', { id: 'lb-chart', height: 220 }), h('div', { id: 'lb-tip', class: 'lb-tip', hidden: true })),
        h('div', { id: 'lb-legend', class: 'legend' }),
        h('p', { class: 'muted small' }, 'Through each day, P&L marks positions to the mid price; each day ends at its official P&L, marked to fair value.'),
      ] : '',
      table(['#', 'player', 'total P&L'], board, me.practiceMode ? 'Nothing counts yet: it’s the practice week.' : 'The leaderboard fills in after the first day that counts.', [0, 2]),
      without.length ? folded('without', `Leaderboard without ${listText(me.without[0].players.map((p) => p.name))} (unofficial, for information)`,
        h('p', { class: 'muted small' }, 'Not part of the competition: this doesn’t count anywhere. The same days run again with these players left out: same seed and starting market, everyone else’s code from that day, and every order keeps its place in the queue. The bots react to who is trading, so prices can differ. Only the P&L is kept. “Change” is what leaving them out did to each player’s P&L on those days.'),
        without) : '',
      latest ? [h('h3', {}, `${dayLabel({ day: latest.day, counts: latest.counts })} standings`), table(['#', 'player', 'P&L'], latestRows, '', [0, 2])] : '',
      folded('mine', 'Your days', table(['day', 'P&L', 'total', '', ''], mine, 'No competition days have run yet.', [1, 2])),
    );
    if (me.leaderboard.length) drawLeaderboard(me);
  }

  // Monday first; the numbers are JavaScript's (0 = Sunday)
  const WEEK = [[1, 'Mon'], [2, 'Tue'], [3, 'Wed'], [4, 'Thu'], [5, 'Fri'], [6, 'Sat'], [0, 'Sun']];
  // "Kevin", "Kevin and Susie", "Attis, Kevin and Susie"
  const listText = (names) => (names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0] ?? '');
  // "every day", "every Wed, Thu and Fri"
  const weekdaysText = (days) => {
    if (!days) return 'every day';
    const names = WEEK.filter(([d]) => days.includes(d)).map(([, n]) => n);
    return `every ${listText(names)}`;
  };

  // "Day 2", "Days 1–3", "Days 1, 3"
  const daysText = (days) => (days.length === 1 ? `Day ${days[0]}`
    : days.every((d, i) => !i || d === days[i - 1] + 1) ? `Days ${days[0]}–${days.at(-1)}` : `Days ${days.join(', ')}`);

  /** A folded section that stays open or shut across the page's refreshes. */
  function folded(key, title, ...body) {
    return h('details', { class: 'fold', open: store.open.has(key), ontoggle: (e) => (e.target.open ? store.open.add(key) : store.open.delete(key)) },
      h('summary', {}, title), body);
  }

  /**
   * Each player's cumulative P&L through the days that count, tick by tick (sampled by the server; marked to the
   * mid price during a day, each day ending at its official P&L). Until those lines load, one point per day.
   */
  function drawLeaderboard(me) {
    const key = me.leaderboard.map((r) => `${r.userId}:${r.total}`).join();
    if (store.lb?.key !== key) {
      store.lb = { key, lines: null };
      api('GET', '/leaderboard-lines').then((lines) => {
        if (store.lb.key !== key) return;
        store.lb.lines = lines;
        if ($('#lb-chart')) plotLeaderboard(store.me, lines);
      }).catch(() => {});
    }
    const days = [...new Set(me.leaderboard.flatMap((r) => Object.keys(r.byDay).map(Number)))].sort((a, b) => a - b);
    const daily = {
      days: days.map((day) => ({ day, points: 1 })),
      players: me.leaderboard.map((r) => {
        let cum = 0;
        return { userId: r.userId, name: r.name, pts: days.map((d) => (cum += r.byDay[d] ?? 0)) };
      }),
    };
    plotLeaderboard(me, store.lb.lines ?? daily);
  }

  function plotLeaderboard(me, { days, players }) {
    const canvas = $('#lb-chart');
    const dpr = devicePixelRatio;
    const w = (canvas.width = canvas.clientWidth * dpr);
    const hgt = (canvas.height = 220 * dpr);
    const ctx = canvas.getContext('2d');
    // a player keeps their color whatever their rank
    const ids = players.map((p) => p.userId).sort();
    const rank = new Map(me.leaderboard.map((r, i) => [r.userId, i]));
    const lines = players
      .map((p) => ({ ...p, color: COLORS[ids.indexOf(p.userId) % COLORS.length], me: p.name === me.name }))
      .sort((a, b) => (rank.get(a.userId) ?? 1e9) - (rank.get(b.userId) ?? 1e9));
    const n = days.reduce((s, d) => s + d.points, 0);
    const all = lines.flatMap((l) => l.pts);
    const lo = Math.min(0, ...all);
    const hi = Math.max(0, ...all);
    const padL = 54 * dpr;
    const x = (i) => padL + ((w - padL - 10 * dpr) * i) / Math.max(n, 1);
    const y = (v) => hgt - 22 * dpr - ((hgt - 34 * dpr) * (v - lo)) / (hi - lo || 1);
    ctx.font = `${10 * dpr}px system-ui`;
    ctx.fillStyle = '#8b949e';
    ctx.strokeStyle = 'rgba(139,148,158,0.35)';
    ctx.lineWidth = dpr;
    ctx.beginPath();
    ctx.moveTo(padL, y(0));
    ctx.lineTo(w, y(0));
    ctx.stroke();
    ctx.fillText(fmt(hi, 0), 2, y(hi) + 4 * dpr);
    ctx.fillText(fmt(lo, 0), 2, y(lo));
    if (lo < 0 && hi > 0) ctx.fillText('0', 2, y(0) + 4 * dpr);
    // days: a faint divider at each start, the label under its middle
    let at = 0;
    const labelEvery = Math.ceil(days.length / 12);
    days.forEach((d, i) => {
      if (i) {
        ctx.strokeStyle = 'rgba(139,148,158,0.18)';
        ctx.beginPath();
        ctx.moveTo(x(at), 6 * dpr);
        ctx.lineTo(x(at), hgt - 22 * dpr);
        ctx.stroke();
      }
      const label = `Day ${d.day}`;
      const mid = d.points > 1 ? x(at + d.points / 2) - ctx.measureText(label).width / 2 : x(at + 1) - 14 * dpr;
      if (i % labelEvery === 0) ctx.fillText(label, Math.max(padL, Math.min(mid, w - ctx.measureText(label).width - 2)), hgt - 6 * dpr);
      at += d.points;
    });
    const dots = days.every((d) => d.points === 1);
    for (const l of [...lines].sort((a, b) => a.me - b.me)) {
      ctx.strokeStyle = l.color;
      ctx.fillStyle = l.color;
      ctx.lineWidth = (l.me ? 2.5 : 1.25) * dpr;
      ctx.lineJoin = 'round';
      ctx.beginPath();
      ctx.moveTo(x(0), y(0));
      l.pts.forEach((v, i) => ctx.lineTo(x(i + 1), y(v)));
      ctx.stroke();
      if (dots) l.pts.forEach((v, i) => ctx.fillRect(x(i + 1) - 2 * dpr, y(v) - 2 * dpr, 4 * dpr, 4 * dpr));
    }
    fill($('#lb-legend'), lines.map((l) => h('span', { class: l.me ? 'me' : '' }, h('i', { style: `background:${l.color}` }), l.name)));

    // hover: a crosshair, and everyone's P&L at that moment
    const base = document.createElement('canvas');
    base.width = w;
    base.height = hgt;
    base.getContext('2d').drawImage(canvas, 0, 0);
    const tip = $('#lb-tip');
    const where = (k) => {
      // which day sample k (1-based) falls in, and the tick it stands for
      let start = 0;
      for (const d of days) {
        if (k <= start + d.points) return { day: d.day, t: d.points > 1 ? (Math.round(((k - start) * me.ticks) / d.points) - 1) * (me.tickStep ?? 100) : null };
        start += d.points;
      }
      return null;
    };
    canvas.onmousemove = (e) => {
      const k = Math.min(n, Math.max(1, Math.round(((e.offsetX * dpr - padL) / (w - padL - 10 * dpr)) * n)));
      ctx.clearRect(0, 0, w, hgt); // the canvas is transparent: drawing the snapshot alone would leave old crosshairs
      ctx.drawImage(base, 0, 0);
      ctx.strokeStyle = 'rgba(210,153,34,0.8)';
      ctx.lineWidth = dpr;
      ctx.beginPath();
      ctx.moveTo(x(k), 0);
      ctx.lineTo(x(k), hgt - 22 * dpr);
      ctx.stroke();
      for (const l of lines) {
        ctx.fillStyle = l.color;
        ctx.beginPath();
        ctx.arc(x(k), y(l.pts[k - 1]), (l.me ? 4 : 3) * dpr, 0, 2 * Math.PI);
        ctx.fill();
      }
      const at = where(k);
      const ranked = [...lines].sort((a, b) => b.pts[k - 1] - a.pts[k - 1]);
      const shown = ranked.slice(0, 10);
      const mine = ranked.find((l) => l.me);
      if (mine && !shown.includes(mine)) shown.push(mine);
      fill(tip,
        h('div', { class: 'muted' }, at ? `Day ${at.day}${at.t != null ? ` · t=${at.t.toLocaleString()}` : ''}` : ''),
        shown.map((l) => h('div', { class: l.me ? 'me' : '' }, h('i', { style: `background:${l.color}` }), h('span', {}, `${ranked.indexOf(l) + 1}. ${l.name}`), h('b', { class: cls(l.pts[k - 1]) }, signed(l.pts[k - 1])))));
      tip.hidden = false;
      const left = e.offsetX + 14;
      tip.style.left = `${left + tip.offsetWidth > canvas.clientWidth ? e.offsetX - tip.offsetWidth - 14 : left}px`;
    };
    canvas.onmouseleave = () => {
      ctx.clearRect(0, 0, w, hgt);
      ctx.drawImage(base, 0, 0);
      tip.hidden = true;
    };
  }

  // ------------------------------------------------------------------ market data

  /** One product's price rows for a day (the server sends just that product's part of prices.csv). */
  async function loadProduct(day, product) {
    const info = store.me.days.find((d) => d.day === day);
    const key = `${day}:${info?.ranAt}:${product}`;
    if (store.md.data.has(key)) return store.md.data.get(key);
    const text = await fetch(fileUrl(`/days/${day}/prices.csv?product=${encodeURIComponent(product)}`)).then((r) => {
      if (!r.ok) throw new Error('Could not load prices');
      return r.text();
    });
    const [head, ...lines] = text.trim().split('\n');
    const cols = head.split(';');
    const rows = lines.map((line) => {
      const v = line.split(';');
      return Object.fromEntries(cols.map((c, i) => [c, v[i]]));
    });
    store.md.data.set(key, rows);
    while (store.md.data.size > 24) store.md.data.delete(store.md.data.keys().next().value);
    return rows;
  }

  /**
   * The market data tabs: products on their own, and for products that are contracts on an underlying, the
   * underlying's tab (its contracts show in the row below when it or one of them is picked).
   */
  function productTabs() {
    const products = store.me.products ?? [];
    const tops = [];
    const contracts = new Map(); // underlying → its contracts, by strike
    for (const p of products) {
      const top = p.underlying ?? p.symbol;
      if (!tops.includes(top)) tops.push(top);
      if (p.underlying != null) {
        if (!contracts.has(top)) contracts.set(top, []);
        contracts.get(top).push(p);
      }
    }
    for (const list of contracts.values()) list.sort((a, b) => (a.strike ?? 0) - (b.strike ?? 0) || a.symbol.localeCompare(b.symbol));
    const listed = new Set(products.map((p) => p.symbol));
    const groupOf = (symbol) => products.find((p) => p.symbol === symbol)?.underlying ?? symbol;
    return { tops, contracts, listed, groupOf };
  }

  /** The day's published features (rows of {timestamp, feature: value}), or null if the day has none. */
  async function loadObservations(day) {
    if (store.md.obs.has(day)) return store.md.obs.get(day);
    const res = await fetch(fileUrl(`/days/${day}/observations.csv`));
    let rows = null;
    if (res.ok) {
      const [head, ...lines] = (await res.text()).trim().split('\n');
      const cols = head.split(';');
      rows = lines.map((line) => Object.fromEntries(line.split(';').map((v, i) => [cols[i], v])));
    }
    store.md.obs.set(day, rows);
    return rows;
  }

  async function renderMarket() {
    const day = store.md.day;
    const dl = $('#md-downloads');
    if (day == null) {
      fill(dl, h('span', { class: 'muted small' }, 'No data released yet.'));
      return;
    }
    const info = store.me.days.find((d) => d.day === day);
    const { tops, contracts, listed, groupOf } = productTabs();
    let obs;
    try {
      obs = await loadObservations(day);
    } catch (err) {
      return toast(err.message, 'error');
    }
    const choices = [...listed, ...(obs ? [FEATURES] : [])];
    if (!choices.includes(store.md.product)) store.md.product = choices[0];
    const product = store.md.product;
    let rows = [];
    if (product !== FEATURES && product != null) {
      try {
        rows = await loadProduct(day, product);
      } catch (err) {
        return toast(err.message, 'error');
      }
      if (store.md.day !== day || store.md.product !== product) return; // the choice changed while it loaded
    }
    store.md.rows = rows;
    fill(dl,
      h('a', { href: fileUrl(`/days/${day}/prices.csv`) }, 'prices.csv'),
      h('a', { href: fileUrl(`/days/${day}/trades.csv`) }, 'trades.csv'),
      obs ? h('a', { href: fileUrl(`/days/${day}/observations.csv`) }, 'observations.csv') : '',
      info?.entered ? h('a', { href: fileUrl(`/days/${day}/own.csv`) }, 'my trades.csv') : '',
      h('a', { href: fileUrl('/data.zip'), title: 'prices, trades and features for every released day' }, 'all days (zip)'),
    );
    const pick = (p) => () => { store.md.product = p; renderMarket(); };
    const group = product === FEATURES ? null : groupOf(product);
    fill($('#md-products'), ...[...tops, ...(obs ? [FEATURES] : [])].map((p) => h('button', {
      type: 'button',
      class: p === group || p === product ? 'active' : '',
      // an underlying that isn't traded itself opens its first contract
      onclick: pick(listed.has(p) || p === FEATURES ? p : contracts.get(p)[0].symbol),
    }, p === FEATURES ? 'Weather & features' : p)));
    const features = obs ? Object.keys(obs[0] ?? {}).filter((c) => c !== 'day' && c !== 'timestamp') : [];
    const numeric = features.filter((c) => obs.some((r) => r[c] !== '' && Number.isFinite(Number(r[c]))));
    if (!numeric.includes(store.md.feature)) store.md.feature = numeric[0];
    fill($('#md-features'), product === FEATURES
      ? numeric.map((f) => h('button', {
          type: 'button',
          class: f === store.md.feature ? 'active' : '',
          onclick: () => { store.md.feature = f; renderMarket(); },
        }, f))
      : (contracts.get(group) ?? []).map((p) => h('button', { type: 'button', class: p.symbol === product ? 'active' : '', onclick: pick(p.symbol) }, p.symbol)));
    const current = currentRows();
    const slider = $('#md-slider');
    slider.max = Math.max(current.length - 1, 0);
    if (Number(slider.value) > current.length - 1) slider.value = 0;
    showTick(current, Number(slider.value));
  }

  const currentRows = () => (store.md.product === FEATURES ? store.md.obs.get(store.md.day) ?? [] : store.md.rows);

  function showTick(rows, i) {
    if (store.md.product === FEATURES) {
      drawChart(rows, i, [{ key: store.md.feature, color: '#d29922', width: 1.5 }]);
      renderFeatures(rows[i]);
    } else {
      drawChart(rows, i);
      renderBook(rows[i]);
    }
  }

  $('#md-slider').addEventListener('input', () => showTick(currentRows(), Number($('#md-slider').value)));
  $('#md-day').addEventListener('change', () => {
    store.md.day = Number($('#md-day').value);
    renderMarket();
  });

  const PRICE_LINES = [
    { key: 'bid_price_1', color: 'rgba(63,185,80,0.35)', width: 1 },
    { key: 'ask_price_1', color: 'rgba(248,81,73,0.35)', width: 1 },
    { key: 'mid_price', color: '#58a6ff', width: 1.5 },
  ];

  function drawChart(rows, cursor, lines = PRICE_LINES) {
    const canvas = $('#chart');
    const w = (canvas.width = canvas.clientWidth * devicePixelRatio);
    const hgt = (canvas.height = 220 * devicePixelRatio);
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, w, hgt);
    const series = (key) => rows.map((r) => (r[key] === '' || r[key] == null || !Number.isFinite(Number(r[key])) ? null : Number(r[key])));
    const values = lines.map((l) => series(l.key));
    const all = values.flat().filter((v) => v != null);
    if (!all.length) return;
    const lo = Math.min(...all);
    const hi = Math.max(...all);
    const pad = 28 * devicePixelRatio;
    const x = (i) => pad + ((w - pad - 8) * i) / Math.max(rows.length - 1, 1);
    const y = (v) => hgt - 16 * devicePixelRatio - ((hgt - 30 * devicePixelRatio) * (v - lo)) / (hi - lo || 1);
    const line = (vals, color, width) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = width * devicePixelRatio;
      ctx.beginPath();
      let started = false;
      vals.forEach((v, i) => {
        if (v == null) return (started = false);
        if (!started) ctx.moveTo(x(i), y(v));
        else ctx.lineTo(x(i), y(v));
        started = true;
      });
      ctx.stroke();
    };
    lines.forEach((l, i) => line(values[i], l.color, l.width));
    ctx.fillStyle = '#8b949e';
    ctx.font = `${10 * devicePixelRatio}px system-ui`;
    ctx.fillText(fmt(hi, 1), 2, 12 * devicePixelRatio);
    ctx.fillText(fmt(lo, 1), 2, hgt - 4 * devicePixelRatio);
    ctx.strokeStyle = 'rgba(210,153,34,0.8)';
    ctx.lineWidth = devicePixelRatio;
    ctx.beginPath();
    ctx.moveTo(x(cursor), 0);
    ctx.lineTo(x(cursor), hgt);
    ctx.stroke();
  }

  function renderFeatures(row) {
    $('#md-ts').textContent = row ? `t=${row.timestamp}` : '';
    if (!row) return fill($('#md-book'));
    const rows = Object.entries(row).filter(([k]) => k !== 'day' && k !== 'timestamp').map(([k, v]) => h('tr', {}, h('td', {}, k), h('td', { class: 'num' }, v)));
    fill($('#md-book'), table(['feature', 'value'], rows, '', [1]));
  }

  function renderBook(row) {
    $('#md-ts').textContent = row ? `t=${row.timestamp} · mid ${row.mid_price || '–'}` : '';
    if (!row) return fill($('#md-book'), );
    const side = (kind) => [1, 2, 3]
      .filter((i) => row[`${kind}_price_${i}`] !== '')
      .map((i) => h('tr', {}, h('td', { class: `num ${kind === 'bid' ? 'up' : 'down'}` }, row[`${kind}_price_${i}`]), h('td', { class: 'num' }, row[`${kind}_volume_${i}`])));
    fill($('#md-book'), h('div', { class: 'book' },
      table(['bid', 'size'], side('bid'), 'no bids', [0, 1]),
      table(['ask', 'size'], side('ask'), 'no asks', [0, 1])));
  }

  // ------------------------------------------------------------------ admin

  async function renderAdmin() {
    const box = $('#admin-area');
    if (!store.me?.isAdmin) return (box.hidden = true);
    box.hidden = false;
    let a;
    try {
      a = store.admin = await api('GET', '/admin');
    } catch (err) {
      return fill(box, h('p', { class: 'error' }, err.message));
    }
    const running = a.running;
    const deadline = h('input', { value: a.deadline ?? '', placeholder: 'e.g. Submit by 11:59 PM each day', style: 'width:280px' });
    const subs = a.submissions.map((s) => h('tr', {},
      h('td', {}, s.name),
      h('td', {}, time(s.submittedAt)),
      h('td', { class: 'num' }, s.lines),
      h('td', {}, h('a', { href: fileUrl(`/admin/submissions/${s.userId}`), target: '_blank' }, 'view code'))));
    const days = [...a.days].reverse().map((d) => h('details', {},
      h('summary', {}, `${dayLabel(d)} · ran ${time(d.ranAt)} · ${d.trades} trades`, d.results.length ? ` · ${d.results.length} players` : ''),
      d.results.length ? table(['player', 'P&L', 'errors', '', ''], d.results.map((r) => h('tr', {},
        h('td', {}, r.name),
        h('td', { class: `num ${cls(r.pnl)}` }, signed(r.pnl)),
        h('td', { class: 'small muted', title: r.firstError ?? '' }, r.errors ? `${r.errors}: ${(r.firstError ?? '').slice(0, 80)}` : ''),
        h('td', {}, h('a', { href: fileUrl(`/admin/days/${d.day}/code/${r.userId}`), target: '_blank' }, 'code')),
        h('td', {}, h('a', { href: fileUrl(`/admin/days/${d.day}/log/${r.userId}`), target: '_blank' }, 'log')))), '', [1]) : '',
      d.practice ? '' : h('button', { type: 'button', class: 'small', onclick: async () => {
        try {
          await api('POST', `/admin/days/${d.day}/counts`, { counts: !d.counts });
          toast(d.counts ? `Day ${d.day} no longer counts` : `Day ${d.day} now counts toward the leaderboard`);
          load();
        } catch (err) {
          toast(err.message, 'error');
        }
      } }, d.counts ? 'Make it practice (don’t count)' : 'Count this day'),
      ' ',
      h('button', { type: 'button', class: 'small danger', onclick: async () => {
        if (!confirm(`Delete ${dayLabel(d)} (its data and results)?${d.practice ? '' : ' You can then run it again.'}`)) return;
        try {
          await api('DELETE', `/admin/days/${d.day}`);
          toast(`${dayLabel(d)} deleted`);
          load();
        } catch (err) {
          toast(err.message, 'error');
        }
      } }, 'Delete this day')));

    const sched = a.schedule;
    const schedOn = h('input', { type: 'checkbox', checked: sched.enabled });
    const schedTime = h('input', { type: 'time', value: sched.time });
    const schedStart = h('input', { type: 'date', value: sched.startDate ?? '' });
    const schedDays = WEEK.map(([d]) => h('input', { type: 'checkbox', checked: !sched.weekdays || sched.weekdays.includes(d), value: d }));
    const saveSchedule = async () => {
      try {
        const weekdays = schedDays.filter((b) => b.checked).map((b) => Number(b.value));
        const s = await api('POST', '/admin/schedule', { enabled: schedOn.checked, time: schedTime.value, startDate: schedStart.value, weekdays });
        toast(s.enabled ? `Next run: Day ${a.nextDay} at ${when(s.nextRunAt, s.timeZone)}` : 'Automatic runs are off');
        load();
      } catch (err) {
        toast(err.message, 'error');
      }
    };
    const newRound = () => newRoundDialog(a);

    const wo = a.without;
    // saved on every change, so a refresh can't undo a tick that wasn't saved yet
    const saveWithout = async () => {
      try {
        const r = await api('POST', '/admin/without', { players: woBoxes.filter((b) => b.checked).map((b) => b.value) });
        toast(r.players.length ? 'Saved: any missing re-runs start in the background' : 'No re-runs without players');
        await load();
        if (store.admin?.without?.waiting) pollWithout();
      } catch (err) {
        toast(err.message, 'error');
        load();
      }
    };
    const woBoxes = wo.players.map((p) => h('input', { type: 'checkbox', checked: p.on, value: p.userId, onchange: saveWithout }));

    const resetEditors = async () => {
      if (!confirm('Replace the code in everyone’s editor with the current starting template?\n\nTheir current code is saved to an archive file on the server first. Submissions are not affected.')) return;
      try {
        const r = await api('POST', '/admin/reset-editors');
        toast(`Reset ${r.reset} editors to the template`);
      } catch (err) {
        toast(err.message, 'error');
      }
    };

    const run = async (practice) => {
      const what = practice
        ? `Data day ${Math.max(...a.days.map((d) => d.day), a.nextDay - 1) + (a.days.length ? 1 : 0)} (bots only, continuing from the latest day; the first real day moves after it)`
        : `Day ${a.nextDay} with ${a.submissions.length} submitted algorithm${a.submissions.length === 1 ? '' : 's'}${a.practiceMode ? ' as a practice day (won’t count)' : ''}`;
      if (!confirm(`Simulate ${what} now? Its data and results are released to players right away.`)) return;
      try {
        await api('POST', '/admin/run', { practice });
        toast('Simulation started');
        pollAdmin();
      } catch (err) {
        toast(err.message, 'error');
      }
    };

    fill(box, 
      h('div', { class: 'toolbar' }, h('h2', {}, 'Admin'), h('span', { class: 'grow' }),
        h('span', { class: 'muted small' }, `${a.submissions.length} submissions for Day ${a.nextDay}`)),
      a.preparing ? h('p', {}, `Starting round ${a.round}: generating data day ${a.preparing.done + 1} of ${a.preparing.dataDays}…`) : '',
      running
        ? h('div', {}, h('p', {}, `Simulating ${running.practice ? 'data day' : 'Day'} ${running.day}… ${Math.round(running.progress * 100)}%`),
            h('div', { class: 'progress-bar' }, h('div', { style: `width:${Math.round(running.progress * 100)}%` })))
        : h('div', { class: 'toolbar' },
            h('button', { type: 'button', class: 'primary', disabled: !!a.preparing, onclick: () => run(false) }, `Run Day ${a.nextDay} now${a.practiceMode ? ' (practice)' : ''}`),
            h('button', { type: 'button', disabled: !!a.preparing || a.days.some((d) => !d.practice), onclick: () => run(true) }, 'Add a data day'),
            h('span', { class: 'grow' }),
            h('button', { type: 'button', class: 'danger', disabled: !!a.preparing, onclick: newRound }, 'Start new round…'),
            a.lastError ? h('span', { class: 'error small' }, `Last run failed: ${a.lastError}`) : ''),
      h('div', { class: 'toolbar small' },
        h('label', { class: 'toolbar' }, schedOn, 'Run automatically every day at'), schedTime,
        h('span', { class: 'muted' }, `(${sched.timeZone}) on`), WEEK.map(([, name], i) => h('label', { class: 'toolbar' }, schedDays[i], name)),
        h('span', { class: 'muted' }, 'starting'), schedStart,
        h('button', { type: 'button', class: 'small', onclick: saveSchedule }, 'Save'),
        h('span', { class: sched.enabled ? 'up' : 'muted' }, sched.enabled && sched.nextRunAt ? `Next: Day ${a.nextDay} ${when(sched.nextRunAt, sched.timeZone)}` : 'Off: days only run when you press Run')),
      h('label', { class: 'toolbar small' },
        h('input', { type: 'checkbox', checked: a.practiceMode, onchange: async (e) => {
          await api('POST', '/admin/practice-mode', { on: e.target.checked });
          toast(e.target.checked ? 'Practice week on: new days won’t count' : 'Practice week off: new days count toward the leaderboard');
          load();
        } }),
        'Practice week: new days run normally but don’t count toward the leaderboard'),
      h('div', { class: 'toolbar small' },
        h('span', { class: 'muted' }, 'Also re-run each counted day without all of these together (unofficial; P&L only):'),
        wo.players.map((p, i) => h('label', { class: 'toolbar' }, woBoxes[i], p.name)),
        h('span', { id: 'wo-status' }, withoutStatus(wo))),
      h('div', { class: 'toolbar' },
        h('span', { class: 'muted small' }, 'Deadline shown to players:'), deadline,
        h('button', { type: 'button', class: 'small', onclick: async () => {
          await api('POST', '/admin/deadline', { text: deadline.value });
          toast('Deadline updated');
          load();
        } }, 'Save')),
      h('div', { id: 'hosting', class: 'toolbar small muted' }, 'Hosting cost: loading…'),
      h('div', { class: 'toolbar small' }, h('button', { type: 'button', class: 'small', onclick: resetEditors }, 'Reset everyone’s editor to the template…')),
      folded('admin-subs', `Submissions (${a.submissions.length})`, table(['player', 'submitted', 'lines', ''], subs, 'Nobody has submitted yet.', [2])),
      folded('admin-days', `Days (${a.days.length})`, days.length ? days : h('p', { class: 'muted small' }, 'No days yet. Generate data days so players have data to start with.')),
    );
    renderHosting();
  }

  /**
   * Start a new round: how many data days, the first real day, and whether the market continues from this round's
   * close. The data days are numbered up to the day before the first real day.
   */
  function newRoundDialog(a) {
    const lastDay = a.days.length ? Math.max(...a.days.map((d) => d.day)) : null;
    // a round with no real day yet is redone, so continuing starts again from where it began
    const redo = !a.started && a.continuedFrom;
    const from = redo ? a.continuedFrom : lastDay != null ? { round: a.round, day: lastDay } : null;
    const count = h('input', { type: 'number', min: 1, max: 30, step: 1, value: 15 });
    const keep = h('input', { type: 'checkbox', checked: !!from, disabled: !from, style: 'width:auto' });
    const keepBoard = h('input', { type: 'checkbox', style: 'width:auto' });
    const first = h('input', { type: 'number', step: 1 });
    const summary = h('p', { class: 'muted small' });
    let firstEdited = false;
    const suggest = () => (keep.checked && from ? from.day + 1 + Number(count.value) : 1);
    const update = () => {
      if (!firstEdited) first.value = suggest();
      const n = Number(count.value);
      const f = Number(first.value);
      summary.textContent = Number.isInteger(n) && n >= 1 && n <= 30 && Number.isInteger(f)
        ? `Data days ${f - n} to ${f - 1} (bots only, ${(a.ticks ?? 0).toLocaleString()} ticks each), ${keep.checked ? `opening where ${from.round === a.round ? 'this round' : `round ${from.round}`}’s Day ${from.day} closed` : 'starting a fresh market'}. The first real day is Day ${f}. Automatic runs skip today.`
        : 'Pick 1 to 30 data days and a whole-number first day.';
    };
    count.addEventListener('input', update);
    keep.addEventListener('change', update);
    first.addEventListener('input', () => {
      firstEdited = true;
      update();
    });
    const close = () => dialog.remove();
    const dialog = h('div', { id: 'new-round', class: 'modal', onclick: (e) => e.target === dialog && close() },
      h('form', {
        class: 'modal-box',
        onsubmit: async (e) => {
          e.preventDefault();
          const dataDays = Number(count.value);
          const firstDay = Number(first.value);
          if (!Number.isInteger(dataDays) || dataDays < 1 || dataDays > 30) return toast('Pick 1 to 30 data days', 'error');
          if (!Number.isInteger(firstDay)) return toast('The first real day must be a whole number', 'error');
          try {
            const r = await api('POST', '/admin/new-round', { dataDays, firstDay, continueMarket: keep.checked, keepLeaderboard: keepBoard.checked });
            close();
            toast(`New round started: generating data days ${r.dataDays[0]} to ${r.dataDays[1]}`);
            pollAdmin();
          } catch (err) {
            toast(err.message, 'error');
          }
        },
      },
      h('h1', {}, 'Start a new round?'),
      h('p', { class: 'small' }, 'This retires everything from the current round: days, results, the leaderboard and everyone’s submissions move to an archive on the server. Then new data days are generated with the current design. Players keep the code in their editors. Set the schedule’s start date to give players time to research.'),
      h('label', { class: 'small' }, 'Data days (bots only)', count),
      h('label', { class: 'toolbar small' }, keep, from ? `Continue prices from where ${from.round === a.round ? 'this round' : `round ${from.round}`}’s Day ${from.day} closed` : 'Continue prices (no day to continue from)'),
      h('label', { class: 'toolbar small' }, keepBoard, 'Keep the leaderboard: the days that counted so far stay on it, and the new round’s days add to everyone’s total'),
      h('label', { class: 'small' }, 'First real day', first),
      summary,
      h('div', { class: 'toolbar' }, h('span', { class: 'grow' }),
        h('button', { type: 'button', onclick: close }, 'Cancel'),
        h('button', { type: 'submit', class: 'danger' }, 'Start new round'))));
    update();
    document.body.append(dialog);
    count.focus();
  }

  /** Fly.io hosting cost (estimate from machine size and list prices; billing status if the server has a read-only token). */
  async function renderHosting() {
    const box = $('#hosting');
    if (!box) return;
    try {
      const x = store.hosting ??= await api('GET', '/admin/hosting');
      if (!x.onFly) return fill(box, 'Hosting cost: not running on Fly.io');
      const usd = (n) => `$${n.toFixed(2)}`;
      fill(box,
        h('b', {}, 'Fly.io: '), `~${usd(x.estimate.monthToDate)} so far this month · ~${usd(x.estimate.perMonth)}/month while it runs`,
        ` · ${x.machines.map((m) => m.size).join(', ')}${x.volumes.length ? ` + ${x.volumes.map((v) => `${v.sizeGb} GB`).join(', ')} volume` : ''}`,
        x.dataOutGb != null ? ` · ${x.dataOutGb} GB sent out` : '',
        x.billing ? ` · billing ${String(x.billing.status).toLowerCase()}, card ${x.billing.cardOnFile ? 'on file' : 'missing'}, credits ${x.billing.credits}` : '',
        ' · ', h('a', { href: x.dashboard, target: '_blank', rel: 'noopener' }, 'exact bill'),
        h('span', { title: `Estimated from ${x.prices}${x.errors?.length ? `. ${x.errors.join('; ')}` : ''}${x.detailed ? '' : '. Add a read-only FLY_API_TOKEN secret for billing status and data transfer.'}` }, ' ⓘ'));
    } catch (err) {
      fill(box, `Hosting cost: ${err.message}`);
    }
  }

  let pollTimer = null;
  function pollAdmin() {
    clearTimeout(pollTimer);
    pollTimer = setTimeout(async () => {
      await load();
      if (store.admin?.running || store.admin?.preparing) pollAdmin();
      else if (store.admin?.without?.waiting) pollWithout();
    }, 1000);
  }

  // "Day 2 without Kevin… 40% (3 more waiting)"
  function withoutStatus(wo) {
    const r = wo.running;
    const more = r && wo.waiting > 1 ? ` (${wo.waiting - 1} more waiting)` : '';
    return [
      r ? `Day ${r.day} ${r.names ? `without ${listText(r.names)}` : 'with everyone (first, as the comparison)'}… ${Math.round(r.progress * 100)}%${more}`
        : wo.waiting ? `${wo.waiting} waiting` : '',
      wo.error ? h('span', { class: 'error' }, ` ${wo.error}`) : '',
    ];
  }

  // while re-runs go (about a minute each), refresh only their status line, then everything once they're done
  let woTimer = null;
  function pollWithout() {
    clearTimeout(woTimer);
    woTimer = setTimeout(async () => {
      let a;
      try {
        a = await api('GET', '/admin');
      } catch {
        return;
      }
      if (a.running || a.preparing) return pollAdmin();
      const box = $('#wo-status');
      if (box && store.admin) {
        store.admin.without = a.without;
        fill(box, withoutStatus(a.without));
      }
      if (a.without.waiting) pollWithout();
      else load();
    }, 5000);
  }

  // ------------------------------------------------------------------ load

  async function load(first = false) {
    let me;
    try {
      me = store.me = await api('GET', '/me');
    } catch {
      return;
    }
    $('#comp-name').textContent = `· ${me.competition}`;
    $('#who').textContent = me.isAdmin ? `${me.name} (admin)` : me.name;
    $('#signout').hidden = false;
    fill($('#day-status'), 
      me.preparing ? h('span', {}, 'Preparing a new round…')
      : me.running ? h('span', {}, `Simulating ${me.running.practice ? 'a data day' : `Day ${me.running.day}`}…`)
      : h('span', {}, 'Submissions open for ', h('b', {}, `Day ${me.nextDay}`)),
      !me.running && me.schedule?.nextRunAt ? [' · runs ', h('b', {}, when(me.schedule.nextRunAt, me.schedule.timeZone))] : '',
      me.deadline ? ` · ${me.deadline}` : '',
      me.practiceMode ? h('span', { style: 'color:var(--amber)' }, ' · practice week') : '');
    $('#submit').textContent = `Submit for Day ${me.nextDay}`;
    fill($('#submit-state'), me.submission
      ? h('span', { class: 'up' }, `Submitted ${time(me.submission.submittedAt)} ✓`)
      : h('span', { class: 'muted' }, 'Not submitted yet'));

    if (first) {
      setupEditor(me.draft.code);
      $('#save-state').textContent = me.draft.savedAt ? `saved ${time(me.draft.savedAt)}` : 'starting template';
      renderHowto(me);
    }
    // day pickers
    const released = me.days.filter((d) => !d.archived).reverse(); // days kept from earlier rounds have no files here
    for (const sel of [$('#bt-day'), $('#md-day')]) {
      const prev = sel.value;
      fill(sel, ...released.map((d) => h('option', { value: d.day }, dayLabel(d))));
      if (released.some((d) => String(d.day) === prev)) sel.value = prev;
    }
    if (!released.length) fill($('#bt-day'), h('option', { value: '' }, 'no data yet'));
    if (store.md.day == null || !released.some((d) => d.day === store.md.day)) store.md.day = released[0]?.day ?? null;
    $('#md-day').value = store.md.day ?? '';

    renderResults();
    renderMarket();
    renderAdmin();
  }

  /**
   * "A ±80, B ±100, 14 options on A ±50 each": contracts of one kind (futures, options) on the same underlying with
   * the same limit go together.
   */
  function limitsText(products) {
    const parts = [];
    const groups = new Map(); // `${kind} on ${underlying} ±${limit}` → how many
    const kindOf = (p) => (p.kind === 'future' ? ['future', 'futures'] : p.kind === 'call' || p.kind === 'put' ? ['option', 'options'] : ['contract', 'contracts']);
    for (const p of products) {
      if (p.underlying == null) parts.push(`${p.symbol} ±${p.limit}`);
      else {
        const key = `${kindOf(p).join('|')}|${p.underlying} ±${p.limit}`;
        groups.set(key, (groups.get(key) ?? 0) + 1);
      }
    }
    for (const [key, n] of groups) {
      const [one, many, what] = key.split('|');
      parts.push(`${n} ${n === 1 ? one : many} on ${what}${n === 1 ? '' : ' each'}`);
    }
    return parts.join(', ');
  }

  function renderHowto(me) {
    fill($('#howto'),
      h('p', {}, 'Write a ', h('code', {}, 'Trader'), ' class with a ', h('code', {}, 'run(self, state)'), ' method, the same interface as IMC Prosperity. It is called every tick with a ', h('code', {}, 'TradingState'),
        ' (order depths, your position, your fills and the market\'s trades since last tick) and returns ', h('code', {}, '(orders_by_product, conversions, traderData)'), '.'),
      h('p', {}, `A day has ${me.ticks.toLocaleString()} ticks. Position limits: ${limitsText(me.products)}. If your orders for a product could take you past its limit, all of them are rejected for that tick. Each call must finish within ${me.timeLimitMs}ms.`),
      // this round's own notes (the design's HTML: products, contract terms and the like)
      me.notes ? h('div', { class: 'howto-notes', innerHTML: me.notes }) : '',
      h('p', {}, 'Matching: every algorithm acts on the same snapshot at the same time. Your orders first trade against the bots\' quotes (best price first), orders that cross other players clear in a batch auction, and what\'s left can be hit by taker bots. All orders are cancelled at the end of the tick.'),
      h('p', {}, 'Queue at the same price: the bots\' quotes come first (they were posted at the start of the tick), then algorithms in order of the CPU time their ', h('code', {}, 'Trader.run'), ' used that tick, fastest first. Backtests show your CPU time per call. To get ahead of slower players, be faster or improve the price.'),
      h('p', {}, me.schedule?.enabled
        ? `A new day runs automatically ${weekdaysText(me.schedule.weekdays)} at ${when(me.schedule.nextRunAt, me.schedule.timeZone).replace(/^.*, /, '')} with everyone's latest submission trading against the bots and each other. Your submission keeps running each day until you submit a new one.`
        : 'Each day the admin simulates a new day with everyone\'s latest submission trading against the bots and each other.',
        ' P&L marks your position at fair value at the end of the day. That day\'s prices, trades and features are then released for backtesting.'),
      h('p', {}, 'Features: ', h('code', {}, 'state.observations.plainValueObservations'), ' holds this tick\'s published features (numbers, and a few categories as text). The Weather & features tab and ', h('code', {}, 'observations.csv'), ' have their history.'),
      h('p', {}, 'Counterparties: on your own fills (', h('code', {}, 'state.own_trades'), ', your trades CSV, backtest fills) the other side is named: a player\'s name, or a bot\'s id. You are ', h('code', {}, 'SUBMISSION'), '. The market\'s other trades are anonymous.'),
      h('p', {}, 'Available libraries: numpy, pandas, math, statistics, json, jsonpickle, collections and other standard helpers. Files, network and system access are disabled.'),
    );
  }

  // first load; signing in later calls load(true) from the login form
  if (storage.get(TOKEN_KEY)) load(true);
  else showLogin();
  // keep panels fresh so new results show up; the editor is never overwritten
  // (while a day runs, pollAdmin takes over; restarting it here keeps a page that saw a run start from going stale)
  setInterval(() => store.me && (store.admin?.running || store.admin?.preparing ? pollAdmin() : load()), 20000);
})();
