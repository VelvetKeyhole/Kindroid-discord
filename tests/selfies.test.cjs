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

test("picker authorizes only confirmed complete revisions atomically",async t=>{
  const db=new PGlite();
  t.after(()=>db.close());
  await db.exec(await readFile("migrations/selfies.sql","utf8"));
  await db.exec(await readFile("migrations/selfie-community.sql","utf8"));
  const bots=new Set(require("../dist/activities/manager").activityProfiles().map(p=>p.bot));
  const roster=await require("../tools/reference-picker.cjs").roster(bots);
  const actor="333333333333333333",key=randomBytes(32);
  const admin=new ReferenceAdmin(db,key,actor,new Set([actor]),bots);
  const vin="1549286701933789214",dante="1565179790552604762",adrian="1549569676244287598",excluded="1549465035066048722";
  assert.equal(roster.length,18);
  assert.equal((await admin.generationStatus()).length,18);
  assert.ok(roster.some(r=>r.id===adrian)&&!roster.some(r=>r.id===excluded));
  let n=0;
  const save=async(bot,slot,expectedRevision,operation="upload")=>admin.change({
    bot,slot,expectedRevision,operation,approved:true,
    image:await sharp({create:{width:160,height:160,channels:3,background:{r:++n*15,g:20,b:30}}}).png().toBuffer()
  });
  const status=async id=>(await admin.generationStatus(id))[0];
  for(const id of [vin,adrian,dante]){
    await save(id,"face",0);
    await assert.rejects(admin.approveGeneration([{id,revision:1}]),/incomplete/);
    await save(id,"body",1);
    assert.ok((await status(id)).complete);
    await save(id,"angle",2);
    assert.equal((await status(id)).authorized,false);
  }
  await assert.rejects(admin.approveGeneration([{id:excluded,revision:3}]),/Unknown bot/);
  await admin.approveGeneration([{id:vin,revision:3}]);
  const pending=(await admin.generationStatus()).filter(x=>x.complete&&!x.authorized);
  assert.equal(pending.length,2);
  await save(dante,"face",3,"replace");
  await assert.rejects(admin.approveGeneration(pending),/changed/);
  assert.equal((await status(adrian)).authorized,false);
  await admin.approveGeneration([await status(adrian),await status(dante)]);
  for(const id of [vin,adrian,dante])assert.equal((await status(id)).authorized,true);
  await save(dante,"body",4,"replace");
  assert.equal((await status(dante)).authorized,false);
  assert.equal((await status(vin)).authorized,true);
  assert.equal((await db.query("SELECT * FROM selfie_private.requests")).rows.length,0);
});

