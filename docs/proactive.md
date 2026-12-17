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
If starting fresh after a long pause, discard pending opportunities first with
`UPDATE public.proactive_channel SET consumed=true;` while paused.

On first readiness per channel, the scheduler checks the latest 50 messages for a
newer human message and uses its original Discord timestamp. It never reopens a
consumed message. The scheduler verifies the last human message ID and timestamp
before inference and again before sending. An opportunity
is consumed before the single generation attempt, including abstentions and failures.
Selection and generation alone do not start cooldowns. The scheduler reserves
the channel and Kin at the final pre-send check.
It requires new human activity and another 7 minutes of silence to rearm. Successful
sends start a 30-minute channel cooldown (at most two per hour) and four-hour Kin limit. Uncertain attempts
reserve one additional minute. A bot must belong to only one channel roster.

The stored high-water mark (`human_id`) is a Discord message snowflake, advanced to
the sent message ID on success. No conversation text is stored in these tables.
Standalone generation uses the selected Kin's identity and approved setting.
No conversation excerpts or stored memories enter its prompt. Previous message text
is used only for exact duplicate rejection. Phase 3 never submits memory extraction jobs.
