// Windows only. Keep Railway's credential-bearing output inside this process.
const {spawn,execFileSync}=require("node:child_process");
const {once}=require("node:events");
const {createInterface}=require("node:readline");
const {join}=require("node:path");
process.chdir(join(__dirname,".."));
const env=process.env;
delete env.SELFIE_ADMIN_DATABASE_URL;
const checking=process.argv[2]==="--check";
let tunnel,windowProcess;
function close() {
  if (tunnel?.pid && tunnel.exitCode===null) {
    try { execFileSync("taskkill",["/pid",String(tunnel.pid),"/t","/f"],{stdio:"ignore"}); } catch {}
  }
}
function railway(command) {
  return JSON.parse(execFileSync("cmd.exe",["/d","/c","railway.cmd "+command],
    {stdio:["ignore","pipe","pipe"],timeout:30000,encoding:"utf8"}));
}
async function connect() {
  tunnel=spawn("cmd.exe",["/d","/c","railway.cmd connect Postgres -e production --tunnel-only"],
    {stdio:["ignore","pipe","pipe"]});
  tunnel.once("exit",()=>{ if(windowProcess?.exitCode===null) {
    console.error("Railway tunnel closed. Restart the picker and check the last saved revision.");
    windowProcess.kill();
  }});
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(reject,35000);
    tunnel.once("exit",reject);
    tunnel.once("error",reject);
    for(const input of [tunnel.stdout,tunnel.stderr]){
      createInterface({input}).on("line",line=>{
        const match=line.replace(/\x1b\[[0-9;]*m/g,"").match(/postgres(?:ql)?:\/\/\S+/);
        if(!match)return;
        try {
          const url=new URL(match[0]);
          if(!["127.0.0.1","localhost","[::1]"].includes(url.hostname) || !url.port ||
            !url.username || !url.password || url.pathname!=="/railway" || url.search || url.hash) return;
          resolve(url.href);
        } catch { /* Ignore non-URL diagnostics. */ }
      });
    }
    tunnel.once("exit",()=>clearTimeout(timer));
    timer.unref();
  });
}
let failure="Check Railway CLI login and link this checkout to adequate-stillness.";
async function launch(){
  if(railway("status --json").name!=="adequate-stillness") throw Error();
  failure="Cannot load the production administrator allowlist. Check Railway service access.";
  const allowed=railway("variable list -s Kindroid-discord -e production --json").MEMORY_ADMIN_USER_IDS;
  const ids=allowed.split(",").map(id=>id.trim()).filter(Boolean);
  if(!ids.length) throw Error();
  env.MEMORY_ADMIN_USER_IDS=allowed;
  env.SELFIE_REFERENCE_KEY_FILE ||= "C:\\Private\\registry.key";
  if(!env.SELFIE_ADMIN_ID && ids.length===1 && checking) env.SELFIE_ADMIN_ID=ids[0];
  if(!env.SELFIE_ADMIN_ID){
    const prompt=createInterface({input:process.stdin,output:process.stdout});
    env.SELFIE_ADMIN_ID=(await new Promise(resolve=>prompt.question("Your Discord admin user ID: ",resolve))).trim();
    prompt.close();
  }
  failure="Discord admin ID is not on the production allowlist.";
  if(!ids.includes(env.SELFIE_ADMIN_ID)) throw Error();
  failure="Cannot open a private Postgres tunnel. Check railway.cmd whoami and ssh-add -l.";
  env.SELFIE_ADMIN_DATABASE_URL=await connect();
  failure="Cannot load the picker. Run npm.cmd run build in the project directory.";
  if(typeof require("../dist/selfies/admin").withReferenceAdmin!=="function")throw Error();
  failure="Windows picker closed with an error. Check the PowerShell diagnostic.";
  const args=["-NoProfile","-STA","-ExecutionPolicy","RemoteSigned","-File","tools/reference-picker.ps1"];
  if(checking)args.push("-CheckOnly");
  windowProcess=spawn("powershell.exe",args,{stdio:"inherit"});
  if((await once(windowProcess,"exit"))[0]!==0) throw Error();
}
process.on("exit",close);
process.on("SIGINT",()=>process.exit(130));
launch().catch(()=>{console.error(failure);process.exitCode=1;}).finally(close);
