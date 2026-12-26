# To do

## Handoff (updated Dec 25, 2026): read this first in a new session

Everything learned is in `CLAUDE.md` (data-source notes), `config/README.md`
(schedule, settings, deal-label rules) and the code.

**Dec 25, the feed walk, and no more brand searches (owner's go-ahead):**

- **The feed walk** (`feedWalk.js`, `walkDepartments`): reads the whole feeds
  of Seasonal, Household Essentials and Food once, for shelf items search
  doesn't show, in turns with the tier 3 lookups. Took or should take ~2.5 days from
  the morning of Dec 25 (Seasonal the first morning, Household Essentials ~a
  day, Food the rest). `/store-check` `walk` shows each department
  (`percentRead`, `added`, `onListNow`, `withDealNow`). In a small sample our
  list had 9 of 17 items really in stock at the daily stores.
- **What it adds (changed Dec 25, owner's OK, before its first run):** items
  sold in stores and available online right away, others when a daily store
  has them in stock. Answers repeating Walmart.com's offer count: 5 of 8
  sampled had pickup at 573. So the list may grow to ~100,000 (from 62,000),
  and each item gets ~1 lookup lap a day instead of 2: watch `tier3.listItems`,
  `databaseMb` and the pages' speed.
- **Progress, Dec 26 12:55am:** Seasonal done (404 added, 11 with a store deal
  now), Household Essentials done (5,369; 19), Food 3% (386; 9); 68,138 on the
  list. Listings Walmart.com doesn't know are skipped since Dec 26 (owner's
  OK): 2 of 37,900 were in stock. Food should finish Sunday afternoon, Dec 27.
- **`/store-check` took the site down Dec 26** (12:49am): the walk's deal count
  read every deal for every find. Fixed the same night (`walkedItems`).
- **When it's done:** report `added` and `withDealNow` per department, and ask
  the owner which of the other 8 to walk (4.3M listings: roughly 2-3 weeks for
  all; Home, Auto & Tires and Sports & Outdoors stay out). A walked department is due again after 60 days.
- **Brand searches dropped** from the rebuild: the last 28,379 of the Dec 21
  rebuild's 42,848 searches, nearly all brand searches, added 406 items in ~16
  hours (kept by `carryOver`). Expect the Dec 28 rebuild to take ~8 hours,
  until ~4pm; check it (`tier3.lastBuild`: `searches`, `foundBySearch`).

**Dec 22, the rebuild and a full code review:**

- **The rebuild finished at 8:23pm Dec 22** (started Mon 7:47am): 63,742 items,
  58,535 found by search (47,593 of last week's again), 5,207 kept from last
  week, 42,848 searches (Dec 14: 53,741 items, 47,478 by search, 6,165
  searches). Tier 3 lookups resumed after it (2,017 by 9:49pm).
- **12-item coverage test, done:** the in-store search finds none of the 12
  Home/Sports items; all 4 daily stores answer "Not available" for all 12. So
  Home, Sports & Outdoors and Auto & Tires stay out of new listings.
- **Nightly new listings Dec 22:** 72 pages, 35 lookups, 17 added, 0 dropped
  for another department (169 before the shop-page fix), 10 minutes.
- **Fixed in the review:** a request for `//` crashed the server; a new ZIP
  typed on a product page was ignored; In Store Deals filters also matched the
  online deal (28 of 184 "Clearance" cards weren't clearance in the store);
  product pages missed "Store only" / "Sold out online" on tier 3 items;
  marketplace prices got into the price history; product photos were cut off.
  The review's suggestions are under "Open options".
- **The owner's picks from them, done that evening:** a failing search goes
  behind the others and is left out after 9 tries (`runSearch` in
  storeChecker.js; `recentErrors` in `/store-check`); visitors get the kept
  deal list while a new one is built (`allDealCards`); Price drop and Lowest
  price ever on In Store Deals use the store's own prices (`storeSignals`,
  `store_latest.low_price`: the lowest seen since Dec 22, or of the last two
  prices before that); "←" on a product page keeps the list's filters; Search
  in the top bar; filters fold up on phones; dates as "Dec 22".
- **Dec 23, Markdowns and price drops compared with the other stores** (owner's
  call, after a $1.94 cookie cup topped In Store Deals as "Dropped 80%"): a
  price most other stores already charge is no Markdown and no drop, unless
  they dropped to it too or charge more (`judged` in `refreshMarkdowns`,
  `store_latest.price_since`). Replaces the Nov 4 rule in one case: three
  stores at $5 and one at $10 were three Markdowns, now none. The reference
  is still the highest valid store price.

**Dec 21 check-in (8:15pm), the first rebuild with the Dec 16 search redesign:**

- **The rebuild got stuck** at 14,288 searches: Walmart answers a search with
  an SQL word in it ("update", "insert", "delete", brand:RiceSelect) with 403
  "incorrect query string", and only 400s were skipped, so it retried the
  RiceSelect brand search every minute for hours and no tier 3 lookups ran
  Dec 21. Fixed that evening (`refusedSearch` in tierLists.js). It had found
  58,117 items (Dec 14: 47,478 by search) with 12,954 searches still queued,
  so it continues Dec 22 morning after the checks and new listings; tier 3
  lookups wait for it. The redesign costs ~4x the searches (~27,000 vs
  6,165) for ~25% more found so far: see where with
  `/api/walmart/debug/tier3?queue=1` (first pages by price band, brand,
  sort; later pages; departments) and consider trimming brand/sorted passes.
- **Shop pages dropped items, fixed Dec 21:** a "#" in categories.txt also
  dropped every item Walmart files under that category, and all 108 "#" lines
  are shop pages that start out left out, so items filed under e.g. Food's
  "Shop All Candy", "Shop All Pantry", "Shop All Frozen" were never listed
  (Sarah's Bakeshop melting wafers 21784669773, sold in stores). Now a "#" on
  a shop page only stops its search (`leftOutItemCategories`: "#" lines that
  aren't shop pages; none today).
- **Nightly new listings Dec 21:** 11 departments, 75 pages, 20 lookups, 0
  added, 3,217 not sold in stores (mostly known from Dec 20's 224 lookups),
  1,729 already listed, 8,686 unpriced, 10 minutes. 0 added is plausible:
  the frontier didn't move, and Walmart.com knew 1 of the 20 newest Food
  listings (unknown ones are retried after a week). Watch Dec 22 (shop-page
  items now pass).
- **Badges:** donuts 125556288 shows "Store only" (soldOnline false). Near
  64081: 3,186 cards, 100 "Store only", 590 "Sold out online", none both,
  no online line on either.
- **Health:** checks done 7:47am (8 stores), 0 rate-limited, 53,363 on the
  list, refused per store 573: 156, 4590: 122 (none at 96), DB 305 MB / 153
  free.

State on Dec 14:

- **Daily cycle:** on time (Dec 14: lists done 4:39am, checks 7:35am), no
  errors, nothing rate-limited (~1,800 Walmart calls an hour); the day runs
  until 11:55pm (`schedule.endAt`, since Dec 2). Tier 3 lookups: 22,381 on
  Dec 9 (a full day), the whole list about three times a day.
- **Tier 3 rebuilds** (Mondays, ~3.5 h from ~7:35am):

  | Build | Items | Found by search | Kept from last week | Searches |
  | --- | --- | --- | --- | --- |
  | Nov 23 | 50,237 | | 6,614 | |
  | Nov 30 | 46,247 | | 6,984 | |
  | Dec 7 | 52,518 | ~45,858 | 6,660 (seen on a shelf only) | ~5,300 |
  | Dec 14 | 53,741 | 47,478 (39,683 of last week's again) | 6,263 (all the rest) | 6,165 |

  Dec 14 was the first with the Dec 10 changes: a page of items set aside
  for the first time no longer ends a search (`newlySetAside` in
  `TierStore.runJob`: ~+850 searches and +3 min for ~1,600 more found,
  though search results also vary week to week; kept), and the
  rebuild keeps all of last week's list except online-only and excluded
  items (`TierStore.carryOver`). The list then shrinks as daily lookups
  drop items none of the daily stores answers for (53,741 at 11:03am ->
  51,376 at 8:15pm); watch it settle over the week.
- **Refused ids** (`item_refusals`, `/store-check` `refusedIds`): 8,433
  online (mostly Nov 21-24); per store 275 on Dec 14, nearly all at 573
  (142) and 4590 (122), mostly Hallmark cards those stores don't carry.
  "Not found" with a storeId is per store (fixed Dec 7, see `CLAUDE.md`).
- **Changed Dec 16 (owner's go-ahead), first effects Dec 17 / Dec 21:**
  - Nightly new listings found nothing since Nov 23 (47, 1, 0, 0): Walmart
    prices new listings over weeks and the old cursor skipped past unpriced
    ones. Dec 16: each night re-reads the last `newItemsWeeks` (8) weeks.
    **Turned off Dec 17:** the first run added 42,116 items in 4 of 14
    departments (309 pages, 90 already listed): the feeds are mostly
    Walmart.com-only items and don't say which (no `offerType`), and 157 of
    652 calls an hour were 429s. The run was stopped and its additions no
    store has a price for withdrawn (`newItems.withdrawn`). **Back on Dec 19
    for 11 departments (Food and Toys Dec 19, the rest Dec 20/21;
    `newItemsDepartments`; Home, Auto & Tires and Sports & Outdoors left out:
    125-340 pages a night each for almost no store items), checking each unknown
    candidate with `/items` (offerType) before adding it: a Dec 18 sample had
    Food's recent listings all sold in stores, Home's and Auto's all online
    only. First run Dec 19: 26 pages, 111 lookups, 765 added, 1,230 online
    only, 5 minutes. Watch `newItems`: `added`, `notInStores`, `lookups`,
    and how long it takes. Decide on the other departments after the Dec 21
    rebuild.
  - The rebuild's searches: departments within their category, split into
    subcategories past 1,000 results, then price bands, then brands; later
    pages only end a search when they find nothing new. Expect many more
    searches (maybe 5-9 h, continues the next day if needed) and a bigger
    list on Dec 21; compare `tier3.lastBuild` with Dec 14 (53,741 items,
    47,478 found by search, 6,165 searches, 3.5 h). Items the build kept
    from last week are marked: `/api/walmart/debug/tier3?kept=1&n=40`.
  - `config/categories.txt` replaced the `departments` list: Walmart's tree,
    "#" leaves a category out (see config/README.md). Gift wrap & greeting
    cards (Hallmark) are now searched by category too (an old "gift"
    pattern skipped them).
  - Harrisonville (store 96) added as a 4th daily store (Dec 16): full checks
    and tier 3 lookups there every day, so each tier 3 slice is now 4
    lookups (the list cycles ~25% slower) and the morning checks cover 8
    stores (were 7). Walmart has no store in Pleasant Hill (64080).
  - Watch the database (305 MB, 177 free on Dec 14): a bigger tier 3 list
    means more store prices (prune keeps 14 days, 7 above 700 MB).
- **Online deals you can't buy, fixed Dec 20:** an online deal line now needs
  Walmart.com to sell the item online now; "Store only" only for Walmart's
  `STORE_ONLY` items, "Sold out online" for the rest (89 of 100 sampled).
  Types fill in with the daily online lookups (Dec 21 on); until then an
  unknown type with no online availability shows "Sold out online".
- **Unconfirmed store answers:** store answers identical to the same day's
  online lookup are saved `confirmed = 0` ("not confirmed in store"); "Check
  store" on one such row asks SerpApi about pickup (150 a month). A store
  answer for an item the day's online lookup didn't find counts as confirmed.
- Tools: `scripts/perf.mjs` (time queries at production size) and
  `scripts/boot-test.sh [commit]` (boot on an older commit's database).
- **Scheduled check-ins** in a fresh session can't push unless the repo is
  attached to the scheduled task (Nov 23's report was lost that way); the
  Dec 7 and Dec 14 ones woke the Dec 1 session instead.
- **Not doing for now (owner, Dec 1):** a token on the `/debug/*` routes
  (`/debug/serp/:id` spends SerpApi searches and is public).

## Waiting on the owner

- Walmart affiliate approval on Impact, then set `WALMART_PUBLISHER_ID` in
  Render to turn on the tracking links and the disclosure.

## Open options (not started)

From the Dec 22 review, not picked (the owner chose the others):

- **Rebuild and tier 3 lookups take turns**, so a long rebuild doesn't pause
  the lookups for days (store prices expire after 14).
- **Unconfirmed store deals**: 945 of 2,408 near 64081; a "confirmed only"
  filter, or rank them lower.

Earlier:

- **ZIP as a store limiter** in the top bar (deal pages limited to stores near
  it), noted Nov 5 as "at some point".
- **Store stock counts**: neither Walmart's API nor SerpApi gives them
  (SerpApi's `max_quantity` is the order limit); SerpApi gives the aisle with
  pickup, now shown. Counts need another source (e.g. Walmart Data Ventures, paid).
