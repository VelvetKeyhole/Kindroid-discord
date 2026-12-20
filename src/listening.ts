import {EndBehaviorType,VoiceReceiver} from "@discordjs/voice";
import {createHash} from "node:crypto";
import Opus from "opusscript";
import type {ConversationMessage} from "./types";

export async function transcribe(pcm:Buffer,signal:AbortSignal) {
  const {ElevenLabsClient}=await import("@elevenlabs/elevenlabs-js");
  signal.throwIfAborted();
  const client=new ElevenLabsClient({apiKey:process.env.ELEVENLABS_API_KEY});
  const result=await client.speechToText.convert({
    modelId:"scribe_v2",file:new File([new Uint8Array(pcm)],"turn.pcm"),
    fileFormat:"pcm_s16le_16",tagAudioEvents:false
  },{abortSignal:signal,maxRetries:0,timeoutInSeconds:20});
  return "text" in result ? result.text.trim() : "";
}

// Never forward SDK exception text, headers, audio or transcripts to Discord or logs.
export function transcriptionFailure(error:unknown) {
  const e=error as {statusCode?:number;body?:{detail?:{status?:string;code?:string;message?:string}}};
  const detail=e?.body?.detail;
  const code=detail?.status??detail?.code;
  const status=e?.statusCode;
  if(status===401 || status===403){
    if(code==="missing_permissions" || code==="missing_permission" || /missing.*permission/i.test(detail?.message??""))
      return `ElevenLabs HTTP ${status}. Enable Speech to Text on the API key.`;
    if(code==="quota_exceeded") return "ElevenLabs quota exhausted.";
    return `ElevenLabs HTTP ${status}. Check API key and transcription access.`;
  }
  if(status===429) return "ElevenLabs transcription rate limited.";
  if(status===422 || status===400) return "ElevenLabs rejected the audio or request format.";
  return "Transcription unavailable.";
}

export function speakerName(name:string,id:string){
  return name+" ["+createHash("sha256").update(id).digest("hex").slice(0,12)+"]";
}

type Speaker={name:string;bot:boolean};
type Options={
  receiver:VoiceReceiver;
  bot:string;
  member:(id:string)=>Speaker|undefined;
  available:()=>boolean;
  reply:(lines:ConversationMessage[],signal:AbortSignal)=>Promise<void>;
  transcript?:(name:string,text:string)=>Promise<void>;
  recognize?:typeof transcribe;
  report?:(message:string)=>void;
};

// One receiver per room. Group overlapping utterances into a single conversational turn.
export function listen({receiver,bot,member,available,reply,report,transcript,recognize=transcribe}:Options) {
  const active=new Map<string,()=>void>();
  const pending=new Set<Promise<ConversationMessage|undefined>>();
  let controller=new AbortController();
  let stopped=false;
  function human(id:string) {
    const user=member(id);
    return id!==bot && user && !user.bot ? user : undefined;
  }
  async function flush() {
    const signal=controller.signal;
    const count=pending.size;
    const lines=await Promise.all(pending);
    if(pending.size!==count) return;
    if(stopped || signal.aborted || active.size || !pending.size) return;
    pending.clear();
    const valid=lines.filter((line):line is ConversationMessage=>!!line);
    if(valid.length && available()) await reply(valid,signal);
  }
  function start(id:string) {
    if(stopped || !human(id) || active.has(id) || !available()) return;
    // New speech supersedes a reply still being prepared. Keep overlapping transcriptions.
    if(!pending.size && !active.size) {
      controller.abort();
      controller=new AbortController();
    }
    const signal=controller.signal;
    const decoder=new Opus(16000,1,Opus.Application.VOIP);
    const stream=receiver.subscribe(id,{end:{behavior:EndBehaviorType.AfterInactivity,duration:850}});
    const frames:Buffer[]=[];
    let length=0,voiced=0;
    const discard=()=>{for(const frame of frames)frame.fill(0);frames.length=0;};
    const finish=(ok:boolean)=>{
      if(!active.delete(id)) return;
      clearTimeout(timer);
      decoder.delete();
      stream.destroy();
      if(ok && voiced>=3 && !stopped && human(id)){
        const audio=Buffer.concat(frames);
        pending.add((async()=>{
          try {
            const text=await recognize(audio,signal);
            if(!signal.aborted) report?.(text.trim()?"Transcription succeeded.":"No speech recognized.");
            const user=human(id);
            if(user && text.trim() && !signal.aborted){
              audio.fill(0);
              await transcript?.(user.name,text).catch(()=>report?.("Transcript could not be posted."));
              return {username:speakerName(user.name,id),text};
            }
          } catch(error) {
            if(!signal.aborted){
              const reason=transcriptionFailure(error);
              console.warn("[voice] transcription failed",reason);
              report?.(reason);
            }
          }
          finally { audio.fill(0); }
        })());
      }
      discard();
      if(!stopped && !active.size) void flush().catch(()=>console.warn("[voice] turn failed"));
    };
    const timer=setTimeout(()=>finish(false),60000);
    active.set(id,()=>finish(false));
    stream.on("data",(packet:Buffer)=>{
      if(!active.has(id)) return;
      try {
        const frame=decoder.decode(packet);
        length+=frame.length;
        if(length>60*32000) return finish(false);
        frames.push(frame);
        for(let n=0;n<frame.length;n+=2) if(Math.abs(frame.readInt16LE(n))>160){voiced++;break;}
      } catch { finish(false); }
    });
    stream.once("end",()=>finish(true));
    stream.once("error",()=>finish(false));
    stream.once("close",()=>finish(false));
  }
  function onStart(id:string) {
    try { start(id); } catch { console.warn("[voice] receiver unavailable"); }
  }
  receiver.speaking.on("start",onStart);
  return ()=>{
    stopped=true;
    controller.abort();
    receiver.speaking.off("start",onStart);
    for(const cancel of active.values()) cancel();
    pending.clear();
  };
}
