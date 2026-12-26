# Daylight update-feed import

`.github/workflows/daylight-updates.yml` imports the newest independently
verified Floorp Daylight update offer into the four supported endpoints:

- `browser/daylight/WINNT/x86_64/update.xml`
- `browser/daylight/Linux/x86_64/update.xml`
- `browser/daylight/Darwin/x86_64/update.xml`
- `browser/daylight/Darwin/aarch64/update.xml`

`browser/daylight/Linux/aarch64/update.xml` must remain the existing exact
51-byte empty offer; if it is missing or altered, planning fails closed rather
than recreating it. Stable, legacy-version, notification and every other file
are outside the importer's write set.

## Native qualification hold

Publication is held by default even when a valid Floorp release and proof
artifact exist. The importer first requires the non-secret configuration
variable `DAYLIGHT_UPDATE_NATIVE_QUALIFICATION` in the `daylight-update-import`
environment to equal exactly:

```text
positive-version-to-version-cross-channel-negative-v1
```

A repository owner must set that variable only after the real installed-product
qualification required for the first Daylight update enablement is complete.
That evidence must cover separate installation, product coexistence, positive
version-to-version application and restart with settings preserved, rollback,
uninstall, and update stop/recovery behavior. Cross-channel negative coverage
must show Stable, Starlight, corrupted and older inputs are rejected without
replacement or launch. The matrix must cover Windows x86_64, Linux x86_64 and
both macOS universal-binary CPUs before any of those ABIs is enabled. Linux
ARM64 remains unsupported and its endpoint remains empty.

GitHub configuration variables in the `vars` context can be defined at the
organization, repository, or environment level. If the same name exists at
multiple levels, the narrower scope wins: environment over repository over
organization. Consequently the exact activation value must remain absent from
organization and repository variables while publication is held; otherwise it
could activate the importer even when no environment variable is visible in the
`daylight-update-import` environment settings. When approval is eventually
granted, set the exact value once in the environment after the native evidence
above exists. It is not a per-version or per-release manual step.

This variable is an operational approval switch, not evidence and not a secret.
The producer proof artifact proves only the trusted release/proof lineage and
exact feed bytes; local XML or fixture validation is not native product
qualification. If the variable is missing or has any other value, both the
hourly schedule and a manual no-input dispatch return a controlled
`qualification-hold` no-op before release discovery or network access. After
the one-time approval is set, both wake-ups use the same automatic importer
path without another per-release switch. If approval is first set after a
release's 24-hour first-import recovery window has already expired, the
importer preserves that expiry and returns `recovery-window-expired`; operators
must not backfill that release manually and instead wait for the next eligible
publication.

## Wake-ups are not authority

The workflow has two triggers:

1. `workflow_dispatch: {}` with no inputs, intended for the Floorp producer to
   send after its successful release-proof run using the existing dispatch
   token; and
2. an hourly schedule at minute 43 as catch-up for a missed signal.

Both triggers are wake-ups only. The workflow does not read or trust caller
metadata. For either trigger it only starts on repository `576863343`
(`Floorp-Projects/Floorp-Updates`), `refs/heads/main`, and run attempt 1. The
privileged importer job also enters the dedicated `daylight-update-import`
GitHub Environment, which repository owners must verify is restricted to the
`main` branch only (not tags) and carries no environment secrets. This does
not add a repository-wide branch-protection prerequisite for
`Floorp-Updates`; normal Stable update pushes remain direct pushes. The
workflow then rediscovers public release, artifact, branch and ancestry
evidence and applies the same validation path. Repeated signals for the same
release are deduplicated by exact-byte idempotence: the second run plans no
writes and does not create a commit.

The workflow-level `floorp-updates-daylight-writer` concurrency group prevents
overlapping importer runs. It is deliberately separate from Stable writer
groups, so a Daylight wake-up cannot cancel a pending Stable job. The importer
also checks queued and in-progress Stable writer workflows before writing and
again immediately before applying a planned write. If Stable is active, the
Daylight run exits without touching the repository and a later wake-up retries.

## Evidence contract

The importer accepts only the newest immutable, non-Latest Daylight prerelease
in `Floorp-Projects/Floorp`. After selecting that row, it re-reads the detailed
release and requires the ID, tag, target commit and publication time to be
unchanged; the detailed release must still be non-draft, prerelease and
immutable before any offer is validated. A legacy release with exactly the six
existing product assets is a safe no-op. There is no backfill and no XML
derivation in this repository.

A current offer must have exactly those six product assets plus
`daylight-update-feed.json` (at most 64 KiB). The feed asset is downloaded only
from the immutable release and must be canonical compact UTF-8 JSON with sorted
keys and no trailing newline. Its top-level keys are exactly `schema`,
`release`, `commit`, `files` and `update_feed`. The schema is
`floorp-daylight-release-feed-v1`; `release` and `commit` must equal the
immutable release ID and target commit, and the six product-file entries must
match public release asset size and `sha256:` digest metadata exactly.

