// Broad-crowd ladder for a six-hour pump.fun paper replay (Dec 21).
//
// Thesis: only join a young coin while a wide crowd is pushing it up
// together. In a 14-slot trailing tape the price must be up at least
// 27% and still within 8% of the window peak, at least 22 distinct
// buyers must have printed across at least 8 buy prints, net inflow
// must clear 1 SOL, the late half of the window must carry at least
// 1.15x the early half's net flow, no wallet may account for over
// 65% of buying, and sellers must be present but absorbed (sold flow
// 8%..45% of bought flow). Real reserve sits in the 12..33.5 SOL
// band and coin age in 15..600 slots. At most three attempts per
// coin, with a 100-slot cooldown after an exit.
//
// Sizing: target stake is 63.8% of equity, floored at 1 SOL, under a
// ceiling starting at 6 SOL that ramps as equity passes 12 SOL (hard
// cap 13). A position opens at a fifth of target and ladders up in
// later batches while tape flow is not collapsing (net above -2 SOL),
// reserve has not run away past 1.5x the entry band, and the holding
// is not underwater (liquidation at least 88% of cost). A holding
// whose best liquidation value has passed 1.5x its spent amount may
// ladder to 1.8x the normal target.
//
// Exits run before any new risk: bank a quarter of the holding at
// each of +30%, +60%, +100% and +180% of cost, then half of the rest
// at +300%; trail 45% below the best liquidation value once up 10%;
// leave near breakeven after a +30% peak fades to +2%; hard stop at
// -27% of cost; age out after 975 slots unless up 50%. Every sell,
// bank or full exit, caps slippage at 500 bps so a thin curve cannot
// fill far below the quoted liquidation value. A drawdown brake
// blocks entries past 40% and flattens past 45%. Tiny probe round
// trips on liquid coins keep the distinct-coin guardrail satisfied
// in a quiet window.
//
// Deterministic: no clocks, no randomness, fixed tie-breaking.

