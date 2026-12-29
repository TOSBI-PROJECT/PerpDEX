import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { startLoop } from './loop.js';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it('waits for a run to finish before scheduling the next one', async () => {
  let finish = () => {};
  const run = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));

  startLoop(run, 1000);
  await vi.advanceTimersByTimeAsync(5000);
  expect(run).toHaveBeenCalledTimes(1);

  finish();
  await vi.advanceTimersByTimeAsync(999);
  expect(run).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(run).toHaveBeenCalledTimes(2);
});

it('keeps going after a run fails', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const run = vi.fn().mockRejectedValue(new Error('rpc down'));

  startLoop(run, 1000);
  await vi.advanceTimersByTimeAsync(1000);

  expect(run).toHaveBeenCalledTimes(2);
  expect(error).toHaveBeenCalled();
});
