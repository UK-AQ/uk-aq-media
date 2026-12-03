# Publisher RSS retries and diagnostics

## 2 December 2026 TEST correction

Carbon Brief's configured feed returned a single allowed HTTPS redirect to
`https://www.carbonbrief.org/feed`. The destination returned HTTP 200 and
`application/rss+xml; charset=UTF-8`, with 1,067,861 decoded bytes of valid RSS
and 12 items. The route uses 2 MiB in both the reader and parser, including the
shared RSS metadata path when selected. All other RSS routes retain 1 MiB.
The 20-second read deadline and existing item and publisher permissions still apply.
The configured Phys.org Environment feed returned HTTP 301 with
`http://phys.org/rss-feed/earth-news/` as its destination. The HTTP scheme and
broader section make that destination ineligible. The transport correction needs
a verified first-party HTTPS Environment feed.

The generic publisher RSS consumer acknowledges deterministic feed validation
failures after the failed-run update succeeds. Diagnostics record the retry
decision and, when available, the byte ceiling, decoded bytes read before abort,
or a bounded redirect rejection reason. The original error and failed status
remain visible. Transient errors keep their existing retry delays, source-wide
cooldowns and successful-scan supersession.

Admin and Discovery use the route-level `poll_phase_utc` string in OpenAQ's
existing D1 publisher configuration. A missing or invalid phase prevents normal
OpenAQ scheduling and appears in health. Otherwise-permitted RSS metadata,
retry and operator paths continue to use their existing checks. Phase changes
take effect on the next D1 read. Media selects the six-hour phase within the
existing two-hour dispatch cadence and allows
delayed requests within the phase's two-hour dispatch window. The additive D1
migration `0072_openaq_media_poll_slot.sql` makes each normal slot reservable
at most once. The reservation survives an ambiguous Queue send, so a failed
enqueue can leave that slot empty. The scheduler reports the failure and can
try again at the next phase. An expired first delivery of scheduled work makes
no feed request. Existing retry and operator-authorised deliveries remain
eligible outside the normal phase, subject to the existing cooldown and
supersession checks.

Media health includes each route's cadence and next eligible normal slot,
cooldown deadline, latest failed scan and last success in the existing
45-day evidence window. The OpenAQ overdue-success threshold is nine hours.
The shared Ops dashboard displays these fields for hosted and local use.
Acceptance still requires authorised real TEST discovery.

### Operator phase configuration

After the authorised Media deployment has applied migration
`0072_openaq_media_poll_slot.sql` and both revised Workers are serving, set the
phase in that environment before the next scheduled acceptance run. Earlier
Workers reject the additional route field. Fresh databases require the same
explicit step after the base migrations have created the OpenAQ source. The
migration and seed leave phase selection to the operator.

In the approved Media checkout, load the existing Media Cloudflare API token
for the selected environment as `CLOUDFLARE_API_TOKEN`. Define this shell function
to read the existing account and database values from the corresponding Media
repository. The command verifies the account/database pair and the exact source,
route, URL and item limit before assigning a phase. It changes only the matched
route field and reads the result back. Compare the IDs printed by the initial
`read` with the intended environment before running `set`.

```sh
openaq_phase() (
  set -eu
  media_repo="$1"
  shift
  : "${CLOUDFLARE_API_TOKEN:?Load the existing Media Cloudflare API token}"
  CLOUDFLARE_ACCOUNT_ID="$(gh variable get UK_AQ_MEDIA_CLOUDFLARE_ACCOUNT_ID --repo "$media_repo")"
  UK_AQ_MEDIA_CFLARE_D1DB_ID="$(gh variable get UK_AQ_MEDIA_CFLARE_D1DB_ID --repo "$media_repo")"
  export CLOUDFLARE_ACCOUNT_ID UK_AQ_MEDIA_CFLARE_D1DB_ID
  node scripts/configure-openaq-poll-phase.mjs "$@"
)
```

For authorised TEST operation, use `02` for 02:00, 08:00, 14:00 and 20:00 UTC.

```sh
openaq_phase TEST-uk-aq/uk-aq-media read
openaq_phase TEST-uk-aq/uk-aq-media set 02
openaq_phase TEST-uk-aq/uk-aq-media read
```

For a separately authorised future LIVE rollout, load the existing LIVE token
and use `00` for 00:00, 06:00, 12:00 and 18:00 UTC.

```sh
openaq_phase UK-AQ/uk-aq-media read
openaq_phase UK-AQ/uk-aq-media set 00
openaq_phase UK-AQ/uk-aq-media read
```

Read-back should show `phase_state` as `valid` and the selected
`poll_phase_utc` string. Verify the same value in Media health. Restoring a
previous valid phase uses the same command and preserves reservations, retry
deadlines and history. A rollback to Workers that predate route-phase support
requires separately removing the route field before switching those Workers back.

## Original October 2026 implementation

## Scope and scheduling

This change is confined to TEST Media source and is promotable unchanged through
the existing environment configuration. It does not deploy, apply D1 migrations,
enable scheduling, alter LIVE, or change publisher/article/publication policy.
The original runtime files are preserved in `archive/2026-10-20/`.

