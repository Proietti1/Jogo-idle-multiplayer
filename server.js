// Jogo Idle Multiplayer — protótipo
// Servidor Node.js: HTTP (arquivos do cliente) + WebSocket (tempo real)
// Sem senha: o jogador entra só com apelido. Veja o README antes de publicar.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(__dirname, 'data');
const SAVE_FILE = path.join(DATA_DIR, 'players.json');

// ---------- Persistência simples em JSON ----------
let saved = {};
try {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (fs.existsSync(SAVE_FILE)) saved = JSON.parse(fs.readFileSync(SAVE_FILE, 'utf8')) || {};
} catch (e) { console.warn('Não consegui ler o save, começando vazio:', e.message); saved = {}; }

let saveTimer = null;
function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(SAVE_FILE, JSON.stringify(saved, null, 2));
    } catch (e) { console.warn('Não consegui salvar (disco só-leitura?):', e.message); }
  }, 1000);
}

// ---------- Mundo compartilhado ----------
const HUNTS = [
  { name: 'Elfos de Yalahar', monsters: ['Elf Scout', 'Elf Arcanist', 'Elf'] },
  { name: 'Orcs da Fortaleza', monsters: ['Orc Warrior', 'Orc Shaman', 'Orc Berserker'] },
  { name: 'Pântano Sombrio', monsters: ['Swamp Troll', 'Bog Raider', 'Witch'] },
  { name: 'Pirâmide Antiga', monsters: ['Mummy', 'Scarab', 'Ancient Scarab'] },
  { name: 'Vulcão dos Dragões', monsters: ['Dragon', 'Dragon Lord', 'Fire Elemental'] },
];
let huntIndex = 0;
let wave = 1;          // 1..10, a 10 é boss
let loop = 1;          // cada volta completa aumenta a dificuldade
let monsters = [];
let monsterSeq = 1;

function spawnWave() {
  const hunt = HUNTS[huntIndex];
  const isBoss = wave === 10;
  const count = isBoss ? 1 : 3 + Math.floor(Math.random() * 3); // 3 a 5
  monsters = [];
  for (let i = 0; i < count; i++) {
    const baseHp = (60 + wave * 35 + huntIndex * 120) * (1 + (loop - 1) * 0.6);
    const hp = Math.round(isBoss ? baseHp * 8 : baseHp * (0.8 + Math.random() * 0.5));
    monsters.push({
      id: monsterSeq++,
      name: isBoss ? `BOSS ${hunt.monsters[0]}` : hunt.monsters[Math.floor(Math.random() * hunt.monsters.length)],
      hp, maxHp: hp,
      x: 55 + Math.random() * 38,   // % da arena, lado direito
      y: 15 + Math.random() * 65,
      boss: isBoss,
    });
  }
}
spawnWave();

// ---------- Jogadores ----------
const clients = new Map(); // ws -> player (online)
function xpForLevel(level) { return Math.round(100 * Math.pow(level, 1.45)); }
function newPlayer(nick) {
  return {
    nick, level: 1, xp: 0, gold: 50,
    hp: 350, maxHp: 350, mp: 355, maxMp: 355,
    potions: 3, weapon: 1, armor: 1, xpBoostUntil: 0,
    combo: 0, kills: 0, x: 12 + Math.random() * 30, y: 20 + Math.random() * 60,
  };
}
function publicPlayer(p) {
  return { nick: p.nick, level: p.level, xp: p.xp, xpNext: xpForLevel(p.level), gold: p.gold,
    hp: Math.round(p.hp), maxHp: p.maxHp, mp: Math.round(p.mp), maxMp: p.maxMp,
    potions: p.potions, weapon: p.weapon, armor: p.armor, combo: p.combo, kills: p.kills,
    x: p.x, y: p.y, xpBoost: p.xpBoostUntil > Date.now() };
}
function storePlayer(p) {
  const { nick, level, xp, gold, potions, weapon, armor, kills } = p;
  saved[nick.toLowerCase()] = { nick, level, xp, gold, potions, weapon, armor, kills };
  scheduleSave();
}
function gainXp(p, amount) {
  if (p.xpBoostUntil > Date.now()) amount = Math.round(amount * 1.5);
  p.xp += amount;
  while (p.xp >= xpForLevel(p.level)) {
    p.xp -= xpForLevel(p.level); p.level++;
    p.maxHp += 25; p.maxMp += 15; p.hp = p.maxHp; p.mp = p.maxMp;
    broadcast({ type: 'system', text: `⭐ ${p.nick} subiu para o nível ${p.level}!` });
  }
}

