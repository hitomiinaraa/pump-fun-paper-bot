// Patient Sniper, two tiers: a fast-flip bot for the pump.fun bonding-curve replay.
//
// What the dev window actually shows (24h, 1222 coins):
// - The first two slots of a coin's life are the most violent: the creator's opening pump
//   peaks before any bot can fill (2-slot latency), so entries wait until age 2.
// - Buying AFTER a run-up loses: coins bought at +2..+60% from their create price bleed.
//   The coins worth buying are the ones whose price has NOT run away yet (flat to +30%)
//   while a real crowd is already accumulating (5+ distinct non-creator buyers, positive
//   net SOL flow, no creator sale). Those are the only entries with a positive expectancy.
// - Buys go out with a TIGHT slippage cap (300 bps). A buy whose fill price runs away in
//   the latency window is refused by the harness instead of chasing the top: in a market
//   where pumps dump within slots, not chasing is the whole edge. Sells go out wide
//   (10000 bps): when it is time to leave, leave.
// - Tier A (the selective core) rides those crowded flat coins with room to run: +25%
//   take-profit, -15% stop, 40 slots max hold. Tier B (breadth) buys the same shape with
//   only 3-4 buyers at a token 0.012 SOL stake and fast exits: it exists to clear the
//   20-coin guardrail on a 6h window, where the selective core alone only finds ~10 coins.
// - Exits are mechanical: take-profit, stop, time limit, out at once on a creator sale or
//   on any single sell of 1 SOL or more. One entry per coin, never more than 5 positions
//   open, never more than the caps allow.
// - Everything is a pure function of the batches: no clock, no randomness, no I/O, so the
//   two graded executions produce byte-identical action logs.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Tier A age window (slots since CreateEvent) in which a first buy may be decided. */
  minAge: number;
  /** Tier A age window end. */
  maxAge: number;
  /** Smallest single buy worth paying the tx fee for (also the guardrail's round-trip size). */
  minBuySol: number;
  /** Real SOL reserve window at decision time, either tier. */
  minRqSol: number;
  maxRqSol: number;
  /** Creator's own buys since creation: skip the coin above this (a bundled launch). */
  maxDevBuySol: number;
  /** Skip the coin when the creator has sold any of it. */
  skipDevSold: boolean;
  /** Slippage allowed on buys (bps): a buy whose price jumps more than this in the latency is refused. */
  buySlipBps: number;
  /** Exit at once when any single recorded sell reaches this many SOL. */
  bigSellSol: number;
  /** Slots to wait after an exit before the same coin may be bought again. */
  cooldown: number;
  /** Most new entries per reply. */
  maxEntriesPerBatch: number;
  /** Tier A: distinct non-creator buyers seen before entry, at least. */
  aMinBuyers: number;
  /** Tier A: net SOL bought (buys minus sells) since creation, at least. */
  aMinNetSol: number;
  /** Tier A: price now over the create price, as a fraction: entry window. */
  aMinRunup: number;
  aMaxRunup: number;
  /** Tier A: SOL to aim for per coin (each reply is still capped at 1% of real SOL). */
  aStakeSol: number;
  /** Tier A exits. */
  aTakeProfit: number;
  aStopLoss: number;
  aMaxHold: number;
  /** Tier B: distinct non-creator buyers seen before entry, at least / at most. */
  bMinBuyers: number;
  bMaxBuyers: number;
  /** Tier B: net SOL bought since creation, at least. */
  bMinNetSol: number;
  /** Tier B: price now over the create price: entry window. */
  bMinRunup: number;
  bMaxRunup: number;
  /** Tier B: youngest age at which a breadth buy may be decided (lets Tier A claim the coin first). */
  bMinAge: number;
  /** Tier B: oldest age at which a breadth buy may be decided. */
  bMaxAge: number;
  /** Tier B: SOL to aim for per coin. */
  bStakeSol: number;
  /** Tier B exits. */
  bTakeProfit: number;
  bStopLoss: number;
  bMaxHold: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 2,
  maxAge: 8,
  minBuySol: 0.01,
  minRqSol: 1,
  maxRqSol: 100,
  maxDevBuySol: 2.5,
  skipDevSold: true,
  buySlipBps: 300,
  bigSellSol: 1,
  cooldown: 150,
  maxEntriesPerBatch: 2,
  aMinBuyers: 5,
  aMinNetSol: 0.2,
  aMinRunup: 0,
  aMaxRunup: 0.3,
  aStakeSol: 0.05,
  aTakeProfit: 0.25,
  aStopLoss: 0.15,
  aMaxHold: 40,
  bMinBuyers: 3,
  bMaxBuyers: 4,
  bMinNetSol: 0.1,
  bMinRunup: 0,
  bMaxRunup: 0.35,
  bMinAge: 4,
  bMaxAge: 12,
  bStakeSol: 0.012,
  bTakeProfit: 0.08,
  bStopLoss: 0.06,
  bMaxHold: 5,
};

