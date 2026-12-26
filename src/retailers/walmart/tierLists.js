// Lists of items Walmart itself sells, which the store checks then look up:
//   tier 1: Clearance               (rebuilt daily)
//   tier 2: Rollback, Reduced Price (rebuilt daily)
//   tier 3: everything in stores    (rebuilt weekly)
// Built from Walmart's search (in stores, sold by Walmart) and Walmart's feeds
// (sold by Walmart): the deal feeds for tiers 1-2; for tier 3 each
// department's recent listings nightly. A search returns at most 1,000
// results (25 per page), so one with more is split: a tier 3 search into the
// category's subcategories (Walmart's tree, less the left-out ones), then
// into price bands, then $1 bands; a $1 band with more than 1,000 is read
// sorted low-to-high and high-to-low. (Until Dec 25 also brand by brand: the
// Dec 21 rebuild's last ~28,000 searches, nearly all of them, found 406
// items.) Tier 3 searches are limited to the department's category and use its
// broad words ("food" matches 26,500 in-store Food items; a subcategory's own
// name far fewer). What search can't show, the feed walk looks for
// (feedWalk.js). The work is a queue of
// single-page search jobs saved in SQLite, so a restart resumes where it left
// off. Tier 3 searches overlap (department words, subcategory names), so a
// later page that finds nothing new ends its search (its later pages are
// dropped); a first page still gets its pages or splits, since a split's first
// page repeats much of its parent's. "Nothing new": every item on the page is
// already listed or was set aside earlier in the build (another department,
// a left-out category, excluded).

import { transaction } from '../../lib/priceTracker.js';
import { isWalmartSeller } from './liveSource.js';

export const PAGE = 25;
export const CAP = 1000; // Walmart: "Start should be less than 1000"
const TRIES_IN_A_ROW = 3; // a failing search is tried this often before others get their turn
const FIRST_BANDS = [[0, 5], [5, 10], [10, 20], [20, 50], [50, 100], [100, 200], [200, 500], [500, 100000]];

/**
 * A feed item that can be a shelf item. Walmart's department feeds also list
 * unpriced items, priced digital video episodes filed under Home decor (ids
 * ending 001-003, never available) and a few far-out 12-digit ids.
 */
export function isShelfListing(item) {
  const id = Number(item?.itemId);
  if (!(item?.salePrice > 0) || !(id < 1e11)) return false;
  const episode = id % 1000 >= 1 && id % 1000 <= 3 && /not available/i.test(item.stock ?? '');
  return !episode;
}

/** Counters a feed page adds to (see TierStore.addFeedItems), and adding a page's counts to totals. */
export const FEED_COUNTS = ['items', 'added', 'otherSeller', 'skipped'];
export const addCounts = (totals, got, keys = FEED_COUNTS) => Object.fromEntries(keys.map((k) => [k, (totals[k] ?? 0) + (got[k] ?? 0)]));

/**
 * Whether Walmart refused a search for good: a 400 (bad page or sort), or a
 * 403 "incorrect query string", its answer to SQL words in a value ("update",
 * "insert", "delete", brand:RiceSelect). Dec 21: the rebuild retried a
 * RiceSelect brand search every minute for hours.
 */
const refusedSearch = (err) => /^Walmart API (400\b|403\b.*incorrect query string)/i.test(err.message);

/** 'rollback' or 'reduced' from a job's special_offers filter (null for other filters). */
function offerOf(filters) {
  const f = filters.find((x) => x.startsWith('special_offers:'));
  if (!f) return null;
  const name = f.slice('special_offers:'.length).toLowerCase();
  return name === 'rollback' ? 'rollback' : name === 'reduced price' ? 'reduced' : null;
}

