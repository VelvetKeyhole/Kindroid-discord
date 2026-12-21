const test=require("node:test");
const assert=require("node:assert/strict");
const {readFileSync}=require("node:fs");
const {PGlite}=require("@electric-sql/pglite");
const {PermissionsBitField,PermissionFlagsBits:P}=require("discord.js");
const {galleryAdmin:bot,galleryId,galleryAccess,photoDestination:soloDestination,setEliminated}=require("../dist/selfies/gallery");
const {Proactive}=require("../dist/proactive");
const {directPartner}=require("../dist/selfies/initiated");
const villa="1575498734324818000",gallery="111111111111111111",guild="1543388507756691548";

test("Niko responds during startup and defers before any database or generation work",async t=>{
  const {EventEmitter}=require("node:events");
  const {attachSelfieHandler}=require("../dist/selfies/discord");
  const env={...process.env};
  t.after(()=>{process.env=env;});
  process.env.BEYOND_THE_VILLA_CHANNEL_ID=gallery;
  const id="1554503966916739112";
  const client=Object.assign(new EventEmitter(),{user:{id},rest:new EventEmitter()});
  let runtime;
  attachSelfieHandler(client,()=>runtime);
  const handler=client.listeners("interactionCreate")[0];
  const steps=[];
  const i={commandName:"selfie",isAutocomplete:()=>false,isChatInputCommand:()=>true,
    applicationId:id,client,guildId:guild,channelId:gallery,createdTimestamp:Date.now(),
    user:{id:"owner"},memberPermissions:{has:()=>true},appPermissions:{has:p=>p==="ViewChannel"},
    reply:async p=>steps.push(p.content),options:{getString:()=>null},
    deferReply:async p=>{assert.equal(p.flags,64);steps.push("deferred");},
    editReply:async p=>steps.push(p.files?"delivered":p.content)};
  await handler(i);
  assert.match(steps.pop(),/not ready/);
  runtime={admins:new Set(["owner"]),key:Buffer.alloc(32),pool:{
    connect:async()=>{steps.push("db");return {query:async()=>({rows:[{revision:3}]}),release(){}};},
    query:()=>new Promise(()=>{})}};
  t.mock.method(require("../dist/selfies/generation"),"generateSelfie",async()=>{steps.push("generated");return {attachment:Buffer.from("fixture")};});
  await handler({...i,deferReply:async()=>{throw Object.assign(Error(),{code:10062});}});
  assert.deepEqual(steps,[]);
  await handler(i);
  assert.deepEqual(steps,["deferred","db","generated","delivered"]);
  let results;
  const keepAlive=setTimeout(()=>{},2500);
  try{
    await handler({...i,isAutocomplete:()=>true,isChatInputCommand:()=>false,
      options:{getFocused:()=>({name:"with",value:"Vincent"}),getString:()=>null},
      respond:async list=>{results=list;}});
  }finally{clearTimeout(keepAlive);}
  assert.ok(results.some(c=>c.value===bot));
});

test("admin gallery requests defer before lookup and handle private, public and failed delivery",async t=>{
  const {handleSelfie}=require("../dist/selfies/discord");
  const gen=require("../dist/selfies/generation");
  const env={...process.env};
  t.after(()=>{process.env=env;});
  process.env.BEYOND_THE_VILLA_CHANNEL_ID=gallery;
  const file={attachment:Buffer.from("fixture")},posts=[];
  let response,deferred=false;
  const fake=t.mock.method(gen,"generateSelfie",async()=>file);
  const pool={connect:async()=>{assert.ok(deferred);return {query:async()=>({rows:[{revision:2}]}),release(){}};}};
  async function run(publicPost,patch={}){
    deferred=false;
    await handleSelfie({applicationId:bot,client:{user:{id:bot}},id:"fixture",user:{id:"owner"},
      guildId:guild,channelId:gallery,commandName:"selfie",memberPermissions:{has:()=>true},
      channel:{id:gallery,isSendable:()=>true,send:async p=>{posts.push(p);return {};}},
      options:{getString:k=>k==="visibility"&&publicPost?"public":k==="with"?"1549569676244287598":null},
      appPermissions:{has:()=>true},deferReply:async p=>{assert.equal(p.flags,64);deferred=true;},
      reply:async p=>{response=p;},editReply:async p=>{response=p;},...patch},pool,Buffer.alloc(32),new Set(["owner"]));
  }
  await run(false,{user:{id:"other"}});
  assert.match(response.content,/administrator/);
  await run(true,{appPermissions:{has:p=>p!=="SendMessages"}});
  assert.match(response.content,/Send Messages/);
  assert.equal(fake.mock.callCount(),0);
  await run(false);
  assert.deepEqual(response.files,[file]);
  assert.equal(fake.mock.calls[0].arguments[3].kind,"explicit");
  assert.equal(fake.mock.calls[0].arguments[3].companions[0].bot,"1549569676244287598");
  await run(true);
  assert.deepEqual(posts[0].files,[file]);
  fake.mock.mockImplementation(async()=>{throw new gen.ImageFailure("HTTP 429");});
  await run(true);
  assert.match(response.content,/HTTP 429/);
  assert.equal(posts.length,1);
});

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
  for(const id of [bot,adrian,"1550315162291015781","1560264232443056158","1580406409038929942","1554503966916739112","1560261609274740777"]){
    await setEliminated(db,id,"admin",true);
    assert.equal(await soloDestination(db,id),gallery);
  }
  assert.equal(await soloDestination(db,"1545618515250122822"),"1543547520444272690");
  assert.equal(await soloDestination(db,"1566677727313006654"),villa);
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