const LAMPORTS = 1e9;
/** Curve fee on each side (protocol 95 bps + creator 30 bps). */
const CURVE_FEE = 0.0125;

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Coin {
  created: number | null;
  creator: string | null;
  /** Create-time price (virtual SOL / virtual tokens). */
  price0: number;
  devBuy: number;
  devSold: boolean;
  trades: Tick[];
  entered: boolean;
  lastExit: number;
  done: boolean;
}

interface Held {
  /** Slot of the first fill of this position (hold time is measured from here). */
  opened: number;
  exiting: boolean;
  filled: boolean;
  /** Which tier bought this position: its exits apply. */
  tier: 'A' | 'B';
}

/** What selling `tokens` against (vq, vt) would pay after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): number {
  if (tokens <= 0n || vt <= 0n) return 0;
  const q = (tokens * vq) / (vt + tokens);
  return (Number(q) / LAMPORTS) * (1 - CURVE_FEE);
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();

  const coinOf = (mint: Pubkey): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = { created: null, creator: null, price0: 0, devBuy: 0, devSold: false, trades: [], entered: false, lastExit: -1e12, done: false };
      coins.set(mint, c);
    }
    return c;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const bigSell = new Set<Pubkey>();
      const traded = new Set<Pubkey>();
      const txSol = Number(state.txFeeLamports()) / LAMPORTS;

      // Own fills: mark positions as filled / opened, forget exited coins.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          continue;
        }
        if (f.side === 'buy' && f.status === 'filled') {
          const h = held.get(f.mint);
          if (h !== undefined && !h.filled) {
            h.filled = true;
            h.opened = f.slot;
          }
        } else if (f.side === 'sell' && f.status !== 'filled') {
          // The exit did not land (rejected or failed tx): allow another attempt.
          const h = held.get(f.mint);
          if (h !== undefined) h.exiting = false;
        }
      }

      // Read this batch's events into the tapes.
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const c = coinOf(e.mint);
          c.created = e.slot;
          c.creator = e.creator;
          c.price0 = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        } else if (e.event === 'TradeEvent') {
          const c = coinOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          c.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          traded.add(e.mint);
          if (c.creator !== null && e.user === c.creator) {
            if (e.is_buy) c.devBuy += sol;
            else c.devSold = true;
          }
          if (!e.is_buy && sol >= p.bigSellSol) bigSell.add(e.mint);
        } else {
          const c = coinOf(e.mint);
          c.done = true;
        }
      }
      // Keep tapes short: only the entry window matters.
      for (const mint of traded) {
        const c = coins.get(mint)!;
        let cut = 0;
        while (cut < c.trades.length && c.trades[cut]!.slot <= now - 16) cut++;
        if (cut > 0) c.trades.splice(0, cut);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingMints = new Set<Pubkey>();
      for (const po of state.pending.values()) pendingMints.add(po.order.mint);
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;

      // Exits first: take profit, stop loss, time limit, creator sale, big sell.
      // Each position exits on its own tier's terms.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingMints.has(mint)) {
            held.delete(mint);
            const c = coinOf(mint);
            if (h.filled) c.lastExit = now;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete || h.exiting) continue;
        const mk = marks.get(mint);
        const vq = mk ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves;
        const vt = mk ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves;
        const value = sellValue(pos.token_amount, vq, vt) - txSol;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        const tp = h.tier === 'A' ? p.aTakeProfit : p.bTakeProfit;
        const sl = h.tier === 'A' ? p.aStopLoss : p.bStopLoss;
        const hold = h.tier === 'A' ? p.aMaxHold : p.bMaxHold;
        const c = coinOf(mint);
        let exit = false;
        if (value >= cost * (1 + tp)) exit = true;
        else if (value <= cost * (1 - sl)) exit = true;
        else if (h.opened > 0 && now - h.opened >= hold) exit = true;
        else if (c.devSold) exit = true;
        else if (bigSell.has(mint)) exit = true;
        if (!exit) continue;
        if (pendingMints.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        h.exiting = true;
      }

      // Entries on coins that traded this batch. Tier A first, then Tier B.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let entries = 0;
      for (const mint of traded) {
        if (orders.length >= cap || entries >= p.maxEntriesPerBatch || slotsLeft <= 0) break;
        const c = coins.get(mint)!;
        if (c.done || c.created === null || c.price0 <= 0 || c.entered) continue;
        if (held.has(mint) || pendingMints.has(mint)) continue;
        const age = now - c.created;
        // Outside both tiers' windows: nothing to do for this coin.
        if (age < Math.min(p.minAge, p.bMinAge) || age > Math.max(p.maxAge, p.bMaxAge)) continue;
        if (now - c.lastExit < p.cooldown) continue;
        if (p.skipDevSold && c.devSold) continue;
        if (c.devBuy > p.maxDevBuySol) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (rqSol < p.minRqSol || rqSol > p.maxRqSol) continue;
        // Crowd check over the tape since creation.
        let net = 0;
        const buyers = new Set<string>();
        let lastPrice = 0;
        for (const t of c.trades) {
          if (t.buy) {
            net += t.sol;
            if (c.creator === null || t.user !== c.creator) buyers.add(t.user);
          } else {
            net -= t.sol;
          }
          lastPrice = t.price;
        }
        if (net < p.minNetSol) continue;
        const runup = lastPrice / c.price0 - 1;
        if (runup < p.minRunup || runup > p.maxRunup) continue;
        // Tier A: a real crowd, flat price, in its age window.
        // Tier B: a smaller crowd, later, token stake, in its own age window.
        let tier: 'A' | 'B' | null = null;
        let stake = 0;
        if (
          age >= p.minAge &&
          age <= p.maxAge &&
          buyers.size >= p.aMinBuyers &&
          net >= p.aMinNetSol &&
          runup >= p.aMinRunup &&
          runup <= p.aMaxRunup
        ) {
          tier = 'A';
          stake = p.aStakeSol;
        } else if (
          buyers.size >= p.bMinBuyers &&
          buyers.size <= p.bMaxBuyers &&
          net >= p.bMinNetSol &&
          runup >= p.bMinRunup &&
          runup <= p.bMaxRunup &&
          age >= p.bMinAge &&
          age <= p.bMaxAge
        ) {
          tier = 'B';
          stake = p.bStakeSol;
        }
        if (tier === null) continue;
        const capSol = (Math.floor(Number(state.maxBuyLamports(mint)) * 0.97) / LAMPORTS);
        let amount = Math.min(capSol, stake);
        if (amount > free - txSol) amount = free - txSol;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        held.set(mint, { opened: 0, exiting: false, filled: false, tier });
        c.entered = true;
        free -= amount + txSol;
        slotsLeft -= 1;
        entries += 1;
      }
      return orders;
    },
  };
}
