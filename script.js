const $ = id => document.getElementById(id);
const DEFAULTS = {
  break_minutes:60, break_length_minutes:5, water_minutes:45, stretch_minutes:50, eye_minutes:20,
  daily_goal_minutes:180, daily_water_goal:2000, late_hour:1, notify:1,
  afk_minutes:5, quiet_start:-1, quiet_end:-1, focus_mode:0
};
const LIMITS = {   // [min, max] for settings that allow a custom number
  eye_minutes:[1,10000], water_minutes:[1,10000], stretch_minutes:[1,10000], break_minutes:[1,10000],
  break_length_minutes:[1,120], daily_goal_minutes:[0,1440], daily_water_goal:[1,10000], afk_minutes:[1,60]
};
const SETTING_NAMES = {
  eye_minutes:"Eye rest reminder", water_minutes:"Water reminder", stretch_minutes:"Stretch reminder", break_minutes:"Break reminder",
  break_length_minutes:"Break length", daily_goal_minutes:"Daily play limit", daily_water_goal:"Daily water goal",
  late_hour:"Late-night warning", notify:"Windows pop-ups",
  afk_minutes:"AFK pause", quiet_start:"Quiet hours start", quiet_end:"Quiet hours end", focus_mode:"Focus mode"
};
const HELPER_KEYS = ["break_minutes","break_length_minutes","water_minutes","stretch_minutes","eye_minutes","daily_goal_minutes","late_hour","notify","afk_minutes","quiet_start","quiet_end","focus_mode"];
const KINDS = ["eye","water","stretch","break"];
const STORAGE_KEY = "vital-normal-website-v1";

let data = loadData();
let sessionStart = data.activeSessionStart || null;   // ISO string of the running session
let autoSession = false;                              // true = started by the game detector (helper.py)
let remoteSessions = [];                              // sessions saved by helper.py
let lastRemoteFetch = 0;
let reminderClock = freshClocks();
let breakUntil = 0, toastTimer, tick = 0, lateLast = 0, lastEventId = null;
let detectorConnected = false, gameRunning = false, currentGame = null;
let statsMode = "week", statsOffset = 0;
let historyRows = [];
let lastEndedSession = null;          // {game, seconds} for the recap modal
let lastWeeklyReport = "";
let autostartOn = false;
let routineTimer = null, routineState = null;
const BREAK_TIPS = ["Step away from the screen. Breathe, stretch, look far away.","Roll your shoulders and shake out your hands.","Get a glass of water while you are up.","Look at the furthest thing you can see and relax your eyes.","Walk a few steps - your future self says thanks."];
const COMPANION_TITLES = [[8,"Star Companion"],[5,"Crowned Companion"],[3,"Scarf Companion"],[1,"Bear Cub"]];

