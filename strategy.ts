// Selective launch rider for agent-fun/replay/v2 (pump.fun bonding curves).
//
// The dev window teaches one blunt lesson: nearly every fresh launch fades,
// but the handful that run, run hard — and a single 0.1 SOL ticket is too
// small to catch them. So this bot is picky about *which* launch it touches
// and stubborn about *staying* with the ones that hold up:
//
//  1. First ticket. A launch is only bought in its first three slots
//     (ages 0-2) when the opening tape is clean: the curve already holds
//     3-30 SOL of real reserve, the creator's own buy in the create slot is
//     at most 1 SOL, the creator has not sold, at most two outside wallets
//     bought before entry, and at least two different outside buyers showed
//     up in the last ten slots. One 0.1 SOL ticket, at most five coins open.
//  2. Scale-in while it holds up. As long as the position is open, the
//     creator has not sold, the recent net flow is not negative, and the
//     price has not fallen more than 10% below the last ticket's decision
//     price, the bot adds another 0.1 SOL ticket — at most twenty adds, at
//     least one slot apart. Each ticket is still capped at 1% of the real
//     reserve, so a runner is built up ticket by ticket instead of in one
//     oversized order the curve would reject. A coin that keeps fading
//     never earns a second ticket.
//  3. Exits. Bank at +25% over cost, cut at -20% under cost, never hold past
//     60 slots, and leave at once if the creator sells while the bot holds.
//
// Guardrail pacing: the run must round-trip at least 20 coins. If the count
// of coins already traded falls behind the pace for 25 coins over the six
// hour window (or fills fall far behind the 240-fill pace while coins are
// still short), the bot opens one tiny probe round-trip — 0.01 SOL into the
// most liquid curve it has not tried yet — and sells it the moment the buy
// fill lands. Probes are cheap insurance, not a profit source.
//
// A pure function of the batches it is fed: no clock, no randomness, no I/O,
// no environment. Every decision below reads only the hello, the batch and
// the orders already sent.

