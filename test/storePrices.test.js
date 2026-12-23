import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PriceTracker } from '../src/lib/priceTracker.js';
import { localDay } from '../src/lib/scanSchedule.js';
import { StorePrices } from '../src/retailers/walmart/storePrices.js';

test('price history only grows when something changes; current prices still show the latest check', () => {
  const db = new StorePrices(new PriceTracker().db);
  const save = (date, price, clearance = false) => db.recordStorePrices('walmart', '573', [{ itemId: '1', price, seller: 'Walmart.com', inStock: true, clearance }], date);
  save('2026-11-01', 5);
  save('2026-11-02', 5);
  save('2026-11-03', 5);
  save('2026-11-04', 3, true);
  const rows = db.db.prepare('SELECT date, price FROM store_prices ORDER BY date').all().map((r) => `${r.date}:${r.price}`);
  assert.deepEqual(rows, ['2026-11-01:5', '2026-11-04:3']);
  assert.equal(db.db.prepare('SELECT date FROM store_latest').get().date, '2026-11-04');

  // The current price remembers the price before its last change.
  const latest = db.db.prepare('SELECT price, prev_price, prev_date FROM store_latest').get();
  assert.deepEqual({ ...latest }, { price: 3, prev_price: 5, prev_date: '2026-11-03' });
});

test('prune drops price history older than 14 days in chunks and keeps current prices', async () => {
  const db = new StorePrices(new PriceTracker().db);
  const items = Array.from({ length: 6000 }, (_, i) => ({ itemId: String(i), price: 5, seller: 'Walmart.com' }));
  db.recordStorePrices('walmart', '573', items, '2026-10-01');
  db.recordStorePrices('walmart', '573', [{ itemId: '1', price: 4, seller: 'Walmart.com' }], '2026-11-01');
  await db.prune(Date.parse('2026-11-04T12:00:00Z'));
  assert.deepEqual(db.db.prepare('SELECT item_id, date FROM store_prices').all().map((r) => `${r.item_id}:${r.date}`), ['1:2026-11-01']);
});

test('deal labels: Walmart Clearance, Rollback / Reduced Price, our Markdown; a was-price alone is not a deal', async () => {
  const { TierStore } = await import('../src/retailers/walmart/tierLists.js');
  const db = new StorePrices(new PriceTracker().db);
  const tiers = new TierStore(db);
  tiers.insertItem.run('walmart', 2, 'r2', 'roll', 'Toys', 'rollback');
  tiers.insertItem.run('walmart', 2, 'r2', 'reduced', 'Toys', 'reduced');
  tiers.markBuilt(2, 'r2');
  const day = '2026-11-04';
  const at = (store, rows) => db.recordStorePrices('walmart', store, rows.map((r) => ({ seller: 'Walmart.com', inStock: true, ...r })), day);
  at('A', [
    { itemId: 'clr', price: 3, wasPrice: 9, clearance: true },
    { itemId: 'roll', price: 5, wasPrice: 8 },
    { itemId: 'reduced', price: 6, wasPrice: 7 },
    { itemId: 'wasOnly', price: 10, wasPrice: 30 }, // same price everywhere: Walmart's reference price
    { itemId: 'cheap', price: 7 },
    { itemId: 'slight', price: 9.5 },
  ]);
  for (const s of ['B', 'C']) {
    at(s, [
      { itemId: 'clr', price: 3, wasPrice: 9, clearance: true },
      { itemId: 'wasOnly', price: 10, wasPrice: 30 },
      { itemId: 'cheap', price: 10 },
      { itemId: 'slight', price: 10 },
    ]);
  }
  db.refreshMarkdowns('walmart', { now: Date.parse('2026-11-04T12:00:00Z') });
  const rows = db.markdownRows('walmart', ['A']);
  const kinds = Object.fromEntries(rows.map((r) => [r.item_id, [r.kind, r.ref_price]]));
  assert.deepEqual(kinds, {
    clr: ['clearance', 9],
    roll: ['rollback', 8],
    reduced: ['reduced', 7],
    cheap: ['markdown', 10], // 30% below the highest price at other stores
  });
  assert.equal(db.markdownRows('walmart', ['B']).length, 1, 'only the Clearance item at B');

  // A drop at one store, measured against its own earlier price.
  db.recordStorePrices('walmart', 'D', [{ itemId: 'solo', price: 20, seller: 'Walmart.com', inStock: true }], '2026-11-01');
  db.recordStorePrices('walmart', 'D', [{ itemId: 'solo', price: 15, seller: 'Walmart.com', inStock: true }], day);
  db.refreshMarkdowns('walmart', { now: Date.parse('2026-11-04T12:00:00Z') });
  assert.deepEqual(db.markdownRows('walmart', ['D']).map((r) => [r.item_id, r.kind, r.ref_price]), [['solo', 'markdown', 20]]);
  assert.equal(db.itemMarkdowns('walmart', 'solo').get('D').kind, 'markdown');

  // Online-only items are dropped from every store.
  db.dropItems('walmart', ['clr']);
  assert.equal(db.latestPrices('walmart', ['A', 'B', 'C'], 'clr', { now: Date.parse('2026-11-04T12:00:00Z') }).length, 0);
});

