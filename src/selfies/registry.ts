import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from "node:crypto";
import type { Database } from "../database";
import {selfieRoster} from "./roster";

export const slots = ["face", "body", "angle"] as const;
export type Slot = typeof slots[number];
export type Change = { bot: string; expectedRevision: number } & (
  | { operation: "upload" | "replace"; slot: Slot; approved: true; image: Buffer }
  | { operation: "deactivate"; slot: Slot }
  | { operation: "describe"; appearance: string; features: string }
);
const maxBytes = 5 * 1024 * 1024;
const snowflake = /^[1-9]\d{16,19}$/;
export function check(condition: unknown, reason = "Invalid request"): asserts condition {
  if (!condition) throw new Error(reason);
}

// Use one dedicated, checked-out connection per operation, never a pool.query transaction.
export async function transaction<T>(db: Database, work: () => Promise<T>) {
  await db.query("BEGIN");
  try {
    const result = await work();
    await db.query("COMMIT");
    return result;
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
}

async function normalize(image: Buffer) {
  check(Buffer.isBuffer(image) && image.length && image.length <= maxBytes);
  // Only the offline upload tool needs a decoder. Never preserve EXIF, GPS or filenames.
  const sharp = (await import("sharp")).default;
  const decoder = sharp(image,{limitInputPixels:20_000_000,failOn:"warning"});
  const meta = await decoder.metadata();
  check(["jpeg","png","webp"].includes(meta.format) && (meta.pages ?? 1) === 1);
  const {data,info} = await decoder.rotate().resize(2048,2048,{fit:"inside",withoutEnlargement:true})
    .flatten({background:"white"}).jpeg({quality:93}).toBuffer({resolveWithObject:true});
  check(data.length <= maxBytes && Math.min(info.width,info.height)>=128);
  return {data,width:info.width,height:info.height};
}

function binding(bot:string, slot:Slot, version:number, file:string) {
  return Buffer.from(JSON.stringify([bot,slot,version,file]));
}

export async function readReference(db:Database,key:Buffer,bot:string,slot:Slot,version?:number) {
  check(snowflake.test(bot) && slots.includes(slot));
  const {rows:[row]} = await db.query(`SELECT r.version,r.file_id,f.sealed
    FROM selfie_private.refs r JOIN selfie_private.files f USING(file_id)
    WHERE r.bot_id=$1 AND r.slot=$2 AND r.retired_at IS NULL`,[bot,slot]);
  if (!row) return;
  check(version===undefined || row.version===version);
  const data=Buffer.from(row.sealed);
  const decipher=createDecipheriv("aes-256-gcm",key,data.subarray(0,12));
  decipher.setAAD(binding(bot,slot,row.version,row.file_id));
  decipher.setAuthTag(data.subarray(12,28));
  return Buffer.concat([decipher.update(data.subarray(28)),decipher.final()]);
}

export class ReferenceAdmin {
  constructor(private db:Database, private key:Buffer, private actor:string,
    admins:ReadonlySet<string>, private bots:ReadonlySet<string>, private members:ReadonlySet<string>=new Set()) {
    check(key.length===32 && snowflake.test(actor) && admins.has(actor),"Unauthorized");
  }

  private authorize(bot:string) {
    check(typeof bot==="string" && snowflake.test(bot) && (this.bots.has(bot)||this.members.has(bot)),"Unknown bot");
  }

  async villaPairings() {
    const {villaKin}=await import("./gallery");
    const proof=createHmac("sha256",this.key).update("selfie-registry-v1").digest("hex");
    check((await this.db.query("SELECT singleton FROM selfie_private.control WHERE singleton AND key_check=$1",[proof])).rows.length,"Wrong storage key");
    const {rows}=await this.db.query("SELECT islander,partner FROM selfie_private.villa_couples ORDER BY islander");
    const removed=await this.db.query("SELECT bot_id FROM selfie_private.eliminated_islanders");
    const active=[...this.bots].filter(id=>villaKin(id)&&!removed.rows.some(r=>r.bot_id===id));
    const {rows:humans}=await this.db.query(`SELECT bot_id FROM selfie_private.identities
      WHERE member_name IS NOT NULL AND opted_in_at IS NOT NULL AND speakeasy_consent_at IS NOT NULL`);
    const allowed=humans.map(r=>String(r.bot_id)).filter(id=>this.members.has(id));
    const version=createHmac("sha256",this.key).update(JSON.stringify(rows)).digest("hex");
    return {active,allowed,pairs:rows,version};
  }

  async assignPartner(bot:string,partner:string|null,version:string) {
    return transaction(this.db,async()=>{
      await this.db.query("LOCK TABLE selfie_private.eliminated_islanders IN SHARE MODE");
      await this.db.query("LOCK TABLE selfie_private.villa_couples IN SHARE ROW EXCLUSIVE MODE");
      const state=await this.villaPairings();
      check(version===state.version,"Pairings changed. Refresh before saving.");
      check(state.active.includes(bot) && bot!==partner &&
        (partner===null || state.active.includes(partner) || state.allowed.includes(partner)),"Unavailable partner or Islander");
      await this.db.query("DELETE FROM selfie_private.villa_couples WHERE islander IN ($1,$2) OR partner IN ($1,$2)",[bot,partner]);
      if(partner)await this.db.query("INSERT INTO selfie_private.villa_couples(islander,partner,changed_by) VALUES ($1,$2,$3)",[bot,partner,this.actor]);
      return {saved:true};
    });
  }

  async generationStatus(bot?:string) {
    const ids=[...this.bots,...this.members].filter(id=>(selfieRoster.has(id)||this.members.has(id)) && (!bot || bot===id));
    if(bot) check(ids.includes(bot),"Unknown bot");
    const {rows}=await this.db.query(`
      SELECT i.bot_id,i.revision,i.generation_revision,
        ARRAY(SELECT slot FROM selfie_private.refs r WHERE r.bot_id=i.bot_id AND retired_at IS NULL) AS active
      FROM selfie_private.identities i WHERE i.bot_id=ANY($1::text[])`,[ids]);
    return ids.map(id=>{
      const row=rows.find(r=>r.bot_id===id);
      const active:string[]=row?.active??[];
      return {id,revision:row?.revision??0,active,complete:active.includes("face") && active.includes("body"),
        authorized:!!row && row.generation_revision===row.revision};
    });
  }

  async approveGeneration(entries:{id:string;revision:number}[]) {
    check(entries.length>0 && new Set(entries.map(e=>e.id)).size===entries.length);
    for(const {id,revision} of entries){
      this.authorize(id);
      check(selfieRoster.has(id)||this.members.has(id),"Unknown bot");
      check(Number.isSafeInteger(revision) && revision>0,"Stale revision");
    }
    return transaction(this.db,async()=>{
      const proof=createHmac("sha256",this.key).update("selfie-registry-v1").digest("hex");
      const bound=await this.db.query("SELECT singleton FROM selfie_private.control WHERE singleton AND key_check=$1",[proof]);
      check(bound.rows.length===1,"Wrong storage key");
      // Reference edits lock the same identity row. Never approve a newer revision.
      for(const {id,revision} of [...entries].sort((a,b)=>a.id.localeCompare(b.id))){
        const result=await this.db.query(`UPDATE selfie_private.identities SET generation_revision=revision
          WHERE bot_id=$1 AND revision=$2 AND generation_revision IS NULL AND
          (member_name IS NULL OR opted_in_at IS NOT NULL) AND
          (SELECT count(*) FROM selfie_private.refs WHERE bot_id=$1 AND retired_at IS NULL AND slot IN ('face','body'))=2
          RETURNING bot_id`,[id,revision]);
        check(result.rows.length===1,"Reference set changed, incomplete or already authorized. Review and retry.");
      }
      return {approved:entries.length};
    });
  }

  async revokeGeneration(id:string,revision:number) {
    this.authorize(id);
    const proof=createHmac("sha256",this.key).update("selfie-registry-v1").digest("hex");
    const result=await this.db.query(`UPDATE selfie_private.identities SET generation_revision=NULL
      WHERE bot_id=$1 AND revision=$2 AND generation_revision=revision AND
      EXISTS(SELECT FROM selfie_private.control WHERE singleton AND key_check=$3) RETURNING bot_id`,[id,revision,proof]);
    check(result.rows.length===1,"Stale revision");
    return {revoked:true};
  }

  async list(bot:string) {
    this.authorize(bot);
    const {rows:[profile]}=await this.db.query(`SELECT revision,appearance,features
      FROM selfie_private.identities WHERE bot_id=$1`,[bot]);
    const {rows}=await this.db.query(`SELECT slot,version,file_id,mime,width,height,bytes,approved_at,retired_at
      FROM selfie_private.refs WHERE bot_id=$1 ORDER BY slot,version DESC`,[bot]);
    return {bot,revision:0,...profile,references:rows};
  }

  async view(bot:string,slot:Slot,version:number) {
    this.authorize(bot);
    check(Number.isInteger(version) && version>0);
    const data=await readReference(this.db,this.key,bot,slot,version);
    check(data,"No active reference");
    return data;
  }

  async change(input:Change) {
    const {bot,operation,expectedRevision}=input;
    this.authorize(bot);
    check(Number.isSafeInteger(expectedRevision) && expectedRevision>=0);
    if (operation==="describe") {
      for (const field of [input.appearance,input.features]) {
        check(typeof field==="string" && field.length<=400 && !/[\r\n@<>]|https?:/i.test(field));
      }
    } else {
      check(slots.includes(input.slot) && (operation==="deactivate" ||
        ((operation==="upload" || operation==="replace") && input.approved===true)));
    }
    const image="image" in input ? await normalize(input.image) : undefined;
    return transaction(this.db,async()=>{
      const proof=createHmac("sha256",this.key).update("selfie-registry-v1").digest("hex");
      const bound=await this.db.query(`UPDATE selfie_private.control SET key_check=$1
        WHERE singleton AND (key_check IS NULL OR key_check=$1) RETURNING singleton`,[proof]);
      check(bound.rows.length===1,"Wrong storage key");
      await this.db.query("INSERT INTO selfie_private.identities(bot_id) VALUES($1) ON CONFLICT DO NOTHING",[bot]);
      const {rows:[current]}=await this.db.query(
        "SELECT revision FROM selfie_private.identities WHERE bot_id=$1 AND (member_name IS NULL OR opted_in_at IS NOT NULL) FOR UPDATE",[bot]);
      check(current?.revision===expectedRevision,"Stale revision");
      const revision=expectedRevision+1;
      if (operation!=="describe") {
        const slot=input.slot;
        const {rows:[active]}=await this.db.query(`SELECT version FROM selfie_private.refs
          WHERE bot_id=$1 AND slot=$2 AND retired_at IS NULL`,[bot,slot]);
        check(operation==="upload" ? !active : !!active,"Slot state changed");
        if (active) await this.db.query(`UPDATE selfie_private.refs SET retired_at=now(),retired_by=$3
          WHERE bot_id=$1 AND slot=$2 AND retired_at IS NULL`,[bot,slot,this.actor]);
        if (operation!=="deactivate") {
          check(image);
          const file=randomUUID(), nonce=randomBytes(12);
          const cipher=createCipheriv("aes-256-gcm",this.key,nonce);
          cipher.setAAD(binding(bot,slot,revision,file));
          const encrypted=Buffer.concat([cipher.update(image.data),cipher.final()]);
          const fingerprint=createHmac("sha256",this.key).update(image.data).digest("hex");
          await this.db.query("INSERT INTO selfie_private.files(file_id,sealed) VALUES($1,$2)",
            [file,Buffer.concat([nonce,cipher.getAuthTag(),encrypted])]);
          await this.db.query(`INSERT INTO selfie_private.refs
            (bot_id,slot,version,file_id,fingerprint,mime,width,height,bytes,approved_by)
            VALUES($1,$2,$3,$4,$5,'image/jpeg',$6,$7,$8,$9)`,
          [bot,slot,revision,file,fingerprint,image.width,image.height,image.data.length,this.actor]);
        }
      }
      // Any change invalidates a previous generation consent, including optional angles.
      await this.db.query(`UPDATE selfie_private.identities SET revision=$2,generation_revision=NULL,
        appearance=coalesce($3,appearance),features=coalesce($4,features) WHERE bot_id=$1`,
      [bot,revision,operation==="describe"?input.appearance:null,operation==="describe"?input.features:null]);
      await this.db.query(`INSERT INTO selfie_private.changes(bot_id,revision,actor,operation)
        VALUES($1,$2,$3,$4)`,[bot,revision,this.actor,operation]);
      return {bot,revision};
    });
  }
}
