const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { Client, ClientUser, ActivityType } = require("discord.js");
const { PGlite } = require("@electric-sql/pglite");
const { vincent, eligible, selectActivity, formatActivity } = require("../dist/activities/library");
const { ActivityManager, settings, activityProfiles } = require("../dist/activities/manager");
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

test("all 19 activity profiles match authenticated IDs and rotate independently",async t=>{
  const events=logs(t), profiles=activityProfiles();
  const expected=new Map([
    ["1549286701933789214","VIN"],
    ["1544871543899684874","SYL"],
    ["1544918688434495568","RAF"],
    ["1544933840756277249","XAY"],
    ["1545232971546628126","ZAY"],
    ["1545618515250122822","CAL"],
    ["1547423114466566154","VAL"],
    ["1549465035066048722","KHA"],
    ["1549569676244287598","ADR"],
    ["1550315162291015781","ELI"],
    ["1554503966916739112","NIK"],
    ["1560261609274740777","RYU"],
    ["1560264232443056158","KIT"],
    ["1560265653758206022","ZAV"],
    ["1560266628745142294","RFL"],
    ["1565179790552604762","DAN"],
    ["1566677727313006654","CAR"],
    ["1580406409038929942","MAL"],
    ["1581536122679328790","ISA"],
  ]);
  assert.equal(profiles.length,19);
  assert.equal(new Set(profiles.flatMap(p=>p.library.map(a=>a.text))).size,291);
  const clients=profiles.map(client).reverse();
  // Keep both draws inside the same eligibility window, away from dinner expiry.
  const noon=Date.UTC(2026,11,16,12);
  const offers=[];
  const manager=new ActivityManager(live,profiles,clients,store(),()=>0,noon,(c,text)=>offers.push([c.user.id,text]));
  await manager.tick(noon+6*minute);
  await manager.tick(noon+187*minute);
  assert.equal(events("client_matched").length,19);
  assert.equal(events("submitted").length,38);
  for(const p of profiles)assert.equal(offers.filter(([id,text])=>id===p.bot&&p.library.some(a=>a.text===text)).length,2);
  for(const p of profiles){
    assert.equal(p.library.length,p===vincent?21:15);
    assert.ok(p.library.every(a=>a.id.startsWith(expected.get(p.bot)+"-")));
    const c=clients.find(c=>c.user.id===p.bot);
    const options=eligible(p,12);
    assert.deepEqual(c.updates,options.slice(0,2).map(a=>[formatActivity(a)]));
    assert.equal(expected.delete(p.bot),true);
  }
});

test("Vincent keeps the complete approved profile and unknown clients remain inactive",async t=>{
  const events=logs(t);
  const profiles=activityProfiles();
  assert.equal(vincent.bot,"1549286701933789214");
  assert.equal(profiles[0],vincent);
  assert.equal(vincent.dryRun,false);
  assert.deepEqual(vincent.library.map(a=>a.id),
    Array.from({length:21},(_,i)=>"VIN-"+String(i+1).padStart(2,"0")));
  for(let h=0;h<24;h++) {
    const options=eligible(vincent,h);
    assert.ok(!options.some(a=>a.id==="VIN-05"));
    const expected=15 + (h>=7 && h<20 ? 3 : 0) + (h>=17 ? 1 : 0);
    assert.equal(options.length,expected);
  }
  const c=client();
  const others=Array.from({length:18},(_,i)=>client({bot:String(2000000000000000000n+BigInt(i))}));
  const manager=new ActivityManager(live,profiles,[...others,c],store(),()=>0,start);
  await manager.tick(start+6*minute);
  await manager.tick(start+367*minute);
  await manager.tick(start+368*minute);
  assert.deepEqual(events("submitted").map(args=>args[3]),["VIN-01","VIN-02"]);
  assert.ok(others.every(other=>other.updates.length===0));
  assert.equal(events("client_matched").length,1);
});

test("full library global preview and database pause each prevent reservations and presence",async t=>{
  const events=logs(t), c=client();
  const pg=new PGlite();
  t.after(()=>pg.close());
  await pg.exec(readFileSync("migrations/activities.sql","utf8"));
  const db=new ActivityStore(pg);
  assert.equal(await db.mode(),"pause");
  await new ActivityManager(live,activityProfiles(),[c],db,()=>0,start).tick(start+31*minute);
  assert.equal(events("pause").length,1);
  assert.equal(await db.read(vincent.bot),undefined);
  const mockStore=store();
  const reserve=t.mock.method(mockStore,"reserve");
  await new ActivityManager(config,activityProfiles(),[c],mockStore,()=>0,start).tick(start+31*minute);
  assert.equal(reserve.mock.callCount(),0);
  assert.equal(events("would_set")[0][3],"VIN-01");
  assert.equal(c.updates.length,0);
});

// Seed only an isolated in-memory database with the state left by the pilot.
async function transition(t, due) {
  const pg = new PGlite();
  t.after(() => pg.close());
  await pg.exec(readFileSync("migrations/activities.sql", "utf8"));
  await pg.query("INSERT INTO activity_rotation VALUES ($1, ARRAY['VIN-12'], $2)", [vincent.bot, due]);
  const db = new ActivityStore(pg);
  const mode = value => pg.query("UPDATE activity_control SET mode=$1 WHERE singleton", [value]);
  return {db, mode};
}

