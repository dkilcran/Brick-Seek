// The daily store-check cycle (Chicago time, settings in config/store-scan.json).
// Every step is one Walmart call: a search page, a feed page or a 20-item lookup.
//
//   lists      (schedule.productListAt, 4:00): build the tier 1 (Clearance) and
//              tier 2 (Rollback, Reduced Price) lists from Walmart's search,
//              then from Walmart's deal feeds
//   checks     (from schedule.storeChecksAt, 5:00), in this order:
//                1. tier 1 at the full-check stores (daily + rotating)
//                2. tier 2 at the full-check stores
//                3. other items with a deal at some store (e.g. found via
//                   tier 3) at the full-check stores
//                4. tier 1 + store-only deals (Clearance flag at a store, or a
//                   Markdown) at all other stores
//                5. Walmart.com's price and was-price for every deal item
//   newItems   (config.nightlyNewItems, after checks): re-read the last
//              newItemsWeeks weeks of listings in the feeds of
//              newItemsDepartments, and add the ones sold in stores to the
//              tier 3 list
//   tier3build (schedule.tier3RebuildDay, after that): rebuild the tier 3
//              list (everything sold in stores) from department and
//              subcategory searches, keeping last week's list; continues the
//              next day if needed (tier 3 lookups wait for it)
//   tier3      until schedule.endAt (23:55): the next tier 3 items at the
//              daily stores, continuing from where the previous day stopped,
//              taking turns with the walk through whole department feeds
//              (config.walkDepartments; see feedWalk.js)
//
// "lists" and "checks" always finish, even past endAt.
// Progress is saved after every step, so a restart resumes where it left off.
// The newItems, tier3build and tier3 steps are in tier3Steps.js.
import { localParts, scheduleDayKey } from '../../lib/scanSchedule.js';
import { SHOP_PAGES, inLeftOutCategory } from '../../lib/scanConfig.js';
import { tier3Steps } from './tier3Steps.js';
import { feedWalk } from './feedWalk.js';
import { LOOKUP_BATCH as BATCH, nextPageQuery } from './liveSource.js';
import { FEED_COUNTS, addCounts } from './tierLists.js';

const FEED_OFFERS = ['clearance', 'rollback', 'reduced']; // specialOffer values of Walmart's deal feeds
const MAX_FEED_PAGES = 600; // safety cap per night over all feeds (about 60 pages measured)
const REQUIRED = new Set(['lists', 'checks']);
const MAX_SEARCH_FAILURES = 9; // then a search is left out, if Walmart answers others
const ERRORS_KEPT = 10;

export class StoreChecker {
  /**
   * @param {object} opts
   * @param {{ searchPage, request, taxonomy, toProduct, storeLookup, onlinePrices, isRefused }} opts.source  WalmartLiveSource
   * @param {import('./storePrices.js').StorePrices} opts.db
   * @param {import('./tierLists.js').TierStore} opts.tiers
   * @param {() => {config, errors}} opts.loadConfig  re-read every step, so edits apply without a restart
   * @param {(products: object[]) => void} [opts.onLists]  called with the tier 1/2 products when the lists are built
   */
  constructor({ source, db, tiers, loadConfig, onLists = null, retailer = 'walmart', now = () => new Date(), idleMs = 5 * 60000, errorPauseMs = 60000 }) {
    Object.assign(this, { source, db, tiers, loadConfig, onLists, retailer, now, idleMs, errorPauseMs });
    this.lastError = null;
  }

  // Small progress record, saved after every step; a check segment's item
  // list is saved under its own key when the segment starts.
  get state() {
    return this.db.getMeta('check:state');
  }

  set state(value) {
    this.db.setMeta('check:state', value);
  }

  list(name) {
    if (!this.lists?.[name]) this.lists = { ...this.lists, [name]: this.db.getMeta(`check:${name}`) ?? [] };
    return this.lists[name];
  }

  saveList(name, ids) {
    this.db.setMeta(`check:${name}`, ids);
    this.lists = { ...this.lists, [name]: ids };
  }

  /** Saved values of this retailer's tier 3 list and new listings, e.g. meta('tier3:building'). */
  meta(name, ...rest) {
    return this.db.getMeta([name, this.retailer, ...rest].join(':'));
  }

  setMeta(name, value, ...rest) {
    this.db.setMeta([name, this.retailer, ...rest].join(':'), value);
  }