/* ============================================================ storage + small helpers */
function loadData(){
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
    return {
      settings:{...DEFAULTS,...(saved.settings||{})}, logs:saved.logs||[], sessions:saved.sessions||[],
      activeSessionStart:saved.activeSessionStart||null, ui:{accent:"red",theme:"dark",...(saved.ui||{})}, goalWarnedDay:saved.goalWarnedDay||"",
      moods:saved.moods||[], gameLimits:saved.gameLimits||{}
    };
  } catch { return {settings:{...DEFAULTS},logs:[],sessions:[],activeSessionStart:null,ui:{accent:"red",theme:"dark"},goalWarnedDay:"",moods:[],gameLimits:{}}; }
}
function save(){ try{ localStorage.setItem(STORAGE_KEY,JSON.stringify(data)); }catch{} }
function setting(k){ const v=data.settings[k]; return typeof v==="number"&&isFinite(v)?v:DEFAULTS[k]; }
function freshClocks(){ const n=Date.now(); return {break:n,water:n,stretch:n,eye:n}; }
function dayKey(d){ return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`; }
function todayKey(){ return dayKey(new Date()); }
function esc(s){ return String(s).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c])); }
function toast(msg){const el=$("toast");el.textContent=msg;el.classList.add("show");clearTimeout(toastTimer);toastTimer=setTimeout(()=>el.classList.remove("show"),3500);}
function fmt(sec){sec=Math.max(0,Math.floor(sec||0));const h=Math.floor(sec/3600),m=Math.floor(sec%3600/60),s=sec%60;return h?`${h}:${String(m).padStart(2,"0")}:${String(s).padStart(2,"0")}`:`${m}:${String(s).padStart(2,"0")}`;}
function shortTime(sec){sec=Math.max(0,Math.round(sec||0));const h=Math.floor(sec/3600),m=Math.floor(sec%3600/60);return h?`${h}h ${m}m`:`${m}m`;}
function optLabel(key,v){
  if(key==="daily_water_goal") return `${v} ml`;
  if(key==="daily_goal_minutes") return v===0?"Off":(v%60===0?`${v/60} h`:`${v} min`);
  return `${v} min`;
}
function isLate(hour){ const l=setting("late_hour"); if(l<0)return false; return l>=12?(hour>=l||hour<5):(hour>=l&&hour<5); }
async function apiGet(path){
  try{ const r=await fetch(path,{cache:"no-store"}); return r.ok?await r.json():null; }catch{ return null; }
}
function inQuietHours(){ const a=setting("quiet_start"),b=setting("quiet_end"); if(a<0||b<0||a===b)return false; const h=new Date().getHours(); return a<b?(h>=a&&h<b):(h>=a||h<b); }
async function api(path,body){        // talk to helper.py (POST)
  try{
    const r=await fetch(path,{method:"POST",headers:{"Content-Type":"application/json","X-VITAL":"1"},body:JSON.stringify(body||{})});
    return r.ok?await r.json():null;
  }catch{ return null; }
}
function applyUI(){ document.documentElement.dataset.theme=data.ui.theme; document.documentElement.dataset.accent=data.ui.accent; }

/* ============================================================ wellness logs */
function addLog(kind,amount=1){
  data.logs.unshift({kind,amount,at:new Date().toISOString()});save();
  reminderClock[kind==="water"?"water":kind==="stretch"?"stretch":kind==="eye"?"eye":"break"]=Date.now();
  if(autoSession&&kind!=="break") api("/api/reminder",{kind});
  render();loadHistory();toast("Wellness activity logged.");
}
function logsByDay(kind){
  const map={};
  for(const l of data.logs) if(l.kind===kind){const k=dayKey(new Date(l.at));map[k]=(map[k]||0)+l.amount;}
  return map;
}
function getTodayLogs(kind){ return logsByDay(kind)[todayKey()]||0; }

/* ============================================================ gaming time (sessions) */
function allSessions(){            // helper sessions + manual sessions, no duplicates, newest first
  const seen=new Set(), out=[];
  for(const [list,src] of [[remoteSessions,"remote"],[data.sessions,"local"]])
    for(const s of list){ if(seen.has(s.startedAt))continue; seen.add(s.startedAt); out.push({...s,_src:src}); }
  return out.sort((a,b)=>Date.parse(b.startedAt)-Date.parse(a.startedAt));
}
function spansAll(){               // [startMs, endMs, game]
  const out=allSessions().map(s=>[Date.parse(s.startedAt),Date.parse(s.endedAt),s.game||"Manual"]);
  if(sessionStart) out.push([Date.parse(sessionStart),Date.now(),autoSession?(currentGame||"Game"):"Manual"]);
  return out.filter(x=>x[1]>x[0]);
}
function mergedSpans(){            // overlapping sessions are only counted once
  const spans=spansAll().map(x=>[x[0],x[1]]).sort((a,b)=>a[0]-b[0]), merged=[];
  for(const [a,b] of spans){ const last=merged[merged.length-1]; if(last&&a<=last[1]) last[1]=Math.max(last[1],b); else merged.push([a,b]); }
  return merged;
}
function dailySeconds(){           // {"2026-11-17": seconds}
  const map={};
  for(const [a,b] of mergedSpans()){
    let t=a;
    while(t<b){                    // split sessions that cross midnight
      const d=new Date(t), next=new Date(d.getFullYear(),d.getMonth(),d.getDate()+1).getTime(), end=Math.min(b,next);
      const k=dayKey(d); map[k]=(map[k]||0)+(end-t)/1000; t=end;
    }
  }
  return map;
}
function hourSeconds(from,to){     // 24 bins: seconds played in each hour of the day
  const bins=new Array(24).fill(0);
  for(let [a,b] of mergedSpans()){
    a=Math.max(a,from); b=Math.min(b,to); let t=a;
    while(t<b){ const d=new Date(t), next=new Date(d.getFullYear(),d.getMonth(),d.getDate(),d.getHours()+1).getTime(), end=Math.min(b,next); bins[d.getHours()]+=(end-t)/1000; t=end; }
  }
  return bins;
}
function gameSeconds(from,to){     // {"VALORANT": seconds}
  const map={};
  for(const [a,b,g] of spansAll()){ const s=Math.max(a,from), e=Math.min(b,to); if(e>s) map[g]=(map[g]||0)+(e-s)/1000; }
  return map;
}
function todayGamingSeconds(){ return dailySeconds()[todayKey()]||0; }

function startSession(){
  if(sessionStart)return;
  autoSession=false;sessionStart=new Date().toISOString();data.activeSessionStart=sessionStart;
  reminderClock=freshClocks();breakUntil=0;save();render();toast("Gaming session started.");
}
function stopSession(quiet=false){
  if(!sessionStart)return;
  if(autoSession){ toast("This session is tracked automatically and ends when the game closes."); return; }
  const seconds=Math.max(0,Math.floor((Date.now()-new Date(sessionStart).getTime())/1000));
  data.sessions.unshift({startedAt:sessionStart,endedAt:new Date().toISOString(),seconds,game:"Manual"});
  sessionStart=null;data.activeSessionStart=null;save();refreshViews();
  if(!quiet){ toast(`Session ended (${shortTime(seconds)}).`); showRecap({game:"Manual",seconds}); }
}

/* ============================================================ companion mood + energy */
function lastBreakAt(){ const l=data.logs.find(x=>x.kind==="break"); return l?Date.parse(l.at):0; }
function energyNow(){
  if(!sessionStart) return 100;
  const ref=Math.max(Date.parse(sessionStart),lastBreakAt());
  return Math.max(0,100-Math.min(100,Math.floor((Date.now()-ref)/3600000*15)));
}
function moodNow(energy){
  const active=!!sessionStart, recent=data.logs[0]&&Date.now()-Date.parse(data.logs[0].at)<10*60000;
  if(active&&Date.now()<breakUntil) return {key:"rest",chip:"💤",title:"ENJOY YOUR BREAK",msg:"Step away from the screen.<br>Breathe, stretch, look far away."};
  if(active&&isLate(new Date().getHours())) return {key:"sleepy",chip:"🌙",title:"IT'S GETTING LATE",msg:"Late sessions cost sleep.<br>Consider wrapping up soon."};
  if(active&&energy<40) return {key:"tired",chip:"🥱",title:"TIME TO RECHARGE",msg:"You've been going a while.<br>Take a break and drink some water."};
  if(recent) return {key:"happy",chip:"✨",title:"FEELING GREAT",msg:"Nice — you looked after yourself.<br>Keep the balance going."};
  if(active) return {key:"playing",chip:"🎮",title:"KEEP IT BALANCED",msg:"Your session is being tracked.<br>Remember to pause and hydrate."};
  return {key:"ready",chip:"",title:"YOUR COMPANION",msg:"Ready when you are.<br>Play smart. Take breaks."};
}

/* ============================================================ rendering */
const RING_C = 2*Math.PI*34;
function setRing(kind){
  const item=document.querySelector(`[data-ring="${kind}"]`), interval=setting(kind+"_minutes")*60;
  let remaining=interval, cls="idle";
  if(sessionStart){
    remaining=Math.min(interval,Math.max(0,interval-(Date.now()-reminderClock[kind])/1000));
    cls=remaining<=60?"danger":remaining<=Math.max(120,interval*0.2)?"warn":"ok";   // teal -> amber -> red
  }
  item.querySelector(".ring-fg").style.strokeDasharray=`${RING_C*remaining/interval} ${RING_C}`;
  item.className=`ring-item ${cls}`;
  $(`${kind}-countdown`).textContent=fmt(remaining);
}
function setBar(id,pct){ $(id).style.width=`${Math.max(0,Math.min(100,pct))}%`; }
function render(){
  const active=!!sessionStart, elapsed=active?(Date.now()-new Date(sessionStart).getTime())/1000:0;
  const gs=$("game-state");
  gs.textContent=gameRunning?`${currentGame||"Game"} detected`:(detectorConnected?(active?"Gaming session active":"No game running"):"Detector offline");
  gs.classList.toggle("live",gameRunning||active);
  $("detector-hint").textContent=detectorConnected
    ?(gameRunning?`${currentGame} detected — session tracked automatically.`:"Windows detector connected — waiting for a game to start.")
    :(["127.0.0.1","localhost"].includes(location.hostname)?"Helper not reachable — is the black start_vital.bat window still open?":`You opened this page from ${location.protocol==="file:"?"a file":location.host}. Open http://127.0.0.1:8765 instead.`);
  $("break-btn").textContent=`Take a ${setting("break_length_minutes")}-minute break`;
  $("session-time").textContent=fmt(elapsed);
  $("session-sub").textContent=active?(autoSession?`${(currentGame||"GAME").toUpperCase()} · SESSION TIME`:"MANUAL SESSION"):"SESSION TIME";
  const today=todayGamingSeconds();
  $("today-time").textContent=shortTime(today);
  const water=getTodayLogs("water"),breaks=getTodayLogs("break"),stretches=getTodayLogs("stretch"),eyes=getTodayLogs("eye");
  $("breaks").textContent=breaks;$("stretches").textContent=stretches;$("eyes").textContent=eyes;
  $("start-btn").disabled=active;$("stop-btn").disabled=!active||autoSession;

  KINDS.forEach(setRing);
  $("rings-note").textContent=!active?"starts with your session":(Date.now()<breakUntil?"on a break — timers restart after it":(autoSession?"synced with Windows pop-ups":"running"));

  // play time + daily limit
  const goalMin=setting("daily_goal_minutes"), playPct=goalMin>0?today/(goalMin*60)*100:0;
  $("play-big").textContent=shortTime(today);
  $("play-sub").textContent=goalMin>0?`of ${optLabel("daily_goal_minutes",goalMin)} daily limit`:"No daily limit set";
  setBar("play-bar",playPct);
  $("play-label").textContent=goalMin<=0?"SET A LIMIT IN SETTINGS":(playPct>=100?"LIMIT REACHED":playPct>=80?"ALMOST AT LIMIT":"WITHIN LIMIT");
  $("play-card").className=`status-inner ${goalMin>0&&playPct>=100?"bad":goalMin>0&&playPct>=80?"warn":"teal"}`;

  // hydration
  const goal=setting("daily_water_goal"),pct=Math.min(100,Math.floor(water/goal*100));
  $("hydration-pct").textContent=`${pct}%`;$("hydration-amount").textContent=`${water.toLocaleString()} / ${goal.toLocaleString()} ml`;
  $("hydration-label").textContent=pct>=75?"ON TRACK":"KEEP HYDRATING";setBar("hyd-bar",pct);
  $("hyd-card").className=`status-inner ${pct>=75?"teal":pct>=40?"warn":"red"}`;

  // energy + mobility
  const energy=energyNow();
  $("energy-big").textContent=`${energy}%`;setBar("energy-bar",energy);
  $("energy-label").textContent=energy>=70?"FEELING FRESH":energy>=40?"TAKE REGULAR PAUSES":"TIME FOR A BREAK";
  $("energy-card").className=`status-inner ${energy>=70?"teal":energy>=40?"warn":"bad"}`;
  const mobility=Math.min(100,stretches*20);
  $("mobility-pct").textContent=`${mobility}%`;$("mobility-label").textContent=mobility>=60?"NICE WORK":"MOVE A LITTLE";setBar("mob-bar",mobility);

  // companion progression: XP from every wellness log + session
  const xp=data.logs.length+allSessions().length, level=Math.floor(xp/10)+1;
  const title=(COMPANION_TITLES.find(([lv])=>level>=lv)||[1,"Bear Cub"])[1];
  if($("companion-xp")){ $("companion-xp").textContent=`Level ${level} · ${xp} XP · ${xp%10}/10 XP to next level`; $("companion-unlock").textContent=title; setBar("xp-bar",(xp%10)*10); }

  // break overlay
  const onBreak=Date.now()<breakUntil;
  if($("break-overlay")){
    $("break-overlay").hidden=!onBreak;
    if(onBreak){ $("break-countdown-big").textContent=fmt((breakUntil-Date.now())/1000); $("break-tip").textContent=BREAK_TIPS[Math.floor(Date.now()/10000)%BREAK_TIPS.length]; }
  }

  // companion
  const m=moodNow(energy);
  $("mode-badge").textContent=active?"SESSION ACTIVE":"READY";$("mode-badge").className=`pill ${active?"red":"green"}`;
  $("companion-title").textContent=m.title;$("companion-message").innerHTML=m.msg;
  $("mascot").className=`mascot ${m.key}`;$("mood-chip").textContent=m.chip;
}

