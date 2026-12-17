const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { Client, ClientUser, ActivityType } = require("discord.js");
const { PGlite } = require("@electric-sql/pglite");
const { vincent, eligible, selectActivity, formatActivity } = require("../dist/activities/library");
const { ActivityManager, settings, pilotProfiles } = require("../dist/activities/manager");
const { ActivityStore } = require("../dist/activities/store");

const minute = 60000, start = Date.UTC(2026, 11, 16, 18);
const config = settings({ACTIVITIES_ENABLED:"true", ACTIVITIES_PAUSED:"false", ACTIVITIES_TIMEZONE:"UTC"});
const live = {...config,dryRun:false}, unlocked = vincent;
const second = {...vincent,bot:"222222222222222222"};
function client(profile = vincent) {
  const updates = [];
  const user = {id:profile.bot, presence:{activities:[]}, setPresence({activities}) {
    this.presence.activities = activities;
    updates.push(activities);
  }};
  return { user, updates, ready:true, isReady(){return this.ready;} };
}
function logs(t) {
  const mock = t.mock.method(console,"info",()=>{});
  return reason => mock.mock.calls.map(c=>c.arguments).filter(args=>args.includes(reason));
}
function store() {
  return {mode:async()=>"rotate",read:async()=>undefined,reserve:async()=>true};
}

test("approved library serializes through real discord.js with no network or duplicate prefixes", () => {
  const c = new Client({intents:[]});
  c.user = new ClientUser(c,{id:vincent.bot,username:"fixture"});
  let packet;
  c.ws.broadcast = p => { packet=p.d; };
  assert.equal(vincent.library.length,21);
  assert.equal(vincent.dryRun,false);
  for(const a of vincent.library) {
    assert.ok(a.text.length < 60);
    c.user.setPresence({activities:[formatActivity(a)]});
    const [sent] = packet.activities;
    assert.notEqual(sent.type,ActivityType.Playing);
    const rendered = sent.type===ActivityType.Custom ? sent.state :
      (sent.type===ActivityType.Watching ? "Watching " : "Listening to ")+sent.name;
    assert.equal(rendered,a.text);
  }
  assert.throws(()=>formatActivity({...vincent.library[0],type:"Watching"}));
});

test("pilot permits only Vincent and exact VIN-12 across 19 clients and blocks repeats",async t=>{
  const events=logs(t);
  const profiles=pilotProfiles();
  assert.deepEqual(profiles.map(p=>p.bot),["1549286701933789214"]);
  const [pilot]=profiles;
  assert.equal(pilot.dryRun,false);
  assert.deepEqual(pilot.library.map(a=>a.id),["VIN-12"]);
  assert.equal(vincent.library.length,21);
  for(let h=0;h<24;h++) assert.deepEqual(eligible(pilot,h).map(a=>a.id),["VIN-12"]);
  const c=client();
  const others=Array.from({length:18},(_,i)=>client({bot:String(2000000000000000000n+BigInt(i))}));
  const manager=new ActivityManager(live,profiles,[...others,c],store(),()=>0,start);
  await manager.tick(start+6*minute);
  await manager.tick(start+367*minute);
  assert.deepEqual(c.updates,[[{type:ActivityType.Custom,name:"Custom Status",state:"Cleaning up the kitchen"}]]);
  assert.ok(others.every(other=>other.updates.length===0));
  assert.equal(events("client_matched").length,1);
  assert.equal(events("repeat_or_tone_blocked").length,1);
});

test("pilot global preview and database pause each prevent reservations and presence",async t=>{
  const events=logs(t), c=client();
  const pg=new PGlite();
  t.after(()=>pg.close());
  await pg.exec(readFileSync("migrations/activities.sql","utf8"));
  const db=new ActivityStore(pg);
  assert.equal(await db.mode(),"pause");
  await new ActivityManager(live,pilotProfiles(),[c],db,()=>0,start).tick(start+31*minute);
  assert.equal(events("pause").length,1);
  assert.equal(await db.read(vincent.bot),undefined);
  const mockStore=store();
  const reserve=t.mock.method(mockStore,"reserve");
  await new ActivityManager(config,pilotProfiles(),[c],mockStore,()=>0,start).tick(start+31*minute);
  assert.equal(reserve.mock.callCount(),0);
  assert.equal(events("would_set")[0][3],"VIN-12");
  assert.equal(c.updates.length,0);
});

