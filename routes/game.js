// ============================================================================
// 传奇单机版 · 游戏页、玩家账号与模拟充值
//   GET  /                  游戏主页
//   POST /game/register     注册玩家（玩家名+密码+职业）
//   POST /game/login        登录
//   POST /game/logout       登出
//   GET  /game/me           当前玩家状态（含元宝余额）
//   POST /game/save         保存玩家单机进度（等级/金币/位置等）
//   POST /game/recharge     模拟支付：绑定登录玩家，落库订单并到账元宝
//   GET  /game/orders       当前登录玩家的充值记录
// ============================================================================
const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const db = require('../db/init');
const renderPage = require('../lib/render');
const i18n = require('../lib/i18n');
const gp = require('../lib/goespays');
const gameToken = require('../lib/game-token');
const {
  MIN_RECHARGE_CENTS, COINS_PER_DOLLAR, QUICK_AMOUNTS,
  parseAmountToCents, coinsForCents
} = require('../lib/game-config');

const router = express.Router();

// 会话因服务重启/过期丢失时，用客户端签名令牌自动恢复玩家身份。
// 保证"请先登录后再充值"这类中断不会再发生；令牌无效则保持未登录。
router.use(function restorePlayerFromToken(req, res, next) {
  if (req.session && !req.session.playerId) {
    const token = String(req.get('x-game-token') || '');
    if (token) loginWithToken(req, token);
  }
  next();
});

function escapeHtml(value) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

const PAY_METHOD_NAMES = { card: '银行卡（模拟）' };
const CLASSES = {
  warrior: { name: '战士', hp: 120, mp: 20, atk: 14, def: 8 },
  mage:    { name: '法师', hp: 80,  mp: 80, atk: 20, def: 4 },
  taoist:  { name: '道士', hp: 100, mp: 50, atk: 15, def: 6 }
};

// 当前登录玩家（由 session.playerId 指定）
function currentPlayer(req) {
  if (!req.session || !req.session.playerId) return null;
  return db.findOne('players', { id: req.session.playerId }) || null;
}

// 创建一个匿名玩家（免注册）。玩家名随机且唯一，密码为随机串（用户不会用到）。
function createAnonymousPlayer() {
  const suffix = crypto.randomBytes(4).toString('hex').toUpperCase();
  const username = 'Warrior' + suffix;
  const created = db.insert('players', {
    username,
    password_hash: bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), 10),
    character_class: 'warrior',
    level: 1, exp: 0,
    hp: 120, max_hp: 120, mp: 20, max_mp: 20,
    atk: 14, def: 8,
    gold: 0, coins: 0, total_recharged: 0,
    equipment: JSON.stringify({ weapon: 0, armor: 0, helmet: 0 }),
    x: 620, y: 380,
    monster_id: 'skull', monster_hp: 60,
    is_anonymous: 1
  });
  return db.findOne('players', { id: created.lastInsertRowid });
}

// 用令牌恢复玩家：校验签名 → 找到玩家 → 写入当前 session。
function loginWithToken(req, token) {
  const playerId = gameToken.verify(token);
  if (!playerId) return null;
  const player = db.findOne('players', { id: playerId });
  if (!player) return null;
  req.session.playerId = player.id;
  return player;
}

// 对外输出玩家状态，绝不返回密码哈希。
function publicPlayer(player) {
  if (!player) return null;
  return {
    id: player.id,
    username: player.username,
    characterClass: player.character_class,
    level: Number(player.level) || 1,
    exp: Number(player.exp) || 0,
    hp: Number(player.hp) || 100,
    maxHp: Number(player.max_hp) || 100,
    mp: Number(player.mp) || 30,
    maxMp: Number(player.max_mp) || 30,
    atk: Number(player.atk) || 12,
    def: Number(player.def) || 6,
    gold: Number(player.gold) || 0,
    coins: Number(player.coins) || 0,
    totalRecharged: Number(player.total_recharged) || 0,
    equipment: (() => { try { return JSON.parse(player.equipment || '{}'); } catch { return {}; } })(),
    x: Number(player.x) || 0,
    y: Number(player.y) || 0,
    monsterId: player.monster_id || 'skull',
    monsterHp: Number(player.monster_hp) || 60
  };
}

