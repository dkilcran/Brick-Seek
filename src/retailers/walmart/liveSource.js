// Walmart I/O Affiliate API client (https://walmart.io/docs/affiliates/v1/introduction).
// What each call really returns is recorded in CLAUDE.md; in short:
//   /search           finds items (25 per page, 1,000 per search), online price only
//   /paginated/items  bulk feeds by department and deal tag (200 per page)
//   /items            details for up to 20 item ids: Walmart.com's offer, or with
//                     a storeId that store's price, stock and Clearance flag
//   /stores, /taxonomy  the store locator and the category tree
import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { TtlCache } from '../../lib/cache.js';
import { walmartProductUrl } from './identifiers.js';

const BASE_URL = 'https://developer.api.walmart.com/api-proxy/service/affil/product/v2';
export const LOOKUP_BATCH = 20; // most item ids Walmart accepts per lookup
// Top-level taxonomy entries that are site sections, not product departments.
const NON_PRODUCT_SECTIONS = /^(help|ideas|feature|gift registry|gifts & registry|services|photo center|shop by brand|new arrivals|savings|character shop|personalized gifts)$/i;

/** Walmart itself sells the item: it names itself, or names no seller on an item not flagged marketplace. */
export function isWalmartSeller(item) {
  if (item.sellerInfo) return /^walmart(\.com)?$/i.test(String(item.sellerInfo).trim());
  return item.marketplace !== true;
}

/** A feed's nextPage (a path whose query string asks for the following page) as query parameters. */
export const nextPageQuery = (nextPage) => Object.fromEntries(new URL(nextPage, 'https://x.invalid').searchParams);

// categoryPath looks like "Home Page/Home/Rugs/Area Rugs"; the department is
// the first segment after the "Home Page" root.
export function departmentOf(categoryPath) {
  const parts = String(categoryPath ?? '')
    .split('/')
    .map((p) => p.trim())
    .filter((p) => p && !/^home ?page$/i.test(p));
  return parts[0] ?? null;
}

// Walmart fills msrp with 9999 when it has no real list price.
const PLACEHOLDER_MSRP = 9999;
export function realMsrp(msrp) {
  return typeof msrp === 'number' && msrp > 0 && msrp < PLACEHOLDER_MSRP ? msrp : null;
}

function specialOfferOf(item) {
  const offer = String(item.specialOffer ?? '').toLowerCase();
  if (item.clearance === true || offer === 'clearance') return 'clearance';
  if (item.rollBack === true || offer === 'rollback') return 'rollback';
  return null;
}

/** Walmart's stock text ("Available", "Limited supply", "Last few items", "Not available") as true / false / null (unknown). */
function inStock(stock) {
  if (!stock) return null;
  return /not available/i.test(stock) ? false : /^available$|limited|few/i.test(stock) ? true : null;
}

const wasPriceOf = (item) => {
  const strike = Number(item.strikeThroughPrice);
  return strike > (item.salePrice ?? 0) ? strike : null;
};

/**
 * What a lookup said about an offer. With a storeId Walmart answers some items
 * with its online offer unchanged (no store data); such an answer has the same
 * signature as the online lookup, and nothing else in it tells them apart.
 */
const offerSignature = (item) => JSON.stringify([item.salePrice ?? null, item.strikeThroughPrice ?? null, item.stock ?? null,
  item.clearance === true, item.rollBack === true, item.availableOnline === true]);

export function signWalmartRequest({ consumerId, keyVersion, privateKey, timestamp = Date.now() }) {
  const ts = String(timestamp);
  const signer = createSign('RSA-SHA256');
  signer.update(`${consumerId}\n${ts}\n${keyVersion}\n`);
  return {
    'WM_CONSUMER.ID': consumerId,
    'WM_CONSUMER.INTIMESTAMP': ts,
    'WM_SEC.KEY_VERSION': String(keyVersion),
    'WM_SEC.AUTH_SIGNATURE': signer.sign(privateKey, 'base64'),
  };
}

export class WalmartLiveSource {
  /**
   * @param {object} opts
   * @param {{ get(zip): object[]|null, set(zip, stores): void }} [opts.zipStoreCache]  saved store lists per ZIP
   * @param {number} [opts.minIntervalMs]  spacing between calls; Walmart rate-limits the API
   * @param {{ load(scope): string[], add(id, scope): void }} [opts.refusedStore]  saved ids Walmart's /items refuses, per scope (see lookupItems)
   */
  constructor({
    consumerId, keyVersion = '1', privateKey, privateKeyPath, publisherId, fetchImpl = fetch,
    zipStoreCache = null, refusedStore = null, minIntervalMs = 2000, maxRetries = 3,
  } = {}) {
    if (!consumerId) throw new Error('WALMART_CONSUMER_ID is required for live mode');
    this.consumerId = consumerId;
    this.keyVersion = keyVersion;
    this.privateKey = privateKey ?? readFileSync(privateKeyPath, 'utf8');
    this.publisherId = publisherId;
    this.fetch = fetchImpl;
    this.cache = new TtlCache({ ttlMs: 10 * 60 * 1000 });
    this.zipStoreCache = zipStoreCache;
    this.refusedStore = refusedStore;
    this.minIntervalMs = minIntervalMs;
    this.maxRetries = maxRetries;
    this.nextSlot = 0;
  }

