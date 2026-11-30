# Floorp remote notifications

`v1/notifications.json` is the browser notification feed served as
`https://updates.floorp.app/notifications/v1/notifications.json`. The feed is
plain JSON fetched over HTTPS; integrity relies on transport security, the same
trust model as the experiments manifest in this repository.

## Updating the feed

1. Edit `v1/notifications.json`.
2. Validate before committing:

   ```sh
   deno run --allow-read scripts/verify-notifications.ts
   deno test --allow-read scripts/notifications_test.ts
   ```

The `Verify remote notifications` workflow runs the same checks on pull
requests and pushes to `main`.

## Feed rules

- `schemaVersion` is `1`; notification IDs are unique and stable.
- Increase `revision` when a user who already saw a notification should see a
  materially changed version again.
- Use ISO 8601 timestamps with `Z` or an explicit offset for `generatedAt`,
  `startAt`, and `endAt`. `startAt` is inclusive and `endAt` is exclusive.
- The feed must be 256 KiB or smaller.
- `targeting.designInterfaces` matches Floorp's configured interface design
  (`lepton`, `photon`, `protonfix`, `proton`, or `fluerial`).
- `targeting.protonCustomThemes` also matches local userChrome installations
  with Firefox UI Fix, Lepton, or Photon markers.
- Action URLs are restricted to `about:hub`, `about:preferences`, and HTTPS
  URLs on `floorp.app` or its subdomains. This is a deliberate hardening
  decision: because the feed is unsigned, a forged feed must not be able to
  direct users to arbitrary external sites. Do not widen this allowlist
  without re-evaluating feed integrity.
- The browser client validates the schema before parsing or caching the feed
  and defaults to one impression per notification revision.
