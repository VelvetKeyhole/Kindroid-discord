import {accounting,settings,Usage} from "./accounting";
import {selfieRoster} from "./roster";
import type {Database} from "../database";
import {check,readReference,slots,transaction} from "./registry";

export const perspectives={
  selfie:"A natural front-facing phone selfie taken at arm's length by the subject.",
  mirror:"A mirror photograph taken by the subject. Show the phone in the reflection without hiding the face.",
  candid:"An unposed third-person photograph captured by someone nearby in a spontaneous moment.",
  third_person:"A deliberately composed external-camera photograph framing the subject and surrounding scene.",
};
interface Subject {
  bot:string;
  revision:number;
}
export interface SelfieRequest extends Subject {
  kind:"explicit";
  requestId:string;
  companion?:Subject;
  requester:string;
  admin:boolean;
  perspective?:keyof typeof perspectives;
  details?:string;
}

type Profile={appearance:string;features:string};
export function photoPrompt(req:SelfieRequest,profile:Profile,second?:Profile,counts=[3,3]) {
  const refs=(start:number,n:number)=>`Images ${start}–${start+n-1} only (face, body${n===3?", secondary angle":""})`;
  const identity=req.companion && second ? [
    "One photograph of exactly two distinct people together. Keep them separate, without swapping, blending or duplicating identities.",
    `${refs(1,counts[0])}: ${selfieRoster.get(req.bot)!.name} (primary subject). ${profile.appearance} ${profile.features}`,
    `${refs(1+counts[0],counts[1])}: ${selfieRoster.get(req.companion.bot)?.name??"the requesting member"}. ${second.appearance} ${second.features}`,
  ] : ["Prioritize image one for facial identity. Use image two for body proportions."+(counts[0]===3?" Use image three for facial angles.":"")];
  return [
    perspectives[req.perspective??"selfie"],
    ...identity,
    "Preserve hairstyle, tattoos, skin tone and distinguishing features.",
    ...(!second?[profile.appearance,profile.features]:[]),
    req.details || (second?"Capture a natural moment together.":"Create a natural photograph that suits the person in the references."),
  ].filter(Boolean).join("\n");
}

// Only locally composed diagnostics can reach Discord or logs.
export class ImageFailure extends Error {}

async function edit(prompt:string,images:Buffer[],record:(usage?:Usage)=>void) {
  const key=process.env.OPENAI_API_KEY;
  check(key && images.length>=2 && images.length<=6);
  const body=new FormData();
  body.set("model",settings.model);
  body.set("prompt",prompt);
  body.set("size",settings.size);
  body.set("quality",settings.quality);
  body.set("n","1");
  body.set("output_format","png");
  images.forEach((bytes,i)=>body.append("image[]",new Blob([new Uint8Array(bytes)],{type:"image/jpeg"}),i+".jpg"));
  const response=await fetch("https://api.openai.com/v1/images/edits",{
    method:"POST",body,headers:{Authorization:"Bearer "+key},redirect:"error",signal:AbortSignal.timeout(120000),
  });
  if(!response.ok) {
    const data=await response.json().catch(()=>null) as {error?:{code?:unknown}}|null;
    const code=data?.error?.code;
    const reason=code==="moderation_blocked" || code==="content_policy_violation"
      ? "OpenAI declined the request under its image policy ("+code+")."
      : response.status===401 || response.status===403 ? "OpenAI image access denied. Check project and model access."
      : response.status===429 ? "OpenAI rate or quota limit reached."
      : response.status>=500 ? "OpenAI service error." : "OpenAI rejected the image request.";
    throw new ImageFailure(`HTTP ${response.status}. ${reason}`);
  }
  const result=await response.json() as {usage?:Usage;data?:{b64_json?:string}[]};
  record(result.usage);
  const encoded=result.data?.[0]?.b64_json;
  check(encoded && encoded.length<=14_000_000);
  const bytes=Buffer.from(encoded,"base64");
  check(bytes.subarray(0,8).toString("hex")==="89504e470d0a1a0a");
  return bytes;
}

export class ReservationDenied extends Error {}

