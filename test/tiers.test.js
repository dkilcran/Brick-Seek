import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PriceTracker } from '../src/lib/priceTracker.js';
import { StorePrices } from '../src/retailers/walmart/storePrices.js';
import { StoreChecker } from '../src/retailers/walmart/storeChecker.js';
import { TierStore, CAP, PAGE } from '../src/retailers/walmart/tierLists.js';

/**
 * A fake Walmart search over a catalog: { [filter]: [{ id, price }] }. It
 * honors price bands and sorts, caps paging like Walmart, and logs requests.
 */
function fakeSearch(catalog) {
  const requests = [];
  return {
    requests,
    async searchPage({ query, filters, lo, hi, start, sort }) {
      requests.push({ query, filters, lo, hi, start, sort });
      if (start >= CAP) throw new Error('Walmart API 400: {"errors":[{"code":4010,"message":"Start should be less than 1000"}]}');
      const deal = filters.find((f) => f.startsWith('special_offers:')) ?? 'all';
      let items = (catalog[deal] ?? []).filter((i) => lo == null || (i.price >= lo && i.price <= hi));
      if (sort) items = [...items].sort((a, b) => (sort === 'ascending' ? a.price - b.price : b.price - a.price));
      const page = items.slice(start - 1, start - 1 + PAGE);
      return { total: items.length, products: page.map((i) => ({ id: i.id, price: i.price, name: `Item ${i.id}`, seller: { isRetailer: true } })) };
    },
  };
}

const newStores = () => {
  const db = new StorePrices(new PriceTracker().db);
  return { db, tiers: new TierStore(db) };
};

test('searches past 1,000 results split into price bands, then $1 bands, then sorted passes', async () => {
  const { tiers } = newStores();
  // 2,600 clearance items: 1,200 crowded into the $3-4 band, the rest spread out.
  const items = [
    ...Array.from({ length: 1200 }, (_, i) => ({ id: `c${i}`, price: 3 + (i % 99) / 100 })),
    ...Array.from({ length: 1400 }, (_, i) => ({ id: `s${i}`, price: 5 + (i % 300) / 10 })),
  ];
  const source = fakeSearch({ 'special_offers:Clearance': items });
  tiers.startRun('r', {
    tiers: [{ tier: 1, filterSets: [['special_offers:Clearance']] }],
    departments: ['Home'], queriesFor: () => ['home'], baseFilters: ['retailer_type:Walmart'],
  });
  let job;
  while ((job = tiers.nextJob('r'))) await tiers.runJob('r', job, source);
  tiers.markBuilt(1, 'r');

  assert.ok(source.requests.every((r) => r.start < CAP), 'never asks past result 1,000');
  assert.ok(source.requests.some((r) => r.lo === 0 && r.hi === 5), 'first price bands');
  assert.ok(source.requests.some((r) => r.lo === 3 && r.hi === 4 && r.sort === 'ascending'), 'a crowded $1 band is read sorted');
  assert.equal(tiers.count(1), 2600, 'every item reached');
});

test('a small search just pages through, and a refused page is skipped', async () => {
  const { tiers } = newStores();
  const items = Array.from({ length: 60 }, (_, i) => ({ id: `t${i}`, price: 2 }));
  const source = fakeSearch({ 'special_offers:Clearance': items });
  const refusing = { searchPage: async (q) => (q.start === 26 ? Promise.reject(new Error('Walmart API 400: bad page')) : source.searchPage(q)) };
  tiers.startRun('r', {
    tiers: [{ tier: 1, filterSets: [['special_offers:Clearance']] }],
    departments: ['Toys'], queriesFor: () => ['toys'], baseFilters: [],
  });
  let job;
  while ((job = tiers.nextJob('r'))) await tiers.runJob('r', job, refusing);
  tiers.markBuilt(1, 'r');
  assert.equal(tiers.count(1), 35, 'pages 1 and 3 (25 + 10); page 2 skipped');
  assert.equal(tiers.queueSize('r'), 0);
});

test('a search Walmart refuses for its words (403 "incorrect query string") is skipped; other errors are thrown', async () => {
  const { tiers } = newStores();
  const refusing = (message) => ({ searchPage: async () => Promise.reject(new Error(message)) });
  tiers.startRun('r', { tiers: [{ tier: 1, filterSets: [['special_offers:Clearance']] }], departments: ['Toys'], queriesFor: () => ['toys'], baseFilters: [] });
  const job = tiers.nextJob('r');
  await assert.rejects(tiers.runJob('r', job, refusing('Walmart API 403: forbidden')), /403/, 'a plain 403 (e.g. the key) stops the cycle');
  await assert.rejects(tiers.runJob('r', job, refusing('Walmart API 500: oops')), /500/);
  assert.equal(tiers.queueSize('r'), 1, 'kept to retry');
  const skipped = await tiers.runJob('r', job, refusing('Walmart API 403: {"details":{"Description":"Request rejected due to incorrect query string = brand:RiceSelect"}}'));
  assert.match(skipped.skipped, /incorrect query string/);
  assert.equal(tiers.queueSize('r'), 0);
});

test('a search that keeps failing goes behind the others, then is left out once a plain search works', async () => {
  const day = makeDay({ start: '2026-11-02T10:30:00Z', catalog: CATALOG }); // 4:30am, the lists
  const { searchPage } = day.source;
  let down = false;
  let tries = 0;
  day.source.searchPage = async (q) => {
    if (down) throw new Error('fetch failed');
    if (q.filters.includes('special_offers:Clearance')) { tries += 1; throw new Error('Walmart API 500: oops'); }
    return searchPage(q);
  };
  const step = () => day.checker.step().catch((err) => { day.checker.noteError(err.message); });
  const run = '2026-11-02:t12';
  for (let i = 0; i < 3; i++) await step();
  assert.equal(day.tiers.nextJob(run).filters.at(-1), 'special_offers:Rollback', 'after 3 tries the next search runs');
  await step();
  for (let i = 0; i < 5; i++) await step();
  down = true; // Walmart is down: the search isn't to blame, so it stays
  await step();
  await step();
  assert.deepEqual([tries, day.tiers.queueSize(run)], [8, 1]);
  down = false;
  await step();
  assert.equal(day.tiers.queueSize(run), 0, 'left out');
  const { recentErrors } = day.checker.status();
  assert.deepEqual(recentErrors.map((e) => [e.times, e.message.slice(0, 40)]), [
    [8, 'Walmart API 500: oops'], [2, 'fetch failed'], [1, 'search left out after 11 tries (toys, To'],
  ]);
  await day.runUntilIdle();
  assert.deepEqual([day.tiers.count(1), day.tiers.count(2)], [0, 2], 'the day goes on without it');
});