test("villa capabilities and local hours restrict approved IDs", () => {
  const ids = (p,h)=>eligible(p,h).map(a=>a.id);
  assert.deepEqual(ids({...vincent,environment:"other"},18),[]);
  assert.deepEqual(ids({...vincent,capabilities:[]},18),[]);
  assert.ok(!ids(vincent,18).includes("VIN-05"));
  assert.ok(ids({...vincent,capabilities:["kitchen","leftovers"]},18).includes("VIN-05"));
  assert.ok(!ids(vincent,undefined).includes("VIN-01"));
  assert.ok(ids(vincent,17).includes("VIN-01"));
  assert.ok(!ids(vincent,21).includes("VIN-01"));
  assert.ok(ids(vincent,21).includes("VIN-21"));
  assert.ok(!ids(vincent,20).includes("VIN-14"));
  assert.ok(!ids({...vincent,capabilities:["villa"]},12).includes("VIN-13"));
});

test("weighted selection, history, no consecutive sarcasm, profanity spacing and safe exhaustion", () => {
  const first = vincent.library[0], next = {...vincent.library[1],weight:30};
  assert.equal(selectActivity(vincent,[first,next],[],()=>0.24),first);
  assert.equal(selectActivity(vincent,[first,next],[],()=>0.26),next);
  assert.equal(selectActivity(vincent,[first],[first.id]),undefined);
  assert.equal(selectActivity(vincent,[first,next],["VIN-12",first.id]),next);
  assert.equal(selectActivity(vincent,[vincent.library[2]],["VIN-08"]),undefined);
  assert.equal(selectActivity(vincent,[vincent.library[6]],["VIN-01","VIN-10"]),undefined);
  assert.equal(selectActivity(vincent,[],[]),undefined);
});

test("30 simulated days keep ordinary activities in the majority across changing local hours",()=>{
  let seed=21, now=start, history=[], total=0, ordinary=0, profane=0;
  const random=()=>((seed=(Math.imul(seed,1664525)+1013904223)>>>0)/2**32);
  while(now<start+30*1440*minute){
    const pool=eligible(vincent,new Date(now).getUTCHours());
    const a=selectActivity(vincent,pool,history,random);
    assert.ok(a);
    assert.notEqual(a.id,history[0]);
    assert.notEqual(a.id,"VIN-05");
    if(a.tone==="ordinary") ordinary++;
    if(a.tone==="profane") profane++;
    total++;
    history=[a.id,...history].slice(0,5);
    now+=(180+Math.floor(random()*181))*minute;
  }
  assert.ok(ordinary/total>0.55);
  assert.ok(profane/total<0.1);
});

test("disabled defaults, invalid variables and invalid profiles fail closed", async t => {
  const events=logs(t), c=client();
  assert.deepEqual(settings({}),{enabled:false,paused:true,dryRun:true,min:180,max:360,clock:undefined});
  for (const env of [{ACTIVITIES_DRY_RUN:"False"},{ACTIVITIES_MIN_MINUTES:"0"},
    {ACTIVITIES_MAX_MINUTES:"100"},{ACTIVITIES_TIMEZONE:"bad zone"}]) assert.throws(()=>settings(env));
  for(const p of [{...vincent,enabled:false},{...vincent,environment:"wrong"},
    {...vincent,library:[{...vincent.library[0],weight:-1}]},{...vincent,library:[]}]) {
    await new ActivityManager(config,[p],[c],undefined,()=>0,start).tick(start);
  }
  await new ActivityManager(settings({}),[vincent],[c]).tick();
  assert.equal(events("invalid_profile").length,3);
  assert.equal(events("would_set").length,0);
});

test("both dry-run locks independently prevent publication; unmatched Kins remain isolated",async t=>{
  const events=logs(t), c=client(), other=client(second);
  for(const [flags,p] of [[config,unlocked],[live,{...vincent,dryRun:true}]]) {
    const manager=new ActivityManager({...flags,clock:undefined},[p],[c,other],undefined,()=>0,start);
    await manager.tick(start);
    await manager.tick(start+179*minute);
    assert.equal(events("would_set").at(-1)[1],vincent.bot);
    await manager.tick(start+180*minute);
    manager.stop();
    await manager.tick(start+800*minute);
  }
  assert.equal(events("would_set").length,4);
  assert.equal(c.updates.length+other.updates.length,0);
  assert.ok(!JSON.stringify(events("[activities]")).includes("Preparing dinner"));
});

test("expired preview clears before a replacement when the rotation is due",async t=>{
  const events=logs(t), c=client();
  const m=new ActivityManager(config,[vincent],[c],undefined,()=>0,start);
  await m.tick(start);
  await m.tick(start+180*minute);
  assert.equal(events("would_clear").length,1);
  assert.equal(events("would_set").length,1);
  await m.tick(start+180*minute+30000);
  assert.equal(events("would_set").length,2);
  assert.equal(c.updates.length,0);
});

