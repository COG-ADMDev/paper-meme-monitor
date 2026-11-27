/* Paper-only live memecoin watcher. No wallet, no keys, no orders. */
(function (global) {
  const GT = "https://api.geckoterminal.com/api/v2";
  const RUG = "https://api.rugcheck.xyz/v1/tokens";
  const TZ = "America/Phoenix";
  const LS_KEY = "paper-meme-monitor-v1";
  const GRAD_DEXES = new Set(["pumpswap", "raydium", "raydium-clmm", "meteora", "meteora-damm-v2", "raydium-cpmm"]);
  const TRACK_MIN_RES = 10000;
  const TRACK_HOURS = 10;
  const STALE_AFTER_SEC = 10 * 60;
  const POLL_SEC = 60;
  const NEW_POOL_PAGES = 5;
  const RUG_PER_CYCLE = 8;
  const FEED_LIMIT = 40;
  const B = {
    min_age_min: 30,
    max_age_h: 48,
    min_reserve_usd: 30000,
    max_rugcheck_norm: 40,
    min_lp_locked_pct: 90,
    no_danger_risks: true,
    min_h1_unique_traders: 50,
    h1_buy_sell_ratio_min: 1.0,
    h1_buy_sell_ratio_max: 3.0,
    max_h1_price_change_pct: 50,
    min_h1_price_change_pct: 0,
    stop_pct: -30,
    tp1_pct: 80,
    tp1_sell_fraction: 0.5,
    trail_pct: 25,
    time_stop_h: 6,
    time_stop_min_gain_pct: 15,
    liq_drop_exit_pct: 30,
    max_trades_per_day: 2,
    stop_after_losses_in_day: 2,
    cooldown_after_loss_min: 60
  };
  const VENUE = { platform_fee_pct: 0.95, pool_fee_pct: 1.2, priority_plus_bribe_sol: 0.002, extra_slippage_pct: 0.5 };
  const SOL = 73;

  const fmtPhx = (ts, withLabel, withSec) => {
    if (!ts) return "—";
    const opt = { timeZone: TZ, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" };
    if (withSec) opt.second = "2-digit";
    const s = new Intl.DateTimeFormat("en-US", opt).format(new Date(ts * 1000));
    return withLabel ? s + " Phoenix time" : s;
  };
  const f = (x, d = 0) => {
    const n = Number(x);
    return Number.isFinite(n) ? n : d;
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function getJson(url) {
    const r = await fetch(url, { cache: "no-store" });
    if (!r.ok) throw new Error("Request failed (" + r.status + ")");
    return r.json();
  }

  function snapFromPool(p, now) {
    const a = p.attributes || {};
    const r = p.relationships || {};
    const baseId = (((r.base_token || {}).data || {}).id || "").split("_")[1] || "";
    return {
      t: now,
      pool: a.address,
      name: a.name,
      dex: ((r.dex || {}).data || {}).id,
      base: baseId,
      created: a.pool_created_at,
      price: a.base_token_price_usd,
      fdv: a.fdv_usd,
      res: a.reserve_in_usd,
      tx: a.transactions,
      vol: a.volume_usd,
      chg: a.price_change_percentage
    };
  }

  function createdTs(s) {
    if (!s || !s.created) return null;
    const t = Date.parse(s.created);
    return Number.isFinite(t) ? t / 1000 : null;
  }

  function itemEval(s, rep) {
    const items = [];
    const dex = (s.dex || "").toLowerCase();
    const grad = GRAD_DEXES.has(dex);
    items.push({
      id: "graduated",
      label: "Graduated (not on the bonding curve)",
      status: grad ? "pass" : "fail",
      detail: grad ? ("Listed on " + (s.dex || "unknown")) : ("Still on " + (s.dex || "an unknown venue") + " (bonding-curve style, not a graduated pool)")
    });
    const ct = createdTs(s);
    let ageMin = null;
    if (ct == null || !s.t) {
      items.push({ id: "age", label: "Age 30 minutes to 48 hours", status: "pending", detail: "Creation time missing" });
    } else {
      ageMin = (s.t - ct) / 60;
      const ok = B.min_age_min <= ageMin && ageMin <= B.max_age_h * 60;
      const ageTxt = ageMin < 60 ? (ageMin.toFixed(0) + " minutes old") : ((ageMin / 60).toFixed(1) + " hours old");
      let detail = ageTxt;
      if (!ok && ageMin < B.min_age_min) detail += " — needs at least " + B.min_age_min + " minutes";
      if (!ok && ageMin > B.max_age_h * 60) detail += " — older than " + B.max_age_h + " hours";
      items.push({ id: "age", label: "Age 30 minutes to 48 hours", status: ok ? "pass" : "fail", detail });
    }
    const res = f(s.res);
    const resOk = res >= B.min_reserve_usd;
    items.push({
      id: "reserve",
      label: "Liquidity at least $" + B.min_reserve_usd.toLocaleString(),
      status: resOk ? "pass" : "fail",
      detail: "Liquidity $" + Math.round(res).toLocaleString() + (resOk ? "" : " — needs $" + B.min_reserve_usd.toLocaleString())
    });
    const h1 = (s.tx && s.tx.h1) || {};
    const buys = h1.buys || 0, sells = h1.sells || 0, traders = h1.unique_traders || 0;
    const trOk = traders >= B.min_h1_unique_traders;
    items.push({
      id: "traders",
      label: "At least " + B.min_h1_unique_traders + " unique traders in the last hour",
      status: trOk ? "pass" : "fail",
      detail: traders + " unique traders in the last hour" + (trOk ? "" : " — needs " + B.min_h1_unique_traders)
    });
    const honey = sells === 0 && buys >= 20;
    items.push({
      id: "honeypot",
      label: "Not a one-way buying pattern (20+ buys, 0 sells)",
      status: honey ? "fail" : "pass",
      detail: buys + " buys and " + sells + " sells in the last hour" + (honey ? " — this pattern often means you cannot sell" : "")
    });
    const ratio = sells ? (buys / sells) : 99;
    const ratioOk = ratio >= B.h1_buy_sell_ratio_min && ratio <= B.h1_buy_sell_ratio_max;
    items.push({
      id: "ratio",
      label: "Buy/sell ratio between " + B.h1_buy_sell_ratio_min + " and " + B.h1_buy_sell_ratio_max,
      status: ratioOk ? "pass" : "fail",
      detail: (sells === 0 ? "No sells in the last hour" : ("Buy/sell ratio " + ratio.toFixed(2))) + (ratioOk ? "" : " — needs " + B.h1_buy_sell_ratio_min + " to " + B.h1_buy_sell_ratio_max)
    });
    const ch = f(s.chg && s.chg.h1);
    const chOk = ch >= B.min_h1_price_change_pct && ch <= B.max_h1_price_change_pct;
    items.push({
      id: "h1chg",
      label: "Last-hour price change between " + B.min_h1_price_change_pct + "% and +" + B.max_h1_price_change_pct + "%",
      status: chOk ? "pass" : "fail",
      detail: "Last-hour change " + (ch >= 0 ? "+" : "") + ch.toFixed(1) + "%" + (chOk ? "" : " — needs " + B.min_h1_price_change_pct + "% to +" + B.max_h1_price_change_pct + "%")
    });
    if (!rep || rep.score_normalised == null) {
      ["rugscore", "lplock", "danger", "mintfreeze"].forEach((id, i) => {
        const labels = [
          "RugCheck score " + B.max_rugcheck_norm + " or below",
          "Liquidity pool locked or burned at least " + B.min_lp_locked_pct + "%",
          "No RugCheck \"danger\" flag",
          "Mint and freeze authority revoked"
        ];
        items.push({ id, label: labels[i], status: "pending", detail: "RugCheck report not in yet" });
      });
    } else {
      const score = rep.score_normalised;
      const scoreOk = score <= B.max_rugcheck_norm;
      items.push({
        id: "rugscore",
        label: "RugCheck score " + B.max_rugcheck_norm + " or below",
        status: scoreOk ? "pass" : "fail",
        detail: "RugCheck score " + score + (scoreOk ? "" : " — needs " + B.max_rugcheck_norm + " or below (lower is safer)")
      });
      const lp = f(rep.lpLockedPct);
      const lpOk = lp >= B.min_lp_locked_pct;
      items.push({
        id: "lplock",
        label: "Liquidity pool locked or burned at least " + B.min_lp_locked_pct + "%",
        status: lpOk ? "pass" : "fail",
        detail: "LP locked/burned " + lp.toFixed(0) + "%" + (lpOk ? "" : " — needs " + B.min_lp_locked_pct + "%")
      });
      const risks = rep.risks || [];
      const danger = risks.filter((r) => r.level === "danger");
      const dangOk = !B.no_danger_risks || danger.length === 0;
      items.push({
        id: "danger",
        label: "No RugCheck \"danger\" flag",
        status: dangOk ? "pass" : "fail",
        detail: dangOk ? "No danger flags" : ("Danger flags: " + danger.slice(0, 3).map((r) => r.name || "flag").join(", "))
      });
      const names = risks.map((r) => (r.name || "").toLowerCase()).join(" ");
      const mfBad = names.includes("mint authority") || names.includes("freeze authority");
      items.push({
        id: "mintfreeze",
        label: "Mint and freeze authority revoked",
        status: mfBad ? "fail" : "pass",
        detail: mfBad ? "Mint or freeze authority is still active — the creators can still mint or freeze tokens" : "No mint/freeze authority flag in the report"
      });
    }
    const first = items.find((it) => it.status === "fail");
    const pending = items.some((it) => it.status === "pending");
    const passed = items.every((it) => it.status === "pass");
    return {
      items,
      first_fail: first ? (first.label + " — " + first.detail) : (pending ? "Waiting on a RugCheck report (and any other missing numbers)" : "Would qualify on the checklist at this snapshot."),
      passed,
      verdict: passed ? "PASSED every check" : (first ? "Failed" : "Incomplete")
    };
  }

  function officialPass(s, rep) {
    // Mirrors lane_b.check_entry (no graduated check there; we still require it for a paper fill).
    const ev = itemEval(s, rep);
    return ev.passed;
  }

  function sideCost(usd, reserve) {
    const pct = VENUE.platform_fee_pct + VENUE.pool_fee_pct + VENUE.extra_slippage_pct;
    const impact = reserve ? (usd / (reserve / 2) * 100) : 0;
    const fixed = VENUE.priority_plus_bribe_sol * SOL;
    return usd * (pct + impact) / 100 + fixed;
  }
  function pnlFor(ticket, entryPx, entryRes, exits) {
    const cin = sideCost(ticket, entryRes);
    let units = ticket - cin, proceeds = 0, fees = cin;
    exits.forEach((ex) => {
      const val = units * ex.fraction * (entryPx ? ex.price / entryPx : 0);
      const cout = sideCost(val, entryRes);
      fees += cout;
      proceeds += val - cout;
    });
    return { pnl: proceeds - ticket, fees };
  }
  function markPnl(ticket, entryPx, entryRes, currentPx) {
    const cin = sideCost(ticket, entryRes);
    const val = (ticket - cin) * (entryPx ? currentPx / entryPx : 0);
    const cout = sideCost(val, entryRes);
    return { pnl: (val - cout) - ticket, fees: cin + cout };
  }

  function exitRules(entryT, entryPx, entryRes, nowT, currentPx, currentRes, tpHit, peak) {
    const stopPx = entryPx * (1 + B.stop_pct / 100);
    const tp1Px = entryPx * (1 + B.tp1_pct / 100);
    const chg = entryPx ? (currentPx / entryPx - 1) * 100 : 0;
    const rows = [];
    rows.push({
      rule: "Sell everything at -30%",
      status: currentPx <= stopPx ? "close" : "watching",
      detail: "Price is " + (chg >= 0 ? "+" : "") + chg.toFixed(1) + "% from entry. Stop is " + B.stop_pct + "%."
    });
    if (!tpHit) {
      rows.push({
        rule: "Sell half at +80%",
        status: currentPx >= tp1Px ? "close" : "watching",
        detail: "First target is +" + B.tp1_pct + "%. Price is " + (chg >= 0 ? "+" : "") + chg.toFixed(1) + "% from entry."
      });
    } else {
      const trailPx = peak * (1 - B.trail_pct / 100);
      rows.push({
        rule: "Trail the rest by " + B.trail_pct + "% off the peak",
        status: currentPx <= trailPx ? "close" : "watching",
        detail: "Trail stop is now at " + (trailPx < 0.0001 ? trailPx.toExponential(3) : trailPx.toFixed(6)) + "."
      });
    }
    const holdH = entryT ? (nowT - entryT) / 3600 : 0;
    const timeDue = holdH >= B.time_stop_h && !tpHit && chg < B.time_stop_min_gain_pct;
    rows.push({
      rule: "Time stop at " + B.time_stop_h + " hours if gain is under +" + B.time_stop_min_gain_pct + "%",
      status: timeDue ? "close" : "watching",
      detail: "Held " + Math.round(holdH * 60) + " minutes. Gain is " + (chg >= 0 ? "+" : "") + chg.toFixed(1) + "%."
    });
    const liqHit = entryRes && currentRes && currentRes < entryRes * (1 - B.liq_drop_exit_pct / 100);
    rows.push({
      rule: "Sell if liquidity drops " + B.liq_drop_exit_pct + "% from entry",
      status: liqHit ? "close" : "watching",
      detail: "Entry liquidity $" + Math.round(entryRes).toLocaleString() + "; now $" + Math.round(currentRes || 0).toLocaleString() + "."
    });
    return { rows, chg, shouldClose: rows.find((r) => r.status === "close") };
  }

  function loadState() {
    try {
      return JSON.parse(localStorage.getItem(LS_KEY) || "null") || defaultState();
    } catch (e) {
      return defaultState();
    }
  }
  function defaultState() {
    return { tracked: {}, rugs: {}, snaps: {}, pendingFills: {}, trades: [], lastPoll: null, startedAt: Date.now() / 1000, seen: 0 };
  }
  function saveState(st) {
    try {
      // Keep snaps only for tracked/open to limit size
      const slim = { ...st, snaps: {} };
      Object.keys(st.tracked || {}).forEach((p) => { if (st.snaps[p]) slim.snaps[p] = st.snaps[p].slice(-36); });
      localStorage.setItem(LS_KEY, JSON.stringify(slim));
    } catch (e) { /* quota */ }
  }

  function phxDay(ts) {
    return new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ts * 1000));
  }

  function applyPaper(st, snap) {
    const pool = snap.pool;
    const hist = st.snaps[pool] || [];
    const last = hist[hist.length - 1];
    if (!last || last.t !== snap.t) hist.push(snap);
    st.snaps[pool] = hist.slice(-48);

    const open = st.trades.filter((t) => t.status === "OPEN");
    // pending fill: official pass on previous snap
    if (st.pendingFills[pool] && !st.trades.some((t) => t.pool === pool && t.status === "OPEN")) {
      maybeFill(st, pool, snap, st.pendingFills[pool]);
      delete st.pendingFills[pool];
    }
    const ev = itemEval(snap, (st.rugs[pool] || {}).report);
    if (ev.passed) st.pendingFills[pool] = { sig: snap, seenAt: snap.t };

    // update open position on this pool
    st.trades.forEach((t) => {
      if (t.pool !== pool || t.status !== "OPEN") return;
      t.current_px = f(snap.price);
      t.current_liquidity = f(snap.res);
      t.exit_ts = snap.t;
      const mark25 = markPnl(25, t.entry_px, t.entry_liquidity, t.current_px);
      const mark50 = markPnl(50, t.entry_px, t.entry_liquidity, t.current_px);
      t.unrealized25 = Math.round(mark25.pnl * 100) / 100;
      t.unrealized50 = Math.round(mark50.pnl * 100) / 100;
      t.peak = Math.max(t.peak || t.entry_px, t.current_px);
      const er = exitRules(t.entry_unix, t.entry_px, t.entry_liquidity, snap.t, t.current_px, t.current_liquidity, t.tp_hit, t.peak);
      t.gross_pct = Math.round(er.chg * 100) / 100;
      t.exit_rules = er.rows;
      if (er.shouldClose) {
        closeTrade(t, t.current_px, snap.t, er.shouldClose.rule);
      }
    });
    return ev;
  }

  function maybeFill(st, pool, fillSnap, pending) {
    const fillT = fillSnap.t;
    const day = phxDay(fillT);
    const closed = st.trades.filter((t) => t.status === "closed");
    const dayTrades = st.trades.filter((t) => phxDay(t.entry_unix) === day);
    const dayLosses = dayTrades.filter((t) => t.status === "closed" && t.pnl25 <= 0).length;
    if (dayTrades.length >= B.max_trades_per_day) return;
    if (dayLosses >= B.stop_after_losses_in_day) return;
    const last = st.trades[st.trades.length - 1];
    if (last && last.status === "OPEN") return;
    if (last && last.pnl25 <= 0 && fillT - last.exit_ts < B.cooldown_after_loss_min * 60) return;
    if (st.trades.some((t) => t.pool === pool)) return; // one entry per token
    const entryPx = f(fillSnap.price);
    const entryRes = f(fillSnap.res);
    if (entryPx <= 0) return;
    const mark25 = markPnl(25, entryPx, entryRes, entryPx);
    const mark50 = markPnl(50, entryPx, entryRes, entryPx);
    st.trades.push({
      pool, name: fillSnap.name || pool.slice(0, 8), dex: fillSnap.dex,
      entry_unix: fillT, entry_local: fmtPhx(fillT, false),
      entry_px: entryPx, entry_liquidity: entryRes,
      current_px: entryPx, current_liquidity: entryRes,
      gross_pct: 0, status: "OPEN", peak: entryPx, tp_hit: false,
      unrealized25: Math.round(mark25.pnl * 100) / 100,
      unrealized50: Math.round(mark50.pnl * 100) / 100,
      pnl25: null, pnl50: null, fees25: null, fees50: null,
      exit_ts: fillT, exit_local: null, exit_reason: null, hold_min: 0,
      exit_rules: exitRules(fillT, entryPx, entryRes, fillT, entryPx, entryRes, false, entryPx).rows
    });
  }

  function closeTrade(t, px, ts, reason) {
    if (t.tp_hit && reason && reason.indexOf("half") !== -1) {
      t.tp_hit = true;
      return; // still open on the rest; trail handled next ticks
    }
    // If first target hits, sell half and keep rest
    if (reason && reason.indexOf("Sell half") !== -1) {
      t.tp_hit = true;
      t.exits = t.exits || [];
      t.exits.push({ fraction: B.tp1_sell_fraction, price: px, reason: "tp1", t: ts });
      return;
    }
    const remaining = t.tp_hit ? (1 - B.tp1_sell_fraction) : 1;
    t.exits = t.exits || [];
    t.exits.push({ fraction: remaining, price: px, reason: reason || "exit", t: ts });
    const p25 = pnlFor(25, t.entry_px, t.entry_liquidity, t.exits);
    const p50 = pnlFor(50, t.entry_px, t.entry_liquidity, t.exits);
    t.pnl25 = Math.round(p25.pnl * 100) / 100;
    t.pnl50 = Math.round(p50.pnl * 100) / 100;
    t.fees25 = Math.round(p25.fees * 100) / 100;
    t.fees50 = Math.round(p50.fees * 100) / 100;
    t.unrealized25 = null;
    t.unrealized50 = null;
    t.status = "closed";
    t.exit_ts = ts;
    t.exit_local = fmtPhx(ts, false);
    t.exit_reason = reason;
    t.hold_min = Math.round((ts - t.entry_unix) / 60);
    t.current_px = px;
  }

  function totals(trades) {
    const pack = (key, feeKey) => {
      const closed = trades.filter((t) => t.status === "closed");
      const open = trades.filter((t) => t.status === "OPEN");
      if (!closed.length) return { closed_trades: 0, open_trades: open.length, wins: 0, win_pct: null, net: 0, fees: 0, profit_factor: null };
      const pnls = closed.map((t) => t[key] || 0);
      const wins = pnls.filter((p) => p > 0).length;
      const net = pnls.reduce((a, b) => a + b, 0);
      const fees = closed.reduce((a, t) => a + (t[feeKey] || 0), 0);
      const gp = pnls.filter((p) => p > 0).reduce((a, b) => a + b, 0);
      const gl = pnls.filter((p) => p < 0).reduce((a, b) => a + (-b), 0);
      const pf = gl > 0 ? Math.round((gp / gl) * 100) / 100 : (gp === 0 ? null : "infinite (no losses)");
      return { closed_trades: closed.length, open_trades: open.length, wins, win_pct: Math.round((1000 * wins) / closed.length) / 10, net: Math.round(net * 100) / 100, fees: Math.round(fees * 100) / 100, profit_factor: pf };
    };
    return { ticket_25: pack("pnl25", "fees25"), ticket_50: pack("pnl50", "fees50") };
  }

  function buildView(st, feed, health) {
    const trades = st.trades;
    const open = trades.filter((t) => t.status === "OPEN");
    const closed = trades.filter((t) => t.status === "closed").slice().reverse();
    const passed = feed.filter((c) => c.passed);
    const actions = ["PAPER ONLY — no real money is in these trades, and no wallet is connected."];
    if (health.status === "stale" || health.status === "stopped") {
      actions.push(health.summary);
    }
    if (open.length) {
      open.forEach((t) => {
        actions.push("Paper position open: " + t.name + " entered at " + t.entry_local + ". Unrealized after fees: $" + (t.unrealized25 >= 0 ? "+" : "") + (t.unrealized25 ?? "—") + " on a $25 ticket, $" + (t.unrealized50 >= 0 ? "+" : "") + (t.unrealized50 ?? "—") + " on a $50 ticket. This is not real money.");
      });
    } else if (passed.length) {
      actions.push(passed.length + " coin(s) currently pass every checklist item (" + passed.slice(0, 3).map((c) => c.name).join(", ") + "), but a paper fill waits for the next snapshot, and daily caps may apply.");
    } else {
      actions.push("No paper buys right now. Nothing in the live feed has passed the full checklist. Keep any cash aside until a strategy is tested and you say go.");
    }
    const liveTracked = Object.keys(st.tracked).length;
    return {
      paper_only: true,
      banner: "PAPER ONLY — no real money. This page only watches. No wallet is connected.",
      built_at_unix: Date.now() / 1000,
      built_at_local: fmtPhx(Date.now() / 1000, true, true),
      timezone: TZ,
      action_items: actions,
      health,
      counts: {
        pools_seen: st.seen || liveTracked,
        pools_tracked: liveTracked,
        pools_tracked_live: liveTracked,
        feed_size: feed.length,
        passed_in_feed: passed.length
      },
      totals: totals(trades),
      open_positions: open,
      closed_trades: closed.slice(0, 50),
      feed
    };
  }

  async function pollCycle(st, onProgress) {
    const now = Date.now() / 1000;
    const newest = [];
    let ok = false;
    let lastErr = null;
    for (let page = 1; page <= NEW_POOL_PAGES; page++) {
      try {
        onProgress && onProgress("Checking new Solana pools (page " + page + ")…");
        const d = await getJson(GT + "/networks/solana/new_pools?page=" + page);
        (d.data || []).forEach((p) => {
          const s = snapFromPool(p, now);
          if (!s.pool) return;
          newest.push(s);
          st.seen = (st.seen || 0) + 1;
          const res = f(s.res);
          if (GRAD_DEXES.has((s.dex || "").toLowerCase()) && res >= TRACK_MIN_RES) {
            if (!st.tracked[s.pool]) st.tracked[s.pool] = { first: now, base: s.base };
          }
        });
        ok = true;
      } catch (e) {
        lastErr = e;
      }
      await sleep(1200);
    }
    // drop old tracked
    Object.keys(st.tracked).forEach((k) => {
      if (now - (st.tracked[k].first || 0) >= TRACK_HOURS * 3600) delete st.tracked[k];
    });
    const live = Object.keys(st.tracked);
    for (let i = 0; i < live.length; i += 30) {
      const batch = live.slice(i, i + 30);
      try {
        onProgress && onProgress("Updating prices for " + live.length + " tracked pools…");
        const d = await getJson(GT + "/networks/solana/pools/multi/" + batch.join(","));
        (d.data || []).forEach((p) => {
          const s = snapFromPool(p, now);
          if (s.pool) {
            newest.push(s);
            applyPaper(st, s);
          }
        });
        ok = true;
      } catch (e) {
        lastErr = e;
      }
      await sleep(1200);
    }
    // also evaluate newest untracked for the feed
    newest.forEach((s) => {
      if (!st.snaps[s.pool]) applyPaper(st, s);
    });
    // rugcheck
    let nRug = 0;
    for (const pool of Object.keys(st.tracked)) {
      if (nRug >= RUG_PER_CYCLE) break;
      const meta = st.tracked[pool];
      const prev = st.rugs[pool];
      const due = !prev || (now - meta.first >= 1800 && (prev.n || 0) < 2) || (now - (prev.t || 0) >= 3600);
      if (!due || !meta.base) continue;
      try {
        onProgress && onProgress("Running safety reports…");
        const rep = await getJson(RUG + "/" + meta.base + "/report/summary");
        st.rugs[pool] = { t: Date.now() / 1000, report: rep, n: (prev && prev.n || 0) + 1 };
        nRug += 1;
      } catch (e) {
        nRug += 1; // count attempts so we do not spin
      }
      await sleep(800);
    }
    if (ok) st.lastPoll = Date.now() / 1000;
    st.lastError = lastErr ? String(lastErr.message || lastErr) : null;
    saveState(st);
    return { newest, ok, lastErr };
  }

  function makeFeed(st, newest) {
    const by = {};
    newest.forEach((s) => { by[s.pool] = s; });
    Object.keys(st.snaps).forEach((p) => {
      const hist = st.snaps[p];
      if (hist && hist.length) {
        const last = hist[hist.length - 1];
        if (!by[p] || (last.t >= (by[p].t || 0))) by[p] = last;
      }
    });
    const rows = Object.keys(by).map((p) => by[p]).sort((a, b) => (b.t || 0) - (a.t || 0)).slice(0, FEED_LIMIT);
    return rows.map((s) => {
      const ev = itemEval(s, (st.rugs[s.pool] || {}).report);
      return {
        pool: s.pool,
        name: s.name || (s.pool || "").slice(0, 8),
        dex: s.dex,
        base: s.base,
        created: s.created,
        last_seen_unix: s.t,
        last_seen_local: fmtPhx(s.t, false),
        price_usd: f(s.price),
        liquidity_usd: f(s.res),
        fdv_usd: f(s.fdv),
        tracked: !!st.tracked[s.pool],
        verdict: ev.verdict,
        first_fail: ev.first_fail,
        official: ev.passed ? "Checklist: pass" : "Checklist: not a pass yet",
        items: ev.items,
        passed: ev.passed
      };
    });
  }

  function healthOf(st, polling, progress, lastErr) {
    const now = Date.now() / 1000;
    const last = st.lastPoll;
    const age = last ? now - last : null;
    const stale = last == null ? !polling : age > STALE_AFTER_SEC;
    let status, summary;
    if (polling && last == null) {
      status = "stale";
      summary = progress || "Starting the first market poll…";
    } else if (stale) {
      status = "stale";
      summary = last ? ("No successful poll in " + Math.floor(age / 60) + " minutes (stale if 10+). Leave this page open for it to keep checking.") : "No successful poll yet.";
      if (lastErr) summary += " Last error: " + lastErr;
    } else {
      status = "live";
      const mins = Math.floor((age || 0) / 60), secs = Math.floor((age || 0) % 60);
      summary = "Watcher is live. Last successful poll " + mins + " min " + secs + " s ago. This page checks the market itself about once a minute while it is open.";
    }
    return {
      status, summary, stale,
      last_poll_unix: last,
      last_poll_local: last ? fmtPhx(last, true, true) : null,
      pid_running: true,
      pid: null,
      scheduled_stop_local: null,
      notes: ["This public page polls GeckoTerminal and RugCheck from your phone or computer. It does not need the research computer to stay on. Paper trades are stored in this browser only."]
    };
  }

  async function start(render) {
    const st = loadState();
    let polling = true;
    const paint = (progress, err) => {
      const h = healthOf(st, polling, progress, err || st.lastError);
      const feed = makeFeed(st, []);
      render(buildView(st, feed, h), progress);
    };
    paint("Starting the first market poll…");
    const loop = async () => {
      for (;;) {
        polling = true;
        try {
          const res = await pollCycle(st, (msg) => paint(msg));
          const h = healthOf(st, false, null, res.lastErr && res.lastErr.message);
          const feed = makeFeed(st, res.newest);
          render(buildView(st, feed, h), null);
        } catch (e) {
          paint("Poll failed: " + e.message, e.message);
        }
        polling = false;
        await sleep(POLL_SEC * 1000);
      }
    };
    loop();
  }

  global.PaperMonitor = { start, B, itemEval, fmtPhx };
})(typeof window !== "undefined" ? window : globalThis);


