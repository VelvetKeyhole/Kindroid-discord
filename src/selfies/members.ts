import type {Database} from "../database";
import {check,transaction} from "./registry";
import {selfieRoster} from "./roster";

export async function profileConsent(db:Database,id:string) {
  const {rows:[state]}=await db.query(`SELECT
    EXISTS(SELECT FROM selfie_private.public_output_consent WHERE user_id=$1) AS published,
    i.opted_in_at IS NOT NULL AS registered, i.social_consent_at IS NOT NULL AS social,
    i.opted_in_at IS NOT NULL AND i.community_consent_at IS NOT NULL AS community
    FROM (SELECT $1::text AS id) u LEFT JOIN selfie_private.identities i
      ON i.bot_id=u.id AND i.member_name IS NOT NULL`,[id]);
  check(state);
  return state;
}

// Called only with the authenticated interaction user. No user-supplied target ID.
export async function memberProfile(db:Database,user:{id:string;bot:boolean;displayName:string},
  displayName:string,action:string,gallery?:string) {
  check(!user.bot && /^[1-9]\d{16,19}$/.test(user.id) && !selfieRoster.has(user.id));
  if(action==="gallery"){
    check(gallery && /^[1-9]\d{16,19}$/.test(gallery));
    const result=await db.query(`UPDATE selfie_private.identities SET gallery_consent_channel=$2
      WHERE bot_id=$1 AND member_name IS NOT NULL AND opted_in_at IS NOT NULL
      AND social_consent_at IS NOT NULL RETURNING bot_id`,[user.id,gallery]);
    return result.rows.length?"Gallery social photos enabled.":"Enable Kin-initiated social photos first.";
  }
  if(action==="social" || action==="unsocial"){
    const result=await db.query(`UPDATE selfie_private.identities SET social_consent_at=CASE WHEN $2 THEN now() END,
      gallery_consent_channel=CASE WHEN $2 THEN gallery_consent_channel END
      WHERE bot_id=$1 AND member_name IS NOT NULL AND opted_in_at IS NOT NULL RETURNING bot_id`,[user.id,action==="social"]);
    if(!result.rows.length) return "Register your profile first.";
    return action==="social"?"Kin-initiated public photos enabled for your direct conversations.":"Kin-initiated photos disabled. Other permissions are unchanged.";
  }
  if(action==="withdraw"){
    await db.query(`UPDATE selfie_private.identities SET social_consent_at=NULL,gallery_consent_channel=NULL,community_consent_at=NULL,opted_in_at=NULL,generation_revision=NULL
      WHERE bot_id=$1 AND member_name IS NOT NULL`,[user.id]);
    return "Future use of your references is disabled. Stored files are not deleted. Requests already sent cannot be recalled.";
  }
  if(action==="acknowledge"){
    await db.query("INSERT INTO selfie_private.public_output_consent(user_id) VALUES($1) ON CONFLICT DO NOTHING",[user.id]);
    return "Public photo visibility acknowledged. Your reference permissions are unchanged.";
  }
  if(action==="extend"){
    // A late button click cannot re-register a withdrawn member.
    const result=await db.query(`WITH updated AS (
      UPDATE selfie_private.identities SET community_consent_at=coalesce(community_consent_at,now())
      WHERE bot_id=$1 AND member_name IS NOT NULL AND opted_in_at IS NOT NULL RETURNING bot_id
    ), visibility AS (
      INSERT INTO selfie_private.public_output_consent(user_id) SELECT bot_id FROM updated ON CONFLICT DO NOTHING
    ) SELECT bot_id FROM updated`,[user.id]);
    check(result.rows.length===1);
    return "Community photos enabled. Your profile and reference approvals are unchanged. No further confirmation is needed.";
  }
  check(action==="register");
  const result=await db.query(`WITH registered AS (INSERT INTO selfie_private.identities AS i(bot_id,member_name,opted_in_at,community_consent_at)
    VALUES ($1,$2,now(),now()) ON CONFLICT(bot_id) DO UPDATE SET member_name=excluded.member_name,
      community_consent_at=coalesce(i.community_consent_at,now()),opted_in_at=coalesce(i.opted_in_at,now()) WHERE i.member_name IS NOT NULL RETURNING bot_id), visibility AS (
      INSERT INTO selfie_private.public_output_consent(user_id) SELECT bot_id FROM registered ON CONFLICT DO NOTHING
    ) SELECT bot_id FROM registered`,
    [user.id,displayName || user.displayName]);
  check(result.rows.length===1);
  return "Community registration confirmed. Existing approved references need no changes. If new, privately provide Face and Body photos to your administrator for upload and approval. Secondary Angle is optional. Choose With → Me for your own photo. Use /selfie-profile withdraw to stop future use.";
}

export async function allowance(db:Database,user:string) {
  const {rows:[day]}=await db.query(`WITH today AS (SELECT (statement_timestamp() AT TIME ZONE 'America/Chicago')::date d)
    SELECT EXISTS(SELECT FROM selfie_private.public_output_consent WHERE user_id=$1) acknowledged,
      EXISTS(SELECT FROM selfie_private.requests WHERE allowance_user=$1 AND delivery_pending) pending,
      1 + (SELECT coalesce(sum(amount),0) FROM selfie_private.grants WHERE recipient_id=$1 AND grant_day=d)
      - (SELECT count(*) FROM selfie_private.requests WHERE allowance_user=$1
        AND (delivered_at AT TIME ZONE 'America/Chicago')::date=d) remaining FROM today`,[user]);
  return day;
}

// Called with a dedicated connection after the Discord administrator check.
export function grant(db:Database,id:string,actor:string,user:string,amount:number) {
  check(Number.isSafeInteger(amount) && amount>0 && amount<=2147483647);
  return transaction(db,async()=>{
    await db.query("SELECT singleton FROM selfie_private.control WHERE singleton FOR UPDATE");
    const result=await db.query(`INSERT INTO selfie_private.grants(interaction_id,actor_id,recipient_id,amount)
      VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING interaction_id`,[id,actor,user,amount]);
    const day=await allowance(db,user);
    return {added:result.rows.length===1,remaining:day.remaining,pending:day.pending};
  });
}

export async function communityMembers(db:Database,user:string,admin:boolean,id?:string) {
  const {rows}=await db.query<{bot_id:string;member_name:string}>(`
    SELECT bot_id,member_name FROM selfie_private.identities i
    WHERE ($3::text IS NULL OR bot_id=$3) AND bot_id<>$1 AND member_name IS NOT NULL
      AND opted_in_at IS NOT NULL AND community_consent_at IS NOT NULL AND generation_revision=revision
      AND (SELECT count(*) FROM selfie_private.refs r WHERE r.bot_id=i.bot_id AND r.retired_at IS NULL AND slot IN ('face','body'))=2
      AND ($2 OR EXISTS(SELECT FROM selfie_private.identities WHERE bot_id=$1 AND member_name IS NOT NULL
        AND opted_in_at IS NOT NULL AND community_consent_at IS NOT NULL))
    ORDER BY bot_id`,[user,admin,id??null]);
  return rows;
}

export async function finishDelivery(db:Database,requestId:string,delivered:boolean,postedAt?:Date) {
  await db.query(`UPDATE selfie_private.requests SET delivery_pending=false,
    delivered_at=CASE WHEN $2 THEN coalesce($3::timestamptz,clock_timestamp()) END
    WHERE request_id=$1 AND delivery_pending`,[requestId,delivered,postedAt??null]);
}
