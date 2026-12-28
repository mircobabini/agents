# Provider quota caching

Claude OAuth quotas use a SHA-256 token fingerprint as their cache key. The quota
cache is independent of the dashboard's 7/14/30-day spend range. Requests for the
same token share in-flight work and retain successful quota responses for five
minutes. The cache maps and invalidation generation live in one typed
`globalThis` singleton shared by the scheduler and route module instances. Raw
tokens are never written into usage snapshots or cache keys. Token fingerprints
remain internal and are stripped from admin HTTP snapshot responses.

Shared snapshots and `usage:snapshot` use only the local Claude credentials file.
An admin without a connected Claude account, or with the same token, reuses the
shared quota. A distinct connected token gets its own quota and never falls back
to another account or the server's external/disk quota cache. Member responses
continue to omit overage dollar amounts.

An HTTP 429 starts a per-token cooldown of at least ten minutes. `Retry-After`
(delta seconds or an HTTP date) can extend that cooldown up to sixty minutes.
Reads during the cooldown do not make requests or move the cooldown's end time. Last-known-good
meters stay visible with `stale: true`, no error, and a quiet “Showing cached
quota” label. Without cached meters, the card says “Rate limited — retrying
later”. Network and server errors also retain cached meters. HTTP 401/403 clears
the displayed meters. Personal accounts are asked to reconnect in Settings;
local server credentials direct the operator to run `claude auth login`. Members
see the Open Settings button only when reconnecting can resolve the error.

The admin Refresh button rebuilds the spend snapshot but respects the five-minute
Claude quota cache. The member Refresh Claude button can retry after one minute.
Both buttons respect an active 429 cooldown. Per-user invalidation expires the
normal quota TTL but preserves in-flight work and rate-limit cooldowns. The full
`invalidateUsageCache()` reset clears all in-memory snapshots, quota entries,
in-flight registrations, and cooldowns (including for tests and configuration
changes); it leaves the on-disk snapshot available as a local-token fallback.

The shared disk cache records the local token fingerprint. A rotated local token
cannot reuse a different fingerprint's quota. Older snapshots without a
fingerprint are accepted only for the local credentials account, to preserve
meters across upgrades. Disk fallbacks do not require a matching spend day range.
