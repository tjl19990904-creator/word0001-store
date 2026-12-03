/* ============================================================
   传奇单机版 · 游戏逻辑（多语言）
   单机进度保存在 localStorage；充值订单由服务端落库。
   ============================================================ */
(function () {
  'use strict';

  var SAVE_KEY = 'mir-web-save-v1';
  var CONFIG = window.GAME_CONFIG || { minAmount: 5, coinsPerDollar: 10, quickAmounts: [5, 10, 50, 100, 500] };
  var DICT = window.I18N || {};

  // 从服务端注入的字典取文案，支持 {var} 占位符替换。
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
    { id: 'skull',  nameKey: 'game.monsters.skull',  sceneKey: 'game.scenes.forest', emoji: '💀', level: 1,  hp: 60,   atk: 8,  def: 2,  exp: 20,  gold: 15 },
    { id: 'orc',    nameKey: 'game.monsters.orc',    sceneKey: 'game.scenes.temple', emoji: '👹', level: 3,  hp: 140,  atk: 15, def: 5,  exp: 50,  gold: 40 },
    { id: 'zuma',   nameKey: 'game.monsters.zuma',   sceneKey: 'game.scenes.zuma',   emoji: '🗿', level: 6,  hp: 260,  atk: 25, def: 10, exp: 110, gold: 90 },
    { id: 'demon',  nameKey: 'game.monsters.demon',  sceneKey: 'game.scenes.canyon', emoji: '👿', level: 10, hp: 520,  atk: 42, def: 18, exp: 260, gold: 220 },
    { id: 'dragon', nameKey: 'game.monsters.dragon', sceneKey: 'game.scenes.dragon', emoji: '🐉', level: 15, hp: 1000, atk: 70, def: 30, exp: 600, gold: 500 }
  ];

  var EQUIPMENT = [
    { id: 'weapon', nameKey: 'game.equip.weapon', icon: '⚔', baseCost: 100, stat: 'atk', per: 3, labelKey: 'game.equip.atk' },
    { id: 'armor',  nameKey: 'game.equip.armor',  icon: '🛡', baseCost: 100, stat: 'def', per: 2, labelKey: 'game.equip.def' },
    { id: 'helmet', nameKey: 'game.equip.helmet', icon: '🪖', baseCost: 80,  stat: 'hp',  per: 20, labelKey: 'game.equip.hp' }
  ];

  function defaultState() {
    return {
      name: gt('game.char.nameless'), level: 1, exp: 0, hp: 100, maxHp: 100, mp: 30, maxMp: 30,
      atk: 12, def: 6, gold: 0, coins: 0,
      equipment: { weapon: 0, armor: 0, helmet: 0 },
      monsterId: 'skull', monsterHp: MONSTERS[0].hp,
      auto: false
    };
  }

  var state = loadState();
  var autoTimer = null;
  var selectedMethod = 'card';
  var paying = false;
  var lastRequestId = null;

  function loadState() {
    try {
      var raw = localStorage.getItem(SAVE_KEY);
      if (!raw) return defaultState();
      var saved = JSON.parse(raw);
      var base = defaultState();
      var next = Object.assign(base, saved);
      next.equipment = Object.assign(base.equipment, saved.equipment || {});
      next.auto = false;
      var monster = findMonster(next.monsterId) || MONSTERS[0];
      next.monsterId = monster.id;
      next.monsterHp = Math.min(Math.max(1, Number(next.monsterHp) || monster.hp), monster.hp);
      return next;
    } catch (e) {
      return defaultState();
    }
  }

  function saveState() {
    try { localStorage.setItem(SAVE_KEY, JSON.stringify(state)); } catch (e) { /* storage disabled */ }
  }

  function findMonster(id) {
    for (var i = 0; i < MONSTERS.length; i++) if (MONSTERS[i].id === id) return MONSTERS[i];
    return null;
  }

  function currentMonster() { return findMonster(state.monsterId) || MONSTERS[0]; }
  function monsterName(monster) { return gt(monster.nameKey); }
  function monsterScene(monster) { return gt(monster.sceneKey); }
  function expNeeded() { return 100 * Math.pow(state.level, 1.35); }

  function el(id) { return document.getElementById(id); }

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

  function render() {
    el('top-name').textContent = state.name;
    el('top-level').textContent = state.level;
    el('top-gold').textContent = state.gold;
    el('top-coins').textContent = state.coins;
    el('char-name').textContent = state.name;
    el('stat-hp-text').textContent = Math.max(0, state.hp) + ' / ' + state.maxHp;
    el('bar-hp').style.width = Math.max(0, Math.min(100, state.hp / state.maxHp * 100)) + '%';
    el('stat-mp-text').textContent = state.mp + ' / ' + state.maxMp;
    el('bar-mp').style.width = Math.max(0, Math.min(100, state.mp / state.maxMp * 100)) + '%';
    var need = Math.round(expNeeded());
    el('stat-exp-text').textContent = Math.round(state.exp) + ' / ' + need;
    el('bar-exp').style.width = Math.max(0, Math.min(100, state.exp / need * 100)) + '%';
    el('stat-atk').textContent = state.atk;
    el('stat-def').textContent = state.def;
    el('stat-gold').textContent = state.gold;
    el('stat-coins').textContent = state.coins;

    var monster = currentMonster();
    el('scene-name').textContent = monsterScene(monster);
    el('monster-emoji').textContent = monster.emoji;
    el('monster-name').textContent = monsterName(monster);
    el('monster-lv').textContent = 'Lv.' + monster.level + ' · ' + gt('game.char.atk') + ' ' + monster.atk + ' · ' + gt('game.char.def') + ' ' + monster.def;
    el('monster-hp-text').textContent = Math.max(0, state.monsterHp) + ' / ' + monster.hp;
    el('bar-monster-hp').style.width = Math.max(0, Math.min(100, state.monsterHp / monster.hp * 100)) + '%';

    el('monster-grid').innerHTML = MONSTERS.map(function (m) {
      return '<div class="monster-card' + (m.id === state.monsterId ? ' active' : '') + '" data-monster="' + m.id + '">' +
        '<span class="m-emoji">' + m.emoji + '</span><b>' + escapeHtml(monsterName(m)) + '</b>' +
        '<span style="color:var(--muted);">Lv.' + m.level + '</span></div>';
    }).join('');

    el('equip-list').innerHTML = EQUIPMENT.map(function (item) {
      var lv = state.equipment[item.id] || 0;
      var cost = upgradeCost(item);
      return '<div class="equip-item"><span>' + item.icon + ' ' + escapeHtml(gt(item.nameKey)) + ' +' + lv +
        ' <span style="color:var(--muted);">(' + escapeHtml(gt(item.labelKey)) + '+' + (lv * item.per) + ')</span></span>' +
        '<button class="btn" data-equip="' + item.id + '"' + (state.gold < cost ? ' disabled' : '') + '>' + cost + ' ' + escapeHtml(gt('game.equip.gold')) + '</button></div>';
    }).join('');

    el('btn-auto').textContent = state.auto ? gt('game.btn.autoStop') : gt('game.btn.auto');
    saveState();
  }

  function upgradeCost(item) {
    var lv = state.equipment[item.id] || 0;
    return item.baseCost * (lv + 1);
  }

  function selectMonster(id) {
    var monster = findMonster(id);
    if (!monster) return;
    state.monsterId = monster.id;
    state.monsterHp = monster.hp;
    log(gt('game.log.arrive', { scene: monsterScene(monster), monster: monsterName(monster) }));
    render();
  }

  function dealDamage(multiplier) {
    var monster = currentMonster();
    var crit = Math.random() < 0.15;
    var raw = Math.max(1, Math.round(state.atk * multiplier - monster.def * 0.6 + Math.random() * 6));
    var damage = crit ? raw * 2 : raw;
    state.monsterHp -= damage;
    floatDamage('-' + damage + (crit ? ' ' + gt('game.log.crit') : ''), crit ? 'crit' : '');
    log(gt('game.log.hit', { monster: monsterName(monster), damage: damage }), crit ? 'gold' : '');

    if (state.monsterHp <= 0) {
      state.monsterHp = monster.hp;
      state.gold += monster.gold;
      state.exp += monster.exp;
      log(gt('game.log.kill', { monster: monsterName(monster), exp: monster.exp, gold: monster.gold }), 'good');
      toast(gt('game.toast.kill', { monster: monsterName(monster), gold: monster.gold }));
      checkLevelUp();
    }
    render();
  }

  function checkLevelUp() {
    var need = expNeeded();
    while (state.exp >= need) {
      state.exp -= need;
      state.level += 1;
      state.maxHp += 20;
      state.maxMp += 8;
      state.atk += 3;
      state.def += 2;
      state.hp = state.maxHp;
      state.mp = state.maxMp;
      log(gt('game.log.levelUp', { level: state.level }), 'gold');
      toast(gt('game.toast.levelUp', { level: state.level }), 'good');
      need = expNeeded();
    }
  }

  function attack() {
    if (state.hp <= 0) { log(gt('game.log.down'), 'bad'); return; }
    dealDamage(1);
    counterAttack();
  }

  function counterAttack() {
    var monster = currentMonster();
    if (state.monsterHp <= 0) return;
    var damage = Math.max(1, Math.round(monster.atk - state.def * 0.5 + Math.random() * 4));
    state.hp -= damage;
    floatDamage('-' + damage, '');
    log(gt('game.log.counter', { monster: monsterName(monster), damage: damage }), 'bad');
    if (state.hp <= 0) {
      state.hp = 0;
      var lost = Math.floor(state.gold * 0.2);
      state.gold -= lost;
      state.hp = state.maxHp;
      state.mp = state.maxMp;
      state.monsterHp = monster.hp;
      log(gt('game.log.revive', { gold: lost }), 'bad');
      toast(gt('game.toast.revive'), 'bad');
      stopAuto();
    }
    render();
  }

  function useSkill() {
    if (state.mp < 10) { toast(gt('game.toast.noGold'), 'bad'); return; }
    state.mp -= 10;
    dealDamage(2.2);
    counterAttack();
  }

  function heal() {
    if (state.gold < 20) { toast(gt('game.toast.noGold'), 'bad'); return; }
    if (state.hp >= state.maxHp) { toast(gt('game.toast.fullHp')); return; }
    state.gold -= 20;
    var amount = Math.min(40, state.maxHp - state.hp);
    state.hp += amount;
    floatDamage('+' + amount, 'heal');
    log(gt('game.log.heal', { amount: amount }), 'good');
    render();
  }

  function upgrade(id) {
    var item = null;
    for (var i = 0; i < EQUIPMENT.length; i++) if (EQUIPMENT[i].id === id) item = EQUIPMENT[i];
    if (!item) return;
    var cost = upgradeCost(item);
    if (state.gold < cost) { toast(gt('game.toast.noGold'), 'bad'); return; }
    state.gold -= cost;
    state.equipment[id] = (state.equipment[id] || 0) + 1;
    if (item.stat === 'atk') state.atk += item.per;
    else if (item.stat === 'def') state.def += item.per;
    else { state.maxHp += item.per; state.hp += item.per; }
    toast(gt('game.toast.upgrade', { item: gt(item.nameKey) }));
    log(gt('game.log.upgrade', { item: gt(item.nameKey), level: state.equipment[id] }), 'good');
    render();
  }

  function toggleAuto() {
    if (state.auto) stopAuto();
    else {
      state.auto = true;
      autoTimer = setInterval(attack, 1100);
      log(gt('game.log.autoOn'));
      render();
    }
  }

  function stopAuto() {
    state.auto = false;
    if (autoTimer) clearInterval(autoTimer);
    autoTimer = null;
    render();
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
    if (cents < minCents) {
      preview.textContent = gt('game.recharge.belowMin', { min: Number(CONFIG.minAmount || 5).toFixed(2) });
      return;
    }
    var coins = Math.round(cents / 100 * (Number(CONFIG.coinsPerDollar) || 10));
    preview.textContent = gt('game.recharge.preview', { coins: coins.toLocaleString() });
  }

  function renderQuickAmounts() {
    var host = el('quick-amounts');
    if (!host) return;
    var amounts = CONFIG.quickAmounts || [5, 10, 50, 100, 500];
    host.innerHTML = amounts.map(function (value) {
      return '<button type="button" data-amount="' + Number(value) + '">$' + Number(value) + '</button>';
    }).join('');
  }

  function showStep(step) {
    el('recharge-step-1').style.display = step === 1 ? 'block' : 'none';
    el('recharge-step-2').style.display = step === 2 ? 'block' : 'none';
    el('recharge-step-3').style.display = step === 3 ? 'block' : 'none';
    el('modal-title').textContent = step === 3 ? gt('game.recharge.doneTitle') : gt('game.recharge.title');
  }

  function openRecharge() {
    stopAuto();
    el('recharge-amount').value = '';
    updateCoinPreview();
    showStep(1);
    el('recharge-mask').classList.add('show');
    loadOrders();
  }

  function closeRecharge() {
    if (paying) return;
    el('recharge-mask').classList.remove('show');
  }

  function makeRequestId() {
    return 'rcg-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10);
  }

  function pay() {
    if (paying) return;
    var amount = String(el('recharge-amount').value || '').trim();
    var cents = amountToCents(amount);
    var minCents = Math.round(Number(CONFIG.minAmount || 5) * 100);
    if (cents === null) { toast(gt('game.toast.needAmount'), 'bad'); return; }
    if (cents < minCents) { toast(gt('game.toast.belowMin', { min: Number(CONFIG.minAmount || 5).toFixed(2) }), 'bad'); return; }
    paying = true;
    lastRequestId = makeRequestId();
    showStep(2);

    fetch('/game/recharge', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({
        amount: amount,
        playerName: state.name,
        payMethod: selectedMethod,
        requestId: lastRequestId
      })
    })
      .then(function (res) { return res.json().then(function (data) { return { status: res.status, data: data }; }); })
      .then(function (result) {
        paying = false;
        if (!result.data || !result.data.success) throw new Error((result.data && result.data.error) || gt('game.toast.network'));
        state.coins += Number(result.data.coins) || 0;
        saveState();
        render();
        el('recharge-result').innerHTML = gt('game.recharge.orderNo') + '：<b>' + escapeHtml(result.data.orderNumber) + '</b><br>' +
          gt('game.recharge.amount') + '：<b>$' + Number(result.data.total).toFixed(2) + '</b><br>' +
          gt('game.recharge.coinsReceived') + '：<b style="color:var(--gold);font-size:20px;">' + gt('game.recharge.resultCoins', { coins: Number(result.data.coins) }) + '</b><br>' +
          gt('game.recharge.balance') + '：<b>' + gt('game.recharge.resultBalance', { coins: state.coins }) + '</b>';
        showStep(3);
        log(gt('game.log.recharge', { name: result.data.packageName, coins: result.data.coins }), 'gold');
        toast(gt('game.toast.rechargeOk'), 'good');
        loadOrders();
      })
      .catch(function (err) {
        paying = false;
        showStep(1);
        toast(err.message || gt('game.toast.network'), 'bad');
      });
  }

  function escapeHtml(value) {
    return String(value === undefined || value === null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function loadOrders() {
    fetch('/game/orders?player=' + encodeURIComponent(state.name), {
      credentials: 'same-origin', headers: { Accept: 'application/json' }
    })
      .then(function (res) { return res.ok ? res.json() : { orders: [] }; })
      .then(function (data) {
        var host = el('order-list');
        if (!host) return;
        var orders = (data && data.orders) || [];
        if (!orders.length) { host.innerHTML = '<div style="font-size:12px;color:var(--muted);">' + escapeHtml(gt('game.recharge.noRecords')) + '</div>'; return; }
        host.innerHTML = orders.slice(0, 8).map(function (o) {
          return '<div class="order-item"><div class="oi-main"><b>' + escapeHtml(o.packageName || gt('game.recharge.title')) + '</b><br>' +
            '<span class="oi-time">' + escapeHtml(o.orderNumber) + '</span></div>' +
            '<div style="text-align:right;"><div>$ ' + Number(o.total).toFixed(2) + '</div>' +
            '<span class="paid-tag">' + escapeHtml(gt('game.recharge.paid')) + '</span></div></div>';
        }).join('');
      })
      .catch(function () { /* keep existing list */ });
  }

  function resetSave() {
    if (!window.confirm(gt('game.resetConfirm'))) return;
    localStorage.removeItem(SAVE_KEY);
    state = defaultState();
    stopAuto();
    log(gt('game.log.reset'));
    render();
    toast(gt('game.toast.reset'));
  }

  /* ---------- 事件绑定 ---------- */
  el('btn-attack').addEventListener('click', attack);
  el('btn-skill').addEventListener('click', useSkill);
  el('btn-heal').addEventListener('click', heal);
  el('btn-auto').addEventListener('click', toggleAuto);
  el('btn-reset').addEventListener('click', resetSave);
  el('btn-open-recharge').addEventListener('click', openRecharge);
  el('btn-close-recharge').addEventListener('click', closeRecharge);
  el('btn-cancel-recharge').addEventListener('click', closeRecharge);
  el('btn-pay').addEventListener('click', pay);
  el('btn-done-recharge').addEventListener('click', closeRecharge);
  el('recharge-mask').addEventListener('click', function (event) {
    if (event.target === el('recharge-mask')) closeRecharge();
  });

  el('monster-grid').addEventListener('click', function (event) {
    var card = event.target.closest('[data-monster]');
    if (card) selectMonster(card.getAttribute('data-monster'));
  });
  el('equip-list').addEventListener('click', function (event) {
    var btn = event.target.closest('[data-equip]');
    if (btn) upgrade(btn.getAttribute('data-equip'));
  });
  el('recharge-amount').addEventListener('input', updateCoinPreview);
  el('quick-amounts').addEventListener('click', function (event) {
    var btn = event.target.closest('[data-amount]');
    if (!btn) return;
    el('recharge-amount').value = btn.getAttribute('data-amount');
    updateCoinPreview();
  });
  el('pay-methods').addEventListener('click', function (event) {
    var btn = event.target.closest('[data-method]');
    if (!btn) return;
    selectedMethod = btn.getAttribute('data-method');
    var buttons = el('pay-methods').querySelectorAll('.pay-method');
    for (var i = 0; i < buttons.length; i++) buttons[i].classList.toggle('active', buttons[i] === btn);
  });

  /* ---------- 启动 ---------- */
  render();
  renderQuickAmounts();
  log(gt('game.log.welcome'), 'gold');
  loadOrders();
})();
