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
  const errors = [];
  let context = null, page = null;

  async function shot(name) {
    await page.evaluate(async () => { await document.fonts.ready; await Promise.all([...document.images].filter((i) => i.complete && i.naturalWidth).map((i) => i.decode().catch(() => {}))); });
    await page.waitForTimeout(250);
    await page.screenshot({ path: path.join(output, `${name}-${dark ? 'dark' : 'light'}-${page.viewportSize().width}.png`), animations: 'disabled', fullPage: false });
  }
  // Each person signs in in a browser context of their own, so nothing from the last sign-in can race the next one.
  async function login(user, role) {
    if (context) await context.close();
    context = await browser.newContext({ viewport: desktop, colorScheme: dark ? 'dark' : 'light' });
    page = await context.newPage();
    page.setDefaultTimeout(12000);
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(`${url}/login`);
    await page.locator('input[autocomplete="username"]').fill(user);
    await page.locator('input[autocomplete="current-password"]').fill('password1');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.waitForURL(`${url}/`);
    assert.equal((await api('GET', '/auth/me')).body.data.role, role, `signed in as ${user}`);
  }
  const token = () => page.evaluate(() => localStorage.getItem('token'));
  async function api(method, p, body) {
    const t = await token();
    const res = await fetch(`${url}/api${p}`, { method, headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  }
  // Fails when the badge is missing or shows another number.
  const badgeShows = (n) => page.waitForFunction((want) => [...document.querySelectorAll('a[href="/receipts"]')]
    .some((a) => a.textContent.replace(/\s+/g, '') === `Receipts${want}`), n);
  const rowsShown = (n) => page.waitForFunction((want) => document.querySelectorAll('[role="link"]').length === want, n);
  const sizes = async (fn) => { for (const v of [desktop, phone]) { await page.setViewportSize(v); await fn(v); } await page.setViewportSize(desktop); };
  const theme = async () => { if (dark) { await page.evaluate(() => localStorage.setItem('ledger-theme', 'dark')); await page.reload(); } };

  try {
    await login('john', 'owner');
    await theme();

    const receipts = (await api('GET', '/receipts')).body.data;
    const target = receipts.find((r) => r.storeName === 'TARGET');
    const publix = receipts.find((r) => r.storeName === 'PUBLIX');
    const unreadable = receipts.find((r) => r.reason === 'unreadable');
    assert(target && publix && unreadable, 'the demo receipts are present');
    // The sample bank data is dated from today, so on some days it holds a charge that happens to fit a sample
    // receipt. Those are removed so the only charges that fit are the two this journey adds for Target.
    for (const r of [target, publix]) {
      for (const c of (await api('GET', `/receipts/${r.id}/candidates`)).body.data) {
        assert.equal((await api('DELETE', `/transactions/${c.transactionId}`)).status, 200);
      }
    }
    // Two charges fit the Target receipt: same card, same amount, two days.
    const accounts = (await api('GET', '/accounts')).body.data;
    const visa = accounts.find((a) => a.last_four === '7733') ?? accounts[0];
    const cat = (await api('GET', '/categories')).body.data[0];
    const make = async (date) => (await api('POST', '/transactions', { accountId: visa.id, date, description: 'TARGET 00028456', amount: 25.7, categoryId: cat.id })).body.data;
    await make(target.purchaseDate);
    const second = await make(new Date(Date.parse(target.purchaseDate) + 86400000).toISOString().slice(0, 10));
    const stage = async (r) => (await api('GET', `/receipts/${r.id}`)).body.data.reason;
    assert.equal(await stage(target), 'pick');
    assert.equal(await stage(publix), 'waiting_for_bank');
    const needIds = (await api('GET', '/receipts?stage=needs')).body.data.map((r) => r.id).sort();
    assert.deepEqual(needIds, [target.id, unreadable.id].sort(), 'Target (pick) and the unreadable photo need the person');

    // ── Inbox
    await page.goto(`${url}/receipts`);
    const needsYou = page.locator('section[aria-label="Needs you"]');
    await needsYou.locator('[role="link"]', { hasText: 'TARGET' }).waitFor();
    await needsYou.locator('[role="link"]', { hasText: 'Unreadable photo' }).waitFor();
    await badgeShows(needIds.length);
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
    // The approved matched card (design/457-receipts) ends with Change match and Unmatch, and offers no search by the charge's description.
    await page.getByRole('button', { name: 'Change match' }).waitFor();
    await page.getByRole('button', { name: 'Unmatch', exact: true }).waitFor();
    assert.equal(await page.getByRole('link', { name: 'See it in Transactions' }).count(), 0, 'the matched card has no Transactions search link');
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
    // The approved Correct state (design/457-receipts): the status card steps aside, and Cancel and Save sit beside What Ledger read.
    await sizes(async () => {
      assert.equal(await page.getByText('Couldn’t read this photo').count(), 0, 'the status card steps aside while correcting');
      const title = await page.getByText('What Ledger read', { exact: true }).boundingBox();
      for (const name of ['Cancel', 'Save']) {
        const b = await page.getByRole('button', { name, exact: true }).boundingBox();
        assert.ok(b.y < title.y + title.height && b.y + b.height > title.y, `${name} sits beside What Ledger read`);
      }
    });
    await shot('receipt-edit');
    await page.getByRole('button', { name: 'Save' }).click();
    await page.getByText('Receipt updated').first().waitFor();
    assert.equal((await api('GET', `/receipts/${unreadable.id}`)).body.data.storeName, 'Corner Cafe');

    // ── Waiting, delete
    await page.goto(`${url}/receipts`);
    await page.locator('section[aria-label="Waiting for the bank"] [role="link"]', { hasText: 'PUBLIX' }).click();
    await page.getByText('Waiting for the bank').first().waitFor();
    await sizes(() => shot('receipt-waiting'));
    await page.getByRole('button', { name: 'Set aside' }).click();
    await page.getByText('Receipt set aside').first().waitFor();
    await page.getByText('Bring back').waitFor();
    await page.getByRole('button', { name: 'Delete receipt' }).click();
    await page.getByRole('button', { name: 'Delete for good?' }).click();
    await page.waitForURL(`${url}/receipts`);

    // ── A saved PDF has no preview picture: it shows as a PDF tile, never a broken picture, and its
    // receipt page saves the uploaded file itself without opening it in a tab; the photos beside it
    // still draw.
    const pdfBytes = await fs.readFile(path.join(root, 'packages/server/test/fixtures/receipts/image-only.pdf'));
    const form = new FormData();
    form.append('files', new Blob([pdfBytes], { type: 'application/pdf' }), 'image-only.pdf');
    const added = await fetch(`${url}/api/receipts`, { method: 'POST', headers: { Authorization: `Bearer ${await token()}` }, body: form });
    assert.equal(added.status, 201, 'the PDF uploads');
    const [pdfReceipt] = (await added.json()).data.receipts;
    assert.deepEqual(pdfReceipt.files.map((f) => f.kind), ['pdf'], 'the upload answers with the PDF as its own receipt');
    const picturesDrawn = () => page.waitForFunction(() => {
      const imgs = [...document.querySelectorAll('img')];
      return imgs.length > 0 && imgs.every((i) => i.complete && i.naturalWidth > 0);
    });
    await page.goto(`${url}/receipts`);
    await page.locator('[role="link"]', { hasText: 'PDF' }).first().waitFor();
    await picturesDrawn();
    await sizes(() => shot('inbox-pdf'));
    const receiptUrl = `${url}/receipts/${pdfReceipt.id}`;
    await page.goto(receiptUrl);
    const download = page.getByRole('button', { name: 'Download PDF' });
    await download.waitFor();
    await page.waitForLoadState('networkidle');
    assert.equal(await page.evaluate(() => [...document.images].filter((i) => i.complete && i.naturalWidth === 0).length), 0, 'no broken picture on the PDF receipt');
    assert.equal(await page.locator('a[href^="blob:"]').count(), 0, 'no link to the file that could open it in a tab');
    await sizes(() => shot('receipt-pdf'));
    const tabs = context.pages().length;
    const [saved] = await Promise.all([page.waitForEvent('download'), download.click()]);
    assert.equal(saved.suggestedFilename(), `receipt-${pdfReceipt.id}-page-1.pdf`);
    assert((await fs.readFile(await saved.path())).equals(pdfBytes), 'Download PDF saves the exact file that was uploaded');
    assert.equal(context.pages().length, tabs, 'Download PDF opens no tab');
    assert.equal(page.url(), receiptUrl, 'Download PDF leaves the receipt page in place');

    // ── Two photos of one receipt that hold nothing to read (plain paper). The approved inbox row and page
    // (design/457-receipts) call it "Unreadable photo", and the page says "2 photos · added <time>" under
    // its title and "2 photos, one receipt" beside the page strip.
    const blankId = await page.evaluate(async () => {
      const paper = (shade) => new Promise((done) => {
        const c = Object.assign(document.createElement('canvas'), { width: 420, height: 640 });
        const g = c.getContext('2d'); g.fillStyle = shade; g.fillRect(0, 0, c.width, c.height);
        c.toBlob(done, 'image/png');
      });
      const body = new FormData();
      body.append('files', await paper('#f1efe8'), 'page-1.png');
      body.append('files', await paper('#e9e5da'), 'page-2.png');
      body.append('combine', 'true');
      const res = await fetch('/api/receipts', { method: 'POST', headers: { Authorization: `Bearer ${localStorage.getItem('token')}` }, body });
      return res.status === 201 ? (await res.json()).data.receipts[0].id : `upload answered ${res.status}`;
    });
    assert.equal(typeof blankId, 'number', String(blankId));
    let blank;
    for (let i = 0; i < 120; i++) {
      blank = (await api('GET', `/receipts/${blankId}`)).body.data;
      if (blank.reason !== 'reading') break;
      await page.waitForTimeout(500);
    }
    assert.deepEqual([blank.files.length, blank.reason, blank.storeName], [2, 'unreadable', null], 'two blank photos make one unreadable receipt');
    // The PDF above is unreadable too, so the row is told apart by its photo count.
    await page.goto(`${url}/receipts`);
    await page.getByRole('link', { name: 'Unreadable photo, Couldn’t read this photo', exact: true }).filter({ hasText: '2 photos · added' }).waitFor();
    await page.goto(`${url}/receipts/${blankId}`);
    await page.getByText('Couldn’t read this photo').first().waitFor();
    await sizes(async () => {
      assert.ok(await page.getByText('Unreadable photo', { exact: true }).count() > 0, 'the page is titled Unreadable photo');
      assert.equal(await page.getByText('Unreadable photos').count(), 0, 'no plural title');
      await page.getByText(/^2 photos · added [A-Z][a-z]{2} \d{1,2}, \d{1,2}:\d{2}\s[AP]M$/).waitFor();
      const label = await page.getByText('2 photos, one receipt', { exact: true }).boundingBox();
      const strip = await page.getByRole('button', { name: 'Page 2', exact: true }).boundingBox();
      assert.ok(label && label.y < strip.y + strip.height && label.y + label.height > strip.y, '2 photos, one receipt sits beside the page strip');
      await shot('receipt-unread-pages');
    });
    assert.equal((await api('DELETE', `/receipts/${blankId}`)).status, 200, 'the two-photo receipt is deleted again');

    // ── Settings
    await page.goto(`${url}/settings?panel=receipts`);
    // Exact: the Local AI model row also names the built-in reader.
    await page.getByText('Built-in reader', { exact: true }).waitFor();
    await sizes(() => shot('settings-receipts'));

    // ── The limited member can edit transactions, so the entry is there
    await login('member', 'member');
    await theme();
    await page.goto(`${url}/receipts`);
    await page.getByRole('heading', { name: /Set aside|Needs you|Waiting/ }).first().waitFor();
    await shot('member-inbox');
    assert.equal(await page.getByRole('button', { name: 'Add receipt' }).count() > 0, true, 'a member with Edit transactions can add');

    assert.deepEqual(errors, [], 'no page errors');
    console.log('receipt screens journey: PASS');
  } catch (e) {
    if (page) await page.screenshot({ path: path.join(output, 'failure.png') }).catch(() => {});
    throw e;
  } finally {
    await browser.close();
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
