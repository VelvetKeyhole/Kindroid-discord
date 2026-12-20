import type {ConversationMessage} from "./types";

export const voices=new Map([
  ["1549286701933789214","Vincent"],
  ["1554503966916739112","Niko"],
]);

// A vocative or second-person construction indicates address. A name alone
// inside a sentence ("I spoke to Niko yesterday") is not a handoff.
export function addressed(text:string) {
  const t=text.trim().toLowerCase().replace(/\bnico\b/g,"niko");
  for(const [id,label] of voices){
    const name=label.toLowerCase();
    const lead=new RegExp("^(?:(?:hey|hi|okay|ok|well|thanks|hello|so|yo)[, !]+)?"+name+"(?:$|[,.!?:—]|\\s+(?:(?:can|could|will|would|do|did|are|have|should) you|what|why|where|how|when|tell|please|your|any|help|look|let|give|show)\\b)");
    const tail=new RegExp("(?:[,!?]\\s*|\\b(?:you|your turn)\\s+)"+name+"[.!?]*$");
    if(lead.test(t)||tail.test(t)||new RegExp("\\b"+name+",? (?:can|could|would|do|are) you\\b").test(t)) return id;
  }
}

export class VoiceTurns {
  history:ConversationMessage[]=[];
  private focus=new Map<string,string>();
  private last?:string;
  choose(lines:ConversationMessage[],ids:string[],preferred?:string){
    const line=lines[lines.length-1];
    const general=/\b(everyone|everybody|anyone|both of you|you both|you guys|you two)\b|\b(vincent and ni[ck]o|ni[ck]o and vincent)\b/i.test(line.text);
    const target=general?undefined:addressed(line.text);
    if(target) return ids.includes(target)?target:undefined;
    if(!general){
      const prior=this.focus.get(line.username)??this.last;
      if(prior && ids.includes(prior)) return prior;
    }
    return (preferred && ids.includes(preferred)?preferred:ids.find(id=>id!==this.last))??ids[0];
  }
  record(lines:ConversationMessage[],id:string,text:string){
    this.last=id;
    for(const line of lines) this.focus.set(line.username,id);
    this.history=[...this.history,...lines,{username:voices.get(id)!,text}].slice(-30);
  }
  remove(id:string){
    if(this.last===id)this.last=undefined;
    for(const [user,kin] of this.focus)if(kin===id)this.focus.delete(user);
  }
  banter(id:string,text:string){
    const other=addressed(text);
    return other && other!==id && /[?？]/.test(text)?other:undefined;
  }
}