  /** Count a request by minute (kept an hour), for apiStats. */
  countCall(status) {
    const minute = Math.floor(Date.now() / 60000);
    this.calls ??= new Map();
    const c = this.calls.get(minute) ?? { calls: 0, rateLimited: 0, refused: 0 };
    c.calls += 1;
    if (status === 429) c.rateLimited += 1;
    else if (status === 400 || status === 403) c.refused += 1;
    this.calls.set(minute, c);
    for (const m of this.calls.keys()) if (m < minute - 60) this.calls.delete(m);
  }

  /** Walmart requests in the last hour: total, answered 429 (rate limited), and 400 or 403 (refused). */
  apiStats() {
    const out = { calls: 0, rateLimited: 0, refused: 0, refusedIdsSkipped: this.refusedCounts() };
    for (const c of this.calls?.values() ?? []) for (const k of ['calls', 'rateLimited', 'refused']) out[k] += c[k];
    return out;
  }

  /** Wait for this request's turn: at most one request per minIntervalMs. */
  async throttle() {
    const now = Date.now();
    const slot = Math.max(now, this.nextSlot);
    this.nextSlot = slot + this.minIntervalMs;
    if (slot > now) await new Promise((r) => setTimeout(r, slot - now));
  }

  /**
   * A signed GET. Array values are sent as repeated parameters. 404 gives null;
   * other errors throw. Cached for 10 minutes unless `cache` is false.
   */
  async request(path, params = {}, { cache = true } = {}) {
    const url = new URL(BASE_URL + path);
    for (const [k, v] of Object.entries(params)) {
      if (Array.isArray(v)) for (const each of v) url.searchParams.append(k, each); // repeated parameter
      else if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, v);
    }
    if (this.publisherId) url.searchParams.set('publisherId', this.publisherId);
    const fetchJson = async (attempt = 0) => {
      await this.throttle();
      const res = await this.fetch(url, {
        headers: {
          Accept: 'application/json',
          ...signWalmartRequest({
            consumerId: this.consumerId,
            keyVersion: this.keyVersion,
            privateKey: this.privateKey,
          }),
        },
      });
      this.countCall(res.status);
      if (res.status === 404) return null;
      if (res.status === 429 && attempt < this.maxRetries) {
        // Honor Retry-After when given, otherwise back off 2s, 4s, 8s.
        const retryAfter = Number(res.headers?.get?.('retry-after'));
        const waitMs = retryAfter > 0 ? retryAfter * 1000 : 2000 * 2 ** attempt;
        await new Promise((r) => setTimeout(r, Math.min(waitMs, 30000)));
        return fetchJson(attempt + 1);
      }
      if (!res.ok) {
        const err = new Error(`Walmart API ${res.status}: ${await res.text().catch(() => '')}`.trim());
        err.status = 502;
        throw err;
      }
      return res.json();
    };
    return cache ? this.cache.wrap(url.toString(), () => fetchJson()) : fetchJson();
  }

  toProduct(item) {
    return {
      retailer: 'walmart',
      id: String(item.itemId),
      sku: String(item.itemId),
      upc: item.upc ?? null,
      name: item.name,
      brand: item.brandName ?? null,
      category: departmentOf(item.categoryPath),
      categoryNode: item.categoryNode ?? null, // Walmart's category id path, e.g. "4044_90548_4047"
      imageUrl: item.largeImage ?? item.mediumImage ?? item.thumbnailImage ?? null,
      // Built here rather than taken from Walmart, so every link has the affiliate tracking (or none).
      url: walmartProductUrl(item.itemId, this.publisherId),
      msrp: realMsrp(item.msrp),
      price: item.salePrice ?? null,
      seller: {
        name: item.sellerInfo ?? (item.marketplace === true ? 'Marketplace seller (unnamed)' : 'Walmart.com'),
        isRetailer: isWalmartSeller(item),
      },
      rating: Number.parseFloat(item.customerRating) || null,
      reviewCount: item.numReviews ?? null,
      specialOffer: specialOfferOf(item),
      inStockOnline: inStock(item.stock),
      // Walmart sells it online only (not carried in stores).
      onlineOnly: item.offerType === 'ONLINE_ONLY',
      // ONLINE_ONLY, ONLINE_AND_STORE or STORE_ONLY (sold in stores only, e.g. bakery items).
      offerType: item.offerType ?? null,
    };
  }

  /**
   * Walmart's raw item lookup, for diagnostics. `params` passes optional
   * lookup parameters through (e.g. a store), to see what they change.
   * `batch` uses the /items?ids= form instead of /items/{id}.
   */
  async rawItem(itemId, { params = {}, batch = false } = {}) {
    return batch
      ? this.request('/items', { ids: itemId, ...params }, { cache: false })
      : this.request(`/items/${encodeURIComponent(itemId)}`, params, { cache: false });
  }

  /** Walmart.com's default offer for an item (may be a marketplace seller's). */
  async getById(itemId) {
    const data = await this.request(`/items/${encodeURIComponent(itemId)}`);
    const item = data?.items?.[0] ?? (data?.itemId ? data : null);
    return item ? this.toProduct(item) : null;
  }

  async getByUpc(upc) {
    const data = await this.request('/items', { upc });
    const item = data?.items?.[0];
    return item ? this.toProduct(item) : null;
  }

  /** Walmart's category tree: [{ id, name, children }]. */
  async taxonomy() {
    const data = await this.request('/taxonomy');
    return data?.categories ?? [];
  }

  /** Top-level product departments (site sections like Help left out). */
  async departments() {
    return (await this.taxonomy()).map((c) => c.name).filter((n) => !NON_PRODUCT_SECTIONS.test(n)).sort();
  }

  /** Walmart stores near a ZIP, nearest first (saved per ZIP when a cache is given). */
  async stores(zip, { limit = 15 } = {}) {
    const saved = this.zipStoreCache?.get(zip);
    if (saved?.length) return saved.slice(0, limit);
    const data = await this.request('/stores', { zip });
    const list = Array.isArray(data) ? data : [];
    const stores = list.map((s) => ({
      retailer: 'walmart',
      id: String(s.no),
      name: s.name ?? `Walmart #${s.no}`,
      address: s.streetAddress ?? null,
      city: s.city ?? null,
      state: s.stateProvCode ?? null,
      zip: s.zip ?? null,
      phone: s.phoneNumber ?? null,
      // Walmart gives coordinates as [lon, lat].
      lat: Array.isArray(s.coordinates) ? s.coordinates[1] : null,
      lon: Array.isArray(s.coordinates) ? s.coordinates[0] : null,
      distanceMiles: null,
    }));
    if (stores.length) {
      try {
        this.zipStoreCache?.set(zip, stores);
      } catch (err) {
        console.warn('walmart: could not save the store list', err.message);
      }
    }
    return stores.slice(0, limit);
  }

  /**
   * One page of Walmart's search: facet filters, an optional (sub)category id,
   * an optional whole-dollar price band (lo..hi) and an optional price sort.
   * Returns Walmart-sold products and the total result count. Walmart's own
   * filters let some marketplace and online-only items through; those are
   * dropped (online-only ones are kept when `keepOnlineOnly` is set). `brands`:
   * the brand facet's values (Walmart's top brands among the results).
   */
  async searchPage({ query, filters, lo = null, hi = null, start = 1, sort = null, keepOnlineOnly = false, categoryId = null }) {
    const params = { query, facet: 'on', 'facet.filter': filters, start, numItems: 25 };
    if (categoryId) params.categoryId = categoryId;
    if (lo != null && hi != null) params['facet.range'] = `price:[${lo} TO ${hi}]`;
    if (sort) Object.assign(params, { sort: 'price', order: sort });
    const data = await this.request('/search', params, { cache: false });
    const products = (data?.items ?? [])
      .filter((item) => item?.itemId && isWalmartSeller(item) && (keepOnlineOnly || item.offerType !== 'ONLINE_ONLY'))
      .map((item) => this.toProduct(item));
    const brands = (data?.facets ?? []).find((f) => f.name === 'brand')?.facetValues?.map((v) => v.name).filter(Boolean) ?? [];
    return { products, total: Number(data?.totalResults) || 0, brands };
  }

  /**
   * Walmart's /items answers for ids (up to 20). Ids Walmart doesn't know are
   * left out of the answer, except that a request where it knows none fails
   * (400 code 6001 "Results not found"), and so does one with an id
   * "excluded from our API" (code 4035). A failed request is split in halves
   * until the refused ids are alone; those are skipped from then on (saved
   * through refusedStore, so restarts don't relearn them), in a scope:
   *   'online'      not found without a storeId (Walmart.com's offer)
   *   'store:<id>'  not found at that store; with a storeId "not found" is per
   *                 store (Dec 7: a Hallmark card unknown at 573 and 4590,
   *                 $0.98 at 1599), and an item unknown online can still
   *                 answer at a store (Dec 1: a tong set, $4.97 at 573)
   *   'store'       excluded: skipped at every store (and online)
   */
  async lookupItems(ids, params = {}) {
    const scopes = params.storeId ? ['store', `store:${params.storeId}`] : ['online'];
    ids = ids.filter((id) => !scopes.some((scope) => this.isRefused(id, scope)));
    if (!ids.length) return [];
    try {
      const data = await this.request('/items', { ids: ids.join(','), ...params }, { cache: false });
      return data?.items ?? [];
    } catch (err) {
      if (!/^Walmart API 400\b/.test(err.message) || !/not found|excluded/i.test(err.message)) throw err;
      if (ids.length === 1) {
        for (const scope of /excluded/i.test(err.message) ? ['online', 'store'] : [scopes.at(-1)]) {
          this.refused(scope).add(ids[0]);
          this.refusedStore?.add(ids[0], scope);
        }
        return [];
      }
      const half = Math.ceil(ids.length / 2);
      return [...await this.lookupItems(ids.slice(0, half), params), ...await this.lookupItems(ids.slice(half), params)];
    }
  }

  /**
   * The ids Walmart's /items refuses in a scope, loaded from refusedStore on
   * first use and again daily (so ids past their 30 days are tried again
   * without a restart).
   */
  refused(scope) {
    if (!this.refusedIds || Date.now() - this.refusedLoadedAt > 86400000) {
      this.refusedIds = {};
      this.refusedLoadedAt = Date.now();
    }
    this.refusedIds[scope] ??= new Set(this.refusedStore?.load(scope) ?? []);
    return this.refusedIds[scope];
  }

  /**
   * Whether Walmart's /items refuses this id in a scope (see lookupItems).
   * The default, 'store', is the ids excluded at every store.
   */
  isRefused(id, scope = 'store') {
    return this.refused(scope).has(String(id));
  }

  /** Refused ids skipped right now: online, at every store, and at single stores (all of them together). */
  refusedCounts() {
    const out = { online: this.refused('online').size, everyStore: this.refused('store').size, atOneStore: 0 };
    for (const [scope, ids] of Object.entries(this.refusedIds)) if (scope.startsWith('store:')) out.atOneStore += ids.size;
    return out;
  }

  /**
   * Walmart's offer for up to 20 item ids at one store: with a storeId the
   * lookup returns that store's price, stock, Clearance flag and was-price
   * instead of the default online offer. Items Walmart sells online only
   * come back with the online price, so they're returned apart. `missing`:
   * ids Walmart has no answer for at this store (not carried there, or gone).
   * @returns {Promise<{ found: object[], missing: string[], onlineOnly: string[] }>}
   */
  async storeLookup(ids, storeId) {
    const all = (await this.lookupItems(ids.map(String), { storeId })).map((item) => {
      const p = this.toProduct(item);
      return {
        itemId: p.id,
        title: p.name,
        imageUrl: p.imageUrl,
        category: p.category,
        price: p.price,
        wasPrice: wasPriceOf(item),
        listPrice: p.msrp,
        clearance: item.clearance === true,
        rollback: item.rollBack === true,
        signature: offerSignature(item),
        inStock: p.inStockOnline, // with a storeId, "stock" describes that store
        seller: p.seller.name,
        isWalmart: p.seller.isRetailer,
        onlineOnly: p.onlineOnly,
      };
    });
    const seen = new Set(all.map((f) => f.itemId));
    return {
      found: all.filter((f) => !f.onlineOnly),
      missing: ids.map(String).filter((id) => !seen.has(id)),
      onlineOnly: all.filter((f) => f.onlineOnly).map((f) => f.itemId),
    };
  }

  /**
   * Walmart.com's offer for item ids (20 per lookup): price, was-price, seller,
   * and whether Walmart sells the item online only. id -> offer; ids Walmart
   * doesn't know are left out.
   */
  async onlinePrices(ids) {
    const out = new Map();
    for (let i = 0; i < ids.length; i += LOOKUP_BATCH) {
      for (const item of await this.lookupItems(ids.slice(i, i + LOOKUP_BATCH).map(String))) {
        const p = this.toProduct(item);
        out.set(p.id, {
          price: p.price, wasPrice: wasPriceOf(item), seller: p.seller.name, isWalmart: p.seller.isRetailer,
          onlineOnly: p.onlineOnly, offerType: p.offerType, availableOnline: item.availableOnline === true, signature: offerSignature(item),
        });
      }
    }
    return out;
  }
}