test('queueSummary: queued first pages by how they narrow, later pages, and departments', () => {
  const { tiers } = newStores();
  const job = { tier: 3, department: 'Food', query: 'food', filters: [], start: 1, category: '976759' };
  tiers.enqueue('r', job);
  tiers.enqueue('r', { ...job, lo: 3, hi: 4 });
  tiers.enqueue('r', { ...job, lo: 3, hi: 4, sort: 'ascending' });
  tiers.enqueue('r', { ...job, department: 'Toys', start: 26 });
  assert.deepEqual(tiers.queueSummary('r'), {
    queued: 4, laterPages: 1, firstPages: { plain: 1, priceBand: 1, sorted: 1 }, byDepartment: { Food: 3, Toys: 1 },
  });
});

/** A whole Monday: lists, the four check segments, the first tier 3 build, slices until 8pm. */
function makeDay({ start, catalog, config: extra = {} }) {
  const { db, tiers } = newStores();
  let clock = new Date(start);
  const lookups = [];
  const search = fakeSearch(catalog);
  const source = {
    requests: search.requests,
    taxonomy: async () => [{ name: 'Toys', id: '4171', children: [] }],
    async searchPage(q) {
      clock = new Date(clock.getTime() + 60000); // each search takes a minute
      return search.searchPage(q);
    },
    onlineLookups: [],
    async onlinePrices(ids) {
      this.onlineLookups.push([...ids]);
      clock = new Date(clock.getTime() + 60000);
      return new Map(ids.map((id) => [String(id), { price: 99, isWalmart: true, signature: `online:${id}` }]));
    },
    async storeLookup(ids, storeId) {
      lookups.push({ storeId, ids: [...ids], at: clock.toISOString() });
      clock = new Date(clock.getTime() + 60000); // each lookup takes a minute
      return {
        found: ids.map((id) => ({
          itemId: id, seller: 'Walmart.com', inStock: true,
          // x7 is cheaper at store C, x9 at store B: calculated clearance
          price: (id === 'x7' && storeId === 'C') || (id === 'x9' && storeId === 'B') ? 3 : 5,
          clearance: id.startsWith('t1'), wasPrice: id.startsWith('t2') ? 8 : null,
        })),
        missing: [],
      };
    },
  };
  const config = {
    stores: ['A', 'B', 'C', 'D', 'E'].map((id) => ({ id })),
    dailyStores: ['A', 'B'], rotatingStoresPerDay: 1,
    departments: ['Toys'], departmentQueries: {},
    baseFilters: ['retailer_type:Walmart'],
    tierFilters: { 1: ['special_offers:Clearance'], 2: ['special_offers:Rollback'] },
    schedule: { productListHour: 4, storeChecksHour: 5, endHour: 20, tier3RebuildDay: 'Monday' },
    dealFeeds: false, tier3Subcategories: false, nightlyNewItems: false, markdownGap: 0.1,
    ...extra,
  };
  const listed = [];
  const checker = new StoreChecker({
    source, db, tiers, now: () => clock, loadConfig: () => ({ config, errors: [] }), onLists: (products) => listed.push(products),
  });
  return {
    db, tiers, source, lookups, checker, config, listed,
    advance: (ms) => { clock = new Date(clock.getTime() + ms); },
    setClock: (iso) => { clock = new Date(iso); },
    async runUntilIdle(max = 5000) { for (let i = 0; i < max && (await checker.step()); i++); },
  };
}

const CATALOG = {
  'special_offers:Clearance': [{ id: 't1a', price: 5 }, { id: 't1b', price: 6 }],
  'special_offers:Rollback': [{ id: 't2a', price: 7 }, { id: 't1a', price: 5 }],
  all: Array.from({ length: 50 }, (_, i) => ({ id: `x${i}`, price: 5 })),
};

test('a full day runs in the agreed order', async () => {
  // Monday Nov 2 2026, 4:30am Chicago (CST, UTC-6)
  const day = makeDay({ start: '2026-11-02T10:30:00Z', catalog: CATALOG });
  await day.runUntilIdle();
  // Lists are built; checks wait for 5:00.
  assert.equal(day.checker.state.phase, 'checks');
  assert.deepEqual(day.tiers.itemIds(1).sort(), ['t1a', 't1b']);
  assert.deepEqual(day.tiers.itemIds(2).sort(), ['t1a', 't2a']);
  assert.deepEqual(day.listed.map((products) => products.map((p) => p.id).sort()), [['t1a', 't1b', 't2a']], 'the lists\' products are reported once');
  assert.equal(day.lookups.length, 0, 'no store lookups before 5:00');

  day.setClock('2026-11-02T11:00:00Z'); // 5:00am
  await day.runUntilIdle();
  const full = day.checker.state.probeStores;
  assert.equal(full.length, 3);
  assert.deepEqual(full.slice(0, 2), ['A', 'B']);
  const others = ['A', 'B', 'C', 'D', 'E'].filter((s) => !full.includes(s));
  // Segment order: tier 1, tier 2 (minus tier 1), then other stores. (No recent markdowns yet.)
  const seq = day.lookups.map((l) => `${l.storeId}:${l.ids.join(',')}`);
  const t1Calls = full.map((s) => `${s}:t1a,t1b`);
  const t2Calls = full.map((s) => `${s}:t2a`);
  assert.deepEqual(seq.slice(0, 3), t1Calls);
  assert.deepEqual(seq.slice(3, 6), t2Calls);
  assert.deepEqual(seq.slice(6, 6 + others.length).map((x) => x.split(':')[0]), others, 'clearance at the other stores');
  // Walmart.com's answer for every item checked in a store (to tell store data from the online
  // offer) and for the online deal lists, once a day per item.
  const looked = day.source.onlineLookups.flat();
  assert.deepEqual(looked.filter((id) => !id.startsWith('x')).sort(), ['t1a', 't1b', 't2a']);
  assert.equal(new Set(looked).size, looked.length, 'once a day per item');
  assert.equal(day.db.db.prepare("SELECT online_price FROM store_items WHERE item_id = 't1a'").get().online_price, 99);
  // Monday + no tier 3 list yet: built after checks, then slices at the daily stores only, until 8pm.
  assert.equal(day.tiers.count(3), 50);
  const tier3 = day.lookups.filter((l) => l.ids[0].startsWith('x'));
  assert.ok(tier3.length > 0 && tier3.every((l) => ['A', 'B'].includes(l.storeId)));
  assert.ok(tier3.every((l) => l.at < '2026-11-03T02:00:00Z'), 'tier 3 stops at 8pm');
  assert.equal(day.checker.state.phase, 'done');
});

