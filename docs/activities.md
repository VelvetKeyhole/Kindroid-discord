# Vincent activity pilot

Only Discord user `1549286701933789214` has a profile. Presence is visible across servers.
Review every entry for that audience. The manager accepts no chat, memory or model input.
Keep existing reaction and messaging variables unchanged.

## First preview after deployment approval

Use the existing service, with only one bot instance running. No activity database migration
or additional credentials are needed. Configure these separate variables for the preview.

```dotenv
ACTIVITIES_ENABLED=true
ACTIVITIES_DRY_RUN=true
ACTIVITIES_PAUSED=false
ACTIVITIES_MIN_MINUTES=180
ACTIVITIES_MAX_MINUTES=360
```

Optionally set ACTIVITIES_TIMEZONE to the approved IANA setting for the villa. Without it,
timed entries are excluded. The host time zone is never assumed. The initial proposed local
windows are dinner 17–21, beach 07–20, kitchen closed 21–24, end exclusive. Leftovers remain
unavailable without a confirmed capability. Remove unavailable facilities from the profile.
A setting change requires a restart. Intervals accept whole minutes from 15 through 1440.

Filter logs for `[activities]`. Expect configuration_loaded, client_matched,
environment_recognized, dry_run, eligible_count, selected, would_set and next_rotation.
Look up IDs in [the approved library](../src/activities/library.ts). No activity text is logged.
An unmatched client, invalid profile or missing capabilities must be investigated before live use.
Preview starts immediately on a ready client. History resets on preview restart.
Disable with ACTIVITIES_ENABLED=false or freeze with ACTIVITIES_PAUSED=true.
All flags default to disabled, preview and paused respectively.

## Selection and verification

Weights in the library default to 10 ordinary, 4 dry and 2 profane. The last entry argument
can override each weight from 0 (excluded) to 100. No immediate repeat or adjacent sarcastic
or profane picks. Profanity is excluded while any of the last five picks contained it.
Recent IDs are avoided where alternatives exist. If no suitable choice exists, retry in 15 minutes.
Timed entries clear at their cutoff, so the client may be blank until its next rotation.
Run npm test and npm run lint offline. Verify Custom state and Watching/Listening prefixes on
real Discord desktop and mobile only after separate live approval.

## Future live operations only

Vincent has a second dry-run lock in the reviewed profile. Publishing requires separately
reviewing that lock, global live permission, DATABASE_URL, and applying
[migrations/activities.sql](../migrations/activities.sql) independently. The live control
starts paused. Use an authorized database operator for the following operations.

| Operation | SQL |
| --- | --- |
| Freeze updates and retain current display | `UPDATE activity_control SET mode='pause' WHERE singleton` |
| Clear managed activities and stop rotation | `UPDATE activity_control SET mode='clear' WHERE singleton` |
| Resume approved scheduled replacements | `UPDATE activity_control SET mode='rotate' WHERE singleton` |

Use clear while the manager is running before disabling it if the display must disappear.
Controls are checked every 30 seconds and rotate is rechecked before submission. Disconnected
clients wait for readiness. A missing database pauses publication. Already submitted packets
cannot be recalled. The local presence must match the last submission before replacement or
clearing. Other activities are preserved. Live startup waits 5–30 minutes or until the saved
due time, whichever is later. A restart may leave presence blank until then. Reservations
track five IDs and the next due time. A failed or cancelled submission can consume a turn.
No missed turns are replayed. Gateway submission does not guarantee visible rendering.
