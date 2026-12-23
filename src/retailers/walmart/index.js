// Walmart. Demo mode serves synthetic data; live mode (with Walmart I/O keys)
// reads Walmart's affiliate API, runs the daily store checks, and serves
// pages from what those saved.
import { RetailerAdapter, STOCK_STATUS } from '../RetailerAdapter.js';
import { PriceTracker } from '../../lib/priceTracker.js';
import { DEAL_LABELS, discount, signalsFrom } from '../../lib/allDeals.js';
import { DEFAULT_SCAN_CONFIG_PATH, loadScanConfig } from '../../lib/scanConfig.js';
import { localDay, scheduleDayKey } from '../../lib/scanSchedule.js';
import { parseWalmartInput, walmartProductUrl } from './identifiers.js';
import { WalmartDemoSource } from './demoSource.js';
import { WalmartLiveSource } from './liveSource.js';
import { PRICE_DAYS, StorePrices } from './storePrices.js';
import { StoreChecker } from './storeChecker.js';
import { TierStore } from './tierLists.js';
import { SerpApiWalmart } from './serpApi.js';

const SEARCH_PAGE = 25;
const STORES_SHOWN = 15; // nearest stores listed on a product page
const CHECKS_PER_HOUR = 120; // visitors' "Check store" lookups, so they can't crowd out the daily checks
const CHECK_REUSE_MS = 15 * 60000;
const UNCONFIRMED_NOTE = 'Same as walmart.com: not confirmed in store';
const PICKUP_CHECKS_PER_MONTH = 150; // SerpApi's free plan has 250 searches a month
const CARD_SETS = 10; // deal card sets kept, one per ZIP (about 2 MB each)
const ONLINE_REBUILD_MS = 5 * 60000; // while online prices are being saved, cards are rebuilt at most this often
const KEPT_CARDS_MS = 60 * 60000; // cards from before the latest store deals are shown at most this long

/** A saved or looked-up in-stock flag (true/1, false/0, null) as a STOCK_STATUS. */
const stockStatus = (inStock) => (inStock === true || inStock === 1 ? STOCK_STATUS.IN_STOCK
  : inStock === false || inStock === 0 ? STOCK_STATUS.OUT_OF_STOCK : STOCK_STATUS.UNKNOWN);
/** Settings key of a month's SerpApi pickup checks. */
const pickupKey = (now) => `serpapi:used:${localDay(now).slice(0, 7)}`;

/**
 * How Walmart.com sells an item, from its last online lookup (a store_items
 * row; `listedType`: today's list's offer type, for when the lookup gave none): storeOnly (sold in stores only), soldOutOnline (sold online too, but
 * not available there now; Dec 20: 89 of 100 items once shown "Store only"),
 * buyableOnline (neither: an online deal can be bought). An unknown type with
 * no availability counts as sold out online, the common case.
 */
function onlineStatus(info, listedType = null) {
  const storeOnly = (info?.online_offer_type ?? listedType) === 'STORE_ONLY';
  const unavailable = info?.online_available === 0;
  return { storeOnly, soldOutOnline: unavailable && !storeOnly, buyableOnline: !storeOnly && !unavailable };
}

/**
 * A store deal's price history badges (a markdownRows row): the drop since the
 * store's previous price, when that was seen in the last PRICE_DAYS days and
 * most other stores didn't already charge the new one (see refreshMarkdowns), and
 * whether a price that has dropped is the lowest seen there. None for a price
 * the store didn't confirm (it's Walmart.com's).
 */
function storeSignals(r) {
  if (r.confirmed === 0 || !(r.prev_price > r.price)) return { dropPercent: 0, atLowest: false };
  const recent = r.prev_date >= localDay(Date.now() - PRICE_DAYS * 86400000);
  return { dropPercent: recent && !r.usual ? discount(r.price, r.prev_price).percentOff : 0, atLowest: r.low_price == null || r.low_price >= r.price };
}

