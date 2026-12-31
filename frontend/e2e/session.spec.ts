import { expect, test } from '@playwright/test';
import { Keypair } from '@stellar/stellar-sdk';

// No trading here: only what keeps the page usable over time.

test('the wallet stays connected over a reload until disconnected', async ({ page }) => {
  const address = Keypair.random().publicKey();
  await page.addInitScript((value) => {
    (window as any).testWallet = { address: async () => value };
  }, address);
  const wallet = page.getByRole('button', { name: `${address.slice(0, 4)}…${address.slice(-4)}` });
  const connect = page.getByRole('button', { name: 'Connect wallet' });

  await page.goto('/');
  await connect.click();
  await expect(wallet).toBeVisible();
  await page.reload();
  await expect(wallet).toBeVisible();

  await page.getByRole('button', { name: 'Disconnect' }).click();
  await expect(connect).toBeVisible();
  await page.reload();
  await page.waitForTimeout(2_000);
  await expect(connect).toBeVisible();
});

test('the TradingView chart follows the market and the interval', async ({ page }) => {
  await page.goto('/');
  const chart = page.getByTitle('TradingView price chart');
  await expect(chart).toHaveAttribute('src', /symbol=BINANCE%3AXLMUSDT&interval=60/);
  await page.getByRole('combobox', { name: 'Market' }).selectOption('BTC');
  await page.getByRole('button', { name: '4h', exact: true }).click();
  await expect(chart).toHaveAttribute('src', /symbol=BINANCE%3ABTCUSDT&interval=240/);
});

test('each leverage label sits where the slider puts that value', async ({ page }) => {
  await page.goto('/');
  const slider = (await page.locator('#leverage').boundingBox())!;
  for (const value of [1, 5, 10, 15, 20]) {
    const label = (await page.locator('.trade .marks').getByText(`${value}×`, { exact: true }).boundingBox())!;
    // the thumb (16px) travels from 8px inside one end to 8px inside the other
    const thumb = slider.x + 8 + ((value - 1) / 19) * (slider.width - 16);
    expect(Math.abs(label.x + label.width / 2 - thumb)).toBeLessThan(3);
  }
});

test('the order summary follows the chart price', async ({ page }) => {
  let feed: { send: (data: string) => void } | undefined;
  await page.routeWebSocket(/@ticker/, (socket) => { feed = socket; });
  const tick = (price: string) => feed!.send(JSON.stringify({ data: { s: 'XLMUSDT', c: price, P: '1', q: '1' } }));
  const row = (name: string) => page.locator('.summary .kv', { hasText: name }).locator('span').last();
  await page.goto('/');
  await expect.poll(() => feed !== undefined).toBe(true);
  await expect(page.getByText('Account overview')).toHaveCount(0);

  tick('0.2');
  await expect(row('Entry price')).toHaveText('$0.20000'); // $100 at 5x, long
  await expect(row('Liq. price')).toHaveText('$0.16400');
  await expect(row('Position size')).toHaveText('$500 USDC');
  await expect(row('Fee')).toHaveText('$0.50 USDC');
  tick('0.3');
  await expect(row('Entry price')).toHaveText('$0.30000');
  await expect(row('Liq. price')).toHaveText('$0.24600');
});

test('typed prices do not follow the trader to another market', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('.market > div', { hasText: 'Oracle price' }).locator('.value')).toContainText('$');
  const limit = page.getByRole('textbox', { name: 'Limit price' });
  await page.getByRole('button', { name: 'Limit', exact: true }).click();
  await limit.fill('1548');
  await page.getByRole('combobox', { name: 'Market' }).selectOption('ETH');
  await expect(limit).toHaveValue('');
  await expect(page.locator('.summary .kv', { hasText: 'Entry price' }).locator('span').last()).toHaveText('—');
});