test('recent markdowns from tier 3 join the next day\'s checks, and calculated clearance goes to all stores', async () => {
  const day = makeDay({ start: '2026-11-02T11:00:00Z', catalog: CATALOG });
  await day.runUntilIdle();
  // x7 was seen cheaper at C (calculated clearance) only if C was a full-check or daily store;
  // seed it directly to check tomorrow's segments.
  day.db.recordStorePrices('walmart', 'A', [{ itemId: 'x7', price: 5, seller: 'Walmart.com', clearance: false, wasPrice: 9 }], '2026-11-02');
  day.db.recordStorePrices('walmart', 'B', [{ itemId: 'x9', price: 3, seller: 'Walmart.com', clearance: false }], '2026-11-02');
  day.db.recordStorePrices('walmart', 'A', [{ itemId: 'x9', price: 5, seller: 'Walmart.com', clearance: false }], '2026-11-02');
  day.db.refreshMarkdowns('walmart', { now: Date.parse('2026-11-03T12:00:00Z') });
  assert.deepEqual(day.db.storeLevelItems('walmart').sort(), ['t1a', 't1b', 'x9'],
    'Clearance flag anywhere, or cheaper at one store than another');

  day.lookups.length = 0;
  day.setClock('2026-11-03T11:00:00Z'); // Tuesday 5:00am: new day
  await day.runUntilIdle();
  const recent = day.lookups.filter((l) => l.ids.includes('x7'));
  assert.ok(recent.length > 0, 'x7 (a markdown found through tier 3) is checked at the full-check stores');
  const otherStoreCalls = day.lookups.filter((l) => l.ids.includes('x9') && !day.checker.state.probeStores.includes(l.storeId));
  assert.ok(otherStoreCalls.length > 0, 'calculated clearance (x9) is checked at the other stores');
  // Deal items the day's search didn't price get Walmart's online price looked up.
  assert.ok(day.source.onlineLookups.flat().includes('x9'));
});

test('tiers 1 and 2 always finish, even past 8pm; tier 3 waits for tomorrow', async () => {
  const day = makeDay({ start: '2026-11-03T01:58:00Z', catalog: CATALOG }); // Monday 7:58pm
  await day.runUntilIdle();
  assert.equal(day.checker.state.phase, 'done');
  assert.ok(day.checker.state.checksDoneAt > '2026-11-03T02:00:00Z', 'checks ran past 8pm');
  assert.ok(day.lookups.every((l) => !l.ids[0].startsWith('x')), 'no tier 3 slices after 8pm');
  assert.ok(day.db.getMeta('tier3:building:walmart'), 'the tier 3 build waits');
});

test('the tier 3 rebuild starts on its weekday and continues the next day if unfinished', async () => {
  // Monday 7:52pm: lists and checks run past 8pm, so the rebuild is queued but has to wait.
  const day = makeDay({ start: '2026-11-03T01:52:00Z', catalog: CATALOG });
  await day.runUntilIdle();
  assert.equal(day.db.getMeta('tier3:building:walmart'), '2026-11-02:t3', 'Monday\'s rebuild started');
  assert.equal(day.tiers.builtRun(3), null, 'not finished by 8pm');
  // Tuesday: after its own lists and checks, Monday's rebuild finishes, then slices start.
  day.setClock('2026-11-03T11:00:00Z');
  await day.runUntilIdle();
  assert.equal(day.tiers.builtRun(3), '2026-11-02:t3');
  assert.equal(day.db.getMeta('tier3:building:walmart'), null);
  assert.ok(day.lookups.some((l) => l.ids[0].startsWith('x')), 'tier 3 slices ran on Tuesday');
  // Not rebuilt again on Tuesday: Monday is the rebuild day.
  assert.equal(day.db.getMeta('tier3:lastStarted:walmart'), '2026-11-02');
});

test('restartChecks starts today over once', async () => {
  const day = makeDay({ start: '2026-11-04T11:00:00Z', catalog: CATALOG });
  await day.runUntilIdle();
  const firstLookups = day.lookups.length;
  day.config.restartChecks = 'again';
  day.setClock('2026-11-04T15:00:00Z');
  await day.runUntilIdle();
  assert.ok(day.lookups.length > firstLookups, 'ran again');
  const after = day.lookups.length;
  day.advance(60000);
  await day.runUntilIdle();
  assert.ok(day.lookups.length - after < 50, 'not restarted again (only tier 3 slices may continue)');
});

test('only the settings\' departments: searches drop other departments, and checks skip items known to be in them', async () => {
  const catalog = {
    'special_offers:Clearance': [{ id: 't1a', price: 4 }, { id: 't1shirt', price: 3 }],
    'special_offers:Rollback': [],
    all: Array.from({ length: 30 }, (_, i) => ({ id: `x${String(i).padStart(2, '0')}`, price: 5 })),
  };
  const day = makeDay({ start: '2026-11-02T11:00:00Z', catalog });
  const search = day.source.searchPage.bind(day.source);
  day.source.searchPage = async (q) => {
    const r = await search(q);
    return { ...r, products: r.products.map((p) => ({ ...p, category: p.id === 't1shirt' ? 'Clothing' : 'Toys' })) };
  };
  // x00..x04 were seen before in Clothing.
  for (let i = 0; i < 5; i++) day.db.upsertItem.run('walmart', `x0${i}`, 'Shirt', null, 'Clothing');
  await day.runUntilIdle();
  assert.deepEqual(day.tiers.itemIds(1), ['t1a'], 'the Clothing find is left out of the list');
  const tier3 = day.lookups.filter((l) => l.ids[0].startsWith('x'));
  assert.ok(tier3.length > 0);
  for (const l of tier3) {
    assert.ok(l.ids.every((id) => !['x00', 'x01', 'x02', 'x03', 'x04'].includes(id)), 'known Clothing items are skipped');
    assert.equal(new Set(l.ids).size, l.ids.length);
  }
  assert.ok(tier3.some((l) => l.ids.length === 20), 'batches stay full');
});

test('tier 3 batches wrap around at the end of the list without repeating within a batch', () => {
  const { db, tiers } = newStores();
  for (let i = 0; i < 30; i++) tiers.insertItem.run('walmart', 3, 'r', `x${String(i).padStart(2, '0')}`, 'Toys', null);
  tiers.markBuilt(3, 'r');
  db.upsertItem.run('walmart', 'x01', 'Shirt', null, 'Clothing');
  const checker = new StoreChecker({ source: {}, db, tiers, loadConfig: () => ({ config: null, errors: [] }) });
  const config = { departments: ['Toys'] };
  const first = checker.tier3Ids('', config);
  assert.equal(first.length, 20);
  assert.ok(!first.includes('x01'));
  const second = checker.tier3Ids(first.at(-1), config);
  assert.deepEqual(second.slice(0, 9), Array.from({ length: 9 }, (_, i) => `x${21 + i}`));
  assert.ok(second.length <= 20 && new Set(second).size === second.length);
  assert.ok(second.slice(9).every((id) => id < first.at(-1)), 'after the end it starts over from the top');
});

