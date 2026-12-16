const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { PGlite } = require("@electric-sql/pglite");
const { Client, MessageType } = require("discord.js");
const { groups, loadAutonomy, Reactions } = require("../dist/autonomy");
const { initializeAllBots, shutdownAllBots } = require("../dist/discordManager");

const bot = "111111111111111111", other = "222222222222222222", guild = "333333333333333333";
const channel = groups.island.futureChannel;
const profile = { guild, group: "island", channels: [channel], emoji: { warm: "😊", amused: "😂" } };
const env = { AUTONOMY_ENABLED: "true", AUTONOMY_REACTIONS_ENABLED: "true",
  AUTONOMY_PAUSED: "false", AUTONOMY_DRY_RUN: "false", AUTONOMY_KINS: JSON.stringify({[bot]:profile}) };
const engine = (db, settings = env) => new Reactions(loadAutonomy(settings), db, settings, () => true);
const allow = { query: async () => ({ rows: [{paused:false}] }) };
function message(overrides = {}) {
  const sent = [];
  return {
    client: { user: { id:bot } }, guildId:guild, channelId:channel, id:"444444444444444444",
    channel: { id:channel, isTextBased:()=>true, isDMBased:()=>false, isThread:()=>false,
      client:{user:{id:bot}}, permissionsFor:()=>({has:()=>true}) },
    inGuild:()=>true, createdTimestamp:Date.now(), createdAt:new Date(), author:{bot:false,username:"human"},
    mentions:{users:new Set([bot])}, content:"<@" + bot + "> thanks", type:MessageType.Default,
    sent, react:async emoji=>sent.push(emoji), ...overrides
  };
}
const reply = {type:MessageType.Reply, reference:{channelId:channel,messageId:"123"},
  content:"haha", mentions:{users:new Set()}, fetchReference:async()=>({author:{id:bot}})};

test("disabled defaults, explicit groups and Unicode preferences", () => {
  assert.equal(loadAutonomy({}).size,0);
  assert.equal(loadAutonomy(env).size,1);
  for (const change of [{channels:[groups.deepspace.futureChannel]}, {emoji:{warm:"<:fake:123>"}}, {channels:[]}]) {
    assert.equal(loadAutonomy({...env,AUTONOMY_KINS:JSON.stringify({[bot]:{...profile,...change}})}).size,0);
  }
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

test("skip bots, webhooks, DMs, missing permission, wrong scope, stale, ambiguous and unrelated messages", async () => {
  for (const change of [{author:{bot:true}}, {webhookId:"123"}, {guildId:null}, {guildId:other},
    {channelId:other}, {channel:{permissionsFor:()=>null}}, {createdTimestamp:0},
    {content:"<@"+bot+"> hello"}, {content:"thanks"}, {content:"<@"+bot+"> haha sorry"},
    {...reply,fetchReference:async()=>({author:{id:other}})}]) {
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
  assert.equal(log.mock.callCount(),1);
  assert.deepEqual(m.sent,[]);
});

test("persistent pause, simultaneous duplicates, restart, ten minute cooldown and rolling hourly cap", async t => {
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
  for(let i=0;i<4;i++){
    await age(11);
    await engine(pg).consider({...next,id:String(i)});
  }
  assert.equal(next.sent.length,3);
  await age(17);
  await engine(pg).consider({...next,id:"new"});
  assert.equal(next.sent.length,4);
  await pg.exec("UPDATE autonomy_control SET paused=true");
  await age(65);
  await engine(pg).consider({...next,id:"later"});
  assert.equal(next.sent.length,4);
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
