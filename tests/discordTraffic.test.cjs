const test=require("node:test");
const assert=require("node:assert/strict");
const {Client,REST}=require("discord.js");
const {DiscordTraffic,ensureCommand}=require("../dist/discordTraffic");
const {initializeAllBots,shutdownAllBots}=require("../dist/discordManager");
const turn=()=>new Promise(resolve=>setImmediate(resolve));

test("19 connections, concurrent startup requests deduplicate; shard recovery does not log in again",async t=>{
  let count=0,active=0,peak=0;
  t.mock.method(Client.prototype,"login",async function(){
    this.user={id:String(++count)};
    peak=Math.max(peak,++active);
    await turn();active--;
  });
  t.mock.method(Client.prototype,"destroy",async()=>{});
  const configs=Array.from({length:19},(_,i)=>({id:"bot"+i}));
  const [clients]=await Promise.all([initializeAllBots(configs),initializeAllBots(configs)]);
  assert.equal(clients.length,19);
  for(const c of clients){c.emit("shardReconnecting",0);c.emit("shardResume",0,1);}
  assert.equal(count,19);assert.equal(peak,3);
  await shutdownAllBots();
});

test("one snapshot per app, at most three simultaneous fetches, no redundant writes",async()=>{
  let reads=0,writes=0,active=0,peak=0;
  const guilds=Array.from({length:19},()=>({commands:{
    fetch:async()=>{reads++;peak=Math.max(peak,++active);await turn();active--;
      return ["voice","memory","selfie"].map(name=>({name,type:1,equals:()=>true}));},
    create:async()=>writes++,edit:async()=>writes++
  }}));
  await Promise.all(guilds.flatMap(g=>["voice","memory","selfie"].map(name=>ensureCommand(g,{name}))));
  assert.equal(reads,19);assert.equal(writes,0);assert.equal(peak,3);
});

test("matching unscoped 429s gate concurrent uploads through expiry and stagger recovery; callbacks never queue",async()=>{
  let now=10000;
  const pending=[],sent=[];
  const gate=new DiscordTraffic(()=>now,ms=>new Promise(resolve=>pending.push({at:now+ms,resolve})));
  const url="https://discord.com/api/v10/channels/123/messages";
  const options={method:"POST"};
  const blocked=async()=>new Response("{}",{status:429,headers:{"Retry-After":"2812"}});
  await Promise.all(["a","b"].map(id=>gate.transport(id,blocked)(url,options)));
  await assert.rejects(gate.before("c",true));
  const done=Promise.all(["a","b","c"].map(id=>gate.transport(id,async()=>{
    sent.push(now);return new Response("{}")})(url,options)));
  await turn();assert.deepEqual(sent,[]);
  while(pending.length){
    now=Math.min(...pending.map(x=>x.at));
    for(const item of pending.splice(0)){if(item.at===now)item.resolve();else pending.push(item);}
    await turn();
  }
  await done;
  assert.deepEqual(sent,[2822000,2822100,2822200]);
});

test("JSON-only retry_after is passed to the library without disclosing the error text",async()=>{
  const gate=new DiscordTraffic();
  const response=await gate.transport("a",async()=>new Response('{"retry_after":3194}',{status:429}))("https://discord.com/api/v10/gateway/bot",{});
  assert.equal(response.headers.get("retry-after"),"3194");
  await assert.rejects(gate.before("a",true));
  await gate.before("b",true);
});

test("discord.js handles scoped 429 and retries once, no unrelated bot block",async()=>{
  const gate=new DiscordTraffic();
  const times=[];
  const rest=new REST({makeRequest:gate.transport("a",async()=>{
    times.push(Date.now());
    return times.length===1?new Response("{}",{status:429,headers:{"Retry-After":"0.05","X-RateLimit-Scope":"user"}})
      :new Response('{"ok":true}',{headers:{"Content-Type":"application/json"}});
  })});
  const result=await rest.get("/channels/123456789012345678/messages",{auth:false});
  assert.equal(result.ok,true);assert.equal(times.length,2);
  assert.ok(times[1]-times[0]>=49);
  await gate.before("b",true);
});
