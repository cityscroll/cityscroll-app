# Discovery-recovery district-activity fixture

Compact synthetic `district_activity.json` slice for local Near You capture
server verification (`test/default_local_home_journey.test.mjs`).

Includes representative citywide, virtual, unlocated, and neighborhood
(`nta2020:BK1403`) meeting records plus an explicit-zero neighborhood
(`nta2020:BX0101`) so `tools/serve_near_you_capture.mjs` can materialize the
Near You read model in shallow checkouts via `NEAR_YOU_CAPTURE_ACTIVITY_FILE`
without retaining a multi-megabyte production snapshot.

Independent of `test/fixtures/near-you-location-activity/` (functional Near You
location shard); editing one does not require editing the other.