test('after the search, Walmart\'s deal feeds add to the lists; online-only items are skipped in store checks', async () => {
  const day = makeDay({ start: '2026-11-03T10:30:00Z', catalog: CATALOG, config: { dealFeeds: true } });
  const feedPages = {
    'clearance:': { items: [{ itemId: 't1a', name: 'A', salePrice: 5 }, { itemId: 'f1', name: 'Feed clearance', salePrice: 3 }, { itemId: 'mk', name: 'Seller', salePrice: 1, sellerInfo: 'Toy Co' }],
      nextPage: '/v1/paginated/items?category=4171&specialOffer=clearance&soldByWmt=true&lastDoc=x' },
    'clearance:x': { items: [{ itemId: 'web', name: 'Online only', salePrice: 9 }] },
    'rollback:': { items: [{ itemId: 'f2', name: 'Feed rollback', salePrice: 4 }] },
    'reduced:': { items: [] },
  };
  Object.assign(day.source, {
    taxonomy: async () => [{ name: 'Toys', id: '4171' }],
    async request(path, q) {
      assert.equal(q.soldByWmt, 'true');
      return feedPages[`${q.specialOffer}:${q.lastDoc ?? ''}`] ?? { items: [] };
    },
    toProduct: (item) => ({ id: String(item.itemId), name: item.name, price: item.salePrice, category: 'Toys', seller: { isRetailer: true } }),
  });
  // 'web' is known to be sold online only.
  day.db.markOnlineOnly('walmart', ['web']);
  await day.runUntilIdle(); // lists (search, then feeds); checks wait for 5:00
  const st = day.checker.status();
  assert.deepEqual(st.lists.feeds, {
    feedsDone: 3, feedsTotal: 3, pages: 4, items: 5, addedBeyondSearch: 3, alreadyFoundBySearch: 1, otherSeller: 1, otherDepartments: 0,
  });
  assert.deepEqual(day.tiers.itemIds(1).sort(), ['f1', 't1a', 't1b', 'web']);
  assert.equal(day.tiers.offers().get('f2'), 'rollback');
  day.setClock('2026-11-03T11:00:00Z');
  await day.runUntilIdle();
  assert.ok(day.lookups.some((l) => l.ids.includes('f1')), 'feed items get store checks');
  assert.ok(!day.lookups.some((l) => l.ids.includes('web')), 'online-only items are skipped');
});

test('the tier 3 rebuild also searches each subcategory by name within it', async () => {
  const day = makeDay({ start: '2026-11-02T11:00:00Z', catalog: CATALOG, config: { tier3Subcategories: true } }); // Monday: rebuild day
  day.source.taxonomy = async () => [
    { name: 'Toys', id: '4171', children: [{ name: 'Dolls', id: '4171_1' }, { name: 'Shop by Age', id: '4171_9' }] },
    { name: 'Clothing', id: '5438', children: [{ name: 'Shirts', id: '5438_1' }] },
  ];
  const search = day.source.searchPage.bind(day.source);
  const withCategory = [];
  day.source.searchPage = async (q) => {
    if (q.categoryId) {
      withCategory.push([q.query, q.categoryId]);
      return { total: 2, products: [{ id: 'd1', name: 'Doll', price: 9, category: 'Toys', seller: { isRetailer: true } }, { id: 'x1', name: 'Item', price: 5, category: 'Toys', seller: { isRetailer: true } }] };
    }
    return search(q);
  };
  await day.runUntilIdle();
  assert.deepEqual(withCategory, [['toys', '4171'], ['Dolls', '4171_1']],
    'the department search within its category, then product subcategories of the configured departments');
  assert.ok(day.tiers.itemIds(3).includes('d1'), 'subcategory finds join tier 3');
  const { lastBuild } = day.checker.status().tier3;
  assert.equal(lastBuild.subcategories, 1);
  assert.ok(lastBuild.searches > 1, 'searches counted');
  assert.equal(lastBuild.startedAt.slice(0, 10), '2026-11-02');
});

/** Feed answers for the tier 3 tests: request(path, query) -> page, keyed by a function of the query. */
function withFeeds(day, pageFor) {
  const requests = [];
  Object.assign(day.source, {
    taxonomy: async () => [{ name: 'Toys', id: '4171', children: [] }],
    async request(path, q) {
      assert.equal(path, '/paginated/items');
      assert.equal(q.soldByWmt, 'true');
      requests.push({ ...q });
      day.advance(60000);
      return pageFor(q) ?? { items: [] };
    },
    toProduct: (item) => ({ id: String(item.itemId), name: item.name, price: item.salePrice, category: 'Toys', seller: { isRetailer: true } }),
  });
  return requests;
}

test('the tier 3 rebuild keeps last week\'s list (but not online-only or excluded items) and adds what it finds', async () => {
  const day = makeDay({ start: '2026-11-02T11:00:00Z', catalog: CATALOG }); // Monday
  // Last week's list: one item seen on a shelf, one not checked yet, one Walmart sells online only,
  // one excluded from Walmart's API, and one this week's searches find again.
  for (const id of ['shelf1', 'unchecked1', 'online1', 'excluded1', 'x1']) day.tiers.insertItem.run('walmart', 3, 'old', id, 'Toys', null);
  day.tiers.markBuilt(3, 'old');
  day.db.recordStorePrices('walmart', 'A', [{ itemId: 'shelf1', price: 4, seller: 'Walmart.com', inStock: true }], '2026-11-01');
  day.db.markOnlineOnly('walmart', ['online1']);
  day.db.markRefused('walmart', 'excluded1', '2026-11-01', 'store');
  await day.runUntilIdle();
  const ids = day.tiers.itemIds(3);
  for (const id of ['shelf1', 'unchecked1', 'x1']) assert.ok(ids.includes(id), id);
  for (const id of ['online1', 'excluded1']) assert.ok(!ids.includes(id), `${id} left out`);
  const { lastBuild } = day.checker.status().tier3;
  assert.deepEqual([lastBuild.refound, lastBuild.carriedOver], [1, 2]);
  assert.equal(lastBuild.items, lastBuild.foundBySearch + lastBuild.carriedOver);
  const sample = day.tiers.sample(2);
  assert.equal(sample.length, 2);
  assert.ok(sample.every((r) => ids.includes(r.id) && r.listedIn === 'Toys'));
  assert.deepEqual(day.tiers.sample(10, { kept: true }).map((r) => r.id).sort(), ['shelf1', 'unchecked1'], 'carried-over items are marked');
});

/** A department feed in item-id order, `size` per page, starting after lastDoc. */
const feedOver = (listings, size = 2) => (q) => {
  const after = listings.filter((l) => l.itemId > Number(q.lastDoc ?? 0));
  const page = after.slice(0, size);
  return { items: page, nextPage: after.length > size ? `/v1/paginated/items?category=4171&soldByWmt=true&lastDoc=${page.at(-1).itemId}` : null };
};