import { BPS, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

/** Tunable knobs. All money values are lamports. */
export interface Settings {
  /** Lamports aimed at for the first ticket on a coin. */
  firstTicketLamports: number;
  /** Lamports per scale-in ticket. */
  scaleInLamports: number;
  /** Scale-in tickets allowed after the first one. */
  maxScaleIns: number;
  /** Slots that must pass between two tickets on the same coin. */
  scaleInGapSlots: number;
  /** Lowest price of a scale-in, as bps of the last ticket's decision price. */
  scaleInFloorBps: number;
  /** Smallest single buy worth paying a transaction fee for. */
  minBuyLamports: number;
  /** Real SOL reserve a launch must hold at decision time, as a band. */
  minReserveLamports: number;
  maxReserveLamports: number;
  /** Creator buys in the create slot, at most. */
  maxCreatorBuyLamports: number;
  /** Distinct non-creator buyers seen before entry, at most. */
  maxEarlyBuyers: number;
  /** Distinct non-creator buyers in the recent-flow window, at least. */
  minRecentBuyers: number;
  /** Slots of recent flow to look at. */
  flowWindowSlots: number;
  /** Oldest age (slots since create) at which a first ticket may be decided. */
  maxEntryAgeSlots: number;
  /** Take profit / stop loss, in bps of the position's cost. */
  takeProfitBps: number;
  stopLossBps: number;
  /** Longest hold, in slots. */
  maxHoldSlots: number;
  /** Slippage allowed on buys, in bps. */
  buySlippageBps: number;
  /** Size of one probe round-trip. */
  probeLamports: number;
  /** A probe needs a curve at least this liquid (real SOL). */
  probeMinReserveLamports: number;
  /** Pace targets over the window: coins and fills. */
  coinTarget: number;
  fillTarget: number;
  /** Length of the replay window, in seconds of block time. */
  windowSeconds: number;
  /** Most probe round-trips the run will ever open. */
  maxProbes: number;
}

export const SETTINGS: Settings = {
  firstTicketLamports: 100_000_000,
  scaleInLamports: 100_000_000,
  maxScaleIns: 20,
  scaleInGapSlots: 1,
  scaleInFloorBps: 9000,
  minBuyLamports: 5_000_000,
  minReserveLamports: 3_000_000_000,
  maxReserveLamports: 30_000_000_000,
  maxCreatorBuyLamports: 1_000_000_000,
  maxEarlyBuyers: 2,
  minRecentBuyers: 2,
  flowWindowSlots: 10,
  maxEntryAgeSlots: 2,
  takeProfitBps: 2500,
  stopLossBps: 2000,
  maxHoldSlots: 60,
  buySlippageBps: 10_000,
  probeLamports: 10_000_000,
  probeMinReserveLamports: 1_500_000_000,
  coinTarget: 25,
  fillTarget: 240,
  windowSeconds: 21_600,
  maxProbes: 40,
};

const CURVE_FEE_BPS = 125n;

interface Tick {
  slot: number;
  buy: boolean;
  sol: bigint;
  who: Pubkey;
}

/** Everything remembered about one launch, from its CreateEvent on. */
interface CoinCard {
  mint: Pubkey;
  bornSlot: number;
  maker: Pubkey;
  makerBuy: bigint;
  makerDumped: boolean;
  earlyBuyers: Set<Pubkey>;
  tape: Tick[];
  ticketsSent: number;
  scaleInsSent: number;
  /** Decision price (vq/vt) of the most recent ticket sent. */
  lastTicketVq: bigint;
  lastTicketVt: bigint;
  lastTicketSlot: number;
  /** Never touch it again (exited, filtered out for good, or completed). */
  done: boolean;
  closed: boolean;
}

/** Bookkeeping for one open position. */
interface Seat {
  openedSlot: number;
  feesPaid: bigint;
  probe: boolean;
  probeFilled: boolean;
  dumpedAtOpen: boolean;
}

/** What selling `tokens` against virtual reserves (vq, vt) pays after curve fees. */
function quoteOut(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  const fee = (gross * CURVE_FEE_BPS + BPS - 1n) / BPS;
  return gross - fee;
}

export interface Trader {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

export function buildTrader(s: Settings = SETTINGS): Trader {
  const cards = new Map<Pubkey, CoinCard>();
  const seats = new Map<Pubkey, Seat>();
  const probed = new Set<Pubkey>();
  const tradedCoins = new Set<Pubkey>();
  const firstTicket = BigInt(s.firstTicketLamports);
  const scaleInTicket = BigInt(s.scaleInLamports);
  const minBuy = BigInt(s.minBuyLamports);
  const probeSize = BigInt(s.probeLamports);
  let windowStart: number | null = null;
  let clockNow = 0;
  let fillsDone = 0;
  let probesSent = 0;

  function noteEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        cards.set(e.mint, {
          mint: e.mint,
          bornSlot: e.slot,
          maker: e.creator,
          makerBuy: 0n,
          makerDumped: false,
          earlyBuyers: new Set(),
          tape: [],
          ticketsSent: 0,
          scaleInsSent: 0,
          lastTicketVq: 0n,
          lastTicketVt: 1n,
          lastTicketSlot: 0,
          done: false,
          closed: false,
        });
      } else if (e.event === 'TradeEvent') {
        const card = cards.get(e.mint);
        if (card === undefined) continue;
        const sol = BigInt(e.sol_amount);
        card.tape.push({ slot: e.slot, buy: e.is_buy, sol, who: e.user });
        const isMaker = e.user === card.maker;
        if (e.is_buy) {
          if (isMaker && e.slot === card.bornSlot) card.makerBuy += sol;
          else if (!isMaker) card.earlyBuyers.add(e.user);
        } else if (isMaker) {
          card.makerDumped = true;
        }
      } else {
        const card = cards.get(e.mint);
        if (card !== undefined) card.closed = true;
      }
    }
    for (const e of batch.events) {
      if (e.block_time === null) continue;
      if (windowStart === null) windowStart = e.block_time;
      if (e.block_time > clockNow) clockNow = e.block_time;
    }
  }

  /** Distinct outside buyers and net flow over the last `flowWindowSlots` slots. */
  function recentFlow(card: CoinCard, slot: number): { buyers: number; net: bigint } {
    const from = slot - s.flowWindowSlots;
    let cut = 0;
    while (cut < card.tape.length && card.tape[cut]!.slot <= from) cut++;
    if (cut > 0) card.tape.splice(0, cut);
    let net = 0n;
    const buyers = new Set<Pubkey>();
    for (const tick of card.tape) {
      if (tick.buy) {
        net += tick.sol;
        if (tick.who !== card.maker) buyers.add(tick.who);
      } else {
        net -= tick.sol;
      }
    }
    return { buyers: buyers.size, net };
  }

  function hasPending(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === side) return true;
    }
    return false;
  }

  function absorbFills(state: BotState, batch: Batch): void {
    for (const f of batch.fills) {
      if (f.client_id.startsWith('_')) {
        seats.delete(f.mint);
        continue;
      }
      if (f.status === 'filled') fillsDone += 1;
      const seat = seats.get(f.mint);
      if (seat !== undefined && f.status !== 'rejected') seat.feesPaid += BigInt(f.tx_fee_lamports);
      if (f.side === 'buy' && f.status === 'filled') {
        tradedCoins.add(f.mint);
        if (seat === undefined) {
          const card = cards.get(f.mint);
          seats.set(f.mint, {
            openedSlot: f.slot,
            feesPaid: BigInt(f.tx_fee_lamports),
            probe: probed.has(f.mint),
            probeFilled: probed.has(f.mint),
            dumpedAtOpen: card?.makerDumped ?? false,
          });
        } else if (seat.probe) {
          seat.probeFilled = true;
        }
      }
      // A failed probe buy leaves no tokens behind, and the mint stays in
      // `probed`, so it is never retried.
      if (f.side === 'sell' && f.status === 'filled') seats.delete(f.mint);
    }
    for (const mint of [...seats.keys()]) {
      if (!state.positions.has(mint) && !hasPending(state, mint, 'buy')) seats.delete(mint);
    }
  }

  /** True when the traded-coin count (or the fill count) lags its pace. */
  function behindPace(): boolean {
    if (windowStart === null) return false;
    const elapsed = Math.max(0, Math.min(s.windowSeconds, clockNow - windowStart));
    const coinsDue = (s.coinTarget * elapsed) / s.windowSeconds;
    if (tradedCoins.size < coinsDue) return true;
    const fillsDue = (s.fillTarget * elapsed) / s.windowSeconds;
    return tradedCoins.size < s.coinTarget && fillsDone + 10 < fillsDue;
  }

  /** The most liquid untouched curve, for one probe round-trip. */
  function probePick(state: BotState): Pubkey | null {
    let best: Pubkey | null = null;
    let bestReserve = 0n;
    for (const card of cards.values()) {
      if (card.closed || probed.has(card.mint)) continue;
      if (state.positions.has(card.mint) || hasPending(state, card.mint, 'buy')) continue;
      const curve = state.curves.get(card.mint);
      if (curve === undefined || curve.complete) continue;
      const reserve = curve.real_quote_reserves;
      if (reserve < BigInt(s.probeMinReserveLamports)) continue;
      if (reserve > bestReserve) {
        bestReserve = reserve;
        best = card.mint;
      }
    }
    return best;
  }

  /** Why a seat must be closed now, or null to keep holding. */
  function exitReason(
    state: BotState,
    mint: Pubkey,
    seat: Seat,
    value: bigint,
    basis: bigint,
  ): string | null {
    if (seat.probe && seat.probeFilled) return 'probe';
    if (basis > 0n) {
      if (value * BPS >= basis * (BPS + BigInt(s.takeProfitBps))) return 'take-profit';
      if (value * BPS <= basis * (BPS - BigInt(s.stopLossBps))) return 'stop-loss';
    }
    if (state.slot - seat.openedSlot >= s.maxHoldSlots) return 'max-hold';
    const card = cards.get(mint);
    if (card !== undefined && card.makerDumped && !seat.dumpedAtOpen) return 'creator-sold';
    return null;
  }

  return {
    onBatch(state, batch) {
      noteEvents(batch);
      absorbFills(state, batch);
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const txFee = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) {
        marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
      }

      // Exits first: probe round-trips close the moment their buy lands,
      // the rest leave on take-profit, stop-loss, max hold, or a creator sale.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (hasPending(state, mint, 'sell')) continue;
        const card = cards.get(mint);
        let seat = seats.get(mint);
        if (seat === undefined) {
          seat = {
            openedSlot: state.slot,
            feesPaid: txFee,
            probe: probed.has(mint),
            probeFilled: false,
            dumpedAtOpen: card?.makerDumped ?? false,
          };
          seats.set(mint, seat);
        }
        let reserves = marks.get(mint);
        if (reserves === undefined) {
          const curve = state.curves.get(mint);
          if (curve === undefined) continue;
          reserves = { vq: curve.virtual_quote_reserves, vt: curve.virtual_token_reserves };
        }
        const value = quoteOut(pos.token_amount, reserves.vq, reserves.vt) - txFee;
        const basis = pos.cost_lamports + seat.feesPaid;
        if (exitReason(state, mint, seat, value, basis) === null) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (card !== undefined) card.done = true;
      }

      // Entries and scale-ins: one first ticket per clean launch, then more
      // tickets on the same coin only while it keeps holding up.
      let free = state.freeCashLamports() - txFee * BigInt(orders.length);
      let committed = state.committedPositionCount();
      for (const card of cards.values()) {
        if (orders.length >= cap) break;
        if (card.done || card.closed) continue;
        const age = state.slot - card.bornSlot;
        const scaling = card.ticketsSent > 0;
        if (!scaling && age > s.maxEntryAgeSlots) {
          card.done = true;
          continue;
        }
        if (age < 0) continue;
        if (scaling) {
          if (card.scaleInsSent >= s.maxScaleIns) continue;
          if (!state.positions.has(card.mint) || hasPending(state, card.mint, 'buy')) continue;
        } else if (committed >= state.hello.caps.max_open_positions) {
          continue;
        }
        const curve = state.curves.get(card.mint);
        if (curve === undefined || curve.complete) continue;
        if (card.makerDumped) {
          if (!scaling) card.done = true;
          continue;
        }
        const vq = curve.virtual_quote_reserves;
        const vt = curve.virtual_token_reserves;
        if (scaling) {
          // One more ticket once the launch has shown it is not an instant
          // dump: price still within 10% below the last ticket, a slot has
          // passed, and the recent flow is not net selling.
          if (state.slot - card.lastTicketSlot < s.scaleInGapSlots) continue;
          if (vq * card.lastTicketVt * BPS < card.lastTicketVq * vt * BigInt(s.scaleInFloorBps)) continue;
          if (recentFlow(card, state.slot).net < 0n) continue;
          const sizeCap = state.maxBuyLamports(card.mint);
          const amount = scaleInTicket < sizeCap ? scaleInTicket : sizeCap;
          if (amount < minBuy || free < amount + txFee * 6n) continue;
          orders.push({ side: 'buy', mint: card.mint, quote_lamports: amount, max_slippage_bps: s.buySlippageBps });
          free -= amount + txFee;
          card.ticketsSent += 1;
          card.scaleInsSent += 1;
          card.lastTicketVq = vq;
          card.lastTicketVt = vt;
          card.lastTicketSlot = state.slot;
          continue;
        }
        // Rug filter for the first ticket.
        const reserve = curve.real_quote_reserves;
        if (reserve < BigInt(s.minReserveLamports) || reserve > BigInt(s.maxReserveLamports)) continue;
        if (card.makerBuy > BigInt(s.maxCreatorBuyLamports)) continue;
        if (card.earlyBuyers.size > s.maxEarlyBuyers) continue;
        const flow = recentFlow(card, state.slot);
        if (flow.buyers < s.minRecentBuyers) continue;
        const sizeCap = state.maxBuyLamports(card.mint);
        const amount = firstTicket < sizeCap ? firstTicket : sizeCap;
        if (amount < minBuy) continue;
        if (free < amount + txFee * 6n) continue;
        orders.push({ side: 'buy', mint: card.mint, quote_lamports: amount, max_slippage_bps: s.buySlippageBps });
        free -= amount + txFee;
        card.ticketsSent += 1;
        card.lastTicketVq = vq;
        card.lastTicketVt = vt;
        card.lastTicketSlot = state.slot;
        committed += 1;
      }

      // Guardrail pacing: one probe at a time, only while behind pace.
      if (
        orders.length < cap &&
        probesSent < s.maxProbes &&
        committed < state.hello.caps.max_open_positions &&
        behindPace()
      ) {
        const pick = probePick(state);
        if (pick !== null) {
          const sizeCap = state.maxBuyLamports(pick);
          const amount = probeSize < sizeCap ? probeSize : sizeCap;
          if (amount >= minBuy && free >= amount + txFee) {
            orders.push({ side: 'buy', mint: pick, quote_lamports: amount, max_slippage_bps: s.buySlippageBps });
            probed.add(pick);
            probesSent += 1;
          }
        }
      }
      return orders;
    },
  };
}
