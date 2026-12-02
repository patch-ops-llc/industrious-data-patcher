# Runbook: Industrious association cleanup middleware

For whoever operates the service after go-live. It covers the schedule, where to look, how alerting works, what to do when something goes wrong, and how to ask for another object or mapping.

The service works only in HubSpot. It does not connect to Epicor or Jitterbit. If records are missing from HubSpot altogether (for example quotes with no line records), that is a Jitterbit load problem and this service cannot fix it; it will link the records when they arrive.

## Schedule

- The service makes one run every `RUN_INTERVAL_MINUTES` (default 30) until the schedule is saved on the admin page. From then on the page's schedule applies and the variable is ignored.
- **Changing it:** sign in to the admin page and use the Schedule box. Choose how often from the list (every 15 or 30 minutes, every hour, every 2, 4, 6 or 12 hours, once a day) and press "Save schedule". It takes effect straight away, with no redeploy, and is kept across restarts and deploys. The interval is counted from the start of one run to the start of the next. There are no times of day and no cron expressions.
- **Pausing it:** untick "Run on a schedule" and save. The run in progress, if any, finishes; no other run starts by itself, also not after a restart or deploy, until the box is ticked again. The page and the log line `service starting` (`schedule: paused`) say so. A paused service notices nothing in HubSpot, so do not leave it paused by accident.
- **Running one now:** "Sync now" on the admin page starts the same run the schedule makes, at once, in the service's mode: a dry run while `DRY_RUN` is not `false`, live after go-live. The page follows the run and shows its result under Last run when it finishes. It works while the schedule is paused. The next scheduled run comes one interval after it started.
- Runs never overlap. If a run takes longer than the interval, the next one starts when it finishes, and "Sync now" is refused while a run is in progress.
- A run copies the records created or modified in HubSpot since the previous run (minus a five-minute overlap) into the staging database, then matches every record in staging. A record that misses an association on one run is picked up on the next.
- Once every `FULL_REFRESH_HOURS` (default 24) a run copies everything again and re-reads every association from HubSpot. This is what notices records deleted or merged in HubSpot and associations removed by hand.
- A run also copies an object in full when the mapping names a property its last full copy did not read (the first run after a deploy that adds a property, for example). That happens once per added property; the run after it is incremental again.

## Railway setup

| Setting | Value |
| --- | --- |
| Services | The middleware (from the repository) and a PostgreSQL database |
| Start command | `node src/cli.js start` |
| Pre-deploy command | `node src/cli.js migrate`; creates or updates the tables before each deploy |
| Health check path | `/healthz` |
| Health check timeout | 120 seconds |
| Restart policy | On failure, at most 10 retries |
| Draining time | 120 seconds |
| Overlap time | 0 seconds |
| Replicas | 1 |
| Variables | `DATABASE_URL=${{Postgres.DATABASE_URL}}`, `HUBSPOT_PRIVATE_APP_TOKEN`, `ADMIN_PASSWORD`, `DRY_RUN`, and the alert settings. Optional: `CONTACT_QUOTE_CUTOVER_DATE` and `CONTACT_QUOTE_TIE_POLICY` (see "Epicor Quote to Epicor Contact"), `TASK_KEY1_CUTOFF` (see "The client review changes of 2026-12-02"). See `.env.example` |
| Public domain | Needed for the admin page |

The start command, pre-deploy command, health check, restart policy, draining time and overlap time are settings on the middleware service in Railway, not files in the repository. Railway has deprecated `railway.json` (Config as Code) and ignores it on new services, so the repository has none. If the service is ever recreated, enter these values by hand in the service's settings before the first deploy; without them a deploy runs with no pre-deploy step and no health check.

`DRY_RUN` controls whether the service's runs write, scheduled or started with "Sync now". Leave it unset or `true` to watch what the service would do; set it to `false` to go live.

On a deploy the old copy is told to stop and is given two minutes to finish its current run. If a run is cut off, its lock is taken over after `RUN_LOCK_STALE_MINUTES` (15); until then live runs report `skipped`.

## Where to look

