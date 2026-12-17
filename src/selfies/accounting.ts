import type {Database} from "../database";
import {selfieRoster} from "./roster";

export const pilotCents=200;
export const settings={model:"gpt-image-2.6-sunburst",quality:"medium",size:"1024x1024"};
type Details={text_tokens?:number;image_tokens?:number};
export type Usage={input_tokens_details?:Details;output_tokens_details?:Details;
  input_tokens?:number;output_tokens?:number;total_tokens?:number};

function count(value?:number) {
  return typeof value==="number" && Number.isInteger(value) && value>=0 && value<=2147483647 ? value : null;
}

// Standard Image API pricing in micro-USD per token, https://developers.openai.com/api/docs/pricing
export function accounting(usage?:Usage) {
  const text=count(usage?.input_tokens_details?.text_tokens);
  const image=count(usage?.input_tokens_details?.image_tokens);
  // The non-streaming PNG edit returns only images when no breakdown is supplied.
  const details=usage?.output_tokens_details;
  const output=count(details==null ? usage?.output_tokens : details.image_tokens);
  const matches=(reported:number|undefined,expected:number)=>reported===undefined || reported===expected;
  const micros=text!==null && image!==null && output!==null && output>0 && text+image>0 &&
    (details?.text_tokens===undefined || details.text_tokens===0) &&
    matches(usage?.input_tokens,text+image) && matches(usage?.output_tokens,output) &&
    matches(usage?.total_tokens,text+image+output) ? text*5+image*8+output*30 : null;
  return {text,image,output,micros};
}

export async function spendingReport(db:Database) {
  // The lifetime budget bounds this pilot to eight rows.
  const {rows}=await db.query(`SELECT r.bot_id,r.status,r.created_at,r.reserved_cents,
    r.estimated_usd_micros,c.reserve_cents FROM selfie_private.control c
    LEFT JOIN selfie_private.requests r ON true WHERE c.singleton ORDER BY r.created_at DESC`);
  const requests=rows.filter(row=>row.bot_id);
  const remaining=Math.max(0,pilotCents-requests.reduce((sum,r)=>sum+r.reserved_cents,0));
  const name=(id:string)=>selfieRoster.get(id)?.name??id;
  function estimate(items:typeof rows) {
    const priced=items.filter(r=>r.estimated_usd_micros!=null);
    const usd=priced.reduce((sum,r)=>sum+Number(r.estimated_usd_micros),0)/1e6;
    return (priced.length?"$"+usd.toFixed(6):"usage_unavailable")+` (${priced.length}/${items.length} priced)`;
  }
  return [
    "Estimated API spend: "+estimate(requests),
    ...Array.from(new Set(requests.map(r=>r.bot_id)),id=>name(id)+": "+estimate(requests.filter(r=>r.bot_id===id))),
    "Verified billed cost: unavailable",
    `Pilot remaining: $${(remaining/100).toFixed(2)} · ${Math.floor(remaining/rows[0].reserve_cents)} attempts by budget`,
    "Recent requests (UTC):",
    ...requests.slice(0,5).map(r=>`${new Date(r.created_at).toISOString().slice(0,16)} ${name(r.bot_id)} ${r.status} · $${(r.reserved_cents/100).toFixed(2)} reserved · ${estimate([r])}`),
  ].join("\n");
}
