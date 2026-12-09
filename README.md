Breathe London Communities is an enabled, manual/Standard UK publisher with one bounded
Squarespace News RSS route (`https://www.breathelondon-communities.org/news?format=rss`, maximum 20 items).
Its specialist News candidates remain Pending for editorial review. Preview validation allows
the exact `static1.squarespace.com` site path `/static/67f93e370d213673ed23e496/`
for this publisher, upgrading its HTTP metadata URLs to HTTPS, and its observed HTTPS
redirect destination on `images.squarespace-cdn.com` under `/content/67f93e370d213673ed23e496/`.
Other CDN sites remain excluded. Verify real thumbnail retrieval in TEST before LIVE promotion.

# UK AQ Media

## Families for Clean Air publisher previews

The redesigned FFCA Webflow news index supplies candidate links; images are selected
from each individual article's bounded presentation metadata rather than adjacent
index images. The shared remote-preview validator permits the exact HTTPS host
`cdn.prod.website-files.com` only under `/6a5c2ef397f2467acf4d41b7/` for the FFCA
publisher domain. Other Webflow tenant paths remain excluded for FFCA. Migration
0068 gives previously checked, image-less remote-preview articles a one-time
recheck and normalises legacy domain-only publisher labels without changing
editorial decisions or article identity.

## DSAWSP publisher source

Doctors and Scientists Against Wood Smoke Pollution is an enabled, manual-review publisher
source. Scheduled discovery reads at most 20 newest `/blog/...` links from its first-party
"Wood smoke news and extras" index. Each candidate receives one bounded, publisher-domain-only
HTML metadata read for its title, `.blog-date`, `.category-link`, and head preview image; no body
copy is retained or sent to AI. DSAWSP Webflow previews may use only the exact
`cdn.prod.website-files.com` hostname and continue through the normal remote-preview proxy.

## Communities Against Woodsmoke publisher source

Communities Against Woodsmoke is an enabled manual/Standard publisher source. Its single
scheduled work unit makes one bounded HTML request to the configured first-party `/blog/`
index. Extraction is limited to the region after “Check out the latest blog articles below”
and before “Other groups campaigning against woodsmoke pollution”; only titled HTTPS
publisher links with an associated `D Month YYYY` date become candidates, in index order,
up to 20. The index is not treated as a sitemap, `/feed/` is not used, and article pages are
not fetched to establish candidates. Index prose and excerpts are not retained or sent to AI.
After acceptance, the existing generic bounded article-head path may obtain presentation
metadata under `remote_preview`; there is no CAWS-specific external image-host exception.
Real CAWS publisher images continue through the versioned `/article-images/:id` route. When
an approved CAWS article has no publisher image and both source and article image policies
still permit remote previews, the public feed instead uses the bundled Media public asset at
`/source-images/communities-against-woodsmoke-default.png`. This is a presentation-only
fallback and is never stored in `media_articles.og_image_url`.

## Mums for Lungs publisher source

Mums for Lungs is an enabled manual/Standard publisher source discovered through its single,
bounded first-party News RSS route. Author, publication date, categories and publisher-selected
image metadata use the generic RSS adapter and normal AQ relevance filter. Its policy remains
`search_index_policy='metadata_only'`; feed-body indexing must not be enabled until explicit
publisher permission is obtained.

## Excluded research-news publishers

`bioengineer.org` and `scienmag.com` are intentionally excluded from the News pipeline.
Migration `0043` historically added dedicated RSS discovery for the two publishers; migration
`0046` retires those source rows and blocks both publisher domains through
`media_source_domain_blocks`. Their ten RSS routes are no longer present in the checked-in
publisher allow-list or scheduled discovery.

The useful AQ relevance vocabulary introduced alongside the former feeds remains. Terms such as
`wood smoke`, source apportionment and context-qualified biomass combustion can still identify
relevant reporting from reputable publishers. When no suitable news coverage exists, the primary
paper belongs in the separate Research workflow rather than being promoted through these blocked
publishers.

Existing article and editorial history is preserved. The block prevents future publisher
admission through the domain-block boundary and the retired sources are no longer scheduled; it
does not rewrite historical article statuses.

## University of Exeter News publisher source

University of Exeter News is an enabled manual/Standard publisher source discovered through its
first-party `https://news.exeter.ac.uk/feed/` RSS feed. It uses the generic publisher RSS
adapter, metadata-only indexing and the normal deterministic AQ relevance filter, so unrelated
University news is discarded before article persistence. Title AI remains disabled.

## Impact on Urban Health publisher source

Impact on Urban Health is an enabled, manually reviewed UK publisher discovered through its
first-party `https://urbanhealth.org.uk/feed` RSS feed. The existing bounded generic RSS
adapter applies deterministic air-quality relevance filtering to its wider urban-health
coverage. Discovery is metadata-only, retains no RSS body or excerpt and does not use AI;
publisher images remain remote previews unless separately authorised.

Migration `0049` promotes the existing manual `urbanhealth.org.uk` source into the
configured publisher, preserving previously entered article IDs, URLs, approval decisions,
title choices and image selections. Existing IoUH articles do not become auto-approved.

## Healthy Air Coalition publisher source

Healthy Air Coalition (`healthyair.org.uk`) is an enabled manual/Standard specialist
UK clean-air publisher discovered through its verified first-party WordPress
`https://www.healthyair.org.uk/feed/` RSS route, bounded to 20 newest items per
scan. As a specialist clean-air publisher its News posts enter Pending without
the general broad-topic AQ headline filter; the editorial reviewer decides
whether individual posts are suitable. This does not change relevance policy
for any other publisher. WordPress's technical `hacadmin` feed byline is not
presented as a human author. No RSS excerpt or body is retained or sent to AI;
search indexing is metadata-only, title AI is disabled, and images use the
existing remote-preview policy. Migration `0053` registers the source and
converges earlier manual/dynamic publisher identities without changing existing
article editorial decisions or selected presentation fields.

## Climate Thoughts with Brian publisher source

Climate Thoughts with Brian (`climatewithbrian.com`) is an enabled manual/Standard
publisher discovered from its first-party WordPress `/feed/` RSS route, bounded to
20 newest entries per scan. Its wider environmental coverage uses the existing
deterministic air-quality relevance filter, so unrelated subjects do not enter
the News editorial queue. Relevant articles remain Pending for human approval.
Discovery is metadata-only with no feed-body indexing or title AI, and images
use the existing remote-preview policy.

Migration `0052` installs the configured source and converges any existing
manual/dynamically discovered article identities without altering editorial
approval decisions or previously selected titles and images. The publisher's
UK domain scope is separate from article Topics.

## See The Air publisher source

See The Air is an enabled **manual/Standard** specialist publisher discovered through its
first-party `https://seetheair.org/feed/` RSS feed. Its broad feed uses the normal
deterministic AQ relevance filter, metadata-only indexing and disabled title AI. Discovery may
inspect only the bounded RSS image metadata/content-encoded preview path already used by the
generic adapter; feed-body HTML is not persisted or supplied to AI.