export class TierStore {
  /** @param {import('./storePrices.js').StorePrices} store  shares its database and saved values */
  constructor(store, retailer = 'walmart') {
    this.store = store;
    this.db = store.db;
    this.retailer = retailer;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS search_queue (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        retailer   TEXT NOT NULL,
        run        TEXT NOT NULL,
        tier       INTEGER NOT NULL,
        department TEXT NOT NULL,
        query      TEXT NOT NULL,
        filters    TEXT NOT NULL,   -- JSON array of facet.filter values
        lo         INTEGER,         -- price band, null = no band
        hi         INTEGER,
        sort       TEXT,            -- null, 'ascending' or 'descending' (price)
        start      INTEGER NOT NULL,
        category   TEXT,            -- limit the search to this Walmart (sub)category id
        failures   INTEGER NOT NULL DEFAULT 0 -- times it failed so far (see noteFailure)
      );
      CREATE INDEX IF NOT EXISTS search_queue_by_run ON search_queue (retailer, run, id);
      CREATE TABLE IF NOT EXISTS tier_items (
        retailer   TEXT NOT NULL,
        tier       INTEGER NOT NULL,
        run        TEXT NOT NULL,   -- the build that found it; old builds are dropped when a new one completes
        item_id    TEXT NOT NULL,
        department TEXT NOT NULL,
        offer      TEXT,            -- tier 2: 'rollback' or 'reduced'; tier 3: 'walk' (found by the feed walk) or 'kept' (carried over), when the build's searches didn't find it
        PRIMARY KEY (retailer, tier, run, item_id)
      ) WITHOUT ROWID;
      -- Tier 3 search results set aside (other department, excluded) during a
      -- build, so a page of them seen before counts as nothing new; cleared
      -- when the build completes.
      CREATE TABLE IF NOT EXISTS search_set_aside (
        retailer TEXT NOT NULL,
        run      TEXT NOT NULL,
        item_id  TEXT NOT NULL,
        PRIMARY KEY (retailer, run, item_id)
      ) WITHOUT ROWID;
      -- Product details (JSON) of tier 1/2 items, for deal cards and product pages.
      CREATE TABLE IF NOT EXISTS tier_products (
        retailer TEXT NOT NULL,
        item_id  TEXT NOT NULL,
        run      TEXT NOT NULL,
        data     TEXT NOT NULL,
        PRIMARY KEY (retailer, item_id)
      ) WITHOUT ROWID;
    `);
    // Added Dec 2026: databases made before get the column.
    if (!this.db.prepare('PRAGMA table_info(search_queue)').all().some((c) => c.name === 'failures')) {
      this.db.exec('ALTER TABLE search_queue ADD COLUMN failures INTEGER NOT NULL DEFAULT 0');
    }
    this.insertJob = this.db.prepare(`INSERT INTO search_queue
      (retailer, run, tier, department, query, filters, lo, hi, sort, start, category) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    this.insertItem = this.db.prepare(`INSERT OR IGNORE INTO tier_items (retailer, tier, run, item_id, department, offer) VALUES (?, ?, ?, ?, ?, ?)`);
    this.setAside = this.db.prepare('INSERT OR IGNORE INTO search_set_aside (retailer, run, item_id) VALUES (?, ?, ?)');
    this.upsertProduct = this.db.prepare(`INSERT INTO tier_products (retailer, item_id, run, data) VALUES (?, ?, ?, ?)
      ON CONFLICT (retailer, item_id) DO UPDATE SET run = excluded.run, data = excluded.data`);
    /** @type {Map<string, object>|null} tier_products in memory, loaded on first use */
    this.productCache = null;
  }

  enqueue(run, job) {
    this.insertJob.run(this.retailer, run, job.tier, job.department, job.query, JSON.stringify(job.filters),
      job.lo ?? null, job.hi ?? null, job.sort ?? null, job.start ?? 1, job.category ?? null);
  }

  /**
   * Queue one search per subcategory of the departments by its own name,
   * limited to that subcategory (search's categoryId): a second way in, for
   * departments whose words match little (e.g. "auto": 1,065 in-store items).
   * @param {{ name: string, id: string, children?: object[] }[]} taxonomy
   * @param {(id: string) => object[]} childrenOf  a category's subcategories to search
   * @returns {number} subcategories queued
   */
  enqueueSubcategories(run, { tier, taxonomy, departments, baseFilters, childrenOf }) {
    let n = 0;
    transaction(this.db, () => {
      for (const dept of taxonomy.filter((c) => departments.includes(c.name))) {
        for (const subcat of childrenOf(dept.id)) {
          this.enqueue(run, { tier, department: dept.name, query: subcat.name, filters: [...baseFilters], category: subcat.id });
          n += 1;
        }
      }
    });
    return n;
  }

