const test=require("node:test");
const assert=require("node:assert/strict");
const {EventEmitter}=require("node:events");
const {PassThrough}=require("node:stream");
const Opus=require("opusscript");
const {listen}=require("../dist/listening");
const {voicePilot}=require("../dist/voice");
const {ChannelType}=require("discord.js");
const tick=()=>new Promise(resolve=>setImmediate(resolve));

test("per-speaker audio, silence, overlapping turns, stale replies and clean stop",async t=>{
  const speaking=new EventEmitter(),streams=new Map();
  const receiver={speaking,subscribe(id){const stream=new PassThrough({objectMode:true});streams.set(id,stream);return stream;}};
  const replies=[],clips=[],publicLines=[];
  let available=true;
  const stop=listen({receiver,bot:"self",available:()=>available,
    member:id=>id==="unknown"?undefined:{bot:id==="bot",name:"Sam"},
    transcript:async(name,text)=>publicLines.push({name,text}),
    recognize:async audio=>{clips.push(audio);return "Hello";},
    reply:async(lines,signal)=>replies.push({lines,signal})});
  const codec=new Opus(16000,1,Opus.Application.VOIP);
  t.after(()=>{stop();codec.delete();});
  const start=id=>speaking.emit("start",id);
  for(const id of ["self","bot","unknown"])start(id);
  assert.equal(streams.size,0);
  function audio(id,volume){
    start(id); start(id);
    for(let j=0;j<10;j++){
      const frame=Buffer.alloc(640);
      for(let n=0;n<320;n++)frame.writeInt16LE(Math.round(volume*Math.sin(n*0.25)),n*2);
      streams.get(id).write(codec.encode(frame,320));
    }
    streams.get(id).end();
  }
  audio("a",0);await tick();
  assert.equal(clips.length,0);
  audio("a",8000);audio("b",8000);await tick();
  assert.equal(clips.length,2);
  assert.ok(clips.every(b=>b.every(x=>!x)));
  assert.equal(replies.length,1);
  assert.deepEqual(publicLines,[{name:"Sam",text:"Hello"},{name:"Sam",text:"Hello"}]);
  assert.equal(replies[0].lines.length,2);
  assert.notEqual(replies[0].lines[0].username,replies[0].lines[1].username);
  available=false;start("c");assert.ok(!streams.has("c"));
  available=true;start("c");assert.ok(replies[0].signal.aborted);
  stop();assert.ok(streams.get("c").destroyed);
  assert.equal(speaking.listenerCount("start"),0);
});

test("decoded microphone speech reports missing STT permission privately and never calls Kindroid on rejection",async t=>{
  const speaking=new EventEmitter(),stream=new PassThrough({objectMode:true});
  let report="";
  const warn=t.mock.method(console,"warn",()=>{});
  const reply=t.mock.fn(async()=>{});
  const recognize=t.mock.fn(async()=>{
    throw {statusCode:401,body:{detail:{status:"missing_permissions",message:"private fixture"}}};
  });
  const subscribe=t.mock.fn(()=>stream);
  const stop=listen({receiver:{speaking,subscribe},bot:"pilot",member:()=>({name:"Speaker",bot:false}),
    available:()=>true,reply,recognize,report:s=>{report=s;}});
  const codec=new Opus(16000,1,Opus.Application.VOIP);
  t.after(()=>{stop();codec.delete();});
  speaking.emit("start","admin-id");
  const frame=Buffer.alloc(640);
  for(let n=0;n<320;n++)frame.writeInt16LE(Math.round(8000*Math.sin(n*0.25)),n*2);
  for(let j=0;j<10;j++)stream.write(codec.encode(frame,320));
  stream.end();await tick();
  assert.equal(subscribe.mock.calls[0].arguments[0],"admin-id");
  assert.equal(recognize.mock.calls[0].arguments[0].length,6400);
  assert.equal(reply.mock.callCount(),0);
  assert.match(report,/401.*Speech to Text/);
  assert.doesNotMatch(warn.mock.calls[0].arguments.join(" ")+report,/private fixture/);
});

test("notice precedes capture, manual stop and disconnect restore listening off",async t=>{
  const old=process.env.ELEVENLABS_API_KEY;
  process.env.ELEVENLABS_API_KEY="mock";
  t.after(()=>{if(old===undefined)delete process.env.ELEVENLABS_API_KEY;else process.env.ELEVENLABS_API_KEY=old;});
  const id=process.env.VOICE_BOT_ID||"1549286701933789214";
  const speaking=new EventEmitter(),events=[];
  const c=Object.assign(new EventEmitter(),{state:{status:"ready"},subscribe(){},receiver:{speaking},
    rejoin(opts){events.push(opts.selfDeaf);Object.assign(this.joinConfig,opts);return true;}});
  const channel={id:"room",type:ChannelType.GuildVoice,viewable:true,joinable:true,speakable:true,
    send:async()=>{events.push("notice");return {edit:async s=>events.push(s.includes(" ON.")?"on":"off")};}};
  const client=Object.assign(new EventEmitter(),{user:{id}});
  const {handle}=voicePilot({},new Set(["owner"]),"mock",opts=>{c.joinConfig=opts;return c;});
  const run=action=>handle({client,applicationId:id,guildId:"1543388507756691548",guild:{members:{}},
    memberPermissions:{has:()=>true},inCachedGuild:()=>true,user:{id:"owner"},
    member:{voice:{channel,channelId:"room"}},options:{getSubcommand:()=>action}});
  await run("join");assert.equal(speaking.listenerCount("start"),0);
  const starting=run("listen");
  assert.match(await run("status"),/Listening starting/);
  await starting;await run("listen");
  assert.match(await run("status"),/Listening active/);
  assert.deepEqual(events,["notice",false,"on"]);
  assert.equal(speaking.listenerCount("start"),1);
  await run("stop");assert.deepEqual(events,["notice",false,"on","off",true]);
  await run("listen");
  client.emit("voiceStateUpdate",{channelId:null},{guild:{id:"1543388507756691548"},channelId:"room",id:"new"});
  assert.equal(speaking.listenerCount("start"),0);
  await run("listen");c.emit("disconnected");
  assert.equal(speaking.listenerCount("start"),0);
  assert.match(await run("status"),/Listening off/);
});
