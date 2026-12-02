# Telemetry statistics

`GET /api/Statistics` returns statistics for devices that reported in the last
30 days. By default, the API shows the eight published firmware versions
with the most devices. Stable releases and published prereleases both qualify.
Ties for inclusion keep the order of the full response. The latest published
release is also included when at least one device reports it. The selected
versions are displayed in descending semantic version order.

`versionStats` retains its `{ version, count }` entries. The API appends
`Other versions` for the remaining published versions and `Unrecognized version`
for devices reporting versions absent from the release list. Empty buckets are
omitted in compact mode. Use `versionView=full` for the full version list in its original order. The
option only affects `versionStats`.
