// The tier 3 steps of the daily store-check cycle (see storeChecker.js):
//   newItems   each department's recent Walmart listings join the tier 3 list
//   tier3build the weekly rebuild of the tier 3 list from searches
//   tier3      store lookups of the next tier 3 items at the daily stores
// Methods of StoreChecker (mixed into its prototype), so `this` is the checker.
import { weekdayOf } from '../../lib/scanSchedule.js';
import { LOOKUP_BATCH as BATCH, isWalmartSeller } from './liveSource.js';
import { FEED_COUNTS, addCounts, isShelfListing } from './tierLists.js';

const NEW_ITEM_PAGES = 300; // per department per night (8 weeks: Home ~225 pages, most departments under 15)
// Walmart's item ids grow ~50M a week (Nov 11: newest listings ~21.4B; Dec 15
// ~21.65B); used to place the window until the nights' own frontiers reach back.
const IDS_PER_WEEK = 50e6;
// A priced listing far past the newest (Electronics: old Dell laptops at 88.4B)
// isn't a new listing; it's left out of the frontier.
const FRONTIER_JUMP = 2e9;
const FRONTIERS_KEPT = 200; // nights of frontier history
const TIER3_REFRESH_LOOKUPS = 1000; // tier 3 lookups between deal label rebuilds (~35 minutes)

