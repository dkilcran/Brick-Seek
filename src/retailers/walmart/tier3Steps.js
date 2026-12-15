// The tier 3 steps of the daily store-check cycle (see storeChecker.js):
//   newItems   each department's newest Walmart listings join the tier 3 list
//   tier3build the weekly rebuild of the tier 3 list from searches
//   tier3      store lookups of the next tier 3 items at the daily stores
// Methods of StoreChecker (mixed into its prototype), so `this` is the checker.
import { weekdayOf } from '../../lib/scanSchedule.js';
import { LOOKUP_BATCH as BATCH } from './liveSource.js';
import { FEED_COUNTS, addCounts, isShelfListing } from './tierLists.js';

const NEW_ITEM_PAGES = 25; // per department per night; a department further behind catches up over the next nights
// Finding a department's newest listings the first time: ids step up from the
// newest on the tier 3 list until past them, then halve to within this many ids
// (about 2-10 pages of Walmart-sold listings at Home's density).
const SEEK_FIRST_STEP = 1e8;
const SEEK_PRECISION = 2e7;
const TIER3_REFRESH_LOOKUPS = 1000; // tier 3 lookups between deal label rebuilds (~35 minutes)

export const tier3Steps = {
  /**
   * One feed page of the nightly new listings: each department's feed (sold by
   * Walmart) after the newest item id seen, added to the tier 3 list (and to a
   * rebuild in progress). Walmart numbers new listings above existing ones,
   * but files other listings (unpriced items, video episodes) above those, so
   * a page with no shelf listing (see isShelfListing) ends the department and
   * the next night starts after the newest one. The first time, it starts near the newest listings
   * (see seekNewest) instead of reading years of older ones.
   */
  async newItemsStep(state, config) {
    const current = this.tiers.builtRun(3);
    const f = state.newItems;
    if (!current || this.pastEnd(config) || f?.index >= f?.jobs.length) {
      this.state = { ...state, phase: this.tier3Phase(state, config), newItemsDoneAt: this.now().toISOString() }; // tier3build if one is under way
      return true;
    }
    if (!f) {
      this.state = { ...state, newItems: { jobs: await this.departmentCategories(config), index: 0, query: null, pages: 0, jobPages: 0, ...addCounts({}, {}) } };
      return true;
    }
    const job = f.jobs[f.index];
    const cursor = this.meta('newItems:from', job.department);
    const setCursor = (id) => this.setMeta('newItems:from', id, job.department);
    if (!cursor) {
      const newestListed = f.seek ? null : this.tiers.maxTier3Id(job.department);
      const from = f.seek ?? (newestListed && { start: Number(newestListed), lo: null, hi: null, step: SEEK_FIRST_STEP });
      if (!from) {
        this.state = { ...state, newItems: { ...f, index: f.index + 1 } };
        return true;
      }
      const seek = await this.seekNewest(job, from);
      const found = seek.lo !== null && seek.hi !== null && seek.hi - seek.lo <= SEEK_PRECISION;
      if (found) setCursor(String(seek.lo));
      this.state = { ...state, newItems: { ...f, seek: found ? null : seek, pages: f.pages + 1, seekPages: (f.seekPages ?? 0) + 1 } };
      return true;
    }
    const page = await this.feedPage(f.query ?? { category: job.category, soldByWmt: 'true', lastDoc: cursor });
    const building = this.meta('tier3:building');
    const got = this.tiers.addFeedItems(building ? [current, building] : [current], { tier: 3, department: job.department }, page.items,
      { toProduct: this.toProduct, keep: this.keepProduct(config) });
    if (got.lastListingId && Number(got.lastListingId) > Number(cursor)) setCursor(got.lastListingId);
    const done = !page.next || got.lastListingId === null || f.jobPages + 1 >= NEW_ITEM_PAGES;
    this.state = {
      ...state,
      newItems: {
        ...f, index: done ? f.index + 1 : f.index, query: done ? null : page.next, pages: f.pages + 1, jobPages: done ? 0 : f.jobPages + 1,
        ...addCounts(f, got, [...FEED_COUNTS, 'alreadyListed', 'notListings']),
      },
    };
    return true;
  },

  /**
   * One probe of where a department's newest shelf listing is: `lo` is an id
   * with shelf listings after it, `hi` one without (each null until found).
   * The first probe is at `start` (the newest id on the tier 3 list); from
   * there it steps up, or down when nothing real follows `start` (a stray id
   * on the list), doubling the step until it brackets the newest, then halves
   * the gap.
   */
  async seekNewest(job, { start, lo, hi, step }) {
    let probe;
    if (lo === null && hi === null) probe = start;
    else if (hi === null) probe = lo + step;
    else if (lo === null) probe = Math.max(0, hi - step);
    else probe = Math.floor((lo + hi) / 2);
    const page = await this.feedPage({ category: job.category, soldByWmt: 'true', lastDoc: String(probe) });
    const next = { start, lo, hi, step };
    if (page.items.some(isShelfListing)) Object.assign(next, { lo: probe, step: hi === null && lo !== null ? step * 2 : step });
    else Object.assign(next, { hi: probe, step: lo === null && hi !== null ? step * 2 : step });
    if (next.lo === null && probe === 0) next.lo = 0; // nothing real at all: start from the beginning
    return next;
  },

  /** One search page of the weekly tier 3 rebuild; then the new list becomes current. */
  async tier3BuildStep(state, config) {
    const run = this.meta('tier3:building');
    if (!run) {
      this.state = { ...state, phase: 'tier3' };
      return true;
    }
    if (this.pastEnd(config)) return this.finish(state);
    // Once per rebuild: also search every subcategory of the departments by name
    // (queued after the department searches; the queue survives restarts).
    if (config.tier3Subcategories && this.meta('tier3:subcats', run) == null) {
      const n = this.tiers.enqueueSubcategories(run, {
        tier: 3, taxonomy: await this.source.taxonomy(), departments: config.departments, baseFilters: config.baseFilters,
      });
      this.setMeta('tier3:subcats', n, run);
      return true;
    }
    const job = this.tiers.nextJob(run);
    if (job) {
      await this.tiers.runJob(run, job, this.source, { keep: this.keepProduct(config) });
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
    for (const name of ['tier3:searches', 'tier3:startedAt', 'tier3:subcats']) this.setMeta(name, null, run);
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
      const run = `${state.day}:t3`;
      this.queueSearches(run, config, [{ tier: 3, filterSets: [[]] }]);
      this.setMeta('tier3:building', run);
      this.setMeta('tier3:lastStarted', state.day);
      this.setMeta('tier3:startedAt', this.now().toISOString(), run);
    }
    return this.meta('tier3:building') ? 'tier3build' : 'tier3';
  },
};
