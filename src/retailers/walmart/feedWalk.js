// The feed walk: read the whole Walmart feed (sold by Walmart) of the
// settings' walkDepartments once, in item-number order, for shelf items that
// Walmart's search doesn't show (Dec 24: 8 of 17 items sampled as in stock at a
// daily store weren't on the tier 3 list, and the in-store search found 1 of 12
// such items by its own name). In the tier3 phase it takes turns with the
// tier 3 lookups, one Walmart call each (see StoreChecker.step), so it runs over
// days: Food has 318,000 listings. Each step does the first of these that applies:
//
//   store   a batch of 20 at the next daily store. Items a store has in stock
//           with an answer of its own (not Walmart.com's offer repeated) join
//           the tier 3 list, with that price
//   online  Walmart.com's offer for 20 listings; the ones not sold online only,
//           and the ones it doesn't know (Dec 25: 2 of 45 of those answered at
//           a store), go on to the stores
//   feed    the next page (200 listings): priced ones not on the list yet
//
// What's turned down is only counted, not saved (hundreds of thousands of
// items). Progress is saved after every step, per department. Methods of
// StoreChecker (mixed into its prototype), so `this` is the checker.
import { LOOKUP_BATCH as BATCH, isWalmartSeller } from './liveSource.js';
import { addCounts, isShelfListing } from './tierLists.js';

const WALK_AGAIN_DAYS = 60; // older listings can come to stores later, so a department is walked again after this
const PAUSE_MS = 5 * 60000; // after a failed call, the walk waits this long (the tier 3 lookups go on)
const MAX_TRIES = 6; // a call that keeps failing is then skipped
const SKIP_IDS = 1e6; // how far to move past a feed page that keeps failing (item numbers)
const COUNTS = ['pages', 'listings', 'alreadyListed', 'onlineOnly', 'unknownOnline', 'soldInStores', 'checked', 'added', 'addedUnknownOnline', 'skipped'];