export class WalmartAdapter extends RetailerAdapter {
  /**
   * Live mode also takes the saved store data, the tier lists and a settings
   * loader (see fromEnv); without them the adapter serves the source as is.
   */
  constructor({ source, mode = 'demo', tracker = new PriceTracker(), storeData = null, tierStore = null, loadStoreConfig = null, pickupChecker = null } = {}) {
    super();
    this.source = source ?? new WalmartDemoSource();
    this._mode = mode;
    this.tracker = tracker;
    /** @type {StorePrices|null} saved store prices and deal labels (live mode) */
    this.storeData = storeData;
    /** @type {TierStore|null} */
    this.tierStore = tierStore;
    this.loadStoreConfig = loadStoreConfig;
    /** @type {SerpApiWalmart|null} walmart.com's pickup at a store, for "Check store" on unconfirmed rows */
    this.pickupChecker = pickupChecker;
    this.recentChecks = new Map(); // "store|item" -> { at, result }
    this.checkTimes = [];
    this.cardCache = new Map(); // zip -> { key, online, at, cards }
    this.cardBuilds = new Map(); // zip -> the build under way
  }

  /** @param {{ tracker?: PriceTracker }} shared  the app-wide price history store */
  static fromEnv(env = process.env, { tracker = new PriceTracker() } = {}) {
    // Live whenever credentials are present, unless WALMART_MODE says otherwise.
    const hasKeys = Boolean(env.WALMART_CONSUMER_ID && (env.WALMART_PRIVATE_KEY || env.WALMART_PRIVATE_KEY_PATH));
    const mode = (env.WALMART_MODE || (hasKeys ? 'live' : 'demo')).toLowerCase();
    if (mode !== 'live') {
      return new WalmartAdapter({
        source: new WalmartDemoSource({ publisherId: env.WALMART_PUBLISHER_ID }),
        // Demo prices are synthetic, so keep them out of the real history database.
        tracker: new PriceTracker(),
      });
    }
    if (!hasKeys) {
      throw new Error('WALMART_MODE=live needs WALMART_CONSUMER_ID and WALMART_PRIVATE_KEY or WALMART_PRIVATE_KEY_PATH');
    }
    const storeData = new StorePrices(tracker.db);
    const tierStore = new TierStore(storeData);
    storeData.ensureMarkdowns('walmart');
    const source = new WalmartLiveSource({
      consumerId: env.WALMART_CONSUMER_ID,
      keyVersion: env.WALMART_KEY_VERSION ?? '1',
      // Hosting platforms often only take env vars, so accept the PEM inline too.
      privateKey: env.WALMART_PRIVATE_KEY ? env.WALMART_PRIVATE_KEY.replace(/\\n/g, '\n') : undefined,
      privateKeyPath: env.WALMART_PRIVATE_KEY_PATH,
      publisherId: env.WALMART_PUBLISHER_ID,
      zipStoreCache: {
        get: (zip) => storeData.zipStores('walmart', zip),
        set: (zip, stores) => storeData.saveZipStores('walmart', zip, stores),
      },
      refusedStore: {
        load: (scope) => storeData.refusedIds('walmart', scope),
        add: (id, scope) => storeData.markRefused('walmart', id, localDay(), scope),
      },
    });
    const loadStoreConfig = () => loadScanConfig(env.SCAN_CONFIG_PATH || DEFAULT_SCAN_CONFIG_PATH);
    const pickupChecker = env.SERPAPI_KEY ? new SerpApiWalmart({ apiKey: env.SERPAPI_KEY }) : null;
    const adapter = new WalmartAdapter({ source, mode: 'live', tracker, storeData, tierStore, loadStoreConfig, pickupChecker });
    storeData.onRefresh = () => adapter.warmCards();
    adapter.storeChecker = new StoreChecker({
      source, db: storeData, tiers: tierStore, loadConfig: loadStoreConfig,
      // Each day's online prices of the deal lists: the history behind "Price drop" and "Lowest price ever".
      onLists: (products) => tracker.recordMany('walmart', products),
    });
    return adapter;
  }

  get id() {
    return 'walmart';
  }

  get name() {
    return 'Walmart';
  }

  get color() {
    return '#0071dc';
  }

  get mode() {
    return this._mode;
  }