/* ============================================================ reminders (used for manual sessions; helper.py does it for game sessions) */
function notify(title,message){
  toast(`${title}: ${message}`);
  if(!autoSession&&setting("notify")&&"Notification"in window&&Notification.permission==="granted") new Notification(title,{body:message});
}
function remindersTick(){
  if(!sessionStart||autoSession)return;
  if(Date.now()>=breakUntil){
    const quiet=inQuietHours(), focus=setting("focus_mode")===1;
    for(const [key,title,msg] of [["break","Time for a break","Take a short pause away from the game."],["water","Water reminder","Time to get a drink of water."],["stretch","Stretch reminder","Stand up and move gently if comfortable."],["eye","Eye rest","Look at something far away for a little while."]]){
      if(quiet&&key!=="break") continue;
      if(focus&&key!=="break") continue;
      if(Date.now()-reminderClock[key]>=setting(key+"_minutes")*60000){reminderClock[key]=Date.now();notify(title,msg);}
    }
    if(quiet) return;
  }
  if(isLate(new Date().getHours())&&Date.now()-lateLast>=3600000){lateLast=Date.now();notify("It's getting late","Late sessions cost sleep. Consider wrapping up soon.");}
  const goal=setting("daily_goal_minutes");
  if(goal>0&&data.goalWarnedDay!==todayKey()&&todayGamingSeconds()>=goal*60){data.goalWarnedDay=todayKey();save();notify("Daily limit reached",`You've reached today's ${optLabel("daily_goal_minutes",goal)} gaming limit.`);}
}
function startBreak(){
  const len=setting("break_length_minutes");
  addLog("break");
  breakUntil=Date.now()+len*60000;
  for(const k of ["break","eye","stretch"]) reminderClock[k]=breakUntil;   // these timers restart after the break
  if(autoSession) api("/api/break");
  toast(`Break started — take ${len} minutes away from the game.`);
}

/* ============================================================ history: sessions table, logs, CSV export */
function loadHistory(){
  const rows=data.logs.slice(0,40).map(l=>`${new Date(l.at).toLocaleString()} — ${l.kind}: ${l.amount}${l.kind==="water"?" ml":""}`);
  $("history-list").textContent=rows.length?rows.join("\n"):"No wellness activity yet.";
  renderSessionTable();
}
function renderSessionTable(){
  historyRows=allSessions().slice(0,60);
  const pen='<svg class="ic"><use href="#i-edit"/></svg>', bin='<svg class="ic"><use href="#i-trash"/></svg>';
  $("session-table").innerHTML=historyRows.length?historyRows.map((s,i)=>
    `<div class="srow"><span>${esc(new Date(s.startedAt).toLocaleString())}</span><span>${esc(s.game&&s.game!=="Manual"?s.game:"Manual session")}</span><b>${shortTime(s.seconds)}</b>`+
    `<span class="acts"><button class="btn sm" data-edit="${i}" aria-label="Edit session">${pen}</button><button class="btn sm" data-del="${i}" aria-label="Delete session">${bin}</button></span></div>`).join("")
    :'<div class="empty">No gaming sessions yet.</div>';
}
function refreshViews(){ render();loadHistory();renderStatsIfOpen(); }
async function deleteSession(s){
  if(!confirm("Delete this session?"))return;
  if(s._src==="remote"){
    const r=await api("/api/session/delete",{startedAt:s.startedAt});
    if(!r||!r.ok){toast("The helper isn't running, so saved game sessions can't be changed right now.");return;}
    await fetchRemoteSessions();
  } else { data.sessions=data.sessions.filter(x=>x.startedAt!==s.startedAt);save(); }
  refreshViews();toast("Session deleted.");
}
async function editSession(s){
  const answer=prompt("How many minutes did this session last?",String(Math.max(1,Math.round(s.seconds/60))));
  if(answer===null)return;
  const minutes=Number(answer);
  if(!Number.isFinite(minutes)||minutes<1||minutes>1440){toast("Enter a number of minutes from 1 to 1440.");return;}
  if(s._src==="remote"){
    const r=await api("/api/session/update",{startedAt:s.startedAt,minutes});
    if(!r||!r.ok){toast("The helper isn't running, so saved game sessions can't be changed right now.");return;}
    await fetchRemoteSessions();
  } else {
    const local=data.sessions.find(x=>x.startedAt===s.startedAt);
    if(local){local.seconds=Math.round(minutes*60);local.endedAt=new Date(Date.parse(local.startedAt)+local.seconds*1000).toISOString();save();}
  }
  refreshViews();toast("Session updated.");
}
function csvRow(cells){ return cells.map(c=>`"${String(c).replace(/"/g,'""')}"`).join(","); }
function download(name,text){
  const a=document.createElement("a");
  a.href=URL.createObjectURL(new Blob(["﻿"+text],{type:"text/csv;charset=utf-8"}));a.download=name;
  document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(a.href),1000);
}
function exportSessions(){
  const rows=[csvRow(["started","ended","minutes","game"]),...allSessions().reverse().map(s=>csvRow([new Date(s.startedAt).toLocaleString(),new Date(s.endedAt).toLocaleString(),Math.round(s.seconds/60),s.game||"Manual"]))];
  download("vital-sessions.csv",rows.join("\r\n"));
}
function exportLogs(){
  const rows=[csvRow(["time","type","amount"]),...[...data.logs].reverse().map(l=>csvRow([new Date(l.at).toLocaleString(),l.kind,l.kind==="water"?`${l.amount} ml`:l.amount]))];
  download("vital-wellness-logs.csv",rows.join("\r\n"));
}

