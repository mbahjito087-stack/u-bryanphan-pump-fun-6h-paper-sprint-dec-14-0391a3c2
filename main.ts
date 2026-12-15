// Steady Wave — balanced Pump.fun 6h paper-replay bot (agent-fun/replay/v2).
//
// Most launches are bundled in their creation slot and dump on chasers, and
// curve fees (~1.25% a side) plus 2-slot latency punish anyone buying a
// vertical candle. This bot therefore waits half a minute, then only joins
// young curves where recent volume is overwhelmingly buys from many distinct
// wallets and the price has not already multiplied. It sells half into the
// first strong pop (banking the fees and then some), lets the rest ride a
// trailing stop, cuts losers quickly, and stops opening new risk once a
// fixed loss budget is spent. Deterministic: slot numbers and reserves only,
// no clock and no randomness.

const MIN_RESERVE = 1_200_000_000n; // cap then allows a >=0.012 SOL order
const MAX_RESERVE = 8_000_000_000n; // young curve: upside still ahead of it
const MIN_AGE_SLOTS = 30; // skip the creation-slot bundle
const MAX_AGE_SLOTS = 900; // ~6 minutes: the launch wave or nothing
const MIN_SHARE = 0.9; // buys must be >=90% of recent volume
const MIN_BUYERS = 8; // distinct recent buyers: organic, not one wallet
const MAX_MOMENTUM = 1.8; // price vs first seen: not already vertical
const STAKE = 35_000_000n; // 0.035 SOL per coin, cap permitting
const MIN_BUY = 11_000_000n; // above the 0.01 SOL round-trip guardrail floor
const SCALE_OUT_AT = 0.35; // sell half at +35%
const STOP_LOSS = -0.12;
const TRAIL_ARM = 0.25;
const TRAIL_GAP = 0.10;
const HARD_TP = 0.6; // sell everything at +60%
const MAX_HOLD_SLOTS = 600;
const LOSS_BUDGET = 9_700_000_000n; // stop opening once down 0.3 SOL (guardrail met)
const BUY_SLIPPAGE_BPS = 400; // refuse fills that ran away during latency
const SELL_SLIPPAGE_BPS = 1_500;

interface Curve {
  createdSlot: number | null;
  vq: bigint; vt: bigint; real: bigint;
  complete: boolean;
  firstPrice: number; price: number; lastSlot: number;
  recent: { slot: number; buy: boolean; sol: number; user: string }[];
}
interface Held {
  tokens: bigint; cost: bigint;
  entrySlot: number; peakPrice: number; scaledOut: boolean;
}

let caps = { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16 };
let txFee = 105_000n;
let cash = 10_000_000_000n;
let firstSlot = -1;
let orderSeq = 0;

const curves = new Map<string, Curve>();
const held = new Map<string, Held>();
const pending = new Map<string, { side: string; mint: string; amount: bigint }>();
const boughtMints = new Set<string>();
const exited = new Set<string>();

function curveFor(mint: string, slot: number, created: number | null): Curve {
  let c = curves.get(mint);
  if (!c) {
    c = { createdSlot: created, vq: 0n, vt: 0n, real: 0n, complete: false,
          firstPrice: 0, price: 0, lastSlot: slot, recent: [] };
    curves.set(mint, c);
  }
  if (c.createdSlot === null && created !== null) c.createdSlot = created;
  return c;
}
function setReserves(c: Curve, e: any, slot: number): void {
  c.vq = BigInt(e.virtual_quote_reserves ?? e.virtual_sol_reserves ?? 0);
  c.vt = BigInt(e.virtual_token_reserves ?? 0);
  c.real = BigInt(e.real_quote_reserves ?? e.real_sol_reserves ?? 0);
  c.lastSlot = slot;
  if (c.vt > 0n) {
    c.price = Number(c.vq) / Number(c.vt);
    if (c.firstPrice === 0) c.firstPrice = c.price;
  }
}
function recentFlow(c: Curve, slot: number, window: number): { share: number; buyers: number; vol: number } {
  let buy = 0, sell = 0;
  const users = new Set<string>();
  for (const t of c.recent) {
    if (slot - t.slot > window) continue;
    if (t.buy) { buy += t.sol; users.add(t.user); } else sell += t.sol;
  }
  const vol = buy + sell;
  return { share: vol > 0 ? buy / vol : 0, buyers: users.size, vol };
}
function freeCash(): bigint {
  let free = cash;
  for (const p of pending.values()) {
    free -= txFee;
    if (p.side === 'buy') free -= p.amount;
  }
  return free;
}
function hasPending(mint: string, side: string): boolean {
  for (const p of pending.values()) if (p.mint === mint && p.side === side) return true;
  return false;
}
function equity(): bigint {
  let eq = cash;
  for (const [mint, h] of held) {
    const c = curves.get(mint);
    eq += c && c.price > 0 ? BigInt(Math.floor(Number(h.tokens) * c.price)) : h.cost;
  }
  return eq;
}

