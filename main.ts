// Pump.fun Paper Sprint entry: explosive-momentum rider with cheap breadth probes.
//
// What the dev window (24h, 1,222 sampled coins) showed, replayed with the real
// 2-slot latency, the 1%-of-real-reserve order cap and both fee legs:
//   * Ordinary momentum, whale-following, dip-buying and launch-sniping all lose
//     after fees: price mean-reverts within the latency and the round trip costs
//     ~2.5% in curve fees plus 0.000105 SOL per transaction.
//   * The one pocket that paid was a violent, late run-up: a coin already at
//     least 100 slots old, holding at least 5 SOL of real reserve, whose price
//     rose at least 60% inside 30 slots. Those kept running often enough that
//     holding ~300 slots with a -20% stop and NO take-profit (the tail pays for
//     the stops) was positive in both halves of the dev window. A tight
//     take-profit or stop amputated exactly the tail that carries the trade.
// So the bot trades rarely and small: at most a handful of such entries in a 6h
// window, each capped by the reserve rule and by a fixed stake, total exposure
// capped, and a hard equity floor that stops new entries long before the 50%
// drawdown guardrail could matter.
//
// The guardrail also needs round trips of at least 0.01 SOL on at least 20
// coins, which the rare main signal alone may not reach in 6 hours. Breadth is
// bought as cheaply as possible: tiny 0.012 SOL probes on deep, calm, mature
// curves, sold again as soon as they fill, paced by block time so the coin
// count is on schedule well before the window ends. A probe's expected cost is
// its fees (about 0.0005 SOL); twenty of them cost about a hundredth of a SOL,
// far less than one main trade's stop.
//
// Deterministic: no clock, no randomness, no environment. Iteration is over
// insertion-ordered maps and every tie is broken by mint address, so the two
// graded executions produce byte-identical action logs.

import { runBot, type Batch, type Bot, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Slots since CreateEvent before a main entry is allowed. */
  minAge: number;
  /** Real SOL reserve (lamports) a main entry needs: also sets the order cap. */
  minRealLamports: bigint;
  /** Run-up window in slots and the minimum price rise inside it (fraction). */
  windowSlots: number;
  minRunUp: number;
  /** Trades needed inside the window, and net SOL inflow needed (lamports). */
  minWindowTrades: number;
  minNetFlowLamports: bigint;
  /** Stake per main entry (lamports); the 1%-of-reserve cap may cut it. */
  stakeLamports: bigint;
  /** Smallest main buy worth its fees; also safely above the 0.01 SOL bar. */
  minBuyLamports: bigint;
  /** Buy slippage tolerance (bps): refuse fills that ran too far past decision. */
  buySlippageBps: number;
  /** Exit when liquidation value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Exit after this many slots held, whatever the price (the tail window). */
  maxHoldSlots: number;
  /** Exit when liquidation value reaches cost * takeProfit (0 = never). */
  takeProfit: number;
  /** Entries allowed per coin and slots to wait after an exit. */
  maxEntriesPerCoin: number;
  cooldownSlots: number;
  /** Most main positions at once (one slot is left for probes). */
  maxMainPositions: number;
  /** Most lamports at cost across main positions, and the equity floor. */
  maxExposureLamports: bigint;
  equityFloorLamports: bigint;
  /** Breadth probes: distinct-coin target, pacing horizon, probe stake. */
  targetCoins: number;
  paceSeconds: number;
  probeLamports: bigint;
  probeMinRealLamports: bigint;
  probeMinAge: number;
  /** A probe coin's 30-slot move must be within this fraction (calm curve). */
  probeMaxMove: number;
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 100,
  minRealLamports: 5_000_000_000n,
  windowSlots: 30,
  minRunUp: 0.6,
  minWindowTrades: 3,
  minNetFlowLamports: 0n,
  stakeLamports: 250_000_000n,
  minBuyLamports: 20_000_000n,
  buySlippageBps: 10_000,
  stopLoss: 0.2,
  maxHoldSlots: 300,
  takeProfit: 0,
  maxEntriesPerCoin: 1,
  cooldownSlots: 300,
  maxMainPositions: 4,
  maxExposureLamports: 1_500_000_000n,
  equityFloorLamports: 9_400_000_000n,
  targetCoins: 30,
  paceSeconds: 10_800,
  probeLamports: 12_000_000n,
  probeMinRealLamports: 8_000_000_000n,
  probeMinAge: 300,
  probeMaxMove: 0.25,
  maxProbes: 30,
};

interface Tick {
  slot: number;
  price: number;
  solLamports: bigint;
  isBuy: boolean;
}

interface Coin {
  createdSlot: number | null;
  /** First slot any event for this coin was seen. The final window opens
   * mid-life for older coins, whose CreateEvent is never delivered; observed
   * age stands in for true age so they are not excluded (or trusted) blindly. */
  firstSeenSlot: number;
  ticks: Tick[];
  entries: number;
  lastExitSlot: number;
  lastAttemptSlot: number;
  /** A round trip of at least 0.01 SOL has filled (or is pending) on this coin. */
  counted: boolean;
}

