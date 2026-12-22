import {createHash} from "node:crypto";
import {accounting,settings,Usage} from "./accounting";
import {allowance,communityMembers} from "./members";
import {currentPair,villaKin} from "./gallery";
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
  kind:"explicit"|"social"|"solo"|"couple";
  requestId:string;
  companions?:Subject[];
  requester:string;
  admin:boolean;
  perspective?:keyof typeof perspectives;
  details?:string;
  direction?:string;
  galleryChannel?:string;
}

type Profile={appearance:string;features:string};
function participants(req:SelfieRequest) {
  const people=[req,...(req.companions??[])];
  if(people.length>4 || new Set(people.map(p=>p.bot)).size!==people.length)
    throw new ReservationDenied("Select up to four different people, including the primary Kin. Choose Me only once.");
  for(const person of people.slice(1)) check(/^[1-9]\d{16,19}$/.test(person.bot));
  return people;
}

export function photoPrompt(req:SelfieRequest,profile:Profile,others:Profile[]=[],counts=[3]) {
  const automatic=req.kind==="solo" || req.kind==="social" || req.kind==="couple";
  const group=others.length>0;
  const subjects=participants(req);
  const placements=[[],[],["left","right"],["left","center","right"],["left","center-left","center-right","right"]];
  let start=1;
  const identity=group ? [
    `One photograph of exactly ${subjects.length} distinct people together. Do not swap, blend or duplicate identities.`,
    automatic?"Follow the chosen composition. Positions are suggestions only.":
    "Use these positions from the viewer's left unless the requested scene specifies another arrangement. The primary subject operates the camera for selfies and mirror shots.",
    ...[profile,...others].map((p,i)=>{
      const end=start+counts[i]-1;
      const refs=`Images ${start}–${end} only (face, body${counts[i]===3?", secondary angle":""})`;
      start=end+1;
      const name=selfieRoster.get(subjects[i].bot)?.name??(subjects[i].bot===req.requester?req.kind==="social"?"the conversation partner":"the requesting member (Me)":`community member in selection ${i}`);
      return `${refs}: ${name} (${i===0?"primary subject, ":""}${placements[subjects.length][i]}). ${p.appearance} ${p.features}`;
    })
  ] : ["Prioritize image one for facial identity. Use image two for body proportions."+(counts[0]===3?" Use image three for facial angles.":"")];
  return [
    automatic?"Follow the chosen photographic composition.":perspectives[req.perspective??"selfie"],
    ...identity,
    req.kind==="solo"?"Show exactly one person, the referenced Kin alone. No other people.":"",
    automatic?"Use references for identity. Preserve facial features, body proportions, skin tone, tattoos and distinctive traits. Follow the chosen wardrobe and hair styling independently of the reference outfits.":
    "Preserve facial identity, body proportions, hairstyle, tattoos, skin tone and distinguishing features.",
    ...(!group?[profile.appearance,profile.features]:[]),
    req.details || (group?"Capture a natural moment together.":"Create a natural photograph that suits the person in the references."),
    automatic?req.direction:"",
  ].filter(Boolean).join("\n");
}

// Only locally composed diagnostics can reach Discord or logs.
export class ImageFailure extends Error {}