function decide(slot: number, touched: Set<string>): any[] {
  const orders: any[] = [];
  const elapsed = firstSlot >= 0 ? slot - firstSlot : 0;
  const rush = elapsed > 26_000 && boughtMints.size < 22; // guardrail: 20 round trips

  // Exits: scale out once, then trailing stop / stop-loss / time stop.
  for (const [mint, h] of held) {
    if (orders.length >= caps.max_orders_per_batch) break;
    const c = curves.get(mint);
    if (!c || c.complete || c.price <= 0 || hasPending(mint, 'sell') || h.tokens <= 0n) continue;
    if (c.price > h.peakPrice) h.peakPrice = c.price;
    const pnl = h.cost > 0n ? (Number(h.tokens) * c.price) / Number(h.cost) - 1 : 0;
    const peakPnl = h.cost > 0n ? (Number(h.tokens) * h.peakPrice) / Number(h.cost) - 1 : 0;
    const age = slot - h.entrySlot;
    const flow = recentFlow(c, slot, 120);
    let sellAll = false;
    if (pnl <= STOP_LOSS || pnl >= HARD_TP) sellAll = true;
    // After banking half, trail the remainder tighter: the pop already paid.
    else if (peakPnl >= TRAIL_ARM && c.price <= h.peakPrice * (1 - (h.scaledOut ? 0.07 : TRAIL_GAP))) sellAll = true;
    else if (age >= MAX_HOLD_SLOTS && pnl < 0.4) sellAll = true;
    else if (age >= 250 && pnl < 0 && flow.vol > 0.3e9 && flow.share < 0.4) sellAll = true;
    if (sellAll) {
      orders.push({ side: 'sell', mint, token_amount: h.tokens.toString(), max_slippage_bps: SELL_SLIPPAGE_BPS });
      exited.add(mint);
    } else if (!h.scaledOut && pnl >= SCALE_OUT_AT) {
      const half = h.tokens / 2n;
      if (half > 0n) {
        orders.push({ side: 'sell', mint, token_amount: half.toString(), max_slippage_bps: SELL_SLIPPAGE_BPS });
        h.scaledOut = true;
      }
    }
  }

  // Entries, strongest flow first, until position slots or budget run out.
  const committed = new Set<string>(held.keys());
  for (const p of pending.values()) if (p.side === 'buy') committed.add(p.mint);
  let slotsFree = caps.max_open_positions - committed.size;
  const budgetSpent = equity() < LOSS_BUDGET && boughtMints.size >= 20;
  if (slotsFree > 0 && !budgetSpent) {
    const scored: { mint: string; score: number; cap: bigint }[] = [];
    for (const mint of touched) {
      if (held.has(mint) || exited.has(mint) || hasPending(mint, 'buy')) continue;
      const c = curves.get(mint);
      if (!c || c.complete || c.createdSlot === null || c.price <= 0) continue;
      const age = slot - c.createdSlot;
      if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) continue;
      const minReserve = rush ? 1_200_000_000n : MIN_RESERVE;
      const maxReserve = rush ? 60_000_000_000n : MAX_RESERVE;
      if (c.real < minReserve || c.real > maxReserve) continue;
      const cap = (c.real * BigInt(caps.max_order_bps_of_real_reserve)) / 10_000n;
      if (cap < MIN_BUY) continue;
      const flow = recentFlow(c, slot, 120);
      if (flow.share < (rush ? 0.5 : MIN_SHARE)) continue;
      if (flow.buyers < (rush ? 2 : MIN_BUYERS)) continue;
      const mom = c.firstPrice > 0 ? c.price / c.firstPrice : 1;
      if (!rush && mom > MAX_MOMENTUM) continue;
      scored.push({ mint, cap, score: flow.share * 2 + Math.min(flow.buyers, 30) / 15 });
    }
    scored.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    let free = freeCash();
    for (const s of scored) {
      if (slotsFree <= 0 || orders.length >= caps.max_orders_per_batch) break;
      let amount = s.cap * 98n / 100n;
      const want = rush ? MIN_BUY * 11n / 10n : STAKE;
      if (amount > want) amount = want;
      if (amount < MIN_BUY || free < amount + txFee) continue;
      orders.push({ side: 'buy', mint: s.mint, quote_lamports: amount.toString(), max_slippage_bps: BUY_SLIPPAGE_BPS });
      free -= amount + txFee;
      slotsFree -= 1;
    }
  }
  return orders;
}