test('the highest store price only counts current Walmart-sold prices', () => {
  const db = new StorePrices(new PriceTracker().db);
  db.recordStorePrices('walmart', 'A', [{ itemId: '1', price: 1, seller: 'Walmart.com', inStock: true }], '2026-11-04');
  db.recordStorePrices('walmart', 'B', [{ itemId: '1', price: 6, seller: 'Chip Co', inStock: true }], '2026-11-04');
  db.recordStorePrices('walmart', 'C', [{ itemId: '1', price: 6, seller: 'Walmart.com', inStock: true }], '2026-10-01');
  db.refreshMarkdowns('walmart', { now: Date.parse('2026-11-04T12:00:00Z') });
  assert.equal(db.markdownRows('walmart', ['A']).length, 0, 'one current Walmart price: nothing to compare with');
});

test('markdowns are measured against the highest valid store price, not the median', () => {
  const db = new StorePrices(new PriceTracker().db);
  const day = '2026-11-04';
  const at = (store, price) => db.recordStorePrices('walmart', store, [{ itemId: '1', price, seller: 'Walmart.com', inStock: true }], day);
  at('A', 5); at('B', 6); at('C', 7); at('D', 7); at('E', 10);
  db.refreshMarkdowns('walmart', { now: Date.parse('2026-11-04T12:00:00Z') });
  const rows = db.markdownRows('walmart', ['A', 'B', 'C', 'D', 'E']).map((r) => [r.store_id, r.kind, r.ref_price]).sort();
  assert.deepEqual(rows, [['A', 'markdown', 10], ['B', 'markdown', 10]], 'against $10; $7 is what most others charge or less');
});

test('a price most other stores already charge is no Markdown or drop, unless they dropped to it too or charge more', () => {
  const db = new StorePrices(new PriceTracker().db);
  const now = Date.parse('2026-12-20T18:00:00Z');
  const save = (store, itemId, days, extra = {}) => {
    for (const [date, price] of Object.entries(days)) {
      db.recordStorePrices('walmart', store, [{ itemId, price, seller: 'Walmart.com', inStock: true, ...extra }], `2026-12-${date}`);
    }
  };
  const drop = { 12: 9, 17: 2 };
  save('A', 'blip', drop); // A alone was at $9: the others had $2 all along
  for (const s of ['B', 'C', 'D']) save(s, 'blip', { 10: 2, 18: 2 });
  for (const s of ['A', 'B', 'C']) save(s, 'everywhere', drop); // all dropped but one
  save('D', 'everywhere', { 10: 2 });
  save('A', 'cheaper', drop); // most others charge more
  save('B', 'cheaper', { 10: 2 });
  for (const s of ['C', 'D']) save(s, 'cheaper', { 10: 9 });
  save('A', 'firstSeen', drop); // the others were first checked after the drop
  for (const s of ['B', 'C', 'D']) save(s, 'firstSeen', { 18: 2 });
  const rollback = { wasPrice: 10, rollback: true }; // Walmart's own offer stays a deal, without the drop
  save('A', 'offer', drop, rollback);
  for (const s of ['B', 'C']) save(s, 'offer', { 10: 2 }, rollback);
  db.refreshMarkdowns('walmart', { now });
  const at = (store) => db.markdownRows('walmart', [store]).map((r) => `${r.item_id} ${r.kind}${r.usual ? ' usual' : ''}`).sort();
  assert.deepEqual(at('A'), ['cheaper markdown', 'everywhere markdown', 'firstSeen markdown', 'offer rollback usual']);
});