test('each night re-reads the last weeks of listings: ones priced since and sold in stores join tier 3, and the frontier moves', async () => {
  const day = makeDay({ start: '2026-11-03T10:30:00Z', catalog: CATALOG, config: { nightlyNewItems: true, newItemsWeeks: 8, newItemsDepartments: ['Toys'] } }); // Tuesday
  day.tiers.insertItem.run('walmart', 3, 'old', '205', 'Toys', null);
  day.tiers.markBuilt(3, 'old');
  day.db.setMeta('newItems:from:walmart:Toys', '21600000000'); // the old per-department cursor places the first window
  const listings = [
    { itemId: 21100000000, name: 'Older than the window', salePrice: 3 },
    { itemId: 21300000000, name: 'Priced weeks ago, never found', salePrice: 9 },
    { itemId: 21350000000, name: 'Walmart.com only', salePrice: 12 },
    { itemId: 21400000000, name: 'Not priced yet' },
    { itemId: 21650000000, name: 'New lamp', salePrice: 20 },
    { itemId: 21700000000, name: 'New, not priced yet' },
    // Above the newest real listings, as in Walmart's feeds: video episodes (ids
    // ending 001-003, never available), an old far-out listing, a 12-digit id.
    ...[1, 2].map((n) => ({ itemId: 40000000000 + n, name: `Episode ${n}`, salePrice: 1.99, stock: 'Not available' })),
    { itemId: 88411627680, name: 'Old laptop', salePrice: 1090, stock: 'Not available' },
    { itemId: 190052277878, name: 'Bedding with a 12-digit id', salePrice: 125.8 },
  ];
  const requests = withFeeds(day, feedOver(listings));
  // The feeds don't say what's sold in stores; Walmart.com's lookup does.
  const onlinePrices = day.source.onlinePrices.bind(day.source);
  day.source.onlinePrices = async (ids) => {
    const out = await onlinePrices(ids);
    if (out.has('21350000000')) out.set('21350000000', { ...out.get('21350000000'), onlineOnly: true });
    return out;
  };
  day.source.taxonomy = async () => [{ name: 'Toys', id: '4171', children: [] }, { name: 'Home', id: '4044', children: [] }];
  day.config.departments = ['Toys', 'Home'];
  await day.runUntilIdle();
  day.setClock('2026-11-03T11:00:00Z');
  await day.runUntilIdle();
  const ids = day.tiers.itemIds(3);
  for (const id of ['21300000000', '21650000000']) assert.ok(ids.includes(id), id);
  for (const id of ['21100000000', '21350000000', '21400000000', '21700000000', '40000000001']) assert.ok(!ids.includes(id), `${id} left out`);
  assert.deepEqual([...new Set(requests.map((q) => q.category))], ['4171'], 'only the newItemsDepartments');
  assert.ok(day.source.onlineLookups.some((l) => l.includes('21350000000')), 'unknown listings are looked up first');
  assert.equal(requests[0].lastDoc, String(21600000000 - 8 * 50e6), 'the window: 8 weeks of ids before the frontier');
  assert.deepEqual(day.db.getMeta('newItems:frontiers:walmart'), [{ day: '2026-11-03', id: 21650000000 }], 'the old laptop isn\'t the frontier');
  const { newItems } = day.checker.status();
  assert.equal(newItems.added, 2);
  assert.equal(newItems.notInStores, 1);
  assert.ok(day.lookups.some((l) => l.ids.includes('21650000000')), 'new listings get tier 3 store checks');

  // The next night: what Walmart priced since joins, though it's behind the frontier.
  listings[3].salePrice = 4;
  listings[5].salePrice = 6;
  const lookupsBefore = day.source.onlineLookups.length;
  day.setClock('2026-11-04T10:30:00Z');
  await day.runUntilIdle();
  day.setClock('2026-11-04T11:00:00Z');
  await day.runUntilIdle();
  for (const id of ['21400000000', '21700000000']) assert.ok(day.tiers.itemIds(3).includes(id), id);
  assert.ok(!day.source.onlineLookups.slice(lookupsBefore).some((l) => l.includes('21350000000')), 'a known online-only listing isn\'t looked up again');
  assert.equal(day.db.getMeta('newItems:frontiers:walmart').at(-1).id, 21700000000);
});

test('on rebuild day the new listings also go into the rebuild', async () => {
  const day = makeDay({ start: '2026-11-02T10:30:00Z', catalog: CATALOG, config: { nightlyNewItems: true } }); // Monday
  day.tiers.insertItem.run('walmart', 3, 'old', '205', 'Toys', null);
  day.tiers.markBuilt(3, 'old');
  withFeeds(day, feedOver([{ itemId: 206, name: 'New lamp', salePrice: 9 }, { itemId: 9000000000, name: 'Episode' }]));
  await day.runUntilIdle();
  day.setClock('2026-11-02T11:00:00Z');
  await day.runUntilIdle();
  assert.equal(day.tiers.builtRun(3), '2026-11-02:t3', 'rebuilt');
  assert.ok(day.tiers.itemIds(3).includes('206'), 'kept although no store has checked it yet');
});

test('shelf listings: priced, a normal id, not a video episode', async () => {
  const { isShelfListing } = await import('../src/retailers/walmart/tierLists.js');
  assert.equal(isShelfListing({ itemId: 21400510966, salePrice: 692.99, stock: 'Available' }), true);
  assert.equal(isShelfListing({ itemId: 21400510001, salePrice: 5, stock: 'Available' }), true, 'an available item ending 001');
  assert.equal(isShelfListing({ itemId: 40556741003, salePrice: 1.99, stock: 'Not available' }), false, 'episode');
  assert.equal(isShelfListing({ itemId: 22004750001, stock: 'Not available' }), false, 'unpriced');
  assert.equal(isShelfListing({ itemId: 190052277878, salePrice: 125.8 }), false, '12-digit id');
});

test('tier 3: a search page that finds nothing new ends that search', async () => {
  const { tiers } = newStores();
  const known = Array.from({ length: 50 }, (_, i) => ({ id: `k${i}`, price: 2 }));
  const fresh = Array.from({ length: 30 }, (_, i) => ({ id: `n${i}`, price: 2 }));
  // Page 1 new, page 2 all already listed, page 3 would have new ones.
  const source = fakeSearch({ all: [...fresh.slice(0, 25), ...known.slice(0, 25), ...fresh.slice(25)] });
  for (const k of known) tiers.insertItem.run('walmart', 3, 'r', k.id, 'Toys', null);
  tiers.startRun('r', { tiers: [{ tier: 3, filterSets: [[]] }], departments: ['Toys'], queriesFor: () => ['toys'], baseFilters: [] });
  let job;
  while ((job = tiers.nextJob('r'))) await tiers.runJob('r', job, source);
  assert.deepEqual(source.requests.map((r) => r.start), [1, 26], 'page 3 dropped after an all-known page 2');
  assert.equal(tiers.count(3, 'r'), 75);

  // Tiers 1 and 2 stay exhaustive.
  const { tiers: t2 } = newStores();
  const deals = fakeSearch({ 'special_offers:Clearance': [...fresh.slice(0, 25), ...known.slice(0, 25), ...fresh.slice(25)] });
  for (const k of known.slice(0, 25)) t2.insertItem.run('walmart', 1, 'r', k.id, 'Toys', null);
  t2.startRun('r', { tiers: [{ tier: 1, filterSets: [['special_offers:Clearance']] }], departments: ['Toys'], queriesFor: () => ['toys'], baseFilters: [] });
  while ((job = t2.nextJob('r'))) await t2.runJob('r', job, deals);
  assert.deepEqual(deals.requests.map((r) => r.start), [1, 26, 51]);
});

