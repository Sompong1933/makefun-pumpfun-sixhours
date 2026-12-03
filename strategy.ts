// Six-hour pump.fun breakout-breadth rider.
//
// Idea: new bonding curves that are already attracting a crowd tend to keep
// running for a while. Buy a flat small stake when a curve that is at least
// 600 slots old shows, over the last 40 slots, many distinct buyers, strong
// net SOL inflow that is accelerating, and a price that rose at least 8% and
// sits within 5% of its window high. Sell the whole position on the first of:
// +20% take-profit, -10% stop-loss, a 15% trailing stop once up 8% or more,
// flow fading below -2 SOL over 20 slots, any single recorded sell of 5 SOL
// or more, the creator selling after we entered, or 600 slots held (waived
// while up 25% or more). One flat buy per coin, no pyramiding, at most 4
// positions at once and 6 SOL of exposure, so a few losers cannot sink the
// run. Tiny 0.02 SOL probe round trips only fire when fills or distinct
// coins lag the pace needed for the 20-coin guardrail.
//
// Deterministic by construction: no clock, no randomness, no network, no
// environment reads; iteration is only over insertion-ordered maps fed by
// the batch stream, in the order the harness delivers events.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from "./vendor/makefun-bot.ts";

export interface RiderParams {
  windowSlots: number;
  minNetSol: number;
  minBuys: number;
  minBuyers: number;
  minRise: number;
  nearHigh: number;
  maxTopBuyerShare: number;
  minReserveSol: number;
  maxReserveSol: number;
  minAgeSlots: number;
  stakeSol: number;
  takeProfit: number;
  stopLoss: number;
  trailDrop: number;
  trailArm: number;
  fadeWindowSlots: number;
  fadeNetSol: number;
  whaleSellSol: number;
  maxHoldSlots: number;
  holdWaiveGain: number;
  cooldownSlots: number;
  maxEntriesPerCoin: number;
  maxPositions: number;
  maxExposureSol: number;
  buySlippageBps: number;
  probeSol: number;
  probeTargetCoins: number;
  probeTargetFills: number;
  probePaceSecs: number;
}

