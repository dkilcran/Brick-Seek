# To do

## Handoff (updated Dec 16, 2026): read this first in a new session

Everything learned is in `CLAUDE.md` (data-source notes), `config/README.md`
(schedule, settings, deal-label rules) and the code. State on Dec 14:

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

- **ZIP as a store limiter** in the top bar (deal pages limited to stores near
  it), noted Nov 5 as "at some point".
- **Store stock counts**: neither Walmart's API nor SerpApi gives them
  (SerpApi's `max_quantity` is the order limit); SerpApi gives the aisle with
  pickup, now shown. Counts need another source (e.g. Walmart Data Ventures, paid).
