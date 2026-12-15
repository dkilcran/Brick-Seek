# To do

## Handoff (updated Dec 14, 2026): read this first in a new session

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
- **Nightly new listings find nothing:** added 47 (Nov 17), 1 (Nov 23), 0
  (Dec 7: 1,169 items seen), 0 (Dec 14: 1,447 seen), one page per
  department each night. Look at what each department's feed returns after
  its `newItems:from:*` cursor.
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