  /**
   * Queue page-1 searches for every department query and filter set (limited
   * to the department's category where `categoryOf` gives one).
   * @param {{ tier: number, filterSets: string[][] }[]} tiers
   * @param {(department: string) => string|null} [categoryOf]
   */
  startRun(run, { tiers, departments, queriesFor, baseFilters, categoryOf = () => null }) {
    transaction(this.db, () => {
      for (const { tier, filterSets } of tiers) {
        for (const department of departments) {
          for (const query of queriesFor(department)) {
            for (const set of filterSets) {
              this.enqueue(run, { tier, department, query, filters: [...baseFilters, ...set], category: categoryOf(department) });
            }
          }
        }
      }
    });
  }

  nextJob(run) {
    const row = this.db.prepare('SELECT * FROM search_queue WHERE retailer = ? AND run = ? ORDER BY id LIMIT 1').get(this.retailer, run);
    return row ? { ...row, filters: JSON.parse(row.filters) } : null;
  }

  queueSize(run) {
    return this.db.prepare('SELECT COUNT(*) n FROM search_queue WHERE retailer = ? AND run = ?').get(this.retailer, run).n;
  }

  dropQueue(run) {
    this.db.prepare('DELETE FROM search_queue WHERE retailer = ? AND run = ?').run(this.retailer, run);
  }

  /**
   * Count a failed try of a search. After every TRIES_IN_A_ROW it goes to the
   * back of the queue, so the other searches go on meanwhile.
   * @returns {object} the job as it's queued now (id, failures)
   */
  noteFailure(job) {
    const failures = job.failures + 1;
    return transaction(this.db, () => {
      this.db.prepare('UPDATE search_queue SET failures = ? WHERE id = ?').run(failures, job.id);
      if (failures % TRIES_IN_A_ROW) return { ...job, failures };
      const cols = 'retailer, run, tier, department, query, filters, lo, hi, sort, start, category, failures';
      const { lastInsertRowid } = this.db.prepare(`INSERT INTO search_queue (${cols}) SELECT ${cols} FROM search_queue WHERE id = ?`).run(job.id);
      this.dropJob(job);
      return { ...job, id: lastInsertRowid, failures };
    });
  }

  dropJob(job) {
    this.db.prepare('DELETE FROM search_queue WHERE id = ?').run(job.id);
  }

  /**
   * Run one search job: save what it found, then queue follow-ups (more
   * pages, or narrower searches when there are more than 1,000 results).
   * @param {{ searchPage }} source  WalmartLiveSource
   * @param {object} opts
   * @param {(product) => boolean} [opts.keep]  e.g. only the settings' departments and categories
   * @param {(id: string) => object[]} [opts.childrenOf]  a category's subcategories to split a big tier 3 search into
   * @returns {Promise<{ found: number, added?: number, setAside?: number, total: number, skipped?: string }>}
   */
  async runJob(run, job, source, { keep = () => true, childrenOf = () => [] } = {}) {
    let result;
    try {
      result = await source.searchPage({ query: job.query, filters: job.filters, lo: job.lo, hi: job.hi, start: job.start, sort: job.sort, categoryId: job.category ?? null });
    } catch (err) {
      // A bad page (or Walmart refusing a sort or the words) skips just this job; rate limits are retried by the client.
      if (!refusedSearch(err)) throw err;
      this.dropJob(job);
      return { found: 0, total: 0, skipped: err.message.slice(0, 120) };
    }
    const { total } = result;
    // Searches for one department also return items from others (e.g. clothing for "seasonal").
    const products = result.products.filter(keep);
    let added = 0;
    let newlySetAside = 0;
    transaction(this.db, () => {
      if (job.tier === 3) {
        for (const p of result.products) if (!keep(p)) newlySetAside += this.setAside.run(this.retailer, run, p.id).changes;
      }
      for (const p of products) {
        added += this.insertItem.run(this.retailer, job.tier, run, p.id, job.department, offerOf(job.filters)).changes;
        // The search only returns Walmart-sold items, so its price is Walmart's online price.
        if (p.seller?.isRetailer !== false && p.price > 0) this.store.saveOnlinePrice(this.retailer, p.id, p.price, run.slice(0, 10));
        if (job.tier <= 2) this.saveProduct(run, p);
      }
      const exhausted = job.tier === 3 && added === 0 && newlySetAside === 0;
      if (job.start === 1) this.planFollowUps(run, job, total, { childrenOf });
      else if (exhausted) this.dropLaterPages(run, job);
      this.dropJob(job);
    });
    return { found: products.length, added, setAside: newlySetAside, total };
  }

