/// <reference lib="es2022.intl" />
import {createHash} from "node:crypto";
import type {Message, TextChannel, VoiceChannel} from "discord.js";

// Only an authenticated reply can supply content. Never serialize the request,
// its headers, or its instructions as a fallback.
export function payloadIssue(text: unknown, protectedValues: (string|undefined)[]) {
  if (typeof text!=="string" || text.includes("\0") || /\p{Cs}/u.test(text)) return "invalid_text";
  if (!/[^\s\p{Default_Ignorable_Code_Point}\p{Cc}]/u.test(text)) return "empty";
  if (protectedValues.some(value=>value && text.includes(value))) return "internal_data";
}

export function splitProactive(text: string): string[] {
  if (text.length<=2000) return [text];
  const parts:string[]=[];
  let part="";
  // Preserve graphemes, including joined emoji and CRLF, whenever they fit.
  for (const {segment} of new Intl.Segmenter(undefined,{granularity:"grapheme"}).segment(text)) {
    if (part.length+segment.length>2000 && part) {
      parts.push(part);
      part="";
    }
    if (segment.length<=2000) part+=segment;
    else for (const point of segment) {
      if (part.length+point.length>2000) { parts.push(part); part=""; }
      part+=point;
    }
  }
  if (part) parts.push(part);
  return parts;
}

// All clients share this process. Gateway events may arrive before the REST
// response, so match the in-flight payload until Discord returns its message ID.
const pending=new Set<string>();
const delivered=new Set<string>();
const fingerprint=(bot:string,channel:string,text:string)=>
  createHash("sha256").update(bot+":"+channel+":"+text).digest("hex");

export function isProactivePost(message:Message) {
  return delivered.has(message.id) || (pending.size>0 &&
    pending.has(fingerprint(message.author.id,message.channelId,message.content)));
}

export async function sendProactivePart(channel:TextChannel|VoiceChannel,bot:string,content:string,nonce:string) {
  const key=fingerprint(bot,channel.id,content);
  pending.add(key);
  try {
    const sent=await channel.send({content,allowedMentions:{parse:[],repliedUser:false},nonce,enforceNonce:true});
    delivered.add(sent.id);
    setTimeout(()=>delivered.delete(sent.id),300_000).unref();
    pending.delete(key);
    return sent.id;
  } catch (error) {
    // An uncertain transport outcome may still produce a gateway event.
    setTimeout(()=>pending.delete(key),60_000).unref();
    throw error;
  }
}
