// All amounts and prices are bigints with 7 decimals, as in the contracts.
export const UNIT = 10_000_000n;
export const MIN_COLLATERAL = 10n * UNIT;

export type Direction = 'long' | 'short';

export function toUnits(text: string): bigint | null {
  const match = /^(\d{1,12})(?:\.(\d{1,7}))?$/.exec(text.trim());
  return match ? BigInt(match[1]!) * UNIT + BigInt((match[2] ?? '').padEnd(7, '0')) : null;
}

export function format(value: bigint | string, decimals = 2): string {
  const units = BigInt(value);
  const abs = units < 0n ? -units : units;
  const fraction = String(abs % UNIT).padStart(7, '0').slice(0, decimals);
  return `${units < 0n ? '-' : ''}${(abs / UNIT).toLocaleString('en-US')}${decimals ? `.${fraction}` : ''}`;
}

// Money and prices as shown: -$1,234.50
export const usd = (value: bigint | string, decimals = 2) => format(value, decimals).replace(/^(-?)/, '$1$$');

// For round amounts such as sizes: $1,500 instead of $1,500.00
export const usdShort = (value: bigint | string, decimals = 2) => usd(value, decimals).replace(/\.0+$/, '');

// PnL as a share of the collateral: +5.00%
export function percentOf(value: bigint, collateral: bigint): string {
  const percent = Number((value * 10_000n) / collateral) / 100;
  return `${percent > 0 ? '+' : ''}${percent.toFixed(2)}%`;
}

// 0.1% of notional, rounded up.
export const openFee = (notional: bigint) => (notional + 999n) / 1000n;

// The worst price a market order accepts: 1% away from the price shown, on the side that hurts.
export function acceptablePrice(price: bigint, direction: Direction, action: 'open' | 'close'): bigint {
  const paysMore = (direction === 'long') === (action === 'open');
  return (price * (paysMore ? 101n : 99n)) / 100n;
}

// Before fees. Profit is capped at the notional, like the contract.
export function estimatePnl(notional: bigint, entry: bigint, price: bigint, direction: Direction): bigint {
  const move = direction === 'long' ? price - entry : entry - price;
  const pnl = (notional * move) / entry;
  return pnl > notional ? notional : pnl;
}

// What a close would pay out: collateral + pnl, at least 0, less the closing fee.
export function closeEstimate(collateral: bigint, notional: bigint, entry: bigint, price: bigint, direction: Direction): bigint {
  const value = collateral + estimatePnl(notional, entry, price, direction);
  const payout = value - openFee(notional);
  return payout > 0n ? payout : 0n;
}

// The price where the loss reaches 90% of the collateral.
export function liquidationPrice(entry: bigint, leverage: number, direction: Direction): bigint {
  const move = (entry * 9n) / (10n * BigInt(leverage));
  return direction === 'long' ? entry - move : entry + move;
}

// The `Error` enum of the trading contract.
const CONTRACT_ERRORS: Record<number, string> = {
  1: 'Collateral is below $10 USDC.',
  2: 'Invalid amount.',
  3: 'Leverage must be 1 to 20.',
  4: 'Unknown market.',
  5: 'The oracle has no price right now.',
  6: 'The oracle price is too old. Try again in a few minutes.',
  7: 'Price moved more than 1%. Try again.',
  8: 'This side of the market is full.',
  9: 'Position not found.',
  10: 'Position is already closed.',
  11: 'Order is no longer pending.',
  13: 'Take profit or stop loss is on the wrong side.',
  15: 'Position is past its liquidation price and cannot be closed by hand.',
  16: 'The vault cannot cover a position this large.',
};

export function contractError(message: string): string {
  const code = /Error\(Contract, #(\d+)\)/.exec(message)?.[1];
  return (code && CONTRACT_ERRORS[Number(code)]) || message;
}

// The contract's rule: long: liquidation < stop loss < entry < take profit; reversed for a short.
export function checkTpSl(
  entry: bigint, leverage: number, direction: Direction, takeProfit: bigint | null, stopLoss: bigint | null,
): string | null {
  const above = (a: bigint, b: bigint) => (direction === 'long' ? a > b : a < b);
  if (takeProfit !== null && !above(takeProfit, entry)) return `Take profit must be ${direction === 'long' ? 'above' : 'below'} the entry price.`;
  if (stopLoss !== null && !(above(entry, stopLoss) && above(stopLoss, liquidationPrice(entry, leverage, direction)))) {
    return 'Stop loss must be between the entry and liquidation prices.';
  }
  return null;
}
