/* Detect-only live memecoin watcher. No wallet, no keys, no orders, no paper fills. */
(function (global) {
  const GT = "https://api.geckoterminal.com/api/v2";
  const RUG = "https://api.rugcheck.xyz/v1/tokens";
  const TZ = "America/Phoenix";
  const GRAD_DEXES = new Set(["pumpswap", "raydium", "raydium-clmm", "meteora", "meteora-damm-v2", "raydium-cpmm"]);
  const TRACK_MIN_RES = 10000;
  const STALE_AFTER_SEC = 10 * 60;
  const POLL_SEC = 60;
  const NEW_POOL_PAGES = 5;
  const RUG_PER_CYCLE = 8;
  const FEED_LIMIT = 40;
  const PART = 12.5;
  const CLEAN_LAUNCH_USD = 6000;
  const B = {
    min_reserve_usd: 10000,
    max_rugcheck_norm: 40,
    min_lp_locked_pct: 90,
    no_danger_risks: true,
    min_h1_unique_traders: 50,
    h1_buy_sell_ratio_min: 1.0,
    h1_buy_sell_ratio_max: 3.0,
    max_h1_price_change_pct: 50,
    min_h1_price_change_pct: 0
  };
  const FORMULA = "Potential score is the sum of 8 parts, each 0–12.5, total 0–100. It ranks coins that already passed every filter; it is not a prediction of profit. 1) 1-hour volume / liquidity: full credit at 1.00×. 2) 5-minute volume / liquidity: full credit at 0.25×. 3) Unique-trader growth: if an earlier snapshot exists, full credit at +100 unique traders (1h); otherwise traders vs the 50-trader floor, full credit at 200. 4) Buy/sell balance: peak credit at a 1.75 buy/sell ratio, no credit at 0.50 or 3.00. 5) Holder health: 6.25 points for holder count (full at 500) plus 6.25 points for a low top-10 share (full at 0%). 6) Liquidity growth since first seen: full credit at +100%. 7) Clean launch: 12.5 points only if a PumpPortal live-create record shows a first 1-second market cap under $6,000; otherwise 0. 8) Creator has not sold: 12.5 points if RugCheck shows a non-zero creator balance; 0 if the balance is 0 or unknown.";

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
  const clamp = (x, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, x));
  const r2 = (x) => Math.round(Number(x) * 100) / 100;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function getJson(url) {
    const r = await fetch(url, { cache: "no-store" });
    if (!r.ok) throw new Error("Request failed (" + r.status + ")");
    return r.json();
  }

  function snapFromPool(p, now) {
    const a = p.attributes || {};
    const rel = p.relationships || {};
    const baseId = (((rel.base_token || {}).data || {}).id || "").split("_")[1] || "";
    return {
      t: now,
      pool: a.address,
      name: a.name,
      dex: ((rel.dex || {}).data || {}).id,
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
    const fails = items.filter((it) => it.status === "fail");
    return {
      items,
      fails,
      first_fail: first ? (first.label + " — " + first.detail) : (pending ? "Waiting on a RugCheck report (and any other missing numbers)" : "Would qualify on the checklist at this snapshot."),
      passed,
      verdict: passed ? "PASSED every check" : (first ? "Failed" : "Incomplete")
    };
  }

  function scoreCoin(s, firstRes, firstTraders, launch, rugFull) {
    const res = f(s.res);
    const vol = s.vol || {};
    const volH1 = f(vol.h1);
    const volM5 = f(vol.m5);
    const h1 = (s.tx && s.tx.h1) || {};
    const buys = h1.buys || 0, sells = h1.sells || 0, traders = h1.unique_traders || 0;
    const parts = [];

    if (res > 0 && volH1 > 0) {
      const ratio = volH1 / res;
      parts.push({ id: "h1_vol_liq", label: "1-hour volume vs liquidity", points: r2(clamp(ratio / 1.0) * PART), max: PART, detail: "1h volume $" + Math.round(volH1).toLocaleString() + " is " + ratio.toFixed(2) + "× liquidity $" + Math.round(res).toLocaleString() + " (full credit at 1.00×)" });
    } else {
      parts.push({ id: "h1_vol_liq", label: "1-hour volume vs liquidity", points: 0, max: PART, detail: "1h volume or liquidity is missing" });
    }

    if (res > 0 && volM5 > 0) {
      const ratio = volM5 / res;
      parts.push({ id: "m5_vol_liq", label: "5-minute volume vs liquidity", points: r2(clamp(ratio / 0.25) * PART), max: PART, detail: "5m volume $" + Math.round(volM5).toLocaleString() + " is " + ratio.toFixed(2) + "× liquidity $" + Math.round(res).toLocaleString() + " (full credit at 0.25×)" });
    } else {
      parts.push({ id: "m5_vol_liq", label: "5-minute volume vs liquidity", points: 0, max: PART, detail: "5m volume or liquidity is missing" });
    }

    if (firstTraders && firstTraders > 0) {
      const growth = traders - firstTraders;
      parts.push({ id: "trader_growth", label: "Unique-trader growth", points: r2(clamp(growth / 100) * PART), max: PART, detail: "Unique traders (1h) grew from " + firstTraders + " to " + traders + " (" + (growth >= 0 ? "+" : "") + growth + "; full credit at +100)" });
    } else {
      parts.push({ id: "trader_growth", label: "Unique-trader growth", points: r2(clamp((traders - 50) / 150) * PART), max: PART, detail: traders + " unique traders in the last hour vs the 50-trader floor (no earlier snapshot; full credit at 200)" });
    }

    if (sells) {
      const ratio = buys / sells;
      parts.push({ id: "buy_sell_balance", label: "Buy/sell balance", points: r2(clamp(1 - Math.abs(ratio - 1.75) / 1.25) * PART), max: PART, detail: "Buy/sell ratio " + ratio.toFixed(2) + " (peak credit at 1.75, none at 0.50 or 3.00)" });
    } else {
      parts.push({ id: "buy_sell_balance", label: "Buy/sell balance", points: 0, max: PART, detail: "No sells in the last hour, so a buy/sell balance cannot be scored" });
    }

    const holders = rugFull && rugFull.totalHolders;
    let top10 = rugFull && rugFull.top10_pct;
    if (holders == null && top10 == null) {
      parts.push({ id: "holder_health", label: "Holder count and top-10 concentration", points: 0, max: PART, detail: "RugCheck full report (holder count and top-10 share) is not in yet" });
    } else {
      if (top10 != null && top10 > 1.5) top10 = top10 / 100;
      const hpts = clamp((holders || 0) / 500) * (PART / 2);
      const tpts = (1 - (top10 != null ? top10 : 1)) * (PART / 2);
      const topTxt = top10 != null ? ((top10 * 100).toFixed(1) + "%") : "unknown";
      parts.push({ id: "holder_health", label: "Holder count and top-10 concentration", points: r2(hpts + tpts), max: PART, detail: (holders != null ? holders : "unknown") + " holders; top-10 hold " + topTxt + " (holder half caps at 500; concentration half is 12.5 when top-10 is 0%)" });
    }

    if (firstRes && firstRes > 0) {
      const growth = (res - firstRes) / firstRes;
      parts.push({ id: "liq_growth", label: "Liquidity growth since first seen", points: r2(clamp(growth) * PART), max: PART, detail: "Liquidity $" + Math.round(firstRes).toLocaleString() + " → $" + Math.round(res).toLocaleString() + " (" + (growth * 100 >= 0 ? "+" : "") + (growth * 100).toFixed(1) + "%; full credit at +100%)" });
    } else {
      parts.push({ id: "liq_growth", label: "Liquidity growth since first seen", points: 0, max: PART, detail: "No earlier liquidity snapshot to measure growth" });
    }

    const launchUsd = launch && (launch.first_1s_mcap_usd || launch.first_mcap_usd);
    if (launchUsd) {
      const mcap = f(launchUsd);
      if (mcap < CLEAN_LAUNCH_USD) {
        parts.push({ id: "clean_launch", label: "Clean launch (first 1s mcap under $6k)", points: PART, max: PART, detail: "Live-create first 1-second market cap $" + Math.round(mcap).toLocaleString() + " is under $6,000" });
      } else {
        parts.push({ id: "clean_launch", label: "Clean launch (first 1s mcap under $6k)", points: 0, max: PART, detail: "Live-create first 1-second market cap $" + Math.round(mcap).toLocaleString() + " is at or above $6,000" });
      }
    } else {
      parts.push({ id: "clean_launch", label: "Clean launch (first 1s mcap under $6k)", points: 0, max: PART, detail: "No live-create pump.fun 1-second market cap (this point is only awarded from a websocket create record)" });
    }

    const creator = rugFull && rugFull.creator;
    const cbal = rugFull && rugFull.creatorBalance;
    if (creator && f(cbal, -1) > 0) {
      parts.push({ id: "creator_held", label: "Creator has not sold", points: PART, max: PART, detail: "Creator wallet still holds a balance on RugCheck" });
    } else if (creator != null && cbal != null && f(cbal) === 0) {
      parts.push({ id: "creator_held", label: "Creator has not sold", points: 0, max: PART, detail: "Creator wallet balance is 0 on RugCheck (treated as sold or emptied)" });
    } else {
      parts.push({ id: "creator_held", label: "Creator has not sold", points: 0, max: PART, detail: "Creator holdings are unknown (no RugCheck full report yet)" });
    }

    return { total: r2(parts.reduce((a, p) => a + p.points, 0)), max: 100, parts };
  }

  function packCoin(s, ev, sc, extra) {
    const name = s.name || (s.pool || "").slice(0, 8);
    return Object.assign({
      pool: s.pool,
      name,
      symbol: name.split("/")[0].trim(),
      dex: s.dex,
      base: s.base,
      mint: s.base,
      created: s.created,
      last_seen_unix: s.t,
      last_seen_local: fmtPhx(s.t, false),
      price_usd: f(s.price),
      liquidity_usd: f(s.res),
      fdv_usd: f(s.fdv),
      market_cap_usd: f(s.fdv),
      items: ev.items,
      passed: ev.passed,
      first_fail: ev.first_fail,
      verdict: ev.verdict,
      score: sc,
      score_total: sc.total,
      why_it_ranks: sc.parts.filter((p) => p.points > 0).map((p) => p.label + ": " + p.points + "/" + p.max).join("; ") || "No score parts earned a point"
    }, extra || {});
  }

  function rankCoins(snaps, rugs, firsts, launches, rugFull) {
    const picks = [], misses = [], feed = [];
    const rows = Object.keys(snaps).map((pool) => {
      const s = snaps[pool][snaps[pool].length - 1];
      return { pool, s, t: s.t || 0 };
    }).sort((a, b) => b.t - a.t);
    rows.forEach((row, i) => {
      const s = row.s;
      const ev = itemEval(s, (rugs[s.pool] || rugs[s.base] || {}).report || rugs[s.pool]);
      const first = (firsts && firsts[s.pool]) || {};
      const sc = scoreCoin(s, first.res, first.traders, (launches || {})[s.base], (rugFull || {})[s.base]);
      if (i < FEED_LIMIT) {
        feed.push(packCoin(s, ev, sc));
      }
      if (ev.passed) picks.push(packCoin(s, ev, sc, { verdict: "Passed every check" }));
      else if (ev.fails.length === 1) {
        const b = ev.fails[0];
        misses.push(packCoin(s, ev, sc, { verdict: "Near miss", blocked_by: b.label, blocked_id: b.id, blocked_detail: b.detail }));
      }
    });
    picks.sort((a, b) => (b.score_total - a.score_total) || (b.liquidity_usd - a.liquidity_usd));
    misses.sort((a, b) => (b.score_total - a.score_total) || (b.liquidity_usd - a.liquidity_usd));
    return { picks: picks.slice(0, 20), misses: misses.slice(0, 20), feed };
  }

  async function pollPublicApis(store) {
    const now = Date.now() / 1000;
    const newest = [];
    for (let page = 1; page <= NEW_POOL_PAGES; page++) {
      try {
        const d = await getJson(GT + "/networks/solana/new_pools?page=" + page);
        (d.data || []).forEach((p) => newest.push(snapFromPool(p, now)));
      } catch (e) { /* keep going */ }
      await sleep(400);
    }
    newest.forEach((s) => {
      if (!s.pool) return;
      if (!store.firsts[s.pool]) {
        const h1 = (s.tx && s.tx.h1) || {};
        store.firsts[s.pool] = { res: f(s.res), traders: h1.unique_traders || 0 };
      }
      if (!store.snaps[s.pool]) store.snaps[s.pool] = [];
      store.snaps[s.pool].push(s);
      store.snaps[s.pool] = store.snaps[s.pool].slice(-24);
    });
    const live = Object.keys(store.snaps).filter((p) => {
      const s = store.snaps[p][store.snaps[p].length - 1];
      return s && f(s.res) >= TRACK_MIN_RES && GRAD_DEXES.has((s.dex || "").toLowerCase());
    });
    let rugN = 0;
    for (const pool of live) {
      const s = store.snaps[pool][store.snaps[pool].length - 1];
      const mint = s.base;
      if (!mint) continue;
      const ev = itemEval(s, (store.rugs[pool] || {}).report);
      const wantFull = ev.passed || ev.fails.length === 1;
      if (store.rugs[pool] && store.rugs[pool].t && now - store.rugs[pool].t < 15 * 60) {
        if (wantFull && !store.rugFull[mint] && rugN < RUG_PER_CYCLE) {
          try {
            const full = await getJson(RUG + "/" + mint + "/report");
            let top10 = 0;
            (full.topHolders || []).slice(0, 10).forEach((h) => { top10 += f(h.pct); });
            if (top10 > 1.5) top10 = top10 / 100;
            store.rugFull[mint] = { totalHolders: full.totalHolders, top10_pct: top10, creator: full.creator, creatorBalance: full.creatorBalance };
          } catch (e) { /* ignore */ }
          rugN++;
          await sleep(350);
        }
        continue;
      }
      if (rugN >= RUG_PER_CYCLE) continue;
      try {
        const rep = await getJson(RUG + "/" + mint + "/report/summary");
        store.rugs[pool] = { t: now, report: rep };
      } catch (e) { /* ignore */ }
      rugN++;
      await sleep(350);
    }
    store.lastPoll = now;
    return rankCoins(store.snaps, store.rugs, store.firsts, store.launches, store.rugFull);
  }

  function healthOf(local, lastPoll, lastErr) {
    const now = Date.now() / 1000;
    if (local && local.health) return local.health;
    const age = lastPoll ? now - lastPoll : null;
    const stale = age == null || age > STALE_AFTER_SEC;
    return {
      status: stale ? (lastPoll ? "stale" : "stopped") : "live",
      summary: stale ? (lastPoll ? ("No successful poll in " + Math.floor(age / 60) + " minutes.") : "No successful poll yet.") : ("Watcher is live. Last data " + Math.floor((age || 0) / 60) + " min " + Math.floor((age || 0) % 60) + " s ago."),
      last_poll_local: lastPoll ? fmtPhx(lastPoll, true, true) : null,
      notes: ["This page ranks and flags coins only. It does not buy or sell. The age filter is off."]
    };
  }

  async function tick(store, render, progress) {
    let local = null;
    try {
      local = await getJson("state.json?ts=" + Date.now());
    } catch (e) {
      local = null;
    }
    const fresh = local && local.built_at_unix && (Date.now() / 1000 - local.built_at_unix) < 180 && Array.isArray(local.potential_picks);
    if (fresh) {
      render(local, null);
      return;
    }
    if (progress) progress("Checking public market data…");
    try {
      const ranked = await pollPublicApis(store);
      const health = healthOf(null, store.lastPoll, null);
      const actions = [
        "DETECT ONLY — this page ranks and flags coins. It does not buy, sell, fill or size a position. No wallet is connected.",
        "The age filter is off. Liquidity must still be at least $10,000, and the trader, ratio, hour-change, honeypot and RugCheck filters are unchanged."
      ];
      if (ranked.picks.length) {
        actions.push("Top potential pick right now: " + (ranked.picks[0].symbol || ranked.picks[0].name) + " (score " + ranked.picks[0].score_total + "). This is a ranked flag, not a trade.");
      } else if (ranked.misses.length) {
        actions.push("No coin currently passes every filter. Closest near miss: " + (ranked.misses[0].symbol || ranked.misses[0].name) + " — blocked by " + ranked.misses[0].blocked_by + ".");
      } else {
        actions.push("No coin currently passes every filter, and there is no single-filter near miss in the live set.");
      }
      render({
        detect_only: true,
        paper_only: true,
        banner: "DETECT ONLY — this page ranks and flags coins. It does not buy or sell. No wallet is connected.",
        built_at_unix: store.lastPoll,
        built_at_local: fmtPhx(store.lastPoll, true, true),
        timezone: TZ,
        action_items: actions,
        health,
        counts: { potential_picks: ranked.picks.length, near_misses: ranked.misses.length, feed_size: ranked.feed.length, passed_in_feed: ranked.picks.length },
        rules_summary: { age_filter: "off", min_reserve_usd: B.min_reserve_usd },
        score_formula: FORMULA,
        potential_picks: ranked.picks,
        near_misses: ranked.misses,
        feed: ranked.feed
      }, null);
    } catch (e) {
      render({
        detect_only: true,
        banner: "DETECT ONLY — this page ranks and flags coins. It does not buy or sell. No wallet is connected.",
        built_at_local: fmtPhx(Date.now() / 1000, true, true),
        action_items: ["Could not refresh market data: " + e.message],
        health: { status: "stale", summary: e.message, notes: [] },
        potential_picks: [],
        near_misses: [],
        feed: [],
        score_formula: FORMULA
      }, e.message);
    }
  }

  /* UI */
  if (typeof document !== "undefined") {
    const fmtLiq = (n) => {
      if (n === null || n === undefined || Number.isNaN(n)) return "—";
      return "$" + Math.round(n).toLocaleString();
    };
    function tag(status) {
      const s = (status || "").toLowerCase();
      const label = s === "pass" ? "Pass" : s === "fail" ? "Fail" : s === "pending" ? "Waiting" : status;
      return `<span class="tag ${s}">${label}</span>`;
    }
    function escapeHtml(str) {
      return String(str ?? "").replace(/[&<>"']/g, (ch) => "&#" + ({ "&": "38", "<": "60", ">": "62", '"': "34", "'": "39" }[ch]) + ";");
    }
    function scoreBody(c) {
      const parts = ((c.score || {}).parts || []).map((p) =>
        `<div class="item">${tag(p.points > 0 ? "pass" : "pending")}<div><strong>${escapeHtml(p.label)}: <span class="score">${p.points}/${p.max}</span></strong><div class="muted">${escapeHtml(p.detail)}</div></div></div>`
      ).join("");
      const checks = (c.items || []).map((it) =>
        `<div class="item">${tag(it.status)}<div><strong>${escapeHtml(it.label)}</strong><div class="muted">${escapeHtml(it.detail)}</div></div></div>`
      ).join("");
      return `<div class="body">
        <div class="muted">${escapeHtml(c.dex || "")} · liq ${fmtLiq(c.liquidity_usd)} · mcap ${fmtLiq(c.market_cap_usd)}</div>
        <div class="muted">${escapeHtml(c.mint || c.base || "")}</div>
        <p>${escapeHtml(c.why_it_ranks || "")}</p>
        <h3 class="muted" style="font-size:.9rem">Score breakdown</h3>
        ${parts || "<p class='muted'>No score yet.</p>"}
        <h3 class="muted" style="font-size:.9rem">Checklist</h3>
        ${checks}
      </div>`;
    }
    function pickCard(c) {
      return `<details class="coin"><summary>
        <div class="row"><strong>${escapeHtml(c.symbol || c.name)}</strong><span class="score">${(c.score_total ?? (c.score || {}).total) ?? "—"} / 100</span></div>
        <div class="muted">Liquidity ${fmtLiq(c.liquidity_usd)} · market cap ${fmtLiq(c.market_cap_usd)}</div>
        <div class="muted">${escapeHtml(c.why_it_ranks || "")}</div>
      </summary>${scoreBody(c)}</details>`;
    }
    function missCard(c) {
      return `<details class="coin"><summary>
        <div class="row"><strong>${escapeHtml(c.symbol || c.name)}</strong><span class="pill fail">Near miss</span></div>
        <div class="muted">Blocked by: ${escapeHtml(c.blocked_by || c.first_fail || "one filter")}</div>
        <div class="muted">Liquidity ${fmtLiq(c.liquidity_usd)} · market cap ${fmtLiq(c.market_cap_usd)} · score ${(c.score_total ?? (c.score || {}).total) ?? "—"}</div>
      </summary>${scoreBody(c)}</details>`;
    }
    function feedCard(c) {
      return `<details class="coin"><summary>
        <div class="row"><strong>${escapeHtml(c.symbol || c.name)}</strong><span class="pill ${c.passed ? "pass" : "fail"}">${c.passed ? "Passed" : "Not passed"}</span></div>
        <div class="muted">${escapeHtml(c.first_fail || c.verdict || "")}</div>
      </summary>${scoreBody(c)}</details>`;
    }
    function render(s, err) {
      document.getElementById("banner").textContent = s.banner || "DETECT ONLY — this page ranks and flags coins. It does not buy or sell. No wallet is connected.";
      document.getElementById("built").textContent = (s.built_at_local || "Just now") + (s.detect_only ? " · detect only · age filter off" : "");
      const acts = (s.action_items || []).map((a) => `<li>${escapeHtml(a)}</li>`).join("") || "<li>None.</li>";
      document.getElementById("actions").innerHTML = acts;
      const h = s.health || {};
      document.getElementById("health").innerHTML = `<div><span class="pill ${h.status || "stale"}">${escapeHtml(h.status || "unknown")}</span></div><div><div>${escapeHtml(h.summary || "")}</div><div class="muted">${escapeHtml((h.notes || []).join(" "))}</div></div>`;
      const picks = s.potential_picks || [];
      document.getElementById("picks").innerHTML = picks.length ? picks.map(pickCard).join("") : "<p class='muted'>No coin currently passes every filter.</p>";
      const misses = s.near_misses || [];
      document.getElementById("misses").innerHTML = misses.length ? misses.map(missCard).join("") : "<p class='muted'>No single-filter near misses in the live set.</p>";
      const feed = s.feed || [];
      document.getElementById("feed").innerHTML = feed.length ? feed.map(feedCard).join("") : "<p class='muted'>No coins in the latest feed yet.</p>";
      const fEl = document.getElementById("formula");
      if (fEl) fEl.textContent = s.score_formula || FORMULA;
      if (err) {
        const box = document.getElementById("picks");
        box.insertAdjacentHTML("afterbegin", `<div class="err">${escapeHtml(err)}</div>`);
      }
    }

    const store = { snaps: {}, rugs: {}, firsts: {}, launches: {}, rugFull: {}, lastPoll: null };
    const paint = (msg) => {
      if (msg) document.getElementById("built").textContent = msg;
    };
    tick(store, render, paint);
    setInterval(() => tick(store, render, null), POLL_SEC * 1000);
  }

  global.DetectMonitor = { B, itemEval, scoreCoin, FORMULA };
})(typeof window !== "undefined" ? window : globalThis);
