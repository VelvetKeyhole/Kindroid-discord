const { readFile, stat } = require("node:fs/promises");
const { createHash } = require("node:crypto");
const { withReferenceAdmin } = require("../dist/selfies/admin");
const { check } = require("../dist/selfies/registry");
const { selfieRoster } = require("../dist/selfies/roster");

async function roster(bots,members=new Map()) {
  return [...bots].filter(id=>selfieRoster.has(id)).map(id=>({
    id,label:"[Kin] "+selfieRoster.get(id).name+"  ("+id+")"
  })).concat([...members].map(([id,name])=>({id,label:"[Member] "+name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,"")+" ("+id+")"}))).sort((a,b)=>a.label.localeCompare(b.label));
}

async function picker([operation,bot,slot,revision,file,digest]) {
  let image;
  if (file) {
    check((await stat(file)).size<=5*1024*1024);
    image=await readFile(file);
    const hash=createHash("sha256").update(image).digest("hex");
    if (operation==="preview") {
      const jpeg=await require("sharp")(image,{limitInputPixels:20000000})
        .rotate().resize(800,600,{fit:"inside"}).flatten({background:"white"}).jpeg().toBuffer();
      return {hash,jpeg:jpeg.toString("base64")};
    }
    check(hash===digest,"File changed");
  }
  const env=process.env;
  check(env.SELFIE_ADMIN_ID && env.MEMORY_ADMIN_USER_IDS?.split(",").some(id=>id.trim()===env.SELFIE_ADMIN_ID),"Unauthorized");
  check(env.SELFIE_REFERENCE_KEY_FILE && (await stat(env.SELFIE_REFERENCE_KEY_FILE).catch(()=>null))?.size===32,
    "Missing or invalid 32-byte registry key");
  let url;
  try { url=new URL(env.SELFIE_ADMIN_DATABASE_URL); } catch {}
  check(url && ["postgres:","postgresql:"].includes(url.protocol) && url.hostname && url.username && url.pathname.length>1,
    "Invalid database URL. Use node tools/start-picker.cjs");
  return withReferenceAdmin(async(admin,bots,members)=>{
    if (operation==="roster") return roster(bots,members);
    if (operation==="pairings") {
      const {active,allowed,pairs,version}=await admin.villaPairings();
      const people=(await roster(bots,members)).filter(p=>active.includes(p.id)||allowed.includes(p.id));
      return {version,people:people.map(p=>{
        const pair=pairs.find(r=>r.islander===p.id||r.partner===p.id);
        return {...p,islander:active.includes(p.id),partner:pair?(pair.islander===p.id?pair.partner:pair.islander):null};
      })};
    }
    if (operation==="save-pairing") {
      check(revision==="confirmed","Confirmation required");
      const [id,partner]=bot.split(":");
      return admin.assignPartner(id,partner==="clear"?null:partner,slot);
    }
    if (operation==="pending") return (await admin.generationStatus()).filter(r=>r.complete&&!r.authorized);
    if (operation==="authorize") {
      check(slot==="confirmed","Confirmation required");
      return admin.approveGeneration(bot.split(",").map(pair=>{
        check(/^\d+:\d+$/.test(pair),"Stale revision");
        const [id,v]=pair.split(":");
        return {id,revision:Number(v)};
      }));
    }
    check(selfieRoster.has(bot)||members.has(bot),"Unknown bot");
    if(operation==="revoke"){
      check(slot==="confirmed","Confirmation required");
      return admin.revokeGeneration(bot,Number(revision));
    }
    if(operation==="stored"){
      const profile=await admin.list(bot);
      check(profile.revision===Number(revision),"Stale revision");
      const ref=profile.references.find(r=>r.slot===slot&&!r.retired_at);
      check(ref,"Slot state changed");
      const jpeg=await require("sharp")(await admin.view(bot,slot,ref.version)).resize(800,600,{fit:"inside"}).jpeg().toBuffer();
      return {jpeg:jpeg.toString("base64")};
    }
    if (operation==="list") return (await admin.generationStatus(bot))[0];
    check(image && (operation==="upload" || operation==="replace"));
    return admin.change({operation,bot,slot,expectedRevision:Number(revision),image,approved:true});
  });
}

function diagnostic(e,operation){
  if(["pairings","save-pairing"].includes(operation)){
    if(e.code==="42P01")return "Villa pairings need the selfie-couples database migration.";
    if(["Pairings changed. Refresh before saving.","Unavailable partner or Islander"].includes(e.message))return e.message;
    return "Cannot confirm Villa pairings. Check the registry connection and refresh.";
  }
  const known=["Wrong storage key","Stale revision","Slot state changed","File changed","Unauthorized","Unknown bot",
    "Confirmation required","Reference set changed, incomplete or already authorized. Review and retry.",
    "Missing or invalid 32-byte registry key","Invalid database URL. Use node tools/start-picker.cjs"];
  if(known.includes(e.message))return e.message;
  const errors={
    "23505":"Duplicate reference. Choose a different image.",
    "28P01":"PostgreSQL authentication failed. Restart the private tunnel.",
    "42501":"Database role lacks registry or roster access.",
    "42P01":"Registry or activity table missing. Check the database target.",
    "3D000":"PostgreSQL database not found.",
    EACCES:"Access denied. Check file and key permissions.",
    ENOENT:"Cannot find the registry key, roster guide or selected file.",
    ENOTFOUND:"Database host cannot resolve. Use node tools/start-picker.cjs",
    ECONNREFUSED:"Tunnel refused the database connection. Restart the launcher."
  };
  if(Object.hasOwn(errors,e.code))return errors[e.code];
  if(/timeout|timed out/i.test(e.message))return "PostgreSQL timed out. Check the private tunnel.";
  if(operation==="preview")return "Cannot preview. Check the file format, 5 MiB and 20 MP limits.";
  if(operation==="authorize")return "Authorization not confirmed. Check current revisions and database permissions.";
  if(["roster","list","pending"].includes(operation))return "Registry lookup failed. Check the private tunnel and database permissions.";
  return "Upload failed. Check the image requirements and refresh the current revision.";
}
module.exports={picker,roster,diagnostic};
if (require.main===module) picker(process.argv.slice(2)).then(result=>console.log(JSON.stringify(result)))
  .catch(e=>{
    console.log(JSON.stringify({error:diagnostic(e,process.argv[2])}));
    process.exitCode=1;
  });
