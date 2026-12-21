import {Client,DefaultRestOptions} from "discord.js";
import {setTimeout as sleep} from "node:timers/promises";

type Transport=typeof DefaultRestOptions.makeRequest;

// Never log the URL, query, request body, headers or Discord error message.
function category(path:string){
  if(path.includes("/interactions/"))return "interaction_callback";
  if(path.includes("/webhooks/"))return "webhook";
  if(path.includes("/commands"))return "commands";
  if(path.includes("/gateway"))return "gateway";
  if(path.includes("/members/"))return "member";
  if(path.includes("/reactions/"))return "reaction";
  if(path.includes("/messages"))return "messages";
  if(path.includes("/typing"))return "typing";
  if(path.includes("/channels/"))return "channel";
  if(path.includes("/guilds/"))return "guild";
  return "other";
}

export class DiscordTraffic {
  private blocks=new Map<string,number>();
  private sharedUntil=0;
  private release=0;
  private counts:Record<string,number>={};
  constructor(private now=Date.now,private wait:(ms:number)=>Promise<void>=sleep){}
  flush(){
    if(Object.keys(this.counts).length) console.info("[discord] rest",new Date(this.now()).toISOString(),JSON.stringify(this.counts));
    this.counts={};
  }
  private until(bot:string){return Math.max(this.sharedUntil,this.blocks.get(bot)??0);}
  async before(bot:string,callback=false){
    while(this.until(bot)>this.now()){
      if(callback)throw Error("Discord callback unavailable during restriction");
      await this.wait(this.until(bot)-this.now());
    }
  }
  transport(bot:string,send:Transport=DefaultRestOptions.makeRequest):Transport{
    return async (url,options)=>{
      const route=category(new URL(url).pathname);
      const callback=route==="interaction_callback";
      await this.before(bot,callback);
      // Space the initial recovery wave only. Normal requests use the SDK's own buckets.
      if(!callback && this.sharedUntil && this.now()<this.sharedUntil+10000){
        const at=Math.max(this.release,this.now());
        this.release=at+100;
        if(at>this.now())await this.wait(at-this.now());
        await this.before(bot);
      }
      if(options.signal?.aborted)throw Error("Discord request cancelled");
      const key=String(options.method??"GET")+"_"+route;
      this.counts[key]=(this.counts[key]??0)+1;
      const response=await send(url,options);
      const {status,headers}=response;
      if(status<400)return response;
      const scope=headers.get("x-ratelimit-scope");
      const bucket=headers.has("x-ratelimit-bucket");
      // discord.js handles 429s via headers. Some edges supply retry_after only in JSON.
      const info=status===429?await response.json().catch(()=>null) as
        {global?:boolean;retry_after?:number;code?:number;message?:string}|null:null;
      const global=headers.has("x-ratelimit-global") || info?.global===true;
      const retry=Math.max(Number(headers.get("retry-after"))||0,Number(info?.retry_after)||0);
      const reset=Number(headers.get("x-ratelimit-reset-after"));
      const ms=Math.ceil(Math.max(retry||0,reset||0)*1000);
      if(status===429 && !scope && !global && !bucket && ms>=3000){
        const until=this.now()+ms;
        this.blocks.set(bot,Math.max(this.blocks.get(bot)??0,until));
        // Two independent clients with the same unscoped expiry suggest an edge restriction.
        if([...this.blocks].some(([id,end])=>id!==bot && end>this.now() && Math.abs(end-until)<2000))
          this.sharedUntil=Math.max(this.sharedUntil,until,...this.blocks.values());
      }
      console.warn("[discord] http",new Date(this.now()).toISOString(),bot,key,status,
        JSON.stringify({scope:scope??"unknown",bucket,global,retry,reset,remaining:headers.get("x-ratelimit-remaining"),
          code:typeof info?.code==="number"?info.code:undefined,explicitBlock:/temporarily blocked|being blocked|cloudflare/i.test(info?.message??""),
          cloudflareEdge:headers.has("cf-ray"),sharedUntil:this.sharedUntil>this.now()?this.sharedUntil:undefined}));
      if(status===429){
        this.flush();
        if(!retry && !reset)throw Error("Discord 429 without retry duration");
        if(Number(headers.get("retry-after"))===retry && retry>0 && (!global || headers.has("x-ratelimit-global")))return response;
        const normalized=new Headers(headers);
        normalized.set("retry-after",String(retry||reset));
        if(global)normalized.set("x-ratelimit-global","true");
        return {...response,status,headers:normalized,ok:false};
      }
      return response;
    };
  }
}

export const traffic=new DiscordTraffic();
setInterval(()=>traffic.flush(),60000).unref();

export function observeDiscord(client:Client,bot:string){
  // Wait before the SDK starts its network timeout. Internal retries also pass through transport.
  const queue=client.rest.queueRequest.bind(client.rest);
  client.rest.queueRequest=async request=>{
    await traffic.before(bot,request.fullRoute.startsWith("/interactions/"));
    return queue(request);
  };
  const state=(event:string,code?:number)=>console.info("[discord] gateway",new Date().toISOString(),client.user?.id??bot,event,code??"");
  client.on("shardReady",()=>state("ready"));
  client.on("shardDisconnect",event=>state("disconnect",event.code));
  client.on("shardReconnecting",()=>state("reconnecting"));
  client.on("shardResume",()=>state("resumed"));
  client.on("shardError",()=>state("error"));
}

export async function startupBatch<T,R>(items:T[],start:(item:T)=>Promise<R>){
  const results:R[]=[];
  let next=0;
  async function worker(){
    while(next<items.length){
      const i=next++;
      results[i]=await start(items[i]);
    }
  }
  await Promise.all(Array.from({length:Math.min(3,items.length)},worker));
  return results;
}

// One guild command snapshot per authenticated client/guild during startup.
// Never share command IDs across applications.
type Guild=import("discord.js").Guild;
const snapshots=new WeakMap<Guild,ReturnType<typeof commandList>>();
let fetching=0;
const waiting:Array<()=>void>=[];
async function commandList(guild:Guild){
  if(fetching>=3)await new Promise<void>(resolve=>waiting.push(resolve));
  else fetching++;
  try{return await guild.commands.fetch();}
  finally{const wake=waiting.shift();if(wake)wake();else fetching--;}
}
export async function ensureCommand(guild:Guild,data:ReturnType<import("discord.js").SlashCommandBuilder["toJSON"]>){
  let list=snapshots.get(guild);
  if(!list){
    list=commandList(guild);
    snapshots.set(guild,list);
    void list.catch(()=>snapshots.delete(guild));
  }
  const existing=(await list).find(c=>c.name===data.name && c.type===1);
  if(!existing)return guild.commands.create(data);
  const same=existing.equals({...data,default_member_permissions:data.default_member_permissions??null,id:existing.id,
    application_id:existing.applicationId,version:existing.version,type:1},true);
  return same?existing:guild.commands.edit(existing.id,data);
}