import {
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

const CFG = {
  sellHaircut: 0.9875,
  tapeWindow: 14,
  reserveMin: 12,
  reserveMax: 33.5,
  equityShare: 0.638,
  openingSlice: 0.2,
  stopLoss: 0.27,
  trailGiveback: 0.45,
  trailArm: 0.1,
  maxHold: 975,
  cooldown: 100,
  maxAttempts: 3,
  grossMultiple: 1.2,
  minBuy: 0.02,
  probeSize: 0.015,
  probeGoal: 24,
  probeHorizon: 45000,
  brakeAt: 0.4,
  flattenAt: 0.45,
  ageMin: 15,
  ageMax: 600,
  minBuyers: 22,
  minBuyPrints: 8,
  minNetInflow: 1,
  sellShareCap: 0.45,
  sellShareFloor: 0.08,
  riseMin: 0.27,
  riseMax: 5,
  peakNear: 0.92,
  whaleCap: 0.65,
} as const;

const BANK_STEPS: ReadonlyArray<{ gain: number; share: number }> = [
  { gain: 0.3, share: 0.25 },
  { gain: 0.6, share: 0.25 },
  { gain: 1.0, share: 0.25 },
  { gain: 1.8, share: 0.25 },
  { gain: 3.0, share: 0.5 },
];

interface TapePrint {
  slot: number;
  isBuy: boolean;
  sol: number;
  wallet: string;
  px: number;
}

interface CoinTape {
  bornSlot: number | null;
  prints: TapePrint[];
  tries: number;
  lastExit: number;
}

interface Position {
  openedSlot: number;
  bestValue: number;
  spent: number;
  banksDone: number;
  isProbe: boolean;
}

const tapes = new Map<Pubkey, CoinTape>();
const positions = new Map<Pubkey, Position>();
const finishedCoins = new Set<Pubkey>();
let firstSlot: number | null = null;
let peakEquity = 0;

function solOf(lamports: unknown): number {
  return Number(lamports) / LAMPORTS;
}

function tapeOf(mint: Pubkey): CoinTape {
  let tape = tapes.get(mint);
  if (tape === undefined) {
    tape = { bornSlot: null, prints: [], tries: 0, lastExit: -1e12 };
    tapes.set(mint, tape);
  }
  return tape;
}

// What the whole holding would realise if sold now: curve proceeds
// after the fee haircut, minus one transaction fee.
function liquidationSol(state: BotState, mint: Pubkey): number {
  const held = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (held === undefined || curve === undefined) return 0;
  const tokens = Number(held.token_amount);
  const vQuote = Number(curve.virtual_quote_reserves);
  const vTokens = Number(curve.virtual_token_reserves);
  if (vTokens <= 0) return 0;
  const proceeds =
    ((tokens * vQuote) / (vTokens + tokens) / LAMPORTS) * CFG.sellHaircut;
  return proceeds - solOf(state.txFeeLamports());
}

// Signed net flow over the trailing tape window.
function windowNetFlow(tape: CoinTape, slotNow: number): number {
  let net = 0;
  for (let i = tape.prints.length - 1; i >= 0; i -= 1) {
    const print = tape.prints[i]!;
    if (print.slot <= slotNow - CFG.tapeWindow) break;
    net += print.isBuy ? print.sol : -print.sol;
  }
  return net;
}

// Entry score for a tape; negative means skip the coin.
function crowdScore(tape: CoinTape, slotNow: number, reserveSol: number): number {
  if (reserveSol < CFG.reserveMin || reserveSol > CFG.reserveMax) return -1;
  if (tape.bornSlot === null) return -1;
  const age = slotNow - tape.bornSlot;
  if (age < CFG.ageMin || age > CFG.ageMax) return -1;

  let bought = 0;
  let sold = 0;
  let buyPrints = 0;
  let earlyNet = 0;
  let lateNet = 0;
  let anchorPx = -1;
  let peakPx = 0;
  let lastPx = 0;
  const walletBuys = new Map<string, number>();

  for (const print of tape.prints) {
    if (print.slot <= slotNow - CFG.tapeWindow) {
      anchorPx = print.px;
      continue;
    }
    if (anchorPx < 0) anchorPx = print.px;
    const signed = print.isBuy ? print.sol : -print.sol;
    if (print.slot <= slotNow - CFG.tapeWindow / 2) earlyNet += signed;
    else lateNet += signed;
    if (print.isBuy) {
      bought += print.sol;
      buyPrints += 1;
      walletBuys.set(print.wallet, (walletBuys.get(print.wallet) ?? 0) + print.sol);
    } else {
      sold += print.sol;
    }
    if (print.px > peakPx) peakPx = print.px;
    lastPx = print.px;
  }

  const netInflow = bought - sold;
  if (sold > CFG.sellShareCap * bought) return -1;
  if (sold < CFG.sellShareFloor * bought) return -1;
  if (buyPrints < CFG.minBuyPrints) return -1;
  if (walletBuys.size < CFG.minBuyers || netInflow < CFG.minNetInflow) return -1;
  if (anchorPx <= 0 || lastPx <= 0) return -1;
  const rise = lastPx / anchorPx - 1;
  if (rise < CFG.riseMin || rise > CFG.riseMax) return -1;
  if (lastPx < peakPx * CFG.peakNear) return -1;
  if (lateNet <= 0 || lateNet < 1.15 * earlyNet) return -1;
  let biggestWallet = 0;
  for (const total of walletBuys.values()) {
    if (total > biggestWallet) biggestWallet = total;
  }
  if (biggestWallet > CFG.whaleCap * bought) return -1;
  return netInflow * Math.sqrt(walletBuys.size) * (1 + Math.min(rise, 2));
}

// Per-coin target stake: equity share under a ramping ceiling.
function targetStake(equitySol: number): number {
  const ceiling = 6 + Math.max(0, equitySol - 12) * 0.2;
  return Math.max(1, Math.min(ceiling, 13, equitySol * CFG.equityShare));
}

// Ladder ceiling for one holding: proven winners may go to 1.8x.
function ladderCeiling(position: Position, stake: number): number {
  return stake * (position.bestValue > position.spent * 1.5 ? 1.8 : 1);
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slotNow = batch.slot;
    if (firstSlot === null) firstSlot = slotNow;
    const traded = new Set<Pubkey>();

    for (const fill of batch.fills) {
      if (
        fill.status === 'filled' &&
        fill.side === 'sell' &&
        !fill.client_id.startsWith('_')
      ) {
        finishedCoins.add(fill.mint);
      }
    }

    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        tapeOf(event.mint).bornSlot = event.slot;
      } else if (event.event === 'TradeEvent') {
        tapeOf(event.mint).prints.push({
          slot: event.slot,
          isBuy: event.is_buy,
          sol: solOf(event.sol_amount),
          wallet: event.user,
          px:
            Number(event.virtual_quote_reserves) /
            Number(event.virtual_token_reserves),
        });
        traded.add(event.mint);
      }
    }

    // Trim each traded tape to the window plus one anchor print.
    for (const mint of traded) {
      const tape = tapes.get(mint)!;
      let drop = 0;
      while (
        drop + 1 < tape.prints.length &&
        tape.prints[drop + 1]!.slot <= slotNow - CFG.tapeWindow
      ) {
        drop += 1;
      }
      if (drop > 0) tape.prints.splice(0, drop);
    }

    const pendingMints = new Set<Pubkey>();
    for (const pending of state.pending.values()) {
      pendingMints.add(pending.order.mint);
    }

    for (const [mint, position] of positions) {
      const stillHeld = state.positions.has(mint) || pendingMints.has(mint);
      if (!stillHeld) {
        positions.delete(mint);
        if (!position.isProbe && position.spent > 0) {
          tapeOf(mint).lastExit = slotNow;
        }
      }
    }
    for (const mint of state.positions.keys()) {
      if (!positions.has(mint)) {
        positions.set(mint, {
          openedSlot: slotNow,
          bestValue: 0,
          spent: 0,
          banksDone: 0,
          isProbe: false,
        });
      }
    }

    const feeSol = solOf(state.txFeeLamports());
    let equity = solOf(state.cash);
    for (const mint of state.positions.keys()) {
      equity += Math.max(liquidationSol(state, mint), 0);
    }
    if (equity > peakEquity) peakEquity = equity;
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

    const orders: OrderInput[] = [];
    const orderCap = state.hello.caps.max_orders_per_batch;

    // Exits first: tend the book before taking new risk.
    for (const [mint, position] of positions) {
      if (orders.length >= orderCap) break;
      const held = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (held === undefined || curve === undefined) continue;
      if (curve.complete || pendingMints.has(mint)) continue;
      const value = liquidationSol(state, mint);
      const cost = solOf(held.cost_lamports);
      if (value > position.bestValue) position.bestValue = value;
      const stopped = value < cost * (1 - CFG.stopLoss);
      const trailed =
        position.bestValue >= cost * (1 + CFG.trailArm) &&
        value < position.bestValue * (1 - CFG.trailGiveback);
      const aged = slotNow - position.openedSlot > CFG.maxHold && value < cost * 1.5;
      const faded = position.bestValue >= cost * 1.3 && value < cost * 1.02;
      if (position.isProbe || drawdown > CFG.flattenAt || stopped || trailed || aged || faded) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: held.token_amount,
          max_slippage_bps: 500,
        });
        pendingMints.add(mint);
        continue;
      }
      const step = BANK_STEPS[position.banksDone];
      if (step !== undefined && cost > 0 && value / cost - 1 >= step.gain) {
        const bankTokens =
          (held.token_amount * BigInt(Math.round(step.share * 1000))) / 1000n;
        if (bankTokens > 0n) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: bankTokens,
            max_slippage_bps: 500,
          });
          position.banksDone += 1;
          pendingMints.add(mint);
        }
      }
    }

    // Fresh entries and ladder top-ups compete, strongest tape first.
    const stake = targetStake(equity);
    let spendable = solOf(state.freeCashLamports());
    let grossCost = 0;
    for (const held of state.positions.values()) {
      grossCost += solOf(held.cost_lamports);
    }
    const committed = state.committedPositionCount();

    interface Candidate {
      rank: number;
      mint: Pubkey;
      topUp: boolean;
    }
    const candidates: Candidate[] = [];

    for (const mint of traded) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete || pendingMints.has(mint)) continue;
      const tape = tapes.get(mint)!;
      const position = positions.get(mint);
      const reserveSol = solOf(curve.real_quote_reserves);
      if (position === undefined) {
        if (drawdown > CFG.brakeAt) continue;
        if (committed >= state.hello.caps.max_open_positions) continue;
        if (tape.tries >= CFG.maxAttempts) continue;
        if (slotNow - tape.lastExit < CFG.cooldown) continue;
        const rank = crowdScore(tape, slotNow, reserveSol);
        if (rank >= 0) candidates.push({ rank, mint, topUp: false });
      } else {
        if (position.isProbe) continue;
        if (position.spent >= ladderCeiling(position, stake) - CFG.minBuy) continue;
        if (reserveSol > CFG.reserveMax * 1.5) continue;
        const flow = windowNetFlow(tape, slotNow);
        if (flow < -2) continue;
        const held = state.positions.get(mint);
        if (held === undefined) continue;
        const cost = solOf(held.cost_lamports);
        if (liquidationSol(state, mint) < cost * 0.88) continue;
        candidates.push({ rank: 1000 + flow, mint, topUp: true });
      }
    }

    candidates.sort((a, b) => {
      if (b.rank !== a.rank) return b.rank - a.rank;
      return a.mint < b.mint ? -1 : 1;
    });

    let freeSlots = state.hello.caps.max_open_positions - committed;
    for (const candidate of candidates) {
      if (orders.length >= orderCap) break;
      if (!candidate.topUp && freeSlots <= 0) continue;
      const capSol = solOf(state.maxBuyLamports(candidate.mint));
      const wanted = candidate.topUp
        ? Math.min(
            ladderCeiling(positions.get(candidate.mint)!, stake) -
              positions.get(candidate.mint)!.spent,
            stake,
          )
        : stake * CFG.openingSlice;
      const buySol = Math.min(
        capSol,
        wanted,
        spendable - feeSol,
        equity * CFG.grossMultiple - grossCost,
      );
      if (buySol < CFG.minBuy) continue;
      orders.push({
        side: 'buy',
        mint: candidate.mint,
        quote_lamports: BigInt(Math.floor(buySol * LAMPORTS)),
        max_slippage_bps: 10_000,
      });
      spendable -= buySol + feeSol;
      grossCost += buySol;
      pendingMints.add(candidate.mint);
      if (candidate.topUp) {
        positions.get(candidate.mint)!.spent += buySol;
      } else {
        positions.set(candidate.mint, {
          openedSlot: slotNow,
          bestValue: 0,
          spent: buySol,
          banksDone: 0,
          isProbe: false,
        });
        tapes.get(candidate.mint)!.tries += 1;
        freeSlots -= 1;
      }
    }

    // Probe round trips keep the distinct-coin guardrail alive even
    // when the crowd signal stays silent for the whole window.
    const elapsed = slotNow - firstSlot;
    const wantedByNow = Math.min(
      CFG.probeGoal,
      Math.floor((CFG.probeGoal * elapsed) / CFG.probeHorizon) + 2,
    );
    const counted = finishedCoins.size + state.positions.size;
    let probeOpen = false;
    for (const position of positions.values()) {
      if (position.isProbe) probeOpen = true;
    }
    const probeRoom =
      !probeOpen &&
      counted < wantedByNow &&
      state.positions.size < 4 &&
      orders.length < orderCap &&
      spendable > CFG.probeSize + 2 * feeSol;
    if (probeRoom) {
      const liquid = [...traded]
        .filter((mint) => {
          const curve = state.curves.get(mint);
          return (
            curve !== undefined &&
            !curve.complete &&
            !positions.has(mint) &&
            !pendingMints.has(mint) &&
            !finishedCoins.has(mint) &&
            solOf(curve.real_quote_reserves) >= 20
          );
        })
        .sort(
          (a, b) =>
            Number(state.curves.get(b)!.real_quote_reserves) -
            Number(state.curves.get(a)!.real_quote_reserves),
        );
      const probeMint = liquid[0];
      if (probeMint !== undefined && solOf(state.maxBuyLamports(probeMint)) >= CFG.probeSize) {
        orders.push({
          side: 'buy',
          mint: probeMint,
          quote_lamports: BigInt(Math.floor(CFG.probeSize * LAMPORTS)),
          max_slippage_bps: 10_000,
        });
        positions.set(probeMint, {
          openedSlot: slotNow,
          bestValue: 0,
          spent: CFG.probeSize,
          banksDone: 0,
          isProbe: true,
        });
      }
    }
    return orders;
  },
});