test("paused deployment preserves VIN-12 and a future deadline; first due draw cannot repeat it", async t => {
  const events = logs(t), c = client();
  const due = start + 60 * minute;
  const {db, mode} = await transition(t, due);
  // Choose the midpoint of VIN-12's weighted range so ignoring history would fail this test.
  const options = eligible(vincent, 19);
  const index = options.findIndex(a => a.id === "VIN-12");
  const weight = list => list.reduce((sum, a) => sum + a.weight, 0);
  const draw = () => (weight(options.slice(0, index)) + options[index].weight / 2) / weight(options);
  assert.equal(selectActivity(vincent, options, [], draw).id, "VIN-12");
  const manager = new ActivityManager(live, activityProfiles(), [c], db, draw, start);
  await manager.tick(start + 31 * minute);
  assert.equal(events("pause").length, 1);
  await mode("rotate");
  await manager.tick(due - 1);
  assert.deepEqual(await db.read(vincent.bot), {history:["VIN-12"], due});
  assert.equal(c.updates.length, 0);
  await manager.tick(due);
  const saved = await db.read(vincent.bot);
  assert.equal(c.updates.length, 1);
  assert.notEqual(saved.history[0], "VIN-12");
  assert.deepEqual(saved.history, [events("submitted")[0][3], "VIN-12"]);
  assert.ok(saved.due >= due + 180 * minute && saved.due <= due + 360 * minute);
});

test("expired persisted deadline still respects startup delay when resumed early", async t => {
  logs(t);
  const {db, mode} = await transition(t, start - minute);
  const c = client();
  const manager = new ActivityManager(live, activityProfiles(), [c], db, () => 0, start);
  await manager.tick(start);
  await mode("rotate");
  await manager.tick(start + 5 * minute - 1);
  assert.equal(c.updates.length, 0);
  await manager.tick(start + 5 * minute);
  assert.equal(c.updates.length, 1);
});

test("a long pause skips missed rotations and competing managers reserve only once", async t => {
  const events = logs(t);
  const {db, mode} = await transition(t, start - minute);
  const clients = [client(), client()];
  const managers = clients.map(c => new ActivityManager(live, activityProfiles(), [c], db, () => 0, start));
  const now = start + 48 * 60 * minute;
  const tick = time => Promise.all(managers.map(manager => manager.tick(time)));
  await tick(now - minute);
  assert.deepEqual(await db.read(vincent.bot), {history:["VIN-12"], due:start-minute});
  await mode("rotate");
  // Both workers must see the same overdue row before either attempts the atomic upsert.
  const read = db.read.bind(db);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let readers = 0;
  t.mock.method(db, "read", async bot => {
    const snapshot = await read(bot);
    if (++readers === 2) release();
    await gate;
    return snapshot;
  });
  await tick(now);
  await tick(now + minute);
  assert.equal(events("reservation_denied").length, 1);
  assert.equal(events("submitted").length, 1);
  assert.equal(clients.flatMap(c => c.updates).length, 1);
  assert.deepEqual(await read(vincent.bot), {history:["VIN-01","VIN-12"], due:now+180*minute});
});

test("after restart, matching VIN-12 history alone never authorizes overwriting or clearing a presence", async t => {
  const events = logs(t), c = client();
  const {db, mode} = await transition(t, start);
  const existing = formatActivity(vincent.library.find(a => a.id === "VIN-12"));
  c.user.presence.activities = [existing];
  const manager = new ActivityManager(live, activityProfiles(), [c], db, () => 0, start);
  await mode("rotate");
  await manager.tick(start + 6 * minute);
  assert.equal(events("external_activity_preserved").length, 1);
  await mode("clear");
  await manager.tick(start + 7 * minute);
  assert.deepEqual(c.updates, []);
  assert.deepEqual(c.user.presence.activities, [existing]);
  assert.deepEqual(await db.read(vincent.bot), {history:["VIN-12"], due:start});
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

test("90 simulated days preserve tone, intervals and history across restarts, pauses and outages",async t=>{
  logs(t);
  let seed=21, total=0, ordinary=0, profane=0;
  const random=()=>((seed=(Math.imul(seed,1664525)+1013904223)>>>0)/2**32);
  let saved={history:["VIN-12"],due:start}, mode="pause", manager, c;
  const db={
    mode:async()=>mode,
    read:async()=>saved,
    reserve:async(bot,next)=>{saved=next;return true;}
  };
  const day=1440*minute;
  for(let elapsed=0;elapsed<90*day;elapsed+=15*minute){
    const now=start+elapsed;
    if(elapsed%(7*day)===0){
      manager?.stop();
      c=client();
      manager=new ActivityManager(live,activityProfiles(),[c],db,random,now);
    }
    mode=elapsed%(11*day)<6*60*minute ? "pause" : "rotate";
    c.ready=elapsed%(5*day)>=90*minute;
    const before=saved;
    await manager.tick(now);
    if(saved===before) continue;
    assert.equal(mode,"rotate");
    assert.ok(c.ready && now>=before.due);
    assert.ok(saved.due-now>=180*minute && saved.due-now<=360*minute);
    const a=eligible(vincent,new Date(now).getUTCHours()).find(a=>a.id===saved.history[0]);
    assert.ok(a);
    assert.deepEqual(c.updates.at(-1),[formatActivity(a)]);
    assert.deepEqual(saved.history,[a.id,...before.history].slice(0,5));
    assert.notEqual(a.id,before.history[0]);
    assert.notEqual(a.id,"VIN-05");
    const previous=before.history.map(id=>vincent.library.find(item=>item.id===id));
    if(a.tone!=="ordinary") assert.equal(previous[0].tone,"ordinary");
    if(a.tone==="profane") assert.ok(previous.every(item=>item.tone!=="profane"));
    if(a.tone==="ordinary") ordinary++;
    if(a.tone==="profane") profane++;
    total++;
  }
  assert.ok(total>350);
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