/* UI + autostart (kept in this file so preview hosts only have to load one script). */
(function () {
  if (typeof document === "undefined") return;
  const money = (n, d=2) => {
    if (n === null || n === undefined || Number.isNaN(n)) return "—";
    const sign = n < 0 ? "-" : "";
    return sign + "$" + Math.abs(n).toFixed(d);
  };
  const pnlClass = (n) => (n > 0 ? "pos" : (n < 0 ? "loss" : ""));
  const fmtPx = (n) => {
    if (n === null || n === undefined || Number.isNaN(n)) return "—";
    if (n >= 1) return "$" + n.toFixed(4);
    if (n >= 0.0001) return "$" + n.toFixed(6);
    return "$" + n.toExponential(3);
  };
  const fmtLiq = (n) => {
    if (n === null || n === undefined) return "—";
    if (n >= 1000) return "$" + Math.round(n).toLocaleString();
    return "$" + n.toFixed(0);
  };
  function tag(status) {
    const s = (status || "").toLowerCase();
    const label = s === "pass" ? "Pass" : s === "fail" ? "Fail" : s === "pending" ? "Waiting" : s === "close" ? "Hit" : s === "watching" ? "Watching" : status;
    const cls = s === "close" ? "fail" : (s === "watching" ? "pending" : s);
    return `<span class="tag ${cls}">${label}</span>`;
  }
  function escapeHtml(str) {
    return String(str ?? "").replace(/[&<>"']/g, (ch) => "&#" + ({ "&": "38", "<": "60", ">": "62", '"': "34", "'": "39" }[ch]) + ";");
  }
  function posCard(t) {
    const rules = (t.exit_rules || []).map(r =>
      `<div class="item">${tag(r.status)}<div><strong>${escapeHtml(r.rule)}</strong><div class="muted">${escapeHtml(r.detail)}</div></div></div>`
    ).join("");
    return `<div class="card">
      <div class="row"><strong>${escapeHtml(t.name)}</strong><span class="pill pass">Open</span></div>
      <div class="muted">${escapeHtml(t.dex || "")} · entered ${escapeHtml(t.entry_local || "")}</div>
      <div>Entry ${fmtPx(t.entry_px)} → now ${fmtPx(t.current_px)} (${t.gross_pct > 0 ? "+" : ""}${t.gross_pct}% before fees)</div>
      <div>Unrealized after fees: <span class="${pnlClass(t.unrealized25)}">${money(t.unrealized25)}</span> on $25 · <span class="${pnlClass(t.unrealized50)}">${money(t.unrealized50)}</span> on $50</div>
      <div class="muted">Liquidity at entry ${fmtLiq(t.entry_liquidity)}, now ${fmtLiq(t.current_liquidity)}</div>
      <h3 style="font-size:1rem;margin:.8rem 0 .3rem">Exit rules</h3>
      ${rules}
    </div>`;
  }
  function coinCard(c) {
    const st = c.passed ? "pass" : (c.verdict === "Incomplete" ? "pending" : "fail");
    const items = (c.items || []).map(it =>
      `<div class="item">${tag(it.status)}<div><strong>${escapeHtml(it.label)}</strong><div class="muted">${escapeHtml(it.detail)}</div></div></div>`
    ).join("");
    return `<details class="coin">
      <summary>
        <div class="row"><strong>${escapeHtml(c.name)}</strong><span class="pill ${st}">${escapeHtml(c.verdict)}</span></div>
        <div class="muted">${escapeHtml(c.dex || "")} · ${fmtLiq(c.liquidity_usd)} liquidity · seen ${escapeHtml(c.last_seen_local || "")}</div>
        <div>${escapeHtml(c.first_fail || "")}</div>
      </summary>
      <div class="body">${items}${c.official ? `<p class="muted">${escapeHtml(c.official)}</p>` : ""}</div>
    </details>`;
  }
  function closedCard(t) {
    return `<div class="card">
      <div class="row"><strong>${escapeHtml(t.name)}</strong><span class="pill fail">Closed</span></div>
      <div class="muted">In ${escapeHtml(t.entry_local || "")} · out ${escapeHtml(t.exit_local || "")} · ${escapeHtml(t.exit_reason || "")} · held ${t.hold_min} min</div>
      <div>Entry ${fmtPx(t.entry_px)} → exit mark ${fmtPx(t.current_px)} (${t.gross_pct > 0 ? "+" : ""}${t.gross_pct}% before fees)</div>
      <div>Net after fees: <span class="${pnlClass(t.pnl25)}">${money(t.pnl25)}</span> on $25 · <span class="${pnlClass(t.pnl50)}">${money(t.pnl50)}</span> on $50</div>
    </div>`;
  }
  function render(s, progress) {
    const set = (id, html) => { const el = document.getElementById(id); if (el) el.innerHTML = html; };
    const setText = (id, text) => { const el = document.getElementById(id); if (el) el.textContent = text; };
    const banner = document.getElementById("banner");
    if (banner) banner.textContent = s.banner || "PAPER ONLY — no real money.";
    const h = s.health || {};
    setText("built",
      (progress ? progress + " " : "") +
      "Last page update: " + (s.built_at_local || "—") +
      ". Last market poll: " + (h.last_poll_local || "waiting for the first poll") + "."
    );
    const acts = (s.action_items || []).map(a => `<li>${escapeHtml(a)}</li>`).join("") || "<li>None.</li>";
    set("actions", acts);
    const pill = `<span class="pill ${h.status || "stale"}">${(h.status || "unknown")}</span>`;
    set("health", `
      ${pill}
      <div>
        <div>${escapeHtml(h.summary || "")}</div>
        <div class="muted">Last poll: ${escapeHtml(h.last_poll_local || "—")}</div>
        <div class="muted">Pools tracked in this browser: ${(s.counts && s.counts.pools_tracked) || 0}. Coins in this feed: ${(s.counts && s.counts.feed_size) || 0}.</div>
      </div>`);
    const t25 = (s.totals && s.totals.ticket_25) || {};
    const t50 = (s.totals && s.totals.ticket_50) || {};
    setText("totals-note",
      "Closed paper trades on this device only. Win rate and profit factor need at least one closed trade. Profit factor is gross wins divided by gross losses after fees.");
    const block = (label, t) => `
      <div class="stat"><div class="l">${label} — closed trades</div><div class="n">${t.closed_trades ?? 0}</div></div>
      <div class="stat"><div class="l">${label} — win rate</div><div class="n">${t.win_pct == null ? "n/a" : t.win_pct + "%"}</div></div>
      <div class="stat"><div class="l">${label} — net after fees</div><div class="n ${pnlClass(t.net)}">${t.net == null ? "n/a" : money(t.net)}</div></div>
      <div class="stat"><div class="l">${label} — profit factor</div><div class="n">${t.profit_factor == null ? "n/a" : t.profit_factor}</div></div>`;
    set("totals", block("$25 ticket", t25) + block("$50 ticket", t50));
    const open = s.open_positions || [];
    set("open", open.length ? open.map(posCard).join("") : `<div class="card muted">No open paper positions.</div>`);
    const feed = s.feed || [];
    set("feed", feed.length ? feed.map(coinCard).join("") : `<div class="card muted">No coins in the feed yet. The first poll takes about a minute.</div>`);
    const closed = s.closed_trades || [];
    set("closed", closed.length ? closed.map(closedCard).join("") : `<div class="card muted">No closed paper trades yet. That is expected until a coin passes the checklist and later hits an exit.</div>`);
  }
  function boot() {
    if (!window.PaperMonitor) {
      const el = document.getElementById("built");
      if (el) el.innerHTML = '<div class="err">Could not load the watcher script.</div>';
      return;
    }
    window.PaperMonitor.start(render);
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