// ---------- Rede ----------
function send(ws, obj) { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); }
function broadcast(obj) { const s = JSON.stringify(obj); for (const ws of clients.keys()) if (ws.readyState === 1) ws.send(s); }
function stateMsg() {
  const online = [...clients.values()].map(publicPlayer);
  const leaderboard = Object.values(saved)
    .map(s => ({ nick: s.nick, level: s.level, xp: s.xp, gold: s.gold, kills: s.kills || 0 }))
    .sort((a, b) => b.level - a.level || b.xp - a.xp).slice(0, 10);
  return { type: 'state', hunt: HUNTS[huntIndex].name, wave, loop, monsters, online, leaderboard };
}
function broadcastState() { broadcast(stateMsg()); }

// ---------- Combate automático (servidor manda) ----------
function hitMonster(p, dmg, label) {
  const m = monsters.find(m => m.hp > 0);
  if (!m) return;
  dmg = Math.max(1, Math.round(dmg * (0.85 + Math.random() * 0.4)));
  m.hp -= dmg; p.combo++;
  broadcast({ type: 'hit', nick: p.nick, monsterId: m.id, dmg, label: label || '', combo: p.combo, x: m.x, y: m.y });
  if (m.hp <= 0) {
    const xp = Math.round((18 + wave * 6 + huntIndex * 25) * (m.boss ? 8 : 1) * (1 + (loop - 1) * 0.4));
    const gold = Math.round((8 + Math.random() * 14 + huntIndex * 10) * (m.boss ? 10 : 1));
    p.gold += gold; p.kills++; gainXp(p, xp); storePlayer(p);
    broadcast({ type: 'kill', nick: p.nick, monster: m.name, xp, gold });
    monsters = monsters.filter(x => x.id !== m.id);
    if (monsters.length === 0) {
      if (wave >= 10) { wave = 1; loop++; huntIndex = (huntIndex + 1) % HUNTS.length;
        broadcast({ type: 'system', text: `🏆 Boss derrotado! Loop ${loop} — nova hunt: ${HUNTS[huntIndex].name}` }); }
      else wave++;
      spawnWave();
    }
  }
}
setInterval(() => {
  if (clients.size === 0) return;
  for (const p of clients.values()) {
    p.mp = Math.min(p.maxMp, p.mp + 4);
    p.hp = Math.min(p.maxHp, p.hp + 1.5);
    // ataque idle automático
    hitMonster(p, 8 + p.level * 2.2 + p.weapon * 6, '');
    // monstro revida um pouco
    if (Math.random() < 0.55) {
      const raw = 3 + wave * 1.1 + huntIndex * 3 + (loop - 1) * 2;
      p.hp -= Math.max(0, raw - p.armor * 1.2);
      if (p.hp <= 0) { p.hp = p.maxHp; p.mp = p.maxMp; p.combo = 0; p.gold = Math.max(0, p.gold - 20);
        broadcast({ type: 'system', text: `💀 ${p.nick} caiu e voltou ao templo (-20 gold).` }); storePlayer(p); }
    }
  }
  broadcastState();
}, 900);