Because the site mixes original air-quality analysis with reviews and promotional material,
the checked-in source gate rejects clearly non-News forms before persistence: Review/Comparison
posts, Year in Review, buying/shopping/gift guides, market-matrix promotions and webinar
announcements. Other relevant posts remain Pending for human editorial review rather than being
auto-approved. The filter is intentionally narrow so original measurements, policy/standards
analysis, sensor/monitoring developments and substantive indoor-air commentary can still reach
the News queue.

Migration `0047` converges earlier manual/dynamic `seetheair.org` identities onto the
configured source while preserving article status and editorial history. The publisher is
classified `non_uk` for GDELT/domain scope; individual article Topics such as Worldwide remain
a separate editorial decision.

## NCAS publisher source

NCAS is an enabled manual/Standard publisher source using exactly three bounded first-party
News & Events tag indexes: `air-pollution`, `digital-atmosphere` and `air-pollutants`.
The adapter validates the complete three-route configuration before scheduling or consuming
work, preserves the selected tag across redirects, and never scans the unfiltered News & Events
index. A listing candidate is accepted only when its own publisher card contains the selected
tag. Of NCAS's publisher tags, only those same three configured tags are stored as article
topics. Article-head metadata remains bounded and may supply the existing remote-preview
thumbnail; rediscovery does not replace a non-null stored thumbnail or editorial approval state.

Standalone repository implementation: three Cloudflare Workers sharing authoritative
D1 state, with Queue-driven Air Quality News, Guardian, BBC News, Sky News and The
Independent RSS discovery, specialist Carbon Brief, OpenAQ, Phys.org, Mums for Lungs,
University of Exeter News, Impact on Urban Health and See The Air feeds, bounded DSAWSP, Communities Against Woodsmoke and NCAS
publisher-index adapters, and a
separate global GDELT Web NGrams batch that retains English AQ candidates globally but
promotes only relevant UK-publisher candidates into the existing Media system.
The public website reaches the approved homepage feed only through the sibling
cache proxy; browser code has no Media credentials or direct Media origin access.

The behavioural authority is the sibling
[Media contract](../TEST-uk-aq-system-docs/system_docs/media/media_contract.md).
This README describes this implementation, not a replacement contract.

## Workspace

| Area | Contents |
| --- | --- |
| `apps/media-public` | Approved public feed only; `MEDIA_DB` binding |
| `apps/media-admin` | Bearer-authenticated editorial reads/transitions and explicit title generation; `MEDIA_DB`, `AI`, `UK_AQ_MEDIA_ADMIN_TOKEN` |
| `apps/media-discovery` | Authenticated scheduler receiver, fixed-schema GDELT ingestion boundary and single Queue consumer; `MEDIA_DB`, `MEDIA_DISCOVERY_QUEUE`, `AI`, two dedicated HTTP secrets, and dormant `scheduled()` fallback handler |
| `packages/core` | Shared source/article/policy types, D1 source loading, canonical URL identity, HTTP helpers |
| `packages/discovery` | Shared bounded RSS handling, AQN/Guardian adapters, source-run/article/evidence persistence, typed work messages |
| `packages/gdelt` | Global Web NGrams windowing, strong-family matching, streaming Node scanner and D1 candidate/UK-promotion operations |
| `packages/enrichment` | Display-title prompt/provider seam, output validation and local/durable AI budgets; automatic generation remains policy-gated and explicit admin generation is separately authorised |
| `migrations` | Core tables/indexes/triggers, immutable initial source seed and forward policy/schema changes |
| `config/sources.seed.json` | Current target source permission/discovery posture |
| `scripts` | Seed validation/generation and local Wrangler tools |
| `docs/phase-1-handover.md` | Manual setup/deployment commands, validation evidence, real-operation checks and rollback |

Use Node.js 22.12+ and npm. Local D1 migration setup requires the repository's
pinned Wrangler version, `4.172.1`, installed with `npm ci`. Wrangler `4.132.0`
can fail at migration `0055` because its local SQL splitter truncates trigger
statements. The `4.172.1` pin has been verified to replay all 75 existing migrations.

From this repository root:

```sh
npm ci
npx wrangler --version  # Expected: 4.172.1
npm run types
npm run check
npx wrangler d1 migrations apply MEDIA_DB --local --config apps/media-discovery/wrangler.jsonc
```

`npm run check` validates the seed, focused AI accounting arithmetic and Guardian
image-candidate ranking, typechecks all apps and packages, and bundles each Worker with
`wrangler deploy --dry-run`. It does not deploy. `npm run types` regenerates each Worker's
binding interface from its config.
Wrangler-generated output, dependencies, local databases and local credentials are
ignored by Git. No broad functional test suite has been added.

Seed SQL is `0002_launch_sources.sql`, generated with `npm run seed:generate`.
It is an applied immutable baseline and inserts missing source identities only.
Current source configuration advances through reviewed later migrations; `0003`
moves only AQN's original `discovery_metadata_only` state to
`article_head_allowed`, while `0004` enables the bounded Guardian routes and adds
author-rule/route provenance; `0005` permits Guardian RSS preview images; and `0006`
adds current AI-title suggestion fields/daily reservations and narrowly advances AQN
and Guardian to metadata-only AI. Because `0006` had already reached `main`, `0007`
adds the replacement request-level neuron ledger without rewriting possibly applied
migration history. Any non-zero legacy daily counter is retained as unknown usage and
conservatively charges that UTC day's full local neuron budget. AQN and The Guardian
are enabled alongside the three manual publisher RSS adapters added by `0010`. Migration
`0011` expands those publisher routes, gives The Independent its explicit legacy
`independent.co.uk` domain family, and removes or retires Defra from the current source
catalogue without deleting referenced history. Migration `0012` adds Carbon Brief,
OpenAQ and Phys.org as manual/Standard generic RSS publishers. `0013` initializes the
generation-backed homepage latest-six state. `0014` adds GDELT checkpoint,
run/file/chunk evidence, global candidate/family state and the conservative publisher-domain
scope registry; `0015` adds separate malformed NGram accounting; and `0016` advances only
still-blocked GDELT dynamic publisher sources to `remote_preview`. Migration `0023` adds the
bounded CAWS Blog index with manual/Standard publication policy and publisher-index
provenance. Migration `0032` adds NCAS with exactly the three configured tag-index routes,
manual/Standard publication policy and publisher-index provenance. Migration `0039` adds
University of Exeter News as a manual/Standard generic RSS publisher using its first-party feed.
Four publisher adapters remain deferred.

## GDELT Web NGrams discovery

`.github/workflows/uk_aq_media_gdelt.yml` supports manual dispatch and is dispatched by the
TEST Ops central scheduler at minutes 10, 25, 40 and 55 each hour. It has no native GitHub
Actions Cron, so the Ops job is the sole scheduling authority; the separate Media RSS discovery
job remains a two-hour `worker_http` route. One concurrency group prevents overlapping workflow
runs. The Node 22 batch
streams and gunzips paired minute objects from GDELT's Web NGrams bucket; it does not use the
GDELT DOC API and does not scan bulk files inside a Worker or `/scheduler/run`.

