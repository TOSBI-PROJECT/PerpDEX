import { describe, expect, it } from 'vitest';
import { acceptablePrice, checkTpSl, closeEstimate, contractError, estimatePnl, format, percentOf, usd, liquidationPrice, openFee, toUnits } from './money';

describe('toUnits', () => {
  it('reads a decimal amount as 7-decimal units', () => {
    expect(toUnits('100')).toBe(1_000_000_000n);
    expect(toUnits('10.5')).toBe(105_000_000n);
    expect(toUnits('0.0000001')).toBe(1n);
  });

  it.each(['', 'abc', '-1', '1.12345678', '1e3', '1,5'])('refuses %j', (text) => {
    expect(toUnits(text)).toBeNull();
  });
});

describe('format', () => {
  it('shows units with a fixed number of decimals, cut not rounded', () => {
    expect(format(1_069_846n, 5)).toBe('0.10698');
    expect(format('483473904779', 2)).toBe('48,347.39');
    expect(format(-125_000_000n, 2)).toBe('-12.50');
  });
});

describe('openFee', () => {
  it('is 0.1% of notional, rounded up like the contract', () => {
    expect(openFee(10_000_000_000n)).toBe(10_000_000n);
    expect(openFee(1_001n)).toBe(2n);
  });
});

describe('acceptablePrice', () => {
  const price = 1_000_000n;
  it.each([
    ['long', 'open', 1_010_000n],
    ['short', 'open', 990_000n],
    ['long', 'close', 990_000n],
    ['short', 'close', 1_010_000n],
  ] as const)('gives 1%% room for a %s %s', (direction, action, expected) => {
    expect(acceptablePrice(price, direction, action)).toBe(expected);
  });
});

describe('estimatePnl', () => {
  it('follows the direction', () => {
    expect(estimatePnl(1000n, 100n, 110n, 'long')).toBe(100n);
    expect(estimatePnl(1000n, 100n, 110n, 'short')).toBe(-100n);
  });

  it('caps profit at the notional', () => {
    expect(estimatePnl(1000n, 100n, 300n, 'long')).toBe(1000n);
  });
});

describe('contractError', () => {
  it('names a trading contract error', () => {
    expect(contractError('HostError: Error(Contract, #7)')).toBe('Price moved more than 1%. Try again.');
  });

  it('keeps any other message', () => {
    expect(contractError('network down')).toBe('network down');
  });
});

describe('liquidationPrice', () => {
  it('is where the loss reaches 90% of the collateral', () => {
    expect(liquidationPrice(960_000n, 5, 'long')).toBe(787_200n);
    expect(liquidationPrice(960_000n, 5, 'short')).toBe(1_132_800n);
  });
});

describe('closeEstimate', () => {
  it('returns collateral plus profit, less the closing fee', () => {
    expect(closeEstimate(1_000_000_000n, 5_000_000_000n, 100n, 110n, 'long')).toBe(1_495_000_000n);
  });

  it('never returns less than nothing', () => {
    expect(closeEstimate(1_000_000_000n, 20_000_000_000n, 100n, 50n, 'long')).toBe(0n);
  });
});

describe('checkTpSl', () => {
  // entry 1000, 10x: a long is liquidated at 910, a short at 1090
  it('accepts levels on the right sides, or none', () => {
    expect(checkTpSl(1000n, 10, 'long', 1100n, 950n)).toBeNull();
    expect(checkTpSl(1000n, 10, 'short', 900n, 1050n)).toBeNull();
    expect(checkTpSl(1000n, 10, 'long', null, null)).toBeNull();
  });

  it.each([
    ['long', 1000n, null],
    ['long', null, 1000n],
    ['long', null, 910n],
    ['short', 1000n, null],
    ['short', null, 1090n],
  ] as const)('refuses a wrong %s level (tp %s, sl %s)', (direction, tp, sl) => {
    expect(checkTpSl(1000n, 10, direction, tp, sl)).not.toBeNull();
  });
});

describe('usd', () => {
  it('puts the dollar sign after the minus sign', () => {
    expect(usd(15_000_000_000n)).toBe('$1,500');
    expect(usd(-68_900_000n)).toBe('-$6.89');
    expect(usd('1102000', 5)).toBe('$0.11020');
  });
});

describe('whole amounts', () => {
  it('leaves out only a fraction of zeros', () => {
    expect(usd(15_000_000_000n)).toBe('$1,500');
    expect(usd('1005000000')).toBe('$100.50');
    expect(usd(1_000_500_000n)).toBe('$100.05');
    expect(usd('16000000000', 7)).toBe('$1,600');
    expect(usd('10000000', 5)).toBe('$1');
  });
});

describe('percentOf', () => {
  it('is signed, with two decimals', () => {
    expect(percentOf(-17_400_000n, 1_000_000_000n)).toBe('-1.74%');
    expect(percentOf(50_000_000n, 1_000_000_000n)).toBe('+5%');
    expect(percentOf(0n, 1_000_000_000n)).toBe('0%');
  });
});