/* ============================================================ settings UI */
function applySetting(key,n){
  data.settings[key]=n;save();pushSettings();render();
  toast(LIMITS[key]?`${SETTING_NAMES[key]} set to ${optLabel(key,n)}.`:`${SETTING_NAMES[key]} updated.`);
}
function pushSettings(){
  if(!detectorConnected)return;
  const body={};HELPER_KEYS.forEach(k=>body[k]=setting(k));
  api("/api/settings",body);
}
function buildChoices(){       // a dropdown with ready-made values (+ "Custom…" for typing any number)
  document.querySelectorAll(".choice").forEach(box=>{
    const key=box.dataset.key, sel=document.createElement("select"), fixed=!!box.dataset.options;
    const opts=fixed?box.dataset.options.split(",").map(p=>{const [v,l]=p.split(":");return {v:Number(v),l};})
                    :box.dataset.presets.split(",").map(Number).map(v=>({v,l:optLabel(key,v)}));
    sel.innerHTML=opts.map(o=>`<option value="${o.v}">${o.l}</option>`).join("")+(fixed?"":`<option value="custom">Custom…</option>`);
    sel.setAttribute("aria-label",SETTING_NAMES[key]||key);
    box.append(sel);
    let num=null;
    if(!fixed){
      const [min,max]=LIMITS[key];
      num=document.createElement("input");Object.assign(num,{type:"number",min,max,hidden:true});num.title=`${min} to ${max}`;
      box.append(num);
      num.addEventListener("change",()=>{const n=Number(num.value);if(Number.isInteger(n)&&n>=min&&n<=max)applySetting(key,n);else toast(`Enter a whole number from ${min} to ${max}.`);});
    }
    sel.addEventListener("change",()=>{
      if(sel.value==="custom"){num.hidden=false;num.focus();return;}
      if(num)num.hidden=true;
      applySetting(key,Number(sel.value));
    });
  });
}
function syncChoices(){
  document.querySelectorAll(".choice").forEach(box=>{
    const v=setting(box.dataset.key), sel=box.querySelector("select"), num=box.querySelector("input");
    const isOption=[...sel.options].some(o=>o.value===String(v));
    sel.value=isOption?String(v):"custom";
    if(num){num.value=v;num.hidden=isOption;}
  });
  $("ui-theme").value=data.ui.theme;$("ui-accent").value=data.ui.accent;
}


/* ============================================================ games played: what + how long */
function localGameStats(){            // fallback if the helper is offline: aggregate saved sessions here
  const map={};
  for(const sess of allSessions()){
    const g=map[sess.game||"Manual"]||(map[sess.game||"Manual"]={game:sess.game||"Manual",totalSeconds:0,todaySeconds:0,weekSeconds:0,sessions:0,longestSeconds:0,lastPlayedAt:null,playingNow:false});
    const sec=sess.seconds||0, start=Date.parse(sess.startedAt), end=Date.parse(sess.endedAt);
    g.totalSeconds+=sec; g.sessions++; g.longestSeconds=Math.max(g.longestSeconds,sec);
    const mid=new Date(); mid.setHours(0,0,0,0);
    g.todaySeconds+=Math.max(0,(Math.min(end,Date.now())-Math.max(start,mid.getTime()))/1000);
    const monday=new Date(mid); monday.setDate(mid.getDate()-((mid.getDay()+6)%7));
    g.weekSeconds+=Math.max(0,(Math.min(end,Date.now())-Math.max(start,monday.getTime()))/1000);
    if(!g.lastPlayedAt||end>Date.parse(g.lastPlayedAt)) g.lastPlayedAt=sess.endedAt;
  }
  if(sessionStart&&autoSession){ const g=map[currentGame||"Game"]; if(g) g.playingNow=true; }
  return Object.values(map).map(g=>({...g,averageSeconds:g.sessions?Math.round(g.totalSeconds/g.sessions):0})).sort((a,b)=>b.totalSeconds-a.totalSeconds);
}
async function renderGames(){
  let games=null;
  if(detectorConnected){
    try{ const r=await fetch("/api/game-stats",{cache:"no-store"}); if(r.ok){ const j=await r.json(); if(j.ok) games=j.games; } }catch{}
  }
  if(!games) games=localGameStats();
  const total=games.reduce((n,g)=>n+g.totalSeconds,0);
  const today=games.reduce((n,g)=>n+g.todaySeconds,0);
  const ic=n=>`<svg class="ic"><use href="#i-${n}"/></svg>`;
  $("games-summary").innerHTML=
    `<div class="stat"><small>${ic("play")}GAMES PLAYED</small><strong>${games.length}</strong><span>detected so far</span></div>`+
    `<div class="stat"><small>${ic("clock")}TOTAL PLAY TIME</small><strong>${shortTime(total)}</strong><span>all games, all time</span></div>`+
    `<div class="stat"><small>${ic("calendar")}PLAYED TODAY</small><strong>${shortTime(today)}</strong><span>across ${games.filter(g=>g.todaySeconds>0).length} game${games.filter(g=>g.todaySeconds>0).length===1?"":"s"}</span></div>`+
    `<div class="stat"><small>${ic("trophy")}MOST PLAYED</small><strong>${games.length?esc(games[0].game):"—"}</strong><span>${games.length?shortTime(games[0].totalSeconds):"no sessions yet"}</span></div>`;
  $("games-list").innerHTML=games.length?`<div class="grow head"><span>Game</span><span>Total</span><span>Today</span><span>This week</span><span>Sessions</span><span>Longest</span><span>Average</span><span>Last played</span></div>`+
    games.map(g=>`<div class="grow"><span class="gname">${esc(g.game)}${g.playingNow?' <b class="now">● PLAYING NOW</b>':""}</span><b>${shortTime(g.totalSeconds)}</b><span>${g.todaySeconds?shortTime(g.todaySeconds):"–"}</span><span>${g.weekSeconds?shortTime(g.weekSeconds):"–"}</span><span>${g.sessions}</span><span>${shortTime(g.longestSeconds)}</span><span>${shortTime(g.averageSeconds)}</span><span>${g.lastPlayedAt?new Date(g.lastPlayedAt).toLocaleString():"–"}</span></div>`).join("")
    :'<div class="empty">No games detected yet — start a game and it will appear here.</div>';
}
function gamesOpen(){ return $("page-games").classList.contains("active"); }

