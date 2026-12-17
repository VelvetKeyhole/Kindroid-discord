const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { PGlite } = require("@electric-sql/pglite");
const { Client, MessageType, ChannelType, PermissionFlagsBits: P } = require("discord.js");
const { groups, loadAutonomy, Reactions } = require("../dist/autonomy");
const { initializeAllBots, shutdownAllBots } = require("../dist/discordManager");

const bot = "111111111111111111", other = "222222222222222222", guild = "333333333333333333";
const channel = groups.island.futureChannel;
const profile = { guild, group: "island", channels: [channel], emoji: { warm: "😊", amused: "😂" } };
const env = { AUTONOMY_ENABLED: "true", AUTONOMY_REACTIONS_ENABLED: "true",
  AUTONOMY_PAUSED: "false", AUTONOMY_DRY_RUN: "false", AUTONOMY_KINS: JSON.stringify({[bot]:profile}) };
const engine = (db, settings = env) => new Reactions(loadAutonomy(settings), db, settings, () => true);
const allow = { query: async () => ({ rows: [{paused:false,decision:"reserved"}] }) };
function message(overrides = {}) {
  const sent = [];
  return {
    client: { user: { id:bot } }, guildId:guild, channelId:channel, id:"444444444444444444",
    channel: { id:channel, type:ChannelType.GuildText, guildId:guild, name:"public", guild:{roles:{everyone:{}}},
      isTextBased:()=>true, isDMBased:()=>false, isThread:()=>false,
      client:{user:{id:bot}}, permissionsFor:()=>({has:()=>true}) },
    inGuild:()=>true, createdTimestamp:Date.now(), createdAt:new Date(), author:{bot:false,username:"human"},
    mentions:{users:new Set([bot])}, content:"<@" + bot + "> thanks", type:MessageType.Default,
    sent, react:async emoji=>sent.push(emoji), ...overrides
  };
}
const reply = {type:MessageType.Reply, reference:{channelId:channel,messageId:"123"},
  content:"haha", mentions:{users:new Set()}, fetchReference:async()=>({author:{id:bot}})};

// Synthetic stress fixtures only. No production authorization is derived from them.
const ids = Array.from({length:19},(_,i)=>String(3000000000000000000n+BigInt(i)));
const nineteen = {...env,AUTONOMY_KINS:JSON.stringify(Object.fromEntries(ids.map(id=>[id,profile])))};
function addressed(id, overrides={}) {
  return message({client:{user:{id}}, mentions:{users:new Set(ids)},
    content:ids.map(x=>"<@"+x+">").join(" ")+" haha", ...overrides});
}

test("Vincent's verified profile parses unchanged; synthetic 19-client startup checks both modes", t=>{
  const active = loadAutonomy({...env,AUTONOMY_KINS:readFileSync("docs/reactions-vincent.json","utf8")});
  assert.equal(active.size,1);
  assert.deepEqual(active.get("1549286701933789214"),{group:"island",guild:"1543388507756691548",
    channels:[channel],emoji:{amused:"😂",warm:"❤️",surprised:"👀",celebrate:"👏"}});
  const info=t.mock.method(console,"info",()=>{});
  const warn=t.mock.method(console,"warn",()=>{});
  const clients=ids.map((id,i)=>{
    const ch=message().channel;
    if(i===1) ch.permissionsFor=()=>({has:bit=>bit!==P.AddReactions});
    return {user:{id,username:"fixture"+i}, guilds:{cache:new Map([[guild,{available:true,members:{me:{id}}}]])},
      channels:{cache:new Map(i===0?[]:[[channel,ch]])}};
  });
  for(const dry of ["true","false"]){
    const settings={...nineteen,AUTONOMY_DRY_RUN:dry};
    const parsed=loadAutonomy(settings);
    assert.equal(parsed.size,19);
    new Reactions(parsed,undefined,settings).reportClients(clients);
  }
  const output=info.mock.calls.map(c=>c.arguments.join(" "));
  assert.equal(output.filter(s=>s.includes("registered 19 matched 19 configured_channels 19 available 18 ready 17 missing_permissions 1")).length,2);
  assert.ok(output.some(s=>s.includes("missing_permission AddReactions")));
  assert.equal(warn.mock.callCount(),2);
});