test('tier 3: a page of items set aside for the first time doesn\'t end the search; one seen before does', async () => {
  const { tiers } = newStores();
  const other = Array.from({ length: 25 }, (_, i) => ({ id: `o${i}`, price: 2 })); // another department
  const wanted = Array.from({ length: 30 }, (_, i) => ({ id: `w${i}`, price: 2 }));
  const keep = (p) => !p.id.startsWith('o');
  // Search "a": page 1 wanted, page 2 other-department items (new), page 3 wanted.
  const a = fakeSearch({ all: [...wanted.slice(0, 25), ...other, ...wanted.slice(25)] });
  tiers.startRun('r', { tiers: [{ tier: 3, filterSets: [[]] }], departments: ['Toys'], queriesFor: () => ['a'], baseFilters: [] });
  let job;
  while ((job = tiers.nextJob('r'))) await tiers.runJob('r', job, a, { keep });
  assert.deepEqual(a.requests.map((r) => r.start), [1, 26, 51], 'page 3 still read');
  assert.equal(tiers.count(3, 'r'), 30);
  // Search "b" in the same build: page 1 new, page 2 the same other-department items (seen before): ends there.
  const fresh = Array.from({ length: 30 }, (_, i) => ({ id: `f${i}`, price: 2 }));
  const b = fakeSearch({ all: [...fresh.slice(0, 25), ...other, ...fresh.slice(25)] });
  tiers.enqueue('r', { tier: 3, department: 'Toys', query: 'b', filters: [] });
  while ((job = tiers.nextJob('r'))) await tiers.runJob('r', job, b, { keep });
  assert.deepEqual(b.requests.map((r) => r.start), [1, 26], 'page 3 dropped');
  tiers.markBuilt(3, 'r');
  assert.equal(tiers.db.prepare('SELECT COUNT(*) n FROM search_set_aside').get().n, 0, 'cleared when the build completes');
});

test('tier 3 store lookups drop items none of the daily stores has from the list', async () => {
  const day = makeDay({ start: '2026-11-03T10:30:00Z', catalog: CATALOG }); // Tuesday
  for (const id of ['x1', 'gone', 'onlyB']) day.tiers.insertItem.run('walmart', 3, 'old', id, 'Toys', null);
  day.tiers.markBuilt(3, 'old');
  const lookup = day.source.storeLookup.bind(day.source);
  // 'gone': no daily store answers for it; 'onlyB': only store B carries it.
  const unknown = (id, storeId) => id === 'gone' || (id === 'onlyB' && storeId !== 'B');
  day.source.storeLookup = async (ids, storeId) => {
    const res = await lookup(ids.filter((id) => !unknown(id, storeId)), storeId);
    return { ...res, missing: ids.filter((id) => unknown(id, storeId)) };
  };
  await day.runUntilIdle();
  day.setClock('2026-11-03T11:00:00Z');
  await day.runUntilIdle();
  assert.deepEqual(day.tiers.itemIds(3), ['onlyB', 'x1']);
});

test('tier 3: a search past 1,000 splits into subcategories (not left-out ones or shop pages), then prices, then both price orders', async () => {
  const { tiers } = newStores();
  // Toys 4171: Dolls (1,600 items: 1,200 in the $3-4 band) and Games (300); a left-out
  // and a shop-page subcategory with items that mustn't be searched.
  const items = [
    ...Array.from({ length: 1200 }, (_, i) => ({ id: `d${i}`, price: 3.01 + (i % 90) / 100, cat: '4171_1' })),
    ...Array.from({ length: 400 }, (_, i) => ({ id: `e${i}`, price: 10 + (i % 50), cat: '4171_1' })),
    ...Array.from({ length: 300 }, (_, i) => ({ id: `g${i}`, price: 8, cat: '4171_2' })),
    ...Array.from({ length: 50 }, (_, i) => ({ id: `x${i}`, price: 5, cat: '4171_3' })),
    ...Array.from({ length: 50 }, (_, i) => ({ id: `s${i}`, price: 5, cat: '4171_4' })),
  ];
  const taxonomy = { 4171: ['4171_1', '4171_2', '4171_3', '4171_4'] };
  const names = { '4171_1': 'Dolls', '4171_2': 'Games', '4171_3': 'Puzzles', '4171_4': 'Shop Toys by Age' };
  const requests = [];
  const source = {
    async searchPage({ lo, hi, start, sort, categoryId }) {
      requests.push({ categoryId, lo, hi, sort, start });
      let found = items.filter((i) => (!categoryId || i.cat === categoryId || i.cat.startsWith(`${categoryId}_`))
        && (lo == null || (i.price >= lo && i.price <= hi)));
      if (sort) found = [...found].sort((a, b) => (sort === 'ascending' ? a.price - b.price : b.price - a.price));
      const page = found.slice(start - 1, start - 1 + PAGE);
      return { total: found.length, products: page.map((i) => ({ id: i.id, price: i.price, name: i.id, category: 'Toys', seller: { isRetailer: true } })) };
    },
  };
  const childrenOf = (id) => (taxonomy[id] ?? []).map((c) => ({ id: c, name: names[c] }))
    .filter((c) => c.id !== '4171_3' && !/shop .* by/i.test(c.name)); // Puzzles left out; a shop page
  tiers.startRun('r', { tiers: [{ tier: 3, filterSets: [[]] }], departments: ['Toys'], queriesFor: () => ['toys'], baseFilters: [], categoryOf: () => '4171' });
  let job;
  while ((job = tiers.nextJob('r'))) await tiers.runJob('r', job, source, { childrenOf });
  const searched = new Set(requests.map((r) => r.categoryId));
  assert.deepEqual([...searched].sort(), ['4171', '4171_1', '4171_2'], 'split into subcategories, skipping the left-out one and the shop page');
  assert.ok(!requests.some((r) => r.categoryId === '4171' && r.lo != null), 'no price bands where subcategories split it');
  assert.deepEqual([...new Set(requests.filter((r) => r.categoryId === '4171_1' && r.lo === 3 && r.hi === 4).map((r) => r.sort))], [null, 'ascending', 'descending'], 'a crowded $1 band is read from both ends');
  const listed = new Set(tiers.db.prepare("SELECT item_id FROM tier_items WHERE run = 'r'").all().map((r) => r.item_id));
  for (const id of ['d0', 'd1', 'd1199', 'e399', 'g299']) assert.ok(listed.has(id), id);
  assert.ok(!listed.has('x0') && !listed.has('s0'));
  assert.equal(listed.size, 1900, 'every Dolls and Games item reached');
});