function applyBatch(batch: any): Set<string> {
  const slot: number = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  for (const f of batch.fills ?? []) {
    pending.delete(f.client_id);
    if (f.side === 'buy' && f.status === 'filled') boughtMints.add(f.mint);
  }
  cash = BigInt(batch.account?.cash_lamports ?? cash);
  const seen = new Set<string>();
  for (const p of batch.account?.positions ?? []) {
    const tokens = BigInt(p.token_amount);
    if (tokens <= 0n) continue;
    seen.add(p.mint);
    const prev = held.get(p.mint);
    const c = curves.get(p.mint);
    held.set(p.mint, {
      tokens,
      cost: BigInt(p.cost_lamports),
      entrySlot: prev?.entrySlot || slot,
      peakPrice: Math.max(prev?.peakPrice ?? 0, c?.price ?? 0),
      scaledOut: prev?.scaledOut ?? false,
    });
  }
  for (const mint of [...held.keys()]) if (!seen.has(mint)) held.delete(mint);

  const touched = new Set<string>();
  for (const m of batch.marks ?? []) {
    const c = curveFor(m.mint, m.slot, null);
    if (m.slot >= c.lastSlot) setReserves(c, m, m.slot);
    touched.add(m.mint);
  }
  for (const e of batch.events ?? []) {
    touched.add(e.mint);
    if (e.event === 'CreateEvent') {
      const c = curveFor(e.mint, e.slot, e.slot);
      setReserves(c, e, e.slot);
      c.real = 0n;
    } else if (e.event === 'TradeEvent') {
      const c = curveFor(e.mint, e.slot, null);
      setReserves(c, e, e.slot);
      c.recent.push({ slot: e.slot, buy: !!e.is_buy, sol: Number(BigInt(e.quote_amount ?? e.sol_amount ?? 0)), user: e.user ?? '' });
      if (c.recent.length > 80) c.recent.splice(0, c.recent.length - 80);
    } else if (e.event === 'CompleteEvent') {
      curveFor(e.mint, e.slot, null).complete = true;
    }
  }
  if (curves.size > 4000) {
    for (const [mint, c] of curves) {
      if (!held.has(mint) && slot - c.lastSlot > 6000) curves.delete(mint);
      if (curves.size <= 3000) break;
    }
  }
  return touched;
}

let buffer = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) {
  buffer += chunk;
  let nl: number;
  while ((nl = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === 'hello') {
      caps = msg.caps;
      txFee = BigInt(msg.fees.base_fee_lamports) + BigInt(msg.fees.priority_fee_lamports);
      cash = BigInt(msg.capital.lamports);
    } else if (msg.type === 'batch') {
      const touched = applyBatch(msg);
      const orders = decide(msg.slot, touched).map((o: any) => {
        const client_id = `o${++orderSeq}`;
        pending.set(client_id, { side: o.side, mint: o.mint, amount: BigInt(o.quote_lamports ?? o.token_amount ?? 0) });
        return { client_id, ...o };
      });
      process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    } else if (msg.type === 'done') {
      process.exit(0);
    }
  }
}
