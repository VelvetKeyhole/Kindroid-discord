# Phase 1 reactions

See [the roster](reaction-roster.md) for verified approvals and outstanding assignments.
Only [Vincent's profile](reactions-vincent.json) is confirmed. The 19-profile test uses
synthetic IDs and grants no permissions. Do not install test data as AUTONOMY_KINS.

No environment settings are required for existing installations. The feature stays off.
Run `npm test` for a fully offline pilot with a mocked Discord login, mocked Kindroid inference
and an in-process PostgreSQL database. Never start a second client with a live token for testing.

## One-Kin preview

Use a persistent environment configuration on the intended instance. Copy the Kin's Discord
**user ID** and server ID with Developer Mode. Replace both placeholders below. Keep exactly
one bot key. Obtain approval for the reaction channel and each tone before use. The example
uses Inside the Villa and illustrative preferences. A future destination alone grants no access.

```dotenv
AUTONOMY_ENABLED=true
AUTONOMY_REACTIONS_ENABLED=true
AUTONOMY_PAUSED=false
AUTONOMY_DRY_RUN=true
AUTONOMY_KINS={"BOT_USER_ID":{"group":"island","guild":"SERVER_ID","channels":["1575498734324818000"],"emoji":{"amused":"😂","warm":"😊"}}}
```

Use raw JSON for the last value. IDs must be strings. Missing flags default to disabled,
paused or preview only. Restart to load environment changes. Invalid profiles disable all
reactions. Remove a bot key to opt out. Explicitly approve each bot, guild and channel.
Only ordinary guild text channels are supported. Threads, restricted
names and nonpublic channel/category mappings in MEMORY_CONTEXTS are vetoed.
Visibility to @everyone is required except in server 1543388507756691548, channel
1575498734324818000. The exception retains all bot permissions and profile checks.
Startup villa_check lines for unconfigured members report access only and grant no opt-in.
A channel cannot belong to both groups.

| Group key | Reserved future destination | ID | Proposed phase within each 180 minutes |
| --- | --- | --- | --- |
| deepspace | Love and Deepspace / Between the Sips | 1543547520444272690 | 0 minutes |
| island | Love Island / Main Villa / Inside the Villa | 1575498734324818000 | 90 minutes |

Future scheduling needs independent claims keyed by guild, group and window. No scheduling runs today.

Choose one approved emoji for each desired tone. Omit a tone to abstain.

| Tone | Choices |
| --- | --- |
| celebrate | 🎉 🔥 👏 🥳 |
| amused | 😂 🤣 😏 😄 |
| warm | ❤️ 🥰 🫶 😊 🤍 |
| surprised | 👀 😮 😳 🤯 |
| agreement | 👍 💯 🤝 |
| encouragement | 💪 🍀 🙌 |
| curious | 🤔 🧐 👂 |

Check View Channel, Read Message History, Send Messages and Add Reactions.
Startup logs include bot_identity only for available configured servers where the
client's own member ID matches its authenticated ID. Missing evidence leaves membership
unverified and cannot establish readiness. Logs also include client_matched,
channel_ready or an issue per configured binding, and aggregate readiness counts.
These are cache snapshots. Permissions are also checked at reaction time. No new intents.
Preview logs `would_react` with bot ID and emoji. Preview can read reply references, but
never adds reactions or writes to PostgreSQL. Its limits reset on restart.

Human mentions, username matches and same-channel replies to a Kin get a stable 80%
sample per target. Ordinary conversation, including replies to other humans, gets one
shared 80% sample and one consistent candidate from matching channel profiles.
If the candidate cannot react, there is no redraw. An English cue matcher prefers
the existing reply's tone, then the incoming text. Text failures and rate limits still
allow evaluation. Reactions never request inference. The first two distinct eligible
Kins to reserve a message may react. Duplicate deliveries and failed sends cannot open
another slot. Preview shares slots within one process. Live workers share PostgreSQL.
Optional work drops busy or stale opportunities. No changes to text reply retries or deduplication.

## Live safeguards for a later approved rollout

Apply the updated `migrations/autonomy.sql` separately to the configured PostgreSQL database.
The live path requires autonomy_claim_reaction and autonomy_message_claims in addition to
the original two tables. The invoker needs function execution, control read, cooldown and
claim read/insert/update, and claim delete privileges. An older schema fails closed.
Only message and bot IDs plus timestamps are retained for claims. Subsequent successful
reservations remove claims older than ten minutes. No activity tables are involved.
It starts paused and is independent of `npm run migrate` and memory enablement.
Live requires explicit `AUTONOMY_DRY_RUN=false`, both enable flags, `AUTONOMY_PAUSED=false`
and an administrator setting the singleton row's paused field to false.
Missing storage or errors prevent sending.

For an emergency stop across live instances run the following with database admin access.

```sql
UPDATE autonomy_control SET paused = true WHERE singleton;
```

This blocks new reservations and is checked again before Discord submission. Already submitted
requests cannot be recalled. Set AUTONOMY_ENABLED=false and restart to stop previews too.
The last twenty attempts per Discord bot survive restarts, even failed sends. A two-minute
cooldown and twenty attempts per rolling hour apply across channels. Message claims
outlast the two-minute event age limit to block duplicates. No message bodies
are stored. Reaction errors log only stage and bot ID. Existing application logs are separate.

## Conversation limits remain inactive

The existing process-local guard counts alternating bot authors per channel before checking
whether the Kin was addressed. It resets after ten minutes of inactivity or any human message,
including unrelated chatter. Repeated messages from one bot do not advance that counter.
This cannot enforce a total conversation duration or cooldown. Future tracking should deduplicate
Discord message IDs across clients and scope automatic turns to a conversation, keeping a fixed
start time and cooldown independent of incidental human messages. Test the proposed six automatic
messages, three per Kin, three Kins, ten minutes and thirty-minute cooldown separately while always
allowing human-initiated replies.
