import type {Database} from "../database";
import {check,readReference,slots,transaction} from "./registry";

const scenes={
  indoors:"in a quiet indoor setting",
  outdoors:"outside in daylight",
  kitchen:"in a kitchen",
  beach:"on a beach",
};
const expressions={smile:"a relaxed smile",neutral:"a calm expression",playful:"a playful grin"};
export interface SelfieRequest {
  kind:"explicit";
  bot:string;
  requestId:string;
  revision:number;
  scene:keyof typeof scenes;
  expression:keyof typeof expressions;
}

const pilotBot="1549286701933789214";
const pilotCents=200;
class AccessDenied extends Error {}

async function edit(prompt:string,images:Buffer[]) {
  const key=process.env.OPENAI_API_KEY;
  check(key && images.length===3);
  const body=new FormData();
  body.set("model","gpt-image-2.6-sunburst");
  body.set("prompt",prompt);
  body.set("size","1024x1024");
  body.set("quality","medium");
  body.set("n","1");
  body.set("output_format","png");
  images.forEach((bytes,i)=>body.append("image[]",new Blob([new Uint8Array(bytes)],{type:"image/jpeg"}),i+".jpg"));
  const response=await fetch("https://api.openai.com/v1/images/edits",{
    method:"POST",body,headers:{Authorization:"Bearer "+key},redirect:"error",signal:AbortSignal.timeout(120000),
  });
  if(response.status===401 || response.status===403) throw new AccessDenied("Image access denied");
  check(response.ok);
  const result=await response.json() as {data?:{b64_json?:string}[]};
  const encoded=result.data?.[0]?.b64_json;
  check(encoded && encoded.length<=14_000_000);
  const bytes=Buffer.from(encoded,"base64");
  check(bytes.subarray(0,8).toString("hex")==="89504e470d0a1a0a");
  return bytes;
}

// Global lock serializes budget check + reservation. An ambiguous failure stays
// charged. Pending calls count towards the failure ceiling after a worker crash.
export async function reserve(db:Database,req:SelfieRequest) {
  return transaction(db,async()=>{
    await db.query("SELECT singleton FROM selfie_private.control WHERE singleton FOR UPDATE");
    const result=await db.query(`
      INSERT INTO selfie_private.requests(request_id,bot_id,revision,reserved_cents)
      SELECT $1,i.bot_id,i.revision,c.reserve_cents FROM selfie_private.control c,selfie_private.identities i
      WHERE c.singleton AND NOT c.paused AND c.reserve_cents>=25
        AND (SELECT coalesce(sum(reserved_cents),0) FROM selfie_private.requests)+c.reserve_cents<=$4
        AND i.bot_id=$2 AND i.revision=$3 AND i.generation_revision=i.revision
        AND EXISTS(SELECT FROM selfie_private.refs WHERE bot_id=$2 AND slot='face' AND retired_at IS NULL)
        AND NOT EXISTS(SELECT FROM selfie_private.requests WHERE bot_id=$2
          AND created_at>now()-make_interval(secs=>c.cooldown_seconds))
        AND (SELECT count(*)<c.daily_count AND coalesce(sum(reserved_cents),0)+c.reserve_cents<=c.daily_cents
          AND count(*) FILTER(WHERE status<>'complete')<c.failure_limit
          FROM selfie_private.requests WHERE created_at>now()-interval '24 hours')
      ON CONFLICT DO NOTHING RETURNING request_id`,[req.requestId,req.bot,req.revision,pilotCents]);
    check(result.rows.length===1,"Generation not authorized");
  });
}

async function approved(db:Database,req:SelfieRequest) {
  const {rows}=await db.query(`SELECT appearance,features FROM selfie_private.identities, selfie_private.control
    WHERE singleton AND NOT paused AND bot_id=$1 AND revision=$2 AND generation_revision=revision`,
  [req.bot,req.revision]);
  check(rows.length===1);
  return rows[0];
}

// Only the private Discord handler calls this. Pin consent to Vincent's exact revision.
export async function generateSelfie(db:Database,key:Buffer,authenticatedBot:string,req:SelfieRequest) {
  check(req.bot===pilotBot && req.revision===3 && process.env.OPENAI_API_KEY,"Generation disabled");
  check(req.kind==="explicit" && req.bot===authenticatedBot && /^[1-9]\d{16,19}$/.test(req.requestId));
  check(Object.prototype.hasOwnProperty.call(scenes,req.scene) &&
    Object.prototype.hasOwnProperty.call(expressions,req.expression));
  await reserve(db,req);
  const images:Buffer[]=[];
  try {
    for (const slot of slots) {
      const bytes=await readReference(db,key,req.bot,slot);
      check(bytes);
      images.push(bytes);
    }
    const profile=await approved(db,req);
    const prompt="Create a natural solo phone selfie of this fictional adult "+
      scenes[req.scene]+" with "+expressions[req.expression]+". Prioritize the first reference for facial "+
      "identity and distinctive features. Use image two for body proportions and image three for facial angles. "+
      "Use a relaxed candid pose and clothing consistent with the references and setting. "+
      "Appearance notes: "+profile.appearance+" "+profile.features;
    const attachment=await edit(prompt,images);
    await approved(db,req);
    await db.query("UPDATE selfie_private.requests SET status='complete' WHERE request_id=$1",[req.requestId]);
    return {attachment,name:"selfie.png"};
  } catch (error) {
    await db.query("UPDATE selfie_private.requests SET status='failed' WHERE request_id=$1",[req.requestId]);
    if(error instanceof AccessDenied) throw error;
    throw Error("Selfie unavailable");
  } finally { images.forEach(bytes=>bytes.fill(0)); }
}