  get features() {
    return {
      search: true,
      inventory: true,
      deals: true,
      priceHistory: true,
      // Store-level prices: synthetic in demo mode, from the store checks when live.
      localClearance: this._mode === 'demo' || Boolean(this.storeData),
      storeQuantities: this._mode === 'demo', // Walmart's API only says in stock or not
      // Links to the retailer earn a commission (shown in the site's disclosure).
      affiliateLinks: Boolean(this.source.publisherId),
    };
  }

  get identifierHint() {
    return 'Walmart item #, UPC, walmart.com link, or keywords';
  }

  /** walmart.com link for an item, with affiliate tracking when WALMART_PUBLISHER_ID is set. */
  productUrl(itemId) {
    return walmartProductUrl(itemId, this.source.publisherId);
  }

  storeConfig() {
    return this.loadStoreConfig?.()?.config ?? null;
  }

  /** The settings' store labels: store id -> label (null when it has none). */
  storeLabels() {
    return new Map((this.storeConfig()?.stores ?? []).map((s) => [s.id, s.label]));
  }

  /**
   * Deal lists show only the departments in config/categories.txt (items
   * with no department are kept).
   * @returns {(category: string|null) => boolean}
   */
  departmentFilter() {
    const departments = this.storeConfig()?.departments;
    if (!departments?.length) return () => true;
    const allowed = new Set(departments);
    return (category) => !category || allowed.has(category);
  }

  // ---- products --------------------------------------------------------------

  async searchProducts(query) {
    return (await this.searchPaged(query)).products;
  }

  /**
   * One page (25) of product search results: only items Walmart itself sells
   * (online or in stores; never marketplace sellers), in Walmart's relevance
   * order, up to Walmart's 1,000-result limit. On the last page, items the
   * store checks know that match the words are added (Walmart's search
   * doesn't list everything).
   * @returns {Promise<{ products: object[], total: number, nextStart: number|null }>}
   */
  async searchPaged(query, { start = 1 } = {}) {
    const parsed = parseWalmartInput(query);
    if (parsed.type === 'empty') return { products: [], total: 0, nextStart: null };
    if (parsed.type !== 'query') {
      const product = await this.lookupProduct(query);
      return { products: product ? [product] : [], total: product ? 1 : 0, nextStart: null };
    }
    if (!this.source.searchPage) {
      const products = await this.source.search(parsed.value);
      return { products, total: products.length, nextStart: null };
    }
    const { products, total } = await this.source.searchPage({
      query: parsed.value, filters: ['retailer_type:Walmart'], start, keepOnlineOnly: true,
    });
    const next = start + SEARCH_PAGE;
    const nextStart = products.length && next < 1000 && next <= total ? next : null;
    let saved = [];
    if (nextStart === null) {
      const seen = new Set(products.map((p) => p.id));
      saved = (this.storeData?.searchItems(this.id, parsed.value, { limit: SEARCH_PAGE }) ?? [])
        .filter((id) => !seen.has(id)).map((id) => this.storedProduct(id)).filter(Boolean).slice(0, SEARCH_PAGE);
    }
    return { products: [...products, ...saved].map((p) => this.withReference(p)), total, nextStart };
  }

  async lookupProduct(input) {
    const parsed = parseWalmartInput(input);
    if (parsed.type === 'itemId') return this.getProduct(parsed.value);
    if (parsed.type === 'upc') return this.source.getByUpc(parsed.value);
    return null;
  }

  async getProduct(id) {
    const stored = this.storedProduct(id);
    if (stored) return this.withReference(stored);
    const product = await this.source.getById(id);
    // Walmart's own prices only: a marketplace seller's would show up as "Lowest price ever".
    if (product?.seller.isRetailer) this.tracker.record(this.id, product.id, product.price);
    return product && this.withReference(product);
  }