test("private Vincent command binds revision 3 and returns only the generated attachment",async t=>{
  const {handleSelfie}=require("../dist/selfies/discord");
  const id="1549286701933789214",admins=new Set(["admin"]),key=randomBytes(32);
  const file={attachment:Buffer.from("fixture"),name:"selfie.png"};
  const fake=t.mock.method(require("../dist/selfies/generation"),"generateSelfie",async()=>file);
  let reply,released=false;
  const pool={connect:async()=>({query:async()=>({rows:[{revision:3}]}),release(){released=true;}})};
  const i={commandName:"selfie",client:{user:{id}},applicationId:id,user:{id:"admin"},
    guildId:"1543388507756691548",channelId:"1575498734324818000",id:"123456789012345678",
    appPermissions:{has:()=>true},memberPermissions:{has:()=>true},options:{getString:()=>null},reply:async()=>{},deferReply:async p=>assert.equal(p.flags,64),
    editReply:async p=>{reply=p;}};
  for(const patch of [{channelId:"other"},{user:{id:"other",bot:true}},{applicationId:"other"},{commandName:"selfie-cost",memberPermissions:null}])
    await handleSelfie({...i,...patch},pool,key,admins);
  assert.equal(fake.mock.callCount(),0);
  await handleSelfie(i,pool,key,admins);
  assert.deepEqual(fake.mock.calls[0].arguments[3],{bot:id,companions:[],admin:true,requester:i.user.id,revision:3,requestId:i.id,
    kind:"explicit",perspective:"selfie",details:undefined});
  assert.ok(released);
  assert.deepEqual(reply.files,[file]);
  pool.query=async()=>({rows:[{bot_id:id,created_at:new Date(),reserved_cents:25,reserve_cents:25,lifetime_cents:200,status:"complete"}]});
  await handleSelfie({...i,commandName:"selfie-cost"},pool,key,admins);
  assert.match(reply.content,/usage_unavailable/);
  assert.match(reply.content,/\$1.75 · 7 attempts/);
  assert.equal(fake.mock.callCount(),1);
  const {selfieRoster}=require("../dist/selfies/roster");
  assert.equal(selfieRoster.size,18);
  assert.equal(selfieRoster.has("1549465035066048722"),false);
  const adrian="1549569676244287598";
  const sips={...i,client:{user:{id:adrian}},applicationId:adrian};
  await handleSelfie(sips,pool,key,admins);
  assert.equal(fake.mock.callCount(),1);
  await handleSelfie({...sips,channelId:"1543547520444272690"},pool,key,admins);
  assert.equal(fake.mock.calls[1].arguments[3].bot,adrian);
  const deliveries=[],posts=[];
  pool.query=async(sql,params)=>deliveries.push(params[1]);
  const channel={id:i.channelId,isSendable:()=>true,send:async p=>{posts.push(p);return {createdAt:new Date()};}};
  const run=patch=>handleSelfie({...i,channel,...patch},pool,key,admins);
  const options=values=>({getString:name=>values[name]??null});
  await run({options:options({visibility:"public"})});
  assert.equal(posts.length,1);
  assert.deepEqual(deliveries,[]);
  const user={id:"777777777777777777",displayName:"admin"};
  await run({user,options:options({visibility:"private"})});
  assert.match(reply.content,/public/);
  await run({user,appPermissions:{has:p=>p!=="AttachFiles"}});
  assert.match(reply.content,/Attach Files/);
  assert.equal(fake.mock.callCount(),3);
  for(const other of [null,"me",adrian]) await run({user,options:options({with:other,details:"private prompt"})});
  assert.equal(posts.length,4);
  for(const post of posts)assert.deepEqual(post,{files:[file],nonce:i.id,enforceNonce:true,allowedMentions:{parse:[]}});
  assert.equal(fake.mock.calls[4].arguments[3].companions[0].bot,user.id);
  assert.deepEqual(deliveries,[true,true,true]);
  await run({user,channel:{...channel,send:async()=>{throw Error("failed");}}});
  assert.match(reply.content,/Public delivery failed/);
  assert.equal(reply.files,undefined);
  await run({user,editReply:async()=>{throw Error("receipt failed");}});
  assert.deepEqual(deliveries,[true,true,true,false,true]);
  const before=fake.mock.callCount();
  for(const selection of [{with:id},{with:"me",with3:"me"},{with2:adrian,with3:adrian}]){
    await run({user,options:options(selection)});
    assert.match(reply.content,/only once/);
  }
  assert.equal(fake.mock.callCount(),before);
  await run({user,options:options({with:adrian,with2:"me",with3:"1566677727313006654"})});
  assert.deepEqual(fake.mock.calls.at(-1).arguments[3].companions.map(p=>p.bot),[adrian,user.id,"1566677727313006654"]);
  assert.equal(deliveries.at(-1),true);
  const profile={user,inCachedGuild:()=>false,options:options({profile:"register"})};
  const beforeProfile=fake.mock.callCount();
  let confirmed=false;
  pool.query=async()=>({rows:[{registered:false,published:false,community:false}]});
  await run({...profile,editReply:async p=>{
    if(!p.components.length)return;
    assert.match(p.content,/private.*publicly.*mistakes.*rejected.*Withdraw/);
    return {awaitMessageComponent:async opts=>{
      assert.equal(opts.filter({user:i.user,customId:i.id}),false);
      assert.ok(opts.filter({user,customId:i.id}));
      return {deferUpdate:async()=>{confirmed=true;}};
    }};
  }});
  assert.ok(confirmed);
  const review={...profile,commandName:"selfie-profile",options:options({action:"register"})};
  pool.query=async()=>({rows:[{registered:true,published:true,community:true,unified:true,complete:true,approved:true}]});
  await run(review);
  assert.match(reply.content,/Face and Body approved/);
  assert.equal(reply.components,undefined);
  pool.query=async()=>({rows:[{registered:true,published:true,community:false}]});
  await run({...review,editReply:async p=>{
    if(!p.components.length)return;
    assert.match(p.content,/Existing permissions[\s\S]*other registered members.*official Villa partner/);
    assert.equal(p.components[0].components[0].data.label,"Accept Speakeasy photo agreement");
    return {awaitMessageComponent:async()=>({deferUpdate:async()=>{}})};
  }});
  await run({...profile,options:options({profile:"withdraw"})});
  assert.equal(fake.mock.callCount(),beforeProfile);
  const cmd={commandName:"selfie-grant",options:{getUser:()=>user,getMember:()=>user,getInteger:()=>null}};
  let writes=0;
  pool.connect=async()=>({release(){},query:async(sql,args)=>{
    if(sql.includes("INSERT INTO selfie_private.grants")){writes++;assert.equal(args[3],1);}
    return {rows:[{remaining:2}]};
  }});
  await run({...cmd,user});assert.equal(writes,0);
  await run(cmd);assert.equal(writes,1);assert.match(reply.content,/2 remaining/);
});

