# Store scan settings

`store-scan.json` controls how the site finds markdowns at your nearby
Walmarts, and `categories.txt` which of Walmart's departments and categories
it covers. Edit them on GitHub (open the file, click the pencil, commit); the
site redeploys and picks up the change. Check the result at
`/api/walmart/scan-config` on the live site, and daily progress at
`/api/walmart/store-check` (a mistake in the settings stops the store checks
and shows there as `settingsErrors`).

## Departments and categories (`categories.txt`)

Walmart's category tree, two levels deep (department, then category), one per
line with Walmart's id in brackets:

```
Home [4044]
  Appliances [4044_90548]
  # Bedding [4044_539103]
# Books [3920]
```

A `#` in front of a name leaves that department or category, and everything
under it, out: of the searches, the nightly new listings and the store checks
(deal pages filter whole departments). Remove the `#` to put it back. Lines
under a left-out line are left out too, even without their own `#`. The ids
say what's under what (`4044_90548` is under `4044`), so a `#` at the start
of the line works as well as one before the name. Categories deeper than the
file follow the one above them, except that shop pages ("Shop by Brand",
"Featured Shops", deals, gift guides, "@ Manual Shelves") are skipped there.
Shop pages in the file start out with a `#`; remove it to search one. A `#`
on a shop page only stops its search: Walmart files some items under one
(e.g. Food's "Shop All Candy", "Shop All Pantry"), and those items are kept.

`node scripts/categories.mjs` refreshes the file from Walmart's current tree
and keeps your choices (`node scripts/categories.mjs 3` adds a third level,
~21,000 lines). New categories start out included under an included parent;
new departments start out left out.

Everything runs on Walmart's free affiliate API: its search and deal feeds
build the item lists, and its item lookup with a store number returns that
store's price, stock, Clearance flag and was-price.

## Daily schedule (Chicago time)

Every step is one free call to Walmart (a search page, a feed page, or a
20-item lookup), paced by Walmart's rate limit (~28 calls a minute).

1. `schedule.productListAt` (04:00): build the **tier 1** (Clearance) and
   **tier 2** (Rollback, Reduced Price) lists with Walmart's search, for every
   department, limited by `baseFilters` (sold by Walmart, carried in stores),
   then Walmart's Clearance, Rollback and Reduced Price feeds (`dealFeeds`).
   Their items are the online deals on All Deals.
2. `schedule.storeChecksAt` (05:00), in order:
   1. tier 1 items at the full-check stores (`dailyStores` + rotating stores)
   2. tier 2 items at the full-check stores
   3. other items with a deal at some store (e.g. found through tier 3) at
      the full-check stores
   4. tier 1 + store-level deals (Walmart's Clearance flag at a store, or a
      **Markdown**, see below) at all other stores
   5. Walmart.com's own price and was-price for every deal item
3. With `nightlyNewItems`: the recent Walmart listings of `newItemsDepartments`
   (each one's feed, sold by Walmart, in item-number order) join the tier 3
   list once Walmart has priced them and a Walmart.com lookup says they're
   sold in stores. Walmart numbers new listings above older ones but
   prices them over weeks (Dec 15: 1 of the newest 200 priced in Home
   Improvement, 144 of 200 a few weeks older), so each night re-reads the
   last `newItemsWeeks` weeks of listings (8 weeks of the 11 departments: ~72
   feed pages, ~10 minutes). `/store-check` shows the window (`newItems.from` to
   `frontier`, the newest listing the night before).
4. On `schedule.tier3RebuildDay` (Monday): rebuild the **tier 3** list
   (everything sold by Walmart in stores in your departments). Each
   department is searched with its words (`departmentQueries`, or its name:
   "food" finds 26,500 in-store Food items), limited to its category; a
   search with more than 1,000 results is split into the category's
   subcategories (all levels of Walmart's tree, less left-out ones), then
   price bands. With `tier3Subcategories`, each subcategory is also searched
   by its own name. A later page that finds nothing new ends its search:
   every item on it is already listed, or was set aside earlier in the build
   (another department, a left-out category, excluded from Walmart's API).
   (Walmart's store-brand feeds were tried and
   removed: mostly old listings Walmart no longer knows.) Last week's list
   is kept and the finds are added (search can't list everything), except
   items sold online only or excluded from Walmart's API; items none of the
   `dailyStores` has leave the list during the week. If it isn't done by
   `endAt` it continues the next day, and tier 3 store lookups wait until
   it's done. `/store-check` shows each build's
   searches, start and finish, and how many items the searches found
   (`foundBySearch`, incl. the nightly new listings), how many of last
   week's they found again (`refound`) and how many were kept from last week
   (`carriedOver`) in `tier3.lastBuild` (`tier3.rebuilding` while one runs).
5. Until `schedule.endAt` (23:55): the next tier 3 items at the `dailyStores`,
   continuing where the previous day stopped, so the whole list keeps cycling.
   With `walkDepartments`, every other call goes to the **feed walk** until
   it's done: it reads a department's whole Walmart feed (sold by Walmart) in
   item-number order, looks up priced listings that aren't on the tier 3 list
   on Walmart.com, and adds the ones sold in stores and available online. Ones
   out of stock online join when one of the `dailyStores` has them in stock;
   ones Walmart.com doesn't know are skipped (2 of 37,900 were in stock). A store often just repeats Walmart.com's
   offer, whether it has the item at the same price or not at all (5 of 8 such
   items had pickup at store 573), so some of what's added isn't at your
   stores; a store that marks one down answers with its own price. Search can't
   show all of these (Dec 24: the in-store search found 1 of 12 by name).
   Progress is saved after every call and shown under `walk` in `/store-check`;
   it waits while a rebuild runs. A department is walked again 60 days after it
   was finished.

Steps 1-2 always finish, even past `endAt`. Walmart's search returns at most
1,000 results, so big searches are split (tier 3: into subcategories first),
then into price bands ($1 minimum); a crowded $1 band is read sorted both ways,
which reaches 2,000 of its items. (Until Dec 25 such a band was also searched
brand by brand: the Dec 21 rebuild spent its last ~28,000 searches, ~16 hours,
nearly all on those and found 406 items.) Subcategories, overlapping searches
and the feed walk cover most of the rest.

## Settings

| Setting | Meaning |
| --- | --- |
| `zips` | ZIP codes the stores were chosen for (informational). |
| `schedule` | `productListAt`, `storeChecksAt`, `endAt` ("HH:MM", Chicago time) and `tier3RebuildDay` (a weekday). |
| `stores` | Walmart stores to track. `label` is the name shown on deal cards. Find store numbers at `/api/walmart/stores?zip=XXXXX&limit=50`. |
| `dailyStores` | Full checks every day, and tier 3 slices (home and work stores). |
| `rotatingStoresPerDay` | How many of the other stores also get the full checks each day, taking turns. |
| `departmentQueries` | Search words per department (Walmart's search needs text). Departments not listed use their own name, which works for most ("food": 26,535 in-store items in Food; "seasonal": 36,265) but not all ("auto & tires": 0, so Auto & Tires uses "automotive", "auto", ...). The departments themselves are in `categories.txt`. |
| `baseFilters` | Filters on every search: `retailer_type:Walmart` (sold by Walmart), `fulfillment_method:In-store` (carried in stores). |
| `tiers` | The deal filters for tier 1 (`"1"`) and tier 2 (`"2"`); each filter is its own search pass. |
| `tier3Subcategories` | `true` (default): the weekly Tier 3 rebuild also searches every Walmart category of your departments by its own name, limited to that category (in stores, sold by Walmart), as a second way in next to the department words. `false` turns it off. |
| `nightlyNewItems` | `true`: each night after the store checks, add the recent Walmart listings of `newItemsDepartments` to Tier 3 once priced and sold in stores. The feeds don't say which items are in stores, so each listing not known yet is looked up on Walmart.com first (20 per lookup) and only store items join; online-only answers are remembered. (Dec 17, without that check, the first 8-week read added 43,499 mostly online-only items.) Turning it off during a run stops the run and withdraws its additions no store has a price for. |
| `newItemsDepartments` | The departments whose new listings are read (default: all). Since Dec 20 every department except Home, Auto & Tires and Sports & Outdoors: each of those would cost 125-340 feed pages a night for almost no store items (Dec 20 sample of priced recent listings sold in stores: Home 0 of 46, Auto 0 of 50, Sports 1 of 31; ~3,100-8,600 new listings a week each, mostly shipped by suppliers). The others cost 1-19 pages a night (~70 together); store items a week: Food ~78 (39 of 40 sold in stores), Toys ~70, Home Improvement ~25, Household Essentials ~18, Office ~15, Patio & Garden ~15, Party ~14, Electronics ~8, Arts ~7. |
| `newItemsWeeks` | How many weeks of recent listings the nightly new listings re-read (1-26, default 8). More weeks catch more items Walmart priced late, at ~9 feed pages (~1 minute) a week. |
| `walkDepartments` | The departments whose whole feed is read once by the feed walk (step 5), in this order; `[]` or left out turns it off. Listings sold by Walmart (Dec 24): Seasonal 7,500, Video Games 71,000, Household Essentials 77,000, Party 251,000, Food 318,000, Arts 365,000, Patio & Garden 493,000, Toys 519,000, Office 677,000, Electronics 735,000, Home Improvement 1.2M, Sports 1.3M, Auto 3.2M, Home 6.7M. The first three (403,000) took or should take: Seasonal 1 hour, Household Essentials 14 hours, Food ~22 hours of the tier 3 phase. Taking a department out pauses its walk; what it found stays. |
| `dealFeeds` | `true` (default): after the morning search, also read Walmart's Clearance, Rollback and Reduced Price feeds (sold by Walmart only) into the lists. `false` turns them off. |
| `markdownPercent` | A store price at least this many percent below the item's highest valid store price (current, sold by Walmart, at any store, or that store's own earlier price) is labeled **Markdown**. Default 10. |
| `restartChecks` | Change this to any new value to restart today's cycle right away. |

## Deal labels

Each store price gets at most one label, in this order:

1. **Clearance**: Walmart's Clearance flag at that store.
2. **Rollback**: Walmart's Rollback flag at that store, with a was-price there.
3. **Rollback** / **Reduced Price**: on today's Walmart Rollback or Reduced
   Price list (tier 2), with a was-price at that store.
4. **Markdown** (ours): at least `markdownPercent` below the item's highest
   valid store price: the highest current Walmart-sold price at any store, or
   that store's own earlier price if higher. A store price above the item's
   list price (Walmart's MSRP, or the highest was-price at any store) isn't
   valid, and Walmart's own online price caps the reference.

A price that most other stores already charge (or less) isn't a Markdown, and a
drop to it doesn't count as a price drop. Stores that dropped to it in the last
14 days too, or charge more, speak for the deal; stores first checked after the
drop don't count. Walmart's own offers (1-3) stay deals and only lose the drop.

A store price above Walmart's own online price gets no label: it's cheaper
online. Walmart's online price comes from the daily searches (Walmart-sold
items only) and, for deal items the searches missed, a daily online lookup
that only keeps prices where Walmart is the online seller.

A was-price alone is not a deal (Walmart shows "was" prices on items with no
offer); the page shows it as information only. Walmart's offers are measured
against its was-price (or the highest store price when there's none);
Markdowns against the highest valid store price.

A search that keeps failing is tried 3 times, then again after the rest of its
queue; after 9 failures it's left out of that list if Walmart still answers a
plain search (if not, Walmart or the network is down, and it stays queued).

Progress: `/api/walmart/store-check`. `lastError` clears once a step works
again; `recentErrors` keeps the last 10, with how often each came up.