test('since when a store has its price: kept while the price stays, worked out from the change log for older databases', () => {
  const tracker = new PriceTracker();
  const db = new StorePrices(tracker.db);
  const day = (ago) => localDay(Date.now() - ago * 86400000);
  const save = (itemId, price, ago, inStock = true) => db.recordStorePrices('walmart', '573', [{ itemId, price, seller: 'Walmart.com', inStock }], day(ago));
  const since = () => Object.fromEntries(tracker.db.prepare('SELECT item_id, price_since FROM store_latest').all().map((r) => [r.item_id, r.price_since]));
  save('same', 5, 9); save('same', 5, 2, false);
  save('changed', 5, 9); save('changed', 4, 6); save('changed', 4, 1);
  save('logGone', 5, 9);
  tracker.db.exec("DELETE FROM store_prices WHERE item_id = 'logGone'"); // as after PRICE_DAYS days
  const expected = { same: day(9), changed: day(6), logGone: day(9) };
  assert.deepEqual(since(), expected);
  tracker.db.exec('ALTER TABLE store_latest DROP COLUMN price_since');
  new StorePrices(tracker.db);
  assert.deepEqual(since(), { ...expected, logGone: day(15) });
});

test('valid store prices: none above the list price, and Walmart\'s online price caps the reference', () => {
  const db = new StorePrices(new PriceTracker().db);
  const day = '2026-11-04';
  const now = Date.parse('2026-11-04T12:00:00Z');
  const at = (store, itemId, price, extra = {}) =>
    db.recordStorePrices('walmart', store, [{ itemId, price, seller: 'Walmart.com', inStock: true, ...extra }], day);
  // Mortal Kombat: $69 list price; $105.68 at some stores isn't a valid reference.
  for (const s of ['A', 'B']) at(s, 'mk', 29.83, { listPrice: 69 });
  for (const s of ['C', 'D']) at(s, 'mk', 105.68, { listPrice: 69 });
  // Olipop: no list price, $15.76 online at Walmart; one store at $91.54.
  for (const s of ['A', 'B', 'C']) at(s, 'soda', 15.76);
  at('D', 'soda', 91.54);
  db.saveOnlinePrice('walmart', 'soda', 15.76, day);
  // A real markdown: $10 at two stores and online, $6 at one.
  at('A', 'lamp', 6); at('B', 'lamp', 10); at('C', 'lamp', 10);
  db.saveOnlinePrice('walmart', 'lamp', 10, day);
  // Clearance at a store but cheaper online: not a deal.
  at('A', 'mug', 5, { clearance: true, wasPrice: 9 });
  db.saveOnlinePrice('walmart', 'mug', 4, day);
  // Online price from a marketplace seller isn't saved as Walmart's (null): no cap.
  at('A', 'rug', 20); at('B', 'rug', 40);
  db.saveOnlinePrice('walmart', 'rug', null, day);
  db.refreshMarkdowns('walmart', { now });
  const rows = db.markdownRows('walmart', ['A', 'B', 'C', 'D']).map((r) => `${r.store_id}:${r.item_id}:${r.kind}:${r.ref_price}`).sort();
  assert.deepEqual(rows, ['A:lamp:markdown:10', 'A:rug:markdown:40']);
});