test("seven optional fields and exactly the other seventeen named Kins",()=>{
  const {photoPrompt}=require("../dist/selfies/generation");
  const {selfieCommand}=require("../dist/selfies/discord");
  const {selfieRoster}=require("../dist/selfies/roster");
  for(const bot of selfieRoster.keys()){
    const opts=selfieCommand(bot).toJSON().options;
    assert.deepEqual(opts.map(o=>o.name),["perspective","details","with","with2","with3","visibility","profile"]);
    for(const option of opts.slice(2,5)) assert.ok(option.autocomplete&&!option.choices);
    const {choices}=require("../dist/selfies/discord");
    assert.deepEqual(new Map(choices(bot,"",[],[]).map(c=>[c.value,c.name])),
      new Map([...selfieRoster].filter(([id])=>id!==bot).map(([id,k])=>[id,k.name])).set("me","Me"));
  }
  const options=selfieCommand("1549286701933789214").toJSON().options;
  assert.ok(options.every(o=>o.type===3 && !o.required));
  assert.equal(options[1].choices,undefined);
  const choices=options[0].choices;
  assert.deepEqual(choices.map(c=>c.value),["selfie","mirror","candid","third_person"]);
  const req={details:"On a rainy rooftop, laughing.\nBlue jacket — city lights."};
  const profile={appearance:"fixture",features:"sample"};
  const fallback=photoPrompt({},profile);
  assert.match(fallback,/front-facing phone selfie/);
  assert.doesNotMatch(fallback,/kitchen|indoors|calm expression/i);
  for(const [perspective,pattern] of Object.entries({selfie:/arm's length/,mirror:/reflection/,candid:/unposed/,third_person:/external-camera/})){
    const prompt=photoPrompt({...req,perspective},profile);
    assert.match(prompt,pattern);
    assert.match(prompt,/hairstyle, tattoos.*fixture.*sample/s);
    assert.ok(prompt.endsWith(req.details));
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
  await db.exec(await readFile("migrations/selfie-companion.sql","utf8"));
  await db.exec(await readFile("migrations/selfie-groups.sql","utf8"));
  await db.exec(await readFile("migrations/selfie-public.sql","utf8"));
  await db.exec(await readFile("migrations/selfie-community.sql","utf8"));
  await db.exec("CREATE UNIQUE INDEX selfie_member_day ON selfie_private.requests(allowance_user)");
  await db.exec(await readFile("migrations/selfie-credits.sql","utf8"));
  await db.exec(await readFile("migrations/selfie-initiated.sql","utf8"));
  await db.exec(await readFile("migrations/selfie-islanders.sql","utf8"));
  await db.exec(await readFile("migrations/selfie-gallery.sql","utf8"));
  await db.exec(await readFile("migrations/selfie-couples.sql","utf8"));
  await db.exec(await readFile("migrations/selfie-usage-reset.sql","utf8"));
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
  const req={requester:actor,admin:true,kind:"explicit",bot,revision:4,requestId:actor};
  const network=t.mock.method(global,"fetch",async()=>{throw Error("network forbidden");});
  await assert.rejects(reserve(db,req));
  // Only this disposable database is opened for accounting checks.
  await db.exec("UPDATE selfie_private.control SET paused=false,daily_count=5,daily_cents=25,reserve_cents=25");
  await assert.rejects(reserve(db,req),/not approved/);
  await db.exec("UPDATE selfie_private.identities SET generation_revision=revision");
  await assert.rejects(generateSelfie(db,key,bot,req),/disabled/);
  assert.equal(network.mock.callCount(),0);
  await reserve(db,req);
  await assert.rejects(reserve(db,{...req,requestId:other}),/pending/);
  await db.exec("UPDATE selfie_private.requests SET status='complete'");
  await assert.rejects(reserve(db,req),/already processed/);
  await reserve(db,{...req,requestId:other}); // immediately, despite legacy daily and cooldown values
  await db.query("DELETE FROM selfie_private.requests WHERE request_id=$1",[other]);
  await db.exec("UPDATE selfie_private.requests SET created_at=now()-interval '2 days',reserved_cents=176");
  await assert.rejects(reserve(db,{...req,requestId:other}),/lifetime budget/);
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
    const adrian="1549569676244287598";
    const empty={...request,bot:adrian,revision:0};
    await assert.rejects(generateSelfie(db,key,adrian,empty),/Adrian: Face, Body/);
    const second=new ReferenceAdmin(db,key,actor,new Set([actor]),new Set([adrian]));
    await second.change({...input,bot:adrian,image:await tile("cyan")});
    await assert.rejects(generateSelfie(db,key,adrian,{...empty,revision:1}),/Adrian: Body/);
    await assert.rejects(generateSelfie(db,key,adrian,request));
    const pair={...request,requestId:"555555555555555555",companions:[{bot:adrian,revision:3}]};
    await assert.rejects(generateSelfie(db,key,vincent,pair),/Adrian: Body/);
    for(const [index,slot] of ["body","angle"].entries())
      await second.change({...input,bot:adrian,slot,expectedRevision:index+1,image:await tile(["lime","brown"][index])});
    await assert.rejects(generateSelfie(db,key,vincent,pair),/Adrian.*not approved/);
    await assert.rejects(generateSelfie(db,key,vincent,{...pair,companions:[{bot:vincent,revision:3}]}));
    await db.query("UPDATE selfie_private.identities SET generation_revision=revision WHERE bot_id=$1",[adrian]);
    assert.equal(network.mock.callCount(),0);
    assert.equal((await db.query("SELECT * FROM selfie_private.requests")).rows.length,0);
    await db.query("UPDATE selfie_private.identities SET generation_revision=NULL WHERE bot_id=$1",[vincent]);
    await assert.rejects(generateSelfie(db,key,vincent,request),/Revision 3 is not approved for transfer to OpenAI/);
    assert.equal(network.mock.callCount(),0);
    assert.equal((await db.query("SELECT * FROM selfie_private.requests")).rows.length,0);
    await db.query("UPDATE selfie_private.identities SET generation_revision=revision WHERE bot_id=$1",[vincent]);
    network.mock.mockImplementation(async()=>({status:403,ok:false,json:async()=>({error:{message:"private"}})}));
    await assert.rejects(generateSelfie(db,key,vincent,request),/^Error: HTTP 403\. OpenAI image access denied\. Check project and model access\.$/);
    assert.equal((await db.query("SELECT reserved_cents FROM selfie_private.requests")).rows[0].reserved_cents,25);
    // A failed attempt stays reserved but does not block a fresh request.
    const reopened=new ReferenceAdmin(db,key,actor,new Set([actor]),new Set([vincent]));
    network.mock.mockImplementation(async(_,options)=>{
      assert.equal(options.body.getAll("image[]").length,3);
      for(const [n,slot] of ["face","body","angle"].entries()){
        const uploaded=options.body.getAll("image[]")[n];
        assert.deepEqual(Buffer.from(await uploaded.arrayBuffer()),await reopened.view(vincent,slot,n+1));
      }
      return {ok:true,json:async()=>({data:[{b64_json:"iVBORw0KGgo="}],
        usage:{input_tokens_details:{text_tokens:100,image_tokens:4000},output_tokens:824}})};
    });
    assert.equal((await generateSelfie(db,key,vincent,{...request,requestId:other})).name,"selfie.png");
    const report=await spendingReport(db);
    assert.match(report,/Vincent: \$0.057220/);
    assert.match(report,/\$1.50 · 6 attempts/);
    assert.match(report,/failed .*usage_unavailable/);
    network.mock.mockImplementation(async(_,options)=>{
      const images=options.body.getAll("image[]");
      assert.equal(images.length,6);
      assert.equal(options.body.get("n"),"1");
      assert.match(options.body.get("prompt"),/1–3 only .*Vincent.*4–6 only .*Adrian/s);
      for(const [i,slot] of ["face","body","angle"].entries()){
        assert.deepEqual(Buffer.from(await images[i].arrayBuffer()),await reopened.view(vincent,slot,i+1));
        assert.deepEqual(Buffer.from(await images[3+i].arrayBuffer()),await second.view(adrian,slot,i+1));
      }
      await assert.rejects(reserve(db,{...empty,revision:3}),/pending/);
      return {ok:true,json:async()=>({data:[{b64_json:"iVBORw0KGgo="}]})};
    });
    await generateSelfie(db,key,vincent,pair);
    assert.match(await spendingReport(db),/\$1.25 · 5 attempts/);
    const carl="1566677727313006654",niko="1554503966916739112";
    const groupAdmin=new ReferenceAdmin(db,key,actor,new Set([actor]),new Set([carl,niko]));
    const trio={...pair,requestId:"666666666666666661",companions:[...pair.companions,{bot:carl,revision:3}]};
    const quartet={...trio,requestId:"666666666666666662",companions:[...trio.companions,{bot:niko,revision:3}]};
    await assert.rejects(generateSelfie(db,key,vincent,trio),/Carl: Face, Body/);
    for(const [j,id] of [carl,niko].entries()){
      for(const [n,slot] of ["face","body","angle"].entries())
        await groupAdmin.change({...input,bot:id,slot,expectedRevision:n,image:await tile({r:55+j*110,g:80+n*60,b:151})});
      await assert.rejects(generateSelfie(db,key,vincent,j?quartet:trio),/not approved/);
      await groupAdmin.approveGeneration([{id,revision:3}]);
    }
    await assert.rejects(generateSelfie(db,key,vincent,{...quartet,companions:[...quartet.companions,pair.companions[0]]}),/four/);
    for(const group of [trio,quartet]){
      network.mock.mockImplementation(async(_,options)=>{
        const images=options.body.getAll("image[]");
        assert.equal(images.length,3*(1+group.companions.length));
        assert.match(options.body.get("prompt"),/7–9 only .*Carl/);
        if(group===quartet)assert.match(options.body.get("prompt"),/10–12 only .*Niko/);
        const last=group.companions.at(-1).bot;
        assert.deepEqual(Buffer.from(await images.at(-1).arrayBuffer()),await groupAdmin.view(last,"angle",3));
        await assert.rejects(reserve(db,{...request,bot:last}),/pending/);
        return {ok:true,json:async()=>({data:[{b64_json:"iVBORw0KGgo="}]})};
      });
      await generateSelfie(db,key,vincent,group);
    }
    assert.match(await spendingReport(db),/\$0.75 · 3 attempts/);
    const {memberProfile,finishDelivery}=require("../dist/selfies/members");
    const user={id:"777777777777777777",bot:false,displayName:"Test"};
    const photo={...request,admin:false,requester:user.id,requestId:"888888888888888888",companions:[{bot:user.id,revision:2}]};
    await assert.rejects(reserve(db,photo),/not enabled/);
    await db.exec("UPDATE selfie_private.control SET community_enabled=true");
    await assert.rejects(reserve(db,photo),/Register or review/);
    await db.query("INSERT INTO selfie_private.public_output_consent(user_id) VALUES ($1)",[user.id]);
    await assert.rejects(reserve(db,photo),/opt in/);
    await memberProfile(db,user,"Changed","register");
    assert.deepEqual((await db.query("SELECT member_name FROM selfie_private.identities WHERE member_name IS NOT NULL")).rows,[{member_name:"Changed"}]);
    const manager=new ReferenceAdmin(db,key,actor,new Set([actor]),new Set(),new Set([user.id]));
    await assert.rejects(reserve(db,photo),/upload/);
    for(const [n,slot] of ["face","body"].entries())
      await manager.change({...input,bot:user.id,slot,expectedRevision:n,image:await tile(["#385792","#878211"][n])});
    await assert.rejects(reserve(db,photo),/approve/);
    const entries=[{id:user.id,revision:2}];
    await manager.approveGeneration(entries);
    await manager.revokeGeneration(user.id,2);
    await assert.rejects(reserve(db,photo),/approve/);
    await manager.approveGeneration(entries);
    await db.exec("DELETE FROM selfie_private.public_output_consent");
    await assert.rejects(reserve(db,photo),/Register or review/);
    await memberProfile(db,user,"Changed","extend");
    assert.equal((await manager.generationStatus(user.id))[0].authorized,true);
    network.mock.mockImplementation(async()=>({ok:false,status:429,json:async()=>({})}));
    await assert.rejects(generateSelfie(db,key,vincent,photo),/429/);
    photo.requestId="888888888888888889";
    photo.companions.push(...trio.companions);
    network.mock.mockImplementation(async(_,options)=>{
      const files=options.body.getAll("image[]");
      assert.equal(files.length,11);
      assert.match(options.body.get("prompt"),/4–5 only .*requesting member.*6–8 only .*Adrian.*9–11 only .*Carl/s);
      assert.deepEqual(Buffer.from(await files[3].arrayBuffer()),await manager.view(user.id,"face",1));
      return {ok:true,json:async()=>({data:[{b64_json:"iVBORw0KGgo="}]})};
    });
    await generateSelfie(db,key,vincent,photo);
    const next={...photo,bot:adrian,companions:undefined,requestId:"888888888888888890"};
    await assert.rejects(reserve(db,next),/still pending/);
    await finishDelivery(db,photo.requestId,true);
    await assert.rejects(reserve(db,next),/midnight/);
    const {allowance,grant,communityMembers}=require("../dist/selfies/members");
    const {choices}=require("../dist/selfies/discord");
    assert.equal(Number((await grant(db,"one",actor,user.id,2)).remaining),2);
    assert.equal((await grant(db,"one",actor,user.id,2)).added,false);
    await db.exec("UPDATE selfie_private.control SET lifetime_cents=4500");
    await reserve(db,next);
    await assert.rejects(reserve(db,{...photo,requestId:"888888888888888891"}),/still pending/);
    await db.query("UPDATE selfie_private.requests SET status='complete' WHERE request_id=$1",[next.requestId]);
    await finishDelivery(db,next.requestId,false);
    assert.equal(Number((await allowance(db,user.id)).remaining),2);
    const guest={...user,id:"777777777777777778"};
    await memberProfile(db,guest,"Alice","register");
    const guestAdmin=new ReferenceAdmin(db,key,actor,new Set([actor]),new Set(),new Set([guest.id]));
    for(const [n,slot] of ["face","body"].entries())
      await guestAdmin.change({...input,bot:guest.id,slot,expectedRevision:n,image:await tile(["#232323","#abcdef"][n])});
    const mixed={...photo,requestId:"888888888888888892",companions:[photo.companions[0],{bot:guest.id,revision:2},pair.companions[0]]};
    await assert.rejects(reserve(db,mixed),/unavailable/);
    await guestAdmin.approveGeneration([{id:guest.id,revision:2}]);
    await db.query("UPDATE selfie_private.identities SET community_consent_at=NULL,social_consent_at=NULL,speakeasy_consent_at=NULL WHERE bot_id=$1",[guest.id]);
    await assert.rejects(reserve(db,mixed),/unavailable/);
    const {profileConsent}=require("../dist/selfies/members");
    assert.equal((await profileConsent(db,guest.id)).community,false);
    await memberProfile(db,guest,"Alice","extend");
    assert.deepEqual(await profileConsent(db,guest.id),{registered:true,community:true,published:true,social:true,unified:true,complete:true,approved:true});
    assert.equal((await guestAdmin.generationStatus(guest.id))[0].authorized,true);
    const matches=choices(vincent,"alice",await communityMembers(db,user.id,false),[]);
    assert.equal(matches[0].value,"member:"+guest.id);
    assert.equal(choices(vincent,"alice",await communityMembers(db,user.id,false),[matches[0].value]).length,0);
    await assert.rejects(reserve(db,{...mixed,companions:[mixed.companions[1],mixed.companions[1]]}),/different/);
    network.mock.mockImplementation(async()=>({ok:false,status:429,json:async()=>({})}));
    await assert.rejects(generateSelfie(db,key,vincent,mixed),/429/);
    assert.equal(Number((await allowance(db,user.id)).remaining),2);
    mixed.requestId="888888888888888893";
    network.mock.mockImplementation(async(_,opts)=>{
      const files=opts.body.getAll("image[]");
      assert.equal(files.length,10);
      assert.deepEqual(Buffer.from(await files[5].arrayBuffer()),await guestAdmin.view(guest.id,"face",1));
      return {ok:true,json:async()=>({data:[{b64_json:"iVBORw0KGgo="}]})};
    });
    await generateSelfie(db,key,vincent,mixed);
    await finishDelivery(db,mixed.requestId,true);
    assert.equal(Number((await allowance(db,user.id)).remaining),1);
    assert.equal(Number((await allowance(db,guest.id)).remaining),1);
    await memberProfile(db,guest,"Alice","withdraw");
    await assert.rejects(memberProfile(db,guest,"Alice","extend"));
    assert.equal((await communityMembers(db,user.id,false)).length,0);
    await assert.rejects(reserve(db,mixed),/unavailable/);
    await db.exec("UPDATE selfie_private.grants SET grant_day=grant_day-1");
    await assert.rejects(reserve(db,photo),/midnight/);
    next.requestId="888888888888888894";
    await db.exec(`UPDATE selfie_private.requests SET delivered_at=
      (date_trunc('day',now() AT TIME ZONE 'America/Chicago') - interval '1 second') AT TIME ZONE 'America/Chicago'
      WHERE delivered_at IS NOT NULL`);
    await reserve(db,next);
    await finishDelivery(db,next.requestId,false);
    const {kinSlot}=require("../dist/selfies/generation");
    const beforeSocial=await allowance(db,user.id);
    const social={...photo,kind:"social",details:"Making pasta together",direction:"Green apron\nCourtyard\nOver the shoulder",requestId:"888888888888888895",companions:[photo.companions[0]]};
    const solo={...social,kind:"solo",details:"Tasting pasta alone",direction:"Red silk shirt\nHarbor\nFull-length portrait",companions:[],requester:vincent,requestId:"888888888888888896"};
    assert.ok((await profileConsent(db,user.id)).social);
    await assert.rejects(reserve(db,{...social,requester:guest.id}));
    await assert.rejects(reserve(db,{...solo,companions:social.companions}));
    network.mock.mockImplementation(async(_,opts)=>{
      const files=opts.body.getAll("image[]");
      const prompt=opts.body.get("prompt");
      assert.ok(prompt.includes(files.length===5?social.direction:solo.direction));
      assert.doesNotMatch(prompt,/arm's length|front-facing phone/);
      if(files.length===5) assert.deepEqual(Buffer.from(await files[3].arrayBuffer()),await manager.view(user.id,"face",1));
      else {assert.equal(files.length,3);assert.match(opts.body.get("prompt"),/exactly one person/);}
      return {ok:true,json:async()=>({data:[{b64_json:"iVBORw0KGgo="}]})};
    });
    await generateSelfie(db,key,vincent,social);
    assert.equal(await kinSlot(db,vincent,"social"),false);
    await finishDelivery(db,social.requestId,false);
    assert.equal(await kinSlot(db,vincent,"social"),true);
    social.requestId="888888888888888897";
    await generateSelfie(db,key,vincent,social);
    await finishDelivery(db,social.requestId,true);
    await assert.rejects(reserve(db,social),/unavailable/);
    assert.ok(await kinSlot(db,vincent,"solo"));
    await db.exec("UPDATE selfie_private.control SET kin_daily_cap=2");
    await generateSelfie(db,key,vincent,solo);
    assert.ok(await kinSlot(db,carl,"solo"));
    await finishDelivery(db,solo.requestId,true);
    assert.ok(await kinSlot(db,vincent,"solo"));
    assert.ok(await kinSlot(db,vincent,"social"));
    assert.ok(await kinSlot(db,carl,"solo"));
    const {setEliminated}=require("../dist/selfies/gallery");
    const galleryChannel="1584359284563775530";
    const secondSocial={...social,details:"Sharing tiramisu",galleryChannel,requestId:"888888888888888898"};
    await assert.rejects(reserve(db,secondSocial),/opt in/);
    await db.query("UPDATE selfie_private.identities SET gallery_consent_channel=$1 WHERE bot_id=$2",[galleryChannel,user.id]);
    for(const extra of [secondSocial,{...solo,details:"Sipping espresso",requestId:"888888888888888899"}]){
      assert.ok(await kinSlot(db,vincent,extra.kind));
      await generateSelfie(db,key,vincent,extra);
      await finishDelivery(db,extra.requestId,true);
      assert.equal(await kinSlot(db,vincent,extra.kind),extra.kind==="social");
    }
    await setEliminated(db,vincent,actor,true);
    assert.equal(await kinSlot(db,vincent,"solo"),false);
    assert.equal(await kinSlot(db,vincent,"social"),false);
    const third={...solo,details:"Baking bread",requestId:"888888888888888900"};
    await assert.rejects(reserve(db,third),/unavailable/);
    await db.close();
    db=new PGlite(folder);
    assert.equal(await kinSlot(db,vincent,"solo"),false);
    assert.equal(await kinSlot(db,vincent,"social"),false);
    assert.equal((await db.query("SELECT bot_id FROM selfie_private.eliminated_islanders")).rows[0].bot_id,vincent);
    await db.exec("UPDATE selfie_private.control SET lifetime_cents=(SELECT sum(reserved_cents) FROM selfie_private.requests)");
    assert.equal(await kinSlot(db,carl,"solo"),false);
    assert.equal(await kinSlot(db,carl,"couple"),false);
    await db.exec("UPDATE selfie_private.control SET lifetime_cents=4500");
    assert.deepEqual(await allowance(db,user.id),beforeSocial);
    const reset="INSERT INTO selfie_private.kin_usage_resets(chicago_day) VALUES ((now() AT TIME ZONE 'America/Chicago')::date) ON CONFLICT DO NOTHING";
    const ledger=async()=> (await db.query("SELECT sum(reserved_cents),count(delivered_at) FROM selfie_private.requests")).rows;
    const totals=await ledger();
    await db.exec(reset);
    await db.close();
    db=new PGlite(folder);
    assert.deepEqual(await ledger(),totals);
    assert.ok(await kinSlot(db,vincent,"solo"));
    assert.equal(await kinSlot(db,vincent,"social"),false);
    await setEliminated(db,vincent,actor,false);
    for(const requestId of ["888888888888888901","888888888888888902"]){
      await generateSelfie(db,key,vincent,{...solo,requestId,details:"Coffee "+requestId});
      await finishDelivery(db,requestId,true);
    }
    await db.exec(reset);
    assert.equal(await kinSlot(db,vincent,"solo"),false);
    assert.ok(await kinSlot(db,vincent,"social"));
    await setEliminated(db,vincent,actor,true);
    await db.exec("UPDATE selfie_private.requests SET delivered_at=delivered_at-interval '1 day' WHERE kin_photo IS NOT NULL");
    assert.equal(await kinSlot(db,vincent,"social"),false);
    await assert.rejects(reserve(db,{...social,details:"Fresh scene"}),/unavailable/);
    assert.ok(await kinSlot(db,vincent,"solo"));
    await setEliminated(db,vincent,actor,false);
    assert.ok(await kinSlot(db,vincent,"social"));
    await assert.rejects(reserve(db,solo),/unavailable/);
    const coupleAdmin=new ReferenceAdmin(db,key,actor,new Set([actor]),new Set(),new Set([user.id]));
    const {currentPair}=require("../dist/selfies/gallery");
    const managerPairs=new ReferenceAdmin(db,key,actor,new Set([actor]),new Set([vincent,carl,adrian]),new Set([user.id]));
    const snapshot=()=>managerPairs.villaPairings();
    const assign=async id=>managerPairs.assignPartner(vincent,id,(await snapshot()).version);
    const original=await snapshot();
    assert.ok(original.allowed.includes(user.id));
    assert.ok(original.active.includes(carl));
    await assert.rejects(assign(vincent));
    await assert.rejects(assign("777777777777777779"));
    await assign(carl);
    await assert.rejects(managerPairs.assignPartner(vincent,null,original.version),/changed/);
    await assign(null);
    assert.deepEqual((await snapshot()).pairs,[]);
    const paired=()=>currentPair(db,vincent);
    assert.equal(await paired(),undefined);
    await assign(carl);
    assert.equal((await currentPair(db,carl)).partner,vincent);
    await setEliminated(db,carl,actor,true);
    assert.equal(await paired(),undefined);
    await assert.rejects(assign(carl));
    await setEliminated(db,carl,actor,false);
    assert.equal(await paired(),undefined);
    assert.ok((await snapshot()).active.includes(carl));
    await assign(user.id);
    const couple={...solo,kind:"couple",companions:social.companions,direction:social.direction};
    await db.query("UPDATE selfie_private.identities SET speakeasy_consent_at=NULL WHERE bot_id=$1",[user.id]);
    assert.equal(await paired(),undefined);
    await memberProfile(db,user,"Changed","extend");
    assert.equal((await paired()).partner,user.id);
    await db.query("UPDATE selfie_private.refs SET retired_at=now() WHERE bot_id=$1 AND slot='body'",[user.id]);
    assert.equal(await paired(),undefined);
    await db.query("UPDATE selfie_private.refs SET retired_at=NULL WHERE bot_id=$1 AND slot='body'",[user.id]);
    await coupleAdmin.revokeGeneration(user.id,2);
    assert.equal(await paired(),undefined);
    await coupleAdmin.approveGeneration(entries);
    await assign(carl);
    await assert.rejects(reserve(db,couple));
    await assign(user.id);
    network.mock.mockImplementation(async(_,opts)=>{
      assert.equal(opts.body.getAll("image[]").length,5);
      return {ok:true,json:async()=>({data:[{b64_json:"iVBORw0KGgo="}]})};
    });
    const beforeCouple=await allowance(db,user.id);
    const atLimit={...couple,requestId:"888888888888888920",details:"At the shore"};
    await db.exec("UPDATE selfie_private.control SET lifetime_cents=(SELECT sum(reserved_cents) FROM selfie_private.requests)");
    await assert.rejects(reserve(db,atLimit),/unavailable/);
    await db.exec("UPDATE selfie_private.control SET lifetime_cents=4500");
    network.mock.mockImplementationOnce(async()=>{
      await assign(carl);
      return {ok:true,json:async()=>({data:[{b64_json:"iVBORw0KGgo="}]})};
    });
    await assert.rejects(generateSelfie(db,key,vincent,atLimit),/final approval/);
    await assign(user.id);
    assert.ok(await kinSlot(db,vincent,"couple"));
    const held=await db.query("SELECT reserved_cents,delivery_pending,delivered_at FROM selfie_private.requests WHERE request_id=$1",[atLimit.requestId]);
    assert.deepEqual(held.rows,[{reserved_cents:25,delivery_pending:false,delivered_at:null}]);
    for(let i=0;i<2;i++){
      const requestId="88888888888888891"+i;
      assert.ok(await kinSlot(db,vincent,"couple"));
      await generateSelfie(db,key,vincent,{...couple,requestId,details:"Couple at the pool "+i});
      assert.equal(await kinSlot(db,vincent,"couple"),false);
      await finishDelivery(db,requestId,i!==0);
    }
    assert.equal(await kinSlot(db,vincent,"couple"),false);
    assert.ok(await kinSlot(db,vincent,"social"));
    assert.ok(await kinSlot(db,vincent,"solo"));
    assert.deepEqual(await allowance(db,user.id),beforeCouple);
    await memberProfile(db,user,"Changed","withdraw");
    assert.equal(await paired(),undefined);
    await assert.rejects(assign(user.id));
    await assert.rejects(reserve(db,{...social,details:"different"}),/opt in/);
    assert.equal((await profileConsent(db,user.id)).unified,false);
    await assert.rejects(reserve(db,photo),/opt in/);
    assert.equal(accounting({output_tokens:824}).micros,null);
    assert.equal(accounting({input_tokens_details:{text_tokens:100,image_tokens:4000},
      output_tokens_details:{image_tokens:824,text_tokens:0}}).micros,57220);
  } finally {
    if(old===undefined)delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY=old;
  }
});

test("independent Chicago daily limits: active Villa 2/6/1, other 2/6/0, eliminated 2/0/0",async t=>{
  const db=new PGlite();
  t.after(()=>db.close());
  const {kinSlot}=require("../dist/selfies/generation");
  const {selfieRoster}=require("../dist/selfies/roster");
  assert.equal(selfieRoster.size,18);
  await db.exec(`CREATE SCHEMA selfie_private;
    CREATE TABLE selfie_private.eliminated_islanders(bot_id text PRIMARY KEY);
    CREATE TABLE selfie_private.control AS SELECT true singleton,true community_enabled,
      false paused,25 reserve_cents,4500 lifetime_cents;
    CREATE TABLE selfie_private.requests(bot_id text,kin_photo text,delivery_pending boolean DEFAULT false,
      delivered_at timestamptz DEFAULT now(),scene_hash text,reserved_cents int DEFAULT 25);`);
  await db.exec(await readFile("migrations/selfie-usage-reset.sql","utf8"));
  const eliminated=new Set(["1549286701933789214","1549569676244287598","1560264232443056158",
    "1550315162291015781","1554503966916739112","1560261609274740777","1580406409038929942"]);
  for(const id of eliminated)await db.query("INSERT INTO selfie_private.eliminated_islanders VALUES ($1)",[id]);
  for(const [bot,kin] of selfieRoster){
    const activeVilla=!eliminated.has(bot) && kin.channel==="1575498734324818000";
    const limits={solo:2,social:eliminated.has(bot)?0:6,couple:activeVilla?1:0};
    for(const [kind,limit] of Object.entries(limits)){
      for(let count=0;count<limit;count++){
        assert.ok(await kinSlot(db,bot,kind));
        await db.query("INSERT INTO selfie_private.requests(bot_id,kin_photo) VALUES ($1,$2)",[bot,kind]);
      }
      let reason;
      assert.equal(await kinSlot(db,bot,kind,undefined,r=>reason=r),false);
      assert.equal(reason,"daily_limit");
    }
  }
  assert.equal((await db.query("SELECT count(*)::int n FROM selfie_private.requests")).rows[0].n,107);
  // Simulate deliveries already made under the previous 3 solo / 2 couple limits.
  const active="1565179790552604762";
  await db.query("INSERT INTO selfie_private.requests(bot_id,kin_photo) VALUES ($1,'solo'),($1,'couple')",[active]);
  const history=async()=> (await db.query("SELECT * FROM selfie_private.requests ORDER BY bot_id,kin_photo,delivered_at")).rows;
  const before=await history();
  for(const kind of ["solo","couple"])assert.equal(await kinSlot(db,active,kind),false);
  assert.deepEqual(await history(),before);
  await db.exec("UPDATE selfie_private.requests SET delivered_at=now()-interval '1 day'");
  for(const kind of ["solo","social","couple"])assert.ok(await kinSlot(db,"1565179790552604762",kind));
});