test("Villa exception keeps exact scope, permissions, private vetoes and optional tones",async ()=>{
  const server="1543388507756691548";
  const emoji={...profile.emoji,agreement:"🤝",encouragement:"🍀",curious:"🧐"};
  async function attempt(text,change={},expected=[],serverId=server,channelId=channel,extra={}){
    const settings={...env,...extra,AUTONOMY_KINS:JSON.stringify({[bot]:{...profile,emoji,guild:serverId,channels:[channelId]}})};
    const m=message({guildId:serverId,channelId,content:"<@"+bot+"> "+text,
      channel:{...message().channel,id:channelId,guildId:serverId,permissionsFor:t=>({has:()=>t===bot}),...change}});
    await engine(allow,settings).consider(m);
    assert.deepEqual(m.sent,expected);
  }
  for(const [text,reaction] of [["thanks","😊"],["I agree","🤝"],["good luck","🍀"],["tell me more","🧐"]]){
    await attempt(text,{},[reaction]);
  }
  await attempt("ordinary weather");
  await attempt("good luck at the hospital");
  await attempt("thanks",{},[],guild);
  await attempt("thanks",{},[],server,other);
  await attempt("thanks",{},[],server,channel,{MEMORY_CONTEXTS:JSON.stringify([{channelId:channel,visibility:"private"}])});
  for(const change of [{name:"confessional"},{name:"production"},{type:ChannelType.PrivateThread},
    {permissionsFor:()=>({has:b=>b!==P.AddReactions})},{permissionsFor:()=>({has:b=>b!==P.ViewChannel})}]){
    await attempt("thanks",change);
  }
});

test("startup only inventories verified members of configured servers", t=>{
  const info=t.mock.method(console,"info",()=>{});
  const warn=t.mock.method(console,"warn",()=>{});
  const client=(id,server,available=true)=>({user:{id,username:"fixture"},
    guilds:{cache:new Map([[server,{available,members:{me:{id}}}]])}});
  engine().reportClients([client(bot,guild,false),client(other,other),client(ids[0],guild)]);
  assert.deepEqual(info.mock.calls.map(c=>c.arguments).filter(a=>a[0].includes("bot_identity")),
    [["[autonomy] bot_identity",ids[0],'"fixture"',"guild",guild]]);
  assert.equal(warn.mock.calls[0].arguments.at(-1),"membership_unverified");
});

test("shared live claim survives concurrent workers, duplicates and restarts without charging losing Kins", async t=>{
  const pg=new PGlite();
  t.after(()=>pg.close());
  t.mock.method(console,"info",()=>{});
  const sql=readFileSync("migrations/autonomy.sql","utf8");
  await pg.exec(sql);
  await pg.exec("UPDATE autonomy_control SET paused=false");
  const workers=[engine(pg,nineteen),engine(pg,nineteen)];
  const inputs=ids.map(id=>addressed(id));
  await Promise.all(inputs.flatMap(m=>workers.map(worker=>worker.consider(m))));
  assert.equal(inputs.flatMap(m=>m.sent).length,2);
  assert.equal(inputs.filter(m=>m.sent.length===1).length,2);
  const attempts=await pg.query("SELECT bot_id FROM autonomy_reactions WHERE cardinality(attempts)>0");
  assert.equal(attempts.rows.length,2);
  await pg.exec(sql);
  const restarted=engine(pg,nineteen);
  await Promise.all(inputs.map(m=>restarted.consider(m)));
  assert.equal(inputs.flatMap(m=>m.sent).length,2);
  const loser=inputs.find(m=>!m.sent.length);
  const winner=inputs.find(m=>m.sent.length);
  await restarted.consider({...winner,id:"second"});
  assert.equal(winner.sent.length,1);
  await restarted.consider({...loser,id:"second"});
  assert.equal(loser.sent.length,1);
  await pg.exec("UPDATE autonomy_control SET paused=true");
  const blocked=inputs.find(m=>!m.sent.length);
  await restarted.consider({...blocked,id:"third"});
  assert.equal(blocked.sent.length,0);
  assert.equal((await pg.query("SELECT count(*)::int AS n FROM autonomy_message_claims")).rows[0].n,2);
});