test('a store lookup saves prices, marks online-only items and forgets their store prices', () => {
  const db = new StorePrices(new PriceTracker().db);
  const day = '2026-11-04';
  db.recordStorePrices('walmart', '573', [{ itemId: 'web', title: 'Rug', price: 30, seller: 'Walmart.com' }], day);
  const saved = db.recordStoreLookup('walmart', '573', {
    found: [{ itemId: 'lamp', title: 'Lamp', category: 'Home', listPrice: 12, price: 9, seller: 'Walmart.com', inStock: true }],
    onlineOnly: ['web'],
  }, day);
  assert.equal(saved, 1);
  assert.equal(db.isOnlineOnly('walmart', 'web'), true);
  assert.equal(db.soldInStores('walmart', 'web'), false);
  assert.equal(db.soldInStores('walmart', 'lamp'), true);
  const lamp = db.item('walmart', 'lamp');
  assert.deepEqual([lamp.title, lamp.department, lamp.msrp], ['Lamp', 'Home', 12]);
  assert.deepEqual(db.scannedStores('walmart'), ['573']);
  assert.deepEqual({ ...db.priceCount('walmart') }, { n: 1, items: 1 });
  assert.deepEqual(db.inDepartments('walmart', ['lamp', 'web', 'new'], ['Toys']), ['web', 'new'], 'unknown departments are kept');
  assert.deepEqual(db.searchItems('walmart', 'LAM'), ['lamp']);
});

test('the online lookup: Walmart.com\'s price and was-price, or none for a marketplace offer', () => {
  const db = new StorePrices(new PriceTracker().db);
  db.recordStorePrices('walmart', '573', [{ itemId: 'a', price: 3, clearance: true, seller: 'Walmart.com' }], '2026-11-04');
  db.refreshMarkdowns('walmart', { now: Date.parse('2026-11-04T12:00:00Z') });
  assert.deepEqual(db.itemsNeedingOnlinePrice('walmart', '2026-11-04', ['b', 'a']), ['a', 'b']);
  db.saveOnlineLookup('walmart', 'a', { isWalmart: true, price: 4, wasPrice: 9, onlineOnly: false, offerType: 'ONLINE_AND_STORE', availableOnline: true }, '2026-11-04');
  db.saveOnlineLookup('walmart', 'b', { isWalmart: false, price: 2 }, '2026-11-04');
  assert.deepEqual(db.itemsNeedingOnlinePrice('walmart', '2026-11-04', ['b', 'a']), []);
  assert.deepEqual(db.itemsNeedingOnlinePrice('walmart', '2026-11-05', ['b']), ['a', 'b'], 'again the next day');
  const a = db.item('walmart', 'a');
  assert.deepEqual([a.online_price, a.online_was, a.online_only, a.online_available, a.online_offer_type], [4, 9, 0, 1, 'ONLINE_AND_STORE']);
  db.saveOnlineLookup('walmart', 'a', undefined, '2026-11-05'); // Walmart.com had no answer that day
  assert.equal(db.item('walmart', 'a').online_offer_type, 'ONLINE_AND_STORE', 'the type is kept');
  assert.equal(db.item('walmart', 'b').online_price, null);
});

test('store lists per ZIP are saved for a week', () => {
  const db = new StorePrices(new PriceTracker().db);
  db.saveZipStores('walmart', '64081', [{ id: '573' }]);
  assert.deepEqual(db.zipStores('walmart', '64081'), [{ id: '573' }]);
  assert.equal(db.zipStores('walmart', '64081', { now: Date.now() + 8 * 86400000 }), null);
  assert.equal(db.zipStores('walmart', '66211'), null);
});

test('store price history: one point per day per store, carried forward between checks', () => {
  const db = new StorePrices(new PriceTracker().db);
  const save = (store, date, price, extra = {}) => db.recordStorePrices('walmart', store, [{ itemId: '1', price, seller: 'Walmart.com', inStock: true, ...extra }], date);
  save('573', '2026-11-01', 5);
  save('573', '2026-11-02', 5);
  save('573', '2026-11-04', 3, { clearance: true, wasPrice: 5 });
  save('573', '2026-11-05', 3, { clearance: true, wasPrice: 5 });
  save('4590', '2026-11-05', 4);
  db.recordStorePrices('walmart', '1599', [{ itemId: '1', price: 1, seller: 'Rug Co', inStock: true }], '2026-11-05');
  const history = db.storeHistory('walmart', '1', { now: Date.parse('2026-11-06T12:00:00Z') });
  assert.deepEqual(history.get('573').map((p) => [p.date, p.price, p.clearance]), [
    ['2026-11-01', 5, false], ['2026-11-02', 5, false], ['2026-11-03', 5, false], ['2026-11-04', 3, true], ['2026-11-05', 3, true],
  ]);
  assert.equal(history.get('573').at(-1).wasPrice, 5);
  assert.deepEqual(history.get('4590').map((p) => [p.date, p.price]), [['2026-11-05', 4]]);
  assert.equal(history.has('1599'), false, 'another seller\'s price');
  assert.deepEqual([...db.storeHistory('walmart', '1', { now: Date.parse('2026-11-30T12:00:00Z') }).keys()], [], 'older than 14 days');
});