  /** Drop the queued later pages of the search `job` belongs to. */
  dropLaterPages(run, job) {
    this.db.prepare(`DELETE FROM search_queue WHERE retailer = ? AND run = ? AND tier = ? AND department = ? AND query = ?
      AND filters = ? AND lo IS ? AND hi IS ? AND sort IS ? AND category IS ? AND start > ?`)
      .run(this.retailer, run, job.tier, job.department, job.query, JSON.stringify(job.filters),
        job.lo ?? null, job.hi ?? null, job.sort ?? null, job.category ?? null, job.start);
  }

  /**
   * A first page's follow-ups: its later pages, or, past 1,000 results,
   * narrower searches (see the top of this file).
   */
  planFollowUps(run, job, total, { childrenOf = () => [] } = {}) {
    if (total > CAP && !job.sort) {
      const children = job.tier === 3 && job.category && job.lo == null ? childrenOf(job.category) : [];
      if (children.length) {
        for (const child of children) this.enqueue(run, { ...job, category: child.id, start: 1 });
        return;
      }
      if (job.lo == null) {
        for (const [lo, hi] of FIRST_BANDS) this.enqueue(run, { ...job, lo, hi, start: 1 });
        return;
      }
      if (job.hi - job.lo > 1) {
        const mid = Math.floor((job.lo + job.hi) / 2);
        this.enqueue(run, { ...job, lo: job.lo, hi: mid, start: 1 });
        this.enqueue(run, { ...job, lo: mid, hi: job.hi, start: 1 });
        return;
      }
      // A $1 band with more than 1,000: cheapest-first and dearest-first.
      for (const sort of ['ascending', 'descending']) this.enqueue(run, { ...job, sort, start: 1 });
      return;
    }
    // Page through what's reachable: starts 26, 51, ... while under 1,000.
    for (let start = 1 + PAGE; start < CAP && start <= total; start += PAGE) this.enqueue(run, { ...job, start });
  }

  /** What a run's queued searches are, for diagnostics: first and later pages, and how the first pages are narrowed. */
  queueSummary(run) {
    const rows = this.db.prepare('SELECT department, lo, sort, start FROM search_queue WHERE retailer = ? AND run = ?').all(this.retailer, run);
    const out = { queued: rows.length, laterPages: 0, firstPages: { plain: 0, priceBand: 0, sorted: 0 }, byDepartment: {} };
    for (const r of rows) {
      out.byDepartment[r.department] = (out.byDepartment[r.department] ?? 0) + 1;
      if (r.start > 1) { out.laterPages += 1; continue; }
      const kind = r.sort ? 'sorted' : r.lo != null ? 'priceBand' : 'plain';
      out.firstPages[kind] += 1;
    }
    return out;
  }

  /** The completed build (run name) a tier's current list comes from, or null. */
  builtRun(tier) {
    return this.store.getMeta(`tierBuilt:${this.retailer}:${tier}`);
  }