  /**
   * Stores that get the full checks on a day: config.dailyStores every day, plus
   * config.rotatingStoresPerDay of the others, taking turns.
   */
  static fullCheckStoresFor(day, config) {
    const ids = config.stores.map((s) => s.id);
    const daily = (config.dailyStores ?? []).filter((id) => ids.includes(id));
    const others = ids.filter((id) => !daily.includes(id));
    const perDay = Math.min(config.rotatingStoresPerDay ?? 1, others.length);
    const dayNumber = Math.floor(Date.parse(`${day}T00:00:00Z`) / 86400000);
    const start = others.length ? (dayNumber * perDay) % others.length : 0;
    const rotating = Array.from({ length: perDay }, (_, i) => others[(start + i) % others.length]);
    return [...daily, ...rotating];
  }

  hourNow() {
    return localParts(this.now()).hour;
  }

  /** Past the end time: from endAt until the next day's lists start. */
  pastEnd(config) {
    const h = this.hourNow();
    return h >= config.schedule.endHour || h < config.schedule.productListHour;
  }

  /** Whether Walmart's /items refuses this id: 'store' at every store (excluded), 'online' without a storeId. */
  isRefused(id, scope = 'store') {
    return this.source.isRefused?.(id, scope) ?? false;
  }

  /**
   * Search results to keep: items in the settings' departments (or with no
   * department), not in a category left out in categories.txt (shop pages
   * aside: see SHOP_PAGES), and not excluded from Walmart's API.
   */
  keepProduct(config) {
    const allowed = new Set(config.departments ?? []);
    const leftOut = new Set(config.leftOutItemCategories ?? []);
    return (p) => (!allowed.size || !p.category || allowed.has(p.category)) && !inLeftOutCategory(p.categoryNode, leftOut)
      && !this.isRefused(p.id);
  }

  /**
   * A category's subcategories to search (from Walmart's tree): not left out
   * in categories.txt, and, below the levels the file lists, not shop pages.
   * @returns {(id: string) => { id: string, name: string }[]}
   */
  childrenOf(config, taxonomy) {
    if (this.taxonomyIndex?.taxonomy !== taxonomy) {
      const index = new Map();
      const walk = (nodes) => { for (const n of nodes ?? []) { index.set(n.id, n); walk(n.children); } };
      walk(taxonomy);
      this.taxonomyIndex = { taxonomy, index };
    }
    const { index } = this.taxonomyIndex;
    const leftOut = new Set(config.leftOutCategories ?? []);
    const listed = new Set(config.listedCategories ?? []);
    return (id) => (index.get(id)?.children ?? [])
      .filter((c) => c.id && !inLeftOutCategory(c.id, leftOut) && (listed.has(c.id) || !SHOP_PAGES.test(c.name)));
  }

  /** The settings' departments with their Walmart category ids. */
  async departmentCategories(config) {
    const categories = new Map((await this.source.taxonomy()).map((c) => [c.name, c.id]));
    return config.departments.filter((d) => categories.has(d)).map((department) => ({ department, category: categories.get(department) }));
  }

  /** One page of a Walmart feed (/paginated/items): its items and the next page's query, or null at the end. */
  async feedPage(query) {
    const data = await this.source.request('/paginated/items', query, { cache: false });
    const next = data?.nextPage ? nextPageQuery(data.nextPage) : null;
    if (next) delete next.publisherId;
    return { items: data?.items ?? [], next };
  }

  toProduct = (item) => this.source.toProduct(item);

  /** Rebuild the deal labels as of this checker's clock. */
  refreshDeals() {
    this.db.refreshMarkdowns(this.retailer, { now: this.now().getTime() });
  }

  /**
   * Queue the department searches of a list build: one per department query
   * and filter set (limited to the department's category where categoryOf gives one).
   */
  queueSearches(run, config, tiers, categoryOf) {
    this.tiers.dropQueue(run);
    this.tiers.startRun(run, {
      tiers,
      departments: config.departments,
      queriesFor: (d) => config.departmentQueries[d] ?? [d.toLowerCase()],
      baseFilters: config.baseFilters,
      categoryOf,
    });
  }

  /** Today's cycle: the saved one, or a new one when the day (or config.restartChecks) changes. */
  ensureCycle(config) {
    const day = scheduleDayKey(this.now(), config.schedule.productListHour);
    const current = this.state;
    const restart = config.restartChecks && this.db.getMeta('check:restartDone') !== config.restartChecks;
    if (current?.day === day && !restart) return current;
    // Yesterday's lists and checks always finish before a new day starts.
    if (current && REQUIRED.has(current.phase) && !restart) return current;
    if (restart) this.db.setMeta('check:restartDone', config.restartChecks);

    const listRun = `${day}:t12`;
    this.queueSearches(listRun, config, [
      { tier: 1, filterSets: config.tierFilters[1].map((f) => [f]) },
      { tier: 2, filterSets: config.tierFilters[2].map((f) => [f]) },
    ]);
    this.state = {
      day, phase: 'lists', listRun, searches: 0, feeds: null,
      // probeStores: the full-check stores (an older name, kept in saved state).
      probeStores: StoreChecker.fullCheckStoresFor(day, config), segment: 0, offset: 0, segmentTotal: null,
      lookups: 0, rows: 0, tier3Lookups: 0,
      startedAt: this.now().toISOString(), listsDoneAt: null, checksDoneAt: null, finishedAt: null,
    };
    return this.state;
  }

