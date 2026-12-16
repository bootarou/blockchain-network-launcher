import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { Hash256, PrivateKey } from './sdk/javascript/src/CryptoTypes.js';
import { SymbolFacade } from './sdk/javascript/src/facade/SymbolFacade.js';
import { Network } from './sdk/javascript/src/symbol/Network.js';
import TransactionFactory from './sdk/javascript/src/symbol/TransactionFactory.js';
import { iVrfKeyTree } from './sdk/javascript/src/symbol/iVrf.js';
import * as sc from './sdk/javascript/src/symbol/models.js';
import { chromium } from './node_modules/playwright/index.mjs';

assert.equal(process.env.GITHUB_ACTIONS, 'true');
assert(process.env.BNL_TEST_PASSWORD, 'missing ephemeral chain password');
let stage = 'chain identity';
const rest = 'http://127.0.0.1:3000';
const manager = 'http://127.0.0.1:4000';
const explorer = 'http://127.0.0.1:8090';
async function request(origin, path, init) {
 const r = await fetch(origin + path, { ...init, signal: AbortSignal.timeout(15_000) });
 return { status: r.status, data: await r.json().catch(() => null) };
}
async function run() {
 const config = await readFile(process.argv[2], 'utf8');
 const property = name => new RegExp('^' + name + '\\s*=\\s*(.+)$', 'm').exec(config)?.[1].trim();
 const depth = Number(property('iVrfTreeDepth'));
 assert(depth >= 1 && depth <= 20, 'missing or invalid iVRF depth');
 const epoch = Number.parseInt(property('epochAdjustment'), 10);
 assert(epoch > 0, 'missing network epoch');
 const net = await request(rest, '/network/properties');
 assert.equal(net.status, 200);
 const { status, data: keys } = await request(manager, '/api/addresses/decrypt', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ password: process.env.BNL_TEST_PASSWORD }),
 });
 assert.equal(status, 200, 'could not read isolated fixture');
 assert(keys.nemesisGenerationHashSeed && keys.nemesisGenerationHashSeed.toUpperCase() === net.data.network.generationHashSeed.toUpperCase(), 'test chain hash mismatch');
 stage = 'SDK funded signer selection';
 const info = await request(rest, '/node/info');
 if (info.status !== 200) throw Error('node info HTTP ' + info.status);
 const identifier = info.data.networkIdentifier;
 assert([168, 152, 120].includes(identifier), 'unexpected network identifier');
 const network = new Network('pqc-rc1-ci', identifier, new Date(epoch * 1000), new Hash256(keys.nemesisGenerationHashSeed));
 const facade = new SymbolFacade(network);
 const currency = property('currencyMosaicId')?.replaceAll("'", '').replace(/^0x/i, '').toUpperCase();
 assert(/^[0-9A-F]{16}$/.test(currency), 'invalid currency ID');
 const accounts = keys.mosaics.find(m => m.name === 'currency')?.accounts ?? [];
 let account;
 const tested = [];
 for (const candidate of accounts) {
  if (typeof candidate.privateKey !== 'string' || !/^[0-9a-f]{64}$/i.test(candidate.privateKey)) continue;
  const signer = facade.createAccount(new PrivateKey(candidate.privateKey));
  assert(signer.publicKey.toString() === candidate.publicKey.toUpperCase(), 'fixture public key mismatch');
  const response = await request(rest, '/accounts/' + signer.address);
  tested.push(response.status);
  const data = response.data?.account;
  const hasCurrency = data?.mosaics?.some(m => String(m.id).toUpperCase() === currency && BigInt(m.amount) > 0n);
  if (!hasCurrency || data.supplementalPublicKeys?.nextVrf) continue;
  account = signer;
  if (!data.supplementalPublicKeys?.vrf) break;
 }
 if (!account) throw Error('no funded signer; HTTP ' + tested.join(','));
 const readAccount = async () => {
  const r = await request(rest, '/accounts/' + account.address);
  if (r.status !== 200) throw Error('account HTTP ' + r.status);
  return r.data.account.supplementalPublicKeys;
 };
 const root = () => new iVrfKeyTree(PrivateKey.random().bytes, depth).root;
 async function send(type, fields, expectedType) {
  const tx = facade.createTransactionFromTypedDescriptor({ toMap: () => ({ type: type + '_transaction_v1', ...fields }) },
    account.publicKey, 1000, 300);
  TransactionFactory.attachSignature(tx, account.signTransaction(tx));
  assert(facade.verifyTransaction(tx, tx.signature), 'local transaction verification failed');
  const announcement = await request(rest, '/transactions', {
   method: 'PUT', headers: { 'content-type': 'application/json' }, body: TransactionFactory.toJson(tx),
  });
  if (announcement.status !== 202) throw Error('announcement HTTP ' + announcement.status);
  const hash = facade.hashTransaction(tx).toString();
  for (let attempt = 0; attempt < 110; attempt++) {
   const response = await request(rest, '/transactionStatus/' + hash);
   if (response.data?.group === 'failed') {
    const code = String(response.data.code ?? '');
    throw Error(/^Failure_[a-zA-Z0-9_]+$/.test(code) ? code : 'transaction rejected');
   }
   if (response.data?.group === 'confirmed') {
    const stored = await request(rest, '/transactions/confirmed/' + hash);
    if (stored.status !== 200) throw Error('confirmed transaction HTTP ' + stored.status);
    assert(stored.data.transaction.type === (expectedType ?? tx.type.value), 'confirmation type mismatch');
    return hash;
   }
   await delay(1200);
  }
  throw Error('confirmation timeout');
 }
 stage = 'SDK iVRF registration';
 let active = await readAccount();
 if (!active?.vrf?.publicKey) {
  await send('vrf_key_link', { linkedPublicKey: root(), linkAction: 'link' });
  for (let i = 0; i < 20; i++) {
   active = await readAccount();
   if (active?.vrf?.publicKey && active.vrfActivationHeight) break;
   await delay(500);
  }
 }
 assert(active?.vrf?.publicKey && active.vrfActivationHeight && !active.nextVrf, 'fresh registration missing');
 stage = 'SDK iVRF reservation';
 const next = root();
 const hash = await send('vrf_key_reservation', {
  nextRoot: new sc.VrfPublicKey(next),
  previousRoot: new sc.VrfPublicKey(Buffer.from(active.vrf.publicKey, 'hex')),
  previousActivationHeight: new sc.Height(BigInt(active.vrfActivationHeight)),
  previousNextRoot: new sc.VrfPublicKey(),
  previousNextActivationHeight: new sc.Height(),
 }, 17219);
 let updated;
 const hex = Buffer.from(next).toString('hex').toUpperCase();
 for (let i = 0; i < 20; i++) {
  updated = await readAccount();
  if (updated?.nextVrf?.publicKey?.toUpperCase() === hex) break;
  await delay(500);
 }
 assert(updated?.nextVrf?.publicKey?.toUpperCase() === hex, 'reserved root not persisted');
 assert(BigInt(updated.nextVrfActivationHeight) > BigInt(active.vrfActivationHeight), 'activation height not advanced');
 console.log('RC1_SDK_IVRF_RESERVATION_CONFIRMED', hash, updated.nextVrfActivationHeight);
 stage = 'Explorer REST transaction proxy';
 const viaExplorer = await request(explorer, '/transactions/confirmed/' + hash);
 assert.equal(viaExplorer.status, 200);
 assert.equal(viaExplorer.data.transaction.type, 17219);
 const watch = await request(explorer, '/api/explorer-proxy/api/symbol/nodes/api');
 console.log('RC1_EXPLORER_NODEWATCH', watch.status, Array.isArray(watch.data) ? watch.data.length : null);
 stage = 'Chromium transaction detail';
 const browser = await chromium.launch({ headless: true });
 try {
  const page = await browser.newPage({ locale: 'en-US' });
  const traffic = [];
  const faults = [];
  const clean = text => String(text).replace(/https?:\/\/[^\s)]+/g, '[url]').replace(/[^\x20-\x7e]/g, ' ').slice(0, 200);
  page.on('pageerror', error => faults.push(clean(error.message)));
  page.on('console', message => { if (message.type() === 'error' && faults.length < 18) faults.push(clean(message.text())); });
  page.on('response', response => {
   const url = new URL(response.url());
   if (url.origin === explorer && (url.pathname.startsWith('/api/') || !/\.(js|css|woff2?|png|svg)$/.test(url.pathname))) {
    traffic.push(response.status() + ' ' + url.pathname.replace(/[A-F0-9]{64}/ig, ':hash'));
   }
  });
  await page.route('**/*', route => new URL(route.request().url()).origin === explorer ? route.continue() : route.abort());
  try {
   const pageResponse = await page.goto(explorer + '/explorer-smd/transactions/' + hash, { waitUntil: 'domcontentloaded', timeout: 45_000 });
   assert(pageResponse?.ok(), 'Explorer HTML request failed');
   await page.getByText(/iVRF Key Reservation/i).first().waitFor({ timeout: 40_000 });
   await page.getByText(new RegExp(hex, 'i'), { exact: false }).first().waitFor({ timeout: 25_000 });
   console.log('RC1_CHROMIUM_IVRF_RESERVATION_RENDER_PASS', hash);
  } catch (error) {
   const body = await page.locator('body').innerText({ timeout: 5_000 }).catch(() => '');
   console.log('RC1_CHROMIUM_DIAGNOSTICS', JSON.stringify({
    traffic: traffic.slice(-28), faults: faults.slice(-15),
    page: clean(body), title: clean(await page.title().catch(() => '')),
   }));
   throw error;
  }
 } finally {
  await browser.close();
 }
}
try { await run(); } catch (error) {
 // Do not log fixture keys or response payloads, even on assertion failures.
 console.error('RC1_E2E_FAIL_STAGE:', stage, error.name, /^(Failure_[A-Za-z0-9_]+|[a-z][a-z ;,-]*HTTP [0-9,]+|unexpected network identifier|invalid currency ID|fixture public key mismatch|test chain hash mismatch|fresh registration missing|local transaction verification failed|confirmation timeout|confirmation type mismatch|reserved root not persisted)$/.test(error.message) ? error.message : '');
 process.exitCode = 1;
}
