import type {Database} from "../database";
import {check} from "./registry";
import {selfieRoster} from "./roster";

// Called only with the authenticated interaction user. No user-supplied target ID.
export async function memberProfile(db:Database,user:{id:string;bot:boolean;displayName:string},
  displayName:string,action:string) {
  check(!user.bot && /^[1-9]\d{16,19}$/.test(user.id) && !selfieRoster.has(user.id));
  if(action==="withdraw"){
    await db.query(`UPDATE selfie_private.identities SET opted_in_at=NULL,generation_revision=NULL
      WHERE bot_id=$1 AND member_name IS NOT NULL`,[user.id]);
    return "Future use of your references is disabled. Stored files are not deleted. Requests already sent cannot be recalled.";
  }
  if(action==="acknowledge"){
    await db.query("INSERT INTO selfie_private.public_output_consent(user_id) VALUES($1) ON CONFLICT DO NOTHING",[user.id]);
    return "Public photo visibility acknowledged. Your reference permissions are unchanged.";
  }
  check(action==="register");
  const result=await db.query(`INSERT INTO selfie_private.identities AS i(bot_id,member_name,opted_in_at)
    VALUES ($1,$2,now()) ON CONFLICT(bot_id) DO UPDATE SET member_name=excluded.member_name,
      opted_in_at=coalesce(i.opted_in_at,now()) WHERE i.member_name IS NOT NULL RETURNING bot_id`,
    [user.id,displayName || user.displayName]);
  check(result.rows.length===1);
  return "Registered. Privately provide Face and Body photos to your administrator for upload and approval. Secondary Angle is optional. Choose With → Me for your own photo. Use /selfie-profile withdraw to stop future use.";
}

export async function finishDelivery(db:Database,requestId:string,delivered:boolean,postedAt?:Date) {
  await db.query(`UPDATE selfie_private.requests SET delivery_pending=false,
    delivered_at=CASE WHEN $2 THEN coalesce($3::timestamptz,clock_timestamp()) END
    WHERE request_id=$1 AND delivery_pending`,[requestId,delivered,postedAt??null]);
}