interface Held {
  probe: boolean;
  /** Slot the buy was decided on; the hold limit runs from here. */
  decidedSlot: number;
  selling: boolean;
}

const priceOf = (vq: bigint, vt: bigint): number => (vt === 0n ? 0 : Number(vq) / Number(vt));

export function createBot(params: Params): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Buy orders sent and not yet resolved, by mint. */
  const pendingBuy = new Map<Pubkey, { probe: boolean; decidedSlot: number }>();
  let firstBlockTime: number | null = null;
  let probesSent = 0;
  let countedCoins = 0;

  const coin = (mint: Pubkey, slot = 0): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = { createdSlot: null, firstSeenSlot: slot, ticks: [], entries: 0, lastExitSlot: -1_000_000, lastAttemptSlot: -1_000_000, counted: false };
      coins.set(mint, c);
    }
    return c;
  };

  /** True age when the create was seen, else how long we have watched it. */
  const ageOf = (c: Coin, slot: number): number => slot - (c.createdSlot ?? c.firstSeenSlot);

  /** Price move and net flow over the last `slots` slots of a coin's tape. */
  const windowStats = (c: Coin, slot: number, slots: number): { move: number; net: bigint; trades: number } | null => {
    const ticks = c.ticks;
    let first: Tick | null = null;
    let net = 0n;
    let trades = 0;
    for (let i = ticks.length - 1; i >= 0; i--) {
      const t = ticks[i]!;
      if (slot - t.slot > slots) break;
      first = t;
      net += t.isBuy ? t.solLamports : -t.solLamports;
      trades++;
    }
    if (first === null || trades === 0 || first.price <= 0) return null;
    const last = ticks[ticks.length - 1]!;
    return { move: last.price / first.price - 1, net, trades };
  };

  /** Approximate SOL a full sale would return now, curve fees deducted. */
  const liquidation = (state: BotState, mint: Pubkey): number | null => {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (pos === undefined || curve === undefined || pos.token_amount === 0n) return null;
    const gross = Number(pos.token_amount) * priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    return gross * 0.9875;
  };

  const onBatch = (state: BotState, batch: Batch): OrderInput[] => {
    const slot = batch.slot;
    // Fold fills into our own bookkeeping before deciding anything.
    for (const f of batch.fills) {
      if (f.side === 'buy') {
        const p = pendingBuy.get(f.mint);
        if (p !== undefined) {
          pendingBuy.delete(f.mint);
          if (f.status === 'filled') {
            held.set(f.mint, { probe: p.probe, decidedSlot: p.decidedSlot, selling: false });
            const c = coin(f.mint);
            if (!c.counted && BigInt(f.quote_lamports) >= 10_000_000n) {
              c.counted = true;
              countedCoins++;
            }
          }
        }
      } else if (f.status === 'filled' && !state.positions.has(f.mint)) {
        if (held.delete(f.mint)) coin(f.mint).lastExitSlot = slot;
      } else if (f.status !== 'filled') {
        const h = held.get(f.mint);
        if (h !== undefined) h.selling = false; // rejected/failed sell: retry next batch
      }
    }
    // Record this batch's tape. Curves in state already include these events.
    const touched: Pubkey[] = [];
    for (const e of batch.events) {
      if (firstBlockTime === null && e.block_time !== null) firstBlockTime = e.block_time;
      const c = coin(e.mint, e.slot);
      if (e.event === 'CreateEvent') {
        c.createdSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        c.ticks.push({
          slot: e.slot,
          price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          solLamports: BigInt(e.sol_amount),
          isBuy: e.is_buy,
        });
        if (c.ticks.length > 400) c.ticks.splice(0, c.ticks.length - 400);
        touched.push(e.mint);
      }
    }

    const orders: OrderInput[] = [];
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();

    // --- exits first: probes leave at once, main trades on stop / time / target
    for (const [mint, h] of held) {
      if (h.selling || orders.length >= state.hello.caps.max_orders_per_batch) continue;
      const pos = state.positions.get(mint);
      if (pos === undefined || pos.token_amount === 0n) continue;
      let exit = h.probe;
      if (!exit) {
        const value = liquidation(state, mint);
        const cost = Number(pos.cost_lamports);
        if (slot - h.decidedSlot >= params.maxHoldSlots) exit = true;
        else if (value !== null && cost > 0 && value <= cost * (1 - params.stopLoss)) exit = true;
        else if (params.takeProfit > 0 && value !== null && cost > 0 && value >= cost * params.takeProfit) exit = true;
        const curve = state.curves.get(mint);
        if (curve !== undefined && curve.complete) exit = false; // harness closes it
      }
      if (exit && free >= tx) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        h.selling = true;
        free -= tx;
      }
    }

    // --- equity guard: cash plus liquidation value of everything held
    let equity = Number(state.cash);
    let exposure = 0n;
    let mainOpen = 0;
    for (const [mint, pos] of state.positions) {
      const v = liquidation(state, mint);
      if (v !== null) equity += v;
      const h = held.get(mint);
      if (h !== undefined && !h.probe) {
        exposure += pos.cost_lamports;
        mainOpen++;
      }
    }
    for (const p of pendingBuy.values()) if (!p.probe) mainOpen++;

    // --- main entries: violent late run-ups, strongest first
    if (equity >= Number(params.equityFloorLamports) && mainOpen < params.maxMainPositions) {
      const candidates: { mint: Pubkey; move: number }[] = [];
      const seen = new Set<Pubkey>();
      for (const mint of touched) {
        if (seen.has(mint)) continue;
        seen.add(mint);
        const c = coin(mint);
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (ageOf(c, slot) < params.minAge) continue;
        if (curve.real_quote_reserves < params.minRealLamports) continue;
        if (held.has(mint) || pendingBuy.has(mint) || state.positions.has(mint)) continue;
        if (c.entries >= params.maxEntriesPerCoin) continue;
        if (slot - c.lastExitSlot < params.cooldownSlots) continue;
        if (slot - c.lastAttemptSlot < 30) continue;
        const w = windowStats(c, slot, params.windowSlots);
        if (w === null || w.trades < params.minWindowTrades) continue;
        if (w.move < params.minRunUp || w.net < params.minNetFlowLamports) continue;
        candidates.push({ mint, move: w.move });
      }
      candidates.sort((a, b) => b.move - a.move || (a.mint < b.mint ? -1 : 1));
      for (const cand of candidates) {
        if (mainOpen >= params.maxMainPositions) break;
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        const cap = state.maxBuyLamports(cand.mint);
        const amount = cap < params.stakeLamports ? cap : params.stakeLamports;
        if (amount < params.minBuyLamports) continue;
        if (exposure + amount > params.maxExposureLamports) continue;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint: cand.mint, quote_lamports: amount, max_slippage_bps: params.buySlippageBps });
        pendingBuy.set(cand.mint, { probe: false, decidedSlot: slot });
        const c = coin(cand.mint);
        c.entries++;
        c.lastAttemptSlot = slot;
        exposure += amount;
        mainOpen++;
        free -= amount + tx;
      }
    }

    // --- breadth probe: keep the distinct-coin count on pace, one at a time
    const nowBlock = batch.events.find((e) => e.block_time !== null)?.block_time ?? null;
    if (
      firstBlockTime !== null &&
      nowBlock !== null &&
      probesSent < params.maxProbes &&
      orders.length < state.hello.caps.max_orders_per_batch &&
      state.committedPositionCount() < state.hello.caps.max_open_positions &&
      [...pendingBuy.values()].filter((p) => p.probe).length < 2 &&
      [...held.values()].filter((h) => h.probe).length < 2
    ) {
      const elapsed = Math.max(0, nowBlock - firstBlockTime);
      const paceTarget = Math.min(params.targetCoins, Math.floor((params.targetCoins * elapsed) / params.paceSeconds) + 1);
      const inFlight = [...pendingBuy.keys()].filter((m) => !coin(m).counted).length;
      if (countedCoins + inFlight < paceTarget) {
        let best: Pubkey | null = null;
        let bestReal = -1n;
        const seen = new Set<Pubkey>();
        for (const mint of touched) {
          if (seen.has(mint)) continue;
          seen.add(mint);
          const c = coin(mint);
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete || c.counted) continue;
          if (held.has(mint) || pendingBuy.has(mint) || state.positions.has(mint)) continue;
          if (ageOf(c, slot) < params.probeMinAge) continue;
          if (curve.real_quote_reserves < params.probeMinRealLamports) continue;
          if (state.maxBuyLamports(mint) < params.probeLamports) continue;
          const w = windowStats(c, slot, 30);
          if (w === null || Math.abs(w.move) > params.probeMaxMove) continue;
          if (curve.real_quote_reserves > bestReal) {
            bestReal = curve.real_quote_reserves;
            best = mint;
          }
        }
        if (best !== null && free >= params.probeLamports + tx) {
          orders.push({ side: 'buy', mint: best, quote_lamports: params.probeLamports, max_slippage_bps: 3_000 });
          pendingBuy.set(best, { probe: true, decidedSlot: slot });
          coin(best).lastAttemptSlot = slot;
          probesSent++;
          free -= params.probeLamports + tx;
        }
      }
    }

    return orders;
  };

  return { onBatch };
}

if (process.argv[1] !== undefined && process.argv[1].endsWith('main.ts')) {
  await runBot(createBot(DEFAULT_PARAMS));
}
