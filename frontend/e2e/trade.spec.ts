import { expect, test } from '@playwright/test';
import { Keypair, Networks, TransactionBuilder } from '@stellar/stellar-sdk';

// A throwaway testnet account per run. It signs here in Node, in place of the Freighter extension.
const keypair = Keypair.random();

// tall enough for the tabs under the chart: a scrolled page can send the click into the chart frame instead
test.use({ viewport: { width: 1440, height: 1000 } });

test('a trader gets USDC, trades and sees the history', async ({ page }) => {
  await page.exposeFunction('testAddress', () => keypair.publicKey());
  await page.exposeFunction('testSign', (xdr: string) => {
    const tx = TransactionBuilder.fromXDR(xdr, Networks.TESTNET);
    tx.sign(keypair);
    return tx.toXDR();
  });
  await page.addInitScript(() => {
    const w = window as any;
    w.testWallet = { address: () => w.testAddress(), sign: (xdr: string) => w.testSign(xdr) };
  });

  const status = page.getByRole('status');
  const positions = page.locator('.positions');
  const rows = positions.locator('tbody tr');
  const review = page.getByRole('button', { name: /^(Open|Place limit) (long|short)$/ });

  const confirm = () => page.getByRole('dialog').getByRole('button', { name: 'Close position' }).click();

  await page.goto('/');
  await page.getByRole('button', { name: 'Connect wallet' }).click();
  await page.getByRole('button', { name: 'Get test XLM' }).click();
  await page.getByRole('button', { name: 'Get USDC' }).click();
  await expect(status).toHaveText('');

  await test.step('open a market long', async () => {
    await page.getByRole('textbox', { name: 'Collateral' }).fill('10');
    await review.click();
    await expect(status).toHaveText('');
    await expect(positions.getByRole('button', { name: 'Positions (1)' })).toBeVisible();
    await expect(rows.first()).toContainText('XLM 5×Long');
  });

  await test.step('set take profit and stop loss', async () => {
    const price = Number((await rows.first().locator('td').nth(3).innerText()).replace(/[$,]/g, ''));
    await rows.first().getByRole('button', { name: 'TP/SL' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('Set TP / SL');
    await expect(dialog).toContainText('PositionXLM 5×LongSize$50 USDCEntry price$');
    await expect(dialog).toContainText(/Current price\$0\.\d{5}/);
    await dialog.getByRole('textbox', { name: 'Take profit' }).fill((price * 1.5).toFixed(5));
    await dialog.getByRole('textbox', { name: 'Stop loss' }).fill((price * 0.9).toFixed(5));
    // 50 USDC size, 10 collateral; the typed prices come from the rounded entry
    await expect(dialog).toContainText(/Est\. profit at TP\+\$(24\.99|25|25\.01) \(\+(249|250)(\.\d\d)?%\)/);
    await expect(dialog).toContainText(/Est\. loss at SL-\$(4\.99|5|5\.01) \(-(49|50)(\.\d\d)?%\)/);
    await expect(dialog).toContainText('USD');
    await expect(dialog).not.toContainText('Leave a field');
    await page.screenshot({ path: 'test-results/tpsl-dialog.png' });
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(status).toHaveText('');
    await expect(rows.first()).toContainText((price * 1.5).toFixed(5));
  });

  await test.step('close it', async () => {
    await rows.first().getByRole('button', { name: 'Close' }).click();
    await expect(page.getByRole('dialog')).toContainText('XLM 5×Long');
    // read both in one go: the price ticks
    await expect.poll(() => page.evaluate(() => {
      const cell = document.querySelector('.positions tbody tr td:nth-child(7)')!.textContent!;
      const text = document.querySelector('dialog')!.textContent!;
      const receive = Number(/You receive \(est\.\)\$([\d.]+)/.exec(text)?.[1]);
      // 10 collateral, 0.05 closing fee; both sides are rounded to cents
      const [amount, percent] = cell.split(' ');
      return text.includes(`PnL${amount} USDC ${percent}`) && Math.abs(receive - (10 + Number(amount!.replace('$', '')) - 0.05)) < 0.02;
    })).toBe(true);
    await page.screenshot({ path: 'test-results/close-dialog.png' });
    await confirm();
    await expect(status).toHaveText('');
    await expect(positions.getByRole('button', { name: 'Positions (0)' })).toBeVisible();
  });

  await test.step('open a short with TP / SL in one go', async () => {
    await page.getByRole('button', { name: 'Short', exact: true }).click();
    await page.getByRole('button', { name: 'TP / SL Optional' }).click();
    const price = Number((await page.locator('.market .last').innerText()).replace(/[$,]/g, ''));
    await page.getByRole('textbox', { name: 'Take profit' }).fill((price * 0.5).toFixed(5));
    await page.getByRole('textbox', { name: 'Stop loss' }).fill((price * 1.1).toFixed(5));
    await review.click();
    await expect(status).toHaveText('');
    await expect(rows.first()).toContainText((price * 0.5).toFixed(5));
    await rows.first().getByRole('button', { name: 'Close' }).click();
    await confirm();
    await expect(status).toHaveText('');
    await expect(positions.getByRole('button', { name: 'Positions (0)' })).toBeVisible();
    await page.getByRole('button', { name: 'Long', exact: true }).click();
  });

  await test.step('place and cancel a limit order far from the market', async () => {
    await page.getByRole('button', { name: 'Limit', exact: true }).click();
    await page.getByRole('textbox', { name: 'Limit price' }).fill('0.01');
    await review.click();
    // the message bar above the page goes away when the order is in; click after the page stops moving
    await expect(positions.getByRole('button', { name: 'Open Orders (1)' })).toBeVisible();
    await expect(status).toHaveText('');
    await positions.getByRole('button', { name: 'Open Orders (1)' }).click();
    await rows.first().getByRole('button', { name: 'Cancel' }).click();
    await expect(status).toHaveText('');
    await expect(positions.getByRole('button', { name: 'Open Orders (0)' })).toBeVisible();
  });

  await test.step('a limit order the price already reached is filled by the keeper', async () => {
    await page.getByRole('button', { name: 'Limit', exact: true }).click();
    const price = Number((await page.locator('.market .last').innerText()).replace(/[$,]/g, ''));
    await page.getByRole('textbox', { name: 'Limit price' }).fill((price * 1.5).toFixed(5));
    await review.click();
    await expect(status).toHaveText('');
    await positions.getByRole('button', { name: /^Positions/ }).click();
    await expect(positions.getByRole('button', { name: 'Positions (1)' })).toBeVisible();
    await expect(positions.getByRole('button', { name: 'Open Orders (0)' })).toBeVisible();
    await rows.first().getByRole('button', { name: 'Close' }).click();
    await confirm();
    await expect(status).toHaveText('');
  });

  await test.step('see it in the portfolio and the vault', async () => {
    await page.getByRole('button', { name: 'Portfolio' }).click();
    await expect(page.locator('.portfolio .worth .num')).toHaveText(/^\$[\d,]+(\.\d\d)? USDC$/);
    await expect(page.locator('.side .kv', { hasText: 'Closed trades' })).toContainText('3');
    await expect(page.locator('.pnlchart canvas').first()).toBeVisible();
    await positions.getByRole('button', { name: 'Trade History' }).click();
    await expect(rows.first()).toContainText('XLM');
    await expect(rows.first().getByRole('link')).toHaveAttribute('href', /stellar\.expert\/explorer\/testnet\/tx\//);
    await page.screenshot({ path: 'test-results/portfolio.png', fullPage: true });
    await page.getByRole('button', { name: 'Vault' }).click();
    await expect(page.getByRole('row', { name: /^Trading/ })).toContainText(/\d{3},\d{3}(\.\d{2})?/);
  });
});