  /** The check segments, in order. Each list is read when its segment starts. */
  segments(state, config) {
    const full = state.probeStores;
    const others = config.stores.map((s) => s.id).filter((id) => !full.includes(id));
    const t1 = () => this.tiers.itemIds(1);
    const t2 = () => this.tiers.itemIds(2);
    return [
      { name: 'tier 1 at full-check stores', stores: full, ids: t1 },
      { name: 'tier 2 at full-check stores', stores: full, ids: () => { const s = new Set(t1()); return t2().filter((id) => !s.has(id)); } },
      { name: 'other deal items at full-check stores', stores: full, ids: () => {
        const s = new Set([...t1(), ...t2()]);
        return this.db.candidateItems(this.retailer).filter((id) => !s.has(id));
      } },
      { name: 'tier 1 and store-only deals at other stores', stores: others, ids: () => [
        ...new Set([...t1(), ...this.db.storeLevelItems(this.retailer)]),
      ] },
      // A store price above Walmart.com's isn't a deal (see refreshMarkdowns), and the
      // tier 1/2 lists are the online deals, which need Walmart.com's was-price.
      { name: 'online prices for deal items', online: true, stores: ['walmart.com'],
        ids: () => this.db.itemsNeedingOnlinePrice(this.retailer, state.day, [...t1(), ...t2()]) },
    ];
  }

  /** Do one step. Returns false when there's nothing to do right now. */
  async step() {
    const { config, errors } = this.loadConfig();
    if (!config || errors.length || !config.stores.length) return false;
    this.db.markdownGap = config.markdownGap;
    const state = this.ensureCycle(config);
    switch (state.phase) {
      case 'lists': return this.listsStep(state, config);
      case 'checks': return this.checksStep(state, config);
      case 'newItems': return this.newItemsStep(state, config);
      case 'tier3build': return this.tier3BuildStep(state, config);
      case 'tier3':
        // The feed walk and the tier 3 lookups take turns.
        this.walksTurn = !this.walksTurn;
        if (this.walksTurn && !this.pastEnd(config) && await this.walkStep(state, config)) return true;
        return this.tier3Step(state, config);
      default: return false; // done for today
    }
  }

  /**
   * Run one queued search. One that fails (other than refused outright, see
   * tierLists refusedSearch) is tried 3 times, then again after the rest of
   * the queue; after MAX_SEARCH_FAILURES it's left out of this build, unless
   * a plain search fails too (then the problem is Walmart or the network).
   * (Dec 21: one failing search was retried all day and nothing else ran.)
   */
  async runSearch(run, job, config, opts) {
    try {
      await this.tiers.runJob(run, job, this.source, opts);
    } catch (err) {
      const queued = this.tiers.noteFailure(job);
      if (queued.failures < MAX_SEARCH_FAILURES) throw err;
      try {
        await this.source.searchPage({ query: 'milk', filters: config.baseFilters });
      } catch {
        throw err;
      }
      this.tiers.dropJob(queued);
      const where = [job.query, job.department, job.lo != null ? `$${job.lo}-${job.hi}` : '', job.sort, `from ${job.start}`];
      this.noteError(`search left out after ${queued.failures} tries (${where.filter(Boolean).join(', ')}): ${err.message}`);
    }
  }

  /** Add to the last few errors shown in /store-check; a repeat only counts up. Never throws. */
  noteError(message) {
    const at = this.now().toISOString();
    const text = message.slice(0, 200);
    console.warn(`store check: ${message}`);
    try {
      const errors = this.db.getMeta('check:errors') ?? [];
      const last = errors.at(-1);
      if (last?.message === text) Object.assign(last, { times: last.times + 1, lastAt: at });
      else errors.push({ message: text, phase: this.state?.phase ?? null, times: 1, firstAt: at, lastAt: at });
      this.db.setMeta('check:errors', errors.slice(-ERRORS_KEPT));
    } catch (err) {
      console.warn(`store check: could not save the error: ${err.message}`);
    }
    return { at, message: text };
  }

