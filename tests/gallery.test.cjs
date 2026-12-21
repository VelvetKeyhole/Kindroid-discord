const test=require("node:test");
const assert=require("node:assert/strict");
const {readFileSync}=require("node:fs");
const {PGlite}=require("@electric-sql/pglite");
const {PermissionsBitField,PermissionFlagsBits:P}=require("discord.js");
const {galleryAdmin:bot,galleryId,galleryAccess,photoDestination:soloDestination,setEliminated}=require("../dist/selfies/gallery");
const {Proactive}=require("../dist/proactive");
const {directPartner}=require("../dist/selfies/initiated");
const villa="1575498734324818000",gallery="111111111111111111",guild="1543388507756691548";

test("persistent reversible routing with no fallback or cross-group changes",async t=>{
  const db=new PGlite();
  const env={...process.env};
  t.after(async()=>{process.env=env;await db.close();});
  const sql=readFileSync("migrations/selfie-islanders.sql","utf8");
  await db.exec("CREATE SCHEMA selfie_private;"+sql);
  assert.equal(await soloDestination(db,bot),villa);
  await setEliminated(db,bot,"admin",true);
  await db.exec(sql);
  for(const id of ["",villa,"1543547520444272690","bad"]){
    process.env.BEYOND_THE_VILLA_CHANNEL_ID=id;
    assert.equal(await soloDestination(db,bot),undefined);
  }
  process.env.BEYOND_THE_VILLA_CHANNEL_ID=gallery;
  assert.equal(await soloDestination(db,bot),gallery);
  assert.equal(await soloDestination(db,"1554503966916739112"),villa);
  const adrian="1549569676244287598";
  await setEliminated(db,adrian,"admin",true);
  await db.exec(sql);
  assert.equal(await soloDestination(db,adrian),gallery);
  await assert.rejects(setEliminated(db,"1545618515250122822","admin",true));
  await setEliminated(db,bot,"admin",false);
  assert.equal(await soloDestination(db,bot),villa);
});

test("gallery blocks proactive text and social triggers and checks read-only overwrites",t=>{
  const env={...process.env};
  t.after(()=>{process.env=env;});
  process.env.BEYOND_THE_VILLA_CHANNEL_ID=gallery;
  const rules=new Map();
  const room={id:gallery,type:0,guildId:guild,guild:{roles:{everyone:{},cache:new Map()}},
    permissionOverwrites:{cache:rules},permissionsFor:()=>new PermissionsBitField(P.ViewChannel|P.ReadMessageHistory|P.AddReactions|P.SendMessages|P.AttachFiles)};
  const client={isReady:()=>true,user:{id:bot},channels:{cache:new Map([[gallery,room]])}};
  assert.equal(galleryId(),gallery);
  assert.notEqual(galleryAccess(client),"ready");
  rules.set(guild,{deny:new PermissionsBitField(P.SendMessages|P.SendMessagesInThreads|P.CreatePublicThreads|P.CreatePrivateThreads|P.AttachFiles),allow:new PermissionsBitField(P.AddReactions)});
  assert.match(galleryAccess(client),/directly/);
  rules.set(bot,{type:1,id:bot,allow:new PermissionsBitField(P.SendMessages|P.AttachFiles),deny:new PermissionsBitField()});
  assert.equal(galleryAccess(client),"ready");
  rules.set("member",{type:1,id:"member",deny:new PermissionsBitField(),allow:new PermissionsBitField(P.SendMessages)});
  assert.notEqual(galleryAccess(client),"ready");
  assert.equal(new Proactive({},[],undefined,undefined,{}).channel({client},gallery),undefined);
  assert.equal(directPartner({guildId:guild,channelId:gallery},bot,"hello"),undefined);
});
