# Proactive conversations

Apply `migrations/proactive.sql` separately. It starts paused. The application polls
every 30 seconds. The two readiness counts in `[proactive]` logs are Villa and Sips,
in that order. The Phase 1 and Phase 2 switches are independent.

Emergency pause in PostgreSQL

```sql
UPDATE public.proactive_control SET paused=true WHERE singleton;
```

To resume after review, set `paused=false` on that row. Pause blocks generation and
dispatch when checked. A request already sent to Discord cannot be withdrawn.

On first readiness per channel, the scheduler checks the latest 50 messages for a
newer human message and uses its original Discord timestamp. After seven minutes
of human inactivity each poll can select one eligible Kin per channel, even
without a reply. A PostgreSQL session lock serializes each channel through
delivery. At most two Kins can initiate per rolling 30-second polling interval
across workers. The scheduler checks for human activity again before sending.
The one-minute in-flight reservation releases immediately on success. Only
the sending Kin enters a 60-minute cooldown. Uncertain sends reserve one
additional minute. A bot must belong to only one channel roster.

Only human messages now advance `human_id`. No conversation text is stored in these tables.
Each generation reuses the channel history check for up to eight recent human
and other approved Kin messages from the past hour, in chronological order.
Only speaker labels, timestamps and text are included, up to 500 characters per
message and 2,400 total. Files, quoted reply targets and stored memory records
are excluded. Bot messages never advance the inactivity clock. Phase 3 never submits
memory extraction jobs. It requests generation with the optional filter off and
does not review dialogue topics or style. Discord mention parsing is disabled on
every part. Long responses share one opportunity and use distinct enforced nonces.
An interruption, pause or permission change stops remaining parts. The shared bot
process ignores its own proactive posts to prevent automatic name-triggered replies.
