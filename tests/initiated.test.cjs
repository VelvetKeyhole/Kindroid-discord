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
  assert.equal(await decide(config,bot,{message,reply},async(code,context)=>{
    assert.equal(code,"mock");
    assert.equal(context[0].text,message.content);
    assert.equal(context[1].text,reply);
    return {type:"success",reply:'{"scene":"Baking together"}'};
  }),"Baking together");
  const diagnostics=[];
  for(const value of ["SKIP","plain dialogue","{}"])
    assert.equal(await decide(config,bot,undefined,async(_,context)=>{
      assert.equal(context.length,1);
      assert.match(context[0].text,/alone/);
      return {type:"success",reply:value};
    },reason=>diagnostics.push(reason)),undefined);
  await decide(config,bot,undefined,async()=>({type:"rate_limited"}),reason=>diagnostics.push(reason));
  assert.deepEqual(diagnostics,["declined","invalid_format","invalid_scene","rate_limited"]);
});