  /** Make `run` the current list for `tier` and drop older builds (and, for tier 3, what the build set aside). */
  markBuilt(tier, run) {
    this.store.setMeta(`tierBuilt:${this.retailer}:${tier}`, run);
    this.db.prepare('DELETE FROM tier_items WHERE retailer = ? AND tier = ? AND run <> ?').run(this.retailer, tier, run);
    if (tier === 3) this.db.prepare('DELETE FROM search_set_aside WHERE retailer = ?').run(this.retailer);
  }

  /** Item ids on a tier's current list. */
  itemIds(tier) {
    const run = this.builtRun(tier);
    if (!run) return [];
    return this.db.prepare('SELECT item_id FROM tier_items WHERE retailer = ? AND tier = ? AND run = ?')
      .all(this.retailer, tier, run).map((r) => r.item_id);
  }

  count(tier, run = this.builtRun(tier)) {
    if (!run) return 0;
    return this.db.prepare('SELECT COUNT(*) n FROM tier_items WHERE retailer = ? AND tier = ? AND run = ?').get(this.retailer, tier, run).n;
  }

  /**
   * The highest item id (as a number) on any tier 3 list in a department, or
   * null. Ids shaped like the feeds' non-shelf listings (see isShelfListing)
   * are passed over.
   */
  maxTier3Id(department) {
    const row = this.db.prepare(`SELECT MAX(id) AS id FROM (SELECT CAST(item_id AS INTEGER) AS id FROM tier_items
      WHERE retailer = ? AND tier = 3 AND department = ?) WHERE id < 100000000000 AND id % 1000 NOT BETWEEN 1 AND 3`).get(this.retailer, department);
    return row?.id == null ? null : String(row.id);
  }

  /**
   * Copy the old tier 3 build's items into a new one: Walmart's search can't
   * list everything (1,000 results a search, results vary with the words), so
   * a rebuild keeps last week's list and adds what the searches find. Left
   * out: items Walmart sells online only and ones excluded from its API (the
   * store checks skip both). Items no daily store carries leave the list
   * during the week (see tier3Steps tier3Step), so the list doesn't keep dead
   * items. Since Dec 10; before, only items seen on a shelf were kept.
   * @returns {{ refound: number, carriedOver: number }} old items the searches
   *   found again, and old items copied
   */
  carryOver(fromRun, toRun) {
    if (!fromRun || fromRun === toRun) return { refound: 0, carriedOver: 0 };
    const params = { retailer: this.retailer, from: fromRun, to: toRun };
    const refound = this.db.prepare(`SELECT COUNT(*) n FROM tier_items t WHERE t.retailer = :retailer AND t.tier = 3 AND t.run = :from
      AND EXISTS (SELECT 1 FROM tier_items n WHERE n.retailer = t.retailer AND n.tier = 3 AND n.run = :to AND n.item_id = t.item_id)`).get(params).n;
    const carriedOver = this.db.prepare(`INSERT OR IGNORE INTO tier_items (retailer, tier, run, item_id, department, offer)
      SELECT t.retailer, 3, :to, t.item_id, t.department, CASE t.offer WHEN 'walk' THEN 'walk' ELSE 'kept' END FROM tier_items t
      LEFT JOIN store_items i ON i.retailer = t.retailer AND i.item_id = t.item_id
      WHERE t.retailer = :retailer AND t.tier = 3 AND t.run = :from AND i.online_only IS NOT 1
        AND NOT EXISTS (SELECT 1 FROM item_refusals r WHERE r.retailer = t.retailer AND r.scope = 'store' AND r.item_id = t.item_id)`)
      .run(params).changes;
    return { refound, carriedOver };
  }

  /**
   * A random sample of the current tier 3 list with what the store checks know
   * of each item (diagnostics); `kept` limits it to items carried over from
   * last week's build that its searches didn't find (marked since Dec 15).
   */
  sample(n, { kept = false } = {}) {
    return this.db.prepare(`SELECT t.item_id id, t.department listedIn, t.offer = 'kept' kept, i.title, i.department, i.online_only onlineOnly
      FROM tier_items t LEFT JOIN store_items i ON i.retailer = t.retailer AND i.item_id = t.item_id
      WHERE t.retailer = ? AND t.tier = 3 AND t.run = ? ${kept ? "AND t.offer = 'kept'" : ''} ORDER BY random() LIMIT ?`)
      .all(this.retailer, this.builtRun(3), n);
  }