test('each deal label rebuild calls onRefresh', () => {
  const db = new StorePrices(new PriceTracker().db);
  let calls = 0;
  db.onRefresh = () => { calls += 1; };
  db.refreshMarkdowns('walmart');
  db.refreshMarkdowns('walmart');
  assert.equal(calls, 2);
});

test('Walmart\'s Rollback flag at a store labels it Rollback, with a was-price there', () => {
  const db = new StorePrices(new PriceTracker().db);
  const day = new Date().toISOString().slice(0, 10);
  db.recordStorePrices('walmart', '4590', [
    { itemId: 'r1', price: 22.98, wasPrice: 27.98, rollback: true, seller: 'Walmart.com', inStock: true },
    { itemId: 'r2', price: 5, rollback: true, seller: 'Walmart.com', inStock: true }, // no was-price: no deal
  ], day);
  db.refreshMarkdowns('walmart');
  const rows = db.markdownRows('walmart', ['4590']);
  assert.deepEqual(rows.map((r) => [r.item_id, r.kind, r.ref_price]), [['r1', 'rollback', 27.98]]);
  // The flag is part of what's compared for the change log.
  db.recordStorePrices('walmart', '4590', [{ itemId: 'r1', price: 22.98, wasPrice: 27.98, rollback: false, seller: 'Walmart.com', inStock: true }], day);
  assert.equal(db.db.prepare("SELECT rollback FROM store_latest WHERE item_id = 'r1'").get().rollback, 0);
});

test('a database made before the offer type column gets it', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const raw = new DatabaseSync(':memory:');
  raw.exec(`CREATE TABLE store_items (retailer TEXT NOT NULL, item_id TEXT NOT NULL, title TEXT, image_url TEXT, department TEXT,
    msrp REAL, online_price REAL, online_date TEXT, online_was REAL, online_only INTEGER, online_available INTEGER, online_lookup_date TEXT,
    online_signature TEXT, PRIMARY KEY (retailer, item_id)) WITHOUT ROWID`);
  const db = new StorePrices(raw);
  db.saveOnlineLookup('walmart', '1', { isWalmart: true, price: 3, offerType: 'STORE_ONLY' }, '2026-12-20');
  assert.equal(db.item('walmart', '1').online_offer_type, 'STORE_ONLY');
  new StorePrices(raw); // a second start: nothing to add
});

test('a store answer identical to the same day\'s online answer is saved as not confirmed', () => {
  const db = new StorePrices(new PriceTracker().db);
  const day = '2026-11-20';
  db.saveOnlineLookup('walmart', 'tree', { isWalmart: true, price: 32.25, wasPrice: 129, signature: 'S-online' }, day);
  db.saveOnlineLookup('walmart', 'soda', { isWalmart: true, price: 91.54, signature: 'S-online2' }, day);
  db.saveOnlineLookup('walmart', 'tongs', undefined, day); // Walmart.com doesn't know it
  db.recordStoreLookup('walmart', '573', { found: [
    { itemId: 'tree', price: 32.25, wasPrice: 129, clearance: true, inStock: true, seller: 'Walmart.com', signature: 'S-online' },
    { itemId: 'soda', price: 17.56, inStock: true, seller: 'Walmart.com', signature: 'S-store' },
    { itemId: 'new', price: 5, inStock: true, seller: 'Walmart.com', signature: 'S-x' }, // no online lookup that day
    { itemId: 'tongs', price: 4.97, inStock: true, seller: 'Walmart.com', signature: 'S-t' },
  ] }, day);
  const confirmed = Object.fromEntries(db.db.prepare('SELECT item_id, confirmed FROM store_latest').all().map((r) => [r.item_id, r.confirmed]));
  assert.deepEqual(confirmed, { tree: 0, soda: 1, new: null, tongs: 1 });
  db.refreshMarkdowns('walmart', { now: Date.parse('2026-11-20T12:00:00Z') });
  const tree = db.markdownRows('walmart', ['573']).find((r) => r.item_id === 'tree');
  assert.deepEqual([tree.kind, tree.confirmed], ['clearance', 0], 'still a store deal, marked not confirmed');
});

