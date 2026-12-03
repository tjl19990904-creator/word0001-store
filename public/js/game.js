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

  var SPAWNS = [
    { monster: 'skull',  x: 120, y: 90 },
    { monster: 'skull',  x: 480, y: 300 },
    { monster: 'orc',    x: 300, y: 130 },
    { monster: 'zuma',   x: 520, y: 110 },
    { monster: 'demon',  x: 180, y: 330 },
    { monster: 'dragon', x: 560, y: 220 }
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
  var selectedClass = 'warrior';
  var autoTimer = null;
  var selectedMethod = 'card';
  var paying = false;
  var battleActive = false;
  var saveTimer = null;

  var MAP_W = 640, MAP_H = 420, TILE = 28;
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

  function loginMsg(text, kind) {
    var node = el('login-msg');
    if (!node) return;
    node.textContent = text || '';
    node.className = 'login-msg ' + (kind || '');
  }

  function escapeHtml(value) {
    return String(value === undefined || value === null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function api(path, body) {
    var options = { credentials: 'same-origin', headers: { Accept: 'application/json' } };
    if (body !== undefined) {
      options.method = 'POST';
      options.headers['Content-Type'] = 'application/json';
      options.body = JSON.stringify(body);
    }
    return fetch(path, options).then(function (res) {
      return res.json().then(function (data) { return { status: res.status, data: data }; });
    });
  }

  /* ---------- 账号 ---------- */
  function renderClassCards() {
    var host = el('class-grid');
    if (!host) return;
    var ids = ['warrior', 'mage', 'taoist'];
    host.innerHTML = ids.map(function (id) {
      var info = CLASS_INFO[id];
      return '<div class="class-card' + (id === selectedClass ? ' active' : '') + '" data-class="' + id + '">' +
        '<span class="cls-emoji">' + info.emoji + '</span>' +
        '<b>' + escapeHtml(gt('game.classes.' + id)) + '</b>' +
        '<small>' + escapeHtml(gt('game.classes.' + id + 'Desc')) + '</small></div>';
    }).join('');
  }

  function showGame() {
    el('login-wrap').style.display = 'none';
    el('game-layout').style.display = 'grid';
    el('btn-logout').style.display = 'inline-block';
    el('btn-open-recharge').style.display = 'inline-block';
    render();
    loadOrders();
    startAutoSave();
    drawMap();
  }

  function showLogin() {
    el('login-wrap').style.display = 'flex';
    el('game-layout').style.display = 'none';
    el('btn-logout').style.display = 'none';
    el('btn-open-recharge').style.display = 'none';
    stopAuto();
    stopAutoSave();
  }

  function applyPlayer(data) {
    player = data;
    if (!player) return;
    showGame();
    log(gt('game.account.welcome', { name: player.username }), 'good');
  }

  function doLogin() {
    var username = el('login-username').value.trim();
    var password = el('login-password').value;
    if (!username || !password) { loginMsg(gt('game.account.errLogin'), 'bad'); return; }
    api('/game/login', { username: username, password: password })
      .then(function (r) {
        if (!r.data.success) throw new Error(r.data.error || gt('game.account.errLogin'));
        applyPlayer(r.data.player);
      })
      .catch(function (e) { loginMsg(e.message, 'bad'); });
  }

  function doRegister() {
    var username = el('reg-username').value.trim();
    var password = el('reg-password').value;
    var password2 = el('reg-password2').value;
    if (password !== password2) { loginMsg(gt('game.account.errMismatch'), 'bad'); return; }
    api('/game/register', { username: username, password: password, characterClass: selectedClass })
      .then(function (r) {
        if (!r.data.success) throw new Error(r.data.error || gt('game.account.errRegister'));
        applyPlayer(r.data.player);
      })
      .catch(function (e) { loginMsg(e.message, 'bad'); });
  }

  function doLogout() {
    api('/game/logout', {}).then(function () {
      player = null;
      showLogin();
      loginMsg('');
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

  /* ---------- 像素地图 ---------- */
  function initCanvas() {
    canvas = el('game-canvas');
    if (!canvas) return;
    ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    drawMap();
  }

  function drawPixelSprite(x, y, palette, size) {
    var s = size || 3;
    var rows = [
      '..HHHH..', '.HHHHHH.', '.HSSSSH.', '..SSSS..', '.BBBBBB.',
      'WBBBBBBW', '.BBBBBB.', '..BBBB..', '..L..L..', '..L..L..'
    ];
    for (var r = 0; r < rows.length; r++) {
      for (var c = 0; c < rows[r].length; c++) {
        var ch = rows[r][c];
        if (ch === '.') continue;
        var color = ch === 'H' ? palette.skin : ch === 'S' ? palette.hair : ch === 'B' ? palette.body : ch === 'W' ? palette.weapon : palette.boots;
        ctx.fillStyle = color;
        ctx.fillRect(x + c * s, y + r * s, s, s);
      }
    }
  }

  function drawMap() {
    if (!ctx || !player) return;
    var W = canvas.width, H = canvas.height;
    ctx.fillStyle = '#1d2b23'; ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = '#243a2c';
    for (var gy = 0; gy < H; gy += TILE) {
      for (var gx = 0; gx < W; gx += TILE) {
        if ((gx / TILE + gy / TILE) % 2 === 0) ctx.fillRect(gx, gy, TILE, TILE);
      }
    }
    ctx.fillStyle = '#3a352a';
    ctx.fillRect(0, 180, W, 60);
    ctx.fillRect(300, 0, 44, H);
    var trees = [[40,40],[90,250],[240,60],[400,350],[600,60],[30,360],[580,300]];
    trees.forEach(function (t) {
      ctx.fillStyle = '#3b2a1c'; ctx.fillRect(t[0], t[1] + 18, 8, 14);
      ctx.fillStyle = '#2e6b3e'; ctx.fillRect(t[0] - 6, t[1], 20, 20);
      ctx.fillStyle = '#3f8a4e'; ctx.fillRect(t[0] - 2, t[1] - 6, 12, 10);
    });
    ctx.fillStyle = '#e8c86a'; ctx.fillRect(330, 86, 18, 26);
    ctx.fillStyle = '#fff'; ctx.font = '10px sans-serif'; ctx.fillText(gt('game.map.npc'), 322, 80);

    SPAWNS.forEach(function (spawn) {
      var m = findMonster(spawn.monster);
      ctx.fillStyle = m.color;
      ctx.fillRect(spawn.x, spawn.y, 14, 14);
      ctx.fillStyle = '#000';
      ctx.fillRect(spawn.x + 3, spawn.y + 4, 3, 3);
      ctx.fillRect(spawn.x + 9, spawn.y + 4, 3, 3);
    });

    var info = CLASS_INFO[player.characterClass] || CLASS_INFO.warrior;
    var px = Math.max(0, Math.min(W - 32, player.x));
    var py = Math.max(0, Math.min(H - 40, player.y));
    drawPixelSprite(px, py, { skin: '#e0b48c', hair: '#2a2118', body: info.color, weapon: '#cfd3da', boots: '#3a2a1c' }, 4);
    ctx.fillStyle = '#fff'; ctx.font = '10px sans-serif';
    ctx.fillText(player.username, px - 4, py - 6);
  }

  function move(dx, dy) {
    if (!player || battleActive) return;
    player.x = Math.max(0, Math.min(MAP_W - 32, player.x + dx));
    player.y = Math.max(0, Math.min(MAP_H - 40, player.y + dy));
    drawMap();
    for (var i = 0; i < SPAWNS.length; i++) {
      var s = SPAWNS[i];
      if (Math.abs(s.x - player.x) < 22 && Math.abs(s.y - player.y) < 22) { enterBattle(s.monster); break; }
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
        var tx = (e.clientX - rect.left) / rect.width * canvas.width;
        var ty = (e.clientY - rect.top) / rect.height * canvas.height;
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
  function openRecharge() {
    if (!player) { toast(gt('game.account.needLogin'), 'bad'); return; }
    stopAuto();
    el('recharge-amount').value = '';
    updateCoinPreview();
    showStep(1);
    el('recharge-mask').classList.add('show');
    loadOrders();
  }
  function closeRecharge() { if (!paying) el('recharge-mask').classList.remove('show'); }
  function pay() {
    if (paying || !player) return;
    var amount = String(el('recharge-amount').value || '').trim();
    var cents = amountToCents(amount);
    var minCents = Math.round(Number(CONFIG.minAmount || 5) * 100);
    if (cents === null) { toast(gt('game.toast.needAmount'), 'bad'); return; }
    if (cents < minCents) { toast(gt('game.toast.belowMin', { min: Number(CONFIG.minAmount || 5).toFixed(2) }), 'bad'); return; }
    paying = true;
    var requestId = 'rcg-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10);
    showStep(2);
    api('/game/recharge', { amount: amount, payMethod: selectedMethod, requestId: requestId })
      .then(function (r) {
        paying = false;
        if (!r.data.success) throw new Error(r.data.error || gt('game.toast.network'));
        player.coins = Number(r.data.balance) || player.coins;
        player.totalRecharged = Number(r.data.totalRecharged) || player.totalRecharged;
        render();
        el('recharge-result').innerHTML = gt('game.recharge.orderNo') + '：<b>' + escapeHtml(r.data.orderNumber) + '</b><br>' +
          gt('game.recharge.amount') + '：<b>$' + Number(r.data.total).toFixed(2) + '</b><br>' +
          gt('game.recharge.coinsReceived') + '：<b style="color:var(--gold);font-size:20px;">+' + Number(r.data.coins) + '</b><br>' +
          gt('game.recharge.balance') + '：<b>' + player.coins + '</b>';
        showStep(3);
        log(gt('game.log.recharge', { name: '自定义充值', coins: r.data.coins }), 'gold');
        toast(gt('game.toast.rechargeOk'), 'good');
        loadOrders();
      })
      .catch(function (e) { paying = false; showStep(1); toast(e.message || gt('game.toast.network'), 'bad'); });
  }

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
          '<span class="paid-tag">' + escapeHtml(gt('game.recharge.paid')) + '</span></div></div>';
      }).join('');
    }).catch(function () {});
  }

  /* ---------- 事件绑定 ---------- */
  document.querySelectorAll('.login-tab').forEach(function (tab) {
    tab.addEventListener('click', function () {
      document.querySelectorAll('.login-tab').forEach(function (t) { t.classList.toggle('active', t === tab); });
      var isLogin = tab.getAttribute('data-tab') === 'login';
      el('login-form').style.display = isLogin ? 'block' : 'none';
      el('register-form').style.display = isLogin ? 'none' : 'block';
      loginMsg('');
    });
  });
  el('class-grid').addEventListener('click', function (e) {
    var card = e.target.closest('[data-class]');
    if (!card) return;
    selectedClass = card.getAttribute('data-class');
    renderClassCards();
  });
  el('btn-login').addEventListener('click', doLogin);
  el('btn-register').addEventListener('click', doRegister);
  el('btn-logout').addEventListener('click', doLogout);
  el('login-password').addEventListener('keydown', function (e) { if (e.key === 'Enter') doLogin(); });
  el('reg-password2').addEventListener('keydown', function (e) { if (e.key === 'Enter') doRegister(); });

  el('btn-attack').addEventListener('click', attack);
  el('btn-skill').addEventListener('click', useSkill);
  el('btn-heal').addEventListener('click', heal);
  el('btn-auto').addEventListener('click', toggleAuto);
  el('btn-leave-battle').addEventListener('click', leaveBattle);
  el('btn-open-recharge').addEventListener('click', openRecharge);
  el('btn-close-recharge').addEventListener('click', closeRecharge);
  el('btn-cancel-recharge').addEventListener('click', closeRecharge);
  el('btn-pay').addEventListener('click', pay);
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
    selectedMethod = btn.getAttribute('data-method');
    el('pay-methods').querySelectorAll('.pay-method').forEach(function (b) { b.classList.toggle('active', b === btn); });
  });

  /* ---------- 启动 ---------- */
  renderClassCards();
  renderQuickAmounts();
  initCanvas();
  startMovement();
  api('/game/me').then(function (r) { if (r.data.success && r.data.player) applyPlayer(r.data.player); else showLogin(); }).catch(function () { showLogin(); });
})();
