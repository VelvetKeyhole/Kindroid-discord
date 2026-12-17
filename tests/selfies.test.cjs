const test=require("node:test");
const assert=require("node:assert/strict");
const {randomBytes}=require("node:crypto");
const {readFile,mkdtemp,rm}=require("node:fs/promises");
const {join}=require("node:path");
const {tmpdir}=require("node:os");
const {PGlite}=require("@electric-sql/pglite");
const sharp=require("sharp");
const {ReferenceAdmin}=require("../dist/selfies/registry");
const {generateSelfie,reserve}=require("../dist/selfies/generation");
const {accounting,spendingReport}=require("../dist/selfies/accounting");

test("private Vincent command binds revision 3 and returns only the generated attachment",async t=>{
  const {handleSelfie}=require("../dist/selfies/discord");
  const id="1549286701933789214",admins=new Set(["admin"]),key=randomBytes(32);
  const file={attachment:Buffer.from("fixture"),name:"selfie.png"};
  const fake=t.mock.method(require("../dist/selfies/generation"),"generateSelfie",async()=>file);
  let reply,released=false;
  const pool={connect:async()=>({query(){assert.fail();},release(){released=true;}})};
  const i={commandName:"selfie",client:{user:{id}},applicationId:id,user:{id:"admin"},
    guildId:"1543388507756691548",channelId:"1575498734324818000",id:"123456789012345678",
    memberPermissions:{has:()=>true},options:{getString:()=>null},reply:async()=>{},deferReply:async p=>assert.equal(p.flags,64),
    editReply:async p=>{reply=p;}};
  for(const patch of [{channelId:"other"},{user:{id:"other"}},{applicationId:"other"},{memberPermissions:null}])
    await handleSelfie({...i,...patch},pool,key,admins);
  assert.equal(fake.mock.callCount(),0);
  await handleSelfie(i,pool,key,admins);
  assert.deepEqual(fake.mock.calls[0].arguments[3],{bot:id,revision:3,requestId:i.id,
    kind:"explicit",scene:"kitchen",expression:"neutral",perspective:"selfie",details:undefined});
  assert.ok(released);
  assert.deepEqual(reply.files,[file]);
  pool.query=async()=>({rows:[{bot_id:id,created_at:new Date(),reserved_cents:25,reserve_cents:25,status:"complete"}]});
  await handleSelfie({...i,commandName:"selfie-cost"},pool,key,admins);
  assert.match(reply.content,/usage_unavailable/);
  assert.match(reply.content,/\$1.75 · 7 attempts/);
  assert.equal(fake.mock.callCount(),1);
});