Normal discovery is initiated by the authenticated `POST /scheduler/run` receiver
from the central Ops scheduler at `0 */2 * * *`. The native `scheduled()` handler
is a dormant fallback; Media Wrangler has no native Cron trigger. The sibling
TEST Ops checkout currently has that job **disabled**, with the older standalone
service URL still in its configuration. That is not evidence of an active TEST
schedule or a valid TEST origin. No Ops file or remote setting is changed here.

Queue settings remain batch size 1, concurrency 1, three retries after the first
attempt, and a default five-minute retry delay. Supported generic publisher RSS
work overrides only the delays below; other discovery adapters retain that default.

## Retry behaviour

| Failure | Delay requested after attempts 1 / 2 / 3 |
| --- | --- |
| `feed_http_429`, without a usable hint | 15 / 30 / 60 minutes |
| `feed_http_522`, `feed_timeout`, `feed_fetch_failed` | 10 / 20 / 40 minutes |
| 429 with valid `Retry-After` | Hint, with a five-minute minimum and twelve-hour maximum |

`Retry-After` accepts integer delta-seconds and HTTP-date wire formats. Missing,
malformed, negative, non-finite or expired hints use the progressive fallback.
Recognised values are bounded to 64 characters; arbitrary malformed text is
discarded. Dates are rounded up to whole seconds. Zero/short hints wait at least
five minutes; hints exceeding twelve hours are explicitly marked `capped`.
This cap is an application limit, not a claim that the publisher requested a
shorter wait. Publishers requesting longer waits need operator review if failures
continue; there is no proxy, identity rotation, or alternative URL.

The timeout remains 20 seconds across request, allowed redirect and stream reads.
HTTP 522 remains `feed_http_522`, and an actual local deadline remains
`feed_timeout`. A known HTTP failure is preserved even if cancelling its body
fails. Feed size, XML, redirect, domain and identity checks remain in place.

The existing failed-run finish UPDATE stores a source-wide `retry_not_before`.
The scheduler performs one read and omits publishers whose cooldown has not
expired. A delivery rechecks the cooldown before starting a scan and uses
`message.retry({ delaySeconds })` on the same message when necessary. It does not
enqueue replacements or write synthetic scan attempts. Shared cooldowns protect
all generic RSS routes belonging to the same source.

Work already queued at the cooldown boundary can overlap with a delayed retry.
If the same route has completed a successful scan that started since the message
was enqueued, the obsolete delivery is acknowledged as `superseded`, with the
successful run ID in its log. Earlier failed runs stay failed; this does not
record a failed retrieval as successful. Under the original October policy,
all other failed retrievals requested retry. Single consumer concurrency serialises
these checks and feed requests.

## Before and after the reported failures

Previously, every OpenAQ 429 requested the same five-minute delay and discarded
the publisher's retry hint. A job starting at 08:00 could therefore request the
feed at approximately 08:00, 08:05, 08:10 and 08:15, then exhaust its retries.
The next two-hour dispatch could introduce another job regardless of throttling.

Without a usable hint, the same job now attempts at approximately 08:00, 08:15,
08:45 and 09:45. A success stops retries normally and retains the existing article
deduplication and counters. A 429 with `Retry-After: 10800`, or an equivalent
future HTTP-date, instead requests a three-hour delay. The 10:00 dispatch omits
OpenAQ while that cooldown is active. Delivery-time checks protect previously
queued work, including an older delayed job overtaken by a successful newer scan.
These are policy examples, not claims to have replayed the reported LIVE jobs.
The reported 62 successful scans and 48 failed attempts remain distinct evidence;
this implementation does not reclassify that historical sequence or guarantee
that all 70 distinct jobs would succeed.
The last confirmed 20 October 08:06 UTC success (10 items, 4 updates) would keep
its normal accounting; later throttling attempts would retain separate failed runs.

Impact on Urban Health keeps its existing feed URL. In the absence of recovery,
its 522/timeout sequence attempts at approximately 0, 10, 30 and 70 minutes, plus
actual request/queue latency, instead of 0, 5, 10 and 15 minutes. Cooldowns also
protect any overlapping work. Each 522 and local timeout remains a separate
failed run with its original error code; only a genuinely completed scan succeeds.
The reported 06:02 UTC success remains successful evidence, independently of the
eight subsequent 522/timeout attempts.

## Stored and logged evidence

Migration `0051_publisher_rss_retry_diagnostics.sql` adds two nullable columns to
`media_discovery_runs`: `feed_diagnostics` (a JSON object limited to 1024 characters)
and `retry_not_before` (UTC ISO deadline), plus a partial source/cooldown index.
Persistence across Worker instances and two-hour dispatches is why a migration
is needed; process-local memory cannot honour a publisher cooldown reliably.
Historical rows stay unchanged. There is no new diagnostics table or per-success
HTTP write, and no extra write per failed attempt beyond its existing finish.