  /**
   * A product from saved data, so pages don't wait on Walmart: the tier 1/2
   * lists, then what the store checks saw, both with the last online lookup's
   * price and availability (as on the deal cards). Only items Walmart itself
   * sells; anything else is looked up live.
   */
  storedProduct(id) {
    const key = String(id);
    const listed = this.tierStore?.product(key);
    const info = this.storeData?.item(this.id, key);
    // What the lookup said, where it said something (no price: a marketplace seller's offer).
    const online = {};
    if (info?.online_lookup_date) {
      if (info.online_price > 0) online.price = info.online_price;
      if (info.online_available != null) online.inStockOnline = info.online_available === 1;
      if (info.online_only != null) online.onlineOnly = info.online_only === 1;
      if (info.online_offer_type) online.offerType = info.online_offer_type;
    }
    if (listed) return { ...listed, ...online, url: this.productUrl(key) };
    if (!this.storeData?.soldInStores(this.id, key)) return null;
    return {
      retailer: this.id, id: key, sku: key, upc: null, name: info?.title ?? `Item ${key}`, brand: null,
      category: info?.department ?? null, imageUrl: info?.image_url ?? null, url: this.productUrl(key),
      price: null, msrp: null, seller: { name: 'Walmart.com', isRetailer: true },
      rating: null, reviewCount: null, specialOffer: null, inStockOnline: null, onlineOnly: false, offerType: null,
      ...online,
    };
  }

  /**
   * In live mode a product's msrp is what its discount is measured against:
   * the store checks' reference price (see refreshMarkdowns), or none.
   * Walmart's own msrp field is unreliable (a $0.98 stuffing mix at $1,149.99).
   */
  withReference(product) {
    if (!this.storeData) return product;
    if (this.references?.version !== this.storeData.markdownVersion) {
      this.references = { version: this.storeData.markdownVersion, byItem: this.storeData.itemReferences(this.id) };
    }
    const ref = this.references.byItem.get(product.id);
    return { ...product, msrp: ref > product.price ? ref : null };
  }

  async getPriceHistory(productId) {
    const product = await this.getProduct(productId);
    return product ? this.getPriceHistoryFor(product) : null;
  }

  /** The online price history: synthetic in demo mode, the recorded prices when live. */
  async getPriceHistoryFor(product) {
    return (await this.source.priceHistory?.(product)) ?? this.tracker.history(this.id, product.id);
  }

  /**
   * The item's price over the last 14 days at each store that has one: the
   * stores among Walmart's 50 nearest to `zip` (nearest first), or every
   * tracked store without a ZIP.
   * @returns {Promise<{ store: { id: string, name: string }, points: { date: string, price: number, wasPrice: number|null, clearance: boolean }[] }[]>}
   */
  async storePriceHistory(itemId, zip) {
    if (!this.storeData) return [];
    const byStore = this.storeData.storeHistory(this.id, itemId);
    if (!byStore.size) return [];
    const labels = this.storeLabels();
    const stores = zip
      // Walmart's store names repeat ("Supercenter"), so add the street address.
      ? (await this.source.stores(zip, { limit: 50 })).map((s) => ({ id: s.id, name: labels.get(s.id) ?? [s.name, s.address].filter(Boolean).join(', ') }))
      : [...labels].map(([id, label]) => ({ id, name: label ?? `Walmart #${id}` }));
    return stores.filter((s) => byStore.has(s.id)).map((store) => ({ store, points: byStore.get(store.id) }));
  }

  async getDepartments() {
    return this.source.departments();
  }

  // ---- stores ----------------------------------------------------------------

  async findStores(zip, opts = {}) {
    return this.source.stores(zip, opts);
  }