async function edit(prompt:string,images:Buffer[],record:(usage?:Usage)=>void) {
  const key=process.env.OPENAI_API_KEY;
  check(key && images.length>=2 && images.length<=12);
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

// A pending public post holds a slot across midnight until Discord confirms its outcome.
export async function kinSlot(db:Database,bot:string,kind:"social"|"solo"|"couple",hash?:string,report?:(reason:string)=>void){
  const {rows:[state]}=await db.query(`WITH held AS (
    SELECT bot_id,kin_photo,delivery_pending FROM selfie_private.requests WHERE kin_photo IS NOT NULL AND
    (delivery_pending OR ((delivered_at AT TIME ZONE 'America/Chicago')::date =
      (statement_timestamp() AT TIME ZONE 'America/Chicago')::date
      AND NOT EXISTS (SELECT FROM selfie_private.kin_usage_resets
        WHERE chicago_day=(statement_timestamp() AT TIME ZONE 'America/Chicago')::date AND delivered_at<cutoff))))
    SELECT CASE
      WHEN EXISTS(SELECT FROM held WHERE bot_id=$1 AND kin_photo=$2 AND delivery_pending) THEN 'delivery_pending'
      WHEN (SELECT count(*) FROM held WHERE bot_id=$1 AND kin_photo=$2) >=
        CASE WHEN $2='solo' THEN 3
          WHEN EXISTS(SELECT FROM selfie_private.eliminated_islanders WHERE bot_id=$1) THEN 0
          WHEN $2='social' THEN 6
          WHEN $2='couple' AND $4 THEN 2
          ELSE 0 END THEN 'daily_limit'
      WHEN EXISTS(SELECT FROM selfie_private.requests WHERE bot_id=$1 AND scene_hash=$3
        AND delivered_at>now()-interval '7 days') THEN 'repeat_scene'
      WHEN (SELECT coalesce(sum(reserved_cents),0) FROM selfie_private.requests)+reserve_cents>lifetime_cents THEN 'budget_limit'
      ELSE 'eligible' END AS reason
    FROM selfie_private.control WHERE singleton AND community_enabled AND NOT paused AND reserve_cents=25`,
  [bot,kind,hash??null,villaKin(bot)]);
  if(state?.reason==="eligible")return true;
  report?.(state?.reason??"control_unavailable");
  return false;
}

// Serialize eligibility + reservation. No elapsed-time or previous-failure gates.
export async function reserve(db:Database,req:SelfieRequest,load?:(sets:string[][])=>Promise<void>) {
  return transaction(db,async()=>{
    const {rows:[control]}=await db.query("SELECT paused,reserve_cents,community_enabled,lifetime_cents FROM selfie_private.control WHERE singleton FOR UPDATE");
    if(!control) throw new ReservationDenied("Pilot controls are missing.");
    if(control.paused) throw new ReservationDenied("The selfie pilot is paused.");
    if(control.reserve_cents!==25) throw new ReservationDenied("The $0.25 reservation is misconfigured.");
    check(/^[1-9]\d{16,19}$/.test(req.requester));
    const automatic=req.kind!=="explicit";
    let hash:string|null=null;
    if(req.kind!=="explicit"){
      const others=req.companions??[];
      check(!req.admin && selfieRoster.has(req.bot) && req.details && req.details.trim() &&
        (req.kind==="solo" ? !others.length && req.requester===req.bot :
          (req.kind==="couple" && others.length===1 && req.requester===req.bot && !req.galleryChannel) ||
          req.kind==="social" && others.length===1 && others[0].bot===req.requester && !selfieRoster.has(req.requester)));
      if(req.kind==="couple")check(await validCouple(db,req));
      hash=createHash("sha256").update(req.details.toLowerCase().replace(/[^\p{L}\p{N}]/gu,"")).digest("hex");
      if(!await kinSlot(db,req.bot,req.kind,hash)) throw new ReservationDenied("Kin photo unavailable.");
    } else if(!req.admin){
      if(!control.community_enabled) throw new ReservationDenied("Community images are not enabled yet. You can register with /selfie → profile.");
      const day=await allowance(db,req.requester);
      if(!day.acknowledged) throw new ReservationDenied("Use /selfie → profile → Register or review my profile before requesting a public image.");
      if(day.pending) throw new ReservationDenied("Your previous photo is still pending.");
      if(Number(day.remaining)<=0) throw new ReservationDenied("You've used today's photos. Come back after midnight Chicago time.");
    }
    const sets:string[][]=[];
    for(const subject of participants(req)){
      const {bot,revision}=subject;
      const member=subject!==req && !selfieRoster.has(bot);
      if(req.kind==="explicit" && member && bot!==req.requester && !(await communityMembers(db,req.requester,req.admin,bot)).length)
        throw new ReservationDenied("That member is unavailable. Check your status in /selfie → profile → Register or review my profile. The selected person needs community consent and approved references.");
      const name=selfieRoster.get(bot)?.name??"your profile";
      const {rows:[state]}=await db.query(`
      SELECT EXISTS(SELECT FROM selfie_private.identities WHERE bot_id=$1 AND member_name IS NOT NULL
        AND opted_in_at IS NOT NULL AND (NOT $3 OR social_consent_at IS NOT NULL)
        AND ($4::text IS NULL OR gallery_consent_channel=$4)) AS consent,
        EXISTS(SELECT FROM selfie_private.identities WHERE bot_id=$1 AND revision=$2
        AND generation_revision=revision) AS approved,
        ARRAY(SELECT slot FROM selfie_private.refs WHERE bot_id=$1 AND retired_at IS NULL) AS active,
        EXISTS(SELECT FROM selfie_private.requests WHERE $1 IN (bot_id,companion_id,companion2_id,companion3_id) AND status='pending') AS pending`,
      [bot,revision,req.kind==="social",req.galleryChannel??null]);
      const labels={face:"Face",body:"Body",angle:"Secondary Angle"};
      if(member && !state.consent) throw new ReservationDenied("Use /selfie → profile to opt in, then ask an administrator to upload and approve your photos.");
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
    const [first,second,third]=req.companions??[];
    const result=await db.query(`
      INSERT INTO selfie_private.requests(request_id,bot_id,revision,reserved_cents,model,quality,dimensions,companion_id,companion_revision,allowance_user,delivery_pending,
        companion2_id,companion2_revision,companion3_id,companion3_revision,kin_photo,scene_hash)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
      ON CONFLICT DO NOTHING RETURNING request_id`,[req.requestId,req.bot,req.revision,control.reserve_cents,settings.model,settings.quality,settings.size,
        first?.bot??null,first?.revision??null,req.admin||automatic?null:req.requester,!req.admin,
        second?.bot??null,second?.revision??null,third?.bot??null,third?.revision??null,automatic?req.kind:null,hash]);
    if(!result.rows.length) throw new ReservationDenied("This Discord request was already processed.");
  });
}

export async function validCouple(db:Database,request:SelfieRequest){
  const pair=await currentPair(db,request.bot);
  const partner=request.companions?.[0];
  return !!pair && pair.partner===partner?.bot && pair.revision===request.revision &&
    pair.other_revision===partner?.revision;
}

async function approved(db:Database,req:Subject,request:SelfieRequest) {
  const {admin,requester}=request;
  if(request.kind==="explicit" && !selfieRoster.has(req.bot) && req.bot!==requester)
    check((await communityMembers(db,requester,admin,req.bot)).length===1);
  const {rows}=await db.query<{appearance:string;features:string}>(`SELECT appearance,features FROM selfie_private.identities, selfie_private.control
    WHERE singleton AND NOT paused AND ($3 OR community_enabled) AND (member_name IS NULL OR (opted_in_at IS NOT NULL AND (NOT $4 OR social_consent_at IS NOT NULL)
      AND ($5::text IS NULL OR gallery_consent_channel=$5))) AND bot_id=$1 AND revision=$2 AND generation_revision=revision`,
  [req.bot,req.revision,admin,request.kind==="social",request.galleryChannel??null]);
  check(rows.length===1);
  return rows[0];
}

// Both manual and Kin-initiated requests remain bound to the exact approved revisions.
export async function generateSelfie(db:Database,key:Buffer,authenticatedBot:string,req:SelfieRequest) {
  check(selfieRoster.has(req.bot) && process.env.OPENAI_API_KEY,"Generation disabled");
  check(req.bot===authenticatedBot && /^[1-9]\d{16,19}$/.test(req.requestId));
  check(Object.prototype.hasOwnProperty.call(perspectives,req.perspective??"selfie"));
  const subjects=participants(req);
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
    const profile=await approved(db,req,req);
    const others:Profile[]=[];
    for(const subject of subjects.slice(1)) others.push(await approved(db,subject,req));
    if(req.kind==="couple")check(await validCouple(db,req));
    const prompt=photoPrompt(req,profile,others,counts);
    stage="OpenAI transport failed or returned an unreadable image.";
    const attachment=await edit(prompt,images,value=>{usage=accounting(value);});
    status="complete";
    stage="Image generated but the final approval or pause check failed.";
    for(const subject of subjects) await approved(db,subject,req);
    if(req.kind==="couple")check(await validCouple(db,req));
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