The JSON includes HTTP status if received, elapsed request duration, failure
stage and kind, recognised Retry-After value/state/interpreted seconds, validated
CF-Ray ID, and chosen retry delay/reason. Run/source/route/message IDs and
one-based attempt are already stored on the run. `source_scan_exception` and
`discovery_message_failed` join that context with HTTP evidence and retry deadline
in structured Worker logs. The latter records the actual delay requested from
Queues after evidence persistence. Low-level feed logs contain only bounded
HTTP evidence. Exception messages, credentials, bodies, article HTML and request
URLs are excluded. Error codes remain unchanged and bounded.

The existing authenticated Publisher run APIs select `r.*`/`*`, and the Ops
Publisher Diagnostics expansion renders the stored row. It therefore exposes
both new fields without editing Ops or changing the API's existing fields;
`feed_diagnostics` is JSON text inside that row. The existing run duration remains
whole-scan duration; `request_duration_ms` is the separate feed duration.

## Structural validation

- Existing `npm run check` checks through TypeScript passed, including the
  publisher RSS check and the research/topics check, which loads all migrations
  into its existing in-memory SQLite database.
- `XDG_CONFIG_HOME=/workspace/uk-aq-media/work/wrangler-config WRANGLER_SEND_METRICS=false npm run build`
  passed for all four Workers, using Wrangler's `deploy --dry-run` only. The first
  default build failed because the sandbox home lacked Wrangler's config directory;
  using its supported workspace config path resolved that environment issue.
- `git diff --check` passed, and archived originals match the base revision.
  No new functional tests or pre-implementation simulations were added. No
  discovery endpoint was invoked for this task.
- The existing PR workflow additionally invokes `npm run research-news:live-check`,
  but that script is absent from the current base `package.json`. This unrelated
  CI mismatch is left unchanged; it can fail the PR after the regular checks pass.

## TEST validation after separate deployment authorisation

1. Verify the intended TEST account, D1 binding, Queue and service origin through
   existing deployment configuration. After separate authorisation, apply 0051
   before deploying this Worker. Missing schema fails explicitly; there is no
   environment fallback. Do not enable the disabled Ops entry against its older
   service URL. Scheduler configuration and activation require their own scope.
2. Through an authorised genuine TEST discovery dispatch or the verified TEST
   two-hour schedule, observe OpenAQ and Impact on Urban Health in Publisher Runs.
   Confirm real successful scans still find/update articles normally, existing
   canonical identities are reused, and editorial approval stays unchanged.
3. If a genuine upstream failure occurs, expand its Diagnostics and correlate
   run and queue message IDs in Worker observability. Confirm 429 vs 522 vs timeout,
   stage, duration, safe hint interpretation and requested retry delay. Check that
   a failed attempt stays failed and a later successful scan has its own run.
   Do not induce throttling or inject artificial queue messages to force a failure.
4. During a real cooldown, confirm scheduled logs show the source deferred and
   `queued` reports only actual queued work. Inspect delivery logs for any already
   queued message's cooldown/superseded decision; confirm it makes no feed request
   during the cooldown and creates no synthetic successful scan or new queue job.
5. Follow the genuine job across its normal retry budget and subsequent schedules.
   Confirm request spacing is no earlier than the persisted deadline and that
   unchanged sources continue to complete. If no genuine 429/522/timeout occurs,
   report that branch as unobserved, rather than claiming functional acceptance.

A bounded operator query after authorised TEST deployment can inspect:

```sql
SELECT id, source_key, discovery_route_key, queue_message_id, attempt,
       started_at, status, error_code, retry_not_before, feed_diagnostics
FROM media_discovery_runs
WHERE source_key IN ('openaq', 'impact-on-urban-health')
ORDER BY started_at DESC, id DESC LIMIT 50;
```

## Limits and documentation handover

Queue retries are finite. Cooldown deferrals also consume delivery attempts;
there is no retry-budget extension, replacement work or new dead-letter queue.
The logged delay is a retry request, not a promise of another delivery after
exhaustion or Queue retention expiry. The last failed attempt still stores a
cooldown (60 minutes for hintless 429; 40 for the listed transient failures), so
fresh scheduled work does not immediately restart a burst. Recovery after an
expired cooldown and exhausted job waits for the next normal dispatch.

Successful-scan supersession avoids overlapping requests for already-fetched
routes, but this is not a general queue singleton/lease. Safety assumes the
existing single discovery consumer and that feed acquisition uses this path.
D1 evidence-write failure is logged; the same message still receives its bounded
retry, but cross-message cooldown persistence cannot be guaranteed during a D1
outage. A twelve-hour cap can precede an unusually long publisher hint. Actual
publisher recovery and TEST runtime behaviour remain unvalidated until separately
authorised deployment and genuine operation.

The read-only system documentation should subsequently describe these generic
publisher RSS delays, durable cooldowns, supersession and nullable diagnostics.
No authoritative documentation repository is edited by this change.

Queue API compatibility was checked against installed Workers types and the
[Cloudflare retry API](https://developers.cloudflare.com/queues/configuration/batching-retries/)
and [Queue limits](https://developers.cloudflare.com/queues/platform/limits/).