test("19 concurrent previews share two slots, including duplicates, without storage or publication",async t=>{
  const log=t.mock.method(console,"info",()=>{});
  const dry=engine(undefined,{...nineteen,AUTONOMY_DRY_RUN:"true"});
  const inputs=ids.map(id=>addressed(id));
  await Promise.all([...inputs,...inputs].map(m=>dry.consider(m)));
  const outcomes=log.mock.calls.map(c=>c.arguments);
  assert.equal(outcomes.filter(args=>args.includes("would_react")).length,2);
  assert.ok(outcomes.some(args=>args.includes("message_limit")));
  assert.equal(inputs.flatMap(m=>m.sent).length,0);
});

test("disabled defaults, explicit groups and Unicode preferences", () => {
  assert.equal(loadAutonomy({}).size,0);
  assert.equal(loadAutonomy(env).size,1);
  for (const change of [{channels:[groups.deepspace.futureChannel]}, {emoji:{warm:"<:fake:123>"}}, {channels:[]}]) {
    assert.equal(loadAutonomy({...env,AUTONOMY_KINS:JSON.stringify({[bot]:{...profile,...change}})}).size,0);
  }
});

test("group isolation, public channel checks and sensitive language veto even an upbeat reply", async () => {
  for(const invalid of [
    {[bot]:profile,[other]:{...profile,guild:other}},
    {[bot]:profile,[other]:{...profile,group:"deepspace"}},
    {[bot]:{...profile,channels:[channel,channel]}}, [], null
  ]) assert.equal(loadAutonomy({...env,AUTONOMY_KINS:JSON.stringify(invalid)}).size,0);

  const settings={...env,AUTONOMY_KINS:JSON.stringify({
    [bot]:profile,[other]:{...profile,group:"deepspace",channels:[groups.deepspace.futureChannel]}
  })};
  const cross=message({client:{user:{id:other}},content:"<@"+other+"> thanks",mentions:{users:new Set([other])}});
  await engine(allow,settings).consider(cross);
  assert.deepEqual(cross.sent,[]);
  for(const change of [
    {name:"confessional"}, {name:"production-only"}, {parent:{name:"private"},parentId:other},
    {type:ChannelType.PrivateThread}, {permissionsFor:target=>({has:()=>target===bot})},
    {permissionsFor:()=>({has:bit=>bit!==P.AddReactions})}
  ]) {
    const m=message({channel:{...message().channel,...change}});
    await engine(allow).consider(m);
    assert.deepEqual(m.sent,[]);
  }
  for(const visibility of ["private","production","confessional"]){
    const m=message();
    await engine(allow,{...env,MEMORY_CONTEXTS:JSON.stringify([{channelId:channel,visibility}])}).consider(m);
    assert.deepEqual(m.sent,[]);
  }
  for(const text of ["haha I need help","thanks for listening about my **panic attack**",
    "wow they passed away","please don’t react 😂","omg h​ospital","I'm not okay lol"]){
    const m=message({content:"<@"+bot+"> "+text});
    await engine(allow).consider(m,"haha");
    assert.deepEqual(m.sent,[]);
  }
  const m=message();
  await engine(allow).consider(m,"I am sorry about this emergency");
  assert.deepEqual(m.sent,[]);
});

test("pause between reservation and Discord prevents sending; failed attempts retain slots",async t=>{
  const pg=new PGlite();
  t.after(()=>pg.close());
  await pg.exec(readFileSync("migrations/autonomy.sql","utf8"));
  await pg.exec("UPDATE autonomy_control SET paused=false");
  const paused={query:async(sql,args)=>{
    const result=await pg.query(sql,args);
    if(sql.includes("autonomy_claim_reaction")) await pg.exec("UPDATE autonomy_control SET paused=true");
    return result;
  }};
  const m=addressed(ids[0]);
  await engine(paused,nineteen).consider(m);
  assert.equal(m.sent.length,0);
  await pg.exec("UPDATE autonomy_control SET paused=false");
  await engine(pg,nineteen).consider(addressed(ids[1],{react:async()=>{throw Error()}}));
  const next=addressed(ids[2]);
  await engine(pg,nineteen).consider(next);
  assert.equal(next.sent.length,0);
});