The run uses a dedicated secret-authenticated backend boundary on `media-discovery`. Its
fixed routes accept only strict run, file, candidate-chunk, completion and failure shapes;
they cannot select SQL or invoke generic database work. D1 owns the checkpoint and all
candidate/article state. The runner holds only the current file's matched DOCID map and
candidate chunk data.

Exact bounds are a five-minute safety lag, 120-minute initial lookback, 15-minute overlap,
at most 240 new catch-up minutes and six new complete pairs per run. Limits are 200 matched
candidates/file, 600/run and two candidates per 128 KiB ingestion request. HEAD, file and
ingestion timeouts are 15, 120 and 30 seconds. Compressed caps are 96 MiB for NGram and
64 MiB for TOC; each decompressed stream is capped at 768 MiB. Raw decompressed-line framing
ceilings are 128 KiB for NGram and 1 MiB for TOC. The larger NGram framing allowance does not
make 128 KiB quadgrams valid: accepted quadgrams remain capped semantically at 4,096 characters.
Article URLs are HTTPS-only and capped at 2,048 characters; titles at 1,000 characters.
Both objects missing is normal. Partial pairs and structurally broken files fail without
advancing past undurable work.

The four normalised families are `gdelt-wood-burning`, `gdelt-wildfire`,
`gdelt-air-pollution` and `gdelt-air-quality`. Candidates deduplicate by the existing Media
canonical URL hash and retain provider-observation/file/family provenance separately from
`media_articles`. TOC `date` never becomes `published_at`, and TOC `img` is ignored.
Explicit domain scope wins, then registrable `.uk` is UK; generic TLDs remain unknown unless
mapped. Relevant UK candidates reuse configured publisher policy. An unknown UK domain gets
one deterministic disabled manual/Enhanced metadata-only source with AI disabled and
`image_policy='remote_preview'`. That image policy permits only bounded presentation-metadata
retrieval and validated remote preview use; it does not enable article-body retrieval, AI,
local image copying, ordinary source discovery, source enablement or automatic approval.
Non-UK, unknown and relevance-filtered candidates stay outside article/editorial/public
state. Promotions use shared article persistence and homepage latest-six reconciliation;
candidate-only writes cannot change the homepage generation.

Required GitHub configuration is `UK_AQ_MEDIA_GDELT_INGEST_URL` as a repository variable and
the same new `UK_AQ_MEDIA_GDELT_INGEST_SECRET` value as both a repository secret and discovery
Worker secret. The deployment workflow applies the Worker secret before deploying discovery.
`npm run gdelt:check` is the focused deterministic fixture; `npm run gdelt:run` is the real
batch entrypoint.

## HTTP surface

Public:

- `GET /articles?limit=20` — default 20, maximum 50; newest first by publication
  time (discovery time when absent), then descending ID.
- `GET /articles/search?q=...&fields=title,publication,author,content&limit=20` — approved
  article metadata only, using the normal bounded cursor and `no-store`. Metadata fields use
  case-insensitive substring matching. Content uses only a private, permission-gated derived
  term index and never returns bodies, snippets or index terms.
- `GET /articles/homepage/version` — no-store generation discovery for the homepage's
  exact current six approved articles. `GET /articles/homepage?generation=<n>` serves
  that fixed snapshot only when `n` is current; it returns 409 otherwise and uses an
  immutable 24-hour edge cache entry keyed by the generation. The generation advances
  only when that ordered six-item public snapshot changes.
- `GET /article-images/:id?v=<image-version>` — transiently cached publisher preview bytes
  for a permitted approved article; the SHA-256-derived version changes with the stored
  publisher URL, while the edge TTL remains 24 hours and the upstream limit remains 5 MiB.
- `next_before` is an opaque cursor. URL-encode it as the `before` parameter for
  the next page. No offset pagination or generic query language.

The response includes original headline/link/publisher, an optional publisher
compact display title, available date/author, structured tags, optional UK AQ
editorial fields with their human/AI origin, and a permitted UK AQ cached-preview
URL. Publisher-derived `preview_image_url` values contain the current stored-image version;
the proxy derives and validates that version from D1 rather than trusting arbitrary request
query parameters. An image-less CAWS article may instead use the absolute URL of its bundled
Media public static default, which is not routed through the publisher-image proxy.
Descriptions/bodies and internal fields are absent.
Only approved articles are selected. Successful responses allow five minutes of
caching; errors use `no-store`. Browser access remains same-origin through the cache proxy.

Editorial admin requests require `Authorization: Bearer <UK_AQ_MEDIA_ADMIN_TOKEN>` and use
`Cache-Control: no-store`:

- `GET /admin/articles?status=pending&limit=20` — optional status, maximum 50;
  status-filtered reads use feed chronology, unfiltered reads use update chronology.
- `GET /admin/sources?limit=20` — maximum 50.
- `GET /admin/runs?limit=20` — most recent runs, maximum 50.
- `GET /admin/ai-usage?limit=20` — current/recent UTC-day Workers AI request,
  title, token and neuron accounting; Cloudflare remaining capacity is explicitly estimated.
- `POST /admin/articles/:id/approve` — pending/rejected to approved.
- `POST /admin/articles/:id/reject` — pending/approved to rejected.
- `POST /admin/articles/:id/hide` — approved to hidden.
- `POST /admin/articles/:id/unhide` — hidden to approved.
- `POST /admin/articles/:id/display-title/accept-ai` — publish the current Pending
  AI suggestion as an AI-origin display title.
- `POST /admin/articles/:id/display-title/reject-ai` — reject the current Pending
  AI suggestion without publishing it.
- `POST /admin/articles/:id/display-title/generate-ai` — explicitly request or refresh one
  pending AI title suggestion for any existing article, using the shared model, prompt,
  request-level neuron ledger and daily Media budget. This does not alter source automatic-AI
  policy, the current display title, article status or approval state.
- `PUT /admin/articles/:id/display-title` with
  `{ "display_title": "Human wording" }` — set/change a human-origin title for any
  article; use `{ "display_title": null }` to clear it and restore publisher-title fallback.
- `GET /admin/display-title-repair?after_id=0` — preview up to 25 matches with before/after
  AI titles, skipped fields and row counts. Follow `next_after_id` until it is null.