test('online lookups before store checks: once a day per item', async () => {
  const db = new StorePrices(new PriceTracker().db);
  const asked = [];
  const source = { onlinePrices: async (ids) => { asked.push(...ids); return new Map(ids.filter((id) => id !== 'gone').map((id) => [id, { isWalmart: true, price: 1, signature: 's' }])); } };
  assert.equal(await db.ensureOnlineLookups('walmart', ['a', 'b', 'gone'], '2026-11-20', source), 3);
  assert.equal(await db.ensureOnlineLookups('walmart', ['a', 'c', 'gone'], '2026-11-20', source), 1, "'gone' (unknown online) isn't asked again");
  assert.deepEqual(asked, ['a', 'b', 'gone', 'c']);
  assert.equal(await db.ensureOnlineLookups('walmart', ['gone'], '2026-11-21', source), 1, 'asked again the next day');
});

test('ids Walmart refused are saved per scope, and tried again after 30 days', () => {
  const db = new StorePrices(new PriceTracker().db);
  db.markRefused('walmart', '13', '2026-11-20', 'store');
  db.markRefused('walmart', '14', '2026-10-01', 'store');
  db.markRefused('walmart', '15', '2026-11-20', 'online');
  assert.deepEqual(db.refusedIds('walmart', 'store', { today: '2026-11-21' }), ['13']);
  assert.deepEqual(db.refusedIds('walmart', 'online', { today: '2026-11-21' }), ['15']);
  assert.deepEqual(db.refusedIds('target', 'store', { today: '2026-11-21' }), []);
});

test('a summary of refused ids: online, and at stores by store', () => {
  const db = new StorePrices(new PriceTracker().db);
  db.recordStoreLookup('walmart', '573', { found: [{ itemId: '13', title: 'Gift card', category: 'Gift Cards', price: 25 }] }, '2026-11-20');
  db.markRefused('walmart', '13', '2026-11-20', 'store:573');
  db.markRefused('walmart', '99', '2026-11-21', 'store');
  db.markRefused('walmart', '98', '2026-11-21', 'online');
  assert.equal(db.refusedSummary('walmart').online.total, 1);
  const s = db.refusedSummary('walmart').stores;
  assert.equal(s.total, 2);
  assert.deepEqual(s.byStore, { 573: 1, 'every store': 1 });
  assert.deepEqual(s.byDepartment, { 'Gift Cards': 1, '(unknown)': 1 });
  assert.deepEqual(s.byDay, { '2026-11-21': 1, '2026-11-20': 1 });
  assert.equal(s.sample.find((r) => r.id === '13').title, 'Gift card');
});

test('the lowest price at a store: only Walmart-sold prices, also from before the column', () => {
  const db = new StorePrices(new PriceTracker().db);
  const save = (price, date, seller = 'Walmart.com') => db.recordStorePrices('walmart', '573', [{ itemId: '1', price, seller, inStock: true }], date);
  const low = () => db.db.prepare('SELECT low_price FROM store_latest').get().low_price;
  save(9, '2026-12-01');
  assert.equal(low(), null, 'one price: nothing to compare yet');
  save(7, '2026-12-02');
  save(8, '2026-12-03');
  assert.equal(low(), 7);
  save(2, '2026-12-04', 'RugDirect');
  save(null, '2026-12-05');
  assert.equal(low(), 7);
  // A row saved before the column: the lower of its last two prices counts.
  db.db.exec('UPDATE store_latest SET low_price = NULL, price = 8, prev_price = 6');
  save(8, '2026-12-06');
  assert.equal(low(), 6);
});

test('prune forgets refusals past their 30 days', async () => {
  const db = new StorePrices(new PriceTracker().db);
  db.markRefused('walmart', '13', '2026-11-20', 'store:573');
  db.markRefused('walmart', '14', '2026-10-01', 'online');
  await db.prune(Date.parse('2026-11-25T18:00:00Z'));
  assert.deepEqual([db.refusedSummary('walmart').online.total, db.refusedSummary('walmart').stores.total], [0, 1]);
});
