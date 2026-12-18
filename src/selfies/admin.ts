import {readFile,stat,writeFile} from "node:fs/promises";
import {Client} from "pg";
import {activityProfiles} from "../activities/manager";
import {check,ReferenceAdmin} from "./registry";

// Trusted operator CLI only. No Discord listener, bot tokens, web server or public URLs.
export async function withReferenceAdmin<T>(run:(admin:ReferenceAdmin,bots:Set<string>,members:Map<string,string>)=>Promise<T>) {
  const {SELFIE_ADMIN_DATABASE_URL:url,SELFIE_REFERENCE_KEY_FILE:keyPath,
    SELFIE_ADMIN_ID:actor,MEMORY_ADMIN_USER_IDS:allowed}=process.env;
  check(url && keyPath && actor && allowed);
  const admins=new Set(allowed.split(",").map(x=>x.trim()));
  check(admins.has(actor));
  const key=await readFile(keyPath);
  check(key.length===32);
  const db=new Client({connectionString:url,connectionTimeoutMillis:5000,statement_timeout:15000});
  try {
    await db.connect();
    // Intersect the verified deployment roster with persisted authenticated rotations.
    const configured=activityProfiles().map(p=>p.bot);
    check(new Set(configured).size===configured.length);
    const {rows}=await db.query("SELECT bot_id FROM public.activity_rotation WHERE bot_id=ANY($1::text[])",[configured]);
    const bots=new Set<string>(rows.map(r=>r.bot_id));
    const profiles=await db.query("SELECT bot_id,member_name FROM selfie_private.identities WHERE member_name IS NOT NULL AND opted_in_at IS NOT NULL");
    const members=new Map<string,string>(profiles.rows.map(r=>[r.bot_id,r.member_name]));
    const admin=new ReferenceAdmin({query:db.query.bind(db)},key,actor,admins,bots,new Set(members.keys()));
    return await run(admin,bots,members);
  } finally { key.fill(0); await db.end(); }
}

async function main() {
  const [requestPath,outputPath]=process.argv.slice(2);
  check(requestPath && outputPath);
  const req=JSON.parse(await readFile(requestPath,"utf8"));
  await withReferenceAdmin(async(admin,bots)=>{
    if (req.operation==="roster" || req.operation==="list" || req.operation==="view") {
      const result=req.operation==="roster" ? [...bots].sort() : req.operation==="list" ?
        await admin.list(req.bot) : await admin.view(req.bot,req.slot,req.version);
      await writeFile(outputPath,Buffer.isBuffer(result)?result:JSON.stringify(result,null,2),{flag:"wx",mode:0o600});
    } else {
      check(outputPath==="-" && bots.has(req.bot));
      if (req.operation==="upload" || req.operation==="replace") {
        const file=await stat(req.file);
        check(file.isFile() && file.size<=5*1024*1024);
        req.image=await readFile(req.file);
      }
      const result=await admin.change(req);
      console.info("Reference registry updated",result.bot,"revision",result.revision);
    }
  });
}

if (require.main===module) void main().catch(()=>{
  console.error("Reference operation refused or failed. Check admin access, file, slot and current revision.");
  process.exitCode=1;
});