export const tier3Steps = {
  /**
   * One feed page of the nightly new listings: each department's feed (sold by
   * Walmart, in item-id order) over the last `newItemsWeeks` weeks of
   * listings, added to the tier 3 list (and to a rebuild in progress).
   * Walmart numbers new listings above older ones but prices them over weeks
   * (Dec 15, Home Improvement: 1 of the newest 200 priced, 144 of 200 a few
   * weeks older), so every night re-reads the window rather than only what's
   * past the newest listing. The window starts where the newest listing (the
   * frontier, kept per night) stood `newItemsWeeks` ago; a department ends at
   * its last page, or at a page past the frontier with no shelf listing (see
   * isShelfListing: unpriced items and video episodes fill the feed above).
   */
  async newItemsStep(state, config) {
    const current = this.tiers.builtRun(3);
    const f = state.newItems;
    if (!config.nightlyNewItems) {
      // Turned off during a run: also withdraw what the run added that no store
      // has answered for yet (Dec 17: the feeds are mostly items Walmart sells
      // online only, and they don't say which; 42,116 were added in 4 departments).
      const withdrawn = f?.from ? this.tiers.dropUncheckedTier3(f.from, f.frontier + FRONTIER_JUMP) : 0;
      this.state = { ...state, phase: this.tier3Phase(state, config), newItemsDoneAt: this.now().toISOString(), newItemsWithdrawn: withdrawn };
      return true;
    }
    if (!current || this.pastEnd(config) || f?.index >= f?.jobs.length) {
      if (f?.newest) this.saveFrontier(state.day, f.newest);
      this.state = { ...state, phase: this.tier3Phase(state, config), newItemsDoneAt: this.now().toISOString() }; // tier3build if one is under way
      return true;
    }
    if (!f) {
      const frontier = this.frontier(config);
      if (!frontier) { // nothing listed yet to place the window by
        this.state = { ...state, phase: this.tier3Phase(state, config), newItemsDoneAt: this.now().toISOString() };
        return true;
      }
      const from = this.windowStart(state.day, config.newItemsWeeks ?? 8, frontier);
      const only = config.newItemsDepartments ?? [];
      const jobs = (await this.departmentCategories(config)).filter((j) => !only.length || only.includes(j.department));
      this.state = {
        ...state,
        newItems: { jobs, index: 0, query: null, pages: 0, jobPages: 0, from, frontier, newest: frontier, ...addCounts({}, {}) },
      };
      return true;
    }
    const job = f.jobs[f.index];
    const page = await this.feedPage(f.query ?? { category: job.category, soldByWmt: 'true', lastDoc: String(f.from) });
    const building = this.meta('tier3:building');
    const { admit, lookedUp } = await this.soldInStores(page.items, current, config, state.day);
    const got = this.tiers.addFeedItems(building ? [current, building] : [current], { tier: 3, department: job.department }, page.items,
      { toProduct: this.toProduct, keep: this.keepProduct(config), admit: (p) => admit.has(p.id) });
    const listingIds = page.items.filter(isShelfListing).map((i) => Number(i.itemId));
    const newest = Math.max(f.newest, ...listingIds.filter((id) => id <= f.frontier + FRONTIER_JUMP));
    const pastFrontier = !listingIds.length && page.items.every((i) => Number(i.itemId) > f.frontier);
    const done = !page.next || pastFrontier || f.jobPages + 1 >= NEW_ITEM_PAGES;
    this.state = {
      ...state,
      newItems: {
        ...f, index: done ? f.index + 1 : f.index, query: done ? null : page.next, pages: f.pages + 1, jobPages: done ? 0 : f.jobPages + 1, newest,
        ...addCounts(f, { ...got, lookedUp }, [...FEED_COUNTS, 'alreadyListed', 'notListings', 'notInStores', 'lookedUp']),
      },
    };
    return true;
  },

  /**
   * Which of a feed page's priced, kept listings that aren't on the list yet
   * Walmart sells in stores. The feeds don't say (Dec 17: 43,499 were added
   * in 4 departments, mostly Walmart.com-only), so each one not known yet is
   * looked up on Walmart.com first (offerType; 20 per call) and the answer
   * saved: sold online only (skipped from then on), sold in stores, or
   * unknown to Walmart.com (skipped for a week).
   * @returns {Promise<{ admit: Set<string>, lookedUp: number }>}
   */
  async soldInStores(items, run, config, day) {
    const keep = this.keepProduct(config);
    const products = items.filter((i) => isShelfListing(i) && isWalmartSeller(i)).map(this.toProduct).filter(keep);
    const listed = this.tiers.listedIn(run, 3, products.map((p) => p.id));
    const fresh = products.map((p) => p.id).filter((id) => !listed.has(id));
    const known = this.db.items(this.retailer, fresh);
    const weekAgo = new Date(Date.parse(`${day}T12:00:00Z`) - 7 * 86400000).toISOString().slice(0, 10);
    const unknownOnline = (k) => k?.online_lookup_date >= weekAgo && !k.online_signature;
    const toLookUp = fresh.filter((id) => known.get(id)?.online_only == null && !unknownOnline(known.get(id)));
    const online = toLookUp.length ? await this.source.onlinePrices(toLookUp) : new Map();
    for (const id of toLookUp) this.db.saveOnlineLookup(this.retailer, id, online.get(id), day);
    const inStores = (id) => known.get(id)?.online_only === 0 || (online.has(id) && !online.get(id).onlineOnly);
    return { admit: new Set(fresh.filter(inStores)), lookedUp: Math.ceil(toLookUp.length / BATCH) };
  },

  /**
   * The newest listing id (the frontier): the last night's, or, the first
   * time, the middle of the old per-department cursors (one stray one, e.g.
   * Electronics' 88.4B, doesn't move the middle), or of each department's
   * newest tier 3 id.
   */
  frontier(config) {
    const saved = this.meta('newItems:frontiers') ?? [];
    if (saved.length) return saved.at(-1).id;
    const ids = config.departments.map((d) => Number(this.meta('newItems:from', d) ?? this.tiers.maxTier3Id(d)))
      .filter((id) => id > 0 && id < 1e11).sort((a, b) => a - b);
    return ids.length ? ids[Math.floor(ids.length / 2)] : 0;
  },

  /** Where tonight's window starts: the frontier `weeks` ago (estimated from the oldest one kept, the first weeks). */
  windowStart(day, weeks, frontier) {
    const target = new Date(Date.parse(`${day}T12:00:00Z`) - weeks * 7 * 86400000).toISOString().slice(0, 10);
    const saved = this.meta('newItems:frontiers') ?? [];
    const then = saved.filter((e) => e.day <= target).at(-1);
    if (then) return then.id;
    const oldest = saved[0] ?? { day, id: frontier };
    const weeksShort = (Date.parse(`${oldest.day}T12:00:00Z`) - Date.parse(`${target}T12:00:00Z`)) / (7 * 86400000);
    return Math.max(0, Math.round(oldest.id - weeksShort * IDS_PER_WEEK));
  },

  /** Keep tonight's frontier (one per day, the last FRONTIERS_KEPT). */
  saveFrontier(day, id) {
    const saved = (this.meta('newItems:frontiers') ?? []).filter((e) => e.day !== day);
    this.setMeta('newItems:frontiers', [...saved, { day, id }].slice(-FRONTIERS_KEPT));
  },

  /** One search page of the weekly tier 3 rebuild; then the new list becomes current. */
  async tier3BuildStep(state, config) {
    const run = this.meta('tier3:building');
    if (!run) {
      this.state = { ...state, phase: 'tier3' };
      return true;
    }
    if (this.pastEnd(config)) return this.finish(state);
    const taxonomy = await this.source.taxonomy(); // cached by the client
    const childrenOf = this.childrenOf(config, taxonomy);
    // Once per rebuild (the queue survives restarts): the department searches,
    // each limited to its department's category, then (tier3Subcategories)
    // each subcategory by its own name.
    if (this.meta('tier3:queued', run) == null) {
      const categoryOf = (name) => taxonomy.find((c) => c.name === name)?.id ?? null;
      this.queueSearches(run, config, [{ tier: 3, filterSets: [[]] }], categoryOf);
      const subcats = config.tier3Subcategories
        ? this.tiers.enqueueSubcategories(run, { tier: 3, taxonomy, departments: config.departments, baseFilters: config.baseFilters, childrenOf })
        : 0;
      this.setMeta('tier3:subcats', subcats, run);
      this.setMeta('tier3:queued', true, run);
      return true;
    }
    const job = this.tiers.nextJob(run);
    if (job) {
      await this.tiers.runJob(run, job, this.source, { keep: this.keepProduct(config), childrenOf });
      this.setMeta('tier3:searches', (this.meta('tier3:searches', run) ?? 0) + 1, run);
      this.state = { ...state, searches: state.searches + 1 };
      return true;
    }
    const foundBySearch = this.tiers.count(3, run);
    const { refound, carriedOver } = this.tiers.carryOver(this.tiers.builtRun(3), run);
    this.setMeta('tier3:lastBuild', {
      run, items: this.tiers.count(3, run), foundBySearch, refound, carriedOver, searches: this.meta('tier3:searches', run),
      subcategories: this.meta('tier3:subcats', run), startedAt: this.meta('tier3:startedAt', run), finishedAt: this.now().toISOString(),
    });
    for (const name of ['tier3:searches', 'tier3:startedAt', 'tier3:subcats', 'tier3:queued']) this.setMeta(name, null, run);
    this.tiers.markBuilt(3, run);
    this.setMeta('tier3:building', null);
    this.setMeta('tier3:cursor', '');
    this.state = { ...state, phase: 'tier3' };
    return true;
  },

  /** One lookup of the tier 3 checks: the current 20 items at each daily store in turn. */
  async tier3Step(state, config) {
    const daily = config.dailyStores.filter((id) => config.stores.some((s) => s.id === id));
    if (this.pastEnd(config) || !daily.length) return this.finish(state);
    let slice = state.tier3Slice;
    if (!slice || slice.storeIndex >= daily.length) {
      const ids = this.tier3Ids(this.meta('tier3:cursor') ?? '', config);
      if (!ids.length) return this.finish(state);
      slice = { ids, storeIndex: 0 };
    }
    const storeId = daily[slice.storeIndex];
    await this.db.ensureOnlineLookups(this.retailer, slice.ids, state.day, this.source);
    const lookup = await this.source.storeLookup(slice.ids, storeId);
    const saved = this.db.recordStoreLookup(this.retailer, storeId, lookup, state.day);
    // Items none of the daily stores has an answer for (old listings, or not
    // carried at them) leave the tier 3 list; one store's gap isn't enough
    // (Walmart leaves out items a store doesn't carry).
    const missing = new Set(lookup.missing ?? []);
    const missingEverywhere = (slice.storeIndex === 0 ? slice.ids : slice.missingEverywhere ?? []).filter((id) => missing.has(String(id)));
    const lastStore = slice.storeIndex + 1 >= daily.length;
    if (lastStore && missingEverywhere.length) this.tiers.dropFromTier3(missingEverywhere);
    this.state = {
      ...state, tier3Slice: { ...slice, storeIndex: slice.storeIndex + 1, missingEverywhere: lastStore ? [] : missingEverywhere },
      tier3Lookups: state.tier3Lookups + 1, rows: state.rows + saved,
    };
    // Add tier 3 finds to the deal lists as it runs (about every 35 minutes).
    if ((state.tier3Lookups + 1) % TIER3_REFRESH_LOOKUPS === 0) this.refreshDeals();
    return true;
  },

  /**
   * The next BATCH tier 3 items after the cursor that are worth a store
   * lookup (in the settings' departments, not online only, not excluded from
   * Walmart's API), wrapping around at the end of the list. Moves the cursor.
   */
  tier3Ids(cursor, config) {
    const ids = [];
    let at = cursor;
    let wrapped = !cursor;
    for (let tries = 0; ids.length < BATCH && tries < 50; tries += 1) {
      let candidates = this.tiers.tier3Batch(at, BATCH * 5);
      if (!candidates.length) {
        if (wrapped) break;
        wrapped = true;
        at = '';
        candidates = this.tiers.tier3Batch(at, BATCH * 5);
        if (!candidates.length) break;
      }
      for (const id of this.db.inDepartments(this.retailer, candidates, config.departments).filter((x) => !this.db.isOnlineOnly(this.retailer, x) && !this.isRefused(x))) {
        if (ids.length >= BATCH) break;
        if (wrapped && cursor && id > cursor) break; // a full lap
        ids.push(id);
        at = id;
      }
      if (ids.length < BATCH) at = candidates.at(-1);
      if (wrapped && cursor && at >= cursor) break;
    }
    if (ids.length) this.setMeta('tier3:cursor', ids.at(-1));
    return ids;
  },

  /** After checks: rebuild tier 3 on its day (or continue a rebuild), else go straight to tier 3 slices. */
  tier3Phase(state, config) {
    const building = this.meta('tier3:building');
    const lastStarted = this.meta('tier3:lastStarted');
    const due = weekdayOf(state.day) === config.schedule.tier3RebuildDay && lastStarted !== state.day;
    const neverBuilt = !this.tiers.builtRun(3) && !building;
    if (!building && (due || neverBuilt)) {
      const run = `${state.day}:t3`; // its searches are queued by its first tier3BuildStep
      this.tiers.dropQueue(run);
      this.setMeta('tier3:building', run);
      this.setMeta('tier3:lastStarted', state.day);
      this.setMeta('tier3:startedAt', this.now().toISOString(), run);
    }
    return this.meta('tier3:building') ? 'tier3build' : 'tier3';
  },
};
