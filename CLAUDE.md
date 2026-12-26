# Clearance Tracker: notes for Claude

## Working with the owner

- **New session? Read `TODO.md` first**: its handoff section lists the live
  state, the next fixes, and a check-in to ask the owner about.

- If adding a domain to the cloud environment's allowed network list would help
  (docs, APIs, data sources), say so and name the domain, instead of working
  around it.
- Commit and push straight to `main`; the owner reverts if needed. Render
  auto-deploys `main` (https://clearance-tracker.onrender.com).
- Verify changes on the live site (`/api/walmart/store-check`, `/all-deals`,
  a product page), not just with tests. Push only when `npm test` passes.
  When startup or the schema changes, also boot the new code against a
  database made by the previous commit before pushing (a failed boot keeps
  the old version running on Render).
- All dates and shown times are Chicago time (`localDay`, `localTime` in
  `src/lib/scanSchedule.js`); `/store-check` shows times with their offset.
- A deploy takes the site down for ~1-2 min (Dec 10: 502s from Render during
  the restart; Render can't do zero-downtime deploys for a service with a
  disk), so batch small changes and check the site after each push.
- Give a time estimate before multi-step work and report the actual time.
  Estimates have run 3-12x too long (Nov 10: 2-3 h -> 55 min; 1.5 h -> 7 min;
  2-2.5 h -> 13 min), from pricing steps at a person's speed. Count the fixed
  waits instead: a Render deploy ~60-70 s, a Walmart rate-limit wait ~30-60 s,
  a production-size timing run ~20 s; then a code change with tests, push and
  live check is 5-15 min, a Walmart measurement 1-2 min, a large refactor
  about an hour.
- Tools: `node scripts/perf.mjs` (times the pages' queries on a production-size
  database), `scripts/boot-test.sh [commit]` (boots this tree on a database
  made by that commit) and `node scripts/categories.mjs` (refreshes
  `config/categories.txt` from the live site's taxonomy, keeping the owner's
  `#` choices). Push only when `npm test` prints `# fail 0` (a pipe
  through grep doesn't stop a chain on failure). The machine's clock is accurate (it matches the live
  server's Date header); compare each actual time with the estimate.

## What the data sources really return (learned the hard way)

- **Walmart affiliate API without `storeId`** returns only the default
  shippable online offer: often a marketplace seller, and prices can lag
  (Cricut mat said $10.97 when Walmart charged $7.97). Its `msrp` is unreliable.
  Bulk feeds (`/paginated/items`, special offers) name a seller on ~1% of items.
- **The same `/items` lookup with `storeId=<store>`** returns Walmart's offer
  at that store: price, store stock (`stock`), `clearance` flag and was-price
  (`strikeThroughPrice`), matching SerpApi item for item. Up to 20 ids per call.
  `zipCode` alone does nothing. The bulk feeds ignore `storeId`.
- **Walmart `/search`** (free) takes `facet=on` and repeated `facet.filter`
  (`special_offers:Clearance|Rollback|Reduced Price`, `retailer_type:Walmart`,
  `fulfillment_method:In-store`), 25 per page, paged with `start`, which must be
  under 1,000 (so at most 1,000 results per search). `facet.range=price:[lo TO hi]`
  works with whole dollars only. It ignores `storeId`. `categoryId` (taxonomy id,
  subcategories like `4044_90548` too) does filter, together with the facets
  ("lamp" in-store: 207; with Home > Appliances: 0). A query is still required
  and drives results erratically ("home" in Home in-store: 14,725; "a": 6;
  "with": 63); there is no match-everything query. Builds the daily tier
  lists; the store lookup confirms each item.
- Synchronous SQLite blocks the whole server: anything a page calls must stay
  fast at production size (800k+ current prices). Time new queries on a
  realistic test database before pushing; a 28s query got the site restarted.
  `/store-check` counts too: on Dec 26 a deal count with a subquery per walked
  item froze it, and opening it took the site down (now one read, 18 ms).
- `storeId` on `/items` is undocumented (docs list only `ids`, `upc`,
  `publisherId`), so it could change without notice.
- **`/items` with `storeId` also answers for items sold online only**
  (`offerType: "ONLINE_ONLY"`), with the online price at every store; those
  are dropped. It has `clearance` and `rollBack` flags (no Reduced Price
  flag; that comes from the `/search` facet lists). `strikeThroughPrice` is
  often just a reference "was" price on items with no offer, and `msrp` can
  be below the sale price.
- **Walmart's own online price**: `/search` with `retailer_type:Walmart` returns
  Walmart-sold online prices; `/items` without `storeId` only when its seller
  is Walmart (else it's a marketplace offer). Store prices above it aren't deals.
- **Finding hidden parameters**: Walmart's API has no OpenAPI/Swagger file; it
  ignores unknown parameters but rejects a wrong value for a known typed one,
  naming it (try `<name>=notanumber` on a call). Feed:
  `soldByWmt`, `available` (booleans), `count`, `lastDoc`, `remainingHits`;
  no sort, price or date filters. The docs app's `/feeds/*`, `/clearance` and
  `/specialbuy` endpoints answer "No endpoint" for our account.
- **Bulk feeds** (`/paginated/items?category=&specialOffer=clearance|rollback|reduced`)
  are ~99% marketplace unless `soldByWmt=true`, which makes Walmart drop them
  (Home Clearance: 12,000+ listings -> 125). 200 items per page, `nextPage` to
  continue; rate-limited harder than other calls (wait ~60s on 429). They don't
  say whether an item is in stores; a lookup does (~73% of deal-feed items are
  online only). Ordered by item id; `lastDoc=<id>` starts after an id (newer
  listings have higher ids). Without a deal filter they're huge (Home, sold by
  Walmart: 6.65M; `available=true`: 2.5M, ~10% in stores). `brand=` with a
  Walmart store brand is not small (Home Mainstays: 64,500) and is mostly old
  listings: Nov 17, 14 of 15 sampled were unknown to `/items` (`{}`), so
  brand feeds are off. `brand=` is also loose (other brands come along).
- **`/items` with `storeId` often answers with the online offer unchanged**
  (Nov 19: willow tree "Available" + Clearance at all 23 stores; walmart.com:
  no store has it). Nothing in the answer marks it: same `offerId`, every
  field equal to the online lookup. Sample of In Store deals: 8 of 10 store
  answers equal online; SerpApi pickup at that store: 2 of 10 vs 5 of 5 for
  answers that differ. So an answer identical to the same day's online lookup
  is saved `confirmed = 0` and shown "not confirmed in store". When that
  day's online lookup found nothing (Walmart.com doesn't know the item), the
  store answer can't be the online offer, so it's saved `confirmed = 1`.
- **`/items` leaves out ids it has no answer for**, online or at a store
  (Dec 7, live: a batch of a card not carried at 573 plus a known item
  answers with the known item only). A request where it knows none fails:
  400 code 6001 "Results not found" (so a single unknown id fails); one
  with an id "excluded from our API" fails too (4035, since Nov 20).
  `lookupItems` splits a failed request and saves refused ids in
  `item_refusals` per scope: `online`, `store:<id>`, or `store` (excluded:
  every store); retried after 30 days. **"Not found" is per store**: a
  Hallmark card was 6001 at 573 and 4590 but $0.98 at 1599 (Dec 7; 6 of 30
  in-store search items were unknown at one or two of the 3 daily stores
  only), and an item unknown online can answer at a store (Dec 1: a tong set,
  $4.97 at 573). An item not carried at a store can also still answer there
  ("Not available"). On Nov 24, 8,084 were refused online (Food 3,015, then
  Party & Occasions, Arts & Crafts, Home; Hallmark cards and seasonal items
  stand out): no single department or brand.
- **Top of a department feed** (Home, Nov 11): real listings end around id
  21.4B; above them come unpriced items, priced digital video episodes filed
  as Home decor (ids ending 001-003, "Not available", unknown to `/items`)
  up to ~55B, and a few 12-digit ids (190052277878). Walmart-sold Home
  listings run ~200 per 1-9M ids. `remainingHits` is the feed's total, not
  what's left. `isShelfListing` filters these.
- **Affiliate links**: Walmart's program runs on Impact. `productTrackingUrl`
  is `goto.walmart.com/c/{publisherId}/568844/9383?veh=aff&sourceid=imp_000011112222333344&u={item url}`
  (`|PUBID|` when no publisherId is sent); `walmartProductUrl` builds it.
- **SerpApi** (`SERPAPI_KEY` is set in Render; `/api/walmart/debug/serp/:id?store=`, `?account=1` for searches left): `engine=walmart` with `store_id`
  and facets finds store clearance; `engine=walmart_product` with `store_id`
  adds `pickup_option.available` at that store (and `in_stock` online).
  250 searches/month on the free plan. "Check store" (one store, not "Check
  all") on an unconfirmed row asks it about pickup, at most 150 a month
  (`/store-check` shows `pickupChecks`); the result stands 7 days.
- Walmart's `categoryPath` starts with "Home Page/"; the department is the next segment.
  Items also carry `categoryNode`, the category id path (`2637_1042319_1307155`);
  taxonomy ids nest the same way (depth = number of `_`).
- **Search reach (Dec 15)**: every sampled tier 3 item (39 of 39) comes back
  when searching its own title with our filters, so items are in the index;
  the limits are the words and the 1,000 cap. A department's name matches
  most of the department within its category ("food" in Food: 26,535;
  "seasonal": 36,265; "home": 15,396), far more than a subcategory's own name
  within it (Bakery & Bread 782 vs "food" 2,067); weak: "patio & garden"
  1,876, "auto & tires" 0 ("automotive" 1,557), "video games" 404. Food's $1
  price bands hold 2,900-6,800 items; `facet.filter=brand:<name>` splits
  them (Great Value $2-3: 957). The search response's facets include
  `brand` and `category`. The bulk feeds are rate-limited harder: a 429 now
  and then.
- **New listings are priced over weeks** (Dec 15, Home Improvement feed,
  200 items each: 1 priced just past the newest priced listing, 17 at
  21.6B, 60 at 21.5B, 144 at 21.4B; Home at 21.0B: 168). Walmart's item ids
  are shared across departments: the newest real listings sit ~21.6-21.7B
  in all of them (~50M ids a week); far-out priced ids are old listings
  (Electronics: Dell laptops at 88.4B, "Not available"). 8 weeks of feeds
  is ~530 pages: Home ~225, Auto & Tires ~109, Patio & Garden ~92, Home
  Improvement ~63, the rest under 15.
- **The feeds don't say what's in stores** (no `offerType`; `/items` has it).
  Dec 17, the first 8-week nightly read added 42,116 items to tier 3 in 4
  departments (309 pages; 90 already listed): mostly Walmart.com-only items.
  The feeds also hit 429s hard: 157 of 652 calls in an hour. Dec 18, one
  page per department at ~21.35B, priced listings by `/items` offerType:
  Auto & Tires 58 of 58 online only, Home 42 of 42, Toys 17 of 27, Food 0
  of 55 (all also in stores). Since Dec 19 nightly new listings look each
  unknown candidate up (`/items`, 20 per call) and add only store items,
  for `newItemsDepartments` (since Dec 21 all but Home, Auto & Tires and
  Sports & Outdoors).
- **A search with an SQL word in it** ("update", "insert", "delete",
  `brand:RiceSelect`) gets 403 "incorrect query string" (Dec 21); such a
  search is skipped (`refusedSearch` in tierLists.js).
- **Shop pages** ("Shop All Pantry", brand shops) have items filed under them,
  so a "#" on one only stops its search (Dec 21). Their results are nearly
  all found elsewhere too (Dec 22, Food: 0-6 missing per 25).
- **Some store items can't be found by the in-store search at all** (Dec 21:
  12 of 12 sampled Home and Sports items), though `/items` answers for them;
  all 12 were "Not available" at the 4 daily stores.
- **`availableOnline: false` is mostly "sold out online", not "store
  only"** (Dec 20: 100 cards then badged "Store only": 89 `ONLINE_AND_STORE`
  with online stock "Not available", 9 `STORE_ONLY`, e.g. bakery donuts).
  Walmart.com still lists a price for them, so a Clearance list item can show
  an online price nobody can buy (Beautyrest chair, $71.01 "clearance",
  "Not available" online and at all 4 daily stores). Since Dec 20 the online
  lookup's `offerType` is saved (`store_items.online_offer_type`); an online
  deal shows only when the item is buyable online; badges: "Store only"
  (`STORE_ONLY`), "Sold out online" (sold online too, unavailable now).
- `msrp` of 9999 is a placeholder, not a list price.
- **Whole feeds, sold by Walmart (Dec 24)**: Seasonal 7,528; Video Games
  71,446; Household Essentials 77,257; Party 250,511; Food 318,394; Arts
  364,912; Patio & Garden 492,937; Toys 519,163; Office 677,497; Electronics
  735,348; Home Improvement 1.19M; Sports 1.26M; Auto 3.23M; Home 6.74M.
  Sampled listings `/items` calls sold in stores: Food 47 of 180, Household
  Essentials 57 of 120, Seasonal 13 of 60, Toys 4 of 60, Party 3 of 60, Home 2
  of 120. A quarter to half are unknown to `/items`; a daily store
  had 2 of the first 37,900 of those in stock (Dec 25), so the walk skips them. `lastDoc` takes any number, not only a real id.
  Parallel feed calls all get 429s: one at a time.
- **A store answer that repeats the online offer means "unknown", not "not
  carried"** (Dec 25): an item available online answers "Available" at every
  store (92 of 92 daily-store answers; 17 of 28 sampled unlisted store items
  repeat the online offer at all 24 stores), and 5 of 8 such items had
  walmart.com pickup at 573, with an aisle, at the same price. An answer that
  differs (price, was, stock, flags) is the store's own; one that repeats when
  other stores answer with their own price had no pickup (3 of 3).
- **Asking all 24 stores** instead of the 4 daily ones found 1 more of 28
  sampled items (Dec 25), at ~4.6x the calls.
- **Search misses real shelf items** (Dec 24): searched by name, the in-store
  search found 1 of 12 items on a daily store's shelf that our list lacked, a
  plain search 8 of 12. Hence the feed walk (feedWalk.js). Other facets split a
  crowded search too (`food_condition`, `facet_product_type`, rating; Food
  $2-3: 4,628, frozen 183). `sort=new` does nothing.
