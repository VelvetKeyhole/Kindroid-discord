const test = require("node:test");
const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const {PGlite} = require("@electric-sql/pglite");
const {MessageType,ChannelType,Collection} = require("discord.js");
const {Proactive,participants} = require("../dist/proactive");
const {MemoryStore} = require("../dist/memoryStore");
const villa="1575498734324818000", sips="1543547520444272690", guild="1543388507756691548";

test("approved, distinct rosters bind to the existing 19-client registry",()=>{
  const all=Object.values(participants).flat();
  assert.deepEqual([participants[villa].length,participants[sips].length,new Set(all).size],[11,6,17]);
  assert.ok(participants[sips].includes("1544933840756277249"));
  const registry=require("../dist/activities/manager").activityProfiles();
  assert.deepEqual(registry.filter(p=>!all.includes(p.bot)).map(p=>p.bot).sort(),
    ["1549465035066048722","1549569676244287598"]);
  for(const p of registry.filter(p=>all.includes(p.bot))){
    assert.ok(participants[p.environment==="love-island-villa"?villa:sips].includes(p.bot));
  }
});

test("private offline scheduler, persisted controls, generation, races and cooldowns", async t=>{
  const db=new PGlite();
  t.after(()=>db.close());
  await db.exec(readFileSync("migrations/proactive.sql","utf8"));
  const bot=participants[villa][0], sent=[], calls=[], reads=[];
  let allowed=true, during=async()=>{}, answer="What would you grow on a sunny windowsill?";
  let older=[];
  const channel={id:villa,guildId:guild,type:ChannelType.GuildText,name:"villa",
    guild:{available:true,members:{me:{id:bot}},roles:{everyone:{}}},
    permissionsFor:()=>({has:()=>allowed}),messages:{fetch:async()=>new Collection([msg,...older].map(m=>[m.id,m]))},
    send:async data=>{sent.push(data);return {id:String(Number(msg.id)+1)}}};
  const client={user:{id:bot,username:"Vincent"},isReady:()=>true,channels:{cache:new Map([[villa,channel]])}};
  const config={kinId:"kin",sharedAiCode:"fixture"};
  const memory={config:{enabled:true,contexts:[{kinId:"kin",guildId:guild,channelId:villa,storyline:"local",visibility:"public"}]},
    store:new MemoryStore({query:async(sql,params)=>{
      assert.match(sql,/^SELECT /);
      assert.deepEqual(params.slice(0,5),["kin","local",guild,villa,"channel"]);
      if(sql.includes("FROM memory_contexts")){
        reads.push(params[5]);
        return {rowCount:1,rows:[{}]};
      }
      return {rowCount:2,rows:["public","private"].map(visibility=>({active:true,status:"active",kin_id:"kin",storyline:"local",
        guild_id:guild,context_type:"channel",context_id:villa,content:visibility+"-fixture",
        metadata:{knownByKinIds:["kin"],knownAt:"2025-01-01",visibility}}))};
    }})};
  const make=()=>new Proactive(db,[{client,config}],memory,async(...args)=>{
    calls.push(args);await during();return {type:"success",reply:answer};
  },{});
  const manager=make();
  let msg={id:"100",channelId:villa,channel,client,guildId:guild,type:MessageType.Default,
    author:{bot:false},content:"A sunny day",attachments:new Map(),stickers:new Map(),
    createdTimestamp:Date.now()-960000,createdAt:new Date(Date.now()-960000)};
  const age=()=>db.exec("UPDATE proactive_channel SET observed_at=now()-interval '16 minutes'");
  const reset=async()=>{
    msg={...msg,id:String(Number(msg.id)+10)};
    await manager.observe(msg);
    await db.exec("UPDATE proactive_channel SET available_at=now(), cooldowns='{}'");
    await age();
  };
  await manager.observe(msg);
  await manager.tick();
  assert.equal(calls.length,0);
  await db.exec("UPDATE proactive_control SET paused=false");
  for(const change of [{author:{bot:true}},{webhookId:"x"},{channelId:sips},{guildId:null},{system:true}]){
    await manager.observe({...msg,id:"999",...change});
  }
  allowed=false;await manager.tick();
  assert.equal(calls.length,0);
  allowed=true;
  // Quiet before startup. Previous conversation contained a sensitive attachment.
  older=[{...msg,id:"90",content:"I'm grieving",attachments:new Map([["a",{}]]),
    createdTimestamp:msg.createdTimestamp-1200000,createdAt:new Date(msg.createdTimestamp-1200000)}];
  await Promise.all([manager.tick(),make().tick()]);
  assert.equal(calls.length,1);
  assert.doesNotMatch(JSON.stringify(calls[0]),/grieving/);
  assert.equal(calls[0][0],"fixture");
  assert.equal(reads[0],bot);
  assert.match(JSON.stringify(calls[0]),/public-fixture/);
  assert.doesNotMatch(JSON.stringify(calls[0]),/private-fixture/);
  assert.equal(sent.length,1);
  assert.deepEqual(sent[0].allowedMentions,{parse:[],repliedUser:false});
  assert.equal(sent[0].enforceNonce,true);
  const {rows:[limits]}=await db.query(`SELECT available_at-now() BETWEEN interval '29 minutes' AND interval '30 minutes' AS spacing,
    (cooldowns->>$1)::timestamptz > now()+interval '239 minutes' AS kin
    FROM proactive_channel WHERE channel_id=$2`,[bot,villa]);
  assert.deepEqual(limits,{spacing:true,kin:true});
  await make().observe(msg);
  await db.exec("UPDATE proactive_channel SET available_at=now()-interval '1 minute',cooldowns='{}'");
  await make().tick();
  assert.equal(calls.length,1);
  msg={...msg,id:"110"};
  await manager.observe(msg);await manager.tick();
  assert.equal(calls.length,1);
  older[0].createdTimestamp=msg.createdTimestamp-30000;
  await age();await manager.tick();
  assert.equal(calls.length,1);
  older=[];
  await reset();
  await db.exec("UPDATE proactive_channel SET available_at=now()+interval '30 minutes'");
  await manager.tick();
  await db.query("UPDATE proactive_channel SET available_at=now(),cooldowns=jsonb_build_object($1::text,now()+interval '4 hours')",[bot]);
  await make().tick();
  assert.equal(calls.length,1);
  await reset();msg.content="I'm grieving";await manager.tick();
  assert.equal(calls.length,1);
  msg.content="A sunny day";
  for(answer of ["SKIP","What does Vincent think?","What do you think <@123>?","How about a private chat?"]){
    await reset();await manager.tick();
  }
  answer="Which herb would you plant first?";
  await reset();during=async()=>manager.observe({...msg,id:String(Number(msg.id)+2)});
  await manager.tick();
  await reset();during=async()=>db.exec("UPDATE proactive_control SET paused=true");
  await manager.tick();
  assert.equal(calls.length,7);
  assert.equal(sent.length,1);
});
