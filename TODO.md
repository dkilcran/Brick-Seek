# To do

## Handoff (Dec 1, 2026): read this first in a new session

Everything learned is in `CLAUDE.md` (data-source notes), `config/README.md`
(schedule, settings, deal-label rules) and the code. State on Dec 1:

- **Daily cycle:** on time (Nov 23: checks done 7:20am, day done 8pm), no
  errors, nothing rate-limited. Tier 3 rebuild on Nov 23 finished in one
  morning: 50,237 items (6,614 carried over); 44,778 listed on Dec 1.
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
- **Nightly new listings:** Nov 23 added only 1 of 1,256 (they ran before the
  rebuild finished, so most were listed already). Confirm `newItems.added`
  stays above 0 most nights.
- **Unconfirmed store answers:** store answers identical to the same day's
  online lookup are saved `confirmed = 0` ("not confirmed in store"); "Check
  store" on one such row asks SerpApi about pickup (150 a month).
- Tools: `scripts/perf.mjs` (time queries at production size) and
  `scripts/boot-test.sh [commit]` (boot on an older commit's database).
- **Scheduled check-ins** in a fresh session can't push unless the repo is
  attached to the scheduled task (Nov 23's report was lost that way); create
  them from a session that has the repo, or on claude.ai with the repo as a source.

## Waiting on the owner

- Walmart affiliate approval on Impact, then set `WALMART_PUBLISHER_ID` in
  Render to turn on the tracking links and the disclosure.

## Open options (not started)

- **ZIP as a store limiter** in the top bar (deal pages limited to stores near
  it), noted Nov 5 as "at some point".
- **Store stock counts**: neither Walmart's API nor SerpApi gives them
  (SerpApi's `max_quantity` is the order limit); SerpApi gives the aisle with
  pickup, now shown. Counts need another source (e.g. Walmart Data Ventures, paid).
