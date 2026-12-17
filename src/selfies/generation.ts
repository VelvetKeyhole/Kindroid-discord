import {accounting,pilotCents,settings,Usage} from "./accounting";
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
  perspective?:keyof typeof perspectives;
  details?:string;
}

type Profile={appearance:string;features:string};
export function photoPrompt(req:SelfieRequest,profile:Profile,second?:Profile) {
  const identity=req.companion && second ? [
    "One photograph of exactly two distinct people together. Keep them separate, without swapping, blending or duplicating identities.",
    "For each person the three images are face, body proportions and secondary angle, in that order.",
    `Images 1–3 only: ${selfieRoster.get(req.bot)!.name} (primary subject). ${profile.appearance} ${profile.features}`,
    `Images 4–6 only: ${selfieRoster.get(req.companion.bot)!.name}. ${second.appearance} ${second.features}`,
  ] : ["Prioritize image one for facial identity. Use image two for body proportions and image three for facial angles."];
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
  check(key && (images.length===3 || images.length===6));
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
export async function reserve(db:Database,req:SelfieRequest,load?:()=>Promise<void>) {
  return transaction(db,async()=>{
    const {rows:[control]}=await db.query("SELECT paused,reserve_cents FROM selfie_private.control WHERE singleton FOR UPDATE");
    if(!control) throw new ReservationDenied("Pilot controls are missing.");
    if(control.paused) throw new ReservationDenied("The selfie pilot is paused.");
    if(control.reserve_cents!==25) throw new ReservationDenied("The $0.25 reservation is misconfigured.");
    for(const subject of req.companion?[req,req.companion]:[req]){
      const {bot,revision}=subject;
      const name=selfieRoster.get(bot)?.name??"this Kin";
      const {rows:[state]}=await db.query(`
      SELECT EXISTS(SELECT FROM selfie_private.identities WHERE bot_id=$1 AND revision=$2
        AND generation_revision=revision) AS approved,
        ARRAY(SELECT slot FROM selfie_private.refs WHERE bot_id=$1 AND retired_at IS NULL) AS active,
        EXISTS(SELECT FROM selfie_private.requests WHERE (bot_id=$1 OR companion_id=$1) AND status='pending') AS pending`,
      [bot,revision]);
      const labels={face:"Face",body:"Body",angle:"Secondary Angle"};
      const missing=slots.filter(slot=>!state.active.includes(slot)).map(slot=>labels[slot]);
      if(missing.length) throw new ReservationDenied(`Upload these references for ${name}: ${missing.join(", ")}.`);
      if(!state.approved) throw new ReservationDenied(
        `${name} has all three references stored. Revision ${revision} is not approved for transfer to OpenAI. Authorize it in the reference manager. No budget reserved.`);
      if(state.pending) throw new ReservationDenied(`A request for ${name} is still pending. Check /selfie-cost.`);
    }
    const {rows:[state]}=await db.query(`
      SELECT EXISTS(SELECT FROM selfie_private.requests WHERE request_id=$1) AS duplicate,
        (SELECT coalesce(sum(reserved_cents),0) FROM selfie_private.requests) AS reserved`,
      [req.requestId]);
    if(state.duplicate) throw new ReservationDenied("This Discord request was already processed.");
    if(!(Number(state.reserved)+control.reserve_cents<=pilotCents))
      throw new ReservationDenied("The $2 lifetime budget cannot cover another $0.25 reservation. Check /selfie-cost.");
    await load?.();
    const result=await db.query(`
      INSERT INTO selfie_private.requests(request_id,bot_id,revision,reserved_cents,model,quality,dimensions,companion_id,companion_revision)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
      ON CONFLICT DO NOTHING RETURNING request_id`,[req.requestId,req.bot,req.revision,control.reserve_cents,settings.model,settings.quality,settings.size,
        req.companion?.bot??null,req.companion?.revision??null]);
    if(!result.rows.length) throw new ReservationDenied("This Discord request was already processed.");
  });
}

async function approved(db:Database,req:Subject) {
  const {rows}=await db.query<{appearance:string;features:string}>(`SELECT appearance,features FROM selfie_private.identities, selfie_private.control
    WHERE singleton AND NOT paused AND bot_id=$1 AND revision=$2 AND generation_revision=revision`,
  [req.bot,req.revision]);
  check(rows.length===1);
  return rows[0];
}

// Only the private Discord handler calls this. Consent stays bound to the exact revision.
export async function generateSelfie(db:Database,key:Buffer,authenticatedBot:string,req:SelfieRequest) {
  check(selfieRoster.has(req.bot) && process.env.OPENAI_API_KEY,"Generation disabled");
  check(req.kind==="explicit" && req.bot===authenticatedBot && /^[1-9]\d{16,19}$/.test(req.requestId));
  check(Object.prototype.hasOwnProperty.call(perspectives,req.perspective??"selfie"));
  if(req.companion) check(selfieRoster.has(req.companion.bot) && req.companion.bot!==req.bot);
  const subjects=req.companion?[req,req.companion]:[req];
  const images:Buffer[]=[];
  try {
    await reserve(db,req,async()=>{
      for(const subject of subjects) for(const slot of slots){
        const bytes=await readReference(db,key,subject.bot,slot).catch(()=>undefined);
        if(!bytes) throw new ReservationDenied(`Cannot read ${selfieRoster.get(subject.bot)!.name}'s ${slot} reference.`);
        images.push(bytes);
      }
    });
  } catch(error) {
    images.forEach(bytes=>bytes.fill(0));
    throw error;
  }
  let usage=accounting();
  let status="failed";
  let stage="Could not confirm the current reference approval and pilot status.";
  try {
    const profile=await approved(db,req);
    const second=req.companion?await approved(db,req.companion):undefined;
    const prompt=photoPrompt(req,profile,second);
    stage="OpenAI transport failed or returned an unreadable image.";
    const attachment=await edit(prompt,images,value=>{usage=accounting(value);});
    status="complete";
    stage="Image generated but the final approval or pause check failed.";
    for(const subject of subjects) await approved(db,subject);
    return {attachment,name:"selfie.png"};
  } catch (error) {
    if(error instanceof ImageFailure) throw error;
    throw new ImageFailure(stage);
  } finally {
    images.forEach(bytes=>bytes.fill(0));
    // Never release the committed reservation if accounting fails.
    try {
      await db.query(`UPDATE selfie_private.requests SET status=$2,input_text_tokens=$3,
        input_image_tokens=$4,output_image_tokens=$5,estimated_usd_micros=$6,usage_status=$7
        WHERE request_id=$1`,[req.requestId,status,usage.text,usage.image,usage.output,usage.micros,
        usage.micros===null?"usage_unavailable":"estimated"]);
    } catch { console.warn("[selfie] accounting write failed; reservation retained"); }
  }
}
