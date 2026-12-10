# To do

## Handoff (Dec 1, 2026, updated Dec 7): read this first in a new session

Everything learned is in `CLAUDE.md` (data-source notes), `config/README.md`
(schedule, settings, deal-label rules) and the code. State on Dec 1:

- **Daily cycle:** on time (Nov 23: checks done 7:20am, day done 8pm; from
  Dec 2 the day runs until 11:55pm, `schedule.endAt`), no
  errors, nothing rate-limited. Tier 3 rebuilds finish in one morning:
  Nov 23 50,237 items (6,614 carried over), Nov 30 46,247 (6,984); 44,778
  listed on Dec 1 (refused ids had dropped some, see below).
- **Refused ids, fixed Dec 1:** until then one refused list served both
  lookups, and nearly all refusals came from the online lookup that runs
  before each store lookup ("Results not found" online). So items Walmart.com
  no longer knows but stores still carry were skipped at every store, and
  dropped from tier 3 (~8,400 ids). Now online and store refusals are kept
  apart (`refused_date` / `store_refused_date`); the 8,428 saved Nov 21-Dec 1
  count as online only, so store lookups try them again (expect a burst of
  store refusals being learned). Next Monday's rebuild restores dropped
  tier 3 items Walmart's search still lists. Watch `/store-check`:
  `refusedIds.store` and `walmartLastHour.refusedIdsSkipped`.
- **Store "not found" is per store, fixed Dec 7:** Walmart leaves items a
  store doesn't carry out of that store's answer, and a single one is "not
  found" there only. Until Dec 7 an item one daily store lacked was dropped
  from tier 3 (~5,400 on Dec 7 alone: 52,518 built, 47,117 listed by 8pm),
  and a store refusal was skipped at every store. Now refusals are kept per
  store (`item_refusals`), and tier 3 drops an item only when none of the
  daily stores answers for it. The Dec 14 rebuild restores the dropped items.
- **Nightly new listings may be finding nothing:** added 47 (Nov 17), 1
  (Nov 23), 0 (Dec 7: 1,169 items seen, one page per department). Look at
  what each department's feed returns after its `newItems:from:*` cursor.
- **Unconfirmed store answers:** store answers identical to the same day's
  online lookup are saved `confirmed = 0` ("not confirmed in store"); "Check
  store" on one such row asks SerpApi about pickup (150 a month). Since Dec 1,
  a store answer for an item the day's online lookup didn't find counts as
  confirmed.
- **Tier 3 search cutoff, changed Dec 10 (owner's go-ahead):** a page of
  items set aside for the first time (other department, excluded) no longer
  ends a search; a page of items already listed or set aside earlier in the
  build still does. Compare the Dec 14 rebuild with Dec 7 (52,518 items:
  ~45,858 found by search + 6,660 kept; started ~7:35am, finished 10:59am;
  search count not recorded then): `tier3.lastBuild.searches`, `startedAt`
  to `finishedAt`, `foundBySearch`. Revert the `newlySetAside` condition in
  `TierStore.runJob` if it costs too much.
- **Rebuild keeps last week's list, changed Dec 10 (owner's go-ahead):**
  before, only last week's items seen on a shelf were kept (6,660 on Dec 7);
  now all are, except online-only and excluded items (`TierStore.carryOver`),
  since the daily lookups (the whole list ~3 times a day since the 11:55pm
  end) drop items no daily store has. Expect the Dec 14 list to be larger
  than 52,518; `refound` shows how many of last week's items search found
  again. Watch the list size over the following week: it should settle as
  lookups drop items the daily stores don't carry.
- Tools: `scripts/perf.mjs` (time queries at production size) and
  `scripts/boot-test.sh [commit]` (boot on an older commit's database).
- **Scheduled check-ins** in a fresh session can't push unless the repo is
  attached to the scheduled task (Nov 23's report was lost that way); the
  Dec 7 one wakes the Dec 1 session instead.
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
