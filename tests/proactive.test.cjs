const test = require("node:test");
const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const {PGlite} = require("@electric-sql/pglite");
const {MessageType,ChannelType,Collection} = require("discord.js");
const {Proactive,participants} = require("../dist/proactive");
const {payloadIssue,splitProactive,isProactivePost,sendProactivePart}=require("../dist/proactivePayload");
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

test("proactive transport preserves dialogue and suppresses bot echoes and mentions",async()=>{
  const text="x".repeat(1999)+"👩‍🍳\n\n@everyone <@123> @here Vincent sorry, NSFW, private 12345678 https://example.org";
  const parts=splitProactive(text);
  assert.equal(parts.length,2);
  assert.ok(parts[1].startsWith("👩‍🍳"));
  assert.equal(parts.join(""),text);
  assert.equal(payloadIssue(text,[]),undefined);
  for(const value of [null,{}, " \n\u200b","\ud800"]) assert.ok(payloadIssue(value,[]));
  assert.equal(payloadIssue("actual-key",["actual-key"]),"internal_data");
  const post={id:"123456789",channelId:villa,author:{id:"bot"},content:text};
  const channel={id:villa,send:async payload=>{
    assert.ok(isProactivePost(post));
    assert.deepEqual(payload.allowedMentions,{parse:[],repliedUser:false});
    return post;
  }};
  await sendProactivePart(channel,"bot",text,"nonce");
  assert.ok(isProactivePost(post));
  assert.equal(isProactivePost({...post,id:"other"}),false);
});