// 游戏首页
router.get('/', (req, res) => {
  const locale = req.locale || i18n.DEFAULT_LOCALE;
  const currentPath = String(req.originalUrl || '/').split('?')[0];
  const baseUrl = i18n.getBaseUrl(req);
  const links = i18n.localeLinks(baseUrl, currentPath, locale);
  const gameLangLinks = links.map(link => {
    const key = link.locale === 'zh-CN' ? 'zh' : link.locale;
    const href = i18n.pathForLocale(link.locale, '/');
    return '<a class="lang-link' + (link.active ? ' active' : '') + '" href="' + href + '"' +
      (link.active ? ' aria-current="page"' : '') + '>' + escapeHtml(i18n.t(locale, 'game.lang.' + key)) + '</a>';
  }).join('');

  renderPage(res, 'game.html', {
    rechargeConfig: {
      minAmount: MIN_RECHARGE_CENTS / 100,
      coinsPerDollar: COINS_PER_DOLLAR,
      quickAmounts: QUICK_AMOUNTS,
      classes: CLASSES
    },
    gameLangLinks,
    baseUrl,
    // 静态资源版本号：文件变化即改变 URL，避免浏览器缓存旧脚本/样式
    assetVersion: (function () {
      try {
        var js = fs.statSync(path.join(__dirname, '..', 'public', 'js', 'game.js')).mtimeMs;
        var css = fs.statSync(path.join(__dirname, '..', 'public', 'css', 'game.css')).mtimeMs;
        return String(Math.floor(js)).slice(-6) + String(Math.floor(css)).slice(-6);
      } catch (e) { return '1'; }
    })(),
    pageTitle: i18n.t(locale, 'game.meta.title')
  });
});

// ---------- 玩家账号 ----------
router.post('/game/register', (req, res) => {
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  const characterClass = String(req.body.characterClass || 'warrior');
  if (!/^[A-Za-z0-9_\u4e00-\u9fa5]{2,24}$/.test(username)) {
    return res.status(400).json({ success: false, error: '玩家名需为 2-24 位字母、数字、下划线或中文。' });
  }
  if (password.length < 6 || password.length > 128) {
    return res.status(400).json({ success: false, error: '密码长度需为 6-128 位。' });
  }
  const cls = CLASSES[characterClass] ? characterClass : 'warrior';
  if (db.findOne('players', { username })) {
    return res.status(409).json({ success: false, error: '该玩家名已存在，请更换或直接登录。' });
  }

  const stats = CLASSES[cls];
  const created = db.insert('players', {
    username,
    password_hash: bcrypt.hashSync(password, 10),
    character_class: cls,
    level: 1, exp: 0,
    hp: stats.hp, max_hp: stats.hp,
    mp: stats.mp, max_mp: stats.mp,
    atk: stats.atk, def: stats.def,
    gold: 0, coins: 0, total_recharged: 0,
    equipment: JSON.stringify({ weapon: 0, armor: 0, helmet: 0 }),
    // 新玩家从世界中心附近出生（地图 1280x800）
    x: 620, y: 380,
    monster_id: 'skull', monster_hp: 60
  });
  const player = db.findOne('players', { id: created.lastInsertRowid });
  req.session.playerId = player.id;
  return res.json({ success: true, player: publicPlayer(player) });
});

router.post('/game/login', (req, res) => {
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  const player = db.findOne('players', { username });
  if (!player || !bcrypt.compareSync(password, player.password_hash)) {
    return res.status(401).json({ success: false, error: '玩家名或密码错误。' });
  }
  req.session.playerId = player.id;
  return res.json({ success: true, player: publicPlayer(player) });
});

router.post('/game/logout', (req, res) => {
  if (req.session) req.session.playerId = null;
  return res.json({ success: true });
});

// 匿名免注册登录：客户端带上 localStorage 里的签名令牌即可恢复玩家；
// 令牌无效或首次访问时自动创建一个新的匿名玩家，并签发令牌给用户保存。
router.post('/game/anonymous-login', (req, res) => {
  const token = String((req.body && req.body.token) || '');
  let player = currentPlayer(req);
  let issued = false;

  if (!player) {
    player = loginWithToken(req, token);
    if (!player) { player = createAnonymousPlayer(); issued = true; }
    req.session.playerId = player.id;
  }

  res.set('Cache-Control', 'no-store');
  return res.json({
    success: true,
    player: publicPlayer(player),
    token: gameToken.issue(player.id),
    issued
  });
});