// Serialize eligibility + reservation. No elapsed-time or previous-failure gates.
export async function reserve(db:Database,req:SelfieRequest,load?:(sets:string[][])=>Promise<void>) {
  return transaction(db,async()=>{
    const {rows:[control]}=await db.query("SELECT paused,reserve_cents,community_enabled,lifetime_cents FROM selfie_private.control WHERE singleton FOR UPDATE");
    if(!control) throw new ReservationDenied("Pilot controls are missing.");
    if(control.paused) throw new ReservationDenied("The selfie pilot is paused.");
    if(control.reserve_cents!==25) throw new ReservationDenied("The $0.25 reservation is misconfigured.");
    check(/^[1-9]\d{16,19}$/.test(req.requester));
    if(!req.admin){
      if(!control.community_enabled) throw new ReservationDenied("Community images are not enabled yet. You can register with /selfie-profile.");
      const {rows:[day]}=await db.query(`SELECT
        EXISTS(SELECT FROM selfie_private.public_output_consent WHERE user_id=$1) acknowledged,
        bool_or(delivery_pending) pending,
        bool_or((delivered_at AT TIME ZONE 'America/Chicago')::date =
          (clock_timestamp() AT TIME ZONE 'America/Chicago')::date) used
        FROM selfie_private.requests WHERE allowance_user=$1`,[req.requester]);
      if(!day.acknowledged) throw new ReservationDenied("Use /selfie-profile → Acknowledge public photos before requesting a public image.");
      if(day.pending) throw new ReservationDenied("Your previous photo is still pending.");
      if(day.used) throw new ReservationDenied("You've received today's photo. Come back after midnight Chicago time.");
    }
    const sets:string[][]=[];
    for(const subject of req.companion?[req,req.companion]:[req]){
      const {bot,revision}=subject;
      const member=subject===req.companion && !selfieRoster.has(bot);
      if(member) check(bot===req.requester);
      const name=selfieRoster.get(bot)?.name??"your profile";
      const {rows:[state]}=await db.query(`
      SELECT EXISTS(SELECT FROM selfie_private.identities WHERE bot_id=$1 AND member_name IS NOT NULL
        AND opted_in_at IS NOT NULL) AS consent,
        EXISTS(SELECT FROM selfie_private.identities WHERE bot_id=$1 AND revision=$2
        AND generation_revision=revision) AS approved,
        ARRAY(SELECT slot FROM selfie_private.refs WHERE bot_id=$1 AND retired_at IS NULL) AS active,
        EXISTS(SELECT FROM selfie_private.requests WHERE (bot_id=$1 OR companion_id=$1) AND status='pending') AS pending`,
      [bot,revision]);
      const labels={face:"Face",body:"Body",angle:"Secondary Angle"};
      if(member && !state.consent) throw new ReservationDenied("Use /selfie-profile to opt in, then ask an administrator to upload and approve your photos.");
      sets.push(state.active);
      const missing=slots.filter(slot=>slot!=="angle" && !state.active.includes(slot)).map(slot=>labels[slot]);
      if(member && (missing.length || !state.approved)) throw new ReservationDenied(
        "Ask your administrator to "+(missing.length?"upload "+missing.join(" and ")+" and approve your references.":"approve your current references."));
      if(!req.admin && !member && (missing.length || !state.approved))
        throw new ReservationDenied(name+" is not ready for generation. Please contact an administrator.");
      if(missing.length) throw new ReservationDenied(`Upload these references for ${name}: ${missing.join(", ")}.`);
      if(!state.approved) throw new ReservationDenied(
        `${name} has the required references stored. Revision ${revision} is not approved for transfer to OpenAI. Authorize it in the reference manager. No budget reserved.`);
      if(state.pending) throw new ReservationDenied(`A request for ${name} is still pending.`);
    }
    const {rows:[state]}=await db.query(`
      SELECT EXISTS(SELECT FROM selfie_private.requests WHERE request_id=$1) AS duplicate,
        (SELECT coalesce(sum(reserved_cents),0) FROM selfie_private.requests) AS reserved`,
      [req.requestId]);
    if(state.duplicate) throw new ReservationDenied("This Discord request was already processed.");
    if(!(Number(state.reserved)+control.reserve_cents<=control.lifetime_cents))
      throw new ReservationDenied(req.admin?"The shared lifetime budget cannot cover another $0.25 reservation. Check /selfie-cost.":"The community photo budget is exhausted.");
    await load?.(sets);
    const result=await db.query(`
      INSERT INTO selfie_private.requests(request_id,bot_id,revision,reserved_cents,model,quality,dimensions,companion_id,companion_revision,allowance_user,delivery_pending)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
      ON CONFLICT DO NOTHING RETURNING request_id`,[req.requestId,req.bot,req.revision,control.reserve_cents,settings.model,settings.quality,settings.size,
        req.companion?.bot??null,req.companion?.revision??null,req.admin?null:req.requester,!req.admin]);
    if(!result.rows.length) throw new ReservationDenied("This Discord request was already processed.");
  });
}