test("human mention uses reply tone; unpinged replies resolve the referenced author", async () => {
  const m = message();
  await engine(allow).consider(m,"haha");
  assert.deepEqual(m.sent,["😂"]);
  const r = message(reply);
  await engine(allow).consider(r);
  assert.deepEqual(r.sent,["😂"]);
});

test("multiple mentions only activate opted-in clients", async () => {
  const m = message({content:"<@"+bot+"> <@"+other+"> thanks",mentions:{users:new Set([bot,other])}});
  await engine(allow).consider(m);
  m.client.user.id = other;
  await engine(allow).consider(m);
  assert.deepEqual(m.sent,["😊"]);
});

test("ambient messages share one sample, including human replies, while names take priority",async t=>{
  t.mock.method(console,"info",()=>{});
  const profiles=new Map([[bot,profile],[other,profile],[ids[0],{...profile,channels:[other]}]]);
  const draws=[];
  const reactions=new Reactions(profiles,allow,env,key=>{draws.push(key);return true});
  reactions.reportClients([bot,other].map((id,i)=>({user:{id,username:i?"Second":"Pilot"}})));
  async function run(content,overrides={}){
    const sent=[];
    await Promise.all([...profiles.keys()].map(id=>reactions.consider(message({
      ...overrides,client:{user:{id}},mentions:{users:new Set()},content,react:async emoji=>sent.push([id,emoji])
    }))));
    return sent;
  }
  assert.equal((await run("lmfaooo 😆")).length,1);
  const fetchReference=t.mock.fn(async()=>({author:{id:"human"}}));
  assert.equal((await run("awww 🫶",{...reply,id:"new",fetchReference})).length,1);
  assert.equal(fetchReference.mock.callCount(),1);
  assert.deepEqual(await run("Pilot hahaha"),[[bot,"😂"]]);
  assert.deepEqual(await run("haha",{...reply,id:"silent"}),[[bot,"😂"]]);
  assert.deepEqual(await run("haha please stop"),[]);
  assert.deepEqual(await run("plain statement"),[]);
  assert.deepEqual(draws,["ambient","ambient",bot,bot]);
});

test("skip bots, webhooks, DMs, missing permission, wrong scope, stale and ambiguous messages", async () => {
  for (const change of [{author:{bot:true}}, {webhookId:"123"}, {guildId:null}, {guildId:other},
    {channelId:other}, {channel:{permissionsFor:()=>null}}, {createdTimestamp:0},
    {content:"<@"+bot+"> hello"}, {content:"<@"+bot+"> haha sorry"},
    {...reply,reference:{channelId:other,messageId:"123"}}]) {
    const m = message(change);
    await engine(allow).consider(m);
    assert.deepEqual(m.sent,[]);
  }
});

test("dry run defaults to preview, deduplicates, never writes; pause blocks live", async t => {
  const log = t.mock.method(console,"info",()=>{});
  const dry = engine(undefined,{...env,AUTONOMY_DRY_RUN:undefined});
  const m = message();
  await dry.consider(m);
  await dry.consider(m);
  await engine(allow,{...env,AUTONOMY_PAUSED:"true"}).consider(m);
  const outcomes = log.mock.calls.map(c=>c.arguments[2]);
  assert.equal(outcomes.filter(x=>x==="would_react").length,1);
  assert.ok(outcomes.includes("cooldown"));
  assert.deepEqual(m.sent,[]);
});

test("reaction pause and shared limits leave Vincent's independently scheduled activity untouched", async t=>{
  const {ActivityManager,settings,activityProfiles}=require("../dist/activities/manager");
  const [vincent]=activityProfiles();
  const log=t.mock.method(console,"info",()=>{});
  const c={user:{id:vincent.bot},isReady:()=>true};
  const manager=new ActivityManager(settings({ACTIVITIES_ENABLED:"true",ACTIVITIES_PAUSED:"false"}),
    [vincent],[c],undefined,()=>0,0);
  await manager.tick(0);
  const reactions=engine(undefined,{...nineteen,AUTONOMY_DRY_RUN:"true"});
  await Promise.all(ids.map(id=>reactions.consider(addressed(id))));
  await engine(allow,{...nineteen,AUTONOMY_PAUSED:"true"}).consider(addressed(ids[0]));
  await manager.tick(180*60000-1);
  const previews=()=>log.mock.calls.filter(c=>c.arguments.includes("would_set"));
  assert.equal(previews().length,1);
  await manager.tick(180*60000);
  assert.equal(previews().length,2);
  assert.ok(previews().every(c=>c.arguments[1]===vincent.bot));
});

