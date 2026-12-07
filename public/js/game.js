/* ============================================================
   传奇单机版 · 像素地图 + 玩家账号 + 三职业 + 模拟充值
   ============================================================ */
(function () {
  'use strict';

  var CONFIG = window.GAME_CONFIG || { minAmount: 5, coinsPerDollar: 10, quickAmounts: [5, 10, 50, 100, 500], classes: {} };
  var DICT = window.I18N || {};

  function gt(key, vars) {
    var text = DICT[key];
    if (text === undefined || text === null) text = key;
    text = String(text);
    if (vars && typeof vars === 'object') {
      text = text.replace(/\{(\w+)\}/g, function (match, name) {
        return vars[name] !== undefined ? String(vars[name]) : match;
      });
    }
    return text;
  }

  var MONSTERS = [
    { id: 'skull',  nameKey: 'game.monsters.skull',  sceneKey: 'game.scenes.forest', emoji: '💀', level: 1,  hp: 60,   atk: 8,  def: 2,  exp: 20,  gold: 15, color: '#b8c0cc' },
    { id: 'orc',    nameKey: 'game.monsters.orc',    sceneKey: 'game.scenes.temple', emoji: '👹', level: 3,  hp: 140,  atk: 15, def: 5,  exp: 50,  gold: 40, color: '#7bc47f' },
    { id: 'zuma',   nameKey: 'game.monsters.zuma',   sceneKey: 'game.scenes.zuma',   emoji: '🗿', level: 6,  hp: 260,  atk: 25, def: 10, exp: 110, gold: 90, color: '#d0a24a' },
    { id: 'demon',  nameKey: 'game.monsters.demon',  sceneKey: 'game.scenes.canyon', emoji: '👿', level: 10, hp: 520,  atk: 42, def: 18, exp: 260, gold: 220, color: '#d9483b' },
    { id: 'dragon', nameKey: 'game.monsters.dragon', sceneKey: 'game.scenes.dragon', emoji: '🐉', level: 15, hp: 1000, atk: 70, def: 30, exp: 600, gold: 500, color: '#9b6fd4' }
  ];

  // 分布在更大的世界地图上的怪物点
  var SPAWNS = [
    { monster: 'skull',  x: 150, y: 120 },
    { monster: 'skull',  x: 420, y: 260 },
    { monster: 'skull',  x: 880, y: 180 },
    { monster: 'orc',    x: 300, y: 140 },
    { monster: 'orc',    x: 700, y: 520 },
    { monster: 'orc',    x: 1100, y: 380 },
    { monster: 'zuma',   x: 560, y: 110 },
    { monster: 'zuma',   x: 980, y: 640 },
    { monster: 'demon',  x: 220, y: 360 },
    { monster: 'demon',  x: 820, y: 700 },
    { monster: 'dragon', x: 1150, y: 200 },
    { monster: 'dragon', x: 640, y: 640 }
  ];

  var EQUIPMENT_DEFS = [
    { id: 'weapon', nameKey: 'game.equip.weapon', icon: '⚔', baseCost: 100, stat: 'atk', per: 3, labelKey: 'game.equip.atk' },
    { id: 'armor',  nameKey: 'game.equip.armor',  icon: '🛡', baseCost: 100, stat: 'def', per: 2, labelKey: 'game.equip.def' },
    { id: 'helmet', nameKey: 'game.equip.helmet', icon: '🪖', baseCost: 80,  stat: 'hp',  per: 20, labelKey: 'game.equip.hp' }
  ];

  var CLASS_INFO = {
    warrior: { emoji: '🛡', color: '#e05a4a' },
    mage:    { emoji: '✨', color: '#5b9fe0' },
    taoist:  { emoji: '🌿', color: '#57c08a' }
  };

  var player = null;
  var autoTimer = null;
  var selectedMethod = 'googlepay';
  var paying = false;
  var battleActive = false;
  var saveTimer = null;

  // 世界尺寸远大于视口，相机跟随玩家；小地图显示全世界。
  var MAP_W = 1280, MAP_H = 800, TILE = 28;
  var VIEW_W = 640, VIEW_H = 420;
  var camX = 0, camY = 0;
  var canvas, ctx;

  function el(id) { return document.getElementById(id); }

  function findMonster(id) {
    for (var i = 0; i < MONSTERS.length; i++) if (MONSTERS[i].id === id) return MONSTERS[i];
    return MONSTERS[0];
  }
  function monsterName(m) { return gt(m.nameKey); }
  function monsterScene(m) { return gt(m.sceneKey); }
  function expNeeded() { return player ? 100 * Math.pow(player.level, 1.35) : 100; }

  function toast(message, kind) {
    var wrap = el('toast-wrap');
    if (!wrap) return;
    var node = document.createElement('div');
    node.className = 'toast ' + (kind || '');
    node.textContent = message;
    wrap.appendChild(node);
    setTimeout(function () { if (node.parentNode) node.parentNode.removeChild(node); }, 3600);
  }

  function log(text, kind) {
    var box = el('log-box');
    if (!box) return;
    var line = document.createElement('div');
    if (kind) line.className = 'log-' + kind;
    line.textContent = '[' + new Date().toLocaleTimeString('zh-CN', { hour12: false }) + '] ' + text;
    box.insertBefore(line, box.firstChild);
    while (box.children.length > 80) box.removeChild(box.lastChild);
  }

  function escapeHtml(value) {
    return String(value === undefined || value === null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function api(path, body) {
    var options = { credentials: 'same-origin', headers: { Accept: 'application/json' } };
    // 每次请求都带上匿名令牌：会话因服务重启丢失时服务端可自动恢复身份。
    try {
      var t = localStorage.getItem('mir-web-anon-token-v1');
      if (t) options.headers['x-game-token'] = t;
    } catch (e) { /* storage disabled */ }
    if (body !== undefined) {
      options.method = 'POST';
      options.headers['Content-Type'] = 'application/json';
      options.body = JSON.stringify(body);
    }
    return fetch(path, options).then(function (res) {
      return res.json().then(function (data) { return { status: res.status, data: data }; });
    });
  }

  /* ---------- 匿名免注册账号 ---------- */
  var TOKEN_KEY = 'mir-web-anon-token-v1';

  function getToken() {
    try { return localStorage.getItem(TOKEN_KEY) || ''; } catch (e) { return ''; }
  }
  function setToken(value) {
    try { localStorage.setItem(TOKEN_KEY, value); } catch (e) { /* storage disabled */ }
  }

  function showGame() {
    el('boot-wrap').style.display = 'none';
    el('game-layout').style.display = 'grid';
    el('btn-open-recharge').style.display = 'inline-block';
    render();
    loadOrders();
    startAutoSave();
    startBalanceSync();
    drawMap();
  }

  function applyPlayer(data) {
    player = data;
    if (!player) return;
    showGame();
    log(gt('game.account.welcome', { name: player.username }), 'good');
  }

  // 自动登录：带本地令牌找服务端恢复玩家；无令牌则自动创建匿名玩家。
  function autoLogin() {
    api('/game/anonymous-login', { token: getToken() })
      .then(function (r) {
        if (!r.data.success) throw new Error(r.data.error || 'login failed');
        if (r.data.token) setToken(r.data.token);
        applyPlayer(r.data.player);
      })
      .catch(function () {
        var msg = el('boot-msg');
        if (msg) msg.textContent = gt('game.toast.network');
      });
  }

  /* ---------- 进度保存 ---------- */
  function saveProgress(silent) {
    if (!player) return;
    api('/game/save', {
      level: player.level, exp: player.exp, hp: player.hp, mp: player.mp,
      maxHp: player.maxHp, maxMp: player.maxMp, atk: player.atk, def: player.def,
      gold: player.gold, x: player.x, y: player.y,
      monsterId: player.monsterId, monsterHp: player.monsterHp,
      equipment: player.equipment
    }).then(function (r) {
      if (!silent && r.data.success) toast(gt('game.account.saved'), 'good');
    });
  }
  function startAutoSave() {
    stopAutoSave();
    saveTimer = setInterval(function () { if (player && !document.hidden) saveProgress(true); }, 5000);
  }
  function stopAutoSave() { if (saveTimer) clearInterval(saveTimer); saveTimer = null; }

  // 余额/累计充值的权威来源是服务端：轮询 /game/me，到账后自动同步显示。
  var syncTimer = null;
  function startBalanceSync() {
    stopBalanceSync();
    syncTimer = setInterval(function () {
      if (!player || document.hidden) return;
      api('/game/me').then(function (r) {
        if (!r.data.success || !r.data.player) return;
        var fresh = r.data.player;
        var coins = Number(fresh.coins) || 0;
        var total = Number(fresh.totalRecharged) || 0;
        if (coins !== Number(player.coins) || total !== Number(player.totalRecharged || 0)) {
          var gained = coins > Number(player.coins);
          player.coins = coins;
          player.totalRecharged = total;
          render();
          loadOrders();
          if (gained) toast(gt('game.recharge.confirmed'), 'good');
        }
      }).catch(function () {});
    }, 5000);
  }
  function stopBalanceSync() { if (syncTimer) clearInterval(syncTimer); syncTimer = null; }

  /* ---------- 像素地图 ---------- */
  function initCanvas() {
    canvas = el('game-canvas');
    if (!canvas) return;
    ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    drawMap();
  }

  // 精细像素角色：16x20 点阵，含头发、眼睛、瞳孔、鼻子、嘴巴、衣服、腰带、武器。
  // 图例：.透明 H头发 S皮肤(脸) E眼白 P瞳孔 N鼻子 M嘴 B衣服 A护甲 W武器 L腿 K靴 G金饰
  var HERO_SPRITE = [
    '.....HHHHHH.....',
    '....HHHHHHHH....',
    '...HHHHHHHHHH...',
    '...HHSSSSSSHH...',
    '..HHSSSSSSSSHH..',
    '..HHSSSSSSSSHH..',
    '..HSSENSSENSSH..',
    '..HSSENSSENSSH..',
    '..HSSSNNSNSSSH..',
    '..HSSSSMMSSSSH..',
    '...HSSSSSSSSH...',
    '....SSGGGGSS....',
    '...AABBBBBBAA...',
    '..AABBBBBBBBAA..',
    'W.AABBBBBBBBAA.W',
    'W..AABBBBBBAA..W',
    'W...BBBBBBBB...W',
    'W....BBBBBB....W',
    '.....LL..LL.....',
    '.....KK..KK.....'
  ];

  function spriteColor(ch, palette) {
    switch (ch) {
      case 'H': return palette.hair;
      case 'S': case 'E': return palette.skin;
      case 'P': return '#1a1410';
      case 'N': return '#c98f6a';
      case 'M': return '#8a3b32';
      case 'B': return palette.body;
      case 'A': return palette.armor;
      case 'W': return palette.weapon;
      case 'L': return '#2f3a52';
      case 'K': return palette.boots;
      case 'G': return '#e8b84b';
      default: return null;
    }
  }

  function drawPixelSprite(sx, sy, palette, size) {
    var s = size || 2;
    for (var r = 0; r < HERO_SPRITE.length; r++) {
      var row = HERO_SPRITE[r];
      for (var c = 0; c < row.length; c++) {
        var color = spriteColor(row[c], palette);
        if (!color) continue;
        ctx.fillStyle = color;
        ctx.fillRect(Math.round(sx + c * s), Math.round(sy + r * s), s, s);
        // 眼睛高光：瞳孔旁一个浅色像素，更有神
        if (row[c] === 'P') {
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(Math.round(sx + c * s), Math.round(sy + r * s), 1, 1);
        }
      }
    }
  }

  // 世界装饰：固定坐标的树、花、石头、水面，坐标在世界范围内
  var DECOR = (function () {
    var arr = [];
    for (var i = 0; i < 70; i++) {
      arr.push({ type: 'tree', x: (i * 137 + 40) % MAP_W, y: (i * 89 + 30) % MAP_H });
    }
    for (var j = 0; j < 90; j++) {
      arr.push({ type: j % 3 === 0 ? 'rock' : 'flower', x: (j * 211 + 70) % MAP_W, y: (j * 151 + 55) % MAP_H });
    }
    return arr;
  })();

  function updateCamera() {
    if (!player) return;
    camX = Math.max(0, Math.min(MAP_W - VIEW_W, player.x - VIEW_W / 2));
    camY = Math.max(0, Math.min(MAP_H - VIEW_H, player.y - VIEW_H / 2));
  }

  function drawMap() {
    if (!ctx || !player) return;
    var W = canvas.width, H = canvas.height;
    updateCamera();

    // 草地底色 + 棋盘格（按世界坐标，滚动时纹理稳定）
    ctx.fillStyle = '#1d2b23'; ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = '#243a2c';
    var startGX = Math.floor(camX / TILE), startGY = Math.floor(camY / TILE);
    for (var gy = 0; gy < H + TILE; gy += TILE) {
      for (var gx = 0; gx < W + TILE; gx += TILE) {
        var wx = startGX + Math.floor(gx / TILE), wy = startGY + Math.floor(gy / TILE);
        if ((wx + wy) % 2 === 0) {
          ctx.fillRect(gx - (camX % TILE), gy - (camY % TILE), TILE, TILE);
        }
      }
    }

    // 世界道路（横向与纵向）
    ctx.fillStyle = '#3a352a';
    ctx.fillRect(0 - camX, 380 - camY, MAP_W, 56);
    ctx.fillRect(620 - camX, 0 - camY, 52, MAP_H);

    // 小河（蓝色带）
    ctx.fillStyle = '#204a63';
    ctx.fillRect(0 - camX, 660 - camY, MAP_W, 34);
    ctx.fillStyle = '#2b6a8a';
    ctx.fillRect(0 - camX, 666 - camY, MAP_W, 22);

    // 装饰物（只画视口内）
    DECOR.forEach(function (d) {
      var x = d.x - camX, y = d.y - camY;
      if (x < -30 || y < -30 || x > W + 30 || y > H + 30) return;
      if (d.type === 'tree') {
        ctx.fillStyle = '#3b2a1c'; ctx.fillRect(x, y + 16, 7, 12);
        ctx.fillStyle = '#2e6b3e'; ctx.fillRect(x - 7, y, 21, 19);
        ctx.fillStyle = '#3f8a4e'; ctx.fillRect(x - 3, y - 6, 13, 10);
      } else if (d.type === 'rock') {
        ctx.fillStyle = '#6b7280'; ctx.fillRect(x, y, 10, 7);
        ctx.fillStyle = '#8b95a3'; ctx.fillRect(x + 2, y - 2, 6, 4);
      } else {
        ctx.fillStyle = d.x % 2 ? '#d9483b' : '#e8b84b';
        ctx.fillRect(x, y, 3, 3);
        ctx.fillStyle = '#3f8a4e'; ctx.fillRect(x + 1, y + 3, 1, 3);
      }
    });

    // NPC（长者）
    var npcX = 660 - camX, npcY = 340 - camY;
    if (npcX > -20 && npcY > -20 && npcX < W + 20 && npcY < H + 20) {
      ctx.fillStyle = '#e8c86a'; ctx.fillRect(npcX, npcY, 16, 24);
      ctx.fillStyle = '#fff'; ctx.font = '10px sans-serif'; ctx.fillText(gt('game.map.npc'), npcX - 4, npcY - 5);
    }

    // 怪物（世界坐标）
    SPAWNS.forEach(function (spawn) {
      var x = spawn.x - camX, y = spawn.y - camY;
      if (x < -20 || y < -20 || x > W + 20 || y > H + 20) return;
      var m = findMonster(spawn.monster);
      ctx.fillStyle = m.color;
      ctx.fillRect(x, y, 14, 14);
      ctx.fillStyle = '#000';
      ctx.fillRect(x + 3, y + 4, 3, 3);
      ctx.fillRect(x + 9, y + 4, 3, 3);
    });

    // 玩家（屏幕中心附近）
    var info = CLASS_INFO[player.characterClass] || CLASS_INFO.warrior;
    var sx = player.x - camX, sy = player.y - camY;
    drawPixelSprite(sx - 24, sy - 30, {
      skin: '#e6b88c', hair: '#2a2118', body: info.color,
      armor: shade(info.color, -25), weapon: '#d8dde6', boots: '#3a2a1c'
    }, 3);
    // 脚下阴影，让角色更立体
    ctx.fillStyle = 'rgba(0,0,0,0.28)';
    ctx.fillRect(sx - 12, sy + 30, 24, 5);
    ctx.fillStyle = '#fff'; ctx.font = '11px sans-serif';
    ctx.fillText(player.username, sx - 18, sy - 34);

    drawMinimap();
  }

  // 颜色变暗（用于护甲阴影）
  function shade(hex, amount) {
    var n = parseInt(hex.slice(1), 16);
    var r = Math.max(0, Math.min(255, (n >> 16) + amount));
    var g = Math.max(0, Math.min(255, ((n >> 8) & 0xff) + amount));
    var b = Math.max(0, Math.min(255, (n & 0xff) + amount));
    return 'rgb(' + r + ',' + g + ',' + b + ')';
  }

  // 左上角小地图：整个世界缩略 + 玩家/怪物/NPC 标记 + 当前视口框
  function drawMinimap() {
    var mw = 128, mh = 80, mx = 8, my = 8;
    ctx.fillStyle = 'rgba(8,12,20,0.82)';
    ctx.fillRect(mx - 2, my - 2, mw + 4, mh + 4);
    ctx.strokeStyle = '#e8b84b'; ctx.lineWidth = 1;
    ctx.strokeRect(mx - 2, my - 2, mw + 4, mh + 4);
    ctx.fillStyle = '#1d2b23'; ctx.fillRect(mx, my, mw, mh);
    // 道路
    ctx.fillStyle = '#4a4536';
    ctx.fillRect(mx, my + 380 / MAP_H * mh, mw, 56 / MAP_H * mh);
    ctx.fillRect(mx + 620 / MAP_W * mw, my, 52 / MAP_W * mw, mh);
    // 河
    ctx.fillStyle = '#2b6a8a';
    ctx.fillRect(mx, my + 660 / MAP_H * mh, mw, 34 / MAP_H * mh);
    // 怪物点
    SPAWNS.forEach(function (s) {
      var m = findMonster(s.monster);
      ctx.fillStyle = m.color;
      ctx.fillRect(mx + s.x / MAP_W * mw - 1, my + s.y / MAP_H * mh - 1, 2, 2);
    });
    // NPC
    ctx.fillStyle = '#e8c86a';
    ctx.fillRect(mx + 660 / MAP_W * mw - 1, my + 340 / MAP_H * mh - 1, 2, 2);
    // 视口框
    ctx.strokeStyle = 'rgba(255,255,255,0.5)';
    ctx.strokeRect(mx + camX / MAP_W * mw, my + camY / MAP_H * mh,
      VIEW_W / MAP_W * mw, VIEW_H / MAP_H * mh);
    // 玩家（红点）
    ctx.fillStyle = '#ff4d4d';
    ctx.fillRect(mx + player.x / MAP_W * mw - 2, my + player.y / MAP_H * mh - 2, 4, 4);
    ctx.fillStyle = '#fff'; ctx.font = '9px sans-serif';
    ctx.fillText(gt('game.map.title'), mx + 2, my + mh + 10);
  }

  function move(dx, dy) {
    if (!player || battleActive) return;
    player.x = Math.max(0, Math.min(MAP_W - 16, player.x + dx));
    player.y = Math.max(0, Math.min(MAP_H - 20, player.y + dy));
    drawMap();
    for (var i = 0; i < SPAWNS.length; i++) {
      var s = SPAWNS[i];
      if (Math.abs(s.x - player.x) < 20 && Math.abs(s.y - player.y) < 20) { enterBattle(s.monster); break; }
    }
  }

  function startMovement() {
    document.addEventListener('keydown', function (e) {
      if (!player) return;
      var tag = e.target && e.target.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      var map = { ArrowUp: [0,-6], w: [0,-6], W: [0,-6], ArrowDown: [0,6], s: [0,6], S: [0,6], ArrowLeft: [-6,0], a: [-6,0], A: [-6,0], ArrowRight: [6,0], d: [6,0], D: [6,0] };
      var step = map[e.key];
      if (step) { e.preventDefault(); move(step[0], step[1]); }
    });
    var dpad = el('dpad');
    if (dpad) {
      var dirs = { up: [0,-12], down: [0,12], left: [-12,0], right: [12,0] };
      dpad.addEventListener('click', function (e) {
        var btn = e.target.closest('[data-dir]');
        if (!btn) return;
        var d = dirs[btn.getAttribute('data-dir')];
        if (d) move(d[0], d[1]);
      });
    }
    if (canvas) {
      canvas.addEventListener('click', function (e) {
        if (!player || battleActive) return;
        var rect = canvas.getBoundingClientRect();
        // 屏幕坐标 → 世界坐标（加上相机偏移）
        var tx = (e.clientX - rect.left) / rect.width * canvas.width + camX;
        var ty = (e.clientY - rect.top) / rect.height * canvas.height + camY;
        var dx = tx - player.x, dy = ty - player.y;
        var len = Math.sqrt(dx * dx + dy * dy) || 1;
        move(Math.round(dx / len * 12), Math.round(dy / len * 12));
      });
    }
  }

  /* ---------- 战斗 ---------- */
  function enterBattle(monsterId) {
    battleActive = true;
    player.monsterId = monsterId;
    player.monsterHp = findMonster(monsterId).hp;
    el('battle-panel').style.display = 'block';
    log(gt('game.log.arrive', { scene: monsterScene(findMonster(monsterId)), monster: monsterName(findMonster(monsterId)) }));
    renderBattle();
  }

  function leaveBattle() {
    stopAuto();
    battleActive = false;
    el('battle-panel').style.display = 'none';
    drawMap();
  }

  function renderBattle() {
    if (!battleActive) return;
    var m = findMonster(player.monsterId);
    el('battle-scene').textContent = monsterScene(m);
    el('monster-emoji').textContent = m.emoji;
    el('monster-name').textContent = monsterName(m);
    el('monster-lv').textContent = 'Lv.' + m.level + ' · ' + gt('game.char.atk') + ' ' + m.atk + ' · ' + gt('game.char.def') + ' ' + m.def;
    el('monster-hp-text').textContent = Math.max(0, player.monsterHp) + ' / ' + m.hp;
    el('bar-monster-hp').style.width = Math.max(0, Math.min(100, player.monsterHp / m.hp * 100)) + '%';
  }

  function floatDamage(text, cls) {
    var hero = el('battle-hero');
    if (!hero) return;
    var node = document.createElement('div');
    node.className = 'dmg-float ' + (cls || '');
    node.textContent = text;
    node.style.left = (42 + Math.random() * 16) + '%';
    node.style.top = '30%';
    hero.appendChild(node);
    setTimeout(function () { if (node.parentNode) node.parentNode.removeChild(node); }, 820);
  }

  function dealDamage(multiplier) {
    var m = findMonster(player.monsterId);
    var crit = Math.random() < 0.15;
    var raw = Math.max(1, Math.round(player.atk * multiplier - m.def * 0.6 + Math.random() * 6));
    var damage = crit ? raw * 2 : raw;
    player.monsterHp -= damage;
    floatDamage('-' + damage + (crit ? ' ' + gt('game.log.crit') : ''), crit ? 'crit' : '');
    log(gt('game.log.hit', { monster: monsterName(m), damage: damage }), crit ? 'gold' : '');
    if (player.monsterHp <= 0) {
      player.monsterHp = m.hp;
      player.gold += m.gold;
      player.exp += m.exp;
      log(gt('game.log.kill', { monster: monsterName(m), exp: m.exp, gold: m.gold }), 'good');
      toast(gt('game.toast.kill', { monster: monsterName(m), gold: m.gold }));
      checkLevelUp();
      leaveBattle();
      saveProgress(true);
    }
    render();
  }

  function checkLevelUp() {
    var need = expNeeded();
    while (player.exp >= need) {
      player.exp -= need;
      player.level += 1;
      player.maxHp += 20; player.maxMp += 8; player.atk += 3; player.def += 2;
      player.hp = player.maxHp; player.mp = player.maxMp;
      log(gt('game.log.levelUp', { level: player.level }), 'gold');
      toast(gt('game.toast.levelUp', { level: player.level }), 'good');
      need = expNeeded();
    }
  }

  function attack() {
    if (!battleActive) return;
    if (player.hp <= 0) { log(gt('game.log.down'), 'bad'); return; }
    dealDamage(1);
    counterAttack();
  }

  function counterAttack() {
    if (!battleActive || player.monsterHp <= 0) return;
    var m = findMonster(player.monsterId);
    var damage = Math.max(1, Math.round(m.atk - player.def * 0.5 + Math.random() * 4));
    player.hp -= damage;
    floatDamage('-' + damage, '');
    log(gt('game.log.counter', { monster: monsterName(m), damage: damage }), 'bad');
    if (player.hp <= 0) {
      player.hp = 0;
      var lost = Math.floor(player.gold * 0.2);
      player.gold -= lost;
      player.hp = player.maxHp; player.mp = player.maxMp;
      log(gt('game.log.revive', { gold: lost }), 'bad');
      toast(gt('game.toast.revive'), 'bad');
      stopAuto();
      saveProgress(true);
    }
    render();
  }

  function useSkill() {
    if (!battleActive) return;
    if (player.mp < 10) { toast(gt('game.toast.noGold'), 'bad'); return; }
    player.mp -= 10;
    dealDamage(2.2);
    counterAttack();
  }

  function heal() {
    if (!player) return;
    if (player.gold < 20) { toast(gt('game.toast.noGold'), 'bad'); return; }
    if (player.hp >= player.maxHp) { toast(gt('game.toast.fullHp')); return; }
    player.gold -= 20;
    var amount = Math.min(40, player.maxHp - player.hp);
    player.hp += amount;
    toast('+' + amount, 'good');
    render();
  }

  function upgrade(id) {
    if (!player) return;
    var def = null;
    for (var i = 0; i < EQUIPMENT_DEFS.length; i++) if (EQUIPMENT_DEFS[i].id === id) def = EQUIPMENT_DEFS[i];
    if (!def) return;
    var lv = player.equipment[id] || 0;
    var cost = def.baseCost * (lv + 1);
    if (player.gold < cost) { toast(gt('game.toast.noGold'), 'bad'); return; }
    player.gold -= cost;
    player.equipment[id] = lv + 1;
    if (def.stat === 'atk') player.atk += def.per;
    else if (def.stat === 'def') player.def += def.per;
    else { player.maxHp += def.per; player.hp += def.per; }
    toast(gt('game.toast.upgrade', { item: gt(def.nameKey) }));
    render();
    saveProgress(true);
  }

  function toggleAuto() {
    if (!battleActive) return;
    if (autoTimer) stopAuto();
    else {
      autoTimer = setInterval(attack, 1100);
      log(gt('game.log.autoOn'));
      render();
    }
  }
  function stopAuto() { if (autoTimer) clearInterval(autoTimer); autoTimer = null; if (el('btn-auto')) el('btn-auto').textContent = gt('game.btn.auto'); }

  /* ---------- 渲染 ---------- */
  function render() {
    if (!player) return;
    var info = CLASS_INFO[player.characterClass] || CLASS_INFO.warrior;
    el('top-name').textContent = player.username;
    el('top-level').textContent = player.level;
    el('top-gold').textContent = player.gold;
    el('top-coins').textContent = player.coins;
    el('char-name').textContent = player.username;
    el('char-class').textContent = gt('game.classes.' + player.characterClass) + ' · Lv.' + player.level;
    el('avatar').textContent = info.emoji;
    el('stat-hp-text').textContent = Math.max(0, player.hp) + ' / ' + player.maxHp;
    el('bar-hp').style.width = Math.max(0, Math.min(100, player.hp / player.maxHp * 100)) + '%';
    el('stat-mp-text').textContent = player.mp + ' / ' + player.maxMp;
    el('bar-mp').style.width = Math.max(0, Math.min(100, player.mp / player.maxMp * 100)) + '%';
    var need = Math.round(expNeeded());
    el('stat-exp-text').textContent = Math.round(player.exp) + ' / ' + need;
    el('bar-exp').style.width = Math.max(0, Math.min(100, player.exp / need * 100)) + '%';
    el('stat-atk').textContent = player.atk;
    el('stat-def').textContent = player.def;
    el('stat-gold').textContent = player.gold;
    el('stat-coins').textContent = player.coins;
    el('stat-total').textContent = Number(player.totalRecharged || 0).toFixed(2);

    var m = findMonster(player.monsterId);
    el('scene-name').textContent = monsterScene(m);
    el('monster-grid').innerHTML = MONSTERS.map(function (item) {
      return '<div class="monster-card' + (item.id === player.monsterId && battleActive ? ' active' : '') + '" data-monster="' + item.id + '">' +
        '<span class="m-emoji">' + item.emoji + '</span><b>' + escapeHtml(monsterName(item)) + '</b>' +
        '<span style="color:var(--muted);">Lv.' + item.level + '</span></div>';
    }).join('');
    el('equip-list').innerHTML = EQUIPMENT_DEFS.map(function (item) {
      var lv = player.equipment[item.id] || 0;
      var cost = item.baseCost * (lv + 1);
      return '<div class="equip-item"><span>' + item.icon + ' ' + escapeHtml(gt(item.nameKey)) + ' +' + lv +
        ' <span style="color:var(--muted);">(' + escapeHtml(gt(item.labelKey)) + '+' + (lv * item.per) + ')</span></span>' +
        '<button class="btn" data-equip="' + item.id + '"' + (player.gold < cost ? ' disabled' : '') + '>' + cost + ' ' + escapeHtml(gt('game.equip.gold')) + '</button></div>';
    }).join('');
    el('btn-auto').textContent = autoTimer ? gt('game.btn.autoStop') : gt('game.btn.auto');
    renderBattle();
  }

  /* ---------- 充值 ---------- */
  function amountToCents(value) {
    var text = String(value === undefined || value === null ? '' : value).trim();
    if (!/^\d{1,12}(\.\d{1,2})?$/.test(text)) return null;
    var parts = text.split('.');
    return Number(parts[0]) * 100 + (parts[1] ? Number((parts[1] + '00').slice(0, 2)) : 0);
  }
  function updateCoinPreview() {
    var cents = amountToCents(el('recharge-amount').value);
    var preview = el('coin-preview');
    var minCents = Math.round(Number(CONFIG.minAmount || 5) * 100);
    if (cents === null) { preview.textContent = gt('game.recharge.previewNone'); return; }
    if (cents < minCents) { preview.textContent = gt('game.recharge.belowMin', { min: Number(CONFIG.minAmount || 5).toFixed(2) }); return; }
    preview.textContent = gt('game.recharge.preview', { coins: Math.round(cents / 100 * (Number(CONFIG.coinsPerDollar) || 10)).toLocaleString() });
  }
  function renderQuickAmounts() {
    var host = el('quick-amounts');
    if (!host) return;
    host.innerHTML = (CONFIG.quickAmounts || [5,10,50,100,500]).map(function (v) {
      return '<button type="button" data-amount="' + Number(v) + '">$' + Number(v) + '</button>';
    }).join('');
  }
  function showStep(step) {
    el('recharge-step-1').style.display = step === 1 ? 'block' : 'none';
    el('recharge-step-2').style.display = step === 2 ? 'block' : 'none';
    el('recharge-step-3').style.display = step === 3 ? 'block' : 'none';
    el('modal-title').textContent = step === 3 ? gt('game.recharge.doneTitle') : gt('game.recharge.title');
  }
  // 支付方式显示条件：Chrome/Android 环境显示 Google Pay，Safari/iOS 显示 Apple Pay，
  // 银行卡始终显示；三者都指向同一个 GOESPAY 收款入口。
  function applyPayMethodVisibility() {
    var ua = navigator.userAgent || '';
    var isIOS = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    var isSafari = /^((?!chrome|android|crios|fxios|edg).)*safari/i.test(ua);
    var isChrome = /chrome|chromium|crios|android/i.test(ua) && !/edg|opr|fxios/i.test(ua);
    var gp = el('method-googlepay'), ap = el('method-applepay'), cd = el('method-card');
    var showGPay = isChrome && !isIOS;
    var showApple = isIOS || isSafari;
    if (gp) gp.style.display = showGPay ? '' : 'none';
    if (ap) ap.style.display = showApple ? '' : 'none';
    if (cd) cd.style.display = '';
    // 默认：环境支持 Google Pay 用 Google Pay，否则 Apple Pay，最后银行卡
    var preferred = showGPay ? 'googlepay' : (showApple ? 'applepay' : 'card');
    selectMethod(preferred);
  }

  function selectMethod(method) {
    selectedMethod = method;
    var box = el('pay-methods');
    if (box) box.querySelectorAll('.pay-method').forEach(function (b) {
      b.classList.toggle('active', b.getAttribute('data-method') === method);
    });
  }

  function openRecharge() {
    if (!player) { toast(gt('game.account.needLogin'), 'bad'); return; }
    stopAuto();
    el('recharge-amount').value = '';
    updateCoinPreview();
    applyPayMethodVisibility();
    showStep(1);
    el('recharge-mask').classList.add('show');
    loadOrders();
  }
  function closeRecharge() { if (!paying) { stopPaymentPoll(); el('recharge-mask').classList.remove('show'); } }
  var lastOrderNumber = null;

  function pay() {
    if (paying || !player) return;
    var amount = String(el('recharge-amount').value || '').trim();
    var cents = amountToCents(amount);
    var minCents = Math.round(Number(CONFIG.minAmount || 5) * 100);
    if (cents === null) { toast(gt('game.toast.needAmount'), 'bad'); return; }
    if (cents < minCents) { toast(gt('game.toast.belowMin', { min: Number(CONFIG.minAmount || 5).toFixed(2) }), 'bad'); return; }
    // 防重复提交：处理中直接拦截并提示，同时禁用按钮
    if (paying) { toast(gt('game.recharge.duplicateWarn'), 'bad'); return; }
    paying = true;
    var payBtn = el('btn-pay');
    if (payBtn) { payBtn.disabled = true; payBtn.textContent = gt('game.recharge.processing'); }
    var requestId = 'rcg-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10);
    var method = selectedMethod;
    showStep(2);
    api('/game/recharge', { amount: amount, payMethod: method, requestId: requestId })
      .then(function (r) {
        paying = false;
        if (payBtn) { payBtn.disabled = false; payBtn.textContent = gt('game.btn.pay'); }
        if (!r.data.success) throw new Error(r.data.error || gt('game.toast.network'));
        lastOrderNumber = r.data.orderNumber;
        el('recharge-result').innerHTML = gt('game.recharge.orderNo') + '：<b>' + escapeHtml(r.data.orderNumber) + '</b><br>' +
          gt('game.recharge.amount') + '：<b>$' + Number(r.data.total).toFixed(2) + '</b><br>' +
          gt('game.recharge.coinsReceived') + '：<b style="color:var(--gold);font-size:20px;">+' + Number(r.data.coins) + '</b><br>' +
          gt('game.recharge.balance') + '：<b>' + player.coins + '</b>';
        var link = el('btn-open-payment');
        if (r.data.paymentUrl) {
          link.href = r.data.paymentUrl;
          link.style.display = 'inline-block';
          // 自动在新窗口打开支付页：当前游戏页不离开
          window.open(r.data.paymentUrl, '_blank', 'noopener');
        } else link.style.display = 'none';
        el('payment-check-msg').style.color = 'var(--muted)';
        el('payment-check-msg').textContent = gt('game.recharge.chooseHint');
        el('btn-cancel-payment').style.display = 'inline-block';
        showStep(3);
        startPaymentPoll();
        log(gt('game.recharge.successTitle') + '：' + r.data.orderNumber + '（' + method + '）', 'gold');
        loadOrders();
      })
      .catch(function (e) {
        paying = false;
        if (payBtn) { payBtn.disabled = false; payBtn.textContent = gt('game.btn.pay'); }
        showStep(1);
        toast(e.message || gt('game.toast.network'), 'bad');
      });
  }

  // 玩家取消未付款订单
  function cancelPayment() {
    if (!lastOrderNumber) return;
    var btn = el('btn-cancel-payment');
    if (btn) btn.disabled = true;
    api('/game/recharge/cancel', { orderNumber: lastOrderNumber })
      .then(function (r) {
        if (btn) btn.disabled = false;
        if (!r.data.success) { toast(r.data.error || gt('game.toast.network'), 'bad'); return; }
        stopPaymentPoll();
        el('btn-open-payment').style.display = 'none';
        if (btn) btn.style.display = 'none';
        var msg = el('payment-check-msg');
        msg.style.color = 'var(--gold)';
        msg.textContent = gt('game.recharge.paymentCancelled');
        loadOrders();
      })
      .catch(function () { if (btn) btn.disabled = false; });
  }

  var paymentPollTimer = null;

  function checkPayment(silent) {
    if (!lastOrderNumber) return;
    var msg = el('payment-check-msg');
    if (!silent) msg.textContent = gt('game.recharge.checking');
    api('/game/recharge/status?orderNumber=' + encodeURIComponent(lastOrderNumber))
      .then(function (r) {
        if (!r.data.success) { if (!silent) msg.textContent = r.data.error || ''; return; }
        if (r.data.status === 'paid') {
          // 成功：停止轮询、更新余额、隐藏取消按钮、提示到账
          stopPaymentPoll();
          var cancelBtn = el('btn-cancel-payment');
          if (cancelBtn) cancelBtn.style.display = 'none';
          player.coins = Number(r.data.balance) || player.coins;
          render();
          msg.style.color = 'var(--green)';
          msg.textContent = gt('game.recharge.confirmed') + ' +' + Number(r.data.coins);
          toast(gt('game.toast.rechargeOk'), 'good');
          loadOrders();
        } else if (r.data.status === 'cancelled') {
          // 取消：停止轮询、明确提示可重新发起
          stopPaymentPoll();
          var cb = el('btn-cancel-payment'); if (cb) cb.style.display = 'none';
          msg.style.color = 'var(--gold)';
          msg.textContent = gt('game.recharge.paymentCancelled');
          loadOrders();
        } else if (r.data.status === 'failed') {
          // 失败：停止轮询、提示重试，保留重新打开入口
          stopPaymentPoll();
          var lb = el('btn-open-payment'); if (lb) lb.textContent = gt('game.recharge.reopenPayment');
          msg.style.color = 'var(--red)';
          msg.textContent = gt('game.recharge.paymentFailed');
          loadOrders();
        } else if (!silent) {
          // 待确认
          msg.style.color = 'var(--muted)';
          msg.textContent = gt('game.recharge.awaiting');
        }
      })
      .catch(function () { if (!silent) msg.textContent = gt('game.toast.network'); });
  }

  // 支付订单创建后自动轮询到账，后台确认后玩家无需操作即可看到元宝入账。
  function startPaymentPoll() {
    stopPaymentPoll();
    paymentPollTimer = setInterval(function () {
      if (!lastOrderNumber || document.hidden || !el('recharge-mask').classList.contains('show')) return;
      checkPayment(true);
    }, 4000);
  }
  function stopPaymentPoll() { if (paymentPollTimer) clearInterval(paymentPollTimer); paymentPollTimer = null; }

  function loadOrders() {
    if (!player) return;
    api('/game/orders').then(function (r) {
      var host = el('order-list');
      if (!host) return;
      var orders = (r.data && r.data.orders) || [];
      if (!orders.length) { host.innerHTML = '<div style="font-size:12px;color:var(--muted);">' + escapeHtml(gt('game.recharge.noRecords')) + '</div>'; return; }
      host.innerHTML = orders.slice(0, 8).map(function (o) {
        return '<div class="order-item"><div class="oi-main"><b>' + escapeHtml(o.packageName || gt('game.recharge.title')) + '</b><br>' +
          '<span class="oi-time">' + escapeHtml(o.orderNumber) + '</span></div>' +
            '<div style="text-align:right;"><div>$ ' + Number(o.total).toFixed(2) + '</div>' +
            '<span class="' + (o.status === 'paid' ? 'paid-tag' : '') + '" style="' + (o.status === 'paid' ? '' : 'color:var(--gold);') + '">' +
            escapeHtml(o.status === 'paid' ? gt('game.recharge.paid') : (o.status === 'failed' || o.status === 'cancelled' ? o.status : gt('game.recharge.awaiting'))) + '</span></div></div>';
      }).join('');
    }).catch(function () {});
  }

  /* ---------- 事件绑定 ---------- */
  el('btn-attack').addEventListener('click', attack);
  el('btn-skill').addEventListener('click', useSkill);
  el('btn-heal').addEventListener('click', heal);
  el('btn-auto').addEventListener('click', toggleAuto);
  el('btn-leave-battle').addEventListener('click', leaveBattle);
  el('btn-open-recharge').addEventListener('click', openRecharge);
  el('btn-close-recharge').addEventListener('click', closeRecharge);
  el('btn-cancel-recharge').addEventListener('click', closeRecharge);
  el('btn-pay').addEventListener('click', pay);
  el('btn-check-payment').addEventListener('click', function () { checkPayment(false); });
  el('btn-cancel-payment').addEventListener('click', cancelPayment);
  el('btn-done-recharge').addEventListener('click', closeRecharge);
  el('recharge-mask').addEventListener('click', function (e) { if (e.target === el('recharge-mask')) closeRecharge(); });
  el('monster-grid').addEventListener('click', function (e) {
    var card = e.target.closest('[data-monster]');
    if (card && player) enterBattle(card.getAttribute('data-monster'));
  });
  el('equip-list').addEventListener('click', function (e) {
    var btn = e.target.closest('[data-equip]');
    if (btn) upgrade(btn.getAttribute('data-equip'));
  });
  el('recharge-amount').addEventListener('input', updateCoinPreview);
  el('quick-amounts').addEventListener('click', function (e) {
    var btn = e.target.closest('[data-amount]');
    if (!btn) return;
    el('recharge-amount').value = btn.getAttribute('data-amount');
    updateCoinPreview();
  });
  el('pay-methods').addEventListener('click', function (e) {
    var btn = e.target.closest('[data-method]');
    if (!btn) return;
    selectMethod(btn.getAttribute('data-method'));
  });

  /* ---------- 启动 ---------- */
  renderQuickAmounts();
  initCanvas();
  startMovement();
  autoLogin();
})();