  /** Stores near a ZIP with this product's price and stock at each. */
  async checkInventory(productId, zip, opts = {}) {
    const product = await this.getProduct(productId);
    if (!product) return null;
    if (!this.storeData) return { product, results: await this.source.inventory(product, zip, opts) };
    // One list: Walmart's nearest stores (nearest first), plus any farther store
    // among its 50 nearest where this item has a saved price (e.g. the tracked
    // stores near work). Walmart gives no distances, only the order (store.rank).
    const nearby = await this.source.stores(zip, { limit: 50 });
    const prices = new Map(this.storeData.latestPrices(this.id, nearby.map((s) => s.id), product.id).map((r) => [r.store_id, r]));
    const deals = this.storeData.itemMarkdowns(this.id, product.id);
    const results = nearby
      .map((store, i) => ({ ...store, rank: i + 1 }))
      .filter((store) => store.rank <= STORES_SHOWN || prices.has(store.id))
      .map((store) => {
        const row = prices.get(store.id);
        // No guessing from the online price: a store without a saved price
        // shows none, and the page offers "Check store".
        if (typeof row?.price !== 'number') {
          return { store, price: null, quantity: null, status: STOCK_STATUS.UNKNOWN, aisle: null, clearance: false, checked: false };
        }
        const kind = deals.get(store.id)?.kind;
        const unconfirmed = row.confirmed === 0;
        return {
          store, price: row.price, quantity: null, checked: true, seenOn: row.date, unconfirmed,
          note: unconfirmed ? UNCONFIRMED_NOTE
            : row.verified_on ? `walmart.com ${row.verified_pickup ? `offers pickup here${row.verified_aisle ? ` · aisle ${row.verified_aisle}` : ''}` : 'has no pickup here'} (checked ${row.verified_on})` : null,
          aisle: row.verified_pickup ? row.verified_aisle ?? null : null,
          status: unconfirmed ? STOCK_STATUS.UNCONFIRMED : stockStatus(row.in_stock),
          label: DEAL_LABELS[kind] ?? null,
          clearance: kind === 'clearance' && !unconfirmed,
          wasPrice: row.was_price > row.price ? row.was_price : null,
        };
      });
    return { product, results };
  }

  /**
   * Look up one item at one store now, save it, and return the store's price
   * and stock. A check of the same store and item in the last 15 minutes is
   * reused, and live checks are capped per hour.
   */
  async checkStore(itemId, storeId, { now = Date.now(), verify = false } = {}) {
    if (!this.source.storeLookup || !this.storeData) return null;
    const key = `${storeId}|${itemId}`;
    const recent = this.recentChecks.get(key);
    if (recent && now - recent.at < CHECK_REUSE_MS) return this.verifyPickup({ ...recent.result, reused: true }, itemId, storeId, { now, verify, key });
    this.checkTimes = this.checkTimes.filter((t) => now - t < 3600000);
    if (this.checkTimes.length >= CHECKS_PER_HOUR) {
      throw Object.assign(new Error('Too many store checks right now; try again in a few minutes'), { status: 429 });
    }
    this.checkTimes.push(now);
    const day = scheduleDayKey(new Date(now), this.storeConfig()?.schedule?.productListHour ?? 4);
    await this.storeData.ensureOnlineLookups(this.id, [String(itemId)], day, this.source);
    const lookup = await this.source.storeLookup([String(itemId)], String(storeId));
    this.storeData.recordStoreLookup(this.id, String(storeId), lookup, day);
    const item = lookup.found[0];
    const none = (note) => ({ storeId: String(storeId), price: null, status: STOCK_STATUS.UNKNOWN, note });
    let result;
    if (lookup.onlineOnly.length) result = none('Walmart sells this online only, not in stores');
    else if (!item) result = none('Walmart has no listing for this item at this store');
    else if (!item.isWalmart) result = none(`Sold by ${item.seller ?? 'another seller'} here, not Walmart`);
    else {
      const unconfirmed = this.storeData.latestPrices(this.id, [String(storeId)], String(itemId), { now })[0]?.confirmed === 0;
      result = {
        storeId: String(storeId), price: item.price, wasPrice: item.wasPrice, clearance: item.clearance,
        rollback: Boolean(item.rollback) && item.wasPrice > item.price, unconfirmed,
        status: unconfirmed ? STOCK_STATUS.UNCONFIRMED : stockStatus(item.inStock),
        note: unconfirmed ? UNCONFIRMED_NOTE : null,
        seenOn: day, checked: true,
      };
    }
    if (this.recentChecks.size > 2000) this.recentChecks.clear();
    this.recentChecks.set(key, { at: now, result });
    return this.verifyPickup(result, itemId, storeId, { now, verify, key });
  }

  /** Walmart.com pickup checks (SerpApi) used this month, and the monthly cap. */
  pickupBudget(now = Date.now()) {
    const used = Number(this.storeData?.getMeta(pickupKey(now)) ?? 0);
    return { enabled: Boolean(this.pickupChecker), used, cap: PICKUP_CHECKS_PER_MONTH };
  }

