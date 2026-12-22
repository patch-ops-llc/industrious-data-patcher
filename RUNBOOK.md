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
- After the copy, every run reads by ID the deal IDs on quotes that the staging copy cannot place, to follow merged deals (at most 2000 a run; an ID HubSpot does not return is read again once a day). See "Link Health: reasons, buckets and who acts".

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
| Variables | `DATABASE_URL=${{Postgres.DATABASE_URL}}`, `HUBSPOT_PRIVATE_APP_TOKEN`, `ADMIN_PASSWORD`, `DRY_RUN`, and the alert settings. Optional: `CONTACT_QUOTE_CUTOVER_DATE` and `CONTACT_QUOTE_TIE_POLICY` (see "Epicor Quote to Epicor Contact"), `TASK_KEY1_CUTOFF` (see "The client review changes of 2026-12-02"), and the modes and settings of the write rules: `ORPHAN_LINE_ARCHIVE_MODE`, `ORPHAN_TASK_ARCHIVE_MODE`, `PARTS_DEAL_MODE`, `DEAL_AMOUNT_MODE`, `ORPHAN_ARCHIVE_GRACE_HOURS`, `PARTS_DEAL_GRACE_HOURS`, `PARTS_DEAL_STAGE`, `PARTS_DEAL_PIPELINE`, `PARTS_DEAL_CREATE_FOR`, `PARTS_DEAL_BACKLOG_BEFORE` (see "The checks and write rules of 2026-12-15"). See `.env.example` |
| Public domain | Needed for the admin page |

The start command, pre-deploy command, health check, restart policy, draining time and overlap time are settings on the middleware service in Railway, not files in the repository. Railway has deprecated `railway.json` (Config as Code) and ignores it on new services, so the repository has none. If the service is ever recreated, enter these values by hand in the service's settings before the first deploy; without them a deploy runs with no pre-deploy step and no health check.

`DRY_RUN` controls whether the service's runs write, scheduled or started with "Sync now". Leave it unset or `true` to watch what the service would do; set it to `false` to go live. Three kinds of write need a second switch as well: orphan lines and tasks are archived, parts deals are created and deal amounts are set only when the mode of that rule is `apply`. Each mode is `report` as shipped, so going live with `DRY_RUN=false` does none of the three. Orphan lines and tasks are flagged instead of archived since 2026-12-16; the flag follows `DRY_RUN` and has no mode.

On a deploy the old copy is told to stop and is given two minutes to finish its current run. If a run is cut off, its lock is taken over after `RUN_LOCK_STALE_MINUTES` (15); until then live runs report `skipped`.

## Where to look