test("camera choices preserve scene, expression and appearance",()=>{
  const {photoPrompt}=require("../dist/selfies/generation");
  const {selfieCommand}=require("../dist/selfies/discord");
  const choices=selfieCommand.toJSON().options.find(o=>o.name==="perspective").choices;
  assert.deepEqual(choices.map(c=>c.value),["selfie","mirror","candid","third_person"]);
  const req={scene:"beach",expression:"playful",details:"at sunset"};
  const profile={appearance:"fixture",features:"sample"};
  assert.match(photoPrompt(req,profile),/front-facing phone selfie/);
  for(const [perspective,pattern] of Object.entries({selfie:/arm's length/,mirror:/reflection/,candid:/unposed/,third_person:/external-camera/})){
    const prompt=photoPrompt({...req,perspective},profile);
    assert.match(prompt,pattern);
    assert.match(prompt,/beach.*playful grin.*at sunset.*hairstyle, tattoos.*fixture sample/s);
    if(["candid","third_person"].includes(perspective))assert.doesNotMatch(prompt,/selfie|mirror|phone/i);
  }
});

test("encrypted admin registry, revision isolation, restart and locked generation",async t=>{
  const folder=await mkdtemp(join(tmpdir(),"kin-registry-"));
  let db=new PGlite(folder);
  t.after(async()=>{await db.close(); await rm(folder,{recursive:true,force:true});});
  const migration=await readFile("migrations/selfies.sql","utf8");
  await db.exec(migration);
  await db.exec(await readFile("migrations/selfie-accounting.sql","utf8"));
  const key=randomBytes(32),actor="333333333333333333",bot="111111111111111111",other="222222222222222222";
  const admin=(id=actor,secret=key)=>new ReferenceAdmin(db,secret,id,new Set([actor]),new Set([bot,other]));
  const tile=background=>sharp({create:{width:160,height:160,channels:3,background}})
    .withExif({IFD0:{Artist:"remove me"}}).png().toBuffer();
  const input={operation:"upload",slot:"face",bot,approved:true,image:await tile("red"),expectedRevision:0};
  assert.throws(()=>admin(other));
  await assert.rejects(admin().change({...input,bot:"Vincent"}));
  await assert.rejects(admin().change({...input,bot:actor}));
  await assert.rejects(admin().change({...input,approved:false}));
  await assert.rejects(admin().change({...input,image:Buffer.from("not an image")}));
  await admin().change(input);
  const face=await admin().view(bot,"face",1);
  assert.equal((await sharp(face).metadata()).exif,undefined);
  const sealed=Buffer.from((await db.query("SELECT sealed FROM selfie_private.files")).rows[0].sealed);
  assert.equal(sealed.includes(face),false);
  await assert.rejects(admin().view(other,"face",1));
  await assert.rejects(admin().change({...input,bot:other}));
  await assert.rejects(admin().change({...input,expectedRevision:1}));
  await assert.rejects(admin().change({...input,operation:"replace",image:await tile("yellow")}));
  await assert.rejects(admin().change({...input,operation:"replace",expectedRevision:1}));
  assert.deepEqual(await admin().view(bot,"face",1),face);
  await admin().change({...input,slot:"body",image:await tile("green"),expectedRevision:1});
  await admin().change({...input,slot:"angle",image:await tile("blue"),expectedRevision:2});
  const vincent="1549286701933789214";
  const pilot=new ReferenceAdmin(db,key,actor,new Set([actor]),new Set([vincent]));
  for(const [n,slot] of ["face","body","angle"].entries())
    await pilot.change({...input,bot:vincent,slot,expectedRevision:n,image:await tile(["purple","orange","pink"][n])});
  await admin().change({bot,operation:"describe",appearance:"test",features:"sample",expectedRevision:3});
  await db.close();
  db=new PGlite(folder);
  await db.exec(migration);
  assert.deepEqual(await admin().view(bot,"face",1),face);
  assert.equal((await admin().list(bot)).references.length,3);
  await assert.rejects(admin(actor,randomBytes(32)).view(bot,"face",1));
  const retire={operation:"deactivate",bot,slot:"angle",expectedRevision:4};
  await assert.rejects(admin(actor,randomBytes(32)).change(retire));
  const req={kind:"explicit",bot,revision:4,requestId:actor,scene:"indoors",expression:"neutral"};
  const network=t.mock.method(global,"fetch",async()=>{throw Error("network forbidden");});
  await assert.rejects(reserve(db,req));
  // Only this disposable database is opened for accounting checks.
  await db.exec("UPDATE selfie_private.control SET paused=false,daily_count=5,daily_cents=25,reserve_cents=25");
  await assert.rejects(reserve(db,req)); // no approved revision
  await db.exec("UPDATE selfie_private.identities SET generation_revision=revision");
  await assert.rejects(generateSelfie(db,key,bot,req),/disabled/);
  assert.equal(network.mock.callCount(),0);
  await reserve(db,req);
  await assert.rejects(reserve(db,{...req,requestId:other}));
  await db.exec("UPDATE selfie_private.requests SET status='complete',created_at=now()-interval '2 hours'");
  await assert.rejects(reserve(db,{...req,requestId:other})); // budget
  await db.exec("UPDATE selfie_private.control SET daily_cents=100");
  await assert.rejects(reserve(db,req)); // duplicate
  await db.exec("UPDATE selfie_private.requests SET created_at=now()-interval '2 days',reserved_cents=176");
  await assert.rejects(reserve(db,{...req,requestId:other})); // lifetime budget survives daily reset
  await db.exec("UPDATE selfie_private.requests SET reserved_cents=175");
  await reserve(db,{...req,requestId:other}); // exactly $2
  await admin().change(retire);
  await assert.rejects(admin().view(bot,"angle",3));
  await assert.rejects(reserve(db,{...req,requestId:other,revision:5}));
  await admin().change({...input,operation:"replace",image:await tile("yellow"),expectedRevision:5});
  await assert.rejects(admin().view(bot,"face",1));
  assert.notDeepEqual(await admin().view(bot,"face",6),face);
  assert.equal((await admin().list(bot)).references.length,4);
  assert.equal((await admin().list(other)).revision,0);
  const old=process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY="mock";
  try {
    await db.exec("DELETE FROM selfie_private.requests");
    const request={...req,bot:vincent,revision:3};
    network.mock.mockImplementation(async()=>({status:403,ok:false}));
    await assert.rejects(generateSelfie(db,key,vincent,request),/access denied/);
    assert.equal((await db.query("SELECT reserved_cents FROM selfie_private.requests")).rows[0].reserved_cents,25);
    await db.exec("UPDATE selfie_private.requests SET created_at=now()-interval '2 days'");
    network.mock.mockImplementation(async(_,options)=>{
      assert.equal(options.body.getAll("image[]").length,3);
      return {ok:true,json:async()=>({data:[{b64_json:"iVBORw0KGgo="}],
        usage:{input_tokens_details:{text_tokens:100,image_tokens:4000},output_tokens:824}})};
    });
    assert.equal((await generateSelfie(db,key,vincent,{...request,requestId:other})).name,"selfie.png");
    const report=await spendingReport(db);
    assert.match(report,/Vincent: \$0.057220/);
    assert.match(report,/\$1.50 · 6 attempts/);
    assert.match(report,/failed .*usage_unavailable/);
    assert.equal(accounting({output_tokens:824}).micros,null);
    assert.equal(accounting({input_tokens_details:{text_tokens:100,image_tokens:4000},
      output_tokens_details:{image_tokens:824,text_tokens:0}}).micros,57220);
  } finally {
    if(old===undefined)delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY=old;
  }
});