The producer must publish the identical bytes after release publication with a
pinned `actions/upload-artifact` v7 invocation using `archive: false`, as the
raw artifact `daylight-feed-proof-v1-<release-id>.json`. The importer never
downloads the Actions artifact archive. It uses public metadata only and
requires the artifact's size and `sha256:` digest to equal both the release
asset metadata and the downloaded feed bytes. Each active artifact with the
exact proof name must independently belong to a completed successful
first-attempt scheduled run of workflow `461347241`
(`.github/workflows/daylight-deliver.yml`) on `main`, with producer and head
repository IDs `437505831`, matching artifact/run head SHAs, and an artifact
creation time between release publication and the run's `updated_at` time.
Exactly one active artifact with that name is required before an offer can be
used. If no active proof exists, including after artifact retention expires all
proofs, the importer reports a controlled `proof-unavailable` no-op instead of
creating an hourly failure; a later producer recovery proof can still be
imported. Multiple active proofs are ambiguous and fail closed even if their
metadata appears identical. Expired artifacts are otherwise ignored and may be
replaced by the producer's bounded recovery.

The importer also requires current Floorp `main` to be protected and requires
both the release target commit and proof-run head commit to be ancestors of it
(`ahead` or `identical` comparisons). Mutable release notes are never trusted,
and no producer script is executed.

## Immutable MAR payload verification

Before any first or version-changing endpoint write, and before deciding that
stale public bytes require a recovery redeployment, the importer independently
reads the three full MAR payloads. It uses the validated immutable release asset
IDs and their exact canonical GitHub API asset URLs; the release metadata must
also carry the exact expected browser download URLs, although those browser
URLs are not used for the importer download. The Linux, Windows, and macOS
universal MAR are each read once. The macOS read covers both macOS endpoint
routes because those routes must already carry byte-identical universal-binary
XML.

The read is streaming and bounded. Payload chunks are never assembled in memory
or executed. Standard-library incremental hashes calculate SHA-256 and SHA-512
as the bytes pass through. The byte count and SHA-256 must exactly match the
validated immutable release asset/feed inventory, and the SHA-512 must exactly
match the corresponding validated XML `hashValue` for every supported route.
An absolute 512 MiB asset bound, exact expected-size enforcement,
under- or over-sized payloads, malformed redirect targets, HTTP errors,
network errors, and truncated bodies all fail closed before a write or
deployment decision.
Redirects are followed manually only within the already permitted GitHub asset
hosts (`api.github.com`, `release-assets.githubusercontent.com`, and
`objects.githubusercontent.com`). Authorization is never forwarded to a
redirect target, and redirect URLs are not printed.

These payload reads are deliberately skipped for a converged idempotent
wake-up, the qualification hold, an active Stable writer, a legacy/no-current
offer, an unproven offer, or an expired first-import recovery window. Stable
writer state is checked before the payload read and again before the mutation
or recovery decision. If verification fails, the importer raises a failure
rather than writing endpoint bytes or emitting a redeployment decision.

This check proves only that the exact immutable MAR bytes correspond to the
release inventory and XML hashes. It does not parse MAR contents, execute
product code, inspect installed files, or independently re-verify MAR internal
version metadata or signatures. Those remain producer-pipeline and update-client
responsibilities.

## XML and write safety

The nested `update_feed` value must match the Floorp producer's
`update_feed.build` shape exactly: schema `floorp-daylight-update-feed-v1`,
channel `daylight`, the release tag, and exactly the four supported endpoint
records. XML is strict UTF-8 with the exact XML declaration and canonical
producer layout. DTDs, entity declarations, NULs, conflicting declarations,
foreign elements/attributes, incorrect versions, channels, endpoints,
filenames, hashes, sizes, or a split macOS universal pair are rejected.
Endpoint patch sizes are cross-checked against the signed-off release inventory.
The Gecko version must be consistent across platforms, and the two macOS
endpoints must be byte-identical because they serve the universal macOS MAR.

Existing endpoint bytes are parsed before any write. The exact existing
51-byte empty offer is accepted. An older valid Daylight offer may be replaced;
a newer offer fails as stale, and a different offer for the same version fails
as a conflict. Foreign or malformed non-empty XML fails closed. All four write
decisions are calculated before anything is written. Writes are atomic, reject
symlinks, and are limited to the four supported endpoint paths.

First-time imports are limited to the 24-hour recovery window after release
publication, matching the producer recovery design. If the same verified bytes
are already committed, later public-byte recovery is still allowed because that
is deployment repair rather than release backfill.