/* ============================================================ stats: week / month */
function periodRange(offset){
  const now=new Date();
  if(statsMode==="week"){
    const dow=(now.getDay()+6)%7;                                   // Monday = 0
    const start=new Date(now.getFullYear(),now.getMonth(),now.getDate()-dow+offset*7);
    const end=new Date(start.getFullYear(),start.getMonth(),start.getDate()+6);
    const f=d=>d.toLocaleDateString(undefined,{month:"short",day:"numeric"});
    return {start,days:7,label:`${f(start)} – ${f(end)}, ${end.getFullYear()}`};
  }
  const start=new Date(now.getFullYear(),now.getMonth()+offset,1);
  const days=new Date(start.getFullYear(),start.getMonth()+1,0).getDate();
  return {start,days,label:start.toLocaleDateString(undefined,{month:"long",year:"numeric"})};
}
function periodItems(offset,secMap){
  const r=periodRange(offset), items=[], todayK=todayKey();
  for(let i=0;i<r.days;i++){
    const d=new Date(r.start.getFullYear(),r.start.getMonth(),r.start.getDate()+i), k=dayKey(d);
    items.push({date:d,key:k,seconds:secMap[k]||0,today:k===todayK,future:k>todayK});
  }
  return {...r,items};
}
function niceAxis(maxSec){
  const maxH=Math.max(maxSec/3600,0.5);
  const step=maxH<=1?0.25:maxH<=2?0.5:maxH<=5?1:maxH<=10?2:4;
  return {step,top:Math.ceil(maxH/step)*step};
}
function axisLabel(h){return h<1&&h>0?`${Math.round(h*60)}m`:`${+h.toFixed(2)}h`;}
function columnChart(cols,opt={}){     // cols: [{seconds,label,tip,cls,val}]
  const W=720,H=270,pl=46,pr=10,pt=18,pb=32,n=cols.length,iw=W-pl-pr,ih=H-pt-pb,bw=iw/n,every=opt.labelEvery||1,goal=opt.goalSec||0;
  const {step,top}=niceAxis(Math.max(...cols.map(c=>c.seconds),goal,0));
  let svg=`<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(opt.aria||"Chart")}">`;
  for(let t=0;t<=top+1e-9;t+=step){
    const y=pt+ih-(t/top)*ih;
    svg+=`<line class="grid" x1="${pl}" x2="${W-pr}" y1="${y}" y2="${y}"/><text class="axis" x="${pl-8}" y="${y+4}" text-anchor="end">${t===0?"0":axisLabel(t)}</text>`;
  }
  cols.forEach((c,i)=>{
    const h=(c.seconds/3600/top)*ih, x=pl+i*bw+bw*0.16, w=bw*0.68, y=pt+ih-h;
    if(c.seconds>0) svg+=`<rect class="bar-col ${c.cls||""}" x="${x}" y="${y}" width="${w}" height="${Math.max(h,1.5)}" rx="3"><title>${esc(c.tip)}</title></rect>`;
    if(c.val&&c.seconds>0) svg+=`<text class="val" x="${x+w/2}" y="${y-6}" text-anchor="middle">${esc(c.val)}</text>`;
    if(i%every===0) svg+=`<text class="axis" x="${x+w/2}" y="${H-10}" text-anchor="middle">${esc(c.label)}</text>`;
  });
  if(goal>0){const y=pt+ih-(goal/3600/top)*ih;svg+=`<line class="goalline" x1="${pl}" x2="${W-pr}" y1="${y}" y2="${y}"/><text class="goaltext" x="${W-pr}" y="${y-4}" text-anchor="end">daily limit</text>`;}
  return svg+"</svg>";
}
const GAME_COLORS=["#ef4444","#18b7a6","#f0a93b","#8b5cf6","#3b82f6","#ec4899","#84cc16"];
function donutHtml(map){
  const total=Object.values(map).reduce((a,b)=>a+b,0);
  if(total<=0) return '<div class="empty">No games played in this period.</div>';
  let entries=Object.entries(map).sort((a,b)=>b[1]-a[1]).map(([name,sec])=>({name,sec}));
  if(entries.length>6){const rest=entries.slice(6).reduce((a,e)=>a+e.sec,0);entries=[...entries.slice(0,6),{name:"Other",sec:rest}];}
  entries.forEach((e,i)=>e.color=e.name==="Other"?"#6b7280":GAME_COLORS[i%GAME_COLORS.length]);
  const R=58,C=2*Math.PI*R;let off=0,arcs="";
  for(const e of entries){const len=e.sec/total*C;arcs+=`<circle cx="80" cy="80" r="${R}" fill="none" stroke="${e.color}" stroke-width="22" stroke-dasharray="${len} ${C-len}" stroke-dashoffset="${-off}" transform="rotate(-90 80 80)"><title>${esc(e.name)}: ${shortTime(e.sec)}</title></circle>`;off+=len;}
  const svg=`<svg class="donut" viewBox="0 0 160 160" role="img" aria-label="Time by game">${arcs}<text class="donut-big" x="80" y="82" text-anchor="middle">${shortTime(total)}</text><text class="axis" x="80" y="98" text-anchor="middle">total</text></svg>`;
  const legend=entries.map(e=>`<div><i style="background:${e.color}"></i>${esc(e.name)}<b>${shortTime(e.sec)} · ${Math.round(e.sec/total*100)}%</b></div>`).join("");
  return `<div class="donut-wrap">${svg}<div class="legend">${legend}</div></div>`;
}
function calendarHtml(cur,goalMin){
  const max=Math.max(...cur.items.map(i=>i.seconds),1), lead=(cur.start.getDay()+6)%7;
  let html='<div class="cal">';
  for(let i=0;i<7;i++) html+=`<div class="dow">${new Date(2024,0,1+i).toLocaleDateString(undefined,{weekday:"short"})}</div>`;
  for(let i=0;i<lead;i++) html+='<div class="cell blank"></div>';
  for(const it of cur.items){
    const r=it.seconds/max, lv=it.seconds<=0?0:r<=.25?1:r<=.5?2:r<=.75?3:4;
    const over=goalMin>0&&it.seconds>goalMin*60;
    html+=`<div class="cell l${lv}${it.today?" today":""}${over?" over":""}${it.future?" future":""}" title="${esc(it.date.toLocaleDateString(undefined,{weekday:"short",month:"short",day:"numeric"}))}: ${it.seconds?shortTime(it.seconds):"no play"}">${it.date.getDate()}</div>`;
  }
  return html+"</div>";
}
function renderStats(){
  const secMap=dailySeconds(), cur=periodItems(statsOffset,secMap), prev=periodItems(statsOffset-1,secMap), goalMin=setting("daily_goal_minutes");
  const from=cur.start.getTime(), to=new Date(cur.start.getFullYear(),cur.start.getMonth(),cur.start.getDate()+cur.days).getTime();
  const total=cur.items.reduce((n,i)=>n+i.seconds,0), prevTotal=prev.items.reduce((n,i)=>n+i.seconds,0);
  const counted=cur.items.filter(i=>!i.future).length||1;                 // average over days that have happened
  const best=cur.items.reduce((b,i)=>i.seconds>b.seconds?i:b,cur.items[0]);
  const activeDays=cur.items.filter(i=>i.seconds>0).length;
  const sessionCount=spansAll().filter(x=>x[0]>=from&&x[0]<to).length;
  const diff=total-prevTotal, unit=statsMode==="week"?"last week":"last month";
  const cmp=prevTotal===0&&total===0?"No data yet":`<span class="${diff>0?"up":"down"}">${diff>=0?"▲":"▼"} ${shortTime(Math.abs(diff))}</span> vs ${unit} (${shortTime(prevTotal)})`;
  const dayFmt=d=>d.toLocaleDateString(undefined,{weekday:"short",month:"short",day:"numeric"});

  $("stats-label").textContent=cur.label;
  $("stats-week").classList.toggle("active",statsMode==="week");$("stats-month").classList.toggle("active",statsMode==="month");
  $("stats-next").disabled=statsOffset>=0;
  $("chart-title").textContent=statsMode==="week"?"PLAYTIME PER DAY — WEEK":"PLAYTIME PER DAY — MONTH";
  const ic=n=>`<svg class="ic"><use href="#i-${n}"/></svg>`;
  $("stats-summary").innerHTML=
    `<div class="stat"><small>${ic("clock")}TOTAL</small><strong>${shortTime(total)}</strong><span>${cmp}</span></div>`+
    `<div class="stat"><small>${ic("chart")}DAILY AVERAGE</small><strong>${shortTime(total/counted)}</strong><span>over ${counted} day${counted>1?"s":""}</span></div>`+
    `<div class="stat"><small>${ic("trophy")}LONGEST DAY</small><strong>${shortTime(best.seconds)}</strong><span>${best.seconds?dayFmt(best.date):"—"}</span></div>`+
    `<div class="stat"><small>${ic("calendar")}DAYS PLAYED</small><strong>${activeDays}</strong><span>${sessionCount} session${sessionCount===1?"":"s"}</span></div>`;

  const weekly=statsMode==="week";
  $("stats-chart").innerHTML=columnChart(cur.items.map(it=>({
    seconds:it.seconds, cls:it.today?"today":"", tip:`${dayFmt(it.date)}: ${shortTime(it.seconds)}`,
    label:weekly?`${it.date.toLocaleDateString(undefined,{weekday:"short"})} ${it.date.getDate()}`:String(it.date.getDate()), val:weekly?shortTime(it.seconds):""
  })),{labelEvery:weekly?1:2,goalSec:goalMin*60,aria:"Gaming time per day"});

  $("stats-games").innerHTML=donutHtml(gameSeconds(from,to));
  const bins=hourSeconds(from,to);
  $("stats-hours").innerHTML=bins.some(s=>s>0)?columnChart(bins.map((s,h)=>({
    seconds:s, cls:isLate(h)?"late":"", tip:`${String(h).padStart(2,"0")}:00 – ${String((h+1)%24).padStart(2,"0")}:00: ${shortTime(s)}`, label:String(h)
  })),{labelEvery:3,aria:"Gaming time by hour of day"}):'<div class="empty">No play in this period.</div>';

  $("panel-cal").style.display=weekly?"none":"";
  if(!weekly) $("stats-cal").innerHTML=calendarHtml(cur,goalMin);
  $("stats-days").innerHTML=cur.items.filter(i=>!i.future).map(i=>`<div class="${i.today?"today":""}"><span>${dayFmt(i.date)}</span><b>${i.seconds?shortTime(i.seconds):"–"}</b></div>`).join("");
  renderWeeklyReport(secMap);
  renderAchievements(secMap);
}