  /** One search or feed page of the tier 1/2 lists; then the lists become current. */
  async listsStep(state, config) {
    const keep = this.keepProduct(config);
    const job = this.tiers.nextJob(state.listRun);
    if (job) {
      await this.runSearch(state.listRun, job, config, { keep });
      this.state = { ...state, searches: state.searches + 1 };
      return true;
    }
    // Then Walmart's deal feeds (sold by Walmart only): they and the search each
    // find thousands of deal items the other doesn't, including Walmart.com-only deals.
    if (config.dealFeeds) {
      if (!state.feeds) {
        const jobs = (await this.departmentCategories(config))
          .flatMap(({ department, category }) => FEED_OFFERS.map((offer) => ({ department, category, offer })));
        this.state = { ...state, feeds: { jobs, index: 0, query: null, pages: 0, alreadyListed: 0, ...addCounts({}, {}) } };
        return true;
      }
      const f = state.feeds;
      if (f.index < f.jobs.length) {
        const feed = f.jobs[f.index];
        const page = await this.feedPage(f.query ?? { category: feed.category, specialOffer: feed.offer, soldByWmt: 'true' });
        const got = this.tiers.addFeedItems(state.listRun, feed, page.items, { toProduct: this.toProduct, keep });
        const next = f.pages + 1 >= MAX_FEED_PAGES ? null : page.next;
        this.state = {
          ...state,
          feeds: {
            ...f, index: next ? f.index : f.index + 1, query: next, pages: f.pages + 1,
            ...addCounts(f, got, [...FEED_COUNTS, 'alreadyListed']),
          },
        };
        return true;
      }
    }
    this.tiers.markBuilt(1, state.listRun);
    this.tiers.markBuilt(2, state.listRun);
    this.tiers.dropOldProducts(state.listRun);
    this.onLists?.([...this.tiers.products().values()]);
    this.state = { ...state, phase: 'checks', listsDoneAt: this.now().toISOString(), tier1: this.tiers.count(1), tier2: this.tiers.count(2) };
    return true;
  }

  /** One lookup of the current check segment (20 items at one store, or online). */
  async checksStep(state, config) {
    // Store checks start at storeChecksAt (unless this is yesterday's cycle catching up).
    const today = scheduleDayKey(this.now(), config.schedule.productListHour);
    const hour = this.hourNow();
    if (state.day === today && hour < config.schedule.storeChecksHour && hour >= config.schedule.productListHour) return false;
    const seg = this.segments(state, config)[state.segment];
    if (!seg) {
      this.refreshDeals(); // with today's online prices
      // A rebuild due today starts first, so the new listings also go into it.
      const tier3 = this.tier3Phase(state, config);
      this.state = { ...state, phase: config.nightlyNewItems ? 'newItems' : tier3, checksDoneAt: this.now().toISOString() };
      return true;
    }
    if (state.segmentTotal === null) {
      // Fresh deal labels first: the later segments' lists come from them.
      this.refreshDeals();
      // Ids Walmart's lookup refuses (online, or at every store) are left out, so
      // batches stay full; ones refused at single stores are skipped there.
      const scope = seg.online ? 'online' : 'store';
      const ids = this.db.inDepartments(this.retailer, seg.ids(), config.departments).filter((id) => !this.isRefused(id, scope));
      this.saveList('segment', ids);
      this.state = { ...state, segmentTotal: ids.length, offset: 0 };
      return true;
    }
    const ids = this.list('segment');
    const batches = Math.ceil(ids.length / BATCH);
    if (state.offset >= batches * seg.stores.length) {
      this.state = { ...state, segment: state.segment + 1, segmentTotal: null, offset: 0 };
      return true;
    }
    const b = state.offset % batches;
    let batch = ids.slice(b * BATCH, b * BATCH + BATCH);
    if (seg.online) {
      const online = await this.source.onlinePrices(batch);
      for (const id of batch) this.db.saveOnlineLookup(this.retailer, id, online.get(String(id)), state.day);
      this.state = { ...state, offset: state.offset + 1, lookups: state.lookups + 1 };
      return true;
    }
    // Items Walmart sells online only have no store price; no call when none are left.
    batch = batch.filter((id) => !this.db.isOnlineOnly(this.retailer, id));
    if (!batch.length) {
      this.state = { ...state, offset: state.offset + 1 };
      return true;
    }
    const storeId = seg.stores[Math.floor(state.offset / batches)];
    await this.db.ensureOnlineLookups(this.retailer, batch, state.day, this.source);
    const saved = this.db.recordStoreLookup(this.retailer, storeId, await this.source.storeLookup(batch, storeId), state.day);
    this.state = { ...state, offset: state.offset + 1, lookups: state.lookups + 1, rows: state.rows + saved };
    return true;
  }