## Git and deployment safety

The importer uses only the workflow's own short-lived `GITHUB_TOKEN`; there are
no new long-lived credentials or secrets. The writer job is the only job in the
`daylight-update-import` environment and has only `actions: read` and
`contents: write`. Its test job is separate, has only `contents: read`, uses no
environment, and receives no writer credentials or Cloudflare secrets. Both
test and writer checkouts are pinned to the same triggering commit, and the
writer rejects execution if that commit is no longer fresh `main`.

Pushes never use force. If a concurrent main commit wins the first push race,
the importer fetches it, rebases the exact endpoint commit without force, and
retries a bounded number of times. After every rebase and before every push it
re-reads all four supported endpoints plus the unsupported Linux aarch64 file
and requires the exact planned bytes. An auto-merged concurrent change to any
Daylight endpoint, including one the current import did not need to rewrite,
fails closed instead of being published. A content conflict likewise fails
closed instead of overwriting the other change. No Stable, notification, legacy
or other file is staged.

A `GITHUB_TOKEN` push does not trigger the repository's normal push-triggered
Pages deployment. Therefore `daylight-updates.yml` calls the existing
`.github/workflows/upload-cfp.yml` through `workflow_call` when either new
bytes were committed or the repository is unchanged but public bytes are stale.
Only the two existing Cloudflare secret names are explicitly forwarded:

- `CLOUDFLARE_API_TOKEN`
- `CLOUDFLARE_ACCOUNT_ID`

The reusable deployment workflow preserves its original push trigger and keeps
its deployment serialization in `floorp-updates-production-deploy`. The caller
job explicitly grants only `contents: read` to the reusable call because the
caller workflow's top-level permissions are otherwise empty. For a workflow
call it accepts only the exact caller workflow
`.github/workflows/daylight-updates.yml` on the same repository/ref using the
supported `github.workflow_ref` context, validates the 40-hex requested
deployment commit, checks out that exact commit, and rechecks that the commit
is still latest `main` immediately before deployment. Normal direct pushes to
`main` remain accepted only for the exact `upload-cfp.yml` workflow identity.
A stale deployment is refused. After deployment the importer workflow performs
bounded exact-byte/hash verification of all four supported endpoints plus the
unsupported Linux aarch64 empty endpoint. If the deployment fails or is stale,
no forceful repair is attempted; the next wake-up rediscovers the same verified
offer and retries.

## Activation checklist

Before the scheduled or dispatched importer can run, repository owners must
verify the existing configuration rather than add repository-wide branch
protection:

1. Confirm the dedicated `Floorp-Updates` GitHub Environment
   `daylight-update-import` exists, its deployment branch rule is limited to
   the `main` branch only, no tag pattern is enabled, and no environment
   secrets are defined. Keep `DAYLIGHT_UPDATE_NATIVE_QUALIFICATION` unset until
   the native positive and negative qualification above is complete, and keep
   the exact activation value absent from organization and repository
   configuration variables because `vars` can resolve from those scopes too.
   After that evidence exists, set it once to the exact approval value in the
   environment; do not repeat the step for individual versions. Repository-wide
   protection of `Floorp-Updates` `main` is not an importer prerequisite;
   normal Stable update pushes remain direct pushes.
2. Confirm the existing Cloudflare Pages project and the two existing
   repository secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`
   remain configured for `upload-cfp.yml`.
3. Confirm `Floorp-Projects/Floorp` `main` remains protected. This independent
   producer requirement is still validated on every import even though the
   `Floorp-Updates` receiver branch is unprotected.
4. Confirm the Floorp producer publishes `daylight-update-feed.json` and the
   raw proof artifact exactly as specified above. The legacy six-asset
   `.1` release deliberately remains a no-op.
5. Merge this companion change, then let the Floorp producer send a no-input
   `workflow_dispatch` only after its successful release-proof run. The hourly
   schedule remains the missed-signal catch-up.

No manual production deployment is required for activation. In particular, a
push made by the importer's `GITHUB_TOKEN` will not itself trigger Pages; the
same workflow makes the guarded reusable deployment call instead.

## Relationship to the open draft stack

The author's open draft PRs #14-#20 were inspected for compatibility concepts,
especially #18's exact release/asset identity checks, hold behavior, writer
serialization, and public deployment proof ideas. This bundle does not depend
on or copy that unmerged stack: current `main` has no channel ledger, and the
exact Floorp producer contract above is the authority here. PR #18 currently
uses a different experimental MAR naming/target model, so it is not wire
compatible with the six-asset producer contract. The importer instead preserves
the existing production Stable and notification controls directly, including
the Stable empty-update hold bytes, without introducing a new ledger or
changing those channels.