/* ---------- streaks + badges ---------- */
function firstDay(){
  let t=Date.now();
  for(const s of allSessions()) t=Math.min(t,Date.parse(s.startedAt));
  for(const l of data.logs) t=Math.min(t,Date.parse(l.at));
  if(sessionStart) t=Math.min(t,Date.parse(sessionStart));
  const d=new Date(t);return new Date(d.getFullYear(),d.getMonth(),d.getDate());
}
function streakInfo(test){            // consecutive qualifying days; today may still qualify later, so it never breaks a streak
  const keys=[],end=new Date();
  for(let d=firstDay();dayKey(d)<=dayKey(end)&&keys.length<4000;d=new Date(d.getFullYear(),d.getMonth(),d.getDate()+1)) keys.push(dayKey(d));
  let run=0,best=0;
  keys.forEach((k,i)=>{ if(test(k)){run++;best=Math.max(best,run);} else if(i<keys.length-1) run=0; });
  return {current:run,best};
}
function renderAchievements(secMap){
  const water=logsByDay("water"),stretch=logsByDay("stretch"),goalMin=setting("daily_goal_minutes"),waterGoal=setting("daily_water_goal");
  const hydration=streakInfo(k=>(water[k]||0)>=waterGoal*0.75);
  const movement=streakInfo(k=>(stretch[k]||0)>=1);
  const limit=goalMin>0?streakInfo(k=>(secMap[k]||0)<=goalMin*60):{current:0,best:0};
  const ic=n=>`<svg class="ic"><use href="#i-${n}"/></svg>`, dayWord=n=>`${n} day${n===1?"":"s"}`;
  $("stats-streaks").innerHTML=
    `<div class="stat"><small>${ic("drop")}HYDRATION (75% OF GOAL)</small><strong>${dayWord(hydration.current)}</strong><span>best: ${dayWord(hydration.best)}</span></div>`+
    `<div class="stat"><small>${ic("stretch")}MOVEMENT (1+ STRETCH)</small><strong>${dayWord(movement.current)}</strong><span>best: ${dayWord(movement.best)}</span></div>`+
    `<div class="stat"><small>${ic("target")}WITHIN PLAY LIMIT</small><strong>${goalMin>0?dayWord(limit.current):"—"}</strong><span>${goalMin>0?`best: ${dayWord(limit.best)}`:"set a daily limit in Settings"}</span></div>`;
  const count=k=>data.logs.filter(l=>l.kind===k).reduce((n,l)=>n+l.amount,0);
  const badges=[
    ["star","First session","Play your first tracked session",allSessions().length>0||!!sessionStart],
    ["drop","Hydrated","Reach your daily water goal once",Object.values(water).some(v=>v>=waterGoal)],
    ["flame","On a roll","3-day hydration streak",hydration.best>=3],
    ["stretch","Mover","Log 10 stretches",count("stretch")>=10],
    ["coffee","Break taker","Take 10 breaks",count("break")>=10],
    ["trophy","Balanced week","7 days in a row within your play limit",limit.best>=7],
    ["coffee","First break","Take your first break",count("break")>=1],
    ["drop","Hydration hero","Reach your daily water goal 3 times",Object.values(water).filter(v=>v>=waterGoal).length>=3],
    ["bolt","Marathon","Play a single session of 2 hours or more",allSessions().some(x=>x.seconds>=7200)],
    ["star","Balanced gamer","Finish 10 tracked sessions",allSessions().length>=10],
    ["eye","Eye guardian","Log 20 eye rests",count("eye")>=20],
    ["calendar","Week warrior","Play on 5 different days",new Set(allSessions().map(x=>dayKey(new Date(x.startedAt)))).size>=5],
    ["stretch","Movement streak","Stretch on 7 days in a row (best)",movement.best>=7],
    ["flame","Early bird","Start a session before 9 am",allSessions().some(x=>new Date(x.startedAt).getHours()<9)]
  ];
  $("stats-badges").innerHTML=badges.map(([icon,name,desc,done])=>`<div class="badge${done?"":" locked"}">${ic(icon)}<div>${name}<small>${desc}</small></div></div>`).join("");
}
function statsOpen(){ return $("page-stats").classList.contains("active"); }
function renderStatsIfOpen(){ if(statsOpen()) renderStats(); }