  /**
   * For a single "Check store" (verify) whose answer was Walmart.com's online
   * offer: ask walmart.com (SerpApi) whether this store offers pickup, save it
   * (it stands for VERIFIED_DAYS, see StorePrices.saveVerification) and show it.
   * At most PICKUP_CHECKS_PER_MONTH a month.
   */
  async verifyPickup(result, itemId, storeId, { now, verify, key }) {
    if (!verify || !result.unconfirmed || !this.pickupChecker) return result;
    const budget = this.pickupBudget(now);
    if (budget.used >= budget.cap) return { ...result, note: `${UNCONFIRMED_NOTE} (this month's walmart.com checks are used up)` };
    this.storeData.setMeta(pickupKey(now), budget.used + 1);
    let pickup;
    let aisle;
    try {
      ({ pickup, aisle } = await this.pickupChecker.pickupAt(itemId, storeId));
    } catch (err) {
      console.warn(`walmart: pickup check failed: ${err.message}`);
      return { ...result, note: `${UNCONFIRMED_NOTE} (the walmart.com check failed)` };
    }
    if (pickup === null) return { ...result, note: `${UNCONFIRMED_NOTE} (walmart.com doesn't say)` };
    this.storeData.saveVerification(this.id, storeId, itemId, pickup, result.seenOn, aisle);
    const verified = {
      ...result, unconfirmed: false, verified: true, aisle: aisle ?? null,
      status: stockStatus(pickup),
      note: pickup ? `walmart.com offers pickup here${aisle ? ` · aisle ${aisle}` : ''}` : 'walmart.com: no pickup at this store',
    };
    this.recentChecks.set(key, { at: now, result: verified });
    return verified;
  }

  /**
   * Checked stores where Walmart itself sells this item, cheapest first. An
   * item can be Walmart's in store while a marketplace seller has it online.
   */
  storeOffers(itemId) {
    const db = this.storeData;
    if (!db) return [];
    const labels = this.storeLabels();
    const deals = db.itemMarkdowns(this.id, itemId);
    return db.walmartStoreOffers(this.id, itemId).map((r) => {
      const deal = deals.get(r.store_id);
      return {
        storeId: r.store_id,
        storeLabel: labels.get(r.store_id) ?? `Walmart #${r.store_id}`,
        price: r.price,
        wasPrice: r.was_price > r.price ? r.was_price : null,
        // What a deal's discount is measured against (see refreshMarkdowns).
        refPrice: deal?.ref_price > r.price ? deal.ref_price : null,
        label: DEAL_LABELS[deal?.kind] ?? null,
        unconfirmed: r.confirmed === 0,
        inStock: r.in_stock === null || r.confirmed === 0 ? null : r.in_stock === 1,
        seenOn: r.date,
      };
    });
  }

  // ---- deals -----------------------------------------------------------------

  /** Products that may be on deal online: the tier 1/2 lists when live, the whole catalog in demo mode. */
  async getDealCandidates(opts = {}) {
    return this.tierStore ? [...this.tierStore.products().values()] : this.source.dealCandidates(opts);
  }

  async getLocalClearance(zip, opts = {}) {
    if (this.storeData) return this.storeDeals(await this.checkedStoresNear(zip));
    return this.source.localClearance(zip, opts);
  }

  /** The checked stores among Walmart's 50 nearest to a ZIP, nearest first, named by their settings label (Walmart's names repeat). */
  async checkedStoresNear(zip) {
    const checked = new Set(this.storeData.scannedStores(this.id));
    const labels = this.storeLabels();
    return (await this.source.stores(zip, { limit: 50 })).filter((s) => checked.has(s.id)).map((s) => ({ ...s, name: labels.get(s.id) ?? s.name }));
  }

  /**
   * Deals on the shelf at the given stores (see refreshMarkdowns), in the
   * settings' departments and not known to be out of stock.
   */
  storeDeals(stores) {
    const storeById = new Map(stores.map((s) => [s.id, s]));
    const keep = this.departmentFilter();
    return this.storeData.markdownRows(this.id, stores.map((s) => s.id))
      .filter((r) => r.in_stock !== 0 && keep(r.department))
      .map((r) => {
        const ref = r.ref_price > r.price ? r.ref_price : null;
        return {
          product: {
            retailer: this.id, id: r.item_id, name: r.title ?? `Item ${r.item_id}`, category: r.department,
            imageUrl: r.image_url, url: this.productUrl(r.item_id), price: r.price, msrp: ref,
            seller: { name: 'Walmart.com', isRetailer: true },
          },
          store: { ...storeById.get(r.store_id), seenOn: r.date },
          price: r.price,
          refPrice: ref,
          quantity: null,
          kind: r.kind,
          unconfirmed: r.confirmed === 0,
          ...storeSignals(r),
          discountPercent: discount(r.price, ref).percentOff,
        };
      });
  }

