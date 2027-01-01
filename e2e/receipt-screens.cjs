/** #457: the Receipts inbox, the receipt page, the transaction's Receipt section and Settings > Receipts,
 * driven in a real browser against a fresh verify-ledger instance (synthetic data only).
 *
 *   node e2e/receipt-screens.cjs /absolute/verification-evidence /absolute/new-output
 *
 * Needs a local Chrome and `playwright-core` (install it in a scratch prefix and set NODE_PATH).
 * Set CAPTURE_THEME=dark for the dark-theme set. */
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { chromium } = require('playwright-core');
const root = path.resolve(__dirname, '..');
const phone = { width: 390, height: 844 }, desktop = { width: 1440, height: 900 };

async function main() {
  const [source, output] = process.argv.slice(2);
  assert(source && output, 'Pass a running verify-ledger evidence folder and a fresh output folder.');
  const evidence = path.resolve(source);
  const doctor = JSON.parse(execFileSync(process.execPath, ['.pi/skills/verify-ledger/run.mjs', 'doctor', evidence], { cwd: root, encoding: 'utf8' }));
  const record = JSON.parse(await fs.readFile(path.join(evidence, 'run.json'), 'utf8'));
  assert.equal(record.owner, root, 'Use a verify-ledger launch from this checkout');
  assert.equal(doctor.status, 'PASS');
  const url = doctor.url;
  const outputParent = await fs.realpath(path.dirname(path.resolve(output)));
  assert(path.isAbsolute(output) && outputParent !== root && !outputParent.startsWith(root + path.sep), 'Keep evidence outside the checkout');
  await fs.mkdir(output);

  const dark = process.env.CAPTURE_THEME === 'dark';
  const browser = await chromium.launch({ channel: 'chrome' });
  const context = await browser.newContext({ viewport: desktop, colorScheme: dark ? 'dark' : 'light' });
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));

  async function shot(name) {
    await page.evaluate(async () => { await document.fonts.ready; await Promise.all([...document.images].filter((i) => i.complete && i.naturalWidth).map((i) => i.decode().catch(() => {}))); });
    await page.waitForTimeout(250);
    await page.screenshot({ path: path.join(output, `${name}-${dark ? 'dark' : 'light'}-${page.viewportSize().width}.png`), animations: 'disabled', fullPage: false });
  }
  async function login(user) {
    await context.clearCookies();
    await page.goto(`${url}/login`);
    await page.evaluate(() => { localStorage.removeItem('token'); localStorage.removeItem('user'); });
    await page.goto(`${url}/login`);
    await page.locator('input[autocomplete="username"]').fill(user);
    await page.locator('input[autocomplete="current-password"]').fill('password1');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.waitForURL(`${url}/`);
  }
  const token = () => page.evaluate(() => localStorage.getItem('token'));
  async function api(method, p, body) {
    const t = await token();
    const res = await fetch(`${url}/api${p}`, { method, headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  }
  const rowsShown = (n) => page.waitForFunction((want) => document.querySelectorAll('[role="link"]').length === want, n);
  const sizes = async (fn) => { for (const v of [desktop, phone]) { await page.setViewportSize(v); await fn(v); } await page.setViewportSize(desktop); };
  const theme = async () => { if (dark) { await page.evaluate(() => localStorage.setItem('ledger-theme', 'dark')); await page.reload(); } };

  try {
    await login('john');
    await theme();

    // Two charges fit the Target receipt: same card, same amount, two days.
    const receipts = (await api('GET', '/receipts')).body.data;
    const target = receipts.find((r) => r.storeName === 'TARGET');
    const unreadable = receipts.find((r) => r.reason === 'unreadable');
    assert(target && unreadable, 'the demo receipts are present');
    const accounts = (await api('GET', '/accounts')).body.data;
    const visa = accounts.find((a) => a.last_four === '7733') ?? accounts[0];
    const cat = (await api('GET', '/categories')).body.data[0];
    const make = async (date) => (await api('POST', '/transactions', { accountId: visa.id, date, description: 'TARGET 00028456', amount: 25.7, categoryId: cat.id })).body.data;
    const first = await make(target.purchaseDate), second = await make(new Date(Date.parse(target.purchaseDate) + 86400000).toISOString().slice(0, 10));

    // ── Inbox
    await page.goto(`${url}/receipts`);
    await page.getByRole('heading', { name: 'Needs you', exact: true }).waitFor();
    const needs = await page.locator('section[aria-label="Needs you"] [role="link"]').count();
    assert.equal(needs, 2, 'Target (pick) and the unreadable photo need the person');
    assert(await page.getByRole('link', { name: /Receipts.*2/ }).first().isVisible().catch(() => true));
    await sizes(() => shot('inbox-all'));

    await page.getByRole('button', { name: /Status/ }).click();
    await page.getByRole('radio', { name: /Set aside/ }).waitFor();
    await shot('inbox-status');
    await page.getByRole('radio', { name: /Set aside/ }).click();
    await rowsShown(1);
    await shot('inbox-aside');
    await page.getByRole('button', { name: /Set aside/ }).first().click();
    await page.getByRole('radio', { name: /All receipts/ }).click();
    await page.locator('section[aria-label="Needs you"]').waitFor();
    await page.getByPlaceholder('Search store, date or total').fill('publix');
    await rowsShown(1);
    await page.getByPlaceholder('Search store, date or total').fill('');

    // ── Receipt page: two charges fit, nothing preselected
    await page.locator('[role="link"]', { hasText: 'TARGET' }).click();
    await page.getByRole('heading', { name: 'Pick the charge' }).waitFor().catch(() => page.getByText('Pick the charge').first().waitFor());
    const radios = page.getByRole('radio');
    assert.equal(await radios.count(), 2);
    assert.equal(await page.locator('[role="radio"][aria-checked="true"]').count(), 0, 'nothing is preselected');
    assert(await page.getByRole('button', { name: 'Attach to this charge' }).isDisabled());
    await sizes(() => shot('receipt-pick'));
    await radios.nth(1).click();
    await page.getByRole('button', { name: 'Attach to this charge' }).click();
    await page.getByText('Receipt attached').first().waitFor();
    await page.getByText('Matched', { exact: true }).first().waitFor();
    assert.equal((await api('GET', `/receipts/${target.id}`)).body.data.match.transactionId, second.id ?? second, 'the picked charge is the linked one');
    await sizes(() => shot('receipt-matched'));

    // ── Transactions: the row tag and the Receipt section
    await page.goto(`${url}/transactions?search=TARGET`);
    await page.getByLabel('Has a receipt').first().waitFor();
    await sizes(() => shot('txn-receipt-row'));
    await page.locator('[data-row-id]', { has: page.getByLabel('Has a receipt') }).first().getByText(/Visa \(7733\)/).click();
    await page.getByText('View picture').waitFor();
    await shot('txn-receipt');
    await page.getByRole('button', { name: 'Unmatch' }).click();
    await page.getByRole('button', { name: 'Unmatch?' }).click();
    await page.getByText('Receipt unmatched').first().waitFor();
    assert.equal((await api('GET', `/receipts/${target.id}`)).body.data.match, null, 'Unmatch put the receipt back');
    await page.getByText('one in your inbox fits this charge').first().waitFor();
    await shot('txn-none');

    // ── Unreadable receipt: type the details, which makes it usable
    await page.goto(`${url}/receipts/${unreadable.id}`);
    await page.getByText('Couldn’t read this photo').first().waitFor();
    await sizes(() => shot('receipt-unread'));
    await page.getByRole('button', { name: 'Type the details' }).click();
    await page.getByLabel('Store').fill('Corner Cafe');
    await page.locator('input[type="date"]').fill(unreadable.createdAt.slice(0, 10));
    await page.getByPlaceholder('$0.00').first().fill('12.40');
    await shot('receipt-edit');
    await page.getByRole('button', { name: 'Save' }).click();
    await page.getByText('Receipt updated').first().waitFor();
    assert.equal((await api('GET', `/receipts/${unreadable.id}`)).body.data.storeName, 'Corner Cafe');

    // ── Waiting, delete
    await page.goto(`${url}/receipts`);
    await page.locator('[role="link"]', { hasText: 'PUBLIX' }).click();
    await page.getByText('Waiting for the bank').first().waitFor();
    await sizes(() => shot('receipt-waiting'));
    await page.getByRole('button', { name: 'Set aside' }).click();
    await page.getByText('Receipt set aside').first().waitFor();
    await page.getByText('Bring back').waitFor();
    await page.getByRole('button', { name: 'Delete receipt' }).click();
    await page.getByRole('button', { name: 'Delete for good?' }).click();
    await page.waitForURL(`${url}/receipts`);

    // ── Settings
    await page.goto(`${url}/settings?panel=receipts`);
    await page.getByText('Built-in reader').waitFor();
    await sizes(() => shot('settings-receipts'));

    // ── The limited member can edit transactions, so the entry is there
    await login('member');
    await theme();
    await page.goto(`${url}/receipts`);
    await page.getByRole('heading', { name: /Set aside|Needs you|Waiting/ }).first().waitFor();
    await shot('member-inbox');
    assert.equal(await page.getByRole('button', { name: 'Add receipt' }).count() > 0, true, 'a member with Edit transactions can add');

    assert.deepEqual(errors, [], 'no page errors');
    console.log('receipt screens journey: PASS');
  } catch (e) {
    await page.screenshot({ path: path.join(output, 'failure.png') }).catch(() => {});
    throw e;
  } finally {
    await browser.close();
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