test("Vincent dry-run traces real discord.js reply parsing and routing without login or inference", async t => {
  const vincent = "1549286701933789214", server = "1543388507756691548";
  const settings = {...env, AUTONOMY_DRY_RUN:"true", AUTONOMY_KINS:JSON.stringify({
    [vincent]:{...profile,guild:server,emoji:{amused:"😂",warm:"❤️",surprised:"👀",celebrate:"👏"}}
  })};
  const log = t.mock.method(console,"info",()=>{});
  const warn = t.mock.method(console,"warn",()=>{});
  t.mock.method(console,"log",()=>{});
  assert.equal(loadAutonomy({...settings,AUTONOMY_KINS:"private malformed input"}).size,0);
  assert.match(warn.mock.calls[0].arguments[0],/invalid configuration/);
  const profiles = loadAutonomy(settings);
  assert.deepEqual([...profiles.keys()],[vincent]);
  const pilot = new Reactions(profiles,undefined,settings);
  pilot.reportClients([{user:{id:other,username:"fixture"}}]);
  t.mock.method(Client.prototype,"login",async function(){this.user={id:vincent,username:"Vincent"};});
  t.mock.method(Client.prototype,"destroy",async()=>{});
  t.after(shutdownAllBots);
  const ai = t.mock.method(require("../dist/kindroidAPI"),"callKindroidAI",async()=>{throw Error()});
  const [client] = await initializeAllBots([{id:"bot9",sharedAiCode:"mock"}],undefined,pilot);
  const {Message} = require("discord.js");
  const react = t.mock.method(Message.prototype,"react",async()=>{});
  let permitted = true;
  const mockChannel = {...message().channel,guildId:server,permissionsFor:()=>({has:()=>permitted})};
  const emit = async (cue, n=0, overrides={}) => {
    const m = new Message(client,{
      id:String((BigInt(Date.now()-1420070400000)<<22n)+BigInt(n)), type:MessageType.Reply,
      guild_id:server,channel_id:channel,author:{id:other,username:"fixture"},mentions:[],
      content:"private fixture "+cue,message_reference:{channel_id:channel,message_id:"123"},
      referenced_message:{author:{id:vincent,username:"Vincent",bot:true}}, ...overrides
    });
    assert.equal(m.mentions.users.size,0);
    assert.equal(m.mentions.repliedUser.id,vincent);
    Object.defineProperty(m,"channel",{value:mockChannel});
    client.emit("messageCreate",m);
    await new Promise(resolve=>setImmediate(resolve));
  };
  await emit("hello");
  await emit("wow",0,{channel_id:other});
  await emit("haha",0,{message_reference:{channel_id:channel}});
  permitted=false;
  await emit("thanks");
  permitted=true;
  // Fixed snowflake sequence to exercise the production sampler reproducibly.
  t.mock.method(Date,"now",()=>1800000000000);
  for(let n=0;n<100;n++) await emit("haha",n);
  const output=log.mock.calls.map(c=>c.arguments.join(" ")).join("\n");
  for(const reason of ["profiles_loaded","client_unmatched","client_matched","event_received",
    "reference_path","abstained","wrong_channel","invalid_target","channel_gate_denied",
    "sample_rejected","would_react 😂","cooldown"]) assert.ok(output.includes(reason),reason);
  assert.doesNotMatch(output,/private fixture|private malformed|text_path/);
  assert.equal(ai.mock.callCount(),0);
  assert.equal(react.mock.callCount(),0);
});

