const test=require("node:test");
const assert=require("node:assert/strict");
const {decide,directPartner}=require("../dist/selfies/initiated");
const {selfieRoster}=require("../dist/selfies/roster");
test("direct human only, shared-character decision or abstention",async()=>{
  const bot="1549286701933789214";
  assert.equal(selfieRoster.size,18);
  const message={content:"Let's bake!",author:{id:"human"},guildId:"1543388507756691548",
    channelId:selfieRoster.get(bot).channel,type:0,createdTimestamp:Date.now(),
    mentions:{users:new Set([bot]),roles:new Set()}};
  const reply="Get the flour.";
  assert.equal(directPartner(message,bot,reply),"human");
  for(const patch of [{author:{bot:true}},{webhookId:"x"},{channelId:"other"},{reference:{}},
    {mentions:{...message.mentions,users:new Set([bot,"other"])}}])
    assert.equal(directPartner({...message,...patch},bot,reply),undefined);
  const config={sharedAiCode:"mock",enableFilter:false};
  assert.deepEqual(await decide(config,bot,{message,reply},async(code,context)=>{
    assert.equal(code,"mock");
    assert.equal(context[0].text,message.content);
    assert.equal(context[1].text,reply);
    return {type:"success",reply:'{"scene":"Baking together"}'};
  }),{scene:"Baking together",direction:"",caption:undefined});
  for(const caption of [null,42,"","@everyone","x".repeat(2001),"No witnesses."]){
    const photo=await decide(config,bot,undefined,async()=>({type:"success",reply:JSON.stringify({scene:"Baking",caption})}));
    assert.equal(photo.scene,"Baking");
    assert.equal(photo.caption,caption==="No witnesses."?caption:undefined);
  }
  const fenced=await decide(config,bot,{message,reply},async()=>({type:"success",reply:'```json\n{"scene":"laughing over coffee"}\n```'}));
  assert.equal(fenced.scene,"laughing over coffee");
  const diagnostics=[];
  for(const value of ["SKIP","SKIP.","plain dialogue","{}"])
    assert.equal(await decide(config,bot,undefined,async(_,context)=>{
      assert.equal(context.length,1);
      assert.match(context[0].text,/alone/);
      return {type:"success",reply:value};
    },reason=>diagnostics.push(reason)),undefined);
  await decide(config,bot,undefined,async()=>({type:"rate_limited"}),reason=>diagnostics.push(reason));
  assert.deepEqual(diagnostics,["declined","declined","invalid_format","invalid_scene","rate_limited"]);
});