- **Admin page** (the service's public address): link health (per kind of record, the percentage that is healthy and the number of records in each bucket: Expected, Fix in Epicor, Fix in HubSpot, Needs decision, Next run), status and counts of the last run, "Sync now", the schedule, alert settings, test alert, and changing the page's password. Under **Review**: every record that is not linked, per kind of record, with its reason, its owner and what to do, a filter per bucket, a link that opens the record in HubSpot and a CSV download, the checks and write rules (orphan lines and tasks, parts deals, confidence, deal amounts) each with its mode, its counts, its list and, once it has written, a download of everything it archived, created or changed, and the deals whose quote number the service did not write ("Deal quote numbers"), with a download of every quote number it has written. The lists are as the last live run left them.
- **Service log:** JSON lines in Railway under the service. Each run logs `run started`, one `rule processed` line per association with its counts, a `quote contacts processed` line for Epicor Quote to Epicor Contact (`evaluated`, `skippedBlankOrZero`, `alreadyLinked`, `linked` or `wouldLink`, `heldForReview`, `unmatched`, `cutoverDate`, `tiePolicy`), one `link health` line per kind of record (`records`, `withKey`, `linked`, `pending`, `failed`, `held`, `noMatch`, `noKey`, `healthy`, `counted`, `buckets`, and for Epicor Task to Epicor Quote `skipped` and `skip`), a `merged records looked up` line when deal IDs were read by ID (`lookedUp`, `survivors`, `foundAsIs`, `notFound`, `notLookedUp`), `owned properties checked` (each property the service owns with `exists`, `created`, `missing`, `unusable` or `failed`; `owned property created` once per property), `orphan records processed` (one for lines, one for tasks: `mode`, `withoutParent`, `candidates`, `flagFalse`, `flagBlank`, `inGrace`, `proposed`, `planned`, `archived`, `failed`, `kept`, `flag` with what was set, cleared, refused, left untouched and logged, and `restore` with the archives that returned, were created again, are held or failed), one `flag set` or `flag cleared` line per record written and one `record restored` line per record created again (the first 100 of each per run, then a total), `archives settled`, `parts deals processed` (`mode`, `quotesWithoutDeal`, `byClass`, `notBacklog`, `backlogByClass`, `notSelected`, `proposed`, `created`, `failed`, `blocked`, and `marker` with the state of the property and of each workflow's exclusion), `confidence checked` (`gaps`, `mismatches`, and the counts per exception), `deal amounts processed` (`mode`, `dealsWithQuote`, `inSync`, `differs`, `proposed`, `updated`, `heldCount`, `heldByReason`, `open`, `closed`, `all`), `deal quote numbers processed` (`dealsWithQuote`, `inSync`, `written` or `planned`, `heldCount`, `heldByReason`, `failed`), and `run finished` with the status. The `rule processed` line of `tasks_to_header` carries `skipped` and `skip` (the property and the cutoff).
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

-- link health per line and bucket, as the last finished run found it
SELECT h->>'fromLabel' AS records_of, h->>'toLabel' AS linked_to, h->>'records' AS records, h->'buckets' AS buckets, h->'reasons' AS reasons
FROM (SELECT summary FROM runs WHERE finished_at IS NOT NULL AND jsonb_typeof(summary->'health') = 'array' ORDER BY started_at DESC LIMIT 1) r,
     jsonb_array_elements(r.summary->'health') h;

-- what is waiting for a person, by association and reason
SELECT rule_id, status, count(*) FROM review_items WHERE resolved_at IS NULL GROUP BY 1, 2 ORDER BY 1, 2;

-- the same by Link Health reason code (the bucket, owner and action of a code are in config/mapping.json, linkHealth.reasons)
SELECT rule_id, reason, count(*) FROM review_items WHERE resolved_at IS NULL AND rule_id <> 'deal_quote_number' GROUP BY 1, 2 ORDER BY 1, 3 DESC;

-- the records of one reason, with the values its action sentence is filled in with
SELECT hubspot_id, match_key, detail, vars->>'quoteNumber' AS quote_number, vars->>'partsInquiry' AS parts_inquiry, first_seen_at
FROM review_items WHERE reason = 'quote_without_deal' AND resolved_at IS NULL ORDER BY first_seen_at;

-- deal IDs on quotes that HubSpot did not return when read by ID (deleted, or never a deal), and when each was last read
SELECT hubspot_id AS deal_id, looked_up_at FROM merged_lookups WHERE object_key = 'deal' ORDER BY looked_up_at DESC;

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

-- quotes with more than one deal (the deal amount rule holds their deals and changes neither)
SELECT from_id AS quote_id, count(*) AS deals, string_agg(to_id, ', ') AS deal_ids
FROM staging_associations
WHERE from_object_type = '2-45361208' AND to_object_type = 'deals'
GROUP BY from_id HAVING count(*) > 1;

-- what each check and write rule found in the last finished run: mode and counts
SELECT started_at, dry_run,
       (summary->'orphanArchive'->'targets'->0) - 'items' - 'failures' AS orphan_lines,
       (summary->'orphanArchive'->'targets'->1) - 'items' - 'failures' AS orphan_tasks,
       (summary->'partsDeal') - 'items' - 'changes' - 'failures' - 'sideEffects' AS parts_deals,
       (summary->'confidenceCheck') - 'items' - 'quoteItems' AS confidence,
       (summary->'dealAmount') - 'items' - 'changes' - 'held' - 'failures' AS deal_amounts
FROM runs WHERE finished_at IS NOT NULL AND jsonb_typeof(summary->'rules') = 'array' ORDER BY started_at DESC LIMIT 1;

-- the lists of the checks and write rules, as the last live run left them
SELECT rule_id AS list, status, reason, count(*) FROM review_items
WHERE rule_id IN ('parts_deal', 'quote_confidence', 'line_confidence', 'deal_amount') AND resolved_at IS NULL
GROUP BY 1, 2, 3 ORDER BY 1, 4 DESC;

-- every orphan line and task the service archived, with the values the record had and what became of it
-- (outcome: returned = Jitterbit sent it again, restored = the service created it again, NULL = not settled yet)
SELECT archived_at, reason, hubspot_id, record_key, quote_number, hs_created_at, properties, run_id,
       outcome, outcome_at, live_hubspot_id, restored_properties
FROM record_archives ORDER BY archived_at DESC;

-- every flag "Waiting for quote header" the service set (value true) or cleared (value blank), and why
SELECT changed_at, object_key, hubspot_id, record_key, quote_number, value, reason, run_id
FROM record_flag_changes ORDER BY changed_at DESC, id DESC;

-- every parts deal the service created, with what it was created with
SELECT created_at, deal_id, header_id AS quote_id, quote_number, parts_class, properties, associations, run_id
FROM parts_deals_created ORDER BY created_at DESC;

-- every deal amount the service changed; amount_before is the value to put back
SELECT changed_at, deal_id, header_id AS quote_id, quote_number, amount_before, amount_after, deal_closed, run_id
FROM deal_amount_changes ORDER BY changed_at DESC;

-- deal amount changes: how many, open against closed, and the total change
SELECT deal_closed, count(*), sum(amount_after::numeric - NULLIF(amount_before, '')::numeric) AS total_change
FROM deal_amount_changes GROUP BY 1;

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
| `missing_key` | The Epicor ID on the record is blank (or `0`). For Epicor Quote to Epicor Contact: the quote's contact number is blank or `0`, or it has no customer number, so it names no contact | Picked up when the record gets its ID |
| `multiple_targets` | The ID matches more than one record (for example a quote number typed on two deals). For Epicor Quote to Epicor Contact: more than one contact fits the quote (`context.reason`: `both_before_cutover`, `both_no_quote_date`, `duplicate_contacts`) | Held for review. Fix the duplicate in HubSpot and the next run links it. For contacts see "Epicor Quote to Epicor Contact" below |
| `associated_elsewhere` | Already associated to a different record than its ID points to. Only appears for a rule set to `ifAssociatedElsewhere: "skip"`; no shipped rule is, they add the matching record next to the existing one | Held for review; nothing is changed |
| `failed` | HubSpot rejected the write | Tried again next run |
| `pending` | Not linked yet, and it can be: the run was limited (`--limit`), or the record is waiting for a write of this run to show (a deal getting its quote number) | Linked by the next live run |
| `skipped` | Left out by the rule: an Epicor Task whose `key1` is a number below 6000 | Nothing. Listed under the bucket Expected so the number can be checked; not in the percentage |

The status says what the rule found. Who acts and what to do is the **reason code** next to it (`review_items.reason`): see "Link Health: reasons, buckets and who acts". A record is on the list once per line (pair of record types), under the rule that gives its primary reason.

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

**The task counts dropped.** Expected from 2026-12-02. Epicor Tasks whose `key1` is a number below 6000 are no longer evaluated, so they are gone from "No match found" and "Blank Epicor ID", and from the percentage in Link health. The number left out is shown everywhere the counts are: "skipped" in the run report and under Last run, and the chip "Expected" in Link health, which opens the list of those tasks. The portal read of 2026-12-02 found 1,828 such tasks. If the skipped count is far from that, look at the tasks with the query above. A task with a blank `key1`, or one that is not a number, is still evaluated and still listed when it has a problem. See "The client review changes of 2026-12-02".

**Tasks with no quote number left Needs decision.** Expected from 2026-12-22. An Epicor Task whose `quote_id` is blank or `0` counts as linked when HubSpot already has it on the quote whose `quote_number` equals the task's `key1` (rule `tasks_to_header`, option `linkedWithoutKey`; 1,810 tasks that day). The count is in the run report and in the log line `rule processed` (`linkedWithoutKey.linked`). What stays under "Task has no quote number and is not on the quote its Key1 names" are tasks with a blank `key1`, or not on that quote: link them to the quote by hand in HubSpot, or leave them. The service never links by `key1`. To list all of them again, remove `linkedWithoutKey` from the rule.

**A Link Health line is below 100%.** Choose the chip of a bucket on the line, or open Review. Every record there has a reason, an owner and an action. Fix in Epicor and Fix in HubSpot are for Industrious to correct at the source; the record leaves the list on the first live run after the correction has reached HubSpot. Needs decision waits for a person to choose. Next run needs nothing: if a record is still in Next run after two live runs, look at the run report for a failed write (`link_failed`) or a limit. The table of reasons is under "Link Health: reasons, buckets and who acts".

**A Link Health percentage went down after the deploy of 2026-12-14.** Expected. Records without an ID (a quote with no deal ID, a quote that names no contact, a line without a quote number) used to be left out of the percentage and now count, each in the bucket of its reason. Only the bucket Expected is left out. Nothing changed in HubSpot.

**A reason is in the wrong bucket, or has the wrong owner or wording.** Change it under `linkHealth` in `config/mapping.json` and deploy; see "Changing a bucket, an owner or an action" below. No code change.

**A record shows "Not classified yet" or "No reason is mapped".** "Not classified yet": the row was on the list before the deploy of 2026-12-14 and gets its reason on the first live run. "No reason is mapped" (`unclassified`), or a reason code followed by "(not in the mapping)": the row carries a reason code that `linkHealth.reasons` no longer has, usually after a reason was renamed or removed in the mapping. Put the reason back, or wait for the next live run to give the record its current one.

**A deal did not get its quote number.** Open Review, "Deal quote numbers". If the deal is listed, the reason is there: it has more than one Epicor Quote, it already carries a different number, or the quote number is not a number. If it is not listed: the deal has no Epicor Quote associated; or the quote's own `quote_number` is blank or `0`; or the association was made in HubSpot (by hand or by a workflow) since the last full refresh, in which case the deal is picked up by the first run after the next refresh (every `FULL_REFRESH_HOURS`, 24) or by a `reconcile`; or the service is in dry run; or `dealQuoteNumber.enabled` is `false`.

**A deal has the wrong quote number.** The service only writes into a blank `quote_num` and never changes a value, so either the number was typed by hand or it was written when the deal had a different quote. `deal_quote_number_writes` (query above, or the "written" download on the Review page) says whether the service wrote it, when, and from which quote. Correct the number on the deal in HubSpot. If the deal should have no number, clear it and remove the quote association that should not be there; while the deal has exactly one Epicor Quote and a blank `quote_num`, the next run writes that quote's number again.

**A deal amount did not follow its quote.** Check these in order; the run report's "Deal amounts (Item B3)" section, and the entry "Deal amounts" under Link health on the admin page, have the count for each.

- The rule is in `report` mode, which is how it ships. The deal is then on the list "Deal amounts that differ from the quote" under Review as "Would be set", and nothing is written. It is switched on with `DEAL_AMOUNT_MODE=apply`; see "The checks and write rules of 2026-12-15".
- The service is in dry run (`DRY_RUN` is not `false`). A mode of `apply` writes nothing in a dry run.
- The quote amount is 0. A deal amount is never set to 0: the deal is held and listed as `Held: quote amount is 0`. Correct the quote amount in Epicor, or set the deal amount by hand.
- The deal has more than one Epicor Quote, or its quote is on more than one deal. Those are held, never changed, and listed with the reason (`Held: more than one quote`, `Held: quote on more than one deal`). To settle one, remove the association that should not be there in HubSpot, and clear the value that points to it (the quote number typed on the deal, or the deal ID on the quote), otherwise the next run adds it again. The deal follows its quote on the next live run after that. Or set the amount by hand; the service leaves a held deal alone.
- The quote has no amount. Such a deal is left alone and counted in the report.
- The association between the quote and the deal was made in HubSpot since the last full refresh. The deal is picked up by the first run after the next refresh (every `FULL_REFRESH_HOURS`, 24) or by a `reconcile`.
- HubSpot refused the write: the run report and the list say "Failed", with the error. It is tried again on every run.
- More deals differed than `dealAmount.maxPerRun` (5000) or a `--limit`: the rest follow on the next run.

**A closed deal changed amount.** Expected once the deal amount rule is switched on: from 2026-12-15 the quote amount is the source of truth for closed deals as well. `deal_amount_changes` (query above, or the "amounts changed" download under Review) has the amount it had before, with `deal_closed` true.

**A deal amount someone set by hand went back to the quote amount.** Expected once the rule is switched on: every run compares every deal that has one quote with that quote. To keep a different amount on a deal, the quote has to carry it; the only deals the rule leaves alone are the held ones.

**Deal amounts changed right after a reconcile.** Expected once the rule is switched on. Linking lines that were sitting unassociated changes the quote amount (a HubSpot rollup of the lines), and the deal follows on the first run that sees the new quote amount. The `-deal-amounts.csv` of that run, and `deal_amount_changes`, have every deal with its amount before and after.

**A task or an Epicor Contact is not on its company.** The two company link rules (`tasks_to_company`, `contacts_to_company`) link a record only when its key finds exactly one company and the record is on no other company. Link health, lines "Epicor Task to Company" and "Epicor Contact to Company", gives the reason for every record that is not linked: on a different company (`task_on_other_company`, `contact_on_other_company`: decide, and add the second company by hand if both are right), a customer number on two companies (`customer_number_on_multiple_companies`), no key on the record, or no company with that key.

**A line or task disappeared from HubSpot.** The service archived orphan lines and tasks on 2026-12-16 between 10:00 AM and 12:18 PM Central, and no longer does. `record_archives` (query above, or the downloads under Review) says whether the service archived a record, when, every value the service had read of it, and what became of it: `returned` with the ID of the new record Jitterbit created, or `restored` with the ID of the record the service created again. The archived copy is in HubSpot's recycling bin for 90 days.

**An archived record came back.** Seen on the go-live of 2026-12-16 for nearly every archived record, within minutes: Jitterbit sends the line or task again and HubSpot creates a new record. That is why archiving was stopped. The new record is an orphan like the old one and is flagged once it is older than the grace period.

**An orphan is not flagged.** In order: the run was a dry run; the record is newer than the grace period (`ORPHAN_ARCHIVE_GRACE_HOURS`, 24), or HubSpot gave no creation time for it; a line's Quoted flag is `true`, or could not be read; a task's Key1 is below 6000, blank or not a number; the record has no quote number at all; it is a line that carries a percent confidence (never written; under Needs decision); the property `waiting_for_quote_header` is missing or not a checkbox ("Properties the service owns" in the report); HubSpot refused the write (the run completes with errors and the next run tries again); more qualified than `orphanArchive.maxPerRun`.

**A record that has its quote still carries the flag.** The flag is cleared in the run that links the record, or in the next live run after someone linked it by hand. It stays only on a line that carries a percent confidence, which the service never writes (counted as "not cleared" in the run); clear the checkbox by hand if the line should count on a dashboard, knowing that the change puts the line on the list Jitterbit reads to send its confidence to Epicor.

**A quote with no deal did not get a parts deal.** In order: the deal property `created_by_cleanup_service` is missing, or workflow 1713001647 or 1744251267 does not leave marked deals out, in which case nothing is created whatever the mode (the report names which); the rule is held in the mapping (`partsDeal.hold.active`; off as shipped); the rule is in `report` mode (as shipped); a sample is set and does not name the quote (`PARTS_DEAL_ONLY_QUOTE_IDS`); the quote was created on or after the backlog day (`2025-09-01`), and such quotes are left to the portal's workflow for good; the quote is in a class that is not in scope (`PARTS_DEAL_CREATE_FOR`; only flagged quotes as shipped); HubSpot already has a deal for it, by association or by `quote_num` ("a deal was found": the association rules link it); its quote number is blank, not a number or on more than one Epicor Quote ("cannot be created"); more quotes qualified than `partsDeal.maxPerRun` (500).

**A parts deal was created twice.** The service looks for a deal by association and by `quote_num` before it creates one, and never creates for a quote created on or after the backlog day, so it and the workflow do not both act on one quote. If two deals exist all the same, `parts_deals_created` says which one the service created and when; delete the one that should not be there in HubSpot.

**Many quotes or lines show a confidence gap.** Expected. The portal's workflow copies the deal's confidence to the quote only when the value changes on the deal, so a quote linked to its deal afterwards has none, and neither do its lines. The check only reports; to fill a gap, set the confidence on the deal again in HubSpot. A mismatch (two different values) is the rarer case and worth looking at one by one.

**A run status of `skipped` that does not clear.** A previous run was killed while holding the lock. The lock is taken over automatically after `RUN_LOCK_STALE_MINUTES` (15). To clear it by hand: `DELETE FROM run_lock;`

**The service was off for a while.** Nothing to do. The next run picks up everything created or modified since the last one.

**The admin page says it is switched off (503).** `ADMIN_PASSWORD` is not set or is shorter than 12 characters. Set it and redeploy.

**Locked out of the admin page.** Ten wrong passwords within 15 minutes lock sign-in for everyone until the oldest of them is 15 minutes old. Wait, or redeploy to clear it.

**Changing the admin password.** Sign in, and use the Password box on the admin page: current password, new password (12 characters or more), and the new one again. Every other session is signed out. From then on the value of `ADMIN_PASSWORD` in Railway no longer signs in; leave the variable set, because the page is switched off without it. The Password box says whether the password in use is the starting one from the variable or one set on the page, and when.

**The admin password is forgotten.** Give `ADMIN_PASSWORD` a new value in Railway (12 characters or more, and different from the value it has now). Railway redeploys the service, the service removes the password that was set on the page, and the new value of the variable is the password. The log line `service starting` then shows `adminSignIn: ADMIN_PASSWORD variable`, with a warning line saying the stored password was removed. Sign in with the new value and, if wanted, change the password on the page again. Saving the variable with the value it already has does nothing. The same reset can be done in the database with `DELETE FROM admin_password;`, after which the variable's current value signs in.

**Running a full pass by hand.** "Sync now" on the admin page is the ordinary incremental run; a full pass is a command. Open a shell on the service (`railway ssh`) so the same variables and database are used, then `node src/cli.js reconcile` for a dry run or add `--apply`. A live manual run and the scheduled run cannot overlap; whichever starts second is skipped. Report files written in the container are lost on the next deploy; `node src/cli.js report` prints the stored report at any time.

**The staging database was lost or replaced.** Nothing in HubSpot is lost. Deploy (the pre-deploy step creates the tables) and the next run copies everything from HubSpot again. What does not come back: the run history, the review list (rebuilt by the next live run), alert settings (start again from `ALERT_EMAIL_TO`), the three logs of what the service archived, created and changed (`record_archives`, `parts_deals_created`, `deal_amount_changes`: the only record of the amount a deal had before, and of the values an archived record had, so export them before replacing the database), the record of quote numbers written onto deals (`deal_quote_number_writes`; the numbers stay on the deals, the list of which ones the service wrote is gone, so export it too), and the contact cleanup backup. The list of deals whose quote number is held, and the lists of the checks and write rules, are rebuilt by the next live run. Nothing the rules decide depends on the lost tables: every run compares what is in HubSpot. Keep the cleanup's backup file somewhere safe for that reason, and turn on backups for the Postgres service in Railway.

**Undoing something.** Every association created is in `association_actions` and in the run's `-associations.csv` (for contacts: `rule_id = 'quote_to_epicor_contact'`); every deal amount change is in `deal_amount_changes`, in the "amounts changed" download under Review, and in the run's `-deal-amounts.csv` (rows marked `updated`), with the amount before and after; every archived line or task is in `record_archives` with the values it had and what became of it; every flag set or cleared is in `record_flag_changes`; every created parts deal is in `parts_deals_created` (for how to undo each of these, see "The checks and write rules of 2026-12-15"); every quote number written onto a deal is in `deal_quote_number_writes`, in the "written" download under Review, "Deal quote numbers", and in the run's `-deal-quote-numbers.csv` (rows marked `written`). The property was blank before every one of those writes, so undoing one means clearing `quote_num` on that deal in HubSpot; set `dealQuoteNumber.enabled: false` and deploy first, or the next run fills it in again. The service has no command that removes the associations it created; they are removed in HubSpot. The contact cleanup, if it is ever switched on and run, has `cleanup-contacts --restore <run id> --apply`.

## Epicor Quote to Epicor Contact (Item B2, add-only)

The rule `quote_to_epicor_contact` links each Epicor Quote to the one Epicor Contact it names and never removes a contact association. The README section "Item B2" has the full rule; this is what an operator needs.

**What it reads.** On the quote: `shipping_customer_id`, `ship_to`, `person_contact_number` (fed by Epicor `QuoteHed.PrcConNum`, the primary / sold-to customer contact) and `date_quoted`. On the Epicor Contact: `custnum`, `ship_to_number`, `contact_number`. Association type 148.

**What it does with a quote.**

| The quote | Result |
| --- | --- |
| Contact number blank or `0`, or no customer number | Skipped and counted: nothing is matched or linked. In Link Health it is a gap, bucket Fix in Epicor (`quote_contact_number_blank`: "Add the contact to the quote in Epicor."; `quote_customer_number_blank`), and on the Review list |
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
| A plain number below 6000 (`5999`, `0`, `5999.9`) | Skipped. Not matched, not counted as no match, no ID or held, its associations left as they are. In Link Health: bucket Expected (`task_key1_below_cutoff`), left out of the percentage, listed on the Review page under Expected |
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

- It runs in every run, as the last step, in the service's mode: a dry run reports what would be written and sends nothing.
- Before writing, the service reads the deal, its quote associations and the quotes from HubSpot again.
- Held deals: Review, "Deal quote numbers", with the reason, links to the deal and its quotes, and a CSV. To settle one, type the right number into `quote_num` on the deal in HubSpot, or remove the quote association that should not be there; it leaves the list on the next live run.
- Where to see it: Last run on the admin page ("Deal quote numbers (`quote_num`): N written, N already there, N held for review, N failed"), the "Deal quote numbers" section and the `-deal-quote-numbers.csv` of every run report, the log line `deal quote numbers processed`, and the queries above.
- A failed write makes the run `completed_with_errors`, sends an alert, and is tried again next run.
- **Switching it off:** set `dealQuoteNumber.enabled` to `false` in `config/mapping.json` and deploy. Numbers already written stay.

**Deploying this change (migration 008).** The pre-deploy step applies `008_deal_quote_numbers.sql`, which adds the table `deal_quote_number_writes` and changes no existing row. The first run after the deploy reads every Epicor Task from HubSpot in full once, because the tasks in staging do not carry `key1` yet. If the service is live (`DRY_RUN=false`), that first run also writes the quote number onto every deal that qualifies: the portal read of 2026-12-02 found about 4,487 associated deals with one quote and a blank `quote_num`, and 44 that carry a different number, which will be held. Each write is a modification of the deal in HubSpot, so a HubSpot workflow triggered by `quote_num` would fire for those deals. To look before it writes: set `DRY_RUN=true` on the service before approving the deploy, let it make a run, read Last run and the report (`node src/cli.js report`; the "Deal quote numbers" section gives the number that would be written and lists the deals that would be held), run `node src/cli.js preflight` to confirm `key1` and `quote_num` against the portal, then set `DRY_RUN=false` again.

**What to expect in the numbers.** Epicor Task to Epicor Quote: about 1,828 tasks move out of the unmatched and no-ID counts into "skipped". Epicor Quote to Deal: quotes that have a deal which neither their deal ID nor a typed quote number led to count as linked from the run after their deal gets its number. The quotes on the "no match" list of the quote number rule have no deal at all, so nothing is written for them and that list does not shrink because of this change.

## Link Health: reasons, buckets and who acts

Added 2026-12-14; described in full in the README section "Link Health reasons". The aim is that every Link Health line reads 100% healthy, or every gap says why and who acts.

**How to read it.** Every record is in exactly one bucket per line. The percentage is healthy records over all records except the ones in Expected.

| Bucket | Who acts (as shipped) | What it means for the operator |
| --- | --- | --- |
| Healthy | No one | Linked |
| Expected | No one | Left out by agreement (tasks with `key1` below 6000). Not in the percentage |
| Fix in Epicor | Industrious (Epicor) | The value on the record is wrong or missing in Epicor. Send the list (CSV download) to whoever maintains Epicor |
| Fix in HubSpot | Industrious (HubSpot) | A record is missing or duplicated in HubSpot (a quote with no deal, a customer with no company) |
| Needs decision | Industrious, with PatchOps | The service will not choose: a quote number on two deals, a contact tie, a deal with two quotes whose amount is not set. Also what a write rule in `report` mode would do (owner PatchOps): it waits for the rule to be switched on, not for Industrious |
| Next run | The service | Nothing to do. The next live run links it |

The owners are roles as shipped. Put the names of the people who act in `linkHealth.buckets.<bucket>.owner`.

**Where to see it.** Link health on the admin page (a chip per bucket on each line; a chip opens the records). Review (totals per bucket, and per line a filter per bucket and a row per reason). Every list and CSV has the columns Reason, Owner and Action; the CSVs keep their earlier columns and add `Gap reason, Reason code, Bucket, Owner, Action`, and for Epicor Quotes `Parts inquiry`. Every run report, dry or live, has a "Link health" section with the same counts, and a `-gaps.csv` with one row per record that is not healthy. After a dry run the Review lists are as the last live run left them; use the report and the gaps CSV of the dry run.

**Reason, bucket, owner and action** (as shipped, from `linkHealth.reasons` in `config/mapping.json`; `{...}` is filled in from the record):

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

**The deal ID on a quote.**

| `hubspot_deal_id` on the quote | Result |
| --- | --- |
| Blank, and the quote has no deal | `quote_without_deal`, Fix in HubSpot: "Create the deal for this quote." Parts inquiries included; the column "Parts inquiry" (`parts_inquiry_y_n`) is there to filter them |
| Blank, and the quote has a deal that does not carry its quote number | `deal_link_unconfirmed`, Needs decision. `deal_quote_number_pending` (Next run) when the service is writing the number onto that deal |
| Not a number | `deal_id_not_a_record_id`, Fix in Epicor |
| A number that is no deal (deleted, or never one) | `deal_id_not_found`, Fix in Epicor |
| A deal that was merged into another, and the quote is on the surviving deal | Healthy |
| A deal that was merged into another, and the quote is not on the surviving deal | `merged_deal_link_pending`, Next run. A live run adds the association to the surviving deal; nothing is removed |
| The quote number is typed on more than one deal | `quote_number_on_multiple_deals`, Needs decision, also when the deal ID links the quote to one of them |

**Merged deals.** The surviving deal lists the IDs merged into it (`hs_merged_object_ids`), and the deal ID rule matches those too. Deal IDs that the staging copy cannot place are read from HubSpot by ID in every run, dry or live, before the rules run, at most 2000 a run (`rules.header_to_deal.resolveMerged.maxLookups`); the run report says how many were read, how many were merged, and how many do not exist. The ones that do not exist are kept in `merged_lookups` and read again once per `FULL_REFRESH_HOURS` (24). A deleted deal and a number that never was a deal cannot be told apart; both are `deal_id_not_found`.

**Changing a bucket, an owner or an action.** Edit `linkHealth` in `config/mapping.json` and deploy. No code change and no database change.

- Another bucket for a reason: `linkHealth.reasons.<code>.bucket`, one of `healthy`, `expected`, `fix_in_epicor`, `fix_in_hubspot`, `needs_decision`, `next_run`. A reason moved to `expected` leaves the percentage.
- Another owner: `linkHealth.buckets.<bucket>.owner` for the whole bucket, or `owner` on one reason.
- Another sentence: `linkHealth.reasons.<code>.action`.
- The admin page uses the new mapping for the records already listed, from the moment the deploy is up. Reports use it from the next run.
- The service refuses to start, with a message naming the entry, when a reason names a bucket that does not exist, a rule names a reason that is not under `linkHealth.reasons`, or `linked` is moved out of `healthy`.

**Deploying this change (migration 009).** The pre-deploy step applies `009_link_health_reasons.sql`: two columns on `review_items` (`reason`, `vars`), an index, and the table `merged_lookups`. No existing row is changed. On the first run after the deploy:

- Every Epicor Quote and every Deal is read in full once, because `parts_inquiry_y_n` and `hs_merged_object_ids` were not copied before. About as long as the 24-hourly refresh.
- The deal IDs on quotes that match no deal are read by ID (one batch request per 100 IDs, at most 2000 IDs).
- If the service is live (`DRY_RUN=false`), that run adds the association to the surviving deal for quotes that carry a merged deal's ID, and rewrites the Review list: one row per record and line, with the reason. Tasks with `key1` below 6000 and quotes that name no contact appear on it, under Expected and Fix in Epicor.
- Percentages drop on lines that have records without an ID; see "Common situations".
- Neither new property has been checked against the portal. Both are optional: if `parts_inquiry_y_n` is not the property's name the column is empty, and if `hs_merged_object_ids` cannot be read, merged deals are not followed and such quotes read `deal_id_not_found`. Run `node src/cli.js preflight`; it reports each optional property as present or "left out of the read". To look before the service writes, set `DRY_RUN=true` before approving the deploy, let it make a run, and read the "Link health" section of the report (`node src/cli.js report`).

## The checks and write rules of 2026-12-15

Added 2026-12-15; described in full in the README section of the same name. Four steps run in every run after the associations: orphan lines and tasks, parts deals for the backlog, the confidence check, and deal amounts.

**What ships switched off.** Every one of the three that write is in `report` mode in the mapping. A deploy by itself archives nothing, creates no deal and changes no deal amount, with `DRY_RUN=false` as well. The steps run, count, and fill their lists. Parts deals also wait for an exclusion in two workflows of the portal (below).

**Orphans are flagged, not archived** (Zach's decision of 2026-12-16; see "The orphan flag" below). The flag has no mode: a live run sets and clears it, a dry run only reports.

**What is switched on in production.** The service in Railway carries `DEAL_AMOUNT_MODE=apply`, set on Zach's go on 2026-12-16. `ORPHAN_LINE_ARCHIVE_MODE` and `ORPHAN_TASK_ARCHIVE_MODE` were `apply` from 10:00 AM to 12:18 PM Central that day and are `report` since: leave them there. `PARTS_DEAL_MODE` is not set. The README has the record under "The go-live of 2026-12-16". To stop a rule, set its variable to `report`; changing a variable restarts the service and a run starts at once. Removing a variable does not restart it: the running service keeps the old value until the next deploy or variable change.

| Rule | Variable | Values | As shipped | What `apply` does on a live run |
| --- | --- | --- | --- | --- |
| Orphan lines | `ORPHAN_LINE_ARCHIVE_MODE` | `off`, `report`, `apply` | `report`: flags | Do not use. Archives lines with no quote header in HubSpot whose Quoted flag is false or blank, once older than the grace period, instead of flagging them |
| Orphan tasks | `ORPHAN_TASK_ARCHIVE_MODE` | `off`, `report`, `apply` | `report`: flags | Do not use. Archives tasks with no quote header whose Key1 is 6000 or above, once older than the grace period, instead of flagging them |
| Parts deals | `PARTS_DEAL_MODE`, and the exclusion in workflows 1713001647 and 1744251267 | `off`, `report`, `apply` | `report` | Nothing until both workflows leave out deals marked "Created by cleanup service". Then: creates a closed, marked parts deal for each flagged backlog quote that has no deal |
| Confidence | none | | Monitoring only | Never writes |
| Deal amounts | `DEAL_AMOUNT_MODE` | `off`, `report`, `apply` | `report` | Sets the amount of every deal that differs from its one quote, open or closed |

Other settings, all optional: `PARTS_DEAL_ONLY_QUOTE_IDS` (a sample: Epicor Quote record IDs), `ORPHAN_ARCHIVE_GRACE_HOURS` and `PARTS_DEAL_GRACE_HOURS` (24), `PARTS_DEAL_CREATE_FOR` (`parts_flag` as shipped; any of `parts_flag`, `parts_line`, `neither`, separated by commas), `PARTS_DEAL_PIPELINE` (`707027574` as shipped), `PARTS_DEAL_BACKLOG_BEFORE` (`2025-09-01`). The same settings are in `config/mapping.json` (`orphanArchive`, `partsDeal`, `dealAmount`); a variable, when set, takes the place of the mapping's value. A mode that is not one of the three values stops the service at start, with a message naming the variable.

**Where to see what a rule would do.**

- Admin page, Link health: the block "Checks and write rules" has one entry per rule with its mode and the counts of the last run, dry or live.
- Admin page, Review, "Checks and write rules": the records. Orphans open under their line, by reason; parts deals, quote confidence, line confidence and deal amounts each have a list with a CSV download. These lists are as the last live run left them.
- Every run report: the sections "Orphan lines and tasks", "Parts deals for quotes with no deal", "Confidence" and "Deal amounts (Item B3)", and the files `-orphans.csv`, `-parts-deals.csv`, `-confidence.csv` and `-deal-amounts.csv`.
- The service log: `orphan records processed`, `parts deals processed`, `confidence checked`, `deal amounts processed`.

**What the counts mean.**

- Orphan lines: lines with no header, of which qualify (Quoted false, and Quoted blank, counted apart), of which past the grace period, and inside it. Then the flag: how many carry it (set in this run, from before), how many were cleared, how many HubSpot refused, how many were left untouched because of a percent confidence. Then the archives of 2026-12-16: how many came back from Jitterbit and how many the service created again. Left alone: Quoted true.
- Orphan tasks: tasks with no header and a Key1 not below the cutoff, of which qualify, past the grace period, inside it; the flag and the archives as for lines. Reported and never flagged: tasks below the cutoff with a quote number that is on no quote. Left alone: Key1 blank or not a number.
- Parts deals: quotes with no deal, flagged against not flagged (and not flagged with or without a parts line); of those, how many are not in the backlog (created on or after the backlog day; never given a deal) and how many are; of the backlog, how many are in a class that gets no deal, how many would be created, and how many cannot be.
- Confidence: per quote and per line, how many were compared, how many agree, how many are a gap (blank) and how many a mismatch (different).
- Deal amounts: deals with a quote, how many carry the quote amount, how many differ and would be set, open against closed with the number going up and down and the dollar change of each, the total change, and how many are held (more than one quote; quote on more than one deal; quote amount is 0). Held deals are not among the deals that differ, nor in the dollar totals.

**Switching a rule on.** Only when Zach has said go for that rule, and one rule at a time.

1. Read the rule's counts and list from the last run. For the whole portal at once, `node src/cli.js reconcile` in a shell on the service (a dry run) writes all four CSVs.
2. Parts deals only: see "Parts deals: the mark, the exclusion and the go-live" below. Nothing is created until Zach has added the exclusion to both workflows.
3. A small live sample: take a few record IDs from the rule's list or CSV and set them on the service in Railway in the rule's sample variable, together with its mode set to `apply`, in one change (each change of variables restarts the service, and a restart starts a run). The sample variables are `ORPHAN_LINE_ARCHIVE_ONLY_IDS`, `ORPHAN_TASK_ARCHIVE_ONLY_IDS`, `DEAL_AMOUNT_ONLY_DEAL_IDS` and `PARTS_DEAL_ONLY_QUOTE_IDS`: record IDs separated by commas. While one is set, the rule writes only the records it names and reports the rest as in `report` mode, run after run. A named record that is held, inside the grace period or already in sync is not written. Check the records in HubSpot and the rule's log download under Review. In the service log, `orphan records processed` and `deal amounts processed` carry the counts (`archived` or `updated`, `logged`, `outsideSample`), and there is one line per record written, read back from the database: `archive logged`, `deal amount change logged`.
4. Remove the sample variable and leave the mode at `apply`. The service restarts, and from the next live run the rule is applied to every record, up to its `maxPerRun` a run. The admin page then shows the rule as "Switched on".
5. Watch the first run: Last run and the rule's entry under Link health give the number archived, created or set, and the number failed.

**Switching a rule off.** Set the variable to `report` (or remove it; the mapping says `report`), or to `off` to stop the step running at all. The service restarts. A run in progress finishes with the mode it started with. Nothing already written is taken back.

**Undoing.**

- An archived line or task: the service settles each one itself. It is either back as a new record Jitterbit sent, or the service created it again; `record_archives` (`outcome`, `live_hubspot_id`) and the archive download say which. Do not restore the archived copy from the recycling bin by hand: there would be two records with one unique key.
- A flag: clear the checkbox on the record in HubSpot. While the record is an orphan past the grace period, the next live run sets it again.
- A created parts deal: set `PARTS_DEAL_MODE=report`, then delete the deal in HubSpot using the deal ID from `parts_deals_created` or the download. Check first whether a workflow has already acted on it (closed it, renamed it, emailed about it).
- A changed deal amount: set `DEAL_AMOUNT_MODE=report`, then set the deal's amount back to `amount_before` from `deal_amount_changes` or the download. With the rule still on, the next run sets it to the quote amount again.

The service has no command for any of the three; they are done in HubSpot, by hand or by import, from the download.

**The orphan flag.** In full in the README under "Orphan lines and tasks".

- The property: label "Waiting for quote header", internal name `waiting_for_quote_header`, a single checkbox, on Epicor Quote Line Items and on Epicor Tasks. The service owns it and creates it on its first live run; nothing else writes it (checked against the Jitterbit export and the portal's workflows on 2026-12-16).
- Set to Yes on an orphan line (Quoted false or blank) or task (Key1 6000 or above) that is older than the grace period of 24 hours. Cleared (blank) in the run that links the record to its quote, or when it no longer qualifies.
- For a dashboard: filter "Waiting for quote header is not equal to Yes".
- Link health: a flagged record is "Waiting for its quote header (flagged)", in Expected, and left out of the percentage.
- A line with a percent confidence is never written, to set or to clear: Jitterbit sends such a line to Epicor when it is modified (list 245). Those are counted in the run ("left untouched because they carry a percent confidence"); an orphan among them is on the Review page under Needs decision.
- Where to look: the Overview and Review blocks "Orphan lines" and "Orphan tasks" (badge "Flagging, not archiving"), the report section "Orphan lines and tasks", `-orphans.csv`, the table `record_flag_changes`, and the service log lines `flag set`, `flag cleared` and `orphan records processed` (`flag`: `set`, `cleared`, `failed`, `held`, `clearHeld`, `logged`).
- If the property is missing or unusable: the run says so under "Properties the service owns" and completes with errors when it could not be created or is not a checkbox. Nothing is flagged until it is there. Do not create it by hand with another type; if it has to be created by hand, make it a single checkbox with exactly that internal name.

**The records archived on 2026-12-16.** 283 lines and 88 tasks were archived before archiving was stopped. Each archive is settled once it is 60 minutes old: `returned` when a record with its `line_item_id` or `task_id` is in HubSpot again (Jitterbit sent it), `restored` when the service created it again with its values, the same key and the flag. HubSpot has no API to restore from the recycling bin, so a restored record has a new record ID; the archived copies stay in the recycling bin. The report section "Orphan lines and tasks" and the service log (`record restored`, `archives settled`, and `restore` in `orphan records processed`) carry the counts; the archive downloads under Review say what became of each record. Settled on 2026-12-16 at 1:22 PM Central by the first live run with the flag: 268 lines and 86 tasks returned, 15 lines and 2 tasks created again; nothing is open. An archive that is `held` (the archived record carried a percent confidence or a reason code) or `failed` stays open and is listed in every run until someone decides; there was none.

**Parts deals: the mark, the exclusion and the go-live.** Zach's decisions of 2026-12-16: backlog only, flagged quotes only, created closed (Closed Won when the quote's Closed Reason is a won code, Closed Lost with reason L18 otherwise); and, because a created deal would reach Epicor through Jitterbit on two paths, Epicor stays untouched: every deal the service creates is marked, and Zach adds an exclusion for marked deals to the two workflows.

- The mark: deal property "Created by cleanup service" (`created_by_cleanup_service`), a single checkbox in the group Deal Information, owned and created by the service, set to Yes in the request that creates the deal.
- The exclusion, the same in both workflows: in the enrollment trigger, inside the existing filter group on the associated Deal, joined with AND: **Created by cleanup service** - **is unknown**. Save without enrolling existing records.
  - 1713001647 "Epicor Quote Creates Deal > Write Deal ID Back to Epicor Quote": the group reads "Deal: Record ID is known".
  - 1744251267 "Deal = Closed Lost > Update Epicor Quote Status to Lost": the group reads "Deal: Deal Stage is any of Closed Lost (Sales Pipeline), Closed Lost (Parts Pipeline)".
  - Lists 241 and 308 need no change. The same filter on 560066058 "Update Deal Name" is optional (it renames the deal to the company's name; it does not reach Epicor).
- The guard: every run reads both workflows (read-only) and checks the filter. Until the property exists and both carry it, nothing is created whatever `PARTS_DEAL_MODE` says. The report section "Parts deals for quotes with no deal", the parts deal list under Review and `preflight` name the workflow where it is missing; `parts deals processed` in the service log has `blocked` and `marker`.
- The go-live, only when Zach has said the exclusions are in:
  1. Check: the last run's report (or `preflight`) says "exclusion in place: yes" for both workflows, and the deal property exists.
  2. Pick about 10 Epicor Quote record IDs from the parts deal list (status "Would be created"), with at least one whose deal stage reads Closed Lost and that has Epicor Tasks. Set `PARTS_DEAL_ONLY_QUOTE_IDS` to them and `PARTS_DEAL_MODE=apply`, in one change. Leave `PARTS_DEAL_STAGE` unset.
  3. After the run: each named quote has one deal, marked, in the stage the list said. On each quote `hubspot_deal_id` is still blank and Closed Lost is unchanged; the quote's last modified date did not move; no named quote is in list 241 and none of its tasks is in list 308. The enrollment history of both workflows shows no new enrollment for those quotes. Workflow 560066058 will have renamed the deals.
  4. Only then set `PARTS_DEAL_ONLY_QUOTE_IDS` to an empty value (a removed variable does not restart the service). The rest follow, 500 a run.
- A quote whose deal the service created never gets `hubspot_deal_id`. Link health counts it as linked from the next run, through the association and the deal's `quote_num` (rule 4).
- To stop: `PARTS_DEAL_MODE=report`. `partsDeal.hold.active: true` in the mapping stops the step whatever the workflows say.

| Workflow | Effect on a parts deal created closed |
| --- | --- |
| 1713001647, Epicor Quote Creates Deal > Write Deal ID Back to Epicor Quote | Would write the deal's ID to the quote; the quote would enter list 241, which Jitterbit reads every 2 hours to update the quote in Epicor. **Would reach Epicor; kept from firing by the exclusion** |
| 1744251267, Deal = Closed Lost > Update Epicor Quote Status to Lost | Would set Closed Lost = Yes on the quote of a deal created in Closed Lost; the quote's Epicor Tasks would enter list 308, which Jitterbit reads to complete the task in Epicor as lost. **Would reach Epicor; kept from firing by the exclusion** |
| 560066058, Update Deal Name | Every created deal with a company: renames it to the company's name and moves the old name to Deal Short Name |
| 1695293054, Parts Deal Age 90+ Days > Deal Stage = Closed Lost | Changes nothing on a deal created in Closed Lost with L18, and leaves a Closed Won deal alone |
| 1632151885, Stage Based Close Date Alert | Enrolls the deal; no email is expected, because the deal is created with its close date |
| 1632139168, Close Date (Deals) Monitoring | No email is expected: the close date taken from the quote lies in the past |
| 1785647671, Copy Closed Lost Reason Code from Deal to Epicor Quote | Does not fire for the Parts pipeline |

The list is `partsDeal.sideEffects` in the mapping, the two workflows that must carry the exclusion are `partsDeal.marker.exclusions`; the README has them in full. The workflow that creates parts deals itself (1667232532) takes a quote once, when it is flagged, and is not set off by a deal; the service never creates a deal for a quote created on or after the backlog day, so the two do not overlap.

**Deploying this change (migration 010).** The pre-deploy step applies `010_archive_parts_deals_amounts.sql`: the three log tables, and the open rows of `deal_amount_holds` closed as `superseded`. No existing row of any other table changes. After the deploy:

- The first run copies every Epicor Quote, Epicor Quote Line Item, Epicor Task and Deal in full once, because the properties the new steps read (`quoted`, `line_item_id`, `task_id`, the confidence properties, the quote's `name` and `hubspot_owner_id`) were not copied before. About as long as the 24-hourly refresh.
- Nothing is archived, created or changed by it, in a dry-run service and in a live one.
- Link health changes for the records the new rules cover. Orphan lines and tasks that qualify move from "Fix in Epicor" to "Needs decision" with the owner PatchOps ("would be archived"), or to "Next run" while they are inside the grace period. Backlog quotes in scope move from "Fix in HubSpot" ("create the deal for this quote") to "Needs decision" with the owner PatchOps ("a parts deal would be created"). The percentages do not change: these records were not healthy before and are not now.
- The page "Deal amount changes held" is gone, with the guard. Its address leads to the new deal amount list. Changes that were held or released and not yet applied are closed; the deals are now on the deal amount list as "Would be set", like every other deal that differs.
- `reconcile --deal-amounts` is refused (exit code 2). Nothing replaces it: with the rule switched on, every run does what the catch-up did.
- The mapping settings of the earlier deal amount rule (`skipClosedDeals`, `requireNewLines`, `guard` and the rest) are no longer read.

**Deploying the change of 2026-12-16 (migration 011).** The pre-deploy step applies `011_orphan_flag_restore.sql`: five columns on `record_archives` and the table `record_flag_changes`. No existing row changes. Deployed on 2026-12-16 at 1:20 PM Central; the first run did what is listed here (1 line and 1 task flagged, 15 lines and 2 tasks created again). The first live run after the deploy:

- creates the three properties (`waiting_for_quote_header` on Epicor Quote Line Items and on Epicor Tasks, `created_by_cleanup_service` on Deals);
- copies every Epicor Quote Line Item and Epicor Task in full once, because the flag is a newly read property;
- flags the orphans that are past the grace period, and creates again the archived records that did not come back;
- archives nothing and creates no deal.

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
