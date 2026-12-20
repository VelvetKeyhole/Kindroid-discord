const test=require("node:test");
const assert=require("node:assert/strict");
const {EventEmitter}=require("node:events");
const {ChannelType}=require("discord.js");
const {VoiceTurns,voices,addressed}=require("../dist/voiceTurns");
const [v,n]=voices.keys();
test("direct address vs discussion, personal follow-ups and one general winner",()=>{
  const turns=new VoiceTurns();
  const choose=(text,username="A")=>turns.choose([{username,text}],[v,n]);
  assert.equal(choose("Hey Niko, what do you think?"),n);
  assert.equal(choose("Can you help, Vincent?"),v);
  assert.equal(addressed("Vincent is making breakfast."),undefined);
  assert.equal(addressed("I was talking about Niko."),undefined);
  turns.record([{username:"A"}],n,"Sure");
  turns.record([{username:"B"}],v,"Okay");
  assert.equal(choose("What about Vincent?"),n);
  assert.equal(choose("Why?","B"),v);
  assert.equal(choose("How are you both?"),n);
  assert.equal(turns.banter(n,"I agree with Vincent."),undefined);
  assert.equal(turns.banter(n,"Vincent, what about you?"),v);
  turns.remove(n);assert.equal(choose("Really?"),v);
});

test("two authenticated clients share one receiver, transcript, playback floor and bounded banter",async t=>{
  const old=process.env.ELEVENLABS_API_KEY;
  process.env.ELEVENLABS_API_KEY="fixture";
  t.after(()=>{if(old===undefined)delete process.env.ELEVENLABS_API_KEY;else process.env.ELEVENLABS_API_KEY=old;});
  const path=require.resolve("@discordjs/voice"),real=require(path);
  const players=[],connections=new Map(),posts=[],calls=[],spoken=[];
  require.cache[path].exports={...real,
    createAudioPlayer:()=>{
      const p=Object.assign(new EventEmitter(),{state:{status:"idle"},stop(){p.state.status="idle";},
        play(){assert.ok(players.every(x=>x.state.status==="idle"));p.state.status="playing";}});
      players.push(p);return p;
    },createAudioResource:x=>x,entersState:async(p,status)=>{if(status==="idle")p.stop();}};
  const listening=require("../dist/listening");
  let mic;
  t.mock.method(listening,"listen",opts=>{
    assert.equal(mic,undefined);mic=opts;return ()=>{mic=undefined;};
  });
  const {coordinator}=require("../dist/voice");
  const join=opts=>{
    const c=Object.assign(new EventEmitter(),{state:{status:"ready"},joinConfig:opts,
      receiver:{},subscribe(){},destroy(){this.state.status="destroyed";},rejoin(p){Object.assign(opts,p);return true;}});
    connections.set(opts.group,c);return c;
  };
  const session=coordinator(new Set(["admin"]),join,async(code,context)=>{
    calls.push({code,context});
    return {type:"success",reply:code==="n"?"Vincent, what's cooking?":"Niko, what do you think?"};
  },async voice=>{spoken.push(voice);return {};});
  const clients=[];
  function actor(id,code){
    const client=Object.assign(new EventEmitter(),{user:{id}});
    clients.push(client);
    const room={id:"room",type:ChannelType.GuildVoice,viewable:true,joinable:true,speakable:true,
      members:new Map([["admin",{displayName:"Sam",user:{bot:false}}]]),
      send:async p=>{if(p.nonce)posts.push([id,p.content]);return {id:String(posts.length),edit:async()=>{}};}};
    return action=>session.handle({applicationId:id,client,guildId:"1543388507756691548",guild:{members:{}},
      memberPermissions:{has:()=>true},inCachedGuild:()=>true,user:{id:"admin"},
      member:{voice:{channel:room,channelId:"room"}},options:{getSubcommand:()=>action}},
      {sharedAiCode:code},code+"Voice");
  }
  const vin=actor(v,"v"),nik=actor(n,"n");
  await vin("join");await vin("listen");await nik("join");await nik("listen");
  assert.equal(mic.bot,v);assert.equal(connections.get(n).joinConfig.selfDeaf,true);
  assert.equal(connections.get(v).joinConfig.selfDeaf,false);
  assert.match(await nik("status"),/Receiver: Vincent/);
  const msg={guildId:"1543388507756691548",id:"123",channelId:"room",author:{bot:false,id:"42"},member:{displayName:"Lee"},content:"We made pasta"};
  for(const client of clients){
    client.emit("messageCreate",msg);
    client.emit("messageCreate",{...msg,id:"456",author:{bot:true},content:"Transcript echo"});
    client.emit("messageCreate",{...msg,id:"789",channelId:"other"});
  }
  assert.equal(calls.length,0);
  await mic.transcript("Sam","Hey Niko, how are you?");
  await mic.reply([{username:"Sam [1]",text:"Hey Niko, how are you?"}],new AbortController().signal);
  assert.deepEqual(calls.map(x=>x.code),["n","v"]);
  assert.deepEqual(spoken,["nVoice","vVoice"]);
  assert.equal(calls[1].context.at(-1).username,"Niko");
  assert.deepEqual(posts.map(x=>x[0]),[v,n,v]);
  assert.match(posts[0][1],/Sam/);assert.match(posts[1][1],/Niko/);assert.match(posts[2][1],/Vincent/);
  assert.equal(calls[0].context.length,2);
  assert.match(calls[0].context[0].username,/^Lee \[/);
  assert.equal(calls[0].context[0].text,msg.content);
  assert.equal(calls[1].context.length,3);
  players.forEach(p=>p.stop());
  await mic.reply([{username:"Sam [1]",text:"What did Vincent mean?"}],new AbortController().signal);
  assert.equal(calls[2].code,"n");
  assert.deepEqual(calls[2].context.map(x=>x.username).slice(1),["Sam [1]","Niko","Vincent","Sam [1]"]);
  await vin("leave");assert.equal(mic.bot,n);
  assert.match(await nik("status"),/Listening active/);
  await nik("stop");assert.equal(mic,undefined);
  assert.equal(connections.get(n).joinConfig.selfDeaf,true);
  await nik("leave");
  assert.ok(clients.every(c=>!c.listenerCount("messageCreate")));
});