test("independent simultaneous clients rotate at opposite interval bounds and avoid repeats",async t=>{
  const events=logs(t), c=client(), d=client(second);
  const draws=[0,0,0,0.999999];
  const manager=new ActivityManager({...config,clock:undefined},[vincent,second],[c,d],undefined,()=>draws.shift()??0,start);
  await manager.tick(start);
  const previews=events("would_set");
  assert.deepEqual(previews.map(args=>Date.parse(args.at(-1))),[start+180*minute,start+360*minute]);
  await manager.tick(start+180*minute);
  assert.equal(events("would_set").length,3);
  assert.notEqual(events("would_set")[2][3],previews[0][3]);
  await manager.tick(start+360*minute);
  assert.equal(events("would_set").filter(a=>a[1]===second.bot).length,2);
});

test("disconnected clients wait; reconnection submits once; stale dinner clears without rapid replacement",async t=>{
  const events=logs(t), c=client();
  const m=new ActivityManager(live,[unlocked],[c],store(),()=>0,start);
  c.ready=false;
  await m.tick(start+6*minute);
  assert.equal(c.updates.length,0);
  c.ready=true;
  await m.tick(start+7*minute);
  await m.tick(start+8*minute);
  assert.equal(c.updates[0][0].state,"Preparing dinner");
  assert.equal(events("reconnected").length,1);
  await m.tick(start+180*minute);
  assert.deepEqual(c.updates[1],[]);
  await m.tick(start+187*minute);
  assert.equal(c.updates.length,3);
  assert.notDeepEqual(c.updates[2],c.updates[0]);
});

test("pause wins during reservation, disabled controls and unavailable storage never publish",async t=>{
  const events=logs(t), c=client();
  for (const persistence of [undefined,{...store(),mode:async()=>{throw Error("secret payload")}},
    {...store(),mode:async()=> "pause"}]) {
    await new ActivityManager(live,[unlocked],[c],persistence,()=>0,start).tick(start+6*minute);
  }
  let mode="rotate";
  const db={...store(),mode:async()=>mode,reserve:async()=>{mode="pause";return true;}};
  await new ActivityManager(live,[unlocked],[c],db,()=>0,start).tick(start+6*minute);
  await new ActivityManager({...live,paused:true},[unlocked],[c],store(),()=>0,start).tick(start+6*minute);
  assert.equal(c.updates.length,0);
  assert.ok(!JSON.stringify(events("[activities]")).includes("secret payload"));
  assert.equal(events("submission_cancelled").length,1);
});

test("external presence survives rotation and emergency clear; client errors stay isolated",async t=>{
  const events=logs(t), c=client(), d=client(second);
  let mode="rotate";
  const db={...store(),mode:async()=>mode};
  const manager=new ActivityManager(live,[unlocked,{...second,dryRun:false}],[c,d],db,()=>0,start);
  c.user.setPresence=()=>{throw Error("secret payload")};
  await manager.tick(start+6*minute);
  assert.equal(events("rotation_failed").length,1);
  assert.equal(d.updates.length,1);
  d.user.presence.activities=[{type:4,name:"Custom Status",state:"external"}];
  await manager.tick(start+187*minute);
  mode="clear";
  await manager.tick(start+188*minute);
  assert.equal(d.updates.length,1);
  assert.equal(d.user.presence.activities[0].state,"external");
});

test("separate persistent control starts paused, clears managed presence and survives restarts",async t=>{
  logs(t);
  const pg=new PGlite();
  t.after(()=>pg.close());
  const sql=readFileSync("migrations/activities.sql","utf8");
  await pg.exec(sql);
  const db=new ActivityStore(pg);
  assert.equal(await db.mode(),"pause");
  await pg.exec("UPDATE activity_control SET mode='rotate'");
  await pg.exec(sql);
  const c=client();
  const m=new ActivityManager({...live,clock:undefined},[unlocked],[c],db,()=>0,start);
  await m.tick(start);
  assert.equal(c.updates.length,0);
  await m.tick(start+5*minute);
  assert.equal(c.updates.length,1);
  const saved=await db.read(vincent.bot);
  assert.equal(await db.reserve(vincent.bot,saved,start+6*minute),false);
  await pg.exec("UPDATE activity_control SET mode='clear'");
  await m.tick(start+7*minute);
  assert.deepEqual(c.updates[1],[]);
  m.stop();
  await pg.exec("UPDATE activity_control SET mode='rotate'");
  const d=client();
  const restarted=new ActivityManager({...live,clock:undefined},[unlocked],[d],db,()=>0,start+8*minute);
  await restarted.tick(start+14*minute);
  assert.equal(d.updates.length,0);
  await restarted.tick(saved.due);
  assert.equal(d.updates.length,1);
  assert.notDeepEqual(d.updates[0],c.updates[0]);
});