test("persistent pause, simultaneous duplicates, restart, two minute cooldown and rolling hourly cap", async t => {
  const pg = new PGlite();
  t.after(()=>pg.close());
  await pg.exec(readFileSync("migrations/autonomy.sql","utf8"));
  const m = message();
  await engine(pg).consider(m);
  assert.equal(m.sent.length,0);
  await pg.exec("UPDATE autonomy_control SET paused=false");
  await Promise.all([engine(pg).consider(m),engine(pg).consider(m)]);
  assert.equal(m.sent.length,1);
  const next = message({id:"555555555555555555"});
  await engine(pg).consider(next);
  assert.equal(next.sent.length,0);
  const age = n => pg.exec("UPDATE autonomy_reactions SET attempts=ARRAY(SELECT a - interval '"+n+" minutes' FROM unnest(attempts) a)");
  for(let i=0;i<20;i++){
    await age(2);
    await engine(pg).consider({...next,id:String(i)});
  }
  assert.equal(next.sent.length,19);
  await age(21);
  await engine(pg).consider({...next,id:"new"});
  assert.equal(next.sent.length,20);
  await pg.exec("UPDATE autonomy_control SET paused=true");
  await age(65);
  await engine(pg).consider({...next,id:"later"});
  assert.equal(next.sent.length,20);
});

test("ambient does not trigger text and name reactions survive text errors and rate limits", async t=>{
  t.mock.method(Client.prototype,"login",async function(){this.user={id:bot,username:"Pilot"};});
  t.mock.method(Client.prototype,"destroy",async()=>{});
  t.after(shutdownAllBots);
  t.mock.method(console,"error",()=>{});
  t.mock.method(require("../dist/messageFetch"),"ephemeralFetchConversation",async()=>[]);
  const ai=t.mock.method(require("../dist/kindroidAPI"),"callKindroidAI",async()=>{throw Error("offline")});
  const [client]=await initializeAllBots([{id:"bot17",sharedAiCode:"mock"}],undefined,engine(allow));
  async function emit(id,content){
    const m=message({id,content,mentions:{users:new Set()}});
    client.emit("messageCreate",m);
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(m.sent,["😂"]);
  }
  await emit("a","🤣");
  assert.equal(ai.mock.callCount(),0);
  await emit("b","Pilot lol");
  ai.mock.mockImplementation(async()=>({type:"rate_limited"}));
  await emit("c","Pilot lmao");
  assert.equal(ai.mock.callCount(),2);
});

test("one offline Discord client preserves Kindroid text and never infers for silent replies", async t => {
  t.mock.method(Client.prototype,"login",async function(){this.user={id:bot,username:"Pilot"};});
  t.mock.method(Client.prototype,"destroy",async()=>{});
  t.after(shutdownAllBots);
  const warn = t.mock.method(console,"warn",()=>{});
  const context = [{username:"human",text:"thanks"}];
  t.mock.method(require("../dist/messageFetch"),"ephemeralFetchConversation",async()=>context);
  const ai = t.mock.method(require("../dist/kindroidAPI"),"callKindroidAI",async()=>({type:"success",reply:"haha"}));
  const [client] = await initializeAllBots([{id:"bot17",sharedAiCode:"mock",enableFilter:false}],undefined,engine(allow));
  const replies = [];
  client.emit("messageCreate",message({reply:async text=>{
    replies.push(text); return {id:"abc",createdAt:new Date()};
  }, react:async()=>{throw Error("private payload")}}));
  const silent = message(reply);
  await new Promise(resolve=>setImmediate(resolve));
  client.emit("messageCreate",silent);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(replies,["haha"]);
  assert.equal(ai.mock.callCount(),1);
  assert.deepEqual(ai.mock.calls[0].arguments,["mock",context,false]);
  assert.deepEqual(silent.sent,["😂"]);
  assert.ok(warn.mock.calls.some(c=>c.arguments.includes("discord")));
  assert.ok(!JSON.stringify(warn.mock.calls.map(c=>c.arguments)).includes("private payload"));

  // Existing guard admits A, B, A, then blocks B until an unrelated human message resets it.
  const automatic = id => message({author:{bot:true,id,username:"guest"},
    reply:async()=>({id:"reply",createdAt:new Date()})});
  for (const id of ["a","b","a","b"]) client.emit("messageCreate",automatic(id));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(ai.mock.callCount(),4);
  client.emit("messageCreate",message({mentions:{users:new Set()},content:"unrelated"}));
  client.emit("messageCreate",automatic("b"));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(ai.mock.callCount(),5);
});