/** A Tuesday in the tier 3 phase with a walk of the Toys feed: `listings` and what Walmart.com and the stores say of them. */
function makeWalk(listings, { online, stores }) {
  const day = makeDay({ start: '2026-11-03T15:00:00Z', catalog: CATALOG, config: { walkDepartments: ['Toys'] } }); // 9am
  day.source.taxonomy = async () => [{ name: 'Toys', id: '4171', children: [] }];
  for (const id of ['101', 'x1', 'x2']) day.tiers.insertItem.run('walmart', 3, 'old', id, 'Toys', null);
  day.tiers.markBuilt(3, 'old');
  day.db.setMeta('newItems:frontiers:walmart', [{ day: '2026-11-02', id: 21600000000 }]);
  const calls = [];
  const requests = withFeeds(day, feedOver(listings));
  const feed = day.source.request;
  day.source.request = async (path, q) => { calls.push('feed'); return feed(path, q); };
  const base = { onlinePrices: day.source.onlinePrices.bind(day.source), storeLookup: day.source.storeLookup.bind(day.source) };
  const walked = (ids) => ids.some((id) => listings.some((l) => String(l.itemId) === String(id)) && id !== '101');
  day.source.onlinePrices = async (ids, opts) => {
    if (!opts) return base.onlinePrices(ids);
    calls.push('online');
    day.advance(60000);
    return new Map(ids.filter((id) => online[id]).map((id) => [id, { price: 9, isWalmart: true, onlineOnly: false, ...online[id] }]));
  };
  day.source.storeLookup = async (ids, storeId, opts) => {
    const answers = (list) => list.filter((id) => stores[id]?.[storeId]).map((id) => ({ itemId: id, title: `Item ${id}`, category: 'Toys', price: 5, isWalmart: true, inStock: true, seller: 'Walmart.com', ...stores[id][storeId] }));
    const missing = ids.filter((id) => walked([id]) && !stores[id]?.[storeId]);
    if (!opts) { // a tier 3 lookup: other items get the usual answers
      calls.push(walked(ids) ? 'tier 3 with walked' : 'tier 3');
      const others = await base.storeLookup(ids.filter((id) => !walked([id])), storeId);
      return { found: [...others.found, ...answers(ids)], missing };
    }
    calls.push(`store ${storeId}`);
    day.advance(60000);
    return { found: answers(ids), missing };
  };
  day.db.setMeta('check:state', { ...day.checker.ensureCycle(day.config), phase: 'tier3' });
  return { ...day, calls, requests };
}

const WALK_LISTINGS = [
  { itemId: 101, name: 'On the list already', salePrice: 3 },
  { itemId: 201, name: 'On the shelf at A', salePrice: 9 },
  { itemId: 202, name: 'Available online and in stores', salePrice: 9 },
  { itemId: 203, name: 'Walmart.com only', salePrice: 9 },
  { itemId: 204, name: 'Sold out online, in stock at B', salePrice: 9 },
  { itemId: 205, name: 'Sold out at the stores', salePrice: 9 },
  { itemId: 206, name: 'Not priced' },
  { itemId: 207, name: 'Unknown to Walmart.com (skipped)', salePrice: 9 },
  { itemId: 208, name: 'Another seller online, Walmart in stores at the same price', salePrice: 9 },
];
const WALK_ANSWERS = {
  online: { 201: { signature: 'w201' }, 202: { signature: 'w202', offerType: 'ONLINE_AND_STORE', availableOnline: true }, 203: { onlineOnly: true }, 204: { signature: 'w204' }, 205: { signature: 'w205' }, 208: { signature: 'w208', isWalmart: false } },
  stores: {
    201: { A: { signature: 's201', price: 4 }, B: { signature: 's201b', price: 6, inStock: false } },
    202: { A: { signature: 'w202', price: 9 }, B: { signature: 's202', price: 6 } },
    204: { B: { signature: 's204', price: 7 } },
    205: { A: { signature: 's205', inStock: false } },
    207: { A: { signature: 's207' } },
    208: { A: { signature: 'w208' } },
  },
};

test('feed walk: items a daily store has, or sold in stores and available online, join the tier 3 list; it takes turns with the lookups', async () => {
  const day = makeWalk(WALK_LISTINGS, WALK_ANSWERS);
  await day.checker.step();
  for (let i = 0; i < 30 && !day.checker.status().walk[0].doneAt; i++) await day.checker.step();
  assert.deepEqual(day.tiers.itemIds(3), ['101', '201', '202', '204', '208', 'x1', 'x2']);
  assert.deepEqual(day.calls.filter((c) => !c.startsWith('tier 3')), [...day.requests.map(() => 'feed'), 'online', 'store A', 'store B']);
  for (let i = 1; i < day.calls.length; i++) assert.notEqual(day.calls[i].startsWith('tier 3'), day.calls[i - 1].startsWith('tier 3'), 'turns');
  const prices = day.db.db.prepare("SELECT store_id s, item_id i, price p, confirmed c FROM store_latest WHERE item_id LIKE '2%' AND item_id <> '202' ORDER BY i, s").all().map((r) => [r.s, r.i, r.p, r.c]);
  assert.deepEqual(prices, [['A', '201', 4, 1], ['B', '201', 6, 1], ['B', '204', 7, 1], ['A', '208', 5, 0]],
    'saved with their prices, an answer repeating the online offer as not confirmed; nothing of the others');
  assert.ok(day.db.item('walmart', '202').online_signature, 'its online offer is saved; the lookups get its store prices');
  assert.equal(day.db.items('walmart', ['203', '205', '207']).size, 0);
  const [w] = day.checker.status().walk;
  assert.deepEqual([w.percentRead, w.listings, w.alreadyListed, w.onlineOnly, w.unknownOnline, w.soldInStores, w.checked, w.added, w.addedAvailableOnline, w.onListNow],
    [100, 9, 1, 1, 1, 5, 4, 4, 1, 4]);

  // Done: not walked again for 60 days.
  const n = day.requests.length;
  for (let i = 0; i < 6; i++) await day.checker.step();
  assert.equal(day.requests.length, n);
  day.setClock('2027-01-05T15:00:00Z');
  day.db.setMeta('check:state', { ...day.checker.state, day: '2027-01-05', phase: 'tier3' });
  for (let i = 0; i < 3; i++) await day.checker.step();
  assert.ok(day.requests.length > n);
  // A rebuild keeps the mark of what only the walk found.
  day.tiers.carryOver('old', 'new');
  day.tiers.markBuilt(3, 'new');
  assert.deepEqual(day.tiers.walkedItems().get('Toys'), { onListNow: 4, withDealNow: 0 });
});