router.get('/game/me', (req, res) => {
  let player = currentPlayer(req);
  // 没有会话时，尝试用请求头里的令牌恢复（前端自动登录前的兜底）
  if (!player) {
    const token = String(req.get('x-game-token') || '');
    player = loginWithToken(req, token);
  }
  res.set('Cache-Control', 'no-store');
  return res.json({ success: true, player: publicPlayer(player) });
});

// 保存单机进度。注意：元宝 coins 与累计充值只由服务端充值接口写入，
// 客户端上传的 coins 一律忽略，防止篡改余额。
router.post('/game/save', (req, res) => {
  const player = currentPlayer(req);
  if (!player) return res.status(401).json({ success: false, error: '请先登录。' });
  const body = req.body || {};
  const clamp = (value, min, max, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : fallback;
  };
  const equipment = {};
  const incoming = body.equipment && typeof body.equipment === 'object' ? body.equipment : {};
  ['weapon', 'armor', 'helmet'].forEach(key => {
    equipment[key] = clamp(incoming[key], 0, 50, Number((() => { try { return JSON.parse(player.equipment || '{}')[key] || 0; } catch { return 0; } })()));
  });
  db.update('players', player.id, {
    level: clamp(body.level, 1, 999, player.level),
    exp: clamp(body.exp, 0, 1e12, player.exp),
    hp: clamp(body.hp, 0, 100000, player.hp),
    mp: clamp(body.mp, 0, 100000, player.mp),
    max_hp: clamp(body.maxHp, 1, 100000, player.max_hp),
    max_mp: clamp(body.maxMp, 1, 100000, player.max_mp),
    atk: clamp(body.atk, 1, 100000, player.atk),
    def: clamp(body.def, 0, 100000, player.def),
    gold: clamp(body.gold, 0, 1e12, player.gold),
    x: clamp(body.x, -10000, 10000, player.x),
    y: clamp(body.y, -10000, 10000, player.y),
    monster_id: String(body.monsterId || player.monster_id || 'skull').slice(0, 40),
    monster_hp: clamp(body.monsterHp, 0, 100000, player.monster_hp),
    equipment: JSON.stringify(equipment)
  });
  return res.json({ success: true, player: publicPlayer(db.findOne('players', { id: player.id })) });
});

// ---------- 充值 ----------
router.post('/game/recharge', (req, res) => {
  // 充值必须绑定登录玩家，未登录不能到账，避免余额无法归属。
  const player = currentPlayer(req);
  if (!player) return res.status(401).json({ success: false, error: '请先登录后再充值。' });

  const body = req.body || {};
  const amountCents = parseAmountToCents(body.amount);
  if (amountCents === null) {
    return res.status(400).json({ success: false, error: '金额格式无效，请输入数字金额（最多两位小数）。' });
  }
  if (amountCents < MIN_RECHARGE_CENTS) {
    return res.status(400).json({
      success: false,
      error: '充值金额最低 ' + (MIN_RECHARGE_CENTS / 100).toFixed(2) + ' 美元。'
    });
  }

  const requestId = String(body.requestId || '').trim().slice(0, 120);
  if (!/^[A-Za-z0-9_-]{8,120}$/.test(requestId)) {
    return res.status(400).json({ success: false, error: '充值请求标识无效。' });
  }

  // GOESPAY link 模式：必须后台已配置支付链接才允许发起充值。
  const gpConfig = gp.getGoesPayConfig();
  if (!gp.isConfigured(gpConfig)) {
    return res.status(503).json({ success: false, error: 'GOESPAY 收款通道尚未配置完成，请联系管理员。' });
  }

  const existing = db.findOne('orders', { recharge_request_id: requestId });
  if (existing) {
    return res.json({
      success: true,
      duplicate: true,
      orderNumber: existing.order_number,
      packageName: '自定义充值',
      coins: Number(existing.recharge_coins) || 0,
      total: Number(existing.total) || 0,
      status: existing.payment_status,
      paymentUrl: gpConfig.payment_link || '',
      balance: Number((currentPlayer(req) || {}).coins) || 0
    });
  }

  const playerName = player.username;
  const coins = coinsForCents(amountCents);
  const amount = amountCents / 100;
  const now = new Date();
  const orderNumber = 'RC-' + now.getTime() + '-' + crypto.randomBytes(3).toString('hex').toUpperCase();
  const gpAccount = gp.getActiveAccount();
  const transactionId = 'GP-' + crypto.randomBytes(8).toString('hex').toUpperCase();

  // 真实收款：订单先置为待付款，玩家在 GOESPAY 完成支付后由后台确认到账。
  const orderResult = db.insert('orders', {
    order_number: orderNumber,
    customer_id: null,
    customer_email: '',
    customer_name: playerName,
    shipping_address: '', shipping_city: '', shipping_state: '',
    shipping_zip: '', shipping_country: '', shipping_method: '', shipping_cost: 0,
    subtotal: amount, tax: 0, total: amount,
    status: 'pending', payment_status: 'pending',
    payment_method: 'goespays',
    payment_account_id: gpAccount ? gpAccount.id : null,
    notes: '传奇单机版游戏内充值 - GOESPAY 收款链接支付，待后台确认到账。',
    transaction_id: transactionId,
    order_type: 'recharge',
    recharge_request_id: requestId,
    recharge_package_id: 'custom',
    recharge_package_name: '自定义充值',
    recharge_coins: coins,
    recharge_pay_method: 'goespays',
    recharge_player_name: playerName,
    recharge_player_id: player.id,
    goespay_mode: gpConfig.mode || 'link',
    goespay_reference: orderNumber
  });

  db.insert('order_items', {
    order_id: orderResult.lastInsertRowid,
    product_id: null,
    product_name: '自定义充值（' + coins + ' 元宝）',
    product_image: '',
    price: amount, quantity: 1, total: amount
  });

  return res.json({
    success: true, duplicate: false,
    orderNumber, packageName: '自定义充值',
    coins, total: amount, status: 'pending',
    paymentUrl: gpConfig.payment_link || '',
    balance: Number(player.coins) || 0,
    totalRecharged: Number(player.total_recharged) || 0
  });
});