  /**
   * All Deals cards (see makeCards) for a ZIP. Built sets are kept, one per
   * ZIP. When store deals, lists or (at most every 5 minutes) online prices
   * have changed since, the visitor still gets the kept set at once and a new
   * one is built right after (a build takes a few seconds on Render). Only
   * without a kept set, or with one from before other deals and over an hour
   * old (a ZIP that's not in the settings), does the visitor wait.
   */
  async allDealCards({ zip } = {}) {
    if (!this.storeData || !this.tierStore) return super.allDealCards({ zip });
    const kept = this.cardCache.get(zip ?? '');
    if (this.cardsCurrent(kept)) return kept.cards;
    if (!kept || (kept.key !== this.cardsKey() && Date.now() - kept.at > KEPT_CARDS_MS)) return this.buildCards(zip);
    setTimeout(() => {
      if (this.cardsCurrent(this.cardCache.get(zip ?? ''))) return;
      this.buildCards(zip).catch((err) => console.warn(`walmart: building the deal list for ${zip ?? 'no ZIP'} failed: ${err.message}`));
    }, 100).unref(); // after this answer is out
    return kept.cards;
  }

  /** Changes with the store deals and the daily lists. */
  cardsKey() {
    return `${this.storeData.markdownVersion}|${this.tierStore.builtRun(1)}`;
  }

  cardsCurrent(kept) {
    return kept?.key === this.cardsKey() && (kept.online === this.storeData.onlineVersion || Date.now() - kept.at < ONLINE_REBUILD_MS);
  }

  /** Build and keep a ZIP's cards; callers during a build share it. */
  buildCards(zip) {
    const id = zip ?? '';
    if (!this.cardBuilds.has(id)) this.cardBuilds.set(id, this.makeCards(zip).finally(() => this.cardBuilds.delete(id)));
    return this.cardBuilds.get(id);
  }