// ---------- HTTP (cliente embutido, arquivo único) ----------
const CLIENT_HTML = "<!DOCTYPE html>\n<html lang=\"pt-BR\">\n<head>\n<meta charset=\"UTF-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<title>Jogo Idle Multiplayer</title>\n<style>\n*{box-sizing:border-box}body{margin:0;font-family:system-ui,Arial,sans-serif;background:#14101f;color:#f3efff}\n.hidden{display:none!important}.err{color:#ff8a8a;min-height:1.2em}\n#join{min-height:100vh;display:grid;place-items:center;padding:20px;background:radial-gradient(circle at 50% 30%,#3b2a63,#14101f 70%)}\n.card{background:#221a38;border:2px solid #7c5cff;border-radius:16px;padding:28px;max-width:430px;width:100%;text-align:center;box-shadow:0 18px 50px #0008}\n.card input,#chatForm input{width:100%;padding:13px;border-radius:10px;border:1px solid #6650a8;background:#171126;color:#fff;font-size:17px;margin:10px 0}\nbutton{background:#7c5cff;color:#fff;border:0;border-radius:10px;padding:11px 14px;font-weight:700;cursor:pointer}\nbutton:hover{background:#9377ff}button:active{transform:scale(.97)}\n#joinBtn{width:100%;font-size:17px;padding:14px}\nheader{display:flex;justify-content:space-between;gap:16px;align-items:center;padding:12px 16px;background:#221a38;border-bottom:2px solid #45336f;flex-wrap:wrap}\n.bar{position:relative;width:min(420px,78vw);height:20px;background:#0d0a17;border:1px solid #000;border-radius:6px;overflow:hidden;margin:4px 0}\n.bar>div{height:100%;transition:width .35s}.bar span{position:absolute;inset:0;text-align:center;font-size:12px;font-weight:800;text-shadow:0 1px 2px #000;line-height:20px}\n.hp>div{background:linear-gradient(90deg,#b91c1c,#ef4444)}.mp>div{background:linear-gradient(90deg,#1d4ed8,#38bdf8)}.xp>div{background:linear-gradient(90deg,#a16207,#facc15)}\n.stats{display:flex;gap:14px;font-weight:800;flex-wrap:wrap}\nmain{display:grid;grid-template-columns:minmax(0,1fr) 320px;gap:14px;padding:14px;max-width:1280px;margin:auto}\n@media(max-width:850px){main{grid-template-columns:1fr}}\n.huntBar{display:flex;justify-content:space-between;gap:10px;background:#2c2147;padding:10px 12px;border-radius:10px 10px 0 0;font-weight:800;flex-wrap:wrap}\ncanvas{width:100%;height:auto;display:block;background:#4a3520;border:2px solid #45336f;border-top:0;image-rendering:pixelated;touch-action:manipulation}\n.hint{color:#cbbfff;font-size:13px}\n.actions,.tabs{display:flex;gap:8px;flex-wrap:wrap;margin:10px 0}.actions button{flex:1;min-width:118px;background:#34265a;border:1px solid #7c5cff}\n.tab{background:#221a38;border-radius:12px;padding:14px;display:flex;gap:8px;flex-wrap:wrap}\naside{background:#221a38;border-radius:14px;padding:14px;height:fit-content}\naside h2{margin:8px 0}#onlineList{margin:0;padding-left:18px}\n#chat{height:300px;overflow:auto;background:#171126;border-radius:10px;padding:10px;font-size:14px}\n#chat div{margin:5px 0;overflow-wrap:anywhere}.sys{color:#c4b5fd;font-style:italic}\n#chatForm{display:flex;gap:7px}#chatForm input{margin:8px 0}\n\n</style>\n</head>\n<body>\n<div id=\"join\">\n  <div class=\"card\">\n    <h1>\ud83c\udff9 Jogo Idle Multiplayer</h1>\n    <p>Escolha seu apelido e entre na hunt com seus amigos.<br>\n    <small>Prot\u00f3tipo sem senha: quem usar o mesmo apelido continua o mesmo personagem. N\u00e3o use apelido de outra pessoa.</small></p>\n    <input id=\"nick\" maxlength=\"20\" placeholder=\"Ex.: Bobbeck\" autocomplete=\"off\">\n    <button id=\"joinBtn\">Entrar no jogo</button>\n    <p id=\"joinErr\" class=\"err\"></p>\n  </div>\n</div>\n\n<header id=\"hud\" class=\"hidden\">\n  <div>\n    <strong id=\"meName\">\u2014</strong> <span id=\"meInfo\"></span>\n    <div class=\"bar hp\"><div id=\"hpFill\"></div><span id=\"hpText\"></span></div>\n    <div class=\"bar mp\"><div id=\"mpFill\"></div><span id=\"mpText\"></span></div>\n    <div class=\"bar xp\"><div id=\"xpFill\"></div><span id=\"xpText\"></span></div>\n  </div>\n  <div class=\"stats\">\n    <span id=\"gold\">\ud83e\ude99 0</span><span id=\"potions\">\ud83e\uddea 0</span><span id=\"combo\">Combo x0</span>\n  </div>\n</header>\n\n<main id=\"game\" class=\"hidden\">\n  <section class=\"arenaWrap\">\n    <div class=\"huntBar\"><span id=\"huntName\"></span><span id=\"waveInfo\"></span><span id=\"onlineCount\"></span></div>\n    <canvas id=\"arena\" width=\"900\" height=\"560\"></canvas>\n    <p class=\"hint\">Toque/clique na arena para mover seu personagem. O ataque idle \u00e9 autom\u00e1tico.</p>\n    <div class=\"actions\">\n      <button data-act=\"attack\">\u2694\ufe0f ATK</button>\n      <button data-skill=\"1\">\ud83c\udff9 Flecha Divina<br><small>30 MP</small></button>\n      <button data-skill=\"2\">\u2728 Cura<br><small>40 MP</small></button>\n      <button data-skill=\"3\">\ud83c\udf27\ufe0f Chuva de Flechas<br><small>70 MP</small></button>\n      <button data-act=\"potion\">\ud83e\uddea Po\u00e7\u00e3o HP</button>\n    </div>\n    <nav class=\"tabs\">\n      <button data-tab=\"shop\">\ud83d\uded2 Loja</button>\n      <button data-tab=\"inv\">\ud83c\udf92 Invent\u00e1rio</button>\n      <button data-tab=\"rank\">\ud83c\udfc6 Ranking</button>\n    </nav>\n    <div id=\"tab-shop\" class=\"tab\">\n      <button data-buy=\"potion\">Po\u00e7\u00e3o de HP \u2014 25 gold</button>\n      <button data-buy=\"weapon\" id=\"buyWeapon\">Melhorar arco</button>\n      <button data-buy=\"armor\" id=\"buyArmor\">Melhorar armadura</button>\n      <button data-buy=\"xpboost\">XP +50% por 10 min \u2014 150 gold</button>\n    </div>\n    <div id=\"tab-inv\" class=\"tab hidden\"><p id=\"invText\"></p></div>\n    <div id=\"tab-rank\" class=\"tab hidden\"><ol id=\"rankList\"></ol></div>\n  </section>\n\n  <aside>\n    <h2>\ud83d\udc65 Online</h2>\n    <ul id=\"onlineList\"></ul>\n    <h2>\ud83d\udcac Chat</h2>\n    <div id=\"chat\"></div>\n    <form id=\"chatForm\"><input id=\"chatInput\" maxlength=\"200\" placeholder=\"Mensagem...\" autocomplete=\"off\"><button>Enviar</button></form>\n  </aside>\n</main>\n<script>\n'use strict';\nconst $ = (s) => document.querySelector(s);\nlet ws = null, myNick = '', state = null;\nconst floaters = []; // dano flutuante {x,y,text,t,color}\n\nfunction esc(s){ const d=document.createElement('div'); d.textContent=String(s); return d.innerHTML; }\nfunction addChat(html, cls){\n  const box=$('#chat'); const div=document.createElement('div');\n  if(cls) div.className=cls; div.innerHTML=html; box.appendChild(div);\n  while(box.children.length>120) box.firstChild.remove();\n  box.scrollTop=box.scrollHeight;\n}\nfunction connect(nick){\n  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';\n  ws = new WebSocket(`${proto}//${location.host}`);\n  ws.onopen = () => ws.send(JSON.stringify({type:'join', nick}));\n  ws.onmessage = (ev) => {\n    const m = JSON.parse(ev.data);\n    if(m.type==='error'){ $('#joinErr').textContent=m.text; addChat(esc(m.text),'sys'); }\n    else if(m.type==='welcome'){\n      myNick=m.nick; localStorage.setItem('idleNick', myNick);\n      $('#join').classList.add('hidden'); $('#hud').classList.remove('hidden'); $('#game').classList.remove('hidden');\n      addChat(esc(m.text),'sys');\n    }\n    else if(m.type==='state'){ state=m; render(); }\n    else if(m.type==='chat'){ addChat(`<strong>${esc(m.nick)}:</strong> ${esc(m.text)}`); }\n    else if(m.type==='system'){ addChat(esc(m.text),'sys'); }\n    else if(m.type==='hit'){ floaters.push({x:m.x,y:m.y,text:`-${m.dmg}${m.label?' '+m.label:''}`,t:Date.now(),color:m.nick===myNick?'#fde68a':'#fff'}); }\n    else if(m.type==='kill'){ addChat(`\u2694\ufe0f ${esc(m.nick)} derrotou ${esc(m.monster)} (+${m.xp} XP, +${m.gold} gold)`,'sys'); }\n  };\n  ws.onclose = () => addChat('Conex\u00e3o caiu. Recarregue a p\u00e1gina para voltar.','sys');\n}\n$('#nick').value = localStorage.getItem('idleNick') || '';\n$('#joinBtn').onclick = () => { const n=$('#nick').value.trim(); if(n.length<2){$('#joinErr').textContent='Digite um apelido.';return;} connect(n); };\n$('#nick').addEventListener('keydown', e=>{ if(e.key==='Enter') $('#joinBtn').click(); });\n\nfunction send(o){ if(ws && ws.readyState===1) ws.send(JSON.stringify(o)); }\ndocument.querySelectorAll('[data-act]').forEach(b=>b.onclick=()=>send({type:b.dataset.act}));\ndocument.querySelectorAll('[data-skill]').forEach(b=>b.onclick=()=>send({type:'skill',id:Number(b.dataset.skill)}));\ndocument.querySelectorAll('[data-buy]').forEach(b=>b.onclick=()=>send({type:'buy',item:b.dataset.buy}));\ndocument.querySelectorAll('[data-tab]').forEach(b=>b.onclick=()=>{\n  ['shop','inv','rank'].forEach(t=>$('#tab-'+t).classList.toggle('hidden', t!==b.dataset.tab));\n});\n$('#chatForm').onsubmit = (e)=>{ e.preventDefault(); const v=$('#chatInput').value.trim(); if(v) send({type:'chat',text:v}); $('#chatInput').value=''; };\n$('#arena').addEventListener('click', (e)=>{\n  const r=e.target.getBoundingClientRect();\n  send({type:'move', x:(e.clientX-r.left)/r.width*100, y:(e.clientY-r.top)/r.height*100});\n});\n\nfunction bar(fill,text,val,max,label){\n  $(fill).style.width = Math.max(0,Math.min(100,val/max*100))+'%';\n  $(text).textContent = `${label} ${Math.round(val)}/${max}`;\n}\nfunction render(){\n  if(!state) return;\n  const me = state.online.find(p=>p.nick===myNick);\n  $('#huntName').textContent = '\ud83c\udf32 '+state.hunt;\n  $('#waveInfo').textContent = `Wave ${state.wave}/10 \u00b7 Loop ${state.loop}${state.wave===10?' \u00b7 BOSS':''}`;\n  $('#onlineCount').textContent = `\ud83d\udfe2 ${state.online.length} online`;\n  $('#onlineList').innerHTML = state.online.map(p=>`<li>${esc(p.nick)} \u2014 Nv ${p.level}</li>`).join('') || '<li>Ningu\u00e9m</li>';\n  $('#rankList').innerHTML = state.leaderboard.map(p=>`<li><strong>${esc(p.nick)}</strong> \u2014 Nv ${p.level} \u00b7 ${p.gold} gold \u00b7 ${p.kills} kills</li>`).join('');\n  if(me){\n    $('#meName').textContent = me.nick;\n    $('#meInfo').textContent = `Paladin \u00b7 N\u00edvel ${me.level}${me.xpBoost?' \u00b7 XP +50% ativo':''}`;\n    bar('#hpFill','#hpText',me.hp,me.maxHp,'HP'); bar('#mpFill','#mpText',me.mp,me.maxMp,'MP');\n    bar('#xpFill','#xpText',me.xp,me.xpNext,'XP');\n    $('#gold').textContent='\ud83e\ude99 '+me.gold; $('#potions').textContent='\ud83e\uddea '+me.potions;\n    $('#combo').textContent='Combo x'+me.combo;\n    $('#buyWeapon').textContent=`Melhorar arco (Nv ${me.weapon} \u2192 ${me.weapon+1}) \u2014 ${120*me.weapon} gold`;\n    $('#buyArmor').textContent=`Melhorar armadura (Nv ${me.armor} \u2192 ${me.armor+1}) \u2014 ${100*me.armor} gold`;\n    $('#invText').textContent=`Arco n\u00edvel ${me.weapon} \u00b7 Armadura n\u00edvel ${me.armor} \u00b7 Po\u00e7\u00f5es de HP: ${me.potions} \u00b7 Monstros derrotados: ${me.kills}`;\n  }\n  draw();\n}\n\n// ----- Arena pixel-art desenhada no canvas (sem imagens externas) -----\nfunction px(ctx,x,y,w,h,color){ ctx.fillStyle=color; ctx.fillRect(Math.round(x),Math.round(y),w,h); }\nfunction draw(){\n  const c=$('#arena'), ctx=c.getContext('2d'), W=c.width, H=c.height;\n  // ch\u00e3o quadriculado\n  for(let y=0;y<H;y+=36) for(let x=0;x<W;x+=36) px(ctx,x,y,36,36,((x+y)/36)%2?'#5b4128':'#65492d');\n  // grama e madeira decorativas (posi\u00e7\u00f5es fixas)\n  [[60,60],[820,80],[120,470],[760,470],[450,40]].forEach(([x,y])=>{px(ctx,x,y,54,28,'#2f6b2f');px(ctx,x+8,y-12,38,18,'#3c8a3c');});\n  px(ctx,0,H-46,W,46,'#7a5a34'); for(let x=0;x<W;x+=60) px(ctx,x,H-46,4,46,'#5e4426');\n  if(!state) return;\n  const X=v=>v/100*W, Y=v=>v/100*H;\n  // monstros (elfos verdes / boss maior)\n  for(const m of state.monsters){\n    const x=X(m.x), y=Y(m.y), s=m.boss?2.1:1.25;\n    px(ctx,x-13*s,y-28*s,26*s,16*s,'#d9b48a');            // cabe\u00e7a\n    px(ctx,x-18*s,y-34*s,8*s,12*s,'#d9b48a'); px(ctx,x+10*s,y-34*s,8*s,12*s,'#d9b48a'); // orelhas\n    px(ctx,x-15*s,y-12*s,30*s,34*s,m.boss?'#7f1d1d':'#166534'); // corpo\n    px(ctx,x-12*s,y+22*s,9*s,18*s,'#374151'); px(ctx,x+3*s,y+22*s,9*s,18*s,'#374151'); // pernas\n    ctx.font='bold 13px system-ui'; ctx.textAlign='center';\n    ctx.fillStyle='#000'; ctx.fillText(m.name,x+1,y-42*s+1);\n    ctx.fillStyle=m.boss?'#fca5a5':'#bbf7d0'; ctx.fillText(m.name,x,y-42*s);\n    px(ctx,x-30,y-38*s,60,7,'#111'); px(ctx,x-29,y-37*s,58*Math.max(0,m.hp/m.maxHp),5,'#22c55e');\n  }\n  // jogadores (paladino de vermelho/dourado)\n  for(const p of state.online){\n    const x=X(p.x), y=Y(p.y), me=p.nick===myNick;\n    if(me){ ctx.strokeStyle='#facc15'; ctx.lineWidth=3; ctx.beginPath(); ctx.arc(x,y+4,30,0,7); ctx.stroke(); }\n    px(ctx,x-11,y-30,22,15,'#e7b98d'); px(ctx,x-12,y-38,24,10,'#92400e'); // cabe\u00e7a/cabelo\n    px(ctx,x-14,y-15,28,34,'#b91c1c'); px(ctx,x-14,y+2,28,6,'#f59e0b');   // t\u00fanica/cinto\n    px(ctx,x-11,y+19,8,18,'#1f2937'); px(ctx,x+3,y+19,8,18,'#1f2937');    // pernas\n    px(ctx,x+16,y-24,4,42,'#a16207'); // arco (haste)\n    ctx.font='bold 14px system-ui'; ctx.textAlign='center';\n    ctx.fillStyle='#000'; ctx.fillText(`${p.nick} \u00b7 ${p.level}`,x+1,y-44);\n    ctx.fillStyle=me?'#fde68a':'#fff'; ctx.fillText(`${p.nick} \u00b7 ${p.level}`,x,y-45);\n    px(ctx,x-26,y-42,52,6,'#111'); px(ctx,x-25,y-41,50*Math.max(0,p.hp/p.maxHp),4,'#ef4444');\n  }\n  // dano flutuante\n  const now=Date.now();\n  for(let i=floaters.length-1;i>=0;i--){\n    const f=floaters[i], age=now-f.t; if(age>1100){floaters.splice(i,1);continue;}\n    ctx.font='bold 16px system-ui'; ctx.textAlign='center'; ctx.globalAlpha=1-age/1100;\n    ctx.fillStyle=f.color; ctx.fillText(f.text,X(f.x),Y(f.y)-55-age/22); ctx.globalAlpha=1;\n  }\n}\nsetInterval(()=>{ if(state) draw(); }, 120);\n\n</script>\n</body>\n</html>\n";
const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0];
  if (urlPath === '/health') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok'); }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(CLIENT_HTML);
});

