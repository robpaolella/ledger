/** #457: the same receipt can be captured in one shot or reviewed in ordered
 * sections before upload. The native picker boundary is exercised with files;
 * Chromium's synthetic video device is not an iPhone/Android camera test. */
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { chromium } = require('playwright-core');
const sharp = require('sharp');
const root = path.resolve(__dirname, '..');
const fixture = path.join(root, 'packages/server/test/fixtures/receipts/target-clean.png');
const phone = { width: 390, height: 844 }, desktop = { width: 1440, height: 900 };

async function main() {
  const [source, output] = process.argv.slice(2);
  assert(source && output, 'Pass a running verify-ledger evidence folder and a fresh output folder.');
  const evidence = path.resolve(source);
  const doctor = JSON.parse(execFileSync(process.execPath, ['.pi/skills/verify-ledger/run.mjs','doctor',evidence], {cwd:root,encoding:'utf8'}));
  const record = JSON.parse(await fs.readFile(path.join(evidence, 'run.json'), 'utf8'));
  assert.equal(record.owner, root, 'Use a verify-ledger launch from this checkout');
  assert.equal(doctor.status, 'PASS'); assert.match(doctor.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  const local = doctor.url, http = local.replace('127.0.0.1','receipts.test');
  const outputParent = await fs.realpath(path.dirname(path.resolve(output)));
  assert(path.isAbsolute(output) && outputParent !== root && !outputParent.startsWith(root + path.sep) && !path.join(outputParent,path.basename(output)).split(path.sep).includes('data'), 'Keep evidence outside the checkout and data folders');
  await fs.mkdir(output);
  const tmp = await fs.mkdtemp(path.join(process.env.CAPTURE_TMP || os.tmpdir(), 'receipt-camera-'));
  let browser;
  try {
    const receipt = await sharp(fixture).resize(300,500).png().toBuffer();
    const frame = await sharp({create:{width:1280,height:720,channels:3,background:'#525859'}}).composite([{input:receipt,gravity:'center'}]).greyscale().raw().toBuffer();
    const y4m = path.join(tmp,'receipt.y4m');
    await fs.writeFile(y4m,Buffer.concat([Buffer.from('YUV4MPEG2 W1280 H720 F10:1 Ip A1:1 C420jpeg\nFRAME\n'),frame,Buffer.alloc(1280*720/2,128)]));
    browser = await chromium.launch({channel:'chrome',args:['--no-proxy-server','--host-resolver-rules=MAP receipts.test 127.0.0.1','--use-fake-device-for-media-stream',`--use-file-for-fake-video-capture=${y4m}`]});
    const dark = process.env.CAPTURE_THEME === 'dark';
    const context = await browser.newContext({viewport:phone,colorScheme: dark ? 'dark' : 'light'});
    const page = await context.newPage(); page.setDefaultTimeout(12000);
    const btn = name => page.getByRole('button',{name,exact:true});
    async function shot(name) {
      await page.evaluate(async () => { await document.fonts.ready; await Promise.all([...document.images].filter(i => i.complete && i.naturalWidth).map(i => i.decode().catch(()=>{}))); });
      await page.screenshot({path:path.join(output,`${dark ? name.replace(/light|dark/g,x=>x==='light'?'dark':'light') : name}.png`),animations:'disabled',fullPage:true});
    }
    async function login(url, user) {
      await page.goto(`${url}/login`); await page.locator('input[autocomplete="username"]').fill(user);
      await page.locator('input[autocomplete="current-password"]').fill('password1'); await btn('Sign in').click();
      await page.waitForURL(`${url}/`); await page.getByText('Dashboard',{exact:true}).first().waitFor({state:'attached'});
    }
    async function entry(url) { await page.goto(`${url}/?addReceipt=1`); await page.getByRole('dialog',{name:'Add a receipt',exact:true}).waitFor(); }
    async function save(click) {
      const saved = page.waitForResponse(r => r.url().endsWith('/api/receipts') && r.request().method()==='POST'); await click();
      const response = await saved, body = await response.json(); assert.equal(response.status(),201,JSON.stringify(body.refused || body.error));
      return body.data;
    }
    async function read(id) {
      return page.evaluate(async id => { const r = await fetch(`/api/receipts/${id}`,{headers:{Authorization:`Bearer ${localStorage.getItem('token')}`}}); if(!r.ok) throw Error('Could not reopen receipt'); const {data}=await r.json(); return data.files.map(f=>[f.page,f.width,f.missing]); },id);
    }
    await login(local,'john'); await context.grantPermissions(['camera'],{origin:local}); await entry(local);
    await shot('phone-light-entry'); await btn('Take photo Ledger shows you how. Long receipts go in sections.').click();
    await page.waitForFunction(()=>document.querySelector('video')?.readyState >= 2);
    await page.setViewportSize({width:844,height:390});
    assert.equal(await page.getByRole('dialog',{name:'Receipt camera'}).count(),1,'Rotating an open phone camera must not switch to file upload');
    await page.setViewportSize(phone);
    const interrupted = await page.locator('video').evaluateHandle(v => v.srcObject.getVideoTracks()[0]);
    await page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pagehide')));
    assert.equal(await interrupted.evaluate(t=>t.readyState),'ended','Release the camera when the page hides');
    await page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pageshow')));
    await page.waitForFunction(()=>document.querySelector('video')?.srcObject?.getVideoTracks()[0]?.readyState==='live');
    const track = await page.locator('video').evaluateHandle(v => v.srcObject.getVideoTracks()[0]);
    await page.waitForFunction(()=>document.querySelector('video')?.readyState >= 2);
    await page.getByText('Hold steady, then tap the shutter',{exact:true}).waitFor(); await shot('phone-live-one'); await btn('Take photo').click(); await page.getByAltText('Photo to check').waitFor();
    assert.equal(await track.evaluate(t=>t.readyState),'ended'); await shot('phone-check-one'); await btn('Retake').click();
    await btn('Take photo').click(); const one = await save(()=>page.getByRole('button',{name:/^Use (photo|anyway)$/}).click());
    assert.equal(one.receipts.length,1); await page.getByText('1 receipt added. Reading it now.').waitFor(); await shot('phone-done');
    await page.reload(); assert.deepEqual((await read(one.receipts[0].id)).map(f=>[f[0],f[2]]),[[0,false]]);
    const lines=Array.from({length:23},(_,i)=>`<text x="464" y="${i*33+20}" font-family="monospace" font-size="16">${i===2?'OAK STREET MARKET':['Tea          3.00','Oats         1.50','Milk         3.00','Coffee       6.00','Apples       2.00'][i%5]}</text>`).join('');
    const longFrame=await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720"><rect width="100%" height="100%" fill="#525859"/><rect x="452" width="376" height="720" fill="white"/>${lines}</svg>`)).greyscale().removeAlpha().raw().toBuffer();
    await fs.writeFile(y4m,Buffer.concat([Buffer.from('YUV4MPEG2 W1280 H720 F10:1 Ip A1:1 C420jpeg\nFRAME\n'),longFrame,Buffer.alloc(1280*720/2,128)]));
    await entry(local); await btn('Take photo Ledger shows you how. Long receipts go in sections.').click(); await btn('Long receipt').click();
    await btn('Take photo').click(); await page.getByRole('button',{name:/^Use (section|anyway)$/}).click();
    await page.getByAltText('Bottom lines of the preceding section').waitFor(); await page.waitForFunction(()=>document.querySelector('video')?.readyState >= 2); await page.getByText('Finish when TOTAL and the card line are in',{exact:true}).waitFor(); await shot('phone-live-overlap');
    assert.equal(await btn('Long receipt').getAttribute('aria-pressed'),'true','Keep modes visible after the first section');
    await btn('One photo').click(); await page.getByRole('dialog',{name:'Switch to One photo?'}).waitFor(); await shot('phone-switch-confirm');
    await btn('Keep sections').click(); await page.getByAltText('Bottom lines of the preceding section').waitFor();
    await page.waitForFunction(()=>document.querySelector('video')?.srcObject?.getVideoTracks()[0]?.readyState==='live');
    const second = await page.locator('video').evaluateHandle(v=>v.srcObject?.getVideoTracks()[0]); await btn('Review').click();
    assert.equal(await second.evaluate(t=>t?.readyState),'ended'); await btn('Close').click();
    await shot('phone-keep-draft'); await btn('Continue review').click(); await page.getByRole('dialog',{name:'One receipt, 1 section'}).waitFor();
    await btn('Close').click(); await btn('Discard photos').click(); await btn('Confirm discard?').click();
    await page.getByRole('dialog').waitFor({state:'hidden'});
    const cdp=await context.newCDPSession(page);
    const {targetInfo}=await cdp.send('Target.getTargetInfo');
    await cdp.send('Browser.setPermission',{origin:local,permission:{name:'camera'},setting:'denied',browserContextId:targetInfo.browserContextId});
    await entry(local); await btn('Take photo Ledger shows you how. Long receipts go in sections.').click();
    await page.getByRole('dialog',{name:'Camera is off for Ledger'}).waitFor(); await shot('phone-denied'); await btn('Use the camera app instead').click();
    await page.getByRole('dialog',{name:'Take a readable photo'}).waitFor(); await btn('Close').click();
    await login(http,'member'); assert.equal(await page.evaluate(()=>isSecureContext),false);
    await page.setViewportSize(desktop); await page.getByTitle(dark ? 'Light mode' : 'Dark mode',{exact:true}).click(); await page.setViewportSize(phone);
    await entry(http); assert.equal(await page.locator('html').evaluate(el=>el.classList.contains('dark')),!dark); await shot('phone-dark-entry');
    await btn('Take photo Ledger shows you how. Long receipts go in sections.').click(); await btn('Long receipt').click(); await shot('phone-dark-coach');
    const sections = [];
    for (const [index,lines] of [
      ['Top',['OAK STREET MARKET','SAMPLE RECEIPT','Whole milk       3.00','Cheddar cheese   4.00']],
      ['Middle',['Whole milk       3.00','Cheddar cheese   4.00','Soap             2.00','Crackers         3.00']],
      ['Last',['Soap             2.00','Crackers         3.00','TOTAL           12.00','VISA ****7733   12.00']],
      ['Retake',['Whole milk       3.00','Cheddar cheese   4.00','Soap             2.00','Crackers         3.00']],
    ].entries()) {
      const [name,ends]=lines, width=430+index;
      const items=Array.from({length:19},(_,i)=>['Bread','Apples','Tea','Oats','Carrots','Lentils','Yogurt'][i%7]+'              '+(i%4+1)+'.00');
      const rows=[...ends.slice(0,2), ...items, ...ends.slice(-2)];
      const picture=Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="720"><rect width="100%" height="100%" fill="white"/>${rows.map((r,i)=>`<text x="18" y="${28+i*31}" font-size="23" font-family="monospace">${r}</text>`).join('')}</svg>`);
      sections.push({name:name+'.png',mimeType:'image/png',buffer:await sharp(picture).png().toBuffer()});
    }
    async function pickNative(file) {
      const [picker]=await Promise.all([page.waitForEvent('filechooser'),btn('Open camera').click()]);
      assert.equal(await picker.element().getAttribute('capture'),'environment'); await picker.setFiles(file);
      await page.getByAltText('Photo to check').waitFor(); await page.getByRole('button',{name:/^Use (section|anyway)$/}).click();
    }
    await pickNative(sections[0]); await page.getByAltText('Bottom lines of section 1').waitFor(); await shot('phone-dark-coach-overlap');
    await btn('Long receipt').click(); assert.equal(await btn('Long receipt').getAttribute('aria-pressed'),'true');
    await btn('One photo').click(); await btn('Discard and switch').click(); await btn('Confirm discard?').click();
    assert.equal(await btn('One photo').getAttribute('aria-pressed'),'true'); assert.equal(await btn('Review 1 section').count(),0);
    await btn('Long receipt').click(); await pickNative(sections[0]);
    await pickNative(sections[1]); await pickNative(sections[2]); await btn('Review 3 sections').click();
    const thumbnails=()=>page.locator('ol img').evaluateAll(imgs=>imgs.map(i=>i.src)); const [top,middle,last]=await thumbnails();
    await btn('Move section 3 up').click(); assert.deepEqual(await thumbnails(),[top,last,middle]); await btn('Move section 2 down').click(); assert.deepEqual(await thumbnails(),[top,middle,last]); await btn('Retake section 2').click();
    await page.getByAltText('Bottom lines of section 1').waitFor(); await pickNative(sections[3]);
    await btn('Remove section 3').click(); await btn('Add another section').click(); await pickNative(sections[2]); await btn('Review 3 sections').click();
    await shot('phone-dark-review'); await page.getByAltText('Bottom of last section').scrollIntoViewIfNeeded(); await shot('phone-dark-review-ends'); const long = await save(()=>btn('Done, use 1 receipt').click()); assert.equal(long.receipts.length,1);
    assert.deepEqual(long.accepted.map(f=>f.name),['Top.png','Retake.png','Last.png']); await page.reload();
    assert.deepEqual(await read(long.receipts[0].id),[[0,430,false],[1,433,false],[2,432,false]]);
    await page.setViewportSize(desktop); await entry(http); assert.equal(await btn('Take photo').count(),0); await shot('desktop-dark-entry'); await btn('Close').click();
    await page.getByTitle(dark ? 'Dark mode' : 'Light mode',{exact:true}).click(); await entry(http); await shot('desktop-light-entry');
    const posts=[]; page.on('request',r=>{if(r.url().endsWith('/api/receipts') && r.method()==='POST') posts.push(r);});
    const [chooser]=await Promise.all([page.waitForEvent('filechooser'),btn('Choose files').click()]);
    await chooser.setFiles(['image-only.pdf','sample.heic','target-blurred.jpg'].map(n=>path.join(path.dirname(fixture),n)));
    await page.locator('label').filter({hasText:'image-only.pdf'}).click(); await page.locator('label').filter({hasText:'sample.heic'}).click();
    assert.equal(await page.getByRole('checkbox',{checked:true}).count(),2); await btn('Combine into one receipt').click(); await btn('Separate').click();
    assert.equal(await page.getByRole('checkbox').count(),3);
    await page.locator('label').filter({hasText:'image-only.pdf'}).click(); await page.locator('label').filter({hasText:'sample.heic'}).click(); await btn('Combine into one receipt').click();
    await page.locator('label').filter({hasText:'target-blurred.jpg'}).locator('img').evaluate(i=>i.decode()); await shot('desktop-grouped-files');
    assert.equal(posts.length,0,'Choosing, grouping and separating must not upload anything before Add');
    const batches=[]; page.on('response',r=>{if(r.url().endsWith('/api/receipts') && r.request().method()==='POST') batches.push(r.json());});
    let sendLast; const lastAllowed=new Promise(resolve=>{sendLast=resolve;}); let uploads=0;
    await page.route('**/api/receipts',async route=>{if(route.request().method()==='POST' && ++uploads===2) await lastAllowed; await route.continue();});
    await btn('Add 2 receipts').click();
    try {
      const list=page.getByRole('list',{name:'Files being added'}); await list.getByText('Uploaded · reading',{exact:false}).waitFor();
      assert.equal(await list.getByRole('progressbar').count(),2);
      assert.equal(await list.getByRole('progressbar',{name:'Upload progress: image-only.pdf, sample.heic'}).getAttribute('value'),'100');
      await list.getByText('target-blurred.jpg',{exact:true}).waitFor(); await shot('desktop-upload-progress');
    } finally {sendLast();}
    await page.getByText('2 receipts added. Reading them now.').waitFor(); const stored=await Promise.all(batches);
    assert.deepEqual(stored.map(r=>r.data.receipts[0].files.map(f=>f.kind)),[['pdf','jpeg'],['jpeg']]);
    await entry(http); await page.locator('input[aria-label="Receipt files"]').setInputFiles(path.join(path.dirname(fixture),'sample.heic')); await btn('Add 1 receipt').click();
    await page.getByText(/already in Receipts/).waitFor(); console.log('PASS: guided capture, track cleanup, denial, native file input, ordered retake/remove/reorder, persistent pages, themes, grouped PDF/HEIC/JPEG and duplicate refusal.');
  } finally { await browser?.close(); await fs.rm(tmp,{recursive:true,force:true}); }
}
main().catch(e=>{console.error(e.message); process.exitCode=1;});