- `PUT /admin/display-title-repair` with `{"articles":[{"id":123,"repair_token":"…"}]}`
  — apply up to 25 reviewed proposals from a preview. See [TEST title repair](#test-title-repair).
- `POST /admin/articles/:id/guardian-image-refresh/preview` with
  optional `{ "route_key": "guardian-environment" }` — check the preferred bounded Guardian RSS
  route first when supplied, then use the configured routes if needed. Return the stored
  and proposed publisher-supplied image metadata without mutation.
- `POST /admin/articles/:id/guardian-image-refresh/apply` with the previewed `route_key`,
  `expected_current_image_url`, `proposed_image_url`, and
  `"confirm_replace_existing": true` — refetch and revalidate the current RSS proposal,
  then replace that single Guardian article image using a compare-and-swap update.
- `POST /admin/guardian-image-refresh/preview` — fetch each of the fourteen configured,
  at-most-ten-item Guardian RSS routes once and return the bounded safe bulk-repair plan plus
  its deterministic `repair_token`, without mutation.
- `POST /admin/guardian-image-refresh/apply` with
  `{ "confirm_bulk_replace": true, "repair_token": "..." }` — rebuild the plan from fresh
  RSS and D1 state, reject a changed token with 409, then apply the still-current plan through
  one bounded compare-and-swap D1 statement.

Every article-status transition POST and explicit AI-title generation POST requires a unique
`Idempotency-Key` of 16–100 ASCII letters, digits,
hyphens or underscores (a UUID is suitable). Reuse the same key when retrying the
same action. A successful replay returns the original receipt with `replayed: true`,
even if another action subsequently changed the article. Reusing a key for another
article/action or requesting an invalid transition returns 409. A missing key is
400. Missing/wrong authentication is 401; unknown articles/routes are 404; storage
failure is 503. The explicit AI request key is incorporated into the durable neuron-ledger
identity, so retrying that request cannot admit a second inference; a completed replay returns
the still-current stored result when available. Status-transition POST bodies are unused. Display-title operations
do not change article status/revision or create article-status audit events; human
titles are single-line and bounded to 500 Unicode characters, not the 64-character
automatic-AI limit.
Guardian image refresh is never scheduled. The bulk path may fill a null image, or replace a
non-null image only when that exact stored URL is still present among the permitted candidates
for the same article in current configured RSS. Existing URLs absent from that candidate set are
reported as `ambiguous_existing_image` and left untouched; articles outside current RSS coverage
are counted and left untouched. Duplicate route sightings merge by canonical URL and cannot
produce duplicate writes. The single-article path remains available for explicit editorial
decisions. Both paths leave article status/revision and events unchanged.

A state change and append-only event commit atomically through SQL triggers.
`MEDIA_SYNC_TOKEN` is reserved for later read-only `/sync` endpoints and is never
accepted by `/admin`; no sync endpoint or MySQL mirror is implemented in this phase.
Source policy editing, UK AQ text/tag editing and dashboard UI are also deferred.

### TEST title repair

After authorised deployment through **Deploy UK AQ Media**, use the existing TEST Admin
Worker URL and bearer token. This change has no D1 migration.

1. Observe a normal TEST discovery run. On an eligible new Air Quality News or Guardian
   article with a publisher headline longer than 66 Unicode characters, check the article
   detail for a clean, at-most-66-character v4 suggestion and the usual automatic AI-origin
   display title. Check `GET /admin/ai-usage` before and after the generation checks for
   normal request/token/neuron accounting. Use a headline of 66 Unicode characters or fewer as a threshold control when one
   appears in the same run.
2. In the TEST editorial Title panel, refresh the AI suggestion on an existing article.
   The API equivalent is `POST /admin/articles/:id/display-title/generate-ai` with a unique
   `Idempotency-Key` header (a UUID is suitable). Compare `GET /admin/articles/:id` before
   and after. The refreshed v4 suggestion should be Pending, with its existing display
   title, publisher headline and article status preserved. Check meaningful punctuation
   in the generated examples where the publisher wording supports it.
3. Preview one page with the following command. Inspect the before/after proposals and
   skipped fields. For each additional page set `after_id` to the returned
   `next_after_id`, and save a separate preview. Sum page counts for the inspection.
   If no affected TEST records exist, record that limitation.

   ```bash
   after_id=0
   curl --fail-with-body -sS -H "Authorization: Bearer ${UK_AQ_MEDIA_ADMIN_TOKEN}" \
     "${UK_AQ_MEDIA_ADMIN_URL}/admin/display-title-repair?after_id=${after_id}" \
     -o "title-repair-preview-${after_id}.json"
   jq . "title-repair-preview-${after_id}.json"
   ```

4. Save before/after article detail and history for selected records, including a
   publicly visible AI title and a human title if available. Note the public homepage
   generation before applying. After reviewing the page and obtaining authorisation
   for repair, build the request below and retain only the reviewed article IDs. Submit
   it if `articles` contains at least one entry.

   ```bash
   jq '{articles: [.articles[] | select(.repair_token != null) | {id, repair_token}]}' \
     "title-repair-preview-${after_id}.json" > "title-repair-apply-${after_id}.json"
   curl --fail-with-body -sS -X PUT -H "Authorization: Bearer ${UK_AQ_MEDIA_ADMIN_TOKEN}" \
     -H 'Content-Type: application/json' --data-binary "@title-repair-apply-${after_id}.json" \
     "${UK_AQ_MEDIA_ADMIN_URL}/admin/display-title-repair"
   ```

5. Compare `matched`, `changed` and `skipped` and the returned IDs. Re-preview skipped
   IDs before retrying any stale proposal. Compare publisher and human titles, suggestion
   decisions, AI timestamps, model/prompt provenance, article status and publication
   history with the saved baseline. Only repaired AI wording and ordinary article update
   metadata should differ. Verify no new AI request, article event, social intent or News
   email event is attributable to repair. Read-only TEST D1 inspection can compare
   `media_news_approval_events` for the repaired article IDs.
6. Reload the TEST article preview and check the approved article in `GET /articles`
   once its existing five-minute cache has refreshed. If the article is in the public
   latest six, fetch `GET /articles/homepage/version` and then
   `GET /articles/homepage?generation=<returned generation>`. Confirm the new snapshot
   shows the corrected wording. A suggestion-only repair should leave public wording
   and the homepage generation unchanged when there are no other feed changes. Replay
   the same PUT and verify `changed: 0`,
   with the previously repaired IDs skipped, then confirm a fresh preview has no
   remaining proposal for them.

Retain the reviewed previews as before-values for an operator-reviewed data rollback if
needed. Rolling back the Worker deployment does not reverse already applied repairs.

### Read-only News email delivery capability

`GET /admin/news-email/delivery` on the existing `UK_AQ_MEDIA_ADMIN_URL` requires
`Authorization: Bearer <UK_AQ_MEDIA_ADMIN_TOKEN>`. The existing server-side admin
credential authenticates this exact GET route. The route remains bounded and read-only
and is never installed on the email Worker or accepted by its privileged
operator endpoints. Missing/blank configuration fails closed with 503.
Wrong/missing bearer credentials return 401; other authenticated
methods return 405 with `Allow: GET`. Every response uses `Cache-Control: no-store`.
Admin Worker observability redacts URL query strings; endpoint failures log only
a fixed event classification, without exception text or request identifiers.

Query parameters are optional: `subscription_id` (canonical UUID), `limit` (1–100,
default 25), `offset` (0–10000, default 0), and `days` (1–30, default 7). Unknown,
duplicate, empty and out-of-range parameters return 400. Rows are selected and
paginated in D1, newest first by `created_at, id`; both lists use the same limit and
offset. The UTC creation-time window also bounds summary counts. `has_more` is true
when either list has another row. This is a window of records created recently,
so an older held/unknown record is outside the response once it leaves that window.

Successful responses have this safe projection:

```text
{
  available: true,
  summary: [{ delivery_mode, state, count }],
  deliveries: [{ id, subscription_id, delivery_mode, state, created_at, sent_at,
    failed_at, attempt_count, selected_transport, attempt_transport, retry_hold,
    error_class }],
  outbox: [{ id, work_type, state, created_at, queued_at, attempt_count, error_class }],
  pagination: { limit, offset, has_more },
  window_days
}
```

`retry_hold` is boolean. Delivery states retain the authoritative D1 values:
`pending`, `sending`, `accepted`, `temporary_failure`, `permanent_failure`, `unknown`
and `cancelled`. The summary groups rows with `retry_hold = 1` as `held`; detail rows
retain both their actual state and hold flag. **Accepted means final SMTP acceptance,
not inbox placement, receipt or reading.** Outbox `pending`, `queued` and `completed`
describe work processing; `completed` does not prove email acceptance.

The global response includes confirmation, Immediate and Daily delivery records and
recent outbox work. With `subscription_id`, both lists and summary are restricted
to that opaque UUID. Outbox correlation uses only the existing JSON
`payload.subscription_id`; global scan/dispatch jobs without that field are omitted
from per-subscription history. No payload, generation field, token, email address,
Message-ID, reconciliation reference or raw `last_error` is returned. `error_class`
is null, a fixed allowlisted internal classification, or `unavailable`; no stored
provider/SMTP text is passed through. Storage failures return sanitized 503
`{ available: false, error: "delivery_read_unavailable" }`, never empty success.

Configuration and later TEST operation:

1. Reuse the existing `UK_AQ_MEDIA_ADMIN_TOKEN` GitHub repository secret.
   The existing core deployment workflow validates and installs the admin Worker
   secret. Local examples use `apps/media-admin/.dev.vars.example`; never commit
   the populated `.dev.vars` file.
2. When TEST migration/deployment is separately authorised, the normal workflow
   applies `0054_news_email_dashboard_reads.sql` before deploying the admin Worker. Its four indexes
   support date-window reads and UUID history without historical full-table scans;
   it creates no new delivery ledger or behavior.
3. Configure the protected dashboard backend with the existing Media admin URL and
   admin credential. Browser requests go through authenticated
   `/api/accounts/email-delivery`; credentials and direct D1 access stay server-side.
   Missing configuration must display delivery unavailable.
4. During authorised real TEST operation, verify the exact GET route succeeds with
   the existing admin token, while missing/wrong tokens and write methods are denied.
   Check paging/window/UUID isolation, safe
   fields, no-store headers, real states and explicit SMTP acceptance wording.

This repository change does not deploy Workers, apply D1 migrations, schedule work,
send email or modify retry/subscriber behavior. Runtime acceptance remains a later,
separately authorised TEST operation before website integration.

The discovery Worker exposes one authenticated backend scheduling route:

- `POST /scheduler/run` requires `UK_AQ_MEDIA_WORKER_HTTP_SECRET` only through
  `x-uk-aq-worker-http-secret` and returns `202`. The response includes `ok: true` and
  `queued`, the actual number of supported work units queued. Guardian contributes
  fourteen routes when the source and all three existing author rules are enabled.
  Disabled or structurally mismatched author rules omit their respective profile routes.
- Authentication failure returns `401` before any D1 or Queue access. Other methods
  on that path return `405` with `Allow: POST`; unknown paths return `404`.
- Request data cannot select a source, choose a message type or inject arbitrary
  Queue work. The body is ignored and the route only initiates the existing bounded
  Queue-based scheduled-discovery path.
- D1 or Queue failure records/logs `discovery_schedule_failed` and returns `503`
  without exposing exception or secret details.

`workers.dev` is enabled for `media-discovery` solely so the central scheduler in
another Cloudflare account can reach this authenticated endpoint. The TEST central
scheduler path has been operationally proven through repeated real five-minute
validation dispatches and now runs the Media job at the normal two-hour cadence
`0 */2 * * *`.

The previous native Media `*/30 * * * *` Cron trigger was removed from Cloudflare
and from `apps/media-discovery/wrangler.jsonc`, so normal Media deployment will not
recreate it. The `scheduled()` handler remains in code as a dormant fallback and
shares the same bounded enqueue helper, but there is no active native Media Cron.

`UK_AQ_MEDIA_WORKER_HTTP_SECRET` remains a required Cloudflare Worker secret. Its
value is stored as an encrypted GitHub Actions repository secret, never in source
or Wrangler vars. The Media deployment workflow constructs an in-memory JSON
payload and uses the standard UK AQ `wrangler secret bulk` pattern to apply only
this secret to `uk-aq-media-discovery` immediately before deploying that Worker.
Changing the GitHub Actions secret and running a normal Media deployment therefore
restores or updates the discovery Worker secret. The same deployment workflow installs `UK_AQ_MEDIA_ADMIN_TOKEN` on
`uk-aq-media-admin` before deploying the Admin Worker. The identical credential
is used by the TEST Ops dashboard proxy. These values must match.

## Discovery and policy boundaries

The authenticated scheduling route and dormant `scheduled()` fallback share one
helper that selects only allowlisted AQN, Guardian, BBC News, Sky News and Independent
work, plus Carbon Brief, OpenAQ, Phys.org, University of Exeter News, See The Air, Mums for Lungs,
DSAWSP, CAWS and NCAS when each D1 source is current, enabled and matches its supported adapter shape.
The caller cannot supply source or
route selection. AQN retains its route-less `source_scan`; every Guardian and generic
publisher RSS route receives its own `source_scan`. The consumer reloads and validates
D1 policy and exact adapter routes. Work messages carry identities, never bodies.

Each AQN scan fetches `https://airqualitynews.com/feed/`, with no redirect
following, a 20-second timeout, a 1 MiB limit and at most 20 recent entries. It
rejects XML entity declarations and always excludes `content:encoded`. It extracts
only a transient, at-most-600-character leading RSS-description context for title
AI, preferring the last complete sentence within that bound; it does not persist the
description. When a permitted preview remains missing, it may also
fetch the canonical AQN article with redirects disabled, a 10-second timeout and a
256 KiB limit, stopping and cancelling as soon as `</head>` is obtained. Only
publisher social image/title metadata is extracted; article bodies and descriptions
remain unavailable and image bytes are not fetched by discovery.

Canonical identity removes fragments and known tracking parameters, normalises
source/www aliases and AQN trailing slashes, preserves meaningful query parameters,
and hashes the canonical URL with SHA-256. Unique URL/hash constraints prevent
exact duplicates. Rediscovery updates only last-seen/updated timestamps. It cannot
restore rejected/hidden articles or overwrite manual content/image choices.

All new AQN articles are relevant without UK/topic filtering. Its currently seeded
`auto_approve` policy creates them approved with `trusted_source_auto` provenance;
AI does not participate. AQN snapshots `standard` review level because the contract
keeps review levels to standard/enhanced; its configured behaviour is represented by
publication policy and approval method. Source publication policy is authoritative and
prospective: any supported source deliberately set to `auto_approve` applies that rule
to future otherwise-eligible discoveries, while changing a source to `manual` makes
future discoveries Pending. Rediscovery does not apply a source-policy change to an
existing article.

Guardian uses the Gary Fuller, Damian Carrington and Fiona Harvey profile RSS feeds,
the direct Guardian Air Pollution feed, and ten filtered feeds: Environment, Pollution,
UK, World, Climate Crisis, Science, Technology, Heathrow Third Runway, Heathrow Airport
and the Gwyn Topham profile. Each route is limited to 10 entries and runs as separate
Queue work. The shared RSS boundary uses a 1 MiB limit, 20-second timeout and
`redirect: 'manual'`. The adapter fetches Environment and Technology at their exact
canonical targets. The three added routes use their configured URLs directly.

The three author-rule profile feeds bypass relevance under their enabled always-include
rules, and Air Pollution is directly in scope. The ten filtered routes retain only items
that match the deterministic metadata-only AQ filter or an `always_include` author
rule; they do not require a profile rule for their route, and run rows record
`items_filtered`. Stale profile work whose rule was disabled or removed is recorded
as skipped and acknowledged without fetching the feed. Broader-feed bylines match
only configured exact full-name aliases. An enabled matching author rule takes
precedence over source policy: `auto_approve` uses `trusted_author_auto`, `pending`
remains Pending, and `inherit_source` follows the source rule. Gary Fuller matches use
`trusted_author_auto` plus `approval_author_rule_key='guardian:gary-fuller'`;
Damian Carrington and Fiona Harvey remain Pending under their explicit author rules.
Other Guardian Air Pollution items currently remain Pending because Guardian's source
policy is `manual`; if an operator changes it to `auto_approve`, they instead use
`trusted_source_auto`. A Pending overlap can be promoted once, while Approved,
Rejected and Hidden state is preserved. Per-route evidence records publisher-RSS
provenance, matched author keys and first/last observation counts. Its author-auto flag
is set only on the route whose observation inserted an Approved article or promoted
Pending to Approved;
later overlapping routes do not inherit an earlier auto-approval event. Guardian
article-head/body access remains disabled. For title AI only, the parser extracts the
first HTML paragraph of RSS `description` as transient standfirst context and discards
later paragraphs; `content:encoded` is never exposed.

Guardian RSS image selection validates every candidate against the exact `i.guim.co.uk`
boundary, prefers the largest trustworthy positive declared width, then height, then
`media:content`, image enclosure, `media:thumbnail`, and stable RSS order. Malformed or missing
dimensions provide no size advantage. AQN retains the shared parser's existing candidate order,
and normal rediscovery still fills only null images rather than replacing non-null selections.

BBC uses top, science-and-environment, UK and health feeds, each capped at 20 entries.
Sky uses home, UK, world and technology feeds, each capped at 10 because the official
feeds currently expose no more than that. The Independent uses home and UK feeds capped
at 20 plus climate, science and health feeds capped at 10. Each route is a separate
bounded Queue invocation and uses the shared deterministic AQ relevance filter. The
Independent keeps `the-independent.com` as its canonical domain while the explicit
`independent.co.uk` family (including subdomains such as `static.independent.co.uk`) is
accepted for legacy article/image ownership; unrelated domains remain rejected.

Carbon Brief uses `https://www.carbonbrief.org/feed/`, with only its exact current
same-publisher redirect to `https://www.carbonbrief.org/feed` permitted. OpenAQ uses
`https://openaq.medium.com/feed`; its emitted article host `openaq.medium.com` is the
canonical source domain. Only the OpenAQ route opts into transient inspection of the first
64 KiB of each RSS `content:encoded` value. It retains only the first suitable validated
image URL on exact host `cdn-images-1.medium.com`; explicit 1x1 images and all other hosts,
including Medium's tracking-pixel host, are rejected. The body HTML is discarded and is not
persisted, exposed, used for relevance/title generation or supplied to AI. A valid RSS image
also prevents the normal missing-preview article-head fallback, so Medium article-page HTTP
403 responses are irrelevant for those observations. Phys.org uses
`https://phys.org/rss-feed/earth-news/environment/`. All three use the generic publisher
RSS adapter, remain manual/Standard, retain no excerpt, and pass the deterministic AQ
relevance filter. Carbon Brief and OpenAQ permit metadata-only display-title AI;
Phys.org keeps title AI disabled so its original headlines remain observable. University of
Exeter News uses `https://news.exeter.ac.uk/feed/`, remains manual/Standard with title AI
disabled, and passes the same deterministic AQ relevance filter. Discovery always stores the
original feed headline in `title`, leaves `display_title` null, and does
not invoke AI for any of these three sources. Carbon Brief and OpenAQ remain eligible for
an explicit authenticated editorial title request; any resulting suggestion stays
separately Pending until editorial acceptance.

For CAWS only, when neither normal `og:image` nor `twitter:image` yields a permitted
preview, discovery may make one additional bounded request to the accepted canonical
article and select structured article-image metadata or an image inside semantic article
content. The fallback remains subject to the same publisher-domain preview validation;
page chrome and external-host images are rejected, and no body prose or HTML is retained.

Article canonical-domain validation remains separate from preview-image validation.
OpenAQ article identity stays restricted to `openaq.medium.com`; only its preview policy
permits exact host `cdn-images-1.medium.com`.
Admin **Reload metadata** is source-aware: OpenAQ reloads its configured
`openaq-medium` RSS route, matches the existing article by canonical URL and uses that
bounded RSS observation for its title/author/date/preview proposal. It does not fetch
the Medium article page, whose bounded article-head response is expected to be 403.
The OpenAQ RSS `content:encoded` scan remains limited to the first suitable permitted
image URL; body HTML is discarded and is not exposed, persisted or supplied to AI.
Phys.org article identity stays restricted to `phys.org`; its preview-image policy also
permits the exact observed publisher image host `scx2.b-cdn.net`. No `b-cdn.net` wildcard
or other CDN hostname is accepted. Guardian's existing exact `i.guim.co.uk` exception uses
the same centralized source-specific preview-host mechanism.

Successful scans atomically persist articles, exactly one creation/auto-approval
event per new identity, and run counters. Runs record bounded codes rather than
feed content/error dumps. Queue acknowledgement follows completion of those writes.
Failures retry after five minutes, at most three times; without a dead-letter queue,
exhausted messages are discarded and the next scheduled scan retries discovery.
A long outage can exceed the feed's recent window; historical recovery is deferred.

AQN and Guardian retain automatic metadata-only AI for the narrow display-title task.
Carbon Brief and OpenAQ permit the same bounded metadata use only through an explicit
authenticated editorial request; discovery does not call AI for them. Phys.org, University of Exeter News, See The Air, the mainstream manual publisher RSS sources
and four deferred publishers retain disabled AI. No seed
asserts a permanent legal permission; Defra is retired from the current Media source
catalogue.
Source-level and article-level image blocks are both checked on public reads.

Automatic display-title AI runs only for accepted AQN/Guardian feed items whose stored
publisher title exceeds 66 Unicode characters, whose current status is Pending or
Approved, and which have neither a display title nor a previous automatic attempt/current
suggestion. It uses only publisher name, original title, the bounded source-specific RSS
context, author and bounded RSS categories. Discovery commits before inference; title
AI never participates in relevance, approval or article-state decisions.

Workers AI uses configured model `MEDIA_AI_MODEL` (initially
`@cf/meta/llama-3.3-70b-instruct-fp8-fast`), prompt version
`media-display-title-v4`, temperature 0, JSON-schema output and a 64-token response
bound, with each inference aborted after 20 seconds. The shared parser strips stray leading
colons and semicolons after Unicode normalisation and validates the remaining title.
Malformed, multiline, control-character or otherwise invalid results fail local validation. Successful routine suggestions are accepted immediately as AI-origin display titles while
retaining the accepted suggestion and full model, prompt and timestamp provenance. Historical
or explicitly generated Pending suggestions remain available to the manual Accept/Reject controls.
Public responses continue exposing only `display_title` plus the original `title`.
`MEDIA_AI_MAX_REQUESTS_PER_RUN=10` is only a per-scan runaway safeguard. Before each
single-title inference, one atomic D1 statement reserves a conservative estimate against
`MEDIA_AI_DAILY_NEURON_BUDGET=8000`; the request shape, 64-token output allowance and
configured model rates drive that estimate. The initial Llama model uses 26,668 input
and 204,805 output neurons per million tokens. Accounting stores integer millionths of
a neuron and reconciles the reservation to Workers AI's usable prompt/completion/total
token usage. Missing or malformed usage and failed reconciliation retain the reservation.
`MEDIA_AI_ACCOUNT_FREE_NEURONS_PER_DAY=10000` is reported separately as an estimated
Cloudflare allowance, not an authoritative account balance. Unknown model rates disable
automatic title AI. `MEDIA_AI_MAX_TITLES_PER_REQUEST=5` preserves a future batch boundary,
but this phase deliberately sends one title per request. Budget, capacity, output or
storage failure cannot fail discovery, and there is no paid-provider fallback. The
pre-existing generic summary/`why_it_matters` path remains unsupported and disabled.

See the [phase handover](docs/phase-1-handover.md) for manual resource wiring,
real-operation validation, known limits and rollback.

## Bluesky article publishing

Migration `0050_bluesky_wakeup_singleton.sql` adds a single durable D1 scheduling
slot for the Bluesky Queue. Discovery scans, GDELT chunks and admin operations
all reconcile through one atomic claim instead of independently creating Queue
messages. The next eligible publication is scheduled once, respecting existing
cooldown and stale-claim barriers. An expiring lease lets the normal scheduler
recover an accepted-but-lost Queue message or interrupted Worker. Redundant and
legacy wake-ups can be acknowledged without creating further messages. Publication
outbox state, record keys, retry limits and editorial authorisation are unchanged.

Bluesky publication is a downstream, durable outbox operation and never changes an
article's Media approval result. Migration `0021_bluesky_publications.sql` adds the
singleton `media_bluesky_settings`, the audited `media_bluesky_publications` outbox,
the full-identity `media_admin_status_requests` idempotency receipts, and explicit
`media_source_social_accounts` identities. It installs an approval-event trigger but
seeds publishing disabled with no activation watermark, so installation does not
backfill or publish historical approvals.

Media owns Bluesky policy, state, and the authenticated API; the separate Ops
repository owns the visible Articles dashboard and modal presentation. The Media API
exposes `GET` and `PUT /admin/bluesky/settings`. `GET` returns safe saved state,
template/post/cooldown constraints, the saved template's literal grapheme count, and
fixed example values for the Ops preview. `PUT`
requires the normal bearer credential and an `Idempotency-Key`, and accepts only
`publishing_enabled`, `default_message_template`, and `cooldown_minutes` (1–1,440).
The first deliberate enable atomically captures the highest article-event id; later
disable/re-enable operations retain that watermark. Disabling is the publishing kill
switch and leaves the durable backlog intact.

Future approval events create an automatic outbox row only for `auto_approved`, or
`approved` from `pending`, and only when the article and source both permit the stored
remote-preview thumbnail. Rejected-to-approved and hidden-to-approved remain ordinary
Media transitions unless their existing status endpoint receives
`{"post_to_bluesky":true}`. That option defaults false, is rejected without an eligible
thumbnail, and uses the admin request identity for replay-safe but repeatable deliberate
reposts. The request receipt stores article, action, and `post_to_bluesky` together in the
same transactional batch as the event/outbox change, so same-key conflicts fail without
borrowing another request's event. Article detail returns exact successful-post and
publication counts, bounded history, latest status, thumbnail eligibility, and
current-state manual-repost availability/reason so Ops does not duplicate Media
eligibility policy; list responses retain both counts and latest status.
`post_count`/`bluesky_post_count` count only `posted` records that exist on Bluesky;
`publication_count`/`bluesky_publication_count` count every durable outbox row.

Post text is the accepted display title (otherwise publisher title), one blank line,
then the global template. Supported placeholders are `{publisher}` and
`{publisher_mention}`; mentions come only from explicit source identities. Unknown
placeholders are rejected. Template literals are limited to 120 Unicode graphemes;
the complete expanded post is limited to 300 graphemes and 3,000 UTF-8 bytes, with only
the rendered title deterministically shortened. The seeded template is:

```text
From {publisher} {publisher_mention}

Live and historical UK air quality data:
https://ukaq.co.uk/
```

`uk-aq-media-bluesky` is a dedicated serialized Queue, produced by admin and discovery
as `MEDIA_BLUESKY_QUEUE` and consumed by `media-discovery`. Queue messages are bounded
wake-ups. D1 selects the oldest eligible queued publication and gives unresolved dispatches
priority to protect cooldown. A redelivered wake can defer to the ten-minute processing
lease deadline and take over the expired lease. The central `POST /scheduler/run` path
and normal reconciliation still recover lost deliveries. Retry eligibility is persisted
as `next_attempt_at` and active `posting` claims hold the backlog until they resolve or expire.

Each publication claim counts against the five-attempt limit, including claims abandoned
when a Worker terminates. A confirmed thumbnail wait preserves the automatic intent for
later release. Abandoned claims with no possible dispatch fail at exhaustion. A possible
dispatch gets one last read-only reconciliation when further publication attempts stop.
An unresolved result appears as **Reconciliation required** and prevents a new key for
that article. Other articles can continue once the cooldown from the last confirmed post
or any newer parked dispatch has elapsed. A parked dispatch does not change `last_successful_post_at`.
Article detail includes `reconciliation_required_count`, per-publication attempt count
and last attempt time. Manual publication eligibility reports `reconciliation_required`
for the hold and `publication_in_progress` for queued, posting or thumbnail-waiting work.

The consumer reuses the existing source-scoped remote-preview validator/fetcher, accepts
only a bounded current image type/size, uploads a blob, and always creates an explicit
`app.bsky.embed.external` card for the canonical publisher URL. It calls the AT Protocol
XRPC endpoints directly (session, blob upload, and `com.atproto.repo.createRecord`) with
a common 15-second timeout covering both the request and bounded JSON body consumption to
avoid a larger runtime SDK. Each publication persists a valid deterministic TID record
key before the remote write. A retry after possible dispatch reads that exact record before
preparing the thumbnail. Both that lookup and the read following a create conflict
require a valid post reference, creation time and `app.bsky.feed.post` with an external
card whose `external.uri` exactly matches the stored canonical article URL. An occupied
key with an unverifiable record goes directly to **Reconciliation required** and stays
attached to the original publication. Bounded stage logs identify claim, image, metadata,
authentication, upload, record and database work.
Failure codes and attempt counts are stored, with publisher content and credentials kept out of logs.
Authentication rate limiting (`429`), provider `5xx`, network failures and timeouts are
transient; definite invalid credentials remain the permanent `bluesky_auth_failed` code.
The existing ten-second thumbnail timeout likewise remains active through image-body
consumption, with the source policy and one-megabyte bound unchanged.

Deployment requires the operator to create `uk-aq-media-bluesky`, add GitHub repository
secret `UK_AQ_MEDIA_BLUESKY_APP_PSWD`, apply the forward D1 migration, and deploy through
the existing workflow. The workflow adds this secret to the existing in-memory `jq` /
`wrangler secret bulk` discovery Worker step. Publishing remains disabled after deploy;
the operator must deliberately perform first activation. Roll back outbound publishing
by disabling the setting first; do not delete audit rows. Existing posts are not deleted.

After TEST deployment, validate settings presentation with fixed dummy preview data,
template counters, one thumbnail-backed Pending approval, one auto-approval, no-image
exclusion, checked and unchecked rejected/hidden restores, idempotent request replay,
oldest-first cooldown, deterministic title shortening, external cards, URI/CID retention,
bounded failures, and scheduler reconciliation. Do not validate by posting before the
operator has deliberately activated TEST.


## Initial shared Topic catalogue (migration 0045)

The approved initial catalogue contains exactly ten broad topics: **UK**,
**Worldwide**, **Health**, **Wood Burning**, **Wildfires**, **Traffic**,
**Monitoring**, **Research**, **Legislation** and **Industry**. The
`0045_initial_shared_topics.sql` migration inserts stable slugs and concise
definitions into the existing LIVE Media D1 topic catalogue.

This is a catalogue seed only. It does **not** link or reclassify existing
news articles or research papers and does not change `media_articles.topics_json`.
UK denotes UK-related stories; Worldwide denotes overseas/international
stories. A genuinely cross-border article may have both. Follow-on work
must implement auditable article-topic backfill and ongoing topic assignment
without creating new uncontrolled topics.

## Research catalogue and shared Topics (migration 0044)

The canonical design contract is maintained in
[`TEST-uk-aq/uk-aq-system-docs`](https://github.com/TEST-uk-aq/uk-aq-system-docs/blob/main/docs/contracts/research-topics-data-model.md).
The Media D1 database contains the News and Research catalogues. Migration
`0044_research_papers_shared_topics.sql` adds `research_papers`,
`research_paper_publications`, `topics`,
`media_article_research_papers`, `media_article_topics` and
`research_paper_topics`, plus `topic_slug_aliases` for merge redirects.
It is additive: existing `media_articles.topics_json` and source policy
are preserved. The existing article does **not** receive a DOI column:
many articles can cover one paper and an article can cover many papers.

Each version of a paper has its own optional, normalised DOI. An internal
`paper_id` groups verified related preprints, accepted manuscripts and final
publications, without automatically treating preprints as peer reviewed.
Original online and journal-issue dates are stored separately. Research
editorial status is independent from News.

**Admin API (bearer-authenticated through the existing Media admin token):**

- `GET/POST /admin/topics`, `GET/PATCH /admin/topics/:id`,
  `POST /admin/topics/:id/merge` with `{ "target_topic_id": 123 }`.
- `GET/PUT /admin/articles/:id/topics` and
  `GET/PUT /admin/research/papers/:id/topics`; PUT replaces the selected
  topic IDs with `{ "topic_ids": [1, 2] }`. Assignment source is `manual`
  and unchanged links preserve their creation timestamp.
- `GET/POST /admin/research/papers`; `GET/PATCH /admin/research/papers/:id`
  for research metadata and separate editorial status.
- `POST /admin/research/papers/:id/publications` and
  `PATCH /admin/research/publications/:id` for DOI/version information.
  DOI collision returns a conflict; there is no automatic paper merge.
- `GET/PUT /admin/articles/:id/research-papers` with
  `{ "links": [{ "paper_id": 123, "relationship": "reports_on" }] }`.
  Relationship values: reports_on, cites, discusses and critiques.

**Public API:**

- `GET /topics` lists active topics and separate approved News/Research counts.
- `GET /articles?topic=wood-burning` filters the existing News feed;
  `GET /articles/search?q=...&topic=wood-burning` also supports topics.
  The existing `topics` response attribute remains sourced from
  `topics_json`; `topic_slugs` exposes the new editorial catalogue.
- `GET /research/papers?topic=wood-burning` returns only approved research,
  with publication versions, topic metadata and cursor pagination.
- `GET /research/papers/:id` includes approved related news, and
  `GET /articles/:id/research` includes approved related papers.

Repeat `topic` to filter by *all* specified topics (AND semantics); old
merged slugs remain accepted through the alias mapping. Inactive topics
are excluded from public listings. Neither private statuses nor unapproved
related content are exposed by public endpoints.

**Rollout:** UK AQ Media uses the **LIVE** Cloudflare D1 database
`uk-aq-media`; the TEST System Docs repository is documentation, not a
separate TEST Media deployment. Validate migrations locally and in CI, then
apply the migrations in order to LIVE D1 **before** deploying the updated
public/admin/discovery Workers. A failed migration must stop the deployment.
Verify `d1_migrations` and `sqlite_master` if a run fails or is retried.

Migration 0044 intentionally has no SQLite trigger because the remote D1
migration statement splitter can fail on semicolons inside trigger bodies
(`incomplete input`). The authenticated admin topic PATCH uses an atomic
recursive condition to reject indirect parent cycles; the database's CHECK
constraint also rejects direct self-parenting. Do not modify topic parents
directly through unguarded SQL. Automatic research discovery (Crossref,
OpenAlex, Europe PMC and journal feeds), DOI extraction from permitted
source metadata and the website's News/Research topic-picker UI remain
separate integrations. No unlicensed publisher article bodies are fetched.

Run `npm run research-topics:check` for schema/DOI/topic/API regression checks;
`npm run check` also includes this check.