  /** End the day's cycle. Returns false (nothing more to do today). */
  finish(state) {
    this.state = { ...state, phase: 'done', finishedAt: this.now().toISOString() };
    this.refreshDeals();
    console.log(`store check ${state.day}: done (${state.lookups} check lookups, ${state.tier3Lookups} tier 3 lookups)`);
    return false;
  }

  start() {
    const loop = async () => {
      for (;;) {
        let worked = false;
        try {
          worked = await this.step();
          this.lastError = null;
        } catch (err) {
          this.lastError = this.noteError(err.message);
          await new Promise((r) => setTimeout(r, this.errorPauseMs));
          continue;
        }
        // Calls are paced by the Walmart client's throttle; idle while there's nothing to do.
        if (!worked) await new Promise((r) => setTimeout(r, this.idleMs));
      }
    };
    loop();
  }

  status() {
    const s = this.state;
    if (!s) return { state: 'not started yet' };
    const { config, errors } = this.loadConfig();
    const segs = config ? this.segments(s, config).map((x) => x.name) : [];
    const building = this.meta('tier3:building');
    return {
      day: s.day,
      phase: s.phase,
      lists: {
        searches: s.searches, queued: this.tiers.queueSize(s.listRun),
        tier1: s.tier1 ?? this.tiers.count(1), tier2: s.tier2 ?? this.tiers.count(2), doneAt: s.listsDoneAt,
        // Walmart's deal feeds, read after the search: what they added, and what the search had already found.
        feeds: s.feeds ? {
          feedsDone: s.feeds.index, feedsTotal: s.feeds.jobs.length, pages: s.feeds.pages, items: s.feeds.items,
          addedBeyondSearch: s.feeds.added, alreadyFoundBySearch: s.feeds.alreadyListed, otherSeller: s.feeds.otherSeller, otherDepartments: s.feeds.skipped,
        } : null,
      },
      checks: {
        fullCheckStores: s.probeStores,
        segment: s.phase === 'checks' ? `${s.segment + 1} of ${segs.length}: ${segs[s.segment] ?? '-'}` : null,
        segmentItems: s.segmentTotal,
        segmentLookupsDone: s.phase === 'checks' ? s.offset : null,
        lookups: s.lookups, doneAt: s.checksDoneAt,
      },
      newItems: s.newItems ? {
        departmentsDone: s.newItems.index, departments: s.newItems.jobs.length, pages: s.newItems.pages,
        items: s.newItems.items, added: s.newItems.added, alreadyListed: s.newItems.alreadyListed ?? null,
        notListings: s.newItems.notListings ?? null, otherSeller: s.newItems.otherSeller, otherDepartments: s.newItems.skipped,
        // Listings not on the list yet that a Walmart.com lookup (20 per call) found not sold in stores.
        notInStores: s.newItems.notInStores ?? null, lookups: s.newItems.lookedUp ?? null,
        departmentsRead: s.newItems.jobs.map((j) => j.department),
        doneAt: s.newItemsDoneAt ?? null, withdrawn: s.newItemsWithdrawn ?? null,
        // The window read: from the newest listing id of `weeks` ago to past the frontier (last
        // night's newest); newest: tonight's.
        weeks: config?.newItemsWeeks ?? null, from: s.newItems.from ?? null, frontier: s.newItems.frontier ?? null,
        newest: s.newItems.newest ?? null,
      } : null,
      tier3: {
        listItems: this.tiers.count(3),
        rebuilding: building ? {
          run: building, queued: this.tiers.queueSize(building), found: this.tiers.count(3, building),
          subcategories: this.meta('tier3:subcats', building),
          searches: this.meta('tier3:searches', building), startedAt: this.meta('tier3:startedAt', building),
        } : null,
        // Builds before Dec 2026 also saved their brand feeds' counts; brand feeds are gone.
        lastBuild: (({ brandFeeds, ...b } = {}) => (b.run ? b : null))(this.meta('tier3:lastBuild') ?? undefined),
        cursor: this.meta('tier3:cursor'), lookupsToday: s.tier3Lookups,
      },
      walk: this.walkStatus(config),
      storePricesSaved: s.rows,
      startedAt: s.startedAt,
      finishedAt: s.finishedAt,
      lastError: this.lastError, // null once a step works again
      recentErrors: this.db.getMeta('check:errors') ?? [],
      // Problems in the settings files stop the cycle until they're fixed.
      settingsErrors: errors?.length ? errors : null,
    };
  }
}

Object.assign(StoreChecker.prototype, tier3Steps, feedWalk);