  /**
   * Make the All Deals cards (see lib/allDeals.js), unfiltered. Online: items
   * on today's Clearance / Rollback / Reduced Price lists that Walmart.com
   * itself sells. In store: each item's cheapest deal at the checked stores
   * near `zip` (every tracked store without one). Waiting requests get a turn
   * between its steps.
   */
  async makeCards(zip) {
    const db = this.storeData;
    const key = this.cardsKey();
    const breathe = () => new Promise((r) => setImmediate(r));
    const online = db.onlineVersion;
    const cards = new Map();
    const cardFor = (product) => {
      if (!cards.has(product.id)) cards.set(product.id, { product, online: null, store: null, soldOnline: true, soldInStores: true });
      return cards.get(product.id);
    };

    const stores = zip
      ? await this.checkedStoresNear(zip)
      : [...this.storeLabels()].map(([id, label]) => ({ retailer: this.id, id, name: label ?? `Walmart #${id}` }));
    const storesWithDeal = new Map();
    for (const r of this.storeDeals(stores)) {
      const { retailer, id, name, imageUrl, category, url } = r.product;
      const card = cardFor({ retailer, id, name, imageUrl, category, url });
      storesWithDeal.set(id, (storesWithDeal.get(id) ?? 0) + 1);
      // The cheapest store deal, preferring ones the store confirmed.
      if (card.store && (card.store.unconfirmed === r.unconfirmed ? card.store.price <= r.price : r.unconfirmed)) continue;
      card.store = {
        price: r.price, refPrice: r.refPrice, kind: r.kind, label: DEAL_LABELS[r.kind], store: r.store, seenOn: r.store.seenOn, unconfirmed: r.unconfirmed,
        ...discount(r.price, r.refPrice), dropPercent: r.dropPercent, atLowest: r.atLowest,
      };
    }
    for (const [id, n] of storesWithDeal) cards.get(id).store.storesWithDeal = n;
    await breathe();

    const keep = this.departmentFilter();
    const offers = this.tierStore.offers();
    const ids = [...new Set([...offers.keys(), ...cards.keys()])];
    const infos = db.items(this.id, ids);
    await breathe();
    const history = this.tracker.summaries(this.id, [...offers.keys()]);
    await breathe();
    for (const [id, kind] of offers) {
      const listed = this.tierStore.product(id);
      const info = infos.get(id);
      // Walmart.com's price from today's lookup; before it has run, from the list itself.
      const looked = Boolean(info?.online_lookup_date);
      const price = looked ? info.online_price : (info?.online_price ?? listed?.price ?? null);
      if (!(price > 0)) continue; // a marketplace seller's offer online
      // Walmart.com lists a price it doesn't sell at now (sold out online, or store only):
      // not an online deal (a store deal, if any, shows on its own line).
      if (looked && !onlineStatus(info, listed?.offerType).buyableOnline) continue;
      const name = listed?.name ?? info?.title;
      const category = listed?.category ?? info?.department ?? null;
      if (!name || !keep(category)) continue;
      const wasPrice = looked ? info.online_was : null;
      // Rollback / Reduced Price need a was-price on Walmart.com (many items on
      // Walmart's lists have none online); Clearance shows regardless.
      if (kind !== 'clearance' && !(wasPrice > price)) continue;
      const card = cardFor({ retailer: this.id, id, name, imageUrl: listed?.imageUrl ?? info?.image_url ?? null, category, url: this.productUrl(id) });
      card.online = { price, wasPrice, kind, label: DEAL_LABELS[kind], ...discount(price, wasPrice), ...signalsFrom(price, history.get(id)) };
    }
    // Where each item is sold, as far as the online lookup has said.
    for (const [id, card] of cards) {
      const info = infos.get(id);
      const onlineOnly = info?.online_only === 1;
      const { storeOnly, soldOutOnline } = onlineStatus(info, this.tierStore.product(id)?.offerType);
      card.soldOnline = !storeOnly;
      card.soldOutOnline = soldOutOnline;
      card.soldInStores = !onlineOnly || Boolean(card.store);
    }
    const out = [...cards.values()];
    this.cardCache.delete(zip ?? '');
    if (this.cardCache.size >= CARD_SETS) this.cardCache.delete(this.cardCache.keys().next().value);
    this.cardCache.set(zip ?? '', { key, online, at: Date.now(), cards: out });
    return out;
  }

  /**
   * Build the deal lists for no ZIP and the settings' ZIPs ahead of visitors
   * (each build holds the server for a few seconds on Render). Runs a second
   * after the last call, so a burst of deal rebuilds builds once.
   */
  warmCards({ delayMs = 1000 } = {}) {
    clearTimeout(this.warmTimer);
    this.warmTimer = setTimeout(async () => {
      for (const zip of [undefined, ...(this.storeConfig()?.zips ?? [])]) {
        try {
          if (!this.cardsCurrent(this.cardCache.get(zip ?? ''))) await this.buildCards(zip);
        } catch (err) {
          console.warn(`walmart: building the deal list for ${zip ?? 'no ZIP'} failed: ${err.message}`);
        }
        await new Promise((r) => setImmediate(r)); // let waiting requests in between builds
      }
    }, delayMs);
    this.warmTimer.unref?.();
  }

  /** Walmart.com's deal on one item (for the product page), or null. */
  onlineDeal(itemId) {
    const kind = this.tierStore?.offerOf(itemId);
    const info = kind && this.storeData?.item(this.id, itemId);
    if (!(info?.online_price > 0)) return null;
    if (!onlineStatus(info, this.tierStore.product(itemId)?.offerType).buyableOnline) return null; // sold out online, or store only
    if (kind !== 'clearance' && !(info.online_was > info.online_price)) return null;
    return {
      price: info.online_price, wasPrice: info.online_was, kind, label: DEAL_LABELS[kind], onlineOnly: info.online_only === 1,
      ...discount(info.online_price, info.online_was),
    };
  }
}