async function approved(db:Database,req:Subject,admin:boolean) {
  const {rows}=await db.query<{appearance:string;features:string}>(`SELECT appearance,features FROM selfie_private.identities, selfie_private.control
    WHERE singleton AND NOT paused AND ($3 OR community_enabled) AND (member_name IS NULL OR opted_in_at IS NOT NULL) AND bot_id=$1 AND revision=$2 AND generation_revision=revision`,
  [req.bot,req.revision,admin]);
  check(rows.length===1);
  return rows[0];
}

// Only the private Discord handler calls this. Consent stays bound to the exact revision.
export async function generateSelfie(db:Database,key:Buffer,authenticatedBot:string,req:SelfieRequest) {
  check(selfieRoster.has(req.bot) && process.env.OPENAI_API_KEY,"Generation disabled");
  check(req.kind==="explicit" && req.bot===authenticatedBot && /^[1-9]\d{16,19}$/.test(req.requestId));
  check(Object.prototype.hasOwnProperty.call(perspectives,req.perspective??"selfie"));
  if(req.companion) check((selfieRoster.has(req.companion.bot) || req.companion.bot===req.requester) && req.companion.bot!==req.bot);
  const subjects=req.companion?[req,req.companion]:[req];
  const images:Buffer[]=[];
  let counts:number[]=[];
  try {
    await reserve(db,req,async sets=>{
      counts=sets.map(set=>set.length);
      for(const [index,subject] of subjects.entries()) for(const slot of slots){
        if(!sets[index].includes(slot)) continue;
        const bytes=await readReference(db,key,subject.bot,slot).catch(()=>undefined);
        if(!bytes) throw new ReservationDenied(!req.admin?"Photo unavailable. Contact an administrator.":`Cannot read ${selfieRoster.get(subject.bot)?.name??"member"}'s ${slot} reference.`);
        images.push(bytes);
      }
    });
  } catch(error) {
    images.forEach(bytes=>bytes.fill(0));
    throw error;
  }
  let usage=accounting();
  let status="failed";
  let ready=false;
  let stage="Could not confirm the current reference approval and pilot status.";
  try {
    const profile=await approved(db,req,req.admin);
    const second=req.companion?await approved(db,req.companion,req.admin):undefined;
    const prompt=photoPrompt(req,profile,second,counts);
    stage="OpenAI transport failed or returned an unreadable image.";
    const attachment=await edit(prompt,images,value=>{usage=accounting(value);});
    status="complete";
    stage="Image generated but the final approval or pause check failed.";
    for(const subject of subjects) await approved(db,subject,req.admin);
    ready=true;
    return {attachment,name:"selfie.png"};
  } catch (error) {
    if(error instanceof ImageFailure) throw error;
    throw new ImageFailure(stage);
  } finally {
    images.forEach(bytes=>bytes.fill(0));
    // Never release the committed reservation if accounting fails.
    try {
      await db.query(`UPDATE selfie_private.requests SET status=$2,input_text_tokens=$3,
        input_image_tokens=$4,output_image_tokens=$5,estimated_usd_micros=$6,usage_status=$7,delivery_pending=$8
        WHERE request_id=$1`,[req.requestId,status,usage.text,usage.image,usage.output,usage.micros,
        usage.micros===null?"usage_unavailable":"estimated",ready && !req.admin]);
    } catch { console.warn("[selfie] accounting write failed; reservation retained"); }
  }
}