/* ============================================================ v5: recap, routines, snooze, weekly report */
function showRecap(info){
  if(!info||!$("recap-overlay"))return;
  lastEndedSession=info;
  const waterMl=getTodayLogs("water");
  $("recap-text").textContent=`${info.game||"Session"}: ${shortTime(info.seconds)}. Today so far: ${shortTime(todayGamingSeconds())} played, ${getTodayLogs("break")} break(s), ${waterMl} ml water, ${getTodayLogs("stretch")} stretch(es).`;
  $("recap-overlay").hidden=false;
}
function closeRecap(){ if($("recap-overlay"))$("recap-overlay").hidden=true; }
function saveMood(mood){
  if(!lastEndedSession)return;
  data.moods.unshift({at:new Date().toISOString(),mood,game:lastEndedSession.game,seconds:lastEndedSession.seconds});save();
  toast(`Mood saved: ${mood}.`);closeRecap();
}
function weekItems(offset,secMap){
  const now=new Date(), dow=(now.getDay()+6)%7;
  const start=new Date(now.getFullYear(),now.getMonth(),now.getDate()-dow+offset*7), items=[];
  for(let i=0;i<7;i++){ const d=new Date(start.getFullYear(),start.getMonth(),start.getDate()+i), k=dayKey(d); items.push({date:d,key:k,seconds:secMap[k]||0}); }
  return items;
}
function renderWeeklyReport(secMap){
  const el=$("weekly-report"); if(!el)return;
  const cur=weekItems(0,secMap), prev=weekItems(-1,secMap);
  const total=cur.reduce((n,i)=>n+i.seconds,0), prevTotal=prev.reduce((n,i)=>n+i.seconds,0);
  const from=cur[0].date.getTime(), to=from+7*86400000;
  const games=gameSeconds(from,to), top=Object.entries(games).sort((a,b)=>b[1]-a[1])[0];
  const inWeek=l=>{const t=Date.parse(l.at);return t>=from&&t<to;};
  const waterMl=data.logs.filter(l=>l.kind==="water"&&inWeek(l)).reduce((n,l)=>n+l.amount,0);
  const breaks=data.logs.filter(l=>l.kind==="break"&&inWeek(l)).length;
  const stretches=data.logs.filter(l=>l.kind==="stretch"&&inWeek(l)).length;
  const best=cur.reduce((b,i)=>i.seconds>b.seconds?i:b,cur[0]);
  const activeDays=cur.filter(i=>i.seconds>0).length;
  const diff=total-prevTotal;
  lastWeeklyReport=[
    "VITAL - Weekly Report",
    `Play time this week: ${shortTime(total)} (${diff===0?"same as":(diff>0?shortTime(diff)+" more than":shortTime(-diff)+" less than")} last week, ${shortTime(prevTotal)})`,
    `Days played: ${activeDays} of 7`,
    top?`Top game: ${top[0]} (${shortTime(top[1])})`:"Top game: none yet",
    `Water: ${waterMl.toLocaleString()} ml · Breaks: ${breaks} · Stretches: ${stretches}`,
    best.seconds?`Best day: ${best.date.toLocaleDateString(undefined,{weekday:"long",month:"short",day:"numeric"})} (${shortTime(best.seconds)})`:"Best day: no play yet"
  ].join("\n");
  el.textContent=lastWeeklyReport;
}
const ROUTINES={
  stretch:{title:"GUIDED STRETCH ROUTINE",kind:"stretch",steps:[["Neck rolls","Slowly roll your head in a gentle circle.",15],["Shoulder shrugs","Lift your shoulders to your ears, hold, drop.",15],["Arm across chest","Pull each arm gently across your chest.",15],["Stand and reach up","Stand up and reach for the ceiling, then relax.",15]]},
  eye:{title:"GUIDED EYE ROUTINE - 20-20-20",kind:"eye",steps:[["Look far away","Look at something at least 6 metres (20 feet) away. Blink slowly and relax.",20]]}
};
function startRoutine(type){
  const r=ROUTINES[type]; if(!r||routineTimer)return;
  routineState={r,step:0,left:r.steps[0][1],total:r.steps.reduce((n,st)=>n+st[2],0),done:0};
  $("routine-title").textContent=r.title; $("routine-overlay").hidden=false; updateRoutine();
  routineTimer=setInterval(()=>{
    routineState.left--; routineState.done++;
    if(routineState.left<=0){
      routineState.step++;
      if(routineState.step>=routineState.r.steps.length){ finishRoutine(false); return; }
      routineState.left=routineState.r.steps[routineState.step][1];
    }
    updateRoutine();
  },1000);
}
function updateRoutine(){
  if(!routineState)return;
  const [name,desc]=routineState.r.steps[routineState.step];
  $("routine-step").innerHTML=`<strong>${esc(name)}</strong><br>${esc(desc)}`;
  $("routine-countdown").textContent=fmt(routineState.left);
  $("routine-progress").style.width=`${Math.min(100,routineState.done/routineState.total*100)}%`;
}
function finishRoutine(cancelled){
  if(routineTimer){clearInterval(routineTimer);routineTimer=null;}
  $("routine-overlay").hidden=true;
  const kind=routineState?routineState.r.kind:null; routineState=null;
  if(!cancelled&&kind){ addLog(kind); toast("Routine complete - nice work."); }
}
function snoozeReminder(kind){
  reminderClock[kind]+=10*60000;   // fires 10 minutes later than it otherwise would
  if(autoSession) api("/api/snooze",{kind,minutes:10});
  render(); toast(`${kind[0].toUpperCase()+kind.slice(1)} reminder snoozed for 10 minutes.`);
}

/* ============================================================ v5: settings extras (games, limits, backup, autostart) */
async function refreshProcesses(){
  const sel=$("proc-select"); if(!sel)return;
  const r=await apiGet("/api/processes");
  if(!r||!r.ok){ toast("Helper offline - start VITAL first."); return; }
  sel.innerHTML='<option value="">- running apps -</option>'+r.processes.map(x=>`<option value="${esc(x)}">${esc(x)}</option>`).join("");
  toast(`${r.processes.length} running apps found.`);
}
async function refreshGamesList(){
  const el=$("games-list"); if(!el)return;
  const r=await apiGet("/api/games");
  if(!r||!r.ok){ el.textContent="Helper offline - your games list is unavailable right now."; return; }
  const custom=new Set(r.custom||[]);
  el.innerHTML=Object.entries(r.games).sort((a,b)=>a[1].localeCompare(b[1])).map(([exe,name])=>
    `<div class="grow"><span>${esc(name)} <small>${esc(exe)}</small></span>${custom.has(exe)?`<button class="btn sm" data-remove-game="${esc(exe)}">Remove</button>`:'<small class="muted">built-in</small>'}</div>`).join("");
}
function renderGameLimits(){
  const el=$("game-limits-list"); if(!el)return;
  const entries=Object.entries(data.gameLimits||{});
  el.innerHTML=entries.length?entries.map(([g,m])=>`<div class="grow"><span>${esc(g)}</span><b>${m} min/day</b><button class="btn sm" data-remove-limit="${esc(g)}">Remove</button></div>`).join(""):"No per-game limits set.";
}
async function setGameLimit(game,minutes){
  data.gameLimits=data.gameLimits||{}; 
  if(minutes>0)data.gameLimits[game]=minutes; else delete data.gameLimits[game];
  save(); renderGameLimits();
  const r=await api("/api/game-limits",{game,minutes});
  toast(r&&r.ok?(minutes>0?`Limit set: ${game} ${minutes} min/day.`:`Limit removed for ${game}.`):"Saved in this browser - helper offline, so the limit will sync when it reconnects.");
}
async function downloadBackup(){
  const helper=await apiGet("/api/backup");
  const payload={app:"VITAL",version:5,exportedAt:new Date().toISOString(),helper:helper||null,local:data};
  const a=document.createElement("a");
  a.href=URL.createObjectURL(new Blob([JSON.stringify(payload,null,1)],{type:"application/json"}));a.download="vital-backup.json";
  document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(a.href),1000);
  toast(helper?"Full backup downloaded.":"Backup downloaded (browser data only - helper was offline).");
}
async function restoreBackup(file){
  try{
    const payload=JSON.parse(await file.text());
    if(payload.local){ data={...loadData(),...payload.local,settings:{...DEFAULTS,...(payload.local.settings||{})},ui:{accent:"red",theme:"dark",...(payload.local.ui||{})},moods:payload.local.moods||[],gameLimits:payload.local.gameLimits||{}}; save(); }
    if(payload.helper){ const r=await api("/api/restore",payload.helper); if(!r||!r.ok) toast("Browser data restored, but the helper part failed (helper offline?)."); }
    await fetchRemoteSessions(); applyUI(); syncChoices(); renderGameLimits(); refreshViews(); toast("Backup restored.");
  }catch{ toast("That file is not a valid VITAL backup."); }
}
async function toggleAutostart(){
  const r=await api("/api/autostart",{enabled:!autostartOn});
  if(!r){ toast("Helper offline - auto-start can only be changed while VITAL is running."); return; }
  if(!r.ok){ toast(`Auto-start failed: ${r.error||"unknown error"}`); return; }
  autostartOn=!!r.autostart; $("autostart-status").textContent=autostartOn?"on":"off";
  toast(`Auto-start with Windows ${autostartOn?"enabled":"disabled"}.`);
}