- **Admin page** (the service's public address): link health (how many records of each type are linked to the record their ID matches, with the share as a percentage), status and counts of the last run, "Sync now", the schedule, alert settings, test alert, and changing the page's password. Under **Review**: the records that are held for review, unmatched or without an ID, per kind of record, each with a link that opens it in HubSpot and a CSV download, the deal amount changes the guard holds, which can be released there, and the deals whose quote number the service did not write ("Deal quote numbers"), with a download of every quote number it has written. The lists are as the last live run left them.
- **Service log:** JSON lines in Railway under the service. Each run logs `run started`, one `rule processed` line per association with its counts, a `quote contacts processed` line for Epicor Quote to Epicor Contact (`evaluated`, `skippedBlankOrZero`, `alreadyLinked`, `linked` or `wouldLink`, `heldForReview`, `unmatched`, `cutoverDate`, `tiePolicy`), one `link health` line per kind of record (`records`, `withKey`, `linked`, `pending`, `failed`, `held`, `noMatch`, `noKey`, and for Epicor Task to Epicor Quote `skipped` and `skip`), `deal amounts processed`, `deal quote numbers processed` (`dealsWithQuote`, `inSync`, `written` or `planned`, `heldCount`, `heldByReason`, `failed`), and `run finished` with the status. The `rule processed` line of `tasks_to_header` carries `skipped` and `skip` (the property and the cutoff).
- **Last report:** `node src/cli.js report` in a shell on the service (`railway ssh`), or `report <run id>` for an earlier run.
- **Staging database** (Railway's data view, or any Postgres client):

```sql
-- the last 20 runs
SELECT started_at, mode, dry_run, status, error FROM runs ORDER BY started_at DESC LIMIT 20;

-- link health as the last finished run found it (the same figures as on the admin page)
SELECT h->>'fromLabel' AS records_of, h->>'toLabel' AS linked_to, h->>'records' AS records, h->>'withKey' AS with_id,
       h->>'linked' AS linked, h->>'noMatch' AS no_match, h->>'held' AS held, h->>'noKey' AS no_id
FROM (SELECT summary FROM runs WHERE finished_at IS NOT NULL AND jsonb_typeof(summary->'health') = 'array' ORDER BY started_at DESC LIMIT 1) r,
     jsonb_array_elements(r.summary->'health') h;

-- what is waiting for a person, by association and reason
SELECT rule_id, status, count(*) FROM review_items WHERE resolved_at IS NULL GROUP BY 1, 2 ORDER BY 1, 2;

-- quotes held because their quote number is on more than one deal
SELECT hubspot_id, match_key, detail FROM review_items
WHERE rule_id = 'header_to_deal_by_quote_number' AND status = 'multiple_targets' AND resolved_at IS NULL;

-- Epicor Quote to Epicor Contact: quotes held for review, with why and the candidate contacts
SELECT hubspot_id AS quote_id, context->'quote'->>'quoteNumber' AS quote_number, context->>'reason' AS reason,
       context->'quote'->>'dateQuoted' AS date_quoted, detail, first_seen_at,
       (SELECT string_agg(c->>'id' || ' (' || (c->>'role') || CASE WHEN (c->>'linked')::boolean THEN ', on the quote' ELSE '' END || ')', ', ')
        FROM jsonb_array_elements(context->'candidates') c) AS candidates
FROM review_items
WHERE rule_id = 'quote_to_epicor_contact' AND status = 'multiple_targets' AND resolved_at IS NULL ORDER BY first_seen_at;

-- Epicor Quote to Epicor Contact: unmatched quotes, by reason
SELECT context->>'reason' AS reason, count(*) FROM review_items
WHERE rule_id = 'quote_to_epicor_contact' AND status = 'no_target' AND resolved_at IS NULL GROUP BY 1 ORDER BY 2 DESC;

-- Epicor Quote to Epicor Contact: the counts of the last finished run
SELECT r.started_at, r.dry_run, rule->'quoteContact' AS counts
FROM (SELECT started_at, dry_run, summary FROM runs WHERE finished_at IS NOT NULL AND jsonb_typeof(summary->'rules') = 'array' ORDER BY started_at DESC LIMIT 1) r,
     jsonb_array_elements(r.summary->'rules') rule
WHERE rule->>'id' = 'quote_to_epicor_contact';

-- quotes with more than one deal (Item B3 does not update either deal)
SELECT from_id AS quote_id, count(*) AS deals, string_agg(to_id, ', ') AS deal_ids
FROM staging_associations
WHERE from_object_type = '2-45361208' AND to_object_type = 'deals'
GROUP BY from_id HAVING count(*) > 1;

-- deal amount changes held for review by the guard (still open)
SELECT deal_id, header_id AS quote_id, amount_before AS deal_amount, amount_after AS quote_amount, reasons, first_held_at,
       released_at, released_amount  -- set when the change was released on the admin page and waits for a live run
FROM deal_amount_holds WHERE resolved_at IS NULL ORDER BY first_held_at;

-- quotes that gained a line recently: read again on every run, and an amount change still reaches the deal
SELECT header_id AS quote_id, amount AS recorded_quote_amount, new_lines_until
FROM deal_amount_baselines WHERE new_lines_until > now() ORDER BY new_lines_until;

-- held changes that came off the list, and how
SELECT deal_id, header_id AS quote_id, amount_before, amount_after, resolution, resolved_at,
       released_at  -- set: it was released on the admin page and applied for released_amount
FROM deal_amount_holds WHERE resolved_at IS NOT NULL ORDER BY resolved_at DESC;

-- Epicor Tasks skipped because key1 is a number below the cutoff, per run (the last 10 runs)
SELECT r.started_at, r.dry_run, rule->>'sources' AS tasks_checked, rule->>'skipped' AS skipped, rule->'skip'->>'cutoff' AS cutoff,
       rule->>'noTarget' AS no_match, rule->>'missingKey' AS no_id
FROM (SELECT started_at, dry_run, summary FROM runs WHERE finished_at IS NOT NULL AND jsonb_typeof(summary->'rules') = 'array' ORDER BY started_at DESC LIMIT 10) r,
     jsonb_array_elements(r.summary->'rules') rule
WHERE rule->>'id' = 'tasks_to_header' ORDER BY r.started_at DESC;

-- which tasks those are, from the staging copy (change 6000 if the cutoff was changed)
SELECT hubspot_id, properties->>'key1' AS key1, properties->>'quote_id' AS quote_id FROM staging_records
WHERE object_key = 'quoteTask' AND missing_since IS NULL
  AND btrim(properties->>'key1') ~ '^[+-]?([0-9]+([.][0-9]*)?|[.][0-9]+)$' AND btrim(properties->>'key1')::numeric < 6000;

-- quotes the deal ID rule could not match, with their quote number
SELECT hubspot_id AS quote_id, context->'quote'->>'quoteNumber' AS quote_number, match_key, detail, first_seen_at FROM review_items
WHERE rule_id = 'header_to_deal' AND status = 'no_target' AND resolved_at IS NULL ORDER BY first_seen_at;

-- deals whose quote number the service did not write, and why
SELECT hubspot_id AS deal_id, status AS reason, match_key AS quote_num_on_the_deal, detail, context->'quotes' AS quotes, first_seen_at
FROM review_items WHERE rule_id = 'deal_quote_number' AND resolved_at IS NULL ORDER BY status, first_seen_at;

-- the counts of the deal quote number step in the last finished run
SELECT started_at, dry_run, summary->'dealQuoteNumber'->>'dealsWithQuote' AS deals_with_a_quote, summary->'dealQuoteNumber'->>'inSync' AS already_there,
       summary->'dealQuoteNumber'->>'written' AS written, summary->'dealQuoteNumber'->>'planned' AS would_be_written,
       summary->'dealQuoteNumber'->>'heldCount' AS held, summary->'dealQuoteNumber'->'heldByReason' AS held_by_reason, summary->'dealQuoteNumber'->>'failed' AS failed
FROM runs WHERE finished_at IS NOT NULL AND summary ? 'dealQuoteNumber' ORDER BY started_at DESC LIMIT 1;

-- every quote number the service wrote onto a deal (the list to undo from)
SELECT written_at, run_id, deal_id, header_id AS quote_id, property, quote_number FROM deal_quote_number_writes ORDER BY written_at DESC, deal_id;

-- every association the service created in the last day
SELECT rule_id, from_id, to_id, created_at FROM association_actions
WHERE result = 'created' AND created_at > now() - interval '1 day';
```

Run status values:

| Status | Meaning |
| --- | --- |
| `ok` | Finished. Records without a match are not errors; they are matched again on every run. |
| `completed_with_errors` | Finished, but HubSpot rejected some writes. Those records are tried again next run. |
| `failed` | Could not finish (HubSpot or the database unreachable, token rejected, daily API limit). Nothing is lost; the next run covers the same ground. |
| `skipped` | Another live run was in progress. |

Why a record was not associated (`review_items.status`, and the unresolved CSV of a report):

| Reason | Meaning | What happens |
| --- | --- | --- |
| `no_target` | No record with that Epicor ID exists in HubSpot. For the quote number rule: the quote has no deal at all. For Epicor Quote to Epicor Contact: no Epicor Contact carries the quote's contact number for its customer at customer level or on its ship-to (`context.reason` says whether the number exists on another ship-to, is not on that customer, or the customer has no contacts) | Matched again every run; linked when the other record arrives |
| `missing_key` | The Epicor ID on the record is blank (or `0`). Not used for Epicor Quote to Epicor Contact: a quote whose contact number is blank or `0` names no contact, is counted as skipped and is not listed | Picked up when the record gets its ID |
| `multiple_targets` | The ID matches more than one record (for example a quote number typed on two deals). For Epicor Quote to Epicor Contact: more than one contact fits the quote (`context.reason`: `both_before_cutover`, `both_no_quote_date`, `duplicate_contacts`) | Held for review. Fix the duplicate in HubSpot and the next run links it. For contacts see "Epicor Quote to Epicor Contact" below |
| `associated_elsewhere` | Already associated to a different record than its ID points to. Only appears for a rule set to `ifAssociatedElsewhere: "skip"`; no shipped rule is, they add the matching record next to the existing one | Held for review; nothing is changed |
| `failed` | HubSpot rejected the write | Tried again next run |

An Epicor Task whose `key1` is a number below 6000 has no reason here: it is skipped, not evaluated, and is never on the list.

Why a deal's quote number was not written (`review_items` with `rule_id = 'deal_quote_number'`, and the `-deal-quote-numbers.csv` of a report):

| Reason | Meaning | What happens |
| --- | --- | --- |
| `multiple_quotes` | The deal has more than one Epicor Quote and `quote_num` is blank | Held; nothing written. Comes off when a number is typed on the deal or the deal is left with one quote |
| `different_value` | `quote_num` on the deal holds a number that is not the number of any of its Epicor Quotes | Held; the value is never overwritten. Comes off when the value is corrected or cleared in HubSpot |
| `not_a_number` | The quote's quote number is not a number, and `quote_num` only takes numbers | Held; nothing written |

## Alerting

Alert settings live on the admin page: on or off, email recipients, repeat interval, and a test button. Email goes through Resend and needs `RESEND_API_KEY` and `ALERT_EMAIL_FROM` (an address on a domain verified in Resend) as service variables. Slack needs `ALERT_SLACK_WEBHOOK_URL`. The page shows which channels are ready.

- An alert is sent on the first run of the service, scheduled or started with "Sync now", that fails or finishes with errors.
- While runs keep failing, the alert repeats at most once per repeat interval.
- A "recovered" message is sent on the first good run after a failure.
- With alerts switched off, or no channel set up, failures appear only in the log and on the admin page.
- A command run by hand in a shell that fails sends its own alert and does not affect the service's failing or recovered state.

After changing a Resend or Slack variable, use "Send test alert" to confirm delivery. The result of each channel is shown on the page.

## Common situations

**A run failed with a 401.** The HubSpot token was revoked or replaced. Put the new token in `HUBSPOT_PRIVATE_APP_TOKEN` and redeploy.

**A run failed with a 429 "daily limit".** The portal's daily API allowance is used up. Runs resume by themselves after HubSpot's reset. A scheduled run with nothing new uses about a dozen requests; a full `reconcile` uses several hundred. The portal's allowance is 1,000,000 a day.

**A run failed because the database could not be reached.** The alert still goes out, using `ALERT_EMAIL_TO` from the service variables if the saved recipients cannot be read. Check the Postgres service in Railway. Nothing in HubSpot is affected.

**The review list keeps growing.** Records are arriving whose parent never arrives (for example lines for quotes that are not in HubSpot), or quote numbers are being typed on more than one deal. Use the queries above, or the unresolved CSV from a `reconcile` dry run.

**The task counts dropped.** Expected from 2026-12-02. Epicor Tasks whose `key1` is a number below 6000 are no longer evaluated, so they are gone from "No match found", "Blank Epicor ID" and the Review lists of Epicor Task to Epicor Quote, and from the percentage in Link health. The number left out is shown everywhere the counts are: "skipped" in the run report and under Last run, and the chip "skipped: `key1` below 6000" in Link health. The portal read of 2026-12-02 found 1,828 such tasks. If the skipped count is far from that, look at the tasks with the query above. A task with a blank `key1`, or one that is not a number, is still evaluated and still listed when it has a problem. See "The client review changes of 2026-12-02".

**A deal did not get its quote number.** Open Review, "Deal quote numbers". If the deal is listed, the reason is there: it has more than one Epicor Quote, it already carries a different number, or the quote number is not a number. If it is not listed: the deal has no Epicor Quote associated; or the quote's own `quote_number` is blank or `0`; or the association was made in HubSpot (by hand or by a workflow) since the last full refresh, in which case the deal is picked up by the first run after the next refresh (every `FULL_REFRESH_HOURS`, 24) or by a `reconcile`; or the service is in dry run; or `dealQuoteNumber.enabled` is `false`.

**A deal has the wrong quote number.** The service only writes into a blank `quote_num` and never changes a value, so either the number was typed by hand or it was written when the deal had a different quote. `deal_quote_number_writes` (query above, or the "written" download on the Review page) says whether the service wrote it, when, and from which quote. Correct the number on the deal in HubSpot. If the deal should have no number, clear it and remove the quote association that should not be there; while the deal has exactly one Epicor Quote and a blank `quote_num`, the next run writes that quote's number again.

**A deal amount did not follow its quote.** Check these in order; the run report's "Deal amounts (Item B3)" section has the count for each.

- The deal is closed. Closed deals, won or lost, are never changed (`dealAmount.skipClosedDeals`). The `-deal-amounts.csv` of that run lists it as `skipped: deal is closed` with the amount it would have been set to.
- The quote did not gain a new line. A deal only follows when the quote gained a line that the service linked or that arrived since the previous live run (`dealAmount.requireNewLines`). A price change on an existing line, or an amount edited in HubSpot, is recorded and left alone. The same goes for a quote whose new amount showed up more than `newLinesWindowMinutes` (120) after it gained the line; raise that setting if HubSpot's recalculation is seen to take longer.
- The change is held by the guard: see "The report lists deal amount changes held for review" below.
- The quote has more than one deal, or the deal more than one quote. Item B3 only updates a deal when the quote has exactly one deal and that deal exactly one quote. The run report lists the others under "Skipped" (`header_has_multiple_deals`, `deal_has_multiple_headers`); the query above lists the quotes with more than one deal. A quote gets a second deal when it already had one and its quote number is typed on another. To bring such a quote back under Item B3, remove the association that should not be there in HubSpot, and clear the value that points to it (the quote number typed on the deal, or the deal ID on the quote), otherwise the next run adds it again. The skipped change is not replayed: the deal follows the next time the quote gains a line and changes amount.

To bring one deal in line with its quote by hand, set the deal amount in HubSpot. To do it for every differing pair, see the catch-up (`reconcile --deal-amounts`) in the README; it leaves closed deals alone and holds what the guard catches.

**Deal amounts changed right after a reconcile.** Expected. Linking lines that were sitting unassociated changes the quote amount, and the deal follows. The `reconcile` dry run lists these changes in advance ("Projected deal amount changes once lines are linked" and `-projected-deal-amounts.csv`). The `-deal-amounts.csv` of the live run has every deal with its amount before and after. Closed deals are left alone, and a change to 0, of more than 1,000,000, or of more than 50% of the deal's amount is held instead.

**The report lists deal amount changes held for review.** The guard held them: the change would set the deal to 0, move it by more than 1,000,000, or change it by more than 50% of what the deal carries now (`dealAmount.guard` in `config/mapping.json`). A deal that carries 0 or no amount is always held, because no percentage can be worked out for it. The deals were not changed. Each held change is listed in every run report with the deal, the quote, the deal amount now, the quote amount that was not applied, the reason and the date it was first held; the alert and log summary of each run gives the count, and the query above lists them. For each one, decide:

- The quote amount is right: release it. On the admin page, under Review, open "Deal amount changes held", tick the change, choose "Release selected" and confirm; the next live run (or "Sync now") sets the deal to that amount. The release is for the amount shown: if the quote amount changes first, the change is held again. It can be cancelled on the same list until a run has applied it. To release without the page, or a whole kind at once: add the deal record ID to `dealAmount.guard.releaseDealIds`, or release a whole kind by setting `holdZeroAmount`, `holdLargeChange` or `holdPercentChange` to `false` or raising `largeChangeThreshold` or `percentChangeThreshold`. Deploy, run `reconcile` as a dry run to see what would be applied, and let the next live run apply it. A switch that is turned off stays off for later changes too; `releaseDealIds` releases only the deals listed, for as long as they are listed.
- The deal amount is right: leave it. The change stays on the list. It comes off by itself when the quote and the deal agree again, the deal is closed, or the quote amount changes to one the guard does not catch.

A held change that comes off the list is named in that run's report as applied or as no longer applying, and its row in `deal_amount_holds` is kept with `resolution` filled in.

**A run status of `skipped` that does not clear.** A previous run was killed while holding the lock. The lock is taken over automatically after `RUN_LOCK_STALE_MINUTES` (15). To clear it by hand: `DELETE FROM run_lock;`

**The service was off for a while.** Nothing to do. The next run picks up everything created or modified since the last one.

**The admin page says it is switched off (503).** `ADMIN_PASSWORD` is not set or is shorter than 12 characters. Set it and redeploy.

**Locked out of the admin page.** Ten wrong passwords within 15 minutes lock sign-in for everyone until the oldest of them is 15 minutes old. Wait, or redeploy to clear it.

**Changing the admin password.** Sign in, and use the Password box on the admin page: current password, new password (12 characters or more), and the new one again. Every other session is signed out. From then on the value of `ADMIN_PASSWORD` in Railway no longer signs in; leave the variable set, because the page is switched off without it. The Password box says whether the password in use is the starting one from the variable or one set on the page, and when.

**The admin password is forgotten.** Give `ADMIN_PASSWORD` a new value in Railway (12 characters or more, and different from the value it has now). Railway redeploys the service, the service removes the password that was set on the page, and the new value of the variable is the password. The log line `service starting` then shows `adminSignIn: ADMIN_PASSWORD variable`, with a warning line saying the stored password was removed. Sign in with the new value and, if wanted, change the password on the page again. Saving the variable with the value it already has does nothing. The same reset can be done in the database with `DELETE FROM admin_password;`, after which the variable's current value signs in.

**Running a full pass by hand.** "Sync now" on the admin page is the ordinary incremental run; a full pass is a command. Open a shell on the service (`railway ssh`) so the same variables and database are used, then `node src/cli.js reconcile` for a dry run or add `--apply`. A live manual run and the scheduled run cannot overlap; whichever starts second is skipped. Report files written in the container are lost on the next deploy; `node src/cli.js report` prints the stored report at any time.

**The staging database was lost or replaced.** Nothing in HubSpot is lost. Deploy (the pre-deploy step creates the tables) and the next run copies everything from HubSpot again. What does not come back: the run history, the review list (rebuilt by the next live run), alert settings (start again from `ALERT_EMAIL_TO`), the recorded quote amounts (every quote counts as seen for the first time, so an amount change made while the database was gone is not pushed to the deal), the record of which lines have arrived (no line counts as newly arrived until the first live run on the new database has finished), the list of held deal amount changes (the deals stay as they are; a held change is not listed again until that quote next changes amount, so export the query above before replacing the database), the record of quote numbers written onto deals (`deal_quote_number_writes`; the numbers stay on the deals, the list of which ones the service wrote is gone, so export it too), and the contact cleanup backup. The list of deals whose quote number is held is rebuilt by the next live run. Keep the cleanup's backup file somewhere safe for that reason, and turn on backups for the Postgres service in Railway.

**Undoing something.** Every association created is in `association_actions` and in the run's `-associations.csv` (for contacts: `rule_id = 'quote_to_epicor_contact'`); every deal amount change is in the run's `-deal-amounts.csv` with the amount before and after (rows marked `held:` or `skipped:` were not applied); every quote number written onto a deal is in `deal_quote_number_writes`, in the "written" download under Review, "Deal quote numbers", and in the run's `-deal-quote-numbers.csv` (rows marked `written`). The property was blank before every one of those writes, so undoing one means clearing `quote_num` on that deal in HubSpot; set `dealQuoteNumber.enabled: false` and deploy first, or the next run fills it in again. The service has no command that removes the associations it created; they are removed in HubSpot. The contact cleanup, if it is ever switched on and run, has `cleanup-contacts --restore <run id> --apply`.

## Epicor Quote to Epicor Contact (Item B2, add-only)

The rule `quote_to_epicor_contact` links each Epicor Quote to the one Epicor Contact it names and never removes a contact association. The README section "Item B2" has the full rule; this is what an operator needs.

**What it reads.** On the quote: `shipping_customer_id`, `ship_to`, `person_contact_number` (fed by Epicor `QuoteHed.PrcConNum`, the primary / sold-to customer contact) and `date_quoted`. On the Epicor Contact: `custnum`, `ship_to_number`, `contact_number`. Association type 148.

**What it does with a quote.**

| The quote | Result |
| --- | --- |
| Contact number blank or `0`, or no customer number | Skipped and counted. Not a problem, not on the Review list |
| Only a customer-level contact has that number (no ship-to number on the contact) | Linked to it, also when the quote has a ship-to |
| Only a contact on the quote's ship-to has that number | Linked to it |
| Both exist, quote dated on or after the cutover date (2025-01-01) | Linked to the customer-level contact |
| Both exist, quote dated before the cutover date | Tie policy. `hold` as shipped: held for review with both candidates. `prefer_ship_to`: linked to the ship-to contact. `prefer_customer_level`: linked to the customer-level contact |
| Both exist, quote date blank or not a date | Tie policy, exactly as for a quote dated before the cutover date: held under `hold`, linked under the other two |
| Two Epicor Contact records with the same customer, ship-to and contact number | Held for review, under every tie policy |
| No contact with that number at customer level or on the quote's ship-to | Unmatched, with the reason |
| Already carries the contact it names | Counted as already linked, nothing written |

**Settings.** Two optional service variables; without them the values in the rule in `config/mapping.json` apply (`quoteContact.cutoverDate`, `quoteContact.tiePolicy`).

| Variable | Values | Default |
| --- | --- | --- |
| `CONTACT_QUOTE_CUTOVER_DATE` | A date written `YYYY-MM-DD` | `2025-01-01` |
| `CONTACT_QUOTE_TIE_POLICY` | What happens to a quote that has both contacts and is dated before the cutover date or has no usable quote date: `hold` (held for review), `prefer_ship_to` (link the ship-to contact), `prefer_customer_level` (link the customer-level contact) | `hold` |

A value that cannot be read stops the service at start with a message naming the variable. A change applies from the next run after the redeploy. Because nothing is removed, quotes linked under an earlier setting keep those links: changing the policy from `prefer_ship_to` to `prefer_customer_level` adds the customer-level contact to the quotes that already got the ship-to one. Dry-run a change first (`node src/cli.js reconcile --dry-run` with the variables set in that shell) and read the section for this rule in the report.

**Releasing the held ties.** Only `hold` holds a quote that has both a customer-level and a ship-to contact. To release them all, set `CONTACT_QUOTE_TIE_POLICY` on the service to `prefer_ship_to` or `prefer_customer_level`. The next run links every such quote dated before the cutover date, and every such quote whose `date_quoted` is blank or not a date (some old imported quotes have none), to the ship-to contact or to the customer-level contact, and takes them off the Review list. The report counts the two kinds on separate lines. Quotes held because two Epicor Contact records carry the same customer, ship-to and contact number stay held; fix the duplicate in HubSpot. Setting the variable back to `hold` afterwards removes nothing: the quotes keep the contact they were given and return to the list as ties, each showing that contact as "On the quote already".

**Where to see it.** Last run on the admin page ("Epicor Quote to Epicor Contact: N evaluated, N skipped (contact number blank or 0), N already linked, N linked, N held for review, N unmatched"), the line of that name in Link health, the section of that name in every run report, and the queries above.

**Reviewing held and unmatched quotes.** Admin page, Review, block "Epicor Quote to Epicor Contact". "Held for review" lists each quote with the customer number, ship-to, contact number and quote date, the reason, and the candidate contacts side by side, each a link into HubSpot with its name and whether the quote already carries it. "No match" lists the unmatched quotes with the reason and, where the number exists on another ship-to, those contacts. Each list has a CSV download.

- To settle a held quote, link the right contact to it in HubSpot by hand, or leave it. The service removes nothing either way.
- A held quote stays on the list while more than one contact fits it, also after a contact was linked by hand; the list then shows that contact as "On the quote already". It comes off when the reason is gone: the duplicate Epicor Contact is removed or corrected, the quote's `date_quoted` is filled in with a date on or after the cutover, or the tie policy is changed to `prefer_ship_to` or `prefer_customer_level` (which links it).
- An unmatched quote is linked by the first run after a matching Epicor Contact exists in HubSpot. If the reason is "only on another ship-to", check the quote's `ship_to` and the contact's `ship_to_number` in HubSpot; they are compared as text, ignoring case and surrounding spaces.

**Deploying this change (migration 007).** The pre-deploy step applies `007_quote_contact_matching.sql`, which adds three columns and changes no existing row. The first run after the deploy reads every object from HubSpot in full once, because the quotes in staging do not carry the three new properties yet and the Epicor Contacts were never copied; it takes about as long as the 24-hourly refresh. If the service is live (`DRY_RUN=false`), that first run links contacts. To look before it writes: set `DRY_RUN=true` on the service before approving the deploy, let it make a run, read Last run and the report (`node src/cli.js report`), run `node src/cli.js preflight` to confirm the property names and type 148 against the portal, then set `DRY_RUN=false` again. `preflight` also prints which properties name an Epicor Contact on the Review page: "display properties of contact - using name, firstname, lastname, email", as read from the portal on 2026-11-24 (`name` is the object's primary display property). If it ever lists fewer, a property was renamed or removed in HubSpot; put the new name first in the matching list under `objects.contact.display` in the mapping.

**Switching the rule off.** Set `"enabled": false` on the rule `quote_to_epicor_contact` in `config/mapping.json` and deploy. Links already made stay.

## The client review changes of 2026-12-02

Three changes, described in full in the README section "Changes from the client review of 2026-12-02". This is what an operator needs.

**1. Epicor Tasks with a Key1 below 6000 are not evaluated.** Rule `tasks_to_header`, option `skipBelow`; the property is `key1` on Epicor Task.

| The task's `key1` | Result |
| --- | --- |
| A plain number below 6000 (`5999`, `0`, `5999.9`) | Skipped. Not matched, not counted as no match, no ID or held, not on the Review list, its associations left as they are |
| `6000` or more | Evaluated as before |
| Blank | Evaluated as before |
| Not a plain number (`WL-10-8809127`, `5,999`) | Evaluated as before |

- The cutoff is 6000 in `config/mapping.json` (`rules.tasks_to_header.skipBelow.cutoff`). To change it without a code change, set the service variable `TASK_KEY1_CUTOFF` (a number, 0 or more) and redeploy; `0` skips nothing. A value that cannot be read stops the service at start with a message naming the variable.
- The skipped count is in the run report, the run summary line in the log and in alerts, Last run and Link health on the admin page, and the query above.
- Nothing is removed. A skipped task that already has a quote keeps it.

**2. The quote number on the deal ID rule's lists.** Review, block "Epicor Quote to Deal", row "Header to deal": each list shows the Epicor quote number under the quote, and its CSV download has "Quote number" as a new last column after the six it always had. The unresolved CSV of a run report carries it in its `quote_number` column. No other list or download changed. Rows that were already on the list get their quote number on the first live run after the deploy.

**3. The quote number is written onto the deal.** Quote `quote_number` into deal `quote_num` (the number property labelled "Quote Num"; the text property `quote_number` on deals is not touched).

| The deal | Result |
| --- | --- |
| Exactly one Epicor Quote, `quote_num` blank | Written, whether the association is new or was there already |
| `quote_num` already holds the number of one of its quotes | Nothing to do |
| `quote_num` holds a different number (including `0`) | Held for review, `different_value`. Never overwritten |
| More than one Epicor Quote, `quote_num` blank | Held for review, `multiple_quotes`. The service does not choose |
| The quote's own number is blank or `0` | Left alone, counted in the report, not held |
| The quote's number is not a number | Held for review, `not_a_number` |
| No Epicor Quote on the deal | Not looked at |

- It runs in every run, after the associations and the deal amounts, in the service's mode: a dry run reports what would be written and sends nothing.
- Before writing, the service reads the deal, its quote associations and the quotes from HubSpot again.
- Held deals: Review, "Deal quote numbers", with the reason, links to the deal and its quotes, and a CSV. To settle one, type the right number into `quote_num` on the deal in HubSpot, or remove the quote association that should not be there; it leaves the list on the next live run.
- Where to see it: Last run on the admin page ("Deal quote numbers (`quote_num`): N written, N already there, N held for review, N failed"), the "Deal quote numbers" section and the `-deal-quote-numbers.csv` of every run report, the log line `deal quote numbers processed`, and the queries above.
- A failed write makes the run `completed_with_errors`, sends an alert, and is tried again next run.
- **Switching it off:** set `dealQuoteNumber.enabled` to `false` in `config/mapping.json` and deploy. Numbers already written stay.

**Deploying this change (migration 008).** The pre-deploy step applies `008_deal_quote_numbers.sql`, which adds the table `deal_quote_number_writes` and changes no existing row. The first run after the deploy reads every Epicor Task from HubSpot in full once, because the tasks in staging do not carry `key1` yet. If the service is live (`DRY_RUN=false`), that first run also writes the quote number onto every deal that qualifies: the portal read of 2026-12-02 found about 4,487 associated deals with one quote and a blank `quote_num`, and 44 that carry a different number, which will be held. Each write is a modification of the deal in HubSpot, so a HubSpot workflow triggered by `quote_num` would fire for those deals. To look before it writes: set `DRY_RUN=true` on the service before approving the deploy, let it make a run, read Last run and the report (`node src/cli.js report`; the "Deal quote numbers" section gives the number that would be written and lists the deals that would be held), run `node src/cli.js preflight` to confirm `key1` and `quote_num` against the portal, then set `DRY_RUN=false` again.

**What to expect in the numbers.** Epicor Task to Epicor Quote: about 1,828 tasks move out of the unmatched and no-ID counts into "skipped". Epicor Quote to Deal: quotes that have a deal which neither their deal ID nor a typed quote number led to count as linked from the run after their deal gets its number. The quotes on the "no match" list of the quote number rule have no deal at all, so nothing is written for them and that list does not shrink because of this change.

## The one-time contact cleanup (Item B2): switched off

The agreed scope is add-only, so the mapping ships with `contactCleanup.enabled: false`. `node src/cli.js cleanup-contacts` then refuses to run, with exit code 2 and the message "The contact cleanup is switched off", before it reads or writes anything. Leave it that way unless Industrious decides the old contact links should be removed.

If that decision is made: set `contactCleanup.enabled: true` in the mapping, deploy, and then

1. `node src/cli.js cleanup-contacts` (dry run). Read the summary: quotes scanned, associations to remove, quotes skipped and why. Quotes that are skipped, held or unmatched by the rule above are left untouched.
2. `node src/cli.js cleanup-contacts --limit 20 --apply` for a sample of 20 quotes; check them in HubSpot.
3. `node src/cli.js cleanup-contacts --apply`. The output ends with the restore command for that run. Copy the backup file out of the container.

Standard HubSpot Contacts are only included when `contactCleanup.standardContacts.enabled` is `true` in the mapping file. It is off as shipped. With it on, the summary has a separate `standardContacts` section, and the token also needs the contacts read and write scopes.

## Requesting additional objects or mappings

Everything the service matches on is in `config/mapping.json`. To add an association:

1. Send the request with: the two objects, the property on each that holds the shared Epicor ID, and the association type to use.
2. The change is the property names under `objects` (for this example, `"customerId": "customer_id"` under `objects.quoteTask.properties`; a whole new entry if the object is new) and an entry under `rules`:

```json
{
  "id": "tasks_to_company",
  "item": "added",
  "label": "Tasks to company",
  "enabled": true,
  "from": "quoteTask",
  "to": "company",
  "match": [{ "from": "customerId", "to": "customerId" }],
  "association": { "category": "USER_DEFINED", "typeId": 121 }
}
```

The property name and type ID 121 here are only an illustration; use the real ones from the portal (`discover` lists them).

3. Run `preflight` to confirm the names and type ID exist, `reconcile` as a dry run to see the counts, then deploy. The first run after the deploy copies the new object into staging.

Rules run in the order they are listed. No code change and no database change is needed for a new object or association. Anything beyond matching on shared IDs (new logic, new fields to write) is a code change.
