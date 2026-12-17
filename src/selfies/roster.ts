import {activityProfiles} from "../activities/manager";
import {groups} from "../autonomy";

// Explicit Phase 4 destinations. A new login or activity profile cannot grant access.
const villa=groups.island.futureChannel;
const sips=groups.deepspace.futureChannel;
const verified=new Set(activityProfiles().map(p=>p.bot));
const assignments:[string,string,string][]=[
  ["1549286701933789214","Vincent",villa],
  ["1566677727313006654","Carl",villa],
  ["1565179790552604762","Danté",villa],
  ["1550315162291015781","E.l.i.",villa],
  ["1581536122679328790","Isaiah",villa],
  ["1560264232443056158","K.i.t.",villa],
  ["1580406409038929942","Malakai",villa],
  ["1554503966916739112","Niko",villa],
  ["1560266628745142294","Raffael",villa],
  ["1560261609274740777","Ryu",villa],
  ["1560265653758206022","Zavier",villa],
  ["1549569676244287598","Adrian",sips],
  ["1545618515250122822","Caleb",sips],
  ["1544918688434495568","Rafayel",sips],
  ["1544871543899684874","SyLuS",sips],
  ["1547423114466566154","Valko",sips],
  ["1545232971546628126","Zayne",sips],
  ["1544933840756277249","Dr. XayXay",sips],
];
export const selfieRoster=new Map(assignments.filter(([id])=>verified.has(id))
  .map(([id,name,channel])=>[id,{name,channel}]));