test("independent solo decisions and unsampled direct social delivery",async t=>{
  const {startPhotos,offerSolo,offerSocial}=require("../dist/selfies/initiated");
  const [a,b]=selfieRoster.keys();
  const guildId="1543388507756691548";
  const posts=[],completed=[],offers=[];
  const gallery="111111111111111111";
  let eliminated=false,partner;
  const env={...process.env};
  process.env.BEYOND_THE_VILLA_CHANNEL_ID=gallery;
  t.after(()=>{process.env=env;});
  process.env.OPENAI_API_KEY="mock";
  process.env.KINDROID_INFER_URL="https://api.kindroid.ai/v1/discord-bot";
  const accounts=[a,b].map(id=>({config:{sharedAiCode:id},client:{user:{id},isReady:()=>true,
    channels:{cache:{get:channel=>({type:0,guildId,guild:{roles:{everyone:{}}},
      permissionOverwrites:{cache:new Map([[guildId,{deny:{has:p=>p!==64n},allow:{bitfield:0n}}],[id,{deny:{has:()=>false},allow:{has:()=>true,bitfield:0n}}]])},permissionsFor:()=>({has:()=>true,any:()=>false}),
      send:async payload=>{assert.deepEqual(payload.allowedMentions.parse,[]);posts.push([channel,payload.files[0].metadata,payload.content]);return {createdAt:new Date()};}})}}}}));
  const db={connect:async()=>({query(){},release(){}}),query:async(sql,args)=>{
    if(sql.startsWith("SELECT bot_id FROM selfie_private.eliminated_islanders"))return {rows:eliminated?[{bot_id:a}]:[]};
    if(sql.includes("villa_couples"))return {rows:partner?[{partner,revision:1,other_revision:1}]:[]};
    if(sql.includes("FROM held"))return {rows:[{reason:"eligible"}]};
    if(sql.includes("proactive_control"))return {rowCount:1};
    return {rows:args.slice(0,2).filter(Boolean).map(bot_id=>({bot_id,revision:1}))};
  }};
  t.mock.method(require("../dist/kindroidAPI"),"callKindroidAI",async(code,context)=>{
    offers.push(code);
    if(context.length===1)assert.match(context[0].text,/painting/);
    const solo=context.length===1;
    return {type:"success",reply:code===b?"SKIP":JSON.stringify({scene:"painting",
      styling:solo?"indigo linen, hair swept back":"yellow apron",
      environment:solo?"rooftop at dusk":"sunlit workshop",
      camera:solo?"low angle full length":"over the shoulder",
      caption:solo?"Found my muse.":"You owe me a clean apron."})};
  });
  t.mock.method(require("../dist/selfies/generation"),"generateSelfie",async(_,key,id,req)=>{
    if(req.kind==="couple")assert.equal(req.companions[0].bot,b);
    assert.equal(req.details,"painting");
    assert.equal(req.direction,req.kind!=="social"
      ?"Styling: indigo linen, hair swept back\nEnvironment: rooftop at dusk\nCamera: low angle full length"
      :"Styling: yellow apron\nEnvironment: sunlit workshop\nCamera: over the shoulder");
    return {attachment:Buffer.from("fixture"),metadata:[id,req.kind,req.requester]};
  });
  t.mock.method(require("../dist/selfies/members"),"finishDelivery",async(_,id,ok)=>completed.push(ok));
  startPhotos(accounts,db,Buffer.alloc(32));
  await Promise.all(accounts.map(({client})=>offerSolo(client,"painting")));
  t.mock.method(Math,"random",()=>0.99);
  const channelId=selfieRoster.get(a).channel;
  await offerSocial({client:accounts[0].client,id:"123",author:{id:"human"},guildId,channelId,type:0,
    content:"Let's paint",createdTimestamp:Date.now(),mentions:{roles:new Set(),users:new Set([a])}},"Sure");
  assert.deepEqual(offers,[a,b,a]);
  assert.deepEqual(posts,[[channelId,[a,"solo",a],"Found my muse."],[channelId,[a,"social","human"],"You owe me a clean apron."]]);
  assert.deepEqual(completed,[true,true]);
  eliminated=true;
  await offerSolo(accounts[0].client,"painting");
  assert.deepEqual(posts[2],[gallery,[a,"solo",a],"Found my muse."]);
  await offerSocial({client:accounts[0].client,id:"124",author:{id:"human"},guildId,channelId,type:0,
    content:"Let's paint",createdTimestamp:Date.now(),mentions:{roles:new Set(),users:new Set([a])}},"Sure");
  assert.equal(posts.length,3);
  assert.equal(offers.length,4);
  delete process.env.BEYOND_THE_VILLA_CHANNEL_ID;
  await offerSolo(accounts[0].client,"painting");
  assert.equal(offers.length,4);
  assert.equal(posts.length,3);
  eliminated=false;
  const ordinary={client:accounts[1].client,id:"125",author:{id:"human"},guildId,channelId,type:0,
    content:"Carl, that made me laugh",createdTimestamp:Date.now(),mentions:{roles:new Set(),users:new Set()}};
  await offerSocial(ordinary,"Right?");
  assert.equal(offers.at(-1),b);
  assert.equal(posts.length,3);
  const reply={...ordinary,type:19,content:"Haha, same!",reference:{channelId,messageId:"prior"},
    mentions:{...ordinary.mentions,repliedUser:{id:b}},
    channel:{messages:{cache:new Map([["prior",{author:{id:b},content:"painting with you"}]])}}};
  await offerSocial(reply);
  assert.deepEqual(offers.slice(4),[b,b]);
  assert.equal(posts.length,3);
  partner=b;
  await offerSolo(accounts[0].client,"painting");
  assert.deepEqual(posts.at(-1),[channelId,[a,"couple",a],"Found my muse."]);
  assert.equal(directPartner({...ordinary,content:"Carl and Vincent"} ,b,"Hey"),undefined);
});