// ---------- WebSocket ----------
const wss = new WebSocketServer({ server });
wss.on('connection', (ws) => {
  let player = null;
  let lastChat = 0;
  ws.on('message', (raw) => {
    let msg; try { msg = JSON.parse(raw); } catch { return; }
    if (msg.type === 'join' && !player) {
      const nick = String(msg.nick || '').trim().replace(/[^\p{L}\p{N}_\- ]/gu, '').slice(0, 20);
      if (nick.length < 2) return send(ws, { type: 'error', text: 'Escolha um apelido com pelo menos 2 letras.' });
      if ([...clients.values()].some(p => p.nick.toLowerCase() === nick.toLowerCase()))
        return send(ws, { type: 'error', text: 'Esse apelido já está online. Escolha outro.' });
      const s = saved[nick.toLowerCase()];
      player = newPlayer(nick);
      if (s) Object.assign(player, { level: s.level, xp: s.xp, gold: s.gold, potions: s.potions, weapon: s.weapon, armor: s.armor, kills: s.kills || 0,
        maxHp: 350 + (s.level - 1) * 25, maxMp: 355 + (s.level - 1) * 15 });
      player.hp = player.maxHp; player.mp = player.maxMp;
      clients.set(ws, player); storePlayer(player);
      send(ws, { type: 'welcome', nick, text: s ? `Bem-vindo de volta, ${nick}!` : `Bem-vindo, ${nick}! Boa hunt!` });
      broadcast({ type: 'system', text: `🟢 ${nick} entrou no jogo (${clients.size} online).` });
      broadcastState();
      return;
    }
    if (!player) return;
    if (msg.type === 'chat') {
      const now = Date.now(); if (now - lastChat < 700) return; lastChat = now;
      const text = String(msg.text || '').trim().slice(0, 200);
      if (text) broadcast({ type: 'chat', nick: player.nick, text });
    } else if (msg.type === 'attack') {
      hitMonster(player, 12 + player.level * 2.5 + player.weapon * 7, 'ATK'); broadcastState();
    } else if (msg.type === 'skill') {
      const id = msg.id;
      if (id === 1 && player.mp >= 30) { player.mp -= 30; hitMonster(player, 45 + player.level * 6 + player.weapon * 12, 'Flecha Divina'); }
      else if (id === 2 && player.mp >= 40) { player.mp -= 40; player.hp = Math.min(player.maxHp, player.hp + player.maxHp * 0.45);
        broadcast({ type: 'system', text: `✨ ${player.nick} usou Cura.` }); }
      else if (id === 3 && player.mp >= 70) { player.mp -= 70;
        [...monsters].forEach(m => { const keep = monsters; hitMonster(player, 35 + player.level * 5, 'Chuva de Flechas'); }); }
      else return send(ws, { type: 'error', text: 'MP insuficiente para essa skill.' });
      broadcastState();
    } else if (msg.type === 'potion') {
      if (player.potions <= 0) return send(ws, { type: 'error', text: 'Sem poções. Compre na loja.' });
      player.potions--; player.hp = Math.min(player.maxHp, player.hp + player.maxHp * 0.5);
      storePlayer(player); broadcastState();
    } else if (msg.type === 'buy') {
      const shop = { potion: 25, weapon: 120 * player.weapon, armor: 100 * player.armor, xpboost: 150 };
      const price = shop[msg.item];
      if (price == null) return;
      if (player.gold < price) return send(ws, { type: 'error', text: `Gold insuficiente (precisa de ${price}).` });
      player.gold -= price;
      if (msg.item === 'potion') player.potions++;
      if (msg.item === 'weapon') player.weapon++;
      if (msg.item === 'armor') player.armor++;
      if (msg.item === 'xpboost') player.xpBoostUntil = Date.now() + 10 * 60 * 1000;
      storePlayer(player); send(ws, { type: 'system', text: 'Compra feita!' }); broadcastState();
    } else if (msg.type === 'move') {
      player.x = Math.max(3, Math.min(95, Number(msg.x) || player.x));
      player.y = Math.max(5, Math.min(92, Number(msg.y) || player.y));
      broadcastState();
    }
  });
  ws.on('close', () => {
    if (player) { storePlayer(player); clients.delete(ws);
      broadcast({ type: 'system', text: `🔴 ${player.nick} saiu (${clients.size} online).` }); broadcastState(); }
  });
});

server.listen(PORT, () => console.log(`Jogo Idle Multiplayer rodando em http://localhost:${PORT}`));