export const feedWalk = {
  /**
   * One Walmart call of the walk.
   * @returns {Promise<boolean>} false when there was nothing to do, or the call failed
   */
  async walkStep(state, config) {
    const now = this.now().getTime();
    const stores = config.dailyStores.filter((id) => config.stores.some((s) => s.id === id));
    if (!config.walkDepartments?.length || !stores.length || !this.tiers.builtRun(3) || now < (this.walkPausedUntil ?? 0)) return false;
    const due = config.walkDepartments.filter((d) => {
      const doneAt = this.meta('walk', d)?.doneAt;
      return !doneAt || now - Date.parse(doneAt) > WALK_AGAIN_DAYS * 86400000;
    });
    if (!due.length) return false;
    let walk = null;
    let next = null;
    let department = null;
    try {
      const categories = new Map((await this.departmentCategories(config)).map((c) => [c.department, c.category]));
      department = due.find((d) => categories.has(d));
      if (!department) return false;
      walk = this.walkOf(department, state.day);
      next = nextCall(walk);
      if (next === 'store') await this.walkStore(walk, { stores, department, day: state.day });
      else if (next === 'online') await this.walkOnline(walk);
      else if (next === 'feed') await this.walkFeed(walk, { category: categories.get(department), config });
      walk.failures = 0;
    } catch (err) {
      this.noteError(`feed walk${department ? `, ${department}` : ''}: ${err.message}`);
      this.walkPausedUntil = now + PAUSE_MS;
      if (!walk) return false;
      walk.failures += 1;
      if (walk.failures >= MAX_TRIES) skipCall(walk, next);
      this.setMeta('walk', walk, department);
      return false;
    }
    if (nextCall(walk) === null) {
      const { startedAt, total, counts } = walk;
      walk = { startedAt, doneAt: this.now().toISOString(), total, counts };
      console.log(`feed walk, ${department}: done, ${counts.added} items added`);
    }
    this.setMeta('walk', walk, department);
    return true;
  },

  /**
   * A department's walk: the one under way, or a new one.
   *   after     the feed is read up to this item number
   *   listings  ids to look up on Walmart.com
   *   offers    Walmart.com's answers of `day` for ids to check in stores (null: unknown there)
   *   batch     the ids being checked, the next store, and those added so far
   */
  walkOf(department, day) {
    const saved = this.meta('walk', department);
    const walk = saved && !saved.doneAt ? saved : {
      startedAt: this.now().toISOString(), day, after: '0', feedDone: false, total: null,
      listings: [], offers: {}, batch: null, failures: 0, counts: addCounts({}, {}, COUNTS),
    };
    if (walk.day !== day) {
      // A store's answer can only be told from Walmart.com's offer of the same day.
      const { ids = [], added = [] } = walk.batch ?? {};
      const again = [...ids.filter((id) => !added.includes(id)), ...Object.keys(walk.offers).filter((id) => !ids.includes(id))];
      Object.assign(walk, { day, batch: null, offers: {}, listings: [...again, ...walk.listings] });
    }
    return walk;
  },

  async walkFeed(walk, { category, config }) {
    const page = await this.feedPage({ category, soldByWmt: 'true', lastDoc: walk.after });
    const products = page.items.filter((i) => isShelfListing(i) && isWalmartSeller(i)).map(this.toProduct).filter(this.keepProduct(config));
    const ids = products.map((p) => p.id);
    const listed = this.tiers.listedIn(this.tiers.builtRun(3), 3, ids);
    const known = this.db.items(this.retailer, ids);
    const fresh = ids.filter((id) => !listed.has(id));
    const candidates = fresh.filter((id) => known.get(id)?.online_only !== 1);
    // Past the newest listing the feeds hold unpriced items and videos (the nightly new listings read that end).
    const frontier = this.frontier(config);
    walk.feedDone = !page.next || (frontier > 0 && page.items.every((i) => Number(i.itemId) > frontier));
    walk.after = String(page.next?.lastDoc ?? walk.after);
    walk.total = Number(page.next?.remainingHits) || walk.total;
    walk.listings.push(...candidates);
    walk.counts = addCounts(walk.counts, {
      pages: 1, listings: page.items.length, alreadyListed: listed.size, onlineOnly: fresh.length - candidates.length,
    }, COUNTS);
  },

  async walkOnline(walk) {
    const ids = walk.listings.slice(0, BATCH);
    const online = await this.source.onlinePrices(ids, { remember: false });
    const toCheck = ids.filter((id) => !online.get(id)?.onlineOnly);
    for (const id of toCheck) walk.offers[id] = online.get(id) ?? null;
    walk.listings = walk.listings.slice(BATCH);
    const unknown = toCheck.filter((id) => !online.has(id)).length;
    walk.counts = addCounts(walk.counts, {
      onlineOnly: ids.length - toCheck.length, unknownOnline: unknown, soldInStores: toCheck.length - unknown,
    }, COUNTS);
  },

  async walkStore(walk, { stores, department, day }) {
    const batch = walk.batch ?? { ids: Object.keys(walk.offers).slice(0, BATCH), store: 0, added: [] };
    const storeId = stores[batch.store];
    const { offers } = walk;
    const { found } = await this.source.storeLookup(batch.ids, storeId, { remember: false });
    const added = found.filter((r) => !batch.added.includes(r.itemId) && r.isWalmart && r.inStock && r.price > 0
      && r.signature !== offers[r.itemId]?.signature).map((r) => r.itemId);
    for (const id of added) {
      this.tiers.addWalked(id, department);
      this.db.saveOnlineLookup(this.retailer, id, offers[id] ?? undefined, day);
    }
    batch.added.push(...added);
    this.db.recordStoreLookup(this.retailer, storeId, { found: found.filter((r) => batch.added.includes(r.itemId)) }, day);
    batch.store += 1;
    walk.batch = batch;
    const done = batch.store >= stores.length;
    // The unknown ones are about half of the store checks; addedUnknownOnline shows whether they're worth it.
    const unknown = added.filter((id) => !offers[id]).length;
    walk.counts = addCounts(walk.counts, { added: added.length, addedUnknownOnline: unknown, checked: done ? batch.ids.length : 0 }, COUNTS);
    if (done) dropBatch(walk);
  },

  /** Each walk department's progress, and what the walk found that's on the list now. */
  walkStatus(config) {
    const found = this.tiers.walkedItems();
    return (config?.walkDepartments ?? []).map((department) => {
      const w = this.meta('walk', department);
      if (!w) return { department, startedAt: null };
      return {
        department, startedAt: w.startedAt, doneAt: w.doneAt ?? null,
        percentRead: w.doneAt ? 100 : w.total ? Math.min(99, Math.round((w.counts.listings / w.total) * 100)) : 0,
        listingsInFeed: w.total, ...w.counts, ...(w.failures ? { failures: w.failures } : {}),
        ...(found.get(department) ?? { onListNow: 0, withDealNow: 0 }),
      };
    });
  },
};

/** The walk's next Walmart call: full batches first, short ones once the feed is read; null when it's done. */
function nextCall(walk) {
  const ready = (n) => n >= BATCH || (n > 0 && walk.feedDone);
  if (walk.batch) return 'store';
  if (Object.keys(walk.offers).length >= BATCH) return 'store';
  if (ready(walk.listings.length)) return 'online';
  if (!walk.feedDone) return 'feed';
  return Object.keys(walk.offers).length ? 'store' : null;
}

function dropBatch(walk) {
  for (const id of walk.batch?.ids ?? Object.keys(walk.offers).slice(0, BATCH)) delete walk.offers[id];
  walk.batch = null;
}

/** Leave out what a call that keeps failing is about. */
function skipCall(walk, call) {
  if (call === 'store') dropBatch(walk);
  else if (call === 'online') walk.listings = walk.listings.slice(BATCH);
  else walk.after = String(Number(walk.after) + SKIP_IDS);
  walk.failures = 0;
  walk.counts = addCounts(walk.counts, { skipped: 1 }, COUNTS);
}