test("private offline scheduler, persisted controls, generation, races and cooldowns", async t=>{
  const db=new PGlite();
  // PGlite uses one session, so model distinct pool sessions sharing a lock.
  const locks=new Set();
  db.connect=async()=>({
    query:async(sql,args)=>{
      if(sql.includes("pg_try_advisory_lock")){
        const acquired=!locks.has(args[0]);
        if(acquired) locks.add(args[0]);
        return {rows:[{acquired}]};
      }
      if(sql.includes("pg_advisory_unlock")) return locks.delete(args[0]);
      return db.query(sql,args);
    },
    release:()=>{}
  });
  t.after(()=>db.close());
  await db.exec(readFileSync("migrations/proactive.sql","utf8"));
  const bot=participants[villa][0], sent=[], calls=[];
  let allowed=true, during=async()=>{}, answer="*grins*\nCoffee first. ☕";
  let older=[];
  const channel={id:villa,guildId:guild,type:ChannelType.GuildText,name:"villa",
    guild:{available:true,members:{me:{id:bot}},roles:{everyone:{}}},
    permissionsFor:()=>({has:()=>allowed}),messages:{fetch:async()=>new Collection([msg,...older].map(m=>[m.id,m]))},
    send:async data=>{sent.push(data);return {id:String(Number(msg.id)+1)}}};
  const client={user:{id:bot,username:"Vincent"},isReady:()=>true,channels:{cache:new Map([[villa,channel]])}};
  const config={kinId:"kin",sharedAiCode:"fixture"};
  const memory={config:{enabled:true,contexts:[{kinId:"kin",guildId:guild,channelId:villa,storyline:"local",visibility:"public"}]},
    get store(){assert.fail("standalone generation must not access stored memories")}};
  const make=()=>new Proactive(db,[{client,config}],memory,async(...args)=>{
    calls.push(args);await during();return {type:"success",reply:answer};
  },{});
  const manager=make();
  let msg={id:"100",channelId:villa,channel,client,guildId:guild,type:MessageType.Default,
    author:{bot:false},content:"A sunny day",attachments:new Map(),stickers:new Map(),
    createdTimestamp:Date.now()-421000,createdAt:new Date(Date.now()-421000)};
  const age=async()=>{
    msg.createdTimestamp=Date.now()-421000;
    msg.createdAt=new Date(msg.createdTimestamp);
    await db.exec("UPDATE proactive_channel SET observed_at=now()-interval '421 seconds'");
  };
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
  assert.deepEqual(calls[0].slice(2),[false,true]);
  assert.equal(calls[0][1].length,1);
  assert.match(calls[0][1][0].text,/standalone/);
  assert.doesNotMatch(JSON.stringify(calls[0]),/sunny day/);
  assert.equal(sent.length,1);
  assert.equal(sent[0].content,answer);
  assert.deepEqual(sent[0].allowedMentions,{parse:[],repliedUser:false});
  assert.equal(sent[0].enforceNonce,true);
  const {rows:[limits]}=await db.query(`SELECT available_at<=now() AS available,
    (cooldowns->>$1)::timestamptz-now() BETWEEN interval '59 minutes' AND interval '60 minutes' AS kin
    FROM proactive_channel WHERE channel_id=$2`,[bot,villa]);
  assert.deepEqual(limits,{available:true,kin:true});
  await make().observe(msg);
  await make().tick();
  assert.equal(calls.length,1);
  msg={...msg,id:"110",createdTimestamp:Date.now()-390000,createdAt:new Date(Date.now()-390000)};
  await manager.observe(msg);await manager.tick();
  assert.equal(calls.length,1);
  await db.exec("UPDATE proactive_channel SET cooldowns='{}'");
  await age();
  older[0].createdTimestamp=msg.createdTimestamp-30000;
  msg.content="I'm grieving";msg.attachments=older[0].attachments;
  await manager.tick();
  assert.equal(calls.length,2);
  assert.doesNotMatch(JSON.stringify(calls[1]),/grieving/);
  assert.equal(sent.length,2);
  older=[];
  await reset();
  await db.exec("UPDATE proactive_channel SET available_at=now()+interval '1 minute'");
  await manager.tick();
  await db.query("UPDATE proactive_channel SET available_at=now(),cooldowns=jsonb_build_object($1::text,now()+interval '60 minutes')",[bot]);
  await make().tick();
  assert.equal(calls.length,2);
  msg.content="A sunny day";
  for(answer of ["SKIP","What does Vincent think?","What do you think <@123>?","How about a private chat?"]){
    await reset();await manager.tick();
    assert.equal(sent.at(-1).content,answer);
    const prior=calls.length;
    await manager.tick();
    assert.equal(calls.length,prior);
  }
  answer="Which herb would you plant first?";
  await reset();during=async()=>manager.observe({...msg,id:String(Number(msg.id)+2)});
  await manager.tick();
  await reset();during=async()=>db.exec("UPDATE proactive_control SET paused=true");
  await manager.tick();
  await db.exec("UPDATE proactive_control SET paused=false");
  await reset();during=async()=>{msg={...msg,id:"900",createdTimestamp:Date.now(),createdAt:new Date()};};
  await manager.tick();
  assert.equal(calls.length,9);
  assert.equal(sent.length,6);
  // New human activity can qualify after a cancelled generation, without resetting locks.
  during=async()=>{};
  await manager.observe(msg);
  await db.exec("UPDATE proactive_channel SET available_at=now()");
  await age();
  channel.send=async()=>{throw Error("unknown delivery result")};
  await manager.tick();
  assert.equal(calls.length,10);
  const {rows:[held]}=await db.query(`SELECT available_at>now() AS channel,
    (cooldowns->>$1)::timestamptz-now() BETWEEN interval '60 minutes' AND interval '61 minutes' AS kin FROM proactive_channel WHERE channel_id=$2`,[bot,villa]);
  assert.deepEqual(held,{channel:true,kin:true});
  await reset();
  answer="x".repeat(1999)+"🔥\n\n@everyone "+ "y".repeat(2000);
  let head=msg;
  channel.messages.fetch=async({limit})=>new Collection([[head.id,limit===1?head:msg]]);
  channel.send=async data=>{sent.push(data);head={id:String(Number(head.id)+1)};return head;};
  await manager.tick();
  const parts=sent.slice(6);
  assert.equal(parts.length,3);
  assert.equal(parts.map(p=>p.content).join(""),answer);
  assert.equal(new Set(parts.map(p=>p.nonce)).size,3);
  assert.ok(parts.every(p=>p.content.length<=2000 && p.enforceNonce && p.allowedMentions.parse.length===0));

  // Independent schedulers sharing the same quiet window and bot watermark.
  await reset();
  await db.exec("UPDATE proactive_channel SET consumed=true,human_id=human_id+1");
  // Human message deleted, only a recent bot post remains in Discord.
  channel.messages.fetch=async()=>new Collection([["999",{...msg,id:"999",author:{bot:true},createdTimestamp:Date.now()}]]);
  const accounts=participants[villa].slice(0,3).map(id=>{
    const ch={...channel,guild:{...channel.guild,members:{me:{id}}}};
    return {config,client:{...client,user:{id},channels:{cache:new Map([[villa,ch]])}}};
  });
  const start=sent.length;
  const worker=()=>new Proactive(db,accounts,undefined,async()=>({type:"success",reply:"Hello!"}),{});
  await Promise.all(Array.from({length:4},()=>worker().tick()));
  assert.equal(sent.length-start,1);
  await worker().tick();
  await worker().tick();
  assert.equal(sent.length-start,2);
  assert.equal(locks.size,0);
  // Age only the two send times by one poll. No human reply needed.
  await db.exec(`UPDATE proactive_channel SET cooldowns=(SELECT jsonb_object_agg(key,value::timestamptz-interval '31 seconds')
    FROM jsonb_each_text(cooldowns)) WHERE channel_id='${villa}'`);
  await worker().tick();
  assert.equal(sent.length-start,3);
  assert.equal(new Set(sent.slice(start).map(p=>p.nonce)).size,3);
});
