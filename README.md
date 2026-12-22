# Industrious association cleanup middleware (Option B v3)

A Node.js service that fills in missing associations between Epicor-sourced records in HubSpot, on a schedule. It also compares deal amounts with their quotes, lists orphan lines and tasks and the backlog of quotes with no deal, and checks confidence values; the three of those that write to HubSpot do so only once each is switched on. It implements Items B1, B2 and B3 of "Industrious - Epicor HubSpot Association Cleanup - Option B v3", with the decisions Zach made on 2026-11-12 (staging database, quote number matching, Resend, admin page) 2026-11-13 (second deal by quote number) 2026-11-24 (Epicor Quote to Epicor Contact, add-only; see "Item B2") 2026-12-02 (three changes from the client review: Epicor Tasks with a Key1 below 6000 are not evaluated, the quote number is listed with the quotes the deal ID rule could not match, and the quote number is written onto a quote's deal; see "Changes from the client review of 2026-12-02") 2026-12-14 (every record that is not linked gets one reason, a bucket, an owner and an action; see "Link Health reasons") and 2026-12-15 (orphan lines and tasks are archived, parts deals are created for the backlog of quotes with no deal, line and quote confidence are compared with the deal's, and the deal amount follows the quote amount, closed deals included, which replaces the deal amount rule of 2026-11-13; each of these has its own mode and ships as report-only; see "The checks and write rules of 2026-12-15").

**It works only in HubSpot.** Jitterbit keeps upserting Epicor data into HubSpot exactly as it does today; this service reads what has landed in HubSpot and fixes the links there. It has no Epicor connection, no Jitterbit connection, and no setting for either. The outside systems it talks to are the HubSpot API, its own Postgres database and, for failure alerts, Resend (email) and a Slack webhook.

**It is a dry run until told otherwise.** Every command only reads from HubSpot and reports what it would do, unless `--apply` is given or `DRY_RUN=false` is set.

**Three kinds of write have a second switch.** Archiving orphan lines and tasks, creating parts deals and setting deal amounts each have a mode of their own: `off`, `report` or `apply`. Each ships as `report`. With `DRY_RUN=false` the service still archives nothing, creates no deal and changes no deal amount until the mode of that rule is set to `apply` (see "Switching a rule on"). Orphans are flagged instead of archived since 2026-12-16; the flag follows `DRY_RUN` and has no mode.

## How it works

Each run has seven steps.