test('walkedItems counts finds with a store deal (not repeats of the online offer), reading the deals once', () => {
  const { db, tiers } = newStores();
  for (const id of ['1', '2', '3', '4']) tiers.insertItem.run('walmart', 3, 'r', id, 'Toys', id === '4' ? null : 'walk');
  tiers.markBuilt(3, 'r');
  const deal = db.db.prepare("INSERT INTO store_markdowns (retailer, store_id, item_id, date, price, confirmed, kind) VALUES ('walmart', ?, ?, '2026-12-26', 5, ?, 'markdown')");
  deal.run('A', '1', 1); deal.run('B', '1', 1); deal.run('A', '2', 0); deal.run('A', '4', 1);
  const queries = [];
  const { prepare } = db.db;
  db.db.prepare = (sql) => { queries.push(sql); return prepare.call(db.db, sql); };
  assert.deepEqual(tiers.walkedItems().get('Toys'), { onListNow: 3, withDealNow: 1 });
  delete db.db.prepare;
  // Dec 26: a subquery per item read every deal for thousands of items and took the site down.
  const plan = db.db.prepare(`EXPLAIN QUERY PLAN ${queries.find((q) => q.includes('store_markdowns'))}`).all({ retailer: 'walmart', run: 'r' }).map((r) => r.detail);
  assert.ok(!plan.some((d) => d.includes('CORRELATED')), plan.join('; '));
});

test('feed walk: on a new day the items waiting for a store check are looked up online again', async () => {
  const day = makeWalk(WALK_LISTINGS, WALK_ANSWERS);
  while (day.calls.at(-1) !== 'store A') await day.checker.step();
  const before = day.calls.length;
  day.setClock('2026-11-04T15:00:00Z');
  day.db.setMeta('check:state', { ...day.checker.state, day: '2026-11-04', phase: 'tier3' });
  for (let i = 0; i < 12; i++) await day.checker.step();
  assert.deepEqual(day.calls.slice(before).filter((c) => !c.startsWith('tier 3')), ['online', 'store A', 'store B']);
  assert.ok(day.tiers.itemIds(3).includes('204'));
});

test('feed walk: a failing call pauses only the walk, and is skipped after 6 tries', async () => {
  const day = makeWalk(WALK_LISTINGS, WALK_ANSWERS);
  const { request } = day.source;
  const asked = [];
  day.source.request = async (path, q) => {
    asked.push(q.lastDoc);
    if (q.lastDoc === '0') throw new Error('Walmart API 500: oops');
    return request(path, q);
  };
  for (let i = 0; i < 4; i++) assert.equal(await day.checker.step(), true);
  assert.deepEqual([asked.length, day.calls.filter((c) => c === 'tier 3').length], [1, 4], 'the lookups go on');
  assert.equal(day.checker.status().recentErrors.at(-1).message, 'feed walk, Toys: Walmart API 500: oops');
  for (let i = 0; i < 60 && !day.checker.status().walk[0].doneAt; i++) await day.checker.step();
  assert.deepEqual(asked, ['0', '0', '0', '0', '0', '0', '1000000']);
  assert.equal(day.checker.status().walk[0].skipped, 1);
});

test('tier 3: a first page with nothing new still gets its later pages; a later one with nothing new ends them', async () => {
  const { tiers } = newStores();
  const known = Array.from({ length: 25 }, (_, i) => ({ id: `k${i}`, price: 2 }));
  const fresh = Array.from({ length: 50 }, (_, i) => ({ id: `n${i}`, price: 2 }));
  // Page 1 all known (e.g. a subcategory whose top items its parent search listed), page 2 new.
  const source = fakeSearch({ all: [...known, ...fresh] });
  for (const k of known) tiers.insertItem.run('walmart', 3, 'r', k.id, 'Toys', null);
  tiers.startRun('r', { tiers: [{ tier: 3, filterSets: [[]] }], departments: ['Toys'], queriesFor: () => ['toys'], baseFilters: [] });
  let job;
  while ((job = tiers.nextJob('r'))) await tiers.runJob('r', job, source);
  assert.deepEqual(source.requests.map((r) => r.start), [1, 26, 51]);
  assert.equal(tiers.count(3, 'r'), 75);
});

test('the settings\' left-out categories: items in them aren\'t kept, and they and unlisted shop pages aren\'t searched', () => {
  const { db, tiers } = newStores();
  const checker = new StoreChecker({ source: {}, db, tiers, loadConfig: () => ({}) });
  // 4044_4 is a left-out shop page: not searched, but items filed under it are kept.
  const config = { departments: ['Home'], leftOutCategories: ['4044_2', '4044_4'], leftOutItemCategories: ['4044_2'], listedCategories: ['4044', '4044_1', '4044_2', '4044_3', '4044_4'] };
  const keep = checker.keepProduct(config);
  assert.equal(keep({ id: '1', category: 'Home', categoryNode: '4044_1_5' }), true);
  assert.equal(keep({ id: '2', category: 'Home', categoryNode: '4044_2_5' }), false, 'in a left-out category');
  assert.equal(keep({ id: '4', category: 'Home', categoryNode: '4044_4' }), true, 'filed under a left-out shop page');
  assert.equal(keep({ id: '3', category: 'Toys', categoryNode: '4171_1' }), false, 'another department');
  const taxonomy = [{ id: '4044', name: 'Home', children: [
    { id: '4044_1', name: 'Bath', children: [{ id: '4044_1_1', name: 'Towels' }, { id: '4044_1_2', name: 'Shop by Brand' }] },
    { id: '4044_2', name: 'Bedding' },
    { id: '4044_3', name: 'Featured Shops' }, // listed in the file and not left out: the owner's choice wins
    { id: '4044_4', name: 'Shop All Candles' },
  ] }];
  const childrenOf = checker.childrenOf(config, taxonomy);
  assert.deepEqual(childrenOf('4044').map((c) => c.name), ['Bath', 'Featured Shops']);
  assert.deepEqual(childrenOf('4044_1').map((c) => c.name), ['Towels'], 'a shop page below the file\'s levels is skipped');
});

test('turning nightly new listings off during a run stops it and withdraws its additions no store has answered for', async () => {
  const day = makeDay({ start: '2026-11-03T12:00:00Z', catalog: CATALOG, config: { nightlyNewItems: false } }); // Tuesday
  for (const id of ['21300000000', '21400000000', '21500000000', '205']) day.tiers.insertItem.run('walmart', 3, 'old', id, 'Toys', null);
  day.tiers.markBuilt(3, 'old');
  // 21400000000 was found by a search and has a store price; 205 is outside the window.
  day.db.recordStorePrices('walmart', 'A', [{ itemId: '21400000000', price: 4, seller: 'Walmart.com', inStock: true }], '2026-11-02');
  day.checker.state = { day: '2026-11-03', phase: 'newItems', listRun: '2026-11-03:t12', searches: 0, lookups: 0, rows: 0, tier3Lookups: 0, probeStores: ['A', 'B'],
    newItems: { jobs: [{ department: 'Toys', category: '4171' }], index: 0, query: null, pages: 3, jobPages: 3, from: 21200000000, frontier: 21600000000, newest: 21600000000 } };
  await day.checker.step();
  assert.deepEqual(day.tiers.itemIds(3).sort(), ['205', '21400000000']);
  const st = day.checker.status();
  assert.equal(st.phase, 'tier3');
  assert.equal(st.newItems.withdrawn, 2);
});