  /**
   * Remove from every tier 3 list the items with ids from `fromId` to `toId`
   * that no store has a price for (e.g. a night's new listings, not checked
   * in a store yet). @returns {number} rows removed
   */
  dropUncheckedTier3(fromId, toId) {
    return this.db.prepare(`DELETE FROM tier_items WHERE retailer = ? AND tier = 3 AND CAST(item_id AS INTEGER) BETWEEN ? AND ?
      AND NOT EXISTS (SELECT 1 FROM store_latest l WHERE l.retailer = tier_items.retailer AND l.item_id = tier_items.item_id)`)
      .run(this.retailer, Number(fromId), Number(toId)).changes;
  }

  /** Add an item the feed walk found to the current tier 3 list. */
  addWalked(itemId, department) {
    this.insertItem.run(this.retailer, 3, this.builtRun(3), String(itemId), department, 'walk');
  }

  /**
   * The feed walk's finds on the current tier 3 list, per department, and how many
   * have a store deal now, repeats of Walmart.com's offer (confirmed = 0) left out
   * (ones a later rebuild's searches also find aren't counted).
   * @returns {Map<string, { onListNow: number, withDealNow: number }>}
   */
  walkedItems() {
    // The deals are read once (IN), not per item: with a subquery per item this
    // took the site down on Dec 26 (SQLite read every deal for every item).
    const rows = this.db.prepare(`SELECT t.department, COUNT(*) onListNow,
        SUM(t.item_id IN (SELECT m.item_id FROM store_markdowns m WHERE m.retailer = :retailer AND m.confirmed IS NOT 0)) withDealNow
      FROM tier_items t WHERE t.retailer = :retailer AND t.tier = 3 AND t.run = :run AND t.offer = 'walk' GROUP BY t.department`)
      .all({ retailer: this.retailer, run: this.builtRun(3) });
    return new Map(rows.map(({ department, ...n }) => [department, n]));
  }

  /** The ids among `ids` on a tier's list in `run`. */
  listedIn(run, tier, ids) {
    const rows = this.db.prepare(`SELECT t.item_id FROM json_each(?) j CROSS JOIN tier_items t
      ON t.retailer = ? AND t.tier = ? AND t.run = ? AND t.item_id = j.value`).all(JSON.stringify(ids.map(String)), this.retailer, tier, run);
    return new Set(rows.map((r) => r.item_id));
  }

  /** Remove items from every tier 3 list (current and any rebuild). */
  dropFromTier3(ids) {
    const drop = this.db.prepare('DELETE FROM tier_items WHERE retailer = ? AND tier = 3 AND item_id = ?');
    for (const id of ids) drop.run(this.retailer, String(id));
  }

  /** The next `limit` tier-3 items after `afterId` (in item-id order), for slices that continue across days. */
  tier3Batch(afterId, limit) {
    const run = this.builtRun(3);
    if (!run || limit <= 0) return [];
    return this.db.prepare(`SELECT item_id FROM tier_items WHERE retailer = ? AND tier = 3 AND run = ? AND item_id > ?
      ORDER BY item_id LIMIT ?`).all(this.retailer, run, afterId, limit).map((r) => r.item_id);
  }