1. **Ingest.** The records of every object the rules use are copied from HubSpot into the staging database (Postgres): everything the first time and once every `FULL_REFRESH_HOURS` (24 by default), otherwise the records created or modified since the previous run.
2. **Match and associate.** For each rule below, in this order, the staging database matches records on the Epicor IDs they already carry (rule 7 has its own match, described under "Item B2"). For every match that is not associated in HubSpot, the association is created. Existing associations are never changed or removed, so running twice changes nothing the second time.
3. **Orphan lines and tasks.** A line or task whose quote number is on no Epicor Quote, and that has no Epicor Quote associated, is an orphan. A line qualifies when its Quoted flag is false or blank; a task when its Key1 is a number at or above 6000. A qualifying orphan that is older than the grace period (24 hours) is flagged: a live run sets the checkbox "Waiting for quote header" on it and clears it when the record is linked to its quote. A flagged record counts as expected in Link Health. Orphans are no longer archived (Zach's decision of 2026-12-16); the records that were archived that day and did not come back from Jitterbit are created again, flagged.
4. **Parts deals for the backlog.** A quote that has no deal, that is flagged as a parts inquiry and that was created in HubSpot before 2025-09-01 can get a parts deal like the one the portal's workflow creates, created closed: Closed Won when the quote carries a won reason, Closed Lost otherwise. Quotes created since then are never given a deal by the service; they are the workflow's. Every deal the service creates is marked "Created by cleanup service". The step creates nothing, in any mode, until two workflows of the portal leave marked deals out, because through them a created deal would reach Epicor; every run checks that, read-only. It lists the quotes and the stage each deal would go into.
5. **Confidence check.** The confidence on a line and on a quote is compared with the confidence on the deal. Monitoring only: nothing is written in any mode. Only the exceptions are listed, a blank value (a gap) apart from a different one (a mismatch).
6. **Deal amounts (Item B3).** The Epicor Quote amount is the source of truth for the amount of the quote's deal. Every deal that has a quote is compared with it, open or closed; where the two differ the deal amount is set to the quote amount, in mode `apply` only. A deal with more than one quote, a deal whose quote is on more than one deal, and a deal whose quote amount is 0 are held with a reason and never changed. Amount is the only deal field written. As shipped the step changes nothing and lists the deals that differ.
7. **Deal quote numbers.** For every deal that is associated with an Epicor Quote, whether this run made the association or it was there already, the quote's `quote_number` is written into the deal's `quote_num`, but only when the deal has exactly one Epicor Quote and `quote_num` is blank. A value that is already there is never overwritten. A deal with more than one quote and no number, or with a different number, is held for review with the reason. See "Changes from the client review of 2026-12-02".

| Order | Item | Association | Matched on | Type ID |
| --- | --- | --- | --- | --- |
| 1 | B1 | Quote line -> quote header | line `quote_number` = quote `quote_number` | 98 |
| 2 | B1 | Task -> quote header | task `quote_id` = quote `quote_number`. Tasks whose `key1` is a number below 6000 are skipped, not evaluated. A task with no quote number that HubSpot already has on the quote whose number equals its `key1` counts as linked | 123 |
| 3 | B1 | Quote header -> deal | quote `hubspot_deal_id` = deal record ID | 99 |
| 4 | B1 | Quote header -> deal, by quote number | quote `quote_number` = deal `quote_num` (typed by hand on the deal) | 99 |
| 5 | B1 | Quote header -> company | quote `customer_uid` = company `customer_uid` | 95 |
| 6 | B1 | IC code -> company | IC code `customer_uid` = company `epicor_customer_id` | 93 |
| 7 | B2 | Quote header -> Epicor Contact | quote `shipping_customer_id` + `ship_to` + `person_contact_number` = Epicor Contact `custnum` + `ship_to_number` + `contact_number`, with the rules under "Item B2" | 148 |
| 8 | B1 | Task -> company | task `customer_id` = company `customer_uid` (Epicor's customer ID). A task that is on another company is held, not added to | 121 |
| 9 | B1 | Epicor Contact -> company | Epicor Contact `custnum` = company `epicor_customer_number` (Epicor's customer number). A contact that is on another company, or whose number is on two companies, is held | 143 |

Rules 1 to 3, 5 and 6 use the same keys and association types as the portal's existing association workflows, read from the portal on 2026-11-12. Rule 8 uses the key of the workflow "Associate Epicor Task to Company" and rule 9 the key of the switched-off workflow for Epicor Contacts, both read on 2026-12-16; see "Company links for Epicor Tasks and Epicor Contacts".

Every run matches all records in staging, not only the new ones. A line that arrived before its quote is linked on the first run after the quote arrives; a deal that gets its quote number typed in later is linked on the next run.

### Records held for review

Four kinds of case are not clear-cut. The service does not act on them; it lists them for a person to decide.

- **A quote number typed on more than one deal.** The quote is not linked to any of them (rule 4, `onMultipleTargets: "skip"`), whether or not it already has a deal.
- **A quote whose contact number fits more than one Epicor Contact** (rule 7): the number exists both at customer level and on the quote's ship-to and the quote is dated before the cutover date or has no usable date, or two Epicor Contact records carry the same customer, ship-to and contact number. See "Item B2".
- **A deal whose quote number the service will not write** (step 7): the deal has more than one Epicor Quote and no quote number, the deal already carries a number that is not the number of any of its quotes, or the quote number is not a number. Nothing is written on such a deal. These are listed on their own page under Review ("Deal quote numbers") and in the run's `-deal-quote-numbers.csv`.
- **A deal whose amount the service will not set** (step 6): the deal has more than one Epicor Quote, or its quote is on more than one deal, so there is no one amount to take; or its quote amount is 0, and a deal amount is never set to 0. The deal is left as it is and listed with the reason on the Review page under "Deal amounts that differ from the quote". See "Deal amounts (Item B3)".

All three are in the bucket "Needs decision" of Link Health (see "Link Health reasons"). The count is in the "Held for review" section of every report, the record IDs are in the report's unresolved CSV and its gaps CSV, and after a live run they are in the `review_items` table and listed on the admin page under Review, each with its reason, its owner, what to do, and a link that opens the record in HubSpot. When the duplicate quote number is cleared on one deal in HubSpot, the next run links the quote and drops it from the list.

One case that used to be held no longer is: a quote that is already associated with every deal its quote number is typed on. There is nothing left to choose, so it counts as linked. This matters now that step 7 writes quote numbers: a quote with two deals, each of which has only that quote, gets its number on both.

### Records that are already associated to something else

The service only ever adds. When a record already has a different parent than the one its ID points to, the matching one is added next to it and the existing association is kept (`ifAssociatedElsewhere: "add"` on every rule). Each report says how many records this applied to. Two cases matter in this portal:

- **A quote that already has a deal, and whose quote number is typed on a different deal,** gets that second deal as well (rule 4). The deal amount rule holds such a quote's deals and changes neither: see "Deal amounts (Item B3)".
- **A quote on a different company than its customer ID points to** gets the matching company as well (rule 5).

Setting `ifAssociatedElsewhere: "skip"` on a rule holds such records for review instead.

## The staging database

Postgres, on Railway next to the service. It replaces the state file of the earlier build. Tables are created by the SQL files in `migrations/`.

| Table | Holds |
| --- | --- |
| `staging_records` | A copy of each record the rules use: object, HubSpot ID, the mapped properties (including the Epicor IDs), when it was last copied |
| `staging_associations` | The associations as last read from HubSpot |
| `ingest_cursors` | Per object: where the next ingest starts, when everything was last copied, which properties that full copy read, and which properties name a record for people |
| `runs` | One row per run: mode, dry run or live, status, counts, the report text |
| `association_actions` | Every association a run created (or, in a dry run, would create) |
| `review_items` | Records that are not linked and why, one row per record and line: the status (no match, blank ID, held for review, failed, `pending`, `skipped`), the Link Health reason code (`reason`) and the values its action sentence is filled in with (`vars`). For rule 7 also the values the match used and the candidate Epicor Contacts (`context`). The lists of the checks and write rules are kept here too, under the rule IDs `parts_deal`, `quote_confidence`, `line_confidence` and `deal_amount` |
| `merged_lookups` | Deal IDs on quotes that were read from HubSpot by ID and not found (deleted, or never a deal), so they are read again once a day and not at every run |
| `record_archives` | Every orphan line or task a live run archived: the record ID, its `line_item_id` or `task_id`, its quote number, why, every value the service had read of the record, when HubSpot created it, when it was archived, the run; and what became of it (`outcome`: `returned` when Jitterbit sent it again, `restored` when the service created it again, `superseded` when a newer archive of the same key stands for it; with the ID of the record now, and the values a restored record was created with). Never pruned with the run history |
| `record_flag_changes` | Every time a live run set or cleared the flag "Waiting for quote header": the record, its `line_item_id` or `task_id`, its quote number, the value written, why, when, the run. Never pruned with the run history |
| `parts_deals_created` | Every deal a live run created for a quote with no deal: the deal ID, the quote, how the quote was classed, and every property and association the deal was created with. Never pruned |
| `deal_amount_changes` | Every deal amount a live run changed: the deal, the quote, the amount before and after, whether the deal was closed, when, the run. `amount_before` is the value to put back. Never pruned |
| `deal_amount_baselines` | No longer used since 2026-12-15 (the deal amount rule of 2026-11-13). Kept for its history |
| `deal_amount_holds` | No longer used since 2026-12-15: the deal amount rule no longer holds changes for release. Kept for its history; holds that were open then are closed as `superseded` |
| `deal_quote_number_writes` | Every quote number the service wrote onto a deal: run, deal, quote, the property and the value written, when. The list to undo from; never pruned with the run history |
| `contact_cleanup_removals` | Item B2 cleanup (switched off): every association removed, for restore |
| `alert_settings`, `alert_state` | Alert switch, recipients, repeat interval; whether runs are currently failing |
| `admin_password` | The admin page password once it has been changed on the page, as salted hashes only. Empty while `ADMIN_PASSWORD` is the password |
| `schedule_settings` | The schedule once it has been saved on the admin page: on or paused, and how often. Empty while `RUN_INTERVAL_MINUTES` is the schedule |
| `run_lock` | Stops two live runs from writing at the same time |

The quotes, the Epicor Contacts and the associations between them have no tables of their own: `staging_records` keeps whichever properties the mapping names for an object, and `staging_associations` every pair of objects a rule links. Migration `007_quote_contact_matching.sql` therefore only adds three columns (`review_items.context`, `ingest_cursors.properties_read`, `ingest_cursors.display_properties`). It can be applied to an empty database and to one that is at migration 006, and running it again changes nothing. Migration `008_deal_quote_numbers.sql` adds the `deal_quote_number_writes` table and nothing else; the held deals of step 7 are rows in `review_items` under the rule ID `deal_quote_number`. Migration `009_link_health_reasons.sql` adds two columns to `review_items` (`reason`, `vars`), an index on them, and the `merged_lookups` table; it changes no existing row and can be run again.

Migration `010_archive_parts_deals_amounts.sql` adds the three log tables `record_archives`, `parts_deals_created` and `deal_amount_changes`, and closes the open rows of `deal_amount_holds`. It changes no other table, and running it again changes nothing. The three tables stay empty until a rule is switched on. Migration `011_orphan_flag_restore.sql` adds the outcome columns to `record_archives` and the table `record_flag_changes`; it changes no existing row.

HubSpot stays the authority. Before creating anything the service re-reads the associations of the records involved from HubSpot, and every `FULL_REFRESH_HOURS` it re-reads everything. If the database is lost, the next run rebuilds the staging copy from HubSpot; see the runbook for what else is affected.

**Option C.** The staging tables are laid out so a later Option C can feed the same database: `staging_records` has a `source` column (always `hubspot` today), a `source_record_id`, and allows a row without a HubSpot ID. Matching reads only the object name and the properties, so rows written straight from Epicor would be matched the same way. Nothing in this build writes such rows.

## Requirements

- Node.js 22.
- A Postgres database (Railway's Postgres service; tested on Postgres 16, and the migrations also applied cleanly on Railway's Postgres 18).
- A HubSpot private app token for the Industrious portal, with scopes `crm.objects.custom.read`, `crm.objects.custom.write`, `crm.schemas.custom.read`, `crm.objects.deals.read`, `crm.objects.deals.write`, `crm.objects.companies.read`, `crm.objects.companies.write`. For the standard Contact part of the one-time contact cleanup, also `crm.objects.contacts.read` and `crm.objects.contacts.write`.
- For email alerts: a Resend API key and a from address on a domain verified in Resend. For Slack alerts: an incoming webhook URL.
- A password for the admin page.

Settings are environment variables; `.env.example` lists all of them. Secrets (`HUBSPOT_PRIVATE_APP_TOKEN`, `DATABASE_URL`, `ADMIN_PASSWORD`, `RESEND_API_KEY`, `ALERT_SLACK_WEBHOOK_URL`) are read from the environment only and are never written to a log, a report, the database or the admin page.

## Running it locally

```bash
npm install
npm test                                   # embedded Postgres, no server needed

docker compose up -d                       # local Postgres (or use any Postgres you have)
cp .env.example .env                       # fill in the token and DATABASE_URL

node --env-file=.env src/cli.js preflight  # read-only: checks config/mapping.json against the portal
node --env-file=.env src/cli.js reconcile  # dry run of the full pass; writes a report, changes nothing in HubSpot
node --env-file=.env src/cli.js start      # the service: admin page on http://localhost:3000, scheduled runs (dry run)
```

Without a Postgres server, `DATABASE_URL=pglite:./data/staging` uses an embedded database. It is a development dependency and is not installed on Railway.

The admin page's sign-in cookie is marked secure. If a browser does not keep you signed in over plain `http://localhost`, set `ADMIN_INSECURE_COOKIE=true` locally (never on Railway).

To run the tests against a real Postgres server through the same driver the service uses: `TEST_DATABASE_URL=postgres://user:pass@host:5432/db npm test`.

## Deploying to Railway

The repository is `patch-ops-llc/industrious-data-patcher` on GitHub and the Railway project is `industrious-data-patcher` in the PatchOps workspace. The middleware service there is connected to the repository's `main` branch, so a push to `main` deploys. The steps below are how the project was set up, and how to set it up again.

1. Create the repository and push this folder as its root (`package-lock.json` included; `.gitignore` keeps `node_modules`, `.env`, `reports/` and `data/` out).
2. In a new Railway project add a **PostgreSQL** database service (New, Database, PostgreSQL). Keep its default name, `Postgres`.
3. Add a service from the repository and enter its settings on the service in Railway: start command `node src/cli.js start`, pre-deploy command `node src/cli.js migrate`, health check on `/healthz` with a 120-second timeout, restart on failure (10 retries), draining time 120 seconds, one replica. Railway does not read these from the repository: it has deprecated `railway.json` (Config as Code) and ignores it on new services, so the repository has none. The runbook lists the settings under "Railway setup".
4. Set the service variables:

| Variable | Value |
| --- | --- |
| `DATABASE_URL` | `${{Postgres.DATABASE_URL}}` (a reference to the database service; the private network needs no SSL) |
| `HUBSPOT_PRIVATE_APP_TOKEN` | The private app token |
| `ADMIN_PASSWORD` | The starting password for the admin page (12 characters or more). It can be changed on the page afterwards; giving this variable a new value resets it. See "The admin page" |
| `DRY_RUN` | Leave unset (dry run) until go-live, then `false` |
| `RESEND_API_KEY`, `ALERT_EMAIL_FROM`, `ALERT_EMAIL_TO` | For email alerts. `ALERT_EMAIL_TO` is only the starting list; recipients are edited on the admin page afterwards |
| `ALERT_SLACK_WEBHOOK_URL` | Optional, for Slack alerts |
| `RUN_INTERVAL_MINUTES` | Optional; 30 by default. The starting schedule only: once the schedule is saved on the admin page, the page's value applies |
| `ORPHAN_LINE_ARCHIVE_MODE`, `ORPHAN_TASK_ARCHIVE_MODE`, `PARTS_DEAL_MODE`, `DEAL_AMOUNT_MODE` | Optional. `off`, `report` or `apply`. Leave unset: each rule then takes its mode from the mapping, which is `report`. Set one to `apply` only when Zach has said go for that rule; see "Switching a rule on" |
| `ORPHAN_LINE_ARCHIVE_ONLY_IDS`, `ORPHAN_TASK_ARCHIVE_ONLY_IDS`, `DEAL_AMOUNT_ONLY_DEAL_IDS` | Optional. A sample: HubSpot record IDs separated by commas. While one is set, its rule in mode `apply` writes only the records named and reports the others as in mode `report`. Unset, every record is in scope. Anything that is not a list of record IDs stops the service at start |
| `ORPHAN_ARCHIVE_GRACE_HOURS`, `PARTS_DEAL_GRACE_HOURS` | Optional; 24 by default. How old a record must be before it is flagged (or archived), or a quote before it gets a deal |
| `ORPHAN_LINE_ARCHIVE_ONLY_IDS`, `ORPHAN_TASK_ARCHIVE_ONLY_IDS`, `DEAL_AMOUNT_ONLY_DEAL_IDS`, `PARTS_DEAL_ONLY_QUOTE_IDS` | Optional. A sample for a rule in mode `apply`: record IDs separated by commas (for parts deals, Epicor Quote record IDs). The rule writes only the records named |
| `PARTS_DEAL_STAGE`, `PARTS_DEAL_PIPELINE`, `PARTS_DEAL_CREATE_FOR`, `PARTS_DEAL_BACKLOG_BEFORE` | Optional. The stage and pipeline of a created parts deal (IDs), which classes of quote get one (`parts_flag`, `parts_line`, `neither`, separated by commas), and the day before which a quote counts as backlog (`YYYY-MM-DD`). Leave `PARTS_DEAL_STAGE` unset: the mapping decides the stage per quote; a stage set here is one stage for every deal |

5. Generate a public domain for the service (Settings, Networking). The admin page is served there over HTTPS. Railway sets `PORT` itself.
6. Deploy. The pre-deploy step creates the tables; the service then starts in dry run, makes its first run straight away, and repeats every 30 minutes.

Run exactly one replica. A second copy would be held off by the run lock, but there is nothing to gain from it.

### Go-live order

1. `preflight`, then `reconcile` as a dry run. Review the report (see "Reports").
2. `reconcile --limit <n> --apply` for a small live sample, and check those records in HubSpot.
3. `reconcile --apply` for the full reconciliation. Its report holds the association counts before and after. Linking lines that were sitting unassociated changes the amount of their quotes (the quote amount is a HubSpot rollup of its lines); the deal amount rule then lists those deals as differing, and changes them only if it is switched on. No orphan is archived, no deal is created and no deal amount is changed by this step as shipped: the report says what each rule would do.
4. Set `DRY_RUN=false` on the service so its runs write (the scheduled ones and "Sync now" on the admin page).
5. After validation, turn off the HubSpot association workflows. That is a manual step in HubSpot; this service does not change workflows, and it does not conflict with them while they are on.
6. Switch on the write rules one at a time, each when Zach has said go for it: see "Switching a rule on".

Commands are run in a shell on the service (Railway CLI: `railway ssh`, then `node src/cli.js <command>`), so they use the service's variables and database.

## Commands and what each one changes

| Command | Reads from HubSpot | Changes in HubSpot (only with `--apply` or `DRY_RUN=false`) | Writes elsewhere |
| --- | --- | --- | --- |
| `start` | As `run`, on the schedule (`RUN_INTERVAL_MINUTES`, or the schedule saved on the admin page) and when "Sync now" is pressed there | As `run` | Staging database. Serves the admin page and `/healthz` |
| `run` | Records created or modified since the last run (everything on the first run and every `FULL_REFRESH_HOURS`). Deal IDs on quotes that the staging copy cannot place are read by ID, to follow merged deals | Creates missing associations. Sets `quote_num` on deals that have exactly one Epicor Quote and no quote number. Creates the properties the service owns when they are missing. Sets and clears the flag "Waiting for quote header" on orphan lines and tasks, and creates again the lines and tasks archived on 2026-12-16 that did not come back. And, each only when its own mode is `apply`: archives orphan lines and tasks, creates parts deals for backlog quotes with no deal, sets `amount` on deals whose amount differs from their quote | Staging database, report files |
| `reconcile` | Every record of every object, and every association | As `run` | Staging database, `reconciliation-*` report files |
| `cleanup-contacts` | Every quote and its contact associations | **Switched off** (`contactCleanup.enabled: false`): refuses to run and sends nothing to HubSpot. If the mapping ever switches it on: removes contact associations from quotes, keeping the contact named on the quote | Backup of every removal (database and file), summary |
| `cleanup-contacts --restore <run id or file>` | The backup | Puts the removed associations back | Summary |
| `migrate` | Nothing | Nothing, ever | Creates or updates the staging tables |
| `report [run id]` | Nothing | Nothing, ever | Prints the stored report of the last run, or of the given run |
| `preflight` | Object schemas, properties, association types | Nothing, ever | Nothing |
| `discover` | Same, as a listing | Nothing, ever | `discover-*.json` |

As shipped the service removes nothing from HubSpot. It creates associations; it writes `quote_num` on deals, where that is blank; it writes its own checkbox "Waiting for quote header" on orphan lines and tasks; it creates the three checkbox properties it owns, once, when they are missing; and it creates again the lines and tasks it archived on 2026-12-16 that Jitterbit did not send back (17 records). Three more writes exist and are switched off until their mode is `apply`: orphan lines and tasks are archived (moved to HubSpot's recycling bin, from which a record can be restored for 90 days), a deal is created for a backlog quote with no deal, and `amount` is set on a deal that differs from its quote. `cleanup-contacts`, which removes associations, is switched off in the mapping. No other property on any record is written, no record is merged, and no workflow, list, setting or existing property definition is changed. Two workflows are read (never changed) to check the exclusion a parts deal waits for. The option `--deal-amounts` of the earlier build is gone and is refused.

Options: `--apply` writes; `--dry-run` forces a dry run; `--limit <n>` changes at most n records per association and per rule: n deals, n archived lines, n archived tasks, n created deals (n quotes for `cleanup-contacts`), for a first small live sample; `--output <dir>` moves the report files.

### What a dry run does

A dry run sends nothing to HubSpot except read requests (the read of merged deals by ID is one of them, and the search for an existing deal by quote number before a parts deal is proposed is another). It does write to the staging database: the copy of the records, the associations it read, a `runs` row with its report, the associations it would create (marked `planned`), and the deal IDs HubSpot did not return (`merged_lookups`). It does not touch the review list, the lists of the checks and write rules, the list of deals whose quote number is held, the record of quote numbers written or the three log tables, so a dry run never changes what a later live run will do. For the deal quote numbers it reports how many would be written and which deals would be held, including the deals of the quotes it would link.

For the four checks and write rules a dry run reports the same counts and lists as a live run in `report` mode. The deal amount rule counts the quote to deal associations the dry run would create as if they were there, so its figures are those of the live run that follows. The quote amount of a quote that is about to get lines linked is a HubSpot rollup that only changes once they are linked, so those deals show up as differing in the run after the lines are linked, not before; the projection of the earlier build is gone.

### Reports

Each `run` and `reconcile` writes to `REPORTS_DIR` (default `./reports`): a Markdown report, the full JSON, a CSV of records that could not be associated, a CSV of every association created (or planned), and one CSV per check or write rule (below). Every run also writes `-deal-quote-numbers.csv` (`deal_id, quote_id, quote_number, deal_value_before, result, detail`): one row per deal whose quote number was written (`written`, or `planned` in a dry run), held (`held: multiple_quotes`, `held: different_value`, `held: not_a_number`, with the reason in words) or refused by HubSpot (`failed`). In the CSV of records that could not be associated, the `quote_number` column is filled for the quotes of the deal ID rule (`header_to_deal`) as well as for rule 7. The Markdown report has a "Deal quote numbers" section, and says how many Epicor Tasks were skipped because of Key1. Its "Link health" section has one row per line with the count in each bucket and the percentage, and one row per line and reason with the bucket, the owner and the action. Every run, dry or live, also writes `-gaps.csv`: one row per record that is not healthy (`line, record_id, rule, reason_code, reason, bucket, owner, action, epicor_key, detail, quote_number, parts_inquiry, quoted`), with the action sentence filled in for that record. A record is in it once per line. The Markdown report is also stored in the database; `node src/cli.js report` prints the latest. Files written inside the Railway container disappear on the next deploy, so copy out the ones to keep.

The checks and write rules each have a section in the Markdown report, one line in the run summary (log, alerts, Last run), and a CSV, written by every run, dry or live:

| File | Columns | One row per |
| --- | --- | --- |
| `-orphans.csv` | `kind, record_id, record_key, quote_number, quoted, key1, created_at, mode, result, detail` | Orphan line or task that qualifies. `kind` is `lines` or `tasks`; `quoted` is `false` or `(blank)`; `result` is `flagged`, `flag_pending`, `flag_failed`, `flag_held`, `flag_cleared` (and `flag_clear_pending`, `flag_clear_failed`, `flag_clear_held`) or `in_grace` while orphans are flagged; `proposed`, `pending`, `archived`, `failed` or `no_longer_orphan` when a rule archives. Rows with `result` `archive_<outcome>` are the archived records that are not settled as returned: `archive_pending`, `archive_restored`, `archive_held`, `archive_waiting`, `archive_failed` |
| `-parts-deals.csv` | `quote_id, quote_number, quote_name, quote_amount, flagged, parts_class, quote_created_at, mode, result, deal_ids, detail` | Backlog quote with no deal. `flagged` is `flagged` or `not flagged`; `parts_class` is `parts_flag`, `parts_line` or `neither`; `result` is `proposed`, `in_grace`, `not_selected`, `exists`, `skipped`, `pending`, `created` or `failed` |
| `-confidence.csv` | `record, record_id, quote_number, quote_id, exception, kind, line_confidence, quote_confidence, deal_confidence, deal_ids, deal_state` | Exception. `record` is `quote` or `line`; `kind` is `gap`, `mismatch` or `other` |
| `-deal-amounts.csv` | `deal_id, quote_id, quote_number, deal_state, amount_before, amount_after, change, mode, result, detail` | Deal whose amount differs from its quote, or that is held. `deal_state` is `open` or `closed`; `result` is `proposed`, `pending`, `updated`, `held: multiple_quotes`, `held: multiple_deals` or `failed` |

## Configuration: `config/mapping.json`

All object types, property names, match keys and association type IDs live in this file, so adding an object or a mapping later is a configuration change. It is filled in for the Industrious portal, with no placeholders left. `preflight` checks the file against the portal.

- `portalId`: the HubSpot portal (account) ID, `44686929`. Only used to build the links to records on the admin page (`https://app.hubspot.com/contacts/<portalId>/record/<object type>/<record ID>`). Without it the Review lists show record IDs as plain text.
- `rules[].enabled`: switch a rule on or off.
- `rules[].onMultipleTargets`: `skip` (default; a record whose key matches more than one parent is held for review) or `associate_all`.
- `rules[].ifAssociatedElsewhere`: `add` (default, and what every shipped rule uses; the matching record is added next to a different one already associated, nothing is removed) or `skip` (held for review).
- `rules[].ifNoMatch`: `report` (default) or `ignore_if_associated`. Rule 4 uses the second: a quote whose number is on no deal is only reported as unmatched when it has no deal at all.
- `rules[].skipBelow`: `{ "property": "<name under the from object's properties>", "cutoff": 6000 }`. Rule 2 only as shipped: a task whose `key1` is a plain number below the cutoff is not evaluated. `cutoff` is 6000 when left out; the environment variable `TASK_KEY1_CUTOFF`, when set, takes its place. Remove the option to evaluate every record again.
- `rules[].linkedWithoutKey`: `{ "from": "<name under the from object's properties>", "to": "<name under the to object's properties>" }`. Rule 2 only as shipped (`taskKey` onto `quoteNumber`, that is task `key1` onto quote `quote_number`): a record whose ID is blank counts as linked when HubSpot already has it associated with a record whose `to` value equals its `from` value. It only recognises a link that exists; no association is ever created by it. Remove the option to list every record with a blank ID again. See "Changes of 2026-12-22".
- `rules[].listQuoteNumber`: `true` on rule 3 (`header_to_deal`) only. The records the rule could not link are listed with the quote number of the record (`objects.quoteHeader.properties.quoteNumber`, `quote_number`).
- `rules[].matcher` and `rules[].quoteContact`: rule 7 only. `matcher: "quote_contact"` selects the quote-to-contact match; `quoteContact` names the three property pairs (`customer`, `shipTo`, `contactNumber`), the quote date (`quoteDate`), `cutoverDate` (`2025-01-01`) and `tiePolicy` (`hold`, `prefer_ship_to` or `prefer_customer_level`). The environment variables `CONTACT_QUOTE_CUTOVER_DATE` and `CONTACT_QUOTE_TIE_POLICY`, when set, take the place of the last two. Such a rule must keep `onMultipleTargets: "skip"`, `ifAssociatedElsewhere: "add"` and `ifNoMatch: "report"`; the mapping is refused otherwise. See "Item B2".
- `rules[].reasons`: which Link Health reason an outcome of the rule stands for (`noKey`, `noMatch`, `held`, `skipped`, and for the deal rules `noKeyButLinked`, `noMatchButLinked`, `notARecordId`, `mergedPending`, `stampPending`; for rule 7 one per reason of the match). An outcome without an entry gets a general reason (`no_id`, `no_match`, `multiple_matches`, `link_pending` and so on). See "Link Health reasons".
- `rules[].resolveMerged`: rule 3 only. `{ "property": "mergedIds", "maxLookups": 2000 }`: a `hubspot_deal_id` that is the ID of a deal merged into another deal is matched to the surviving deal. See "Merged deals".
- `linkHealth`: `buckets` (label and owner of each bucket), `reasons` (code to `bucket`, `title`, optional `owner`, `action`) and `columns` (extra columns on the Review lists and CSVs of an object: `parts_inquiry_y_n` on Epicor Quote as "Parts inquiry", `quoted` on Epicor Quote Line Item as "Quoted"). See "Link Health reasons".
- `objects.<name>.optional`: property keys of the object that the run can do without (`partsInquiry` and `confidence` on Epicor Quote; `quoted`, `lineItemId`, `partsInquiry` and `confidence` on Epicor Quote Line Item; `taskId` on Epicor Task; `mergedIds`, `confidence` and `confidenceFraction` on Deal). A property listed here that the portal does not have is left out of the read, and what it feeds stays blank, where a missing property otherwise stops the run. `preflight` reports it as OK with a note.
- `objects.<name>.display`: which properties give a record a name on the Review page (used for Epicor Contact). `fromSchema: true` reads the custom object's own display properties from HubSpot; `name`, `firstName`, `lastName` and `email` each list property names to try, and the first one that exists on the object is used. Never used for matching.
- `keyNormalization.treatAsBlank`: filler values that mean "no ID" (`0` on tasks without a quote).
- `dealAmount`: `enabled`, `mode` (`report`), `header` and `deal` (the objects), and `maxPerRun` (`5000`: the most deals one run changes). `DEAL_AMOUNT_MODE` takes the place of `mode`. The settings of the earlier rule (`skipClosedDeals`, `requireNewLines`, `requireOneToOne`, `backfillInFullRun`, `backlogLinkedLines`, `guard`, `projection`) are gone; a mapping that still carries them is read without them. See "Deal amounts (Item B3)".
- `orphanArchive`: `enabled`, `graceHours` (`24`), `maxPerRun` (`5000`), and `lines` and `tasks`, each with its own `mode` (`report`), the association `rule` whose unmatched records are the orphans, and `keyProperty` (the record's own Epicor key, kept in the log). `lines.archiveWhen` names the flag: `property` (`quoted`), `values` (`["false"]`) and `includeBlank` (`true`: a blank flag counts as not quoted). The task cutoff is the one of rule 2 (`rules[].skipBelow`, `TASK_KEY1_CUTOFF`). `ORPHAN_LINE_ARCHIVE_MODE`, `ORPHAN_TASK_ARCHIVE_MODE` and `ORPHAN_ARCHIVE_GRACE_HOURS` take the place of the modes and `graceHours`. `flagProperty` (on `lines` and `tasks`) is the property key of the flag, which must be a property the service owns and be listed as optional on its object; `neverFlagWhenKnown` lists property keys of the record that keep the flag from being set or cleared (`["confidence"]` on lines); `restoreHoldWhenKnown` lists HubSpot property names that keep an archived record from being created again (`percent_confidence` on lines, `reason_code` on tasks). `restore`: `enabled` (`true`), `afterMinutes` (`60`) and `maxPerRun` (`50`). See "Orphan lines and tasks".
- `ownedProperties`: the properties the service owns, each `{ object, name, label, groupName, description }`. A live run creates one that is missing as a single checkbox. Shipped: `waiting_for_quote_header` on `quoteLine` and `quoteTask`, and `created_by_cleanup_service` on `deal`.
- `partsDeal`: `enabled`, `mode` (`report`), `graceHours` (`24`), `maxPerRun` (`500`), `backlogCreatedBefore` (`2025-09-01`), `createFor` (`["parts_flag"]`), `partsFlag` and `partsLine` (the property and the values that mean yes), `numbersOnly`, `dealProperties` (`pipeline`, `dealstage`, `closeDateDays`, `nameFrom`, `amountFrom`, `ownerFrom`, and `static`: the fixed values), `associations` (the association types the deal is created with), `marker` (`property`: the owned deal property every created deal is marked with; `value`; `dealObjectTypeId`; `exclusions`: the workflows that must leave marked deals out, each `{ workflow, name, why }`; until the property exists and every exclusion is in place nothing is created whatever the mode), `hold` (`active`, `reason`, `findings`: while active nothing is created whatever the mode; off as shipped) and `sideEffects` (the workflows a created deal sets off; shown in reports only). `dealProperties.stages` are the stage rules: which stage a deal is created in by what its quote says, what else it gets (`static`) and where its close date comes from (`closeDateFrom`). `dealstage` is `null` as shipped; when set it is one stage for every deal and takes the place of the stage rules. `PARTS_DEAL_MODE`, `PARTS_DEAL_GRACE_HOURS`, `PARTS_DEAL_BACKLOG_BEFORE`, `PARTS_DEAL_CREATE_FOR`, `PARTS_DEAL_PIPELINE` and `PARTS_DEAL_STAGE` take the place of the settings of the same name; `PARTS_DEAL_ONLY_QUOTE_IDS` is a sample. See "Parts deals for the backlog".
- `confidenceCheck`: `enabled`, the objects (`line`, `header`, `deal`), and per value the property and its scale: `lineProperty` and `lineScale` (`1`), `quoteProperty` and `quoteScale` (`100`), `dealProperty` and `dealScale` (`1`), `dealFallbackProperty` and `dealFallbackScale` (`100`). `quoteProperty: null` compares lines only. It has no mode: it never writes. See "Confidence check".
- `orphanArchive.reasons`, `partsDeal.reasons`, `confidenceCheck.reasons`, `dealAmount.reasons` and `dealQuoteNumber.reasons`: the Link Health reason of each outcome of a step.
- `dealQuoteNumber`: `enabled` (`true`), `header` and `deal` (the objects; each must have a `quoteNumber` property: quote `quote_number`, deal `quote_num`), and `numbersOnly` (`true`: `quote_num` is a number property, so a quote number that is not a number is held and not sent). `enabled: false` stops the service writing quote numbers; nothing already written is taken back.
- `contactCleanup`: `enabled` (`false`: the one-time cleanup refuses to run), `requireNamedContactFound`, `removeOnlyTypeIds`, and the `standardContacts` block (see Item B2).

Editing mappings in a web page is a later phase in the spec and is not built.

## The admin page

`start` serves a small page on the service's public address:

- see link health: per kind of record, how many are healthy and, for the rest, how many are in each bucket (who acts),
- see the status and counts of the last run,
- review the records that are not linked, each with its reason, owner, action and a link to it in HubSpot, and the lists of the checks and write rules ("Review"),
- start a run now ("Sync now"),
- pause the schedule or change how often it runs,
- turn alerts on and off, set the email recipients and the repeat interval,
- send a test alert,
- change the page's own password.

These settings are stored in the staging database, so they survive restarts and deploys.

**Link health.** The first box on the page answers "is everything linked, and if not, why and who acts". One line per kind of record:

| Line | Healthy means | Matched on |
| --- | --- | --- |
| Epicor Quote Line Item to Epicor Quote | the line is associated with the quote that has its quote number | `quote_number` |
| Epicor Task to Epicor Quote | the task is associated with the quote that has its quote number | `quote_id` |
| Epicor Quote to Deal | the quote is associated with the deal its deal ID names (or the deal that one was merged into), or with the deal that carries its quote number | `hubspot_deal_id` or `quote_number` |
| Epicor Quote to Company | the quote is associated with the company that has its customer ID | `customer_uid` |
| Customer IC Code to Company | the IC code is associated with the company that has its customer ID | `customer_uid` |
| Epicor Quote to Epicor Contact | the quote is associated with the one Epicor Contact it names (see "Item B2") | `shipping_customer_id + ship_to + person_contact_number` |

Each line shows the number of records, the percentage that is healthy with a bar, "N of M healthy", and one chip per bucket that has records in it: Expected, Fix in Epicor, Fix in HubSpot, Needs decision, Next run. A chip opens the records of that line in that bucket. A line with nothing outside Healthy and Expected reads 100% and "Every counted record is healthy".

- **Every record is in exactly one bucket per line.** A quote with no deal is counted once on the line Epicor Quote to Deal, not once for its blank deal ID and once more for its quote number. The six buckets add up to the records of the line.
- **The percentage is healthy over everything except Expected.** Expected records (Epicor Tasks whose `key1` is a number below 6000) are left out of both sides. Every other record counts, with or without an ID: a quote with no deal ID, or a quote that names no contact, now counts against the percentage and says who fixes it. The percentage is rounded down, so 100% means every one.
- **Which bucket.** Each record that is not healthy has one reason, and the mapping says which bucket a reason is in, who owns it and what to do (`linkHealth` in `config/mapping.json`; the table is under "Link Health reasons"). The page reads the mapping as deployed, so a reason moved to another bucket shows there without a run.
- "Healthy" means linked by ID. A quote someone associated by hand with a deal that neither its deal ID nor its quote number leads to is in "Needs decision" (`deal_link_unconfirmed`), and its association is left alone. Once the service has written the quote number onto that deal (step 7: the deal has only that quote and no number), the quote number leads to it and the quote is healthy from the next run on; in between it is in "Next run".
- The two ways of finding a quote's deal are one line. A quote is healthy when either found it linked. One exception: a quote whose number is typed on more than one deal stays in "Needs decision" until that is settled, also when its deal ID already links it to one of them.
- After a dry run, the records a live run would link are in "Next run". In a live service "Next run" holds what the run could not finish: records left by a `--limit`, a link HubSpot refused, a deal that is getting its quote number.
- The figures are those of the last finished run, which the box names. Every run works them out from what it already reads, for every record and not only the changed ones; the one read it adds is the read of merged deals by ID (see "Merged deals"). They are stored with the run (`runs.summary`, key `health`, with `reasons` and `buckets` per line) and logged as `link health` lines. A run in progress or a failed run leaves the previous figures in place. After a deploy the box shows the figures of the last run in the earlier layout until the first run has finished.
- Under the lines the box says who owns each bucket, and how many deal amounts and deal quote numbers are held for a decision. Those are about deals, not links, and are not in any percentage.
- **Checks and write rules.** The box ends with one entry per rule: Orphan lines, Orphan tasks, Parts deals, Confidence, Deal amounts. Each has a badge with its mode ("Report only", "Switched on", or "Monitoring only" for the confidence check) and the sentence the last run reported for it, with its counts. A link leads to the records under Review.

**Review.** The second section of the page, linked from the header, from the chips in Link health and from Last run. It answers "which records are these": everything on it is read from the staging database, as the last live run left it, with no call to HubSpot.

- **The totals.** Four figures at the top: Fix in Epicor, Fix in HubSpot, Needs decision, Next run. Held deal amounts (a deal with more than one quote, a quote on more than one deal, a quote amount of 0) and held deal quote numbers are counted in with the bucket of their reason. What a rule in `report` mode would do, and the confidence exceptions, are not counted in the totals; they are under "Checks and write rules".
- **Associations.** One block per line, as in Link health. Each block has a row of filters (All, and one per bucket with its count) and a table with one row per reason: the reason, its bucket, its owner and the number of records. A filter or a count opens the list: the record, the ID it carries, the detail (for a held quote: the deals its number is typed on, and the deal it already has), since when it has been on the list, and the three columns **Reason, Owner, Action**. The action is the sentence from the mapping filled in for that record ("Correct or clear the HubSpot deal id on quote 123456 in Epicor."). Lists are 100 to a page, newest first, and each has a CSV download with every record and its link.
- **One list per line, one row per record.** A record is on the list of a line once, under its primary reason, so the lists of a line add up to what Link health shows for it. The addresses are `/review/records?line=<from>-<to>` (for example `quoteHeader-deal`), with `&bucket=<bucket>` or `&reason=<reason code>` to filter, and `/review/records.csv` with the same parameters for the download. The earlier addresses (`?rule=<rule id>&status=<status>`) still work.
- **CSV columns.** Every download keeps the columns it had, in the same order (`record ID, HubSpot link, Reason, ID on the record, Detail, On the list since`, then "Quote number" where the list had it). Five columns follow: `Gap reason, Reason code, Bucket, Owner, Action`. Lists of Epicor Quotes end with `Parts inquiry` (`parts_inquiry_y_n`), so parts inquiries can be filtered in or out; the lists on the page show it as a column too. Lists of Epicor Quote Line Items end with `Quoted` in the same way.
- **Quote number on the deal ID lists.** The lists of "Header to deal" (quote `hubspot_deal_id` = deal record ID) show the Epicor quote number under each quote, and their CSV downloads have it as a seventh and last column, "Quote number". The six columns before it are the ones every list has, unchanged. A row that was on the list before 2026-12-02 gets its quote number on the first live run after the deploy.
- **Epicor Quote to Epicor Contact.** The two lists of this pair show more. Held for review: the quote (with its quote number), the customer number, ship-to, contact number and quote date the match used, why it is held, and the candidate contacts side by side, the customer-level one and the ship-to one, each a link into HubSpot with its name, its ship-to and whether the quote already carries it. No match: the same values, the reason (the number exists on another ship-to of that customer, with those contacts linked; the customer has no contact with that number; the customer has no Epicor Contact at all). The CSV of either list has one row per quote with the quote link and, per candidate, the record ID, link, name, ship-to and whether it is already on the quote.
- **Record links.** Every record ID opens that record in HubSpot in a new tab. The links are built from `portalId` in the mapping and the object type; the page sends no referrer to HubSpot. The pages show what is on a record as text only.
- **Checks and write rules.** A card with one block per rule, each with its mode and what the last run reported. Orphan lines and orphan tasks link to their records under the line they belong to, by reason (waiting for its quote header: flagged; inside the grace period; flag being set; refused; not flagged because of a percent confidence). While orphans are flagged the badge of the two blocks reads "Flagging, not archiving". Parts deals, quote confidence, line confidence and deal amounts each have a list of their own at `/review/list?list=<parts_deal, quote_confidence, line_confidence or deal_amount>`, with `&status=<status>` to narrow it and `/review/list.csv` with the same parameters for the download. Every row has the record with its link, the result, the values the rule looked at, and the reason, owner and action. The parts deal list says whether the mark's property exists and whether each of the two workflows carries the exclusion, and ends with the workflows a created deal would set off. `/review/deal-amounts`, the address of the earlier page, leads to the deal amount list.
- **What the service archived, created and changed.** Once a rule has written, its block offers a download of everything it wrote, from the log tables: `/review/log.csv?log=archived-lines`, `archived-tasks`, `parts-deals` or `deal-amounts`. Archived records come with every value the service had read of them and with what became of each ("What became of it", "Record now", "Settled at"); created deals with every property and association they were created with; changed amounts with the amount before and after.
- **Deal quote numbers.** The deals whose quote number the service did not write, each with a link to the deal and to its quotes, what `quote_num` holds now, the quote numbers, the reason and since when, with the owner and the action. Two CSV downloads: the held deals, and every quote number the service has written (deal, value, quote, when, run). A held deal leaves the list on the first live run after it is settled in HubSpot: type the right number into `quote_num` (or clear a wrong one, and the service fills it in when the deal has one quote), or remove the association that should not be there. Nothing on this page writes to HubSpot or decides what a run writes.
- A dry run fills none of these lists: `review_items` and `deal_quote_number_writes` are written by live runs only, and so are the lists of the checks and write rules. For what a dry run found, read its report and its `-gaps.csv`, which carry the same reason, bucket, owner and action per record.

**Sync now.** The button starts the run the schedule would make next: the incremental `run`, in the mode the service is in. While `DRY_RUN` is not `false` that is a dry run, which reads from HubSpot and changes nothing; after go-live it writes, exactly as a scheduled run does. The page cannot choose the mode, a limit or a full reconciliation, and anything extra sent with the form is ignored. One run at a time: while a run is in progress the button is replaced by "Follow this run", and a request to start another is refused. After pressing it the page reloads every 5 seconds until the run has finished and then shows the result under Last run. The run counts as a run of the service: alerts follow its result, and the next scheduled run comes one interval after it started.

**The schedule.** One tick box and one list:

- "Run on a schedule" switches the scheduled runs on or off. Paused, the service runs only when "Sync now" is pressed, and it does not run at start either; the run in progress when it is paused finishes.
- "How often" is a fixed list: every 15 or 30 minutes, every hour, every 2, 4, 6 or 12 hours, once a day, plus the value of `RUN_INTERVAL_MINUTES` if that is not one of them. Nothing else is accepted: no free-form interval, no times of day, no cron expression.
- The interval is counted from the start of one run to the start of the next, and runs never overlap. A change takes effect at once, without a restart: the next run comes one interval after the last one started, or straight away if that moment has passed.
- Until the schedule is saved on the page, `RUN_INTERVAL_MINUTES` is the schedule and it is on. Once it has been saved, the page's value applies and the variable is ignored (table `schedule_settings`). The service log says at start which of the two is in use (`schedule`, `scheduleFrom`).

What the page does not do, by design: it cannot switch dry run on or off, cannot run a full reconciliation or the contact cleanup, cannot edit mappings, cannot change the mode of a rule (that is a service variable or the mapping), cannot resolve a held association (that is done in HubSpot), and never shows the HubSpot token, the Resend key, the Slack webhook, the database address or the password. Those are service variables and commands, and the only secret a form on the page accepts is the page's own password. The admin code does not load the HubSpot client or the run engine at all: "Sync now" and the schedule only pass a request to the service's scheduler, which runs what it would have run anyway. Nothing on the page decides what a run writes to HubSpot; the page for releasing a held deal amount change went with the rule of 2026-11-13.

Sign-in is one shared password, not individual accounts. Ten wrong passwords within 15 minutes, at sign-in or as the current password on the change form, lock both for everyone until they age out. Sessions last `ADMIN_SESSION_HOURS` (12) and end when the service restarts.

**The password.**

- It starts as the `ADMIN_PASSWORD` service variable (12 characters or more). Without that variable the page is switched off and answers 503; the service and the health check keep running.
- It can be changed on the page: current password, new password (12 characters or more), and the new one again. The staging database then holds a salted scrypt hash of the new password (table `admin_password`) and never the password itself. Every other session is signed out.
- Once it has been changed on the page, the value of `ADMIN_PASSWORD` no longer signs in. Keep the variable set all the same: removing it switches the page off.
- **Recovery, if the password is forgotten:** give `ADMIN_PASSWORD` a new value in Railway, different from the one it has. The service restarts, sees that the variable is no longer the value it was when the password was changed, removes the stored password, and the variable's new value is the password again. Setting the variable to the value it already has changes nothing.
- Recovery needs access to the Railway project, which already holds every other secret of the service, so it opens no new way in. The service log says at start which of the two is in use (`adminSignIn`), and logs a warning when a reset happens. No password or hash is ever logged or shown.

**The look.** The pages carry the Industrious Group branding from industriousgroup.com: the logo, the orange and charcoal, heavy headings in capitals. The site's typeface, Proxima Nova, is licensed through Adobe Fonts and cannot be redistributed, so the pages use Montserrat (SIL Open Font License), the closest open typeface. The logo, the icons and the font are in `src/admin/assets/` and are served by the service; the pages load nothing from another site, use no JavaScript, and set strict browser security headers (the content security policy allows styles, images and fonts from the service itself and nothing else).

## Alerts

An alert goes out on the first run that fails or finishes with errors, at most once per repeat interval while runs keep failing, and once more when a run succeeds again. Email goes through Resend (`RESEND_API_KEY`, `ALERT_EMAIL_FROM`); Slack through `ALERT_SLACK_WEBHOOK_URL`. Either, both or neither can be set up.

`ALERT_EMAIL_TO` and `ALERT_MIN_REPEAT_MINUTES` only fill in the settings the first time the database is created. After that the admin page is the place to change them.

## Item B2: Epicor Quote to Epicor Contact (add-only)

Agreed with Industrious and confirmed by Zach on 2026-11-24. The service links each Epicor Quote to the one Epicor Contact it names, going forward. It is **add-only**: it adds the missing association and never removes or replaces a contact association a quote already has. The quotes the retired workflow linked to too many contacts keep those links, and the one-time cleanup stays switched off.

Only the `Epicor Contact` custom object (`2-55947981`) is linked. The standard HubSpot Contact is not part of this: it carries no contact number and no Epicor ID in this portal.

**Where the contact number comes from.** `person_contact_number` on the Epicor Quote is fed by Epicor `QuoteHed.PrcConNum`, the quote's primary (sold-to) customer contact. The same contact number can exist twice for one customer in HubSpot: on a customer-level Epicor Contact (no ship-to number) and on an Epicor Contact of one of the customer's ship-tos. The quote carries only the number and its own ship-to, which is why the match below has a rule for the case where both exist.

### Properties and association type

| Object | Property | Name in the mapping | Holds |
| --- | --- | --- | --- |
| Epicor Quote | `shipping_customer_id` | `customerNumber` | The Epicor customer number |
| Epicor Quote | `ship_to` | `shipTo` | "Ship To Number", text: `1`, `2`, `6`, `Pershing`, or blank |
| Epicor Quote | `person_contact_number` | `quoteContactNumber` | "Person Contact Number", text. `0` or blank: the quote names no contact |
| Epicor Quote | `date_quoted` | `dateQuoted` | "Date Quoted", the quote date. A text property, written like `2025-01-15T00:00:00`; blank on some older quotes |
| Epicor Contact | `custnum` | `customerNumber` | The Epicor customer number |
| Epicor Contact | `ship_to_number` | `shipToNumber` | "Ship To Number", text. Blank on a customer-level contact; `1` to `6` and the like on a ship-to contact |
| Epicor Contact | `contact_number` | `contactNumber` | "Contact Number", text: `1` to `56` |

The association is type `148`, Epicor Quote to Epicor Contact (`147` is the same association read from the contact's side), category `USER_DEFINED`. It is written in the rule in `config/mapping.json`; `preflight` checks that the type exists in that direction and that every property above exists, and `discover` lists the types the portal has between the two objects.

### How a quote is matched

Rule `quote_to_epicor_contact`, the last rule of every run.

1. **Values are cleaned first.** Every value is trimmed, and missing, empty and whitespace-only all count as blank. Ship-to numbers are compared without regard to case (`Pershing` matches `pershing`). `0` counts as blank **for the contact number only**; a ship-to of `0` is a ship-to like any other. The customer number is compared the way every other Epicor ID in the mapping is (`keyNormalization`: trimmed, case ignored, `0` and `null` count as blank), the same as for quote to company.
2. **Skipped.** A quote whose `person_contact_number` is blank or `0`, or whose `shipping_customer_id` is blank, names no contact. Nothing is matched or linked for it and it is counted as skipped. Since 2026-12-14 it is a gap in Link Health all the same: `quote_contact_number_blank` ("Add the contact to the quote in Epicor.") or `quote_customer_number_blank`, bucket Fix in Epicor, and it is on the Review list with that reason.
3. **Candidates.** `C` is the Epicor Contact with the quote's customer number, the quote's contact number and no ship-to number (the customer-level contact). `E`, only when the quote has a ship-to, is the Epicor Contact with the quote's customer number, the quote's ship-to number and the quote's contact number (the ship-to contact).
4. **Duplicates are never guessed at.** If `C` is more than one record, or `E` is more than one record, the quote is held for review.
5. **One candidate.** Only `C` exists: `C` is linked, also when the quote carries a ship-to. Only `E` exists: `E` is linked.
6. **Both `C` and `E` exist.** A quote dated on or after the cutover date (`2025-01-01`) gets `C`. A quote dated before it follows the tie policy, `hold` as shipped: the quote is held for review with both candidates recorded. A quote whose `date_quoted` is blank or cannot be read as a date cannot be placed on either side of the cutover, so it follows the tie policy too: held under `hold`, linked to `E` under `prefer_ship_to`, linked to `C` under `prefer_customer_level`. The report and the Review page keep the two apart ("dated before the cutover date" and "no usable quote date").
7. **Neither exists.** The quote is left unmatched, with the reason: the contact number exists for that customer but only on another ship-to; the customer has no Epicor Contact with that number; or the customer has no Epicor Contact in HubSpot at all.
8. **Add-only and repeatable.** A quote that already carries the contact it names is counted as already linked and left alone. Otherwise the one association is created next to whatever the quote already has. Nothing is removed or replaced, a second run finds every link in place and changes nothing, and a dry run reports what it would link without writing, exactly as for the other rules.

`date_quoted` is read as `YYYY-MM-DD`, as an ISO date and time (with a time zone the instant decides the day, in UTC, as HubSpot stores dates; without one the date is taken as written), or as a timestamp in milliseconds.

### Cutover date and tie policy

| Setting | Environment variable | In the mapping (`rules[].quoteContact`) | Default |
| --- | --- | --- | --- |
| Cutover date | `CONTACT_QUOTE_CUTOVER_DATE` | `cutoverDate` | `2025-01-01` |
| What happens to a quote dated before it, or without a usable quote date, when both `C` and `E` exist | `CONTACT_QUOTE_TIE_POLICY` | `tiePolicy` | `hold` |

Tie policies, for a quote where both `C` and `E` exist:

| Tie policy | Quote dated on or after the cutover date | Quote dated before it | Quote date blank or not a date |
| --- | --- | --- | --- |
| `hold` (as shipped) | `C` linked | Held for review | Held for review |
| `prefer_ship_to` | `C` linked | `E` linked | `E` linked |
| `prefer_customer_level` | `C` linked | `C` linked | `C` linked |

A variable, when set, takes the place of the value in the mapping file; a value that is not a date written `YYYY-MM-DD` or not one of the three policies stops the service at start with a message saying so. Only `hold` holds a tie: switching to `prefer_ship_to` or `prefer_customer_level` releases every held tie on the next run, the undated ones included. Duplicate contacts (step 4) are held under every policy, and on or after the cutover date `C` is always linked.

Changing either setting takes effect on the next run after the deploy. Since nothing is ever removed, a later change does not undo links made under the earlier setting.

### What a run reports

- **Counts.** Every run report has a section for this rule, the one-line summary in the log and in alerts has its line, and Last run on the admin page shows the same: quotes evaluated, skipped (contact number blank or 0), already linked, linked (or, in a dry run, would be linked), held for review and unmatched. The report also breaks the quotes down by how each was decided, and says how many held quotes already carry one of their candidates. The log has a `quote contacts processed` line per run with the same counts and the cutover date and tie policy in force.
- **Link health** on the admin page has the line "Epicor Quote to Epicor Contact". Skipped quotes are in the bucket Fix in Epicor and count against the percentage; ties are in Needs decision, duplicate Epicor Contacts in Fix in HubSpot, and unmatched quotes in Fix in Epicor.
- **Review.** Held and unmatched quotes are on the Review page after a live run, with the candidate contacts as links into HubSpot (portal `44686929`, object types `2-45361208` and `2-55947981`), and in a CSV download; see "The admin page". The unresolved CSV of every run report, dry or live, has them too, with the reason code and the candidate record IDs.
- **A held quote stays on the list for as long as more than one contact fits it.** Linking one of the candidates by hand in HubSpot does not take it off: the list then shows that candidate as already on the quote. It leaves the list when the ambiguity is gone (a duplicate contact is removed, the quote gets a date on or after the cutover, the tie policy is changed).

### The names shown next to a contact

The Review page and its CSV show a name next to each candidate's record ID. Which properties give that name is worked out from HubSpot at every run and never used for matching: the Epicor Contact object's own display properties (primary and secondary, read from its schema), then the first property that exists out of the names listed under `objects.contact.display` in the mapping for a name, a first name, a last name and an email address. Only properties that exist are asked for, so a listed name the portal does not have is harmless. `preflight` prints which ones are in use.

As read from the Epicor Contact schema of portal `44686929` on 2026-11-24, and as listed in the mapping:

| Part | Property | Label in HubSpot | Notes |
| --- | --- | --- | --- |
| Primary display property, and `name` | `name` | Name | Required on the object, so every Epicor Contact has one |
| `firstName` | `firstname` | First Name | Used when `name` is empty |
| `lastName` | `lastname` | Last Name | Used when `name` is empty |
| `email` | `email` | Email | Shown in brackets after the name |

The object has no secondary display properties. A candidate is therefore shown as, for example, `Jane Doe (jane@example.com)`, or as the name alone when the contact has no email address. The object's other own properties (`custid`, `customername`, `epicor_id`, `phone`) are not read. To use another property, put its internal name first in the matching list.

### The first run after this change is deployed

The staging copy of the quotes was made before `ship_to`, `person_contact_number` and `date_quoted` were mapped, and the Epicor Contacts were not copied at all. The service keeps a record of which properties its last full copy of each object read; when the mapping names one that is not in it, the next run reads every record of that object again instead of only the changed ones. So the first run after the deploy reads every object in full once (the same work as the 24-hourly refresh), evaluates every quote, and links what is missing if the service is live. Runs after that are incremental again. The same happens whenever a property is added to the mapping later.

### The one-time cleanup is switched off

`cleanup-contacts` would remove the Epicor Contact associations the retired workflow left on quotes and keep only the contact each quote names. That is outside the agreed scope, so the mapping ships with `contactCleanup.enabled: false`: the command refuses to run (exit code 2) before it reads or writes anything, and nothing else in the service removes an association.

If that decision ever changes, set `contactCleanup.enabled: true` and dry-run the command first. It follows the same match as above: a quote that is skipped, held or unmatched is left untouched and counted, and only quotes with exactly one named contact are cleaned.

**Standard Contacts are a separate switch, off by default.** With `contactCleanup.standardContacts.enabled: true` the same command also removes standard HubSpot Contact associations from those quotes. It keeps the standard Contact(s) associated to the quote's named Epicor Contact. A quote whose named Epicor Contact has no standard Contact is left alone, because nothing says which standard Contact to keep. (`keepLinkedToNamedContact: false` removes them all instead.)

Every removal, of either kind, is recorded before it is made: in the `contact_cleanup_removals` table and in a backup file. `cleanup-contacts --restore <run id> --apply` (or `--restore <file>`) puts them back with their original association types and labels.

## The checks and write rules of 2026-12-15

Four additions from Zach's call with Becky on 2026-12-15, adjusted to the findings of the portal's workflow audit of the same day. They run in every run, after the associations, in this order: orphan lines and tasks, parts deals, the confidence check, deal amounts.

| Rule | What it does when switched on | Mode setting | As shipped |
| --- | --- | --- | --- |
| Orphan lines | Flags Epicor Quote Line Items whose quote is not in HubSpot and whose Quoted flag is false or blank ("Waiting for quote header"). Archiving them was stopped on 2026-12-16 | Flagging follows `DRY_RUN`. `ORPHAN_LINE_ARCHIVE_MODE`, or `orphanArchive.lines.mode`, is the archive switch and stays `report` | `report`: flags, archives nothing |
| Orphan tasks | Flags Epicor Tasks whose quote is not in HubSpot and whose Key1 is 6000 or above | Flagging follows `DRY_RUN`. `ORPHAN_TASK_ARCHIVE_MODE`, or `orphanArchive.tasks.mode`, is the archive switch and stays `report` | `report`: flags, archives nothing |
| Parts deals | Creates a closed parts deal, marked "Created by cleanup service", for a flagged backlog quote that has no deal | `PARTS_DEAL_MODE`, or `partsDeal.mode`; and two workflows of the portal must leave marked deals out (`partsDeal.marker`) | `report` |
| Confidence | Nothing: it only lists exceptions | None | Monitoring only |
| Deal amounts | Sets a deal's amount to its quote's amount | `DEAL_AMOUNT_MODE`, or `dealAmount.mode` | `report` |

### Modes

Each write rule has a mode: `off` (the step does not run), `report` (the step runs, counts and lists, and writes nothing to HubSpot) or `apply` (the step writes, on a live run).

- **A rule writes only when both switches are on:** its mode is `apply`, and the run is live (`DRY_RUN=false` or `--apply`). `DRY_RUN=false` alone archives nothing, creates no deal and changes no deal amount. A mode of `apply` in a dry run writes nothing either; the report then says what the live run would do.
- **The orphan flag has no mode.** Like the association rules it follows `DRY_RUN`: a live run sets and clears the flag, a dry run only reports. It takes the place of archiving, so it runs while the orphan rule's mode is `report`; in `apply` the rule archives and does not flag.
- **The mode comes from the mapping** (`report` for every rule as shipped) **unless the service variable is set.** A value other than `off`, `report` or `apply` stops the service at start with a message naming the variable.
- **Every report says which mode a rule is in**, in the run summary ("report only, nothing is written", "switched on"), in the Markdown report, on the admin page (a badge) and in the `mode` column of the CSVs.
- **What a deploy of this build does by itself.** Its first live run creates the three properties the service owns, flags the orphans that are past the grace period, and creates again the archived records that did not come back (see "Orphan lines and tasks"). It archives nothing and creates no deal.
- **In production** the deal amount rule has run in `apply` since 2026-12-16, on Zach's go. The two orphan rules ran in `apply` from 10:00 AM to 12:18 PM Central that day and are back in `report`: Zach chose to flag orphans instead of archiving them. Parts deals stay in `report`. See "The go-live of 2026-12-16".

### Orphan lines and tasks

Epicor sends lines and tasks as soon as they exist, and a quote header only once the quote is quoted. A line or task whose quote number is on no Epicor Quote in HubSpot, and that has no Epicor Quote associated, is an orphan.

**Orphans are flagged, not archived** (Zach's decision of 2026-12-16). Archiving was agreed on 2026-12-15 and ran in production for a little over two hours on 2026-12-16. It did not bring the number of orphans down, because the Epicor integration sent nearly every archived record again within minutes, as a new record. So an orphan now stays where it is and carries a checkbox that says what it is waiting for.

- **Which lines qualify.** A line whose Quoted flag (`quoted`) is `false`, or blank. A blank flag counts as not quoted (`orphanArchive.lines.archiveWhen.includeBlank: true`); blank and false are counted apart in every report. A line whose flag is `true` is left alone and stays on Link Health as "Line's quote is missing in HubSpot".
- **Which tasks qualify.** A task whose Key1 is a number at or above the cutoff (6000, the cutoff of rule 2). Tasks below the cutoff are never flagged; how many of them carry a quote number that is on no quote is reported. A task whose Key1 is blank or not a number is left alone.
- **A record with no quote number is not an orphan** by this rule and is never flagged.
- **The grace period.** A record is flagged only when HubSpot created it more than `graceHours` (24) ago, so a header that arrives in the same sync, or a little later, is not raced. Younger records are counted as "inside the grace period" and looked at again on later runs. A record whose creation time is unknown counts as inside it.

**The flag.**

| Object | Label | Internal name | Type | Group |
| --- | --- | --- | --- | --- |
| Epicor Quote Line Items | Waiting for quote header | `waiting_for_quote_header` | Single checkbox | Epicor Quote Line Items Information (`epicor_quote_line_items_information`) |
| Epicor Tasks | Waiting for quote header | `waiting_for_quote_header` | Single checkbox | Epicor Tasks Information (`epicor_tasks_information`) |

- **Set** to Yes on an orphan that qualifies, once it is past the grace period.
- **Cleared** (blank, not No) as soon as the record is linked to its quote: the run that links a line or task clears its flag in the same run. It is also cleared when the record no longer qualifies, for example a line whose Quoted flag turned true.
- **For a dashboard or a list:** leave flagged records out with "Waiting for quote header is not equal to Yes" (or "is unknown"). Every record that is not waiting has no value.
- **Link Health.** A flagged record is under the reason `orphan_waiting_for_header`, "Waiting for its quote header (flagged)", in the bucket `expected`: it is listed, and left out of the line's percentage, like a task below the Key1 cutoff. An orphan the flag could not be written on yet is `orphan_flag_pending` or `orphan_flag_failed` (next run). An orphan inside the grace period is `orphan_in_grace` (next run), as before.
- **A line that carries a percent confidence is never written**, to set the flag or to clear it. Jitterbit reads HubSpot list 245 (lines with a percent confidence that were modified in the last 2 days) and writes that confidence to the quote line in Epicor; any write to such a line would put it on that list. Such an orphan is not flagged and is under `orphan_flag_held` (needs decision); a flagged line that got its quote and a percent confidence since keeps its flag. Both are counted in every report ("left untouched because they carry a percent confidence"). Tasks have no such path: no list Jitterbit reads depends on a task being modified.
- **The log.** Every flag set or cleared is a row in `record_flag_changes`: the record, its `line_item_id` or `task_id`, its quote number, the value written, why (`orphan_lines`, `orphan_tasks`, `linked_to_quote`, `no_longer_an_orphan`, `restored`), when and the run. After writing, the run reads its rows back from the database; the counts are in the run (`flag.logged`) and the service log gets one line per record (`flag set`, `flag cleared`, the first 100 of each kind in a run).
- **DRY_RUN.** A dry run writes no flag and no log row; it says how many would be flagged and cleared. Flagging has no mode of its own.
- **At most `maxPerRun` (5000) flag writes per kind and run**; the rest follow on the next run.

**Properties the service owns.** The flag, and the mark on a parts deal the service creates ("Created by cleanup service", see "Parts deals for the backlog"), are properties of the service's own, listed under `ownedProperties` in the mapping. Nothing else writes them. That was checked on 2026-12-16 against the Jitterbit export ("Epicor <--> HubSpot") and the portal's 72 workflows: Jitterbit upserts a line by `line_item_id` with a fixed list of 14 properties and a task by `task_id` with 21, neither list contains the flag, and no workflow sets either property.

- Every run looks the owned properties up before it reads anything. A live run creates one that is missing, as a single checkbox with the choices Yes (`true`) and No (`false`), as the portal's own checkboxes are; a dry run only says it is missing. The same run can then use it.
- A property that exists is never changed. One that exists and is not a checkbox ("unusable"), or that HubSpot refuses to create, is reported in the run, the run completes with errors, and nothing is written to it.
- `preflight` checks them read-only. Missing is not a failure before the first live run.

**The records archived on 2026-12-16.** While archiving ran, 283 lines and 88 tasks were archived. Jitterbit sends every line and task again on its next cycle (every 30 minutes), and HubSpot then creates a new record with the same unique key (`line_item_id`, `task_id`). Its line query only covers lines changed in Epicor on or after 2026-11-01, so older lines do not come back.

- For every archive that is not settled and is older than `orphanArchive.restore.afterMinutes` (60: one full cycle and room), HubSpot is searched for a record that carries its unique key.
- **There is one:** Jitterbit sent it again. The archive is settled as `returned`, with the new record's ID. The archived copy stays in the recycling bin; nothing is done to either record.
- **There is none:** the record is created again with the values it had, the same unique key and the flag set, and the archive is settled as `restored`. HubSpot has no API that takes a record out of the recycling bin (that can only be done by hand in HubSpot), so the new record has a new record ID. The values are read from the archived record in HubSpot, every property that can be written; if HubSpot no longer has it, the values kept in `record_archives` are used, which are the properties the service reads. No association is created: the record had none, and the link rules treat the new record as they treat one Jitterbit creates.
- **Held:** an archived line that carried a percent confidence, or a task that carried a reason code, is not created again (`restoreHoldWhenKnown`), because those values travel on to Epicor. It is counted and listed in every run. None of the 371 archived records carried either.
- **Never twice.** HubSpot refuses a second record with the same unique key, a create that was not answered is not sent again in that run, and a settled archive is not looked at again. If Jitterbit sends a record between the search and the create, HubSpot refuses the create and the next run settles the archive as `returned`.
- What became of each archive is in `record_archives` (`outcome`, `outcome_at`, `live_hubspot_id`, `restored_properties`) and in the archive downloads on the admin page ("What became of it", "Record now", "Settled at"). The flag set on a created record is logged in `record_flag_changes` with the reason `restored`. At most `restore.maxPerRun` (50) records are created in a run. A dry run searches and reads, creates nothing and settles nothing.
- As measured read-only on 2026-12-16 at 1:05 PM Central: of the 283 lines, 268 had come back and 15 had not; of the 88 tasks, 86 and 2. Thirteen of the 15 lines were last changed in Epicor before 2026-11-01. The other two lines (both of quote 8809382, created 2026-12-10) and one of the tasks (created 2026-12-14) are newer and were not sent again either; they are created again like the rest, as they were.
- **Done on 2026-12-16 at 1:22 PM Central**, by the first live run of this build: 268 lines and 86 tasks settled as `returned`; 15 lines and 2 tasks created again with the flag, and 15 and 2 rows read back from the log. Read from HubSpot afterwards: each of the 17 new records carries its old unique key, every writable value of its archived copy and the flag; there is one live record per key; the 17 archived copies are still in the recycling bin; none of the 17 is on a list Jitterbit reads. The run after it found nothing left to settle.

**Archiving, kept behind its switch.** `ORPHAN_LINE_ARCHIVE_MODE` and `ORPHAN_TASK_ARCHIVE_MODE` (or the modes in the mapping) still exist, and stay `report`. In `apply` on a live run the rule archives instead of flagging, and nothing is restored for it:

- **Read again first.** Before a record is archived, it is read from HubSpot again with its associations, and HubSpot is searched for a quote with its number. Only a record that is still an orphan at that moment is archived.
- **What archiving does.** The record goes to HubSpot's recycling bin; its associations go with it. When Jitterbit sends the same line or task again, HubSpot creates a new record with a new record ID (an upsert does not bring the archived record back).
- **The log.** Every archive is a row in `record_archives`: the record ID, its `line_item_id` or `task_id`, its quote number, the reason, every value the service had read of the record, when HubSpot created it, when it was archived and the run. The admin page offers the log as a CSV.
- **A sample.** `ORPHAN_LINE_ARCHIVE_ONLY_IDS` and `ORPHAN_TASK_ARCHIVE_ONLY_IDS`, each a list of record IDs, narrow mode `apply` to those records.

Baseline, from the workflow audit of 2026-12-15: 316 lines with no header (301 with Quoted false, 15 blank) and 96 tasks. On 2026-12-16 at 1:05 PM Central: 307 lines with no header, of which 243 qualify (all with Quoted false) and 64 are quoted; and 95 tasks at or above the Key1 cutoff. Nearly all of them are the records Jitterbit created again that morning, so they are inside the grace period until the morning of 2026-12-17 and are flagged from then on. The 15 lines with a blank Quoted flag are the 15 that did not come back and were created again.

### Parts deals for the backlog

The portal's workflow 1667232532 ("Epicor Quote Parts Inquiry = Yes > Create Parts Inquiry Deal") creates a parts deal when a quote is flagged as a parts inquiry. It takes a quote once and never looks at it again. The audit found that this is not a race: the 1,683 flagged quotes with no deal were all created in the first load of 2025-08-28, and every flagged quote created since September 2025 has its deal. About 1,640 more quotes with no deal are not flagged.

So the rule is a pass over that backlog, and nothing else.

- **Backlog only.** Only a quote created in HubSpot before `backlogCreatedBefore` (`2025-09-01`, 00:00 UTC) can get a deal from the service. A quote created on or after that day never does, whatever its flag: new quotes are the workflow's, so the two cannot both create a deal for one quote. Those quotes stay on Link Health as "quote without a deal" and are counted in the report as "not in the backlog".
- **Flagged against not flagged.** Every quote with no deal is classed: `parts_flag` (the quote's `parts_inquiry_y_n` is Yes: flagged), `parts_line` (not flagged, and a line with its quote number is flagged) or `neither` (not flagged, no parts line). Every report gives the three counts, and flagged against not flagged.
- **Scope is configuration.** `createFor` lists the classes that get a deal. It ships as `["parts_flag"]`, the workflow's own rule; the other classes are reported and get none. `PARTS_DEAL_CREATE_FOR` changes it without a deploy of the mapping.
- **Created closed** (Zach's decision of 2026-12-16), so the backlog does not show up as open pipeline. The stage is decided per quote by the stage rules, `dealProperties.stages`: the first rule whose condition fits the quote.
  - **Closed Won** (`1033270570`) for a quote whose Closed Reason (`closed_reason`) starts with `W`, Epicor's won codes. In the backlog that is `W1` on 433 quotes. No backlog quote carries a status that says it was ordered (`status` is `QUOT` on all of them), so the won reason is the only sign of a win.
  - **Closed Lost** (`1033270571`) for every other quote, with `closed_lost_reason_code` `L18`: the stage and the reason the portal's workflow 1695293054 sets on a parts deal that is 90 days old.
  - **The close date** is the quote's closed date (`closed_date`), else its quote date (`date_quoted`), at noon UTC so that the day reads the same in every US time zone; when the quote has neither, the day the deal is created. A backlog deal therefore counts in the period its quote belongs to, not in the month it was created.
  - The stage is decided again from the quote as HubSpot has it at the moment the deal is created.
  - `PARTS_DEAL_STAGE` (or `dealProperties.dealstage`), when set, is one stage for every deal and takes the place of the stage rules; the close date is then `closeDateDays` (60) after the day the deal is created. The pipeline ships as `707027574` (Parts Pipeline), the workflow's. A stage that the pipeline does not have is refused: nothing is created and the run says so. `preflight` checks the stages, and that `L18` is a choice of `closed_lost_reason_code`.
- **Marked, and guarded.** Every deal the service creates carries the checkbox "Created by cleanup service" (`created_by_cleanup_service`, a deal property the service owns, in the group Deal Information) set to Yes. The mark is part of the request that creates the deal, so no workflow ever sees the deal without it. The check of 2026-12-16 found that a created deal would be carried into Epicor by Jitterbit on the two paths below; Zach decided the same day to keep Epicor untouched and to add an exclusion for marked deals to both workflows himself. Until the mark's property exists and both workflows carry the exclusion, the step creates nothing, whatever `PARTS_DEAL_MODE` says: every run reads the two workflows from HubSpot, read-only, and checks the filter (`partsDeal.marker.exclusions`). Every report, the admin list and `preflight` say which exclusion is missing.
- **The hold** (`partsDeal.hold`) is still a switch of the mapping, and is off as shipped: the guard took its place. Set `hold.active` to `true` with a reason to stop the step whatever the workflows say.
- **What a created deal gets**, mirroring the workflow: the pipeline, the stage and close date above, the quote's name, amount and owner, the workflow's fixed values (`product_group` PARTS, `pricing_type` Firm, `trucking` Customer Pays, `enp_intellectual_property_` true, `deal_source` Epicor OEM Parts Created), the quote number in `quote_num`, and the mark. The deal's text property `quote_number` is never written. The deal is created associated with its quote, with the quote's companies, and with the standard Contacts the quote carries.
- **Existing deals are looked for twice.** Before a deal is proposed or created, HubSpot is asked again whether the quote has a deal by association, and whether any deal carries its quote number in `quote_num`. A quote for which either finds a deal gets none ("a deal was found"); the association rules link it on a later run. A quote whose quote number is blank, not a number, or on more than one Epicor Quote gets none either ("cannot be created").
- **The grace period.** A quote newer than `graceHours` (24) is left for a later run. With the backlog date as shipped no backlog quote is that new; the setting matters if the backlog date is ever moved.
- **A create is sent once.** If HubSpot does not answer, the request is not repeated in that run; the next run looks for the deal first. Every created deal is a row in `parts_deals_created`, with its ID, its quote, its class and every property and association it was created with.
- **A sample.** `PARTS_DEAL_ONLY_QUOTE_IDS`, a list of Epicor Quote record IDs, narrows mode `apply` to those quotes; the other quotes that would get a deal are reported as in mode `report`. A named quote still has to qualify.
- **At most `maxPerRun` (500) deals per run.**
- **The quote does not get `hubspot_deal_id`.** That property is written by workflow 1713001647, which the exclusion keeps from firing for these deals. Link Health does not need it: the quote is linked to its deal by the association, and rule 4 (`header_to_deal_by_quote_number`) finds the deal by the quote number in the deal's `quote_num`. From the run after the deal is created the quote counts as linked, not as a quote without a deal ID.

**The workflows a deal created closed would set off, and what would reach Epicor.** A deal the service creates is a deal like any other to the portal's workflows. The check of 2026-12-16 read the portal's workflows and the Jitterbit export ("Epicor <--> HubSpot") for what a deal created in a closed stage of the Parts pipeline would set off:

| Workflow | Name | Effect on a parts deal created closed |
| --- | --- | --- |
| 1713001647 | Epicor Quote Creates Deal > Write Deal ID Back to Epicor Quote | Would fire for every created deal and write the deal's ID to the quote (`hubspot_deal_id`), which **would reach Epicor**. Kept from firing by the exclusion |
| 1744251267 | Deal = Closed Lost > Update Epicor Quote Status to Lost | Would fire for a deal created in Closed Lost and set Closed Lost = Yes on the quote, which **would reach Epicor**. Kept from firing by the exclusion |
| 560066058 | Update Deal Name | Fires for every created deal that has a company: renames the deal to the company's name and moves the old name to Deal Short Name |
| 1695293054 | Parts Deal Age 90+ Days > Deal Stage = Closed Lost | Sets Closed Lost with reason L18 on a parts deal that is 90 days old and not Closed Won. A deal created in Closed Lost with L18 already carries both; a deal created in Closed Won is left alone |
| 1632151885 | Stage Based Close Date Alert | Enrolls a created deal. No email is expected, because the deal is created with its close date |
| 1632139168 | Close Date (Deals) Monitoring | Does not leave out the closed stages of the Parts pipeline, but looks for a close date that is passing; a close date taken from the quote lies in the past, so no email is expected |
| 1785647671 | Copy Closed Lost Reason Code from Deal to Epicor Quote | Does not fire for a deal in the Parts pipeline |

The two paths into Epicor, both through lists that Jitterbit reads on its own schedule:

- **Every created deal.** Workflow 1713001647 writes the deal's ID to the quote. The quote then enters list 241. Jitterbit reads that list every 2 hours ("Get HubSpot Epicor Quotes From List") and answers with an update of the quote in Epicor ("Update Epicor Quote From HubSpot Epicor Quote": `Erp.Quote` with QuoteNum, CustNum taken from the quote's `customer_uid`, and Company). All 1,679 backlog quotes would take this path.
- **A deal created in Closed Lost.** Workflow 1744251267 sets Closed Lost = Yes on the quote. The quote's Epicor Tasks then enter list 308. Jitterbit reads that list ("Get HubSpot Epicor Tasks From List") and answers with an update of the task in Epicor ("Update Epicor Task From HubSpot Epicor Task": `Erp.Task` with Complete, Conclusion LOSE and ReasonCode). 372 of the 1,246 quotes that would get a Closed Lost deal have tasks, 375 tasks in all.

Both paths start with a workflow that enrolls an Epicor Quote when a deal associated with it meets a filter. Neither is something the service can prevent by itself, so the deals are marked and the two workflows are changed to leave marked deals out. The existing link rules 3 and 4 feed the first path already when they put a quote on a deal, and the second when that deal is Closed Lost; that was so before this change, and the exclusion does not change it for deals the service did not create.

**The exclusion Zach adds, in both workflows.** In HubSpot, Automation > Workflows:

1. Open workflow 1713001647, "Epicor Quote Creates Deal > Write Deal ID Back to Epicor Quote". Its enrollment trigger is one filter group on the associated Deal: "Deal: Record ID is known". Inside that same group, add with AND: Deal property **Created by cleanup service** - **is unknown**. Save, and do not enroll existing records.
2. Open workflow 1744251267, "Deal = Closed Lost > Update Epicor Quote Status to Lost". Its enrollment trigger is one filter group on the associated Deal: "Deal: Deal Stage is any of Closed Lost (Sales Pipeline), Closed Lost (Parts Pipeline)". Inside that same group, add with AND: **Created by cleanup service** - **is unknown**. Save, and do not enroll existing records.

The filter has to be in the group on the associated Deal and joined with AND. In a separate OR group it would let the workflow enroll as before; on the Epicor Quote itself it would not look at the deal. "Is not equal to Yes" (is none of Yes) does the same as "is unknown" and is accepted as well. Lists 241 and 308 need no change: a quote only gets onto list 241 through `hubspot_deal_id`, and a task onto list 308 through its quote's Closed Lost, and with the exclusions neither is written for a marked deal. Workflow 560066058 ("Update Deal Name") renames a created deal to its company's name; it does not reach Epicor, and the same filter on it is optional.

What the service accepts as "the exclusion is in place" (`src/engine/workflowGuard.js`): the workflow is enrolled by a filter; every OR group of that filter contains a group on associated Deals; and that group has a filter on `created_by_cleanup_service` that a marked deal fails ("is unknown", "is none of Yes", "is not equal to Yes", or "is any of No"). A workflow HubSpot does not return, or one that cannot be read, counts as not in place. The service only ever reads workflows.

The list of workflows is `partsDeal.sideEffects` in the mapping and is shown in the Markdown report and on the parts deal list of the admin page; the two that must carry the exclusion are `partsDeal.marker.exclusions`. If the portal's workflows change, edit the lists.

### Confidence check

In the portal the confidence travels in three hops, each a workflow: the deal's dropdown (`confidence_percentage`) to the deal's `percent_confidence`, the deal to its quote, and the quote to its lines. Workflow 1717640222, which copies the deal's value to the quote, only fires when the value changes on the deal. A quote that is linked to its deal afterwards never gets it, so a blank is the common case and a different value the rare one.

The check follows line to Epicor Quote to Deal by the associations and compares, as percentages:

| Exception | Kind | Means |
| --- | --- | --- |
| `quote_blank` | Gap | The deal carries a confidence and the quote carries none |
| `line_blank` | Gap | The deal carries a confidence and the line carries none |
| `quote_differs` | Mismatch | Quote and deal both carry one, and they differ |
| `differs` | Mismatch | Line and deal both carry one, and they differ |
| `deal_blank` | Other | The line carries a confidence and its deal carries none |
| `deals_disagree` | Other | The quote is on more than one deal and the deals carry different confidences. A deal without a confidence does not count: the quote is compared with the deals that carry one |

- **Monitoring only.** Nothing is written to HubSpot in any mode, and no confidence property is ever sent. The check has no mode.
- **Exceptions only.** Records that agree are counted and not listed. Gaps and mismatches are counted apart everywhere: the run summary, the report, the CSV (`kind`), and the two lists on the admin page (quote confidence, line confidence).
- **The deal's confidence** is its dropdown `confidence_percentage`; when that is blank, its `percent_confidence` times 100. The quote carries a fraction (times 100) and the line a percentage. The scales are in `confidenceCheck` in the mapping.
- A line with no quote, a quote with no deal, and a deal with no confidence of its own have nothing to compare (apart from `deal_blank`).
- The exceptions are not Link Health lines: they are in no percentage and not in the totals of the Review page.

### Deal amounts (Item B3)

Zach's decision of 2026-12-15, which replaces the rule of 2026-11-13: the Epicor Quote amount is the source of truth for the amount of the deal the quote is on. When the two differ, the deal amount is set to the quote amount.

- **Closed deals are included.** Won or lost, a deal whose amount differs from its quote is changed like an open one. Every report breaks the differing deals down into open and closed, with how many go up and down and the total change in dollars.
- **No guard on size.** The size of the change does not matter, and the quote does not have to have gained a line.
- **Never to 0** (Zach's decision of 2026-12-16). A deal whose quote amount is 0, while the deal carries another amount, is held with a reason of its own (`quote_amount_zero`) and keeps its amount. A quote amount of 0 does not say what the deal is worth. A quote and a deal that are both 0 are in sync.
- **Every run compares every deal that has an Epicor Quote**, not only the changed ones, so a deal that was out of step before the rule existed is brought in line, and one that someone changes by hand is set back on the next run.
- **Held, not changed, and counted:** a deal with more than one quote (`multiple_quotes`), because there is no one amount to take; a deal whose quote is on more than one deal (`multiple_deals`), for the same reason; and a deal whose quote amount is 0 (`quote_amount_zero`). All three are on the deal amount list with their reason, in "Needs decision". The deals that differ, and their dollar totals, leave the held deals out.
- **Left alone and counted:** a deal whose quote has no amount, or an amount that is not a number.
- **Read again first.** Before a deal is changed, the deal, its quote and the associations between them are read from HubSpot again. A deal that no longer differs, or that has gained a second quote, is not changed.
- **Amount is the only deal property written** by this rule.
- **The log.** Every change is a row in `deal_amount_changes`: the deal, the quote, the amount before and after, whether the deal was closed, when, and the run. The admin page offers it as a CSV. `amount_before` is the value to put back. After a run changed amounts, it reads its rows back from the database: the count is in the run (`logged`, next to the number set), and the service log gets one line per change (`deal amount change logged`, the first 100 of a run).
- **A sample.** `DEAL_AMOUNT_ONLY_DEAL_IDS`, a list of deal record IDs, narrows mode `apply` to those deals; the others that differ are reported as in mode `report`. See "Switching a rule on".
- **At most `maxPerRun` (5000) deals per run.**

What went with the rule of 2026-11-13: the baselines (the last quote amount recorded per quote), the new-line condition, the guard and its three holds, releasing a held change on the admin page, `releaseDealIds`, the catch-up (`backfillInFullRun`, `reconcile --deal-amounts`), and the dry-run projection. The tables `deal_amount_baselines` and `deal_amount_holds` are kept for their history and no longer read or written.

The quote `amount` in this portal is a HubSpot rollup of the associated line amounts. It changes when Jitterbit changes a line, and also when a line is newly associated to its quote, including by this service. With the rule switched on, the deal follows on the first run that sees the new quote amount.

### Switching a rule on

One rule at a time, and only when Zach has said go for it.

1. Read what the rule would do: the last run's report section for it, its CSV, and its list on the admin page. A `reconcile` dry run gives the same for the whole portal.
2. Parts deals: only when Zach has added the exclusion to workflows 1713001647 and 1744251267 (see "Parts deals for the backlog"). The last run's report, the parts deal list on the admin page and `preflight` say whether each exclusion is in place; until both are, `PARTS_DEAL_MODE=apply` creates nothing. The scope and the stages are `partsDeal.createFor` and `partsDeal.dealProperties.stages`. `preflight` also checks the pipeline, the stages, the loss reason and the association types against the portal. Take the sample (step 3) to include a quote that would get a Closed Lost deal and has tasks, and check afterwards that the quote has no `hubspot_deal_id`, that its Closed Lost did not change, and that neither the quote nor its tasks entered list 241 or 308.
3. For a first small sample, name the records. Take a few record IDs from the rule's list or CSV and set them on the service in Railway together with the mode, in one change: `ORPHAN_LINE_ARCHIVE_ONLY_IDS`, `ORPHAN_TASK_ARCHIVE_ONLY_IDS`, `DEAL_AMOUNT_ONLY_DEAL_IDS` or `PARTS_DEAL_ONLY_QUOTE_IDS` (record IDs separated by commas), and the rule's mode variable set to `apply`. While a sample variable is set, the rule writes only the records it names and reports the others exactly as in `report` mode, run after run, so nothing more is written while the sample is checked. A named record still has to qualify: one that is held, in the grace period or already in sync is not written. Check those records in HubSpot and in the log download. The service log has one line per record written, read back from the database (`archive logged`, `deal amount change logged`), and the run's counts include `logged`, the number of rows the database holds for the run.
4. Remove the sample variable and leave the mode at `apply`. The service restarts; from then on every live run applies the rule to every record, up to its `maxPerRun`.
5. To stop: set the mode variable back to `report`, or remove it. Nothing that was written is taken back by that.

### The go-live of 2026-12-16

Zach approved the orphan archive and the deal amount true-up. Both were switched on in production with the service variables in Railway, each with a sample first. Times are Central.

- **9:57 AM.** The hold for a quote amount of 0 was deployed (298 deals held from then on).
- **10:00 AM, orphan sample.** `ORPHAN_LINE_ARCHIVE_MODE` and `ORPHAN_TASK_ARCHIVE_MODE` set to `apply` with 10 line IDs and 10 task IDs as the sample. The run archived those 10 lines and 10 tasks and logged 10 and 10 rows. In HubSpot the 20 records were archived and no other record was modified in that window.
- **10:03 AM, the rest of the orphans and the deal sample.** The orphan samples were removed, and `DEAL_AMOUNT_MODE` set to `apply` with 10 deal IDs (5 open, 5 closed). The run archived 254 more lines and 76 more tasks, and set the 10 deal amounts. Each of the 10 amounts in HubSpot equals the planned amount, and each old amount is in the log.
- **10:07 AM, the rest of the deals.** The deal sample was removed. The run set 1,495 more deal amounts, 1,505 in all, and logged every one. Read back from HubSpot afterwards: all 1,505 deals carry the planned amount, and the 838 held deals (50 with more than one quote, 490 whose quote is on more than one deal, 298 whose quote amount is 0) are unchanged. Net change of the 1,505: +$30,272,910.04.
- **What was not expected.** The Epicor integration created the archived tasks again within 2 minutes and the archived lines within 4, as new records: 85 of the first 86 tasks and 249 of the first 264 lines by 10:08 AM, and 85 of 87 tasks and 260 of 280 lines by 10:32 AM. The new records are inside the grace period for 24 hours and would then be archived again. See "What archiving does" above.
- **10:30 AM, company links.** The two company link rules were deployed (see the next section). The first run created 191 task links and 55 Epicor Contact links. Read back from HubSpot: all 246 records are on the planned company with the planned association type, and on no second company. The same run archived 5 lines that had left the grace period and set 2 deal amounts of new deals; both rules now run in every run.
- **12:18 PM, archiving stopped.** Zach chose to flag orphans instead of archiving them. `ORPHAN_LINE_ARCHIVE_MODE` and `ORPHAN_TASK_ARCHIVE_MODE` were set back to `report`. In all 283 lines and 88 tasks had been archived. `DEAL_AMOUNT_MODE` stays `apply`. The flag, and the restore of the archived records that did not come back, are described under "Orphan lines and tasks".
- **1:20 PM, the flag.** The build with the flag was deployed. Its first run created the three properties (`waiting_for_quote_header` on Epicor Quote Line Items and on Epicor Tasks, `created_by_cleanup_service` on deals), read every line and task in full once, flagged the one line and the one task that were past the grace period (both of quote 8809438), and created again the 15 lines and 2 tasks that had not come back, flagged. Nothing was archived and no deal was created: both workflows were read and neither carried the exclusion yet. The run at 1:50 PM wrote nothing more: 16 lines and 3 tasks carried the flag and counted as Expected in Link Health; 243 lines and 93 tasks were inside the grace period.
- **How the database log was checked.** The production database was not queried directly. The service reads its own log rows back after writing; the counts (`logged`) and one line per record are in the service log in Railway, and the admin page offers the logs as downloads.
- A removed variable does not restart the service in Railway; a changed one does. The samples were therefore taken off together with the next variable change, and the deal sample by setting it to an empty value, which the service reads as no sample.

### Undoing

- **An archived line or task:** the service settles each one itself: it is either back as a new record Jitterbit sent, or created again by the service (see "The records archived on 2026-12-16"). `record_archives` and the archive download say which, with the ID of the record that stands for it now. The archived copy stays in HubSpot's recycling bin for 90 days; do not restore it from there by hand, or there are two records with one unique key.
- **A flag:** clear the checkbox on the record. While the record is an orphan past the grace period the next live run sets it again; to stop flagging altogether, remove `flagProperty` from `orphanArchive.lines` and `orphanArchive.tasks` in the mapping.
- **A created parts deal:** delete the deal in HubSpot, by its ID from `parts_deals_created`. Set `PARTS_DEAL_MODE` to `report` first, or the next run creates it again.
- **A changed deal amount:** set the deal's amount back to `amount_before` from `deal_amount_changes`. Set `DEAL_AMOUNT_MODE` to `report` first, or the next run sets it to the quote amount again.

## Company links for Epicor Tasks and Epicor Contacts

Added 2026-12-16. Two link rules of the same kind as rules 1 to 6: add-only, they respect `DRY_RUN`, and they need no mode of their own. They run with the other association rules in every run.

| Rule | From | Key | Association type |
| --- | --- | --- | --- |
| `tasks_to_company` | Epicor Task | task `customer_id` = company `customer_uid`: Epicor's customer ID (CustID) | 121 (122 is the reverse direction) |
| `contacts_to_company` | Epicor Contact | Epicor Contact `custnum` = company `epicor_customer_number`: Epicor's customer number (CustNum) | 143 (144 is the reverse direction) |

- **Why two different keys.** A company carries both: `customer_uid` (CustID) is unique, `epicor_customer_number` (CustNum) is on two companies for 12 customers, a parent account and its customer for the most part. A task carries both keys, and wherever both find one company they find the same one; the unique one is used, which is also the key of the portal's workflow "Associate Epicor Task to Company" (1685642588). An Epicor Contact carries only the customer number (`custid` is blank on every contact), the key of the portal's switched-off workflow 1775419435.
- **Never a second company.** A task or contact that is already on a company, but not on the one its key names, is held with a reason and nothing is added (`ifAssociatedElsewhere: "skip"`). In the portal these are mostly records linked to the parent account of their customer. Reasons `task_on_other_company` and `contact_on_other_company`, both "Needs decision".
- **Ambiguous matches are held.** A customer number on more than one company: the contact is held with `customer_number_on_multiple_companies` and nothing is chosen. A customer ID on more than one company would be held the same way (`customer_on_multiple_companies`); the portal has none.
- **Left alone.** A task with no customer ID (`task_customer_id_blank`, expected: these tasks name no customer) and a contact with no customer number or `0` (`contact_customer_number_blank`). A key no company carries: `task_company_missing`, `contact_company_missing`.
- **Nothing else follows from these links.** No workflow of the portal and no list that Jitterbit reads is triggered by a task or an Epicor Contact being associated with a company (checked 2026-12-16).

Read-only against the real portal on 2026-12-16: `preflight` passes with both rules (the keys, and types 121 and 143 in these directions), and a full `reconcile` dry run gave these counts.

| | Epicor Tasks | Epicor Contacts |
| --- | --- | --- |
| Records | 13,130 | 7,248 |
| Already on the company their key names | 10,966 | 6,957 |
| **Would be linked** | **191** | **55** |
| Held: on a different company | 158 | 42 |
| Held: customer number on two companies | 0 | 193 (11 customer numbers) |
| No key on the record | 1,815 | 1 |
| Key that no company carries | 0 | 0 |

The customer number is on two companies for 12 customers; Epicor Contacts carry 11 of those numbers. The first live run, at 10:30 AM Central the same day, created exactly these 191 and 55 links.

## Changes from the client review of 2026-12-02

Three changes. The property names were confirmed against a full read of the portal on 2026-12-02: `key1` on Epicor Task (label "Key1"), `quote_number` on Epicor Quote, and `quote_num` on Deal (label "Quote Num", a number). The Deal property `quote_number` (label "Quote Number", text, blank on every deal) is not read and not written.

### Epicor Tasks with a Key1 below 6000 are not evaluated

Rule 2 (`tasks_to_header`) has `skipBelow: { "property": "taskKey", "cutoff": 6000 }`, and `objects.quoteTask.properties.taskKey` is `key1`.

- **Skipped:** a task whose `key1`, with outer spaces removed, is a plain number below the cutoff. `5999` is skipped, `5999.9` is skipped, `0` is skipped.
- **Evaluated as before:** `6000` and above, a blank `key1`, and a `key1` that is not a plain number (`WL-10-8809127`, `5,999`, `1e3`). So a task with a real problem is not hidden because its Key1 is missing or odd.
- **What skipped means.** The task is not matched and not read again from HubSpot, and no association is created for it. It is not counted under "No match found", "Blank Epicor ID", "More than one match" or "Left on another record". Since 2026-12-14 it is in the bucket Expected of Link Health (`task_key1_below_cutoff`): left out of the percentage, and listed on the Review page under that bucket, with "No action", so the number can be checked. Associations it already has are left exactly as they are. The service never removes an association.
- **Where the count is.** Run report: a line under the association counts ("Tasks to header: N of the M record(s) checked were skipped and not evaluated, because key1 is a number below 6000; ...") and the one-line run summary in the log and in alerts. Admin page: a line under Last run, and in Link health the chip "Expected" with "N expected and left out of the percentage" next to the record count. Stored with the run (`runs.summary`: `rules[].skipped`, `rules[].skip`, `health[].skipped`) and logged (`rule processed`, `link health`). "Records checked" is still every task; skipped plus the other columns add up to it.
- **The cutoff.** 6000 in the mapping. The environment variable `TASK_KEY1_CUTOFF` (a number, 0 or more) takes its place when set; `TASK_KEY1_CUTOFF=0` skips nothing. Deleting `skipBelow` from the rule also evaluates every task again.
- **The first run after the deploy** reads every Epicor Task again once, because `key1` was not among the properties copied before (see "The first run after this change is deployed" under Item B2 for how that works). Nothing is skipped on a Key1 the service has not read.

The portal read of 2026-12-02 found 1,828 tasks with a numeric `key1` below 6000 and 9 with a blank `key1`; the 9 stay in the evaluation.

### The quote number on the deal ID rule's unmatched list

Rule 3 (`header_to_deal`, quote `hubspot_deal_id` = deal record ID) has `listQuoteNumber: true`. Every quote that rule could not link is listed with its Epicor quote number (`quote_number`, the property that was already mapped):

- on the Review page, under the quote's link;
- in the list's CSV download, as a new last column "Quote number". The six existing columns (`record ID, HubSpot link, Reason, ID on the record, Detail, On the list since`) are unchanged and in the same order;
- in the run report's unresolved CSV, in its existing `quote_number` column.

It applies to all of that rule's lists (no match, no ID, held, failed), and to that rule only: every other list and download is as it was. A quote whose quote number is blank has an empty cell.

### The quote number is written onto the deal

Step 7 of a run (`dealQuoteNumber`), after the associations and the deal amounts.

- **What is written.** The quote's `quote_number` into the deal's `quote_num`. Nothing else on the deal, and no association is created, changed or removed by this step.
- **When.** Only when both hold: the deal is associated with exactly one Epicor Quote, and `quote_num` on the deal is blank. It makes no difference whether this run made the association, an earlier run did, the HubSpot workflow did, or a person did: every deal that has an Epicor Quote is looked at on every run, so deals that were already associated are filled in on the first live run after the deploy.
- **Never overwritten.** A deal whose `quote_num` holds anything at all is not written. If the value is the number of one of the deal's quotes, there is nothing to do. If it is a different number, the deal is held for review ("already carries a different number") and left as it is. `0` on a deal counts as a value.
- **More than one quote.** A deal with two or more Epicor Quotes and a blank `quote_num` is held for review ("more than one Epicor Quote"): the service does not choose. A deal with two quotes that already carries the number of one of them is in order and is not held.
- **Other cases.** A quote whose own quote number is blank or `0` has nothing to write; the deal is left alone and counted under "Left alone" in the report, not held. A quote number that is not a number (`quote_num` only takes numbers) is held for review ("quote number is not a number"). Closed deals are written like open ones: the quote number is a reference, not an amount.
- **Checked against HubSpot before writing.** The staging copy is only used to leave out the deals that already carry their quote's number. For every other deal the service reads the deal, its Epicor Quote associations and those quotes from HubSpot again and decides on what it reads, so a number someone typed in a minute ago is not overwritten.
- **Dry run.** Nothing is sent. The report gives the number that would be written and lists the deals that would be held.
- **Held deals** are on the admin page under Review, "Deal quote numbers", with the reason, and in the run's `-deal-quote-numbers.csv`. They are settled in HubSpot and leave the list on the next live run.
- **Every write is on record** in `deal_quote_number_writes` (deal, quote, value, time, run) and can be downloaded from the same Review page. To undo a write, clear `quote_num` on the deals in that list; note that the service will fill it in again unless `dealQuoteNumber.enabled` is `false`.
- **A write HubSpot refuses** is counted as failed, makes the run finish "completed with errors" (an alert goes out), and is tried again on the next run. `--limit <n>` caps the writes of one run at n deals.
- **To switch it off:** `dealQuoteNumber.enabled: false` in the mapping, and deploy. `DRY_RUN=true` stops it together with every other write.

What it changes for matching. The quote number rule (rule 4) matches quote `quote_number` to deal `quote_num`. A quote that was associated with a deal by hand, with neither its deal ID nor a typed quote number leading there, was counted in Link health as matching no deal; after the write its quote number leads to its deal and it counts as linked from the next run on. Quotes that have no deal at all are not affected: there is no deal to write on, so they stay on the "no match" list of rule 4 until a deal carries their number or their deal ID is filled in. The portal read of 2026-12-02 found about 4,487 associated deals with one quote and a blank `quote_num` (these are written on the first live run) and 44 associated deals that carry a different number (these are held).

Two things to know before the first live run. Writing `quote_num` counts as a modification of the deal in HubSpot (last modified date; any HubSpot workflow that is triggered by `quote_num` changing will fire for those deals). And the service learns of an association made in HubSpot by a person or a workflow from its staging copy, which is refreshed in full every `FULL_REFRESH_HOURS` (24), so a deal associated by hand can wait up to that long for its quote number; associations the service makes itself are handled in the same run.

## Changes of 2026-12-22

Two things, both from Becky Schnur's questions of that day and Zach's decisions on them.

### A task with no quote number that is on the quote its Key1 names counts as linked

Link Health listed 1,815 Epicor Tasks under "Task has no quote number" (Needs decision) and asked for a quote number to be added in Epicor. 1,810 of them were already associated in HubSpot with exactly one Epicor Quote, the one whose `quote_number` equals the task's `key1`. They are the "Win or Lose" tasks (`task_id` like `WL-10-8735566`) of the quotes loaded on 2025-08-28: Epicor sends `0` as their quote number (`quote_id`), and their Key1 is the quote number. The rule only looked at `quote_id`, so it saw no quote number and stopped.

Rule 2 (`tasks_to_header`) now has `linkedWithoutKey: { "from": "taskKey", "to": "quoteNumber" }`.

- **Counts as linked:** a task whose `quote_id` is blank or `0`, that HubSpot has associated with an Epicor Quote whose `quote_number` equals the task's `key1`. It is healthy in Link Health (reason `linked`), it is not on the Review list, and nobody is asked to do anything.
- **Stays under `task_quote_number_blank` (Needs decision):** a task with no quote number whose `key1` is blank, whose `key1` is the number of no quote in HubSpot, or that is not associated with the quote its `key1` names (associated with another quote, or with none). On 2026-12-22 that is 5 tasks, all with a blank `key1`. The title and the action of the reason were reworded: they no longer read as if a quote number had to be added in Epicor.
- **Nothing is written.** Key1 is only used to recognise an association that exists. The service never creates an association by Key1, and never removes one. A task with a quote number is matched on it as before, and the Key1 cutoff (below 6000: skipped) comes first, as before.
- **HubSpot decides.** A task with no quote number whose Key1 names a quote is read from HubSpot in every run until the staging copy has it on that quote, so a link made by hand counts on the next run. After that it is read again when the task changes and on the full refresh (every `FULL_REFRESH_HOURS`, 24), like any linked record; a task taken off its quote by hand is back under Needs decision after that.
- **The first run after the deploy** reads the associations of these tasks once (about 1,800 tasks, two batch requests): before the change the service never read the associations of a task with no quote number.
- **Where the count is.** Run report: a line under the association counts ("Tasks to header: N record(s) with a blank Epicor ID count as linked, because ..."); they are in the column "already associated". Admin page: a line with the last run. Service log: `linkedWithoutKey` in the line `rule processed`.
- **In production (2026-12-22, Central).** The build went live at 1:09 PM and ran at once (run `aba503da`, status ok): 1,810 tasks counted as linked, 5 still without a quote number, no association created by the rule. Link Health, Epicor Task to Epicor Quote: Needs decision 1,815 before, 5 after; healthy 11,263 of 11,281. The next run at 1:39 PM was the daily full refresh, which reads every association from HubSpot again (run `8b0c8a3c`, status ok): 1,810 and 5 again, healthy 11,265 of 11,282. The 5 are the tasks with a blank `key1` (`WL-10-8736454`, `WL-10-8735687`, `WL-10-8735310`, `WL-10-1924495`, `WL-10-8736274`).

### Lines Epicor no longer sends: 63 archived by hand

Jitterbit never removes a line from HubSpot: a line deleted in Epicor stops arriving, and its record keeps its last values. The quote total in HubSpot (`amount` on the Epicor Quote) is a rollup of the lines' amounts, and the deal amount true-up follows it, so a deleted line inflates both.

HubSpot alone cannot tell a deleted line from an unchanged one, with one exception. Since 2026-12-15 Jitterbit writes `quoted` on every line it sends. A line whose Epicor change date (`epicor_last_updated`) is on or after 2026-11-01, the start of Jitterbit's line query, and that has no `quoted` value, has not been returned by Epicor since. On 2026-12-22 there were 63 such lines on 6 quotes, $83,765.02 in line amounts, none with a percent confidence.

Zach decided to archive them without waiting for a check in Epicor. This was done by hand with the HubSpot API on 2026-12-22 at 12:38 PM Central, not by the service: each line was read again first, only a line that still met all three conditions was archived, and every value of every line was written to a log beforehand (in the project store, `internal/deleted-line-archive-2026-12-22.md`). The lines of one quote (8809275) were archived first and read back before the rest.

| Quote | Lines archived | Their amount | Quote total before | Quote total after | Deal | Deal amount before | Deal amount after |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 8809011 | 28 (lines 3 to 30) | $43,787.14 | $158,051.14 | $114,264.00 | 68700141596 | $158,051.14 | $114,264.00 |
| 8809136 | 1 (line 2) | $12,000.00 | $12,000.00 | $0.00 | 68392439150 | $12,000.00 | $12,000.00, held |
| 8809215 | 17 (lines 2 to 18) | $12,094.15 | $32,001.15 | $19,907.00 | 68851643465 | $32,001.15 | $19,907.00 |
| 8809234 | 15 (lines 2 to 16) | $468.73 | $21,457.73 | $20,989.00 | 69192597900 | $21,457.73 | $20,989.00 |
| 8809275 | 1 (line 2) | $240.00 | $673.00 | $433.00 | 69395293749 | $673.00 | $433.00 |
| 8809382 | 1 (line 6) | $15,175.00 | $135,854.00 | $120,679.00 | 70101591064 | $135,854.00 | $120,679.00 |
| **Total** | **63** | **$83,765.02** | | | | | |

- **The quote totals** dropped within 10 seconds of each archive, by exactly the amount of the archived lines.
- **The deal amounts** were set by the service's next run (12:54 PM, run `e8413dd3`): five deals, $71,765.02 down in all, each change logged in `deal_amount_changes`. The sixth, deal 68392439150 of quote 8809136, was not set to 0: a quote amount of 0 is held (`quote_amount_zero`, 299 held deals became 300), so it keeps $12,000 and is on the Review list for a person to decide.
- **No archived line came back.** Checked at 12:54 PM, 1:07 PM and 1:42 PM, after three service runs and two Jitterbit cycles (1:03 PM, and 1:33 to 1:37 PM, when Jitterbit created 11 new lines on other quotes): none of the 63 record IDs is a live record, no live line carries one of their `line_item_id` values, and the six quote totals and deal amounts are as in the table. The service's full read of 1:39 PM found the 63 lines gone (63 marked missing in its copy) and created none again. A line comes back only if Epicor sends it again, and then it is a line Epicor has.
- **Epicor, Jitterbit and the lists.** Nothing was written to Epicor or Jitterbit. An archive is not a property write, so no line entered list 245. The six quotes were modified by the change of their total, so those with a deal ID are on list 241 for 5 days, as after any change of a line price; Jitterbit then sends their quote number, customer and company to Epicor, no amounts.
- **Line 8809382-6** is one of the lines the service created again on 2026-12-16 (see "Orphan lines and tasks"). It is archived again, this time for good unless Epicor sends it.

The service has no step for this yet. The archives are not in `record_archives`, so the restore step does not create the lines again. The plan for finding such lines from now on is a "last seen" date that Jitterbit writes on each line (the steps for Zach are in the project store, `docs/jitterbit-line-last-seen.md`); the service side is built once that property exists.

## Link Health reasons

Agreed on 2026-12-14. The aim: every Link Health line reads 100% healthy, or every gap says why and who acts.

Every record a rule looks at gets exactly one **reason code** per line (a line is a pair of record types, such as Epicor Quote to Deal, however many rules link them). Each reason is in one **bucket**, has an **owner** and an **action** sentence. All of that is in `config/mapping.json` under `linkHealth`, so the buckets can change without a code change.

| Bucket | Means | Owner as shipped | In the percentage |
| --- | --- | --- | --- |
| `healthy` | Linked to the record its ID names | No one | Counted, as healthy |
| `expected` | Left out by agreement; nothing to fix | No one | Left out |
| `fix_in_epicor` | The value on the record is wrong or missing in Epicor | Industrious (Epicor) | Counted, as not healthy |
| `fix_in_hubspot` | Something is missing or duplicated in HubSpot | Industrious (HubSpot) | Counted, as not healthy |
| `needs_decision` | The service will not choose; a person decides | Industrious, with PatchOps | Counted, as not healthy |
| `next_run` | Nothing to do: the service fixes it on its next live run | The service | Counted, as not healthy |

The percentage of a line is `healthy / (records - expected)`, rounded down to one decimal. The owners are roles, not names; replace them in `linkHealth.buckets.<bucket>.owner` (or per reason, `linkHealth.reasons.<code>.owner`) with the people who act.

### Reason, bucket, owner and action

As shipped. `{...}` in an action is filled in from the record: any property key of the record's object in the mapping (for an Epicor Quote: `quoteNumber`, `customerNumber`, `customerId`, `dealId`, `shipTo`, `quoteContactNumber`, `partsInquiry`), `key` (the ID the rule matches on), `targets` (the record IDs the ID matches), `parents` (the record IDs it is associated with), `fromLabel`, `toLabel`, `cutoff`, and for the deal lists `dealId`, `quoteNumbers`, `dealValue`, `from` and `to`.

| Reason code | Means | Bucket | Owner | Action |
| --- | --- | --- | --- | --- |
| `linked` | Linked | Healthy | No one | No action. |
| `skipped` | Left out by the rule | Expected | No one | No action. |
| `orphan_waiting_for_header` | Waiting for its quote header (flagged) | Expected | No one | No action. This {fromLabel} carries quote number {quoteNumber}, which is on no {toLabel} yet: Epicor sends the quote only once it is quoted. The record carries the flag 'Waiting for quote header'; the service links it and clears the flag as soon as the quote arrives. |
| `task_key1_below_cutoff` | Task Key1 is below the cutoff | Expected | No one | No action. Tasks whose Key1 is below {cutoff} are left out by agreement. |
| `task_customer_id_blank` | Task names no customer | Expected | No one | No action. This task carries no customer ID, so there is no company to link it to. |
| `no_id` | No ID on the record | Fix in Epicor | Industrious (Epicor) | Add the missing ID ({key}) to this {fromLabel} in Epicor. |
| `no_match` | The ID matches no record | Fix in Epicor | Industrious (Epicor) | No {toLabel} carries {key}. Check the ID on this {fromLabel} in Epicor, and that the {toLabel} reached HubSpot. |
| `deal_id_not_a_record_id` | HubSpot deal id is not a record id | Fix in Epicor | Industrious (Epicor) | Correct or clear the HubSpot deal id on quote {quoteNumber} in Epicor. |
| `deal_id_not_found` | HubSpot deal id points at no deal (deleted, or never a deal) | Fix in Epicor | Industrious (Epicor) | Correct or clear the HubSpot deal id on quote {quoteNumber} in Epicor. |
| `quote_contact_number_blank` | Quote names no contact (contact number blank or 0) | Fix in Epicor | Industrious (Epicor) | Add the contact to the quote in Epicor. |
| `quote_customer_number_blank` | Quote has no customer number | Fix in Epicor | Industrious (Epicor) | Add the customer to quote {quoteNumber} in Epicor. |
| `contact_not_in_hubspot` | Contact number not found for the customer | Fix in Epicor | Industrious (Epicor) | Quote {quoteNumber} names contact {quoteContactNumber} of customer {customerNumber}, and no Epicor Contact carries that number. Correct the contact on the quote in Epicor, or check that the contact syncs to HubSpot. |
| `contact_on_other_ship_to` | Contact exists only on another ship-to | Fix in Epicor | Industrious (Epicor) | Contact {quoteContactNumber} of customer {customerNumber} exists only on another ship-to than the one on quote {quoteNumber} ({shipTo}). Correct the contact or the ship-to on the quote in Epicor. |
| `customer_has_no_epicor_contacts` | Customer has no Epicor Contact in HubSpot | Fix in Epicor | Industrious (Epicor) | Customer {customerNumber} has no Epicor Contact in HubSpot. Check that the customer's contacts exist in Epicor and sync to HubSpot. |
| `line_quote_missing` | Line's quote is missing in HubSpot | Fix in Epicor | Industrious (Epicor) | Quote {quoteNumber} is not in HubSpot. Check the quote in Epicor so that it syncs to HubSpot. |
| `line_quote_number_blank` | Line has no quote number | Fix in Epicor | Industrious (Epicor) | Add the quote number to this quote line in Epicor. |
| `task_quote_missing` | Task's quote is missing in HubSpot | Fix in Epicor | Industrious (Epicor) | Quote {quoteNumber} is not in HubSpot. Check the quote in Epicor so that it syncs to HubSpot. |
| `ic_code_customer_id_blank` | IC code has no customer ID | Fix in Epicor | Industrious (Epicor) | Add the customer to this IC code in Epicor. |
| `contact_customer_number_blank` | Epicor Contact has no customer number | Fix in Epicor | Industrious (Epicor) | This Epicor Contact carries no customer number, so there is no company to link it to. Check the contact in Epicor. |
| `quote_without_deal` | Quote has no deal | Fix in HubSpot | Industrious (HubSpot) | Create the deal for this quote. |
| `quote_company_missing` | Quote's customer has no company | Fix in HubSpot | Industrious (HubSpot) | Create or sync the company for customer number {customerNumber} in HubSpot: no company carries customer ID {customerId} (quote {quoteNumber}). It usually means the customer never reached HubSpot. |
| `quote_customer_id_blank` | Quote has no customer ID, so no company | Fix in HubSpot | Industrious (HubSpot) | Quote {quoteNumber} carries no customer ID, so it has no company. Check that customer number {customerNumber} reached HubSpot and that the quote carries its customer ID. |
| `task_company_missing` | Task's customer has no company | Fix in HubSpot | Industrious (HubSpot) | Create or sync the company for customer ID {customerId} in HubSpot: no company carries it. It usually means the customer never reached HubSpot. |
| `contact_company_missing` | Epicor Contact's customer has no company | Fix in HubSpot | Industrious (HubSpot) | Create or sync the company for customer number {customerNumber} in HubSpot: no company carries it. It usually means the customer never reached HubSpot. |
| `ic_code_company_missing` | IC code's customer has no company | Fix in HubSpot | Industrious (HubSpot) | Create or sync the company for customer {customerId} in HubSpot: no company carries that Epicor customer ID. It usually means the customer never reached HubSpot. |
| `quote_number_on_multiple_quotes` | Quote number is on more than one Epicor Quote | Fix in HubSpot | Industrious (HubSpot) | Quote number {quoteNumber} is on more than one Epicor Quote record ({targets}). Remove or merge the duplicate in HubSpot. |
| `customer_on_multiple_companies` | Customer ID is on more than one company | Fix in HubSpot | Industrious (HubSpot) | Customer ID {customerId} is on more than one company ({targets}). Merge the duplicate companies in HubSpot. |
| `contact_duplicate` | Duplicate Epicor Contact records | Fix in HubSpot | Industrious (HubSpot) | More than one Epicor Contact carries contact {quoteContactNumber} of customer {customerNumber} ({targets}). Remove the duplicate in HubSpot. |
| `multiple_matches` | The ID matches more than one record | Needs decision | Industrious, with PatchOps | More than one {toLabel} carries {key} ({targets}). Decide which one is right, then make the ID unique or link the right one by hand. |
| `linked_elsewhere` | Linked to a different record | Needs decision | Industrious, with PatchOps | This {fromLabel} is linked to {toLabel} {parents}, not to the one its ID matches ({targets}). Decide which one is right. |
| `orphan_archive_proposed` | No quote in HubSpot: would be archived | Needs decision | PatchOps | No action for Industrious. This {fromLabel} carries quote number {quoteNumber}, which is on no {toLabel}. Only used when archiving is switched on in place of the flag; archiving was stopped on 2026-12-16. |
| `orphan_flag_held` | No quote in HubSpot, and the flag is not set | Needs decision | PatchOps | This {fromLabel} carries quote number {quoteNumber}, which is on no {toLabel}, and it carries a percent confidence. The service does not flag it: any write to such a line puts it on the list Jitterbit reads to update Epicor. Decide by hand what to do with it. |
| `parts_deal_proposed` | Backlog quote has no deal: a parts deal would be created | Needs decision | PatchOps | No action for Industrious. Quote {quoteNumber} is in the backlog of quotes without a deal. The service creates a parts deal for it once creating is switched on (PARTS_DEAL_MODE); until then it only reports it. |
| `parts_deal_skipped` | Backlog quote has no deal and one cannot be created for it | Needs decision | Industrious, with PatchOps | Quote {quoteNumber} has no deal and the service does not create one: its quote number is blank, not a number, or on more than one Epicor Quote. Correct the quote, or create the deal by hand. |
| `line_confidence_differs` | Confidence mismatch: line and deal differ | Needs decision | Industrious, with PatchOps | This line carries confidence {lineConfidence} and its deal {dealIds} carries {dealConfidence} (quote {quoteNumber}). Check which is right. |
| `line_confidence_blank` | Confidence gap: the deal has one and the line has none | Needs decision | Industrious, with PatchOps | Deal {dealIds} carries confidence {dealConfidence} and this line carries none. The confidence reaches a line through its quote ({quoteNumber}), and the quote only gets it when it changes on the deal: set the confidence on the deal again, or accept the gap. |
| `deal_confidence_blank` | Line has a confidence and the deal has none | Needs decision | Industrious, with PatchOps | This line carries confidence {lineConfidence} and its deal {dealIds} carries none (quote {quoteNumber}). Decide which is right. |
| `quote_confidence_blank` | Confidence gap: the deal has one and the quote has none | Needs decision | Industrious, with PatchOps | Deal {dealIds} carries confidence {dealConfidence} and quote {quoteNumber} carries none, so its lines get none. The deal's confidence is only copied when it changes on the deal: set it on the deal again, or accept the gap. |
| `quote_confidence_differs` | Confidence mismatch: quote and deal differ | Needs decision | Industrious, with PatchOps | Quote {quoteNumber} carries confidence {quoteConfidence} and its deal {dealIds} carries {dealConfidence}. Check which is right. |
| `deal_confidences_disagree` | The quote's deals carry different confidences | Needs decision | Industrious, with PatchOps | Quote {quoteNumber} is on more than one deal ({dealIds}) and they carry different confidences ({dealConfidence}). Decide which deal the quote belongs to. |
| `deal_amount_differs` | Deal amount differs from the quote: would be set | Needs decision | PatchOps | No action for Industrious. Deal {dealId} carries {from} and its quote {quoteNumbers} carries {to}. The service sets the deal amount once the true-up is switched on (DEAL_AMOUNT_MODE); until then it only reports it. |
| `deal_amount_multiple_quotes` | Deal has more than one quote: amount not set | Needs decision | Industrious, with PatchOps | Deal {dealId} has more than one quote (quote numbers {quoteNumbers}), so the service does not choose an amount. Decide which quote the deal belongs to, or set the amount by hand. |
| `deal_amount_multiple_deals` | Quote is on more than one deal: amount not set | Needs decision | Industrious, with PatchOps | Quote {quoteNumbers} is on more than one deal, so the service does not set its amount on deal {dealId}. Decide which deal the quote belongs to. |
| `deal_amount_quote_zero` | Quote amount is 0: deal amount not set | Needs decision | Industrious, with PatchOps | Quote {quoteNumbers} carries an amount of 0 and deal {dealId} carries {from}, so the service does not set the deal amount to 0. Decide which is right, then correct the quote amount in Epicor or the deal amount by hand. |
| `deal_has_multiple_quotes` | Deal has more than one quote and no quote number | Needs decision | Industrious, with PatchOps | Deal {dealId} has more than one quote (quote numbers {quoteNumbers}). Decide which quote number the deal should carry and set quote_num on the deal in HubSpot. |
| `deal_quote_number_differs` | Deal carries a different quote number | Needs decision | Industrious, with PatchOps | Deal {dealId} carries quote_num {dealValue}, which is not the number of its quote ({quoteNumbers}). Decide which is right, then correct quote_num on the deal or the association. |
| `quote_number_not_numeric` | Quote number is not a number | Needs decision | Industrious, with PatchOps | Quote number {quoteNumbers} is not a number, so it cannot be written to quote_num on deal {dealId}. Decide whether the quote number is right in Epicor. |
| `unclassified` | No reason is mapped for this record | Needs decision | PatchOps | PatchOps adds a reason for this case to the mapping. |
| `task_on_other_company` | Task is on a different company | Needs decision | Industrious, with PatchOps | This task is linked to company {parents}, not to the company its customer ID {customerId} names ({targets}). The service leaves it as it is. Decide which company is right; if both are, add the second one by hand. |
| `contact_on_other_company` | Epicor Contact is on a different company | Needs decision | Industrious, with PatchOps | This Epicor Contact is linked to company {parents}, not to the company its customer number {customerNumber} names ({targets}). The service leaves it as it is. Decide which company is right; if both are, add the second one by hand. |
| `customer_number_on_multiple_companies` | Customer number is on more than one company | Needs decision | Industrious, with PatchOps | Customer number {customerNumber} is on more than one company ({targets}), so the service does not choose one. Decide which company this record belongs on and link it by hand, or take the number off the company that should not carry it. |
| `quote_number_on_multiple_deals` | Quote number is on more than one deal | Needs decision | Industrious, with PatchOps | Quote number {quoteNumber} is on more than one deal ({targets}). Decide which deal the quote belongs to, then clear the quote number on the other deals or link the quote by hand. |
| `deal_link_unconfirmed` | Quote is on a deal that neither ID confirms | Needs decision | Industrious, with PatchOps | Quote {quoteNumber} is on deal {parents}, but the quote carries no HubSpot deal id and the deal does not carry its quote number. Decide whether it is the right deal, then set the quote number on the deal or the HubSpot deal id on the quote in Epicor. |
| `contact_tie_before_cutover` | Contact exists at customer level and on the ship-to; quote is before the cutover | Needs decision | Industrious, with PatchOps | Decide which Epicor Contact quote {quoteNumber} should carry, the customer-level one or the ship-to one ({targets}), then link it to the quote in HubSpot. |
| `contact_tie_no_quote_date` | Contact exists at customer level and on the ship-to; quote has no usable date | Needs decision | Industrious, with PatchOps | Decide which Epicor Contact quote {quoteNumber} should carry, the customer-level one or the ship-to one ({targets}), then link it to the quote in HubSpot. |
| `task_quote_number_blank` | Task has no quote number and is not on the quote its Key1 names | Needs decision | Industrious, with PatchOps | This task has no quote number, and it is not linked to a quote that its Key1 names. Decide whether it belongs to a quote. If it does, link it to that quote in HubSpot, or add the quote number to the task in Epicor; if it does not, nothing is needed. |
| `link_pending` | Not linked yet, and it can be | Next run | The service | No action. The service links it on its next live run. |
| `link_failed` | HubSpot refused the link | Next run | PatchOps | No action for Industrious. The service tries again on its next run; PatchOps looks at the error if it stays. |
| `orphan_in_grace` | No quote in HubSpot yet: inside the grace period | Next run | The service | No action. This {fromLabel} is newer than the grace period; its quote may still arrive. It is looked at again once the grace period has passed. |
| `orphan_archive_pending` | No quote in HubSpot: being archived | Next run | The service | No action. The service archives this {fromLabel} on a coming live run. |
| `orphan_archive_failed` | HubSpot refused the archive | Next run | PatchOps | No action for Industrious. The service tries again on its next run; PatchOps looks at the error if it stays. |
| `orphan_flag_pending` | Waiting for its quote header: the flag is being set | Next run | The service | No action. This {fromLabel} carries quote number {quoteNumber}, which is on no {toLabel} yet. The service sets the flag 'Waiting for quote header' on a coming live run. |
| `orphan_flag_failed` | HubSpot refused the flag | Next run | PatchOps | No action for Industrious. The service tries again on its next run; PatchOps looks at the error if it stays. |
| `parts_deal_in_grace` | Quote has no deal yet: inside the grace period | Next run | The service | No action. Quote {quoteNumber} is newer than the grace period. It is looked at again once the grace period has passed. |
| `parts_deal_pending` | Backlog quote has no deal: a parts deal is being created | Next run | The service | No action. The service creates a parts deal for quote {quoteNumber} on a coming live run. |
| `parts_deal_created` | Parts deal created in this run | Next run | The service | No action. The service created a parts deal for quote {quoteNumber}; the next run counts the quote as linked. |
| `parts_deal_exists` | A deal for the quote was found in HubSpot | Next run | The service | No action. HubSpot already has a deal for quote {quoteNumber}; the next run links it or counts the quote as linked. |
| `parts_deal_failed` | HubSpot refused the parts deal | Next run | PatchOps | No action for Industrious. The service tries again on its next run; PatchOps looks at the error if it stays. |
| `deal_amount_pending` | Deal amount differs from the quote: being set | Next run | The service | No action. The service sets deal {dealId} to {to} on a coming live run. |
| `deal_amount_failed` | HubSpot refused the deal amount | Next run | PatchOps | No action for Industrious. The service tries again on its next run; PatchOps looks at the error if it stays. |
| `merged_deal_link_pending` | HubSpot deal id points at a merged deal; the surviving deal is not linked yet | Next run | The service | No action. The HubSpot deal id on quote {quoteNumber} is a deal that was merged; the service links the surviving deal ({targets}) on its next live run. |
| `deal_quote_number_pending` | Deal is getting the quote number written | Next run | The service | No action. The service writes quote number {quoteNumber} onto deal {parents}; the run after that counts the quote as linked. |

`no_id`, `no_match`, `multiple_matches`, `linked_elsewhere`, `link_pending`, `link_failed` and `skipped` are the general reasons: a rule outcome that has no reason of its own in `rules[].reasons` gets one of them, so a rule added later is classified from its first run. `unclassified` is what a record shows when its reason code is not in the mapping; it should never have records in it.

### Which reason a record gets

| The record | Reason |
| --- | --- |
| Epicor Task with `key1` a number below 6000 | `task_key1_below_cutoff` (Expected) |
| Epicor Task with no quote number (`quote_id` blank or `0`) that HubSpot has on the quote whose `quote_number` equals its `key1` | `linked` (Healthy), from 2026-12-22 |
| Epicor Task with no quote number that is not on such a quote: `key1` blank, `key1` on no quote, or not associated with the quote `key1` names | `task_quote_number_blank` (Needs decision) |
| Quote with a blank `hubspot_deal_id` and no deal association, parts inquiries included | `quote_without_deal` |
| Quote with a blank `hubspot_deal_id` that has a deal, where the deal does not carry its quote number | `deal_link_unconfirmed`; `deal_quote_number_pending` when this run writes the number onto that deal |
| Quote whose `hubspot_deal_id` is not a number (text, a URL, a number with a decimal point) | `deal_id_not_a_record_id` |
| Quote whose `hubspot_deal_id` is a number that is no deal: deleted, or never a deal | `deal_id_not_found` |
| Quote whose `hubspot_deal_id` is a deal that was merged into another | Healthy when the quote is on the surviving deal; `merged_deal_link_pending` (Next run) when it is not, and a live run adds that link |
| Quote number typed on more than one deal | `quote_number_on_multiple_deals` |
| Quote dated before the cutover date, or without a usable date, whose contact number exists at customer level and on its ship-to | `contact_tie_before_cutover`, `contact_tie_no_quote_date` |
| Deal with more than one quote whose amount differs; deal whose quote is on more than one deal; deal whose quote amount is 0 | `deal_amount_multiple_quotes`, `deal_amount_multiple_deals`, `deal_amount_quote_zero` (Needs decision). On the deal amount list, not on a line |
| Deal whose amount differs from its one quote | `deal_amount_differs` while the rule is in `report` mode (Needs decision, owner PatchOps); `deal_amount_pending` when it is being set |
| Quote whose contact number is blank or `0` | `quote_contact_number_blank` |
| Quote whose customer ID matches no company, or is blank | `quote_company_missing`, `quote_customer_id_blank`. The action names the customer number |
| Quote line or task whose quote is not in HubSpot, and that qualifies as an orphan (line: Quoted false or blank; task: Key1 6000 or above) | `orphan_waiting_for_header` once it carries the flag (Expected); `orphan_in_grace` while it is newer than the grace period; `orphan_flag_pending` until a live run has set the flag, `orphan_flag_failed` when HubSpot refused it; `orphan_flag_held` for a line with a percent confidence (Needs decision, owner PatchOps). `orphan_archive_proposed`, `orphan_archive_pending` and `orphan_archive_failed` only when a rule archives instead of flagging |
| Quote line whose quote is not in HubSpot and whose Quoted flag is true; task whose quote is not in HubSpot and whose Key1 is not a number | `line_quote_missing`, `task_quote_missing` (Fix in Epicor), as before |
| Backlog quote with no deal, in a class that gets a deal | `parts_deal_proposed` while the rule is in `report` mode (Needs decision, owner PatchOps); `parts_deal_in_grace`, `parts_deal_pending`, `parts_deal_exists`, `parts_deal_skipped` as the step finds |
| Line or quote whose confidence is blank or different from its deal's | The six confidence reasons, on the two confidence lists; they are not Link Health lines and are in no percentage |
| Anything a live run can still link | `link_pending` |

**One primary reason per record and line.** The line Epicor Quote to Deal has two rules (deal ID, then quote number). Each rule gives the quote an outcome, and the line takes one of them, in this order: held for review, linked, about to be linked, link refused by HubSpot, and last no match or no ID. No match and no ID weigh the same, and between equals the earlier rule speaks, the deal ID rule before the quote number rule. So a quote is healthy when a rule found it linked and no rule holds it. A hold speaks before a link: a quote whose number is typed on more than one deal is `quote_number_on_multiple_deals` also when its deal ID links it to one of them.

**Parts inquiries.** A parts inquiry without a deal is a gap like any other quote without one (`quote_without_deal`, Fix in HubSpot). `parts_inquiry_y_n` is read with the quote and shown as the column "Parts inquiry" on every list and CSV of Epicor Quotes, and as `parts_inquiry` in the gaps CSV, so they can be filtered. It is used for nothing else. The property is optional in the mapping: if the portal does not have it under that name the column is empty and the run goes on; `preflight` says so.

### Merged deals

When two deals are merged in HubSpot, the surviving deal lists the record IDs merged into it (`hs_merged_object_ids`), and a quote in Epicor may still carry one of the old IDs.

- **Matching.** The deal ID rule matches a quote's `hubspot_deal_id` to a deal's record ID, and also to the IDs a deal lists as merged into it. A quote that carries a merged ID is matched to the surviving deal.
- **The read.** After the deals are copied into staging, the deal IDs on quotes that match no staged deal and no merged ID are read from HubSpot by ID, at most 2000 per run (`rules[].resolveMerged.maxLookups`). What comes back is copied into staging before the rules run: the surviving deal when HubSpot answers a merged ID with it, or the deal itself when staging was behind. This is part of the ingest of every run, live and dry; it is a read.
- **The result.** A quote that is already on the surviving deal is healthy. One that is not is `merged_deal_link_pending`: a live run adds the association to the surviving deal (nothing is removed), a dry run reports it.
- **IDs HubSpot does not return** are `deal_id_not_found`. They are remembered in `merged_lookups` and read again once per `FULL_REFRESH_HOURS` (24), so a few hundred dead IDs do not cost a read at every run, and a deal restored from the recycling bin is noticed within a day.
- **What cannot be told apart.** A deleted deal and a number that never was a deal look the same from HubSpot, so both are `deal_id_not_found` with the same action. A merged deal that HubSpot does not resolve (see "Tested and not tested") would also end there.
- The run report has a line for the read ("Merged records (header_to_deal): N ID(s) ... were read from HubSpot by ID ...") and for the quotes matched through a merge. To switch it off, remove `resolveMerged` from the rule.

### Changing a bucket, an owner or an action

Edit `linkHealth` in `config/mapping.json` and deploy. No code change. The admin page shows the change at once, for the records already on the lists, because the bucket, owner and action are looked up when a page is shown; reports use it from the next run.

- Move a reason: change `linkHealth.reasons.<code>.bucket` to one of the six bucket names. For example, to treat quotes without a deal as expected: `"quote_without_deal": { "bucket": "expected", ... }`; they then leave the percentage.
- Change who acts: `linkHealth.buckets.<bucket>.owner`, or `owner` on one reason.
- Change the sentence: `linkHealth.reasons.<code>.action`.
- Give a rule outcome another reason: `rules[].reasons.<outcome>` (and add the code under `linkHealth.reasons` if it is new).
- The six buckets themselves are fixed, `linked` must stay in `healthy`, and the mapping is refused at start when a reason names a bucket that does not exist or a rule names a reason that is not listed.

### What changed for existing lists

- **More is listed.** Skipped tasks (Expected), quotes that name no contact (Fix in Epicor) and records a limited run left for the next one (Next run) are on the Review lists now. They were counted before and not listed.
- **Fewer rows per record.** A quote with no deal was on two lists (no deal ID, quote number on no deal) and is on one. The unresolved CSV of a run report is unchanged and still has one row per rule.
- **The percentages go down where records had no ID.** A record without an ID was left out of the percentage; it now counts, in the bucket of its reason. That is the point of the change: the line reads 100% only when nothing is left to do.
- **The first run after the deploy** reads every Epicor Quote and every Deal in full once, because `parts_inquiry_y_n` and `hs_merged_object_ids` were not among the properties copied before, and it makes the merged-deal read for every deal ID staging cannot place. Rows on the Review list from before the deploy get their reason on the first live run; until then they show "Not classified yet".

## What is not in this build

- **Anything in Epicor or Jitterbit.** Item B4 and the Jitterbit mappings that feed the Item B2 fields are handled outside this service.
- **Removing contact associations.** Item B2 is add-only; the cleanup command exists but is switched off.
- **Linking quotes to standard HubSpot Contacts.** Only the Epicor Contact custom object is linked.
- **Workflow changes.** Turning off the existing HubSpot association workflows is a manual step after validation.
- **The repository and the Railway project** are not part of the build, but both now exist: repository `patch-ops-llc/industrious-data-patcher`, Railway project `industrious-data-patcher` in the PatchOps workspace. See "Deploying to Railway".
- **Mapping editing in the admin page.** A later phase in the spec.

## Tested and not tested

Tested: the automated suite (`npm test`) against an in-memory stand-in for the HubSpot API, on the embedded Postgres and on a Postgres 16 server through the `pg` driver. It covers the shipped mapping against a stand-in laid out like the Industrious portal, the command line end to end in its own process (including the service, the health check, the admin page and alerts through local stand-ins for Resend and Slack), migrations, the admin page's sign-in and form protections, changing and recovering the admin password, link health (per kind of record, in dry and live runs, with the two deal rules counted once), and "Sync now" and the schedule (through the real service in dry run, and the scheduler with pausing, interval changes and runs by hand). A copy of the portal's records and associations (read on 2026-11-12) was loaded into the stand-in and the service run against that copy. The suite also covers the Review pages (the lists, paging, record links, CSV downloads, text shown as text, no call to HubSpot). The admin page, including link health, the password change, "Sync now" and the schedule, was checked in Chrome at desktop and phone widths against a local dry run with the stand-in HubSpot; the Review pages were checked the same way against a local live run with the stand-in. Read-only against the real portal: `preflight` passes, and a full `reconcile` dry run was made on 2026-11-13.

Epicor Quote to Epicor Contact (added 2026-11-24) is covered by the automated suite: the decision for one quote (blank and `0` contact numbers, `0` kept as a ship-to, ship-to case, customer-level only, ship-to only, both on either side of the cutover, each tie policy for dated and for undated quotes, duplicate contacts, each unmatched reason, the quote date formats), releasing the held ties by switching the tie policy, whole dry and live runs against the stand-in with the shipped mapping (type 148, nothing removed, a second run changes nothing), the run report and its CSV, Last run, Link health, the Review lists and their CSV downloads, the names shown next to a contact, `preflight`, migration 007 on an empty database and on one at migration 006, and the one-time full re-read. Read-only against the real portal on 2026-11-24, with GET requests only: `preflight` passes on the shipped mapping (both custom objects, every mapped property, the display properties `name`, `firstname`, `lastname` and `email`, and type 148 in the direction Epicor Quote to Epicor Contact, with 147 the reverse); the Epicor Contact schema was read for its display properties; and `date_quoted` was read on every Epicor Quote, where it is either blank or written `YYYY-MM-DDTHH:MM:SS`, a form the service reads. No run of this rule, dry or live, has been made against the real portal.

The changes of 2026-12-02 are covered by the automated suite, against the stand-in with the shipped mapping. Key1 cutoff: 5999 skipped and 6000 evaluated, blank and non-numeric Key1 evaluated, skipped tasks not counted as no match, no ID or held, not on the review list and leaving it when they were, their associations untouched, the counts in the run report, the run summary, Last run and Link health, the cutoff from the mapping and from `TASK_KEY1_CUTOFF`, and the one-time full re-read of the tasks. Unmatched export: the quote number as the last column of the deal ID rule's CSV with the six existing columns unchanged, in the run report's CSV, on the page, and absent from every other rule's download. Deal quote numbers: written for a newly made association and for associations that were already there, held for more than one quote and for a different value, a value on the deal never overwritten (including one typed in after the staging copy was read), nothing sent in a dry run, `quote_num` and no other property written, a second run writing nothing, a refused write retried, `--limit`, the Review page and its two CSV downloads, the write record, and migration 008. None of the three has been run against the real portal, dry or live: the property names `key1` and `quote_num` and the counts quoted above come from the portal read of 2026-12-02, which was not made from this repository, and `preflight` has not been run since `key1` was added to the mapping.

Link Health reasons (added 2026-12-14) are covered by the automated suite, against the stand-in with the shipped mapping: every reason and its bucket, owner and action as shipped; a mapping that moves a reason to another bucket, and the mappings that are refused; the percentage (healthy over everything except expected, rounded down); a quote with no deal counted once on its line; each deal ID case (blank, not a record ID, no such deal, merged with the quote on the survivor, merged with the quote not on it) in a dry and a live run; the read of merged deals in the ingest path, with nothing but reads in a dry run and the one added association in a live run; the IDs HubSpot does not return remembered and not read again the next run; a portal without the two optional properties; lines, tasks, companies, IC codes and contacts; the bucket counts and filtered lists on the admin page; the reason, owner and action columns on the lists and in every CSV with the earlier columns unchanged; the gaps CSV; and migration 009. Not verified against the real portal, because nothing was read from it for this change: that `parts_inquiry_y_n` is the property's name on Epicor Quote and what its values look like (the service only displays it); that `hs_merged_object_ids` is filled on merged deals; and that reading a merged deal's old ID returns the surviving deal. Both properties are optional in the mapping, so a name the portal does not have does not stop a run: the Parts inquiry column stays empty, or merged deals are not followed and those quotes read `deal_id_not_found`. Run `preflight` after the deploy to see which of the two the portal has.

The checks and write rules of 2026-12-15 are covered by the automated suite, against the stand-in with the shipped mapping. For each write rule: as shipped a live run writes nothing and reports; with the mode on, a dry run writes nothing and a live run writes; the log row of every write; the read of HubSpot just before a write; a refused write; a second run that writes nothing more. Orphans: Quoted false, blank and true, blank counted apart from false, the Key1 cutoff with the count below it, the grace period, a header that arrives later, a record sent again after it was archived, lines and tasks switched on separately. Parts deals: the three classes, flagged against not flagged, the backlog day, scope and stage from the settings, no stage and a wrong stage, the two checks for an existing deal, every property and association of a created deal, `quote_number` never written, a create that gets no answer sent once only. Confidence: gap apart from mismatch for quotes and for lines, the scales, a quote on two deals, a portal without the properties, nothing written. Deal amounts: open and closed deals, a change to 0 and a large change applied, the two holds, the open and closed breakdown with the dollar change, `--deal-amounts` refused. Also the report sections and the four CSVs, the admin page (Link health, Review, the four lists with their filters and CSV downloads, the four log downloads, signed out), the mapping checks, `preflight`, and migration 010. The admin pages of the rules were looked at in Chrome at desktop and phone widths against a local live run with the stand-in, in report mode and with the rules switched on.

The changes of 2026-12-16 (flag, restore, mark and guard) are covered by the automated suite, against the stand-in with the shipped mapping. Owned properties: missing in a dry run, created by a live run as a single checkbox and used in the same run, never created twice, one that is not a checkbox, one HubSpot refuses. The flag: set after the grace period, not set inside it, kept, cleared in the run that links the record and when the record no longer qualifies, never written on a line with a percent confidence (to set or to clear), nothing written in a dry run, a refused write, the log rows and their read-back, the bucket `expected` in Link Health. Restore: too early, a record Jitterbit sent again, a record created again with the values from the recycling bin and from the log, the same unique key, the flag, no association, held for a percent confidence or a reason code, a key Jitterbit sends between the search and the create, a key archived twice, the cap, a failed create, never twice, nothing while a rule archives. Parts deals: the mark in the create request, nothing created without the property or with an exclusion missing in either workflow, a workflow that is missing or cannot be read, the filter shapes the guard accepts and refuses, the sample, a quote without `hubspot_deal_id` counted as linked on the next run with no write to the quote or its tasks, and the hold switch. Also the report sections, the admin pages and downloads, the mapping checks, `preflight`, and migration 011.

The task rule change of 2026-12-22 is covered by the automated suite, against the stand-in with the shipped mapping: a task with no quote number that is on the quote its Key1 names is linked and healthy, in a dry run and a live run; one that is on no quote, on another quote, has a blank Key1 or a Key1 that names no quote stays under Needs decision; no association is created by Key1 and none is removed; a link removed in HubSpot puts the task back on the list and one added takes it off; a mapping without the option lists every such task as before; the mapping mistakes that are refused; the counts in the run report, the log and on the admin page. The archive of the 63 lines was done by hand and read back from HubSpot; it is not a service step and has no test.

Read-only against the real portal on 2026-12-15, with read requests only (GET, search and batch read; 538 requests, no write): `preflight` passes on the shipped mapping, including `quoted`, the confidence properties, the Parts Pipeline and the association types a parts deal is created with; and a full `reconcile` dry run was made with every rule as shipped. It found 316 orphan lines (301 with Quoted false, 15 blank; 264 older than the grace period, 52 inside it) and 96 orphan tasks at or above the cutoff (79 and 17), with 1,828 more below the cutoff; 3,244 quotes with no deal (1,679 flagged, 1,565 not), of which 2,178 are backlog (1,679 flagged, 499 not) and 1,066 were created since; 1,382 quotes and 2,296 lines with a confidence gap, and 3 quotes and 10 lines with a mismatch; and 1,802 deals whose amount differs from their one quote (199 open, 1,603 closed), with 540 more held. These figures move every day; the run report has the current ones.

The changes of 2026-12-16 are covered by the automated suite, against the stand-in with the shipped mapping. Deal amounts: the hold for a quote amount of 0, and the sample. Orphans: the sample, and the read-back of the log. Parts deals: the stage rules (won, lost with the loss reason, the close date from the closed date, the quote date or the run day, the stage decided from the quote as HubSpot has it when the deal is created), the hold in report and when apply is asked for, the mapping checks, and `preflight` with the stages and the loss reason. Company links: tasks by customer ID and Epicor Contacts by customer number, type 121 and 143, a record on another company held, a customer number on two companies held, blank keys, each reason and its action, a second run that writes nothing, and `preflight`.

In production on 2026-12-16 the orphan archive and the deal amount update ran against the real portal for the first time, each with a sample first; see "The go-live of 2026-12-16". That an upsert by Jitterbit on an archived record creates a new record rather than restoring the old one was seen there. Read-only against the real portal on the same day: `preflight` and a full `reconcile` dry run with the two company link rules and the parts deal stage rules; and, at 1:05 PM Central, `preflight` and a full `reconcile` dry run of the flag, the restore and the guard, against a local copy of the staging database that was given the 371 archives as HubSpot's recycling bin lists them. It found the three owned properties missing (a live run creates them), 243 orphan lines that qualify, all inside the grace period, 95 orphan tasks with 1 past it, 268 of 283 archived lines and 86 of 88 archived tasks back as new records, 15 lines and 2 tasks to create again with their values readable from the recycling bin, and both workflows without the exclusion, so that no parts deal would be created.

Not tested: creating a parts deal in the real portal; the batch create request of that rule has only ever been sent to the stand-in. The two paths from a created deal into Epicor were read from the portal's workflows, its lists and the Jitterbit export, not tried; the same goes for the exclusion that closes them, which is checked on a first sample of about 10 deals once Zach has added it. Creating the three properties, setting the flag, and creating a line or task with the unique key of an archived record ran in the real portal on 2026-12-16 at 1:20 PM Central and were read back (see "The go-live of 2026-12-16"); clearing the flag has not happened there yet, because no flagged record has been linked. Also not tested: a live `reconcile` from the command line against the real portal; delivery through the real Resend API or a real Slack webhook; `docker-compose.yml`.