/* ============================================================ events */
document.querySelectorAll(".nav").forEach(btn=>btn.addEventListener("click",()=>{
  document.querySelectorAll(".nav").forEach(x=>x.classList.remove("active"));document.querySelectorAll(".page").forEach(x=>x.classList.remove("active"));
  btn.classList.add("active");$(`page-${btn.dataset.page}`).classList.add("active");
  if(btn.dataset.page==="games")renderGames();if(btn.dataset.page==="history")loadHistory();if(btn.dataset.page==="settings")syncChoices();if(btn.dataset.page==="stats")renderStats();
}));
$("stats-week").addEventListener("click",()=>{statsMode="week";statsOffset=0;renderStats();});
$("stats-month").addEventListener("click",()=>{statsMode="month";statsOffset=0;renderStats();});
$("stats-prev").addEventListener("click",()=>{statsOffset--;renderStats();});
$("stats-next").addEventListener("click",()=>{if(statsOffset<0){statsOffset++;renderStats();}});
$("start-btn").addEventListener("click",startSession);$("stop-btn").addEventListener("click",()=>stopSession());
$("stretch-btn").addEventListener("click",()=>addLog("stretch"));$("hub-stretch").addEventListener("click",()=>addLog("stretch"));$("eye-btn").addEventListener("click",()=>addLog("eye"));
$("break-btn").addEventListener("click",startBreak);$("hub-break").addEventListener("click",startBreak);
document.querySelectorAll("[data-water]").forEach(b=>b.addEventListener("click",()=>addLog("water",Number(b.dataset.water))));
$("log-water-btn").addEventListener("click",()=>{const n=Number($("custom-ml").value);if(!Number.isInteger(n)||n<1||n>5000){toast("Enter an amount from 1 to 5000 ml.");return;}$("custom-ml").value="";addLog("water",n);});
$("session-table").addEventListener("click",e=>{
  const b=e.target.closest("[data-edit],[data-del]");if(!b)return;
  if(b.dataset.edit!==undefined) editSession(historyRows[Number(b.dataset.edit)]); else deleteSession(historyRows[Number(b.dataset.del)]);
});
$("export-sessions").addEventListener("click",exportSessions);$("export-logs").addEventListener("click",exportLogs);
$("ui-theme").addEventListener("change",e=>{data.ui.theme=e.target.value;save();applyUI();renderStatsIfOpen();});
$("ui-accent").addEventListener("change",e=>{data.ui.accent=e.target.value;save();applyUI();renderStatsIfOpen();});
document.querySelectorAll("[data-snooze]").forEach(b=>b.addEventListener("click",()=>snoozeReminder(b.dataset.snooze)));
$("guided-stretch").addEventListener("click",()=>startRoutine("stretch"));
$("guided-eye").addEventListener("click",()=>startRoutine("eye"));
$("routine-cancel").addEventListener("click",()=>finishRoutine(true));
$("end-break-btn").addEventListener("click",()=>{ breakUntil=0; if(autoSession)api("/api/break"); render(); toast("Break ended early."); });
$("recap-close").addEventListener("click",closeRecap);
document.querySelectorAll("[data-mood]").forEach(b=>b.addEventListener("click",()=>saveMood(b.dataset.mood)));
$("copy-report").addEventListener("click",async()=>{ try{ await navigator.clipboard.writeText(lastWeeklyReport); toast("Weekly report copied."); }catch{ toast("Copy failed - your browser blocked clipboard access."); } });
$("refresh-processes").addEventListener("click",refreshProcesses);
$("proc-select").addEventListener("change",e=>{ if(e.target.value)$("game-exe").value=e.target.value; });
$("add-game-btn").addEventListener("click",async()=>{
  const exe=$("game-exe").value.trim(), name=$("game-name").value.trim();
  if(!exe||!name){ toast("Enter both the .exe name and a display name."); return; }
  const r=await api("/api/games/add",{exe,name});
  if(!r||!r.ok){ toast(r&&r.error?`Could not add game: ${r.error}`:"Helper offline - games can only be added while VITAL is running."); return; }
  $("game-exe").value="";$("game-name").value=""; refreshGamesList(); toast(`${name} added - it will be tracked from now on.`);
});
$("games-list").addEventListener("click",async e=>{
  const b=e.target.closest("[data-remove-game]"); if(!b)return;
  const r=await api("/api/games/remove",{exe:b.dataset.removeGame});
  if(!r||!r.ok){ toast("Could not remove that game (helper offline?)."); return; }
  refreshGamesList(); toast("Game removed.");
});
$("set-limit-btn").addEventListener("click",()=>{
  const game=$("limit-game").value.trim(), minutes=Number($("limit-minutes").value);
  if(!game||!Number.isInteger(minutes)||minutes<0||minutes>1440){ toast("Enter a game name and minutes from 0 to 1440."); return; }
  setGameLimit(game,minutes);
});
$("game-limits-list").addEventListener("click",e=>{ const b=e.target.closest("[data-remove-limit]"); if(b)setGameLimit(b.dataset.removeLimit,0); });
$("backup-btn").addEventListener("click",downloadBackup);
$("restore-file").addEventListener("change",e=>{ if(e.target.files[0])restoreBackup(e.target.files[0]); e.target.value=""; });
$("autostart-btn").addEventListener("click",toggleAutostart);
$("test-notify").addEventListener("click",async()=>{
  if(!detectorConnected){toast("Start the helper (start_vital.bat) and open http://127.0.0.1:8765 first.");return;}
  await api("/api/test-notification");toast("Test sent — look at the bottom-right corner of your screen.");
});

/* ============================================================ game detector (helper.py) */
async function fetchRemoteSessions(){
  lastRemoteFetch=Date.now();
  try{
    const r=await fetch("/api/sessions",{cache:"no-store"});
    if(r.ok){remoteSessions=(await r.json()).sessions||[];}
  }catch{}
}
function followHelperReminders(status){          // during a game session the helper owns the reminder timers
  const rm=status.reminders;
  if(rm&&rm.clocks){ for(const k of KINDS) if(rm.clocks[k]) reminderClock[k]=rm.clocks[k]; breakUntil=rm.break_until||0; }
}
function showHelperEvents(status){
  const ev=status.events||[];
  if(lastEventId===null){ lastEventId=ev.reduce((m,e)=>Math.max(m,e.id),0); return; }
  for(const e of ev) if(e.id>lastEventId){ lastEventId=e.id; toast(`${e.title}: ${e.message}`); }
}
async function pollGameDetector(){
  try{
    const response=await fetch("/api/status",{cache:"no-store"});
    if(!response.ok) throw new Error("Detector API unavailable");
    const status=await response.json();
    const firstConnect=!detectorConnected;
    detectorConnected=!!status.ok;
    gameRunning=!!status.game_running;currentGame=status.game||null;
    if(firstConnect){ await fetchRemoteSessions(); pushSettings(); refreshGamesList(); renderGameLimits();
      if(status.game_limits){ data.gameLimits=status.game_limits; save(); renderGameLimits(); }
      if(typeof status.autostart==="boolean"){ autostartOn=status.autostart; const el=$("autostart-status"); if(el)el.textContent=autostartOn?"on":"off"; }
    }
    const s=status.session;
    if(s&&s.active){
      if(sessionStart!==s.startedAt){            // a game session is running -> follow it
        if(sessionStart&&!autoSession) stopSession(true);
        sessionStart=s.startedAt;autoSession=true;data.activeSessionStart=null;save();
        toast(`${s.game} detected — tracking started automatically.`);
      }
      followHelperReminders(status);
    }else if(autoSession&&sessionStart){        // helper closed the session -> game is over
      const ended={game:currentGame||"Game",seconds:Math.max(0,Math.round((Date.now()-Date.parse(sessionStart))/1000))};
      sessionStart=null;autoSession=false;breakUntil=0;
      await fetchRemoteSessions();loadHistory();renderStatsIfOpen();
      toast("Game closed — session saved.");
      if(ended.seconds>=10) showRecap(ended);
    }
    showHelperEvents(status);
    if(Date.now()-lastRemoteFetch>30000) await fetchRemoteSessions();
  }catch(error){
    detectorConnected=false;gameRunning=false;currentGame=null;
    if(autoSession){sessionStart=null;autoSession=false;}
  }
  render();
}

/* ============================================================ start */
if("Notification"in window&&Notification.permission==="default")document.body.addEventListener("click",()=>Notification.requestPermission(),{once:true});
applyUI();buildChoices();syncChoices();renderGameLimits();
$("clock").textContent=new Date().toLocaleTimeString();render();loadHistory();
pollGameDetector();
setInterval(()=>{$("clock").textContent=new Date().toLocaleTimeString();render();remindersTick();if(++tick%30===0){renderStatsIfOpen();if(gamesOpen())renderGames();}},1000);
setInterval(pollGameDetector,3000);