  /**
   * Add one page of a Walmart feed (/paginated/items with soldByWmt) to a run's
   * lists. Deal feeds (job.offer): Clearance to tier 1, Rollback / Reduced
   * Price to tier 2. Tier 3 feeds (job.tier 3): shelf listings only (see
   * isShelfListing), added to every run given. Items another seller sells, or
   * outside the kept departments, are skipped; so are items not yet listed
   * that `admit` turns down (tier 3: not known to be sold in stores). Counts
   * how many were already listed.
   * @param {string|string[]} runs
   * @param {{ offer?: 'clearance'|'rollback'|'reduced', tier?: 3, department: string }} job
   * @param {object} opts
   * @param {(item) => object} opts.toProduct  the source's item -> product
   * @param {(product) => boolean} [opts.keep]  e.g. the settings' departments
   * @param {(product) => boolean} [opts.admit]  whether an item not listed yet may join
   */
  addFeedItems(runs, job, items, { toProduct, keep = () => true, admit = () => true }) {
    const tier = job.tier ?? (job.offer === 'clearance' ? 1 : 2);
    const targets = [].concat(runs);
    const run = targets[0];
    const has = this.db.prepare('SELECT 1 FROM tier_items WHERE retailer = ? AND tier = ? AND run = ? AND item_id = ?');
    const out = { items: 0, otherSeller: 0, added: 0, alreadyListed: 0, skipped: 0, notListings: 0, notInStores: 0 };
    transaction(this.db, () => {
      for (const item of items ?? []) {
        if (!item?.itemId) continue;
        out.items += 1;
        if (!isWalmartSeller(item)) { out.otherSeller += 1; continue; }
        const p = toProduct(item);
        if (tier === 3 && !isShelfListing(item)) { out.notListings += 1; continue; }
        if (!keep(p)) { out.skipped += 1; continue; }
        if (has.get(this.retailer, tier, run, p.id)) out.alreadyListed += 1;
        else if (!admit(p)) { out.notInStores += 1; continue; }
        else out.added += 1;
        for (const r of targets) this.insertItem.run(this.retailer, tier, r, p.id, job.department, tier === 2 ? job.offer : null);
        if (tier <= 2) this.saveProduct(run, p);
        if (p.price > 0) this.store.saveOnlinePrice(this.retailer, p.id, p.price, run.slice(0, 10));
      }
    });
    return out;
  }

  /**
   * Walmart's online deal label for each item on today's lists: 'clearance'
   * (tier 1), else 'rollback' / 'reduced' (tier 2; 'offer' when unknown).
   * @returns {Map<string, string>}
   */
  offers() {
    const out = new Map();
    const t2 = this.builtRun(2);
    if (t2) {
      for (const r of this.db.prepare('SELECT item_id, offer FROM tier_items WHERE retailer = ? AND tier = 2 AND run = ?').iterate(this.retailer, t2)) {
        if (!out.has(r.item_id) || r.offer) out.set(r.item_id, r.offer ?? 'offer');
      }
    }
    const t1 = this.builtRun(1);
    if (t1) for (const id of this.itemIds(1)) out.set(id, 'clearance');
    return out;
  }

  /** One item's online deal label on today's lists (see offers), or null. */
  offerOf(itemId) {
    const row = (tier) => {
      const run = this.builtRun(tier);
      return run && this.db.prepare('SELECT offer FROM tier_items WHERE retailer = ? AND tier = ? AND run = ? AND item_id = ?')
        .get(this.retailer, tier, run, String(itemId));
    };
    if (row(1)) return 'clearance';
    const listed = row(2);
    return listed ? listed.offer ?? 'offer' : null;
  }

  /** Save a tier 1/2 item's details (and keep the in-memory copy current). */
  saveProduct(run, product) {
    this.upsertProduct.run(this.retailer, product.id, run, JSON.stringify(product));
    this.productCache?.set(product.id, product);
  }

  /** Details of every tier 1/2 item: id -> product. Kept in memory; pages read it often. */
  products() {
    this.productCache ??= new Map(
      this.db.prepare('SELECT item_id, data FROM tier_products WHERE retailer = ?').all(this.retailer).map((r) => [r.item_id, JSON.parse(r.data)]),
    );
    return this.productCache;
  }

  /** One tier 1/2 item's details, or null. */
  product(itemId) {
    return this.products().get(String(itemId)) ?? null;
  }

  /** When a tier 1/2 build completes: forget products only older builds had. */
  dropOldProducts(run) {
    this.db.prepare('DELETE FROM tier_products WHERE retailer = ? AND run <> ?').run(this.retailer, run);
    this.productCache = null;
  }
}