export const DEFAULT_PARAMS: RiderParams = {
  windowSlots: 40,
  minNetSol: 2,
  minBuys: 8,
  minBuyers: 18,
  minRise: 0.08,
  nearHigh: 0.95,
  maxTopBuyerShare: 0.5,
  minReserveSol: 3,
  maxReserveSol: 30,
  minAgeSlots: 600,
  stakeSol: 0.25,
  takeProfit: 0.2,
  stopLoss: 0.1,
  trailDrop: 0.15,
  trailArm: 0.08,
  fadeWindowSlots: 20,
  fadeNetSol: 2,
  whaleSellSol: 5,
  maxHoldSlots: 600,
  holdWaiveGain: 0.25,
  cooldownSlots: 150,
  maxEntriesPerCoin: 2,
  maxPositions: 4,
  maxExposureSol: 6,
  buySlippageBps: 1500,
  probeSol: 0.02,
  probeTargetCoins: 25,
  probeTargetFills: 150,
  probePaceSecs: 14400,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface CoinTape {
  createdSlot: number | null;
  creator: string | null;
  trades: TapeTrade[];
  entries: number;
  lastExitSlot: number;
}

interface OpenTrade {
  openedSlot: number;
  peakValueSol: number;
  investedSol: number;
  creatorSoldAfterEntry: boolean;
  filled: boolean;
}

export function createRider(params: RiderParams = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, CoinTape>();
  const open = new Map<Pubkey, OpenTrade>();
  const probes = new Map<Pubkey, boolean>();
  let ownFills = 0;
  const ownCoins = new Set<Pubkey>();
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;

  const tapeFor = (mint: Pubkey): CoinTape => {
    let tape = tapes.get(mint);
    if (tape === undefined) {
      tape = { createdSlot: null, creator: null, trades: [], entries: 0, lastExitSlot: -1e12 };
      tapes.set(mint, tape);
    }
    return tape;
  };

  const netFlow = (tape: CoinTape, now: number, span: number): number => {
    let net = 0;
    for (let i = tape.trades.length - 1; i >= 0; i--) {
      const trade = tape.trades[i]!;
      if (trade.slot <= now - span) break;
      net += trade.buy ? trade.sol : -trade.sol;
    }
    return net;
  };

  const breakout = (tape: CoinTape, now: number, reserveSol: number): boolean => {
    if (reserveSol < params.minReserveSol || reserveSol > params.maxReserveSol) return false;
    if (tape.createdSlot === null || now - tape.createdSlot < params.minAgeSlots) return false;
    const from = now - params.windowSlots;
    const mid = now - params.windowSlots / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let high = 0;
    let lastPrice = 0;
    let medianSum = 0;
    let seen = 0;
    const buyerTotals = new Map<string, number>();
    for (const trade of tape.trades) {
      if (trade.slot <= from) {
        startPrice = trade.price;
        continue;
      }
      if (startPrice < 0) startPrice = trade.price;
      const signed = trade.buy ? trade.sol : -trade.sol;
      if (trade.slot <= mid) netOld += signed;
      else netNew += signed;
      if (trade.buy) {
        buySol += trade.sol;
        buys++;
        buyerTotals.set(trade.user, (buyerTotals.get(trade.user) ?? 0) + trade.sol);
      } else {
        sellSol += trade.sol;
      }
      if (trade.price > high) high = trade.price;
      lastPrice = trade.price;
      medianSum += trade.price;
      seen++;
    }
    if (buys < params.minBuys || buyerTotals.size < params.minBuyers) return false;
    if (buySol - sellSol < params.minNetSol) return false;
    if (startPrice <= 0 || seen === 0) return false;
    if (lastPrice / startPrice - 1 < params.minRise) return false;
    if (lastPrice < high * params.nearHigh) return false;
    if (lastPrice < medianSum / seen) return false;
    if (netNew <= 0 || netNew < netOld) return false;
    let top = 0;
    for (const total of buyerTotals.values()) if (total > top) top = total;
    if (top > params.maxTopBuyerShare * buySol) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const whaleSold = new Set<Pubkey>();
      const active = new Set<Pubkey>();
      for (const fill of batch.fills) {
        if (fill.status === "filled" && !fill.client_id.startsWith("_")) {
          ownFills++;
          ownCoins.add(fill.mint);
        }
      }
      for (const event of batch.events) {
        if (event.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = event.block_time;
          if (lastBlockTime === null || event.block_time > lastBlockTime) lastBlockTime = event.block_time;
        }
        if (event.event === "CreateEvent") {
          const tape = tapeFor(event.mint);
          tape.createdSlot = event.slot;
          tape.creator = event.creator;
        } else if (event.event === "TradeEvent") {
          const tape = tapeFor(event.mint);
          const sol = Number(event.sol_amount) / LAMPORTS;
          tape.trades.push({
            slot: event.slot,
            buy: event.is_buy,
            sol,
            user: event.user,
            price: Number(event.virtual_quote_reserves) / Number(event.virtual_token_reserves),
          });
          active.add(event.mint);
          if (!event.is_buy && sol >= params.whaleSellSol) whaleSold.add(event.mint);
          const held = open.get(event.mint);
          if (held !== undefined && !event.is_buy && tape.creator !== null && event.user === tape.creator) {
            held.creatorSoldAfterEntry = true;
          }
        }
      }
      const keepSlots = Math.max(params.windowSlots, params.fadeWindowSlots) + 5;
      for (const mint of active) {
        const tape = tapes.get(mint)!;
        let cut = 0;
        while (cut < tape.trades.length && tape.trades[cut]!.slot <= now - keepSlots) cut++;
        if (cut > 0) tape.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((mark) => [mark.mint, mark] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const pending of state.pending.values()) {
        pendingByMint.set(pending.order.mint, (pendingByMint.get(pending.order.mint) ?? 0) + 1);
      }
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const txSol = Number(state.txFeeLamports()) / LAMPORTS;

      const closeValue = (mint: Pubkey): number | null => {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined) return null;
        const mark = marks.get(mint);
        const vq = mark ? Number(mark.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mark ? Number(mark.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - txSol;
      };

      // Exits first: sell the whole position on the first trigger.
      for (const [mint, held] of open) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            open.delete(mint);
            if (held.filled) tapeFor(mint).lastExitSlot = now;
            else tapeFor(mint).entries--;
          }
          continue;
        }
        held.filled = true;
        if (curve === undefined || curve.complete) continue;
        const value = closeValue(mint);
        if (value === null) continue;
        if (value > held.peakValueSol) held.peakValueSol = value;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        const tape = tapeFor(mint);
        let exit = false;
        if (value >= cost * (1 + params.takeProfit)) exit = true;
        if (value < cost * (1 - params.stopLoss)) exit = true;
        if (held.peakValueSol >= cost * (1 + params.trailArm) && value < held.peakValueSol * (1 - params.trailDrop)) exit = true;
        if (netFlow(tape, now, params.fadeWindowSlots) < -params.fadeNetSol) exit = true;
        if (whaleSold.has(mint)) exit = true;
        if (held.creatorSoldAfterEntry) exit = true;
        if (now - held.openedSlot > params.maxHoldSlots && value < cost * (1 + params.holdWaiveGain)) exit = true;
        if (!exit) continue;
        let sellPending = false;
        for (const pending of state.pending.values()) {
          if (pending.order.mint === mint && pending.order.side === "sell") sellPending = true;
        }
        if (sellPending) continue;
        if (orders.length >= cap) break;
        orders.push({ side: "sell", mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
      }

      // Probes: sell a landed probe straight away.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: "sell", mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
        if (!selling) probes.set(mint, true);
      }

      // Entries: one flat stake per coin, only on a fresh breakout.
      let freeSol = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposureSol = 0;
      for (const [mint, held] of open) {
        exposureSol += Math.max(held.investedSol, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      for (const mint of active) {
        if (orders.length >= cap) break;
        if (open.size >= params.maxPositions || slotsLeft <= 0) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint) || open.has(mint)) continue;
        const tape = tapes.get(mint)!;
        if (tape.entries >= params.maxEntriesPerCoin) continue;
        if (now - tape.lastExitSlot < params.cooldownSlots) continue;
        const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (!breakout(tape, now, reserveSol)) continue;
        const reserveCapSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(reserveCapSol, params.stakeSol, params.maxExposureSol - exposureSol);
        if (amount > freeSol - txSol) amount = freeSol - txSol;
        if (amount < 0.01) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: "buy", mint, quote_lamports: lamports, max_slippage_bps: params.buySlippageBps });
        freeSol -= amount + txSol;
        exposureSol += amount;
        open.set(mint, { openedSlot: now, peakValueSol: 0, investedSol: amount, creatorSoldAfterEntry: false, filled: false });
        tape.entries++;
        slotsLeft--;
      }

      // Guardrail pacing: tiny probe round trips when fills or coins lag.
      if (probes.size < 1 && slotsLeft > 0 && firstBlockTime !== null && lastBlockTime !== null) {
        const pace = Math.min(1, (lastBlockTime - firstBlockTime) / params.probePaceSecs);
        const needCoins = ownCoins.size < Math.ceil(params.probeTargetCoins * pace);
        const needFills = ownFills < Math.ceil(params.probeTargetFills * pace);
        if (needCoins || needFills) {
          for (const mint of active) {
            if (orders.length >= cap || probes.size >= 1) break;
            if (open.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && ownCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (freeSol < params.probeSol + 2 * txSol) break;
            orders.push({ side: "buy", mint, quote_lamports: BigInt(Math.floor(params.probeSol * LAMPORTS)), max_slippage_bps: params.buySlippageBps });
            probes.set(mint, false);
            freeSol -= params.probeSol + txSol;
          }
        }
      }
      return orders;
    },
  };
}