// 玩家查询单笔游戏充值订单状态（支付完成后前端轮询）
router.get('/game/recharge/status', (req, res) => {
  const player = currentPlayer(req);
  if (!player) return res.status(401).json({ success: false, error: '请先登录。' });
  const orderNumber = String(req.query.orderNumber || '').trim().slice(0, 80);
  const order = db.findOne('orders', { order_number: orderNumber });
  if (!order || Number(order.recharge_player_id) !== Number(player.id)) {
    return res.status(404).json({ success: false, error: '订单不存在。' });
  }
  return res.json({
    success: true,
    orderNumber: order.order_number,
    status: order.payment_status,
    coins: Number(order.recharge_coins) || 0,
    credited: order.payment_status === 'paid',
    balance: Number((currentPlayer(req) || {}).coins) || 0
  });
});

// 当前登录玩家的充值记录（按玩家ID，而非可伪造的名字）
// 玩家主动取消自己的待付款充值订单（未付款时才允许）
router.post('/game/recharge/cancel', (req, res) => {
  const player = currentPlayer(req);
  if (!player) return res.status(401).json({ success: false, error: '请先登录。' });
  const orderNumber = String((req.body && req.body.orderNumber) || '').trim().slice(0, 80);
  const order = db.findOne('orders', { order_number: orderNumber });
  if (!order || Number(order.recharge_player_id) !== Number(player.id)) {
    return res.status(404).json({ success: false, error: '订单不存在。' });
  }
  if (order.payment_status === 'paid') {
    return res.status(409).json({ success: false, error: '订单已支付，无法取消。' });
  }
  if (order.payment_status === 'cancelled') {
    return res.json({ success: true, orderNumber, status: 'cancelled', already: true });
  }
  db.update('orders', order.id, {
    status: 'cancelled', payment_status: 'cancelled',
    cancelled_at: new Date().toISOString(), cancel_source: 'player'
  });
  return res.json({ success: true, orderNumber, status: 'cancelled' });
});

router.get('/game/orders', (req, res) => {
  const player = currentPlayer(req);
  if (!player) return res.status(401).json({ success: false, error: '请先登录。' });
  const orders = db.findAll('orders', { where: { order_type: 'recharge' } })
    .filter(order => Number(order.recharge_player_id) === Number(player.id))
    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
    .slice(0, 20)
    .map(order => ({
      orderNumber: order.order_number,
      packageName: order.recharge_package_name || '',
      total: Number(order.total) || 0,
      coins: Number(order.recharge_coins) || 0,
      createdAt: order.created_at,
      status: order.payment_status
    }));
  res.set('Cache-Control', 'no-store');
  return res.json({ success: true, orders });
});

module.exports = router;
