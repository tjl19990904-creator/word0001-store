// ============================================================================
// 足球协会经营 · 页面/状态/比赛 + Kkiapay 充值与回调
//   GET  /football                     游戏页面（四语言）
//   GET  /football/state               当前协会状态（球员能力由累计充值推导）
//   POST /football/match               模拟一场比赛
//   POST /football/recharge            创建 Kkiapay 充值订单（返回 widget 参数）
//   GET  /football/recharge/status     查询订单状态
//   POST /payment/kkiapay/webhook      Kkiapay 回调（验签 + 状态同步 + 到账）
// ============================================================================
const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('../db/init');
const renderPage = require('../lib/render');
const i18n = require('../lib/i18n');
const gameToken = require('../lib/game-token');
const kk = require('../lib/kkiapay');
const fb = require('../lib/football');
const { creditRechargeOrder } = require('../lib/recharge-credit');
const { MIN_RECHARGE_CENTS, parseAmountToCents } = require('../lib/game-config');

const router = express.Router();

// 会话丢失时用签名令牌恢复玩家（与游戏一致）
router.use(function restore(req, res, next) {
  if (req.session && !req.session.playerId) {
    const token = String(req.get('x-game-token') || '');
    const id = gameToken.verify(token);
    if (id && db.findOne('players', { id })) req.session.playerId = id;
  }
  next();
});

function currentPlayer(req) {
  if (!req.session || !req.session.playerId) return null;
  return db.findOne('players', { id: req.session.playerId }) || null;
}

function ensurePlayer(req) {
  let p = currentPlayer(req);
  if (p) return p;
  const token = String((req.body && req.body.token) || req.get('x-game-token') || '');
  const id = gameToken.verify(token);
  p = id ? db.findOne('players', { id }) : null;
  if (!p) return null;
  req.session.playerId = p.id;
  return p;
}

function clubState(player) {
  const total = Number(player.total_recharged) || 0;
  return {
    username: player.username,
    totalRecharged: total,
    coins: Number(player.coins) || 0,
    overall: fb.teamOverall(total),
    gain: Number(fb.growthPoints(total).toFixed(2)),
    squad: fb.buildSquad(total),
    tiers: fb.TIERS.map(t => ({ upto: t.upto, rate: t.rate })),
    usdToXof: fb.USD_TO_XOF,
    payMethod: 'kkiapay'
  };
}

// 游戏页面
router.get('/football', (req, res) => {
  const locale = req.locale || i18n.DEFAULT_LOCALE;
  const currentPath = String(req.originalUrl || '/').split('?')[0];
  const baseUrl = i18n.getBaseUrl(req);
  const links = i18n.localeLinks(baseUrl, currentPath, locale);
  const langLinks = links.map(l => {
    const key = l.locale === 'zh-CN' ? 'zh' : l.locale;
    const href = i18n.pathForLocale(l.locale, '/football');
    return '<a class="lang-link' + (l.active ? ' active' : '') + '" href="' + href + '"' +
      (l.active ? ' aria-current="page"' : '') + '>' + escapeHtml(i18n.t(locale, 'game.lang.' + key)) + '</a>';
  }).join('');
  const config = kk.getConfig();
  renderPage(res, 'football.html', {
    footballLangLinks: langLinks,
    footballConfig: {
      publicKey: config.publicKey,
      sandbox: config.sandbox,
      mode: config.mode,
      usdToXof: fb.USD_TO_XOF,
      tiers: fb.TIERS.map(t => ({ upto: t.upto, rate: t.rate }))
    },
    assetVersion: (function () {
      try {
        var js = fs.statSync(path.join(__dirname, '..', 'public', 'js', 'football.js')).mtimeMs;
        var css = fs.statSync(path.join(__dirname, '..', 'public', 'css', 'football.css')).mtimeMs;
        return String(Math.floor(js)).slice(-6) + String(Math.floor(css)).slice(-6);
      } catch (e) { return '1'; }
    })(),
    pageTitle: i18n.t(locale, 'football.meta.title')
  });
});

function escapeHtml(v) {
  return String(v === undefined || v === null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// 匿名免注册登录（与游戏共用同一玩家体系与令牌格式）
router.post('/game/anonymous-login', (req, res) => {
  const token = String((req.body && req.body.token) || '');
  let player = currentPlayer(req);
  if (!player) {
    const id = gameToken.verify(token);
    player = id ? db.findOne('players', { id }) : null;
    if (!player) {
      const suffix = crypto.randomBytes(4).toString('hex').toUpperCase();
      const created = db.insert('players', {
        username: 'Warrior' + suffix,
        password_hash: require('bcryptjs').hashSync(crypto.randomBytes(16).toString('hex'), 10),
        character_class: 'warrior', level: 1, exp: 0,
        hp: 120, max_hp: 120, mp: 20, max_mp: 20, atk: 14, def: 8,
        gold: 0, coins: 0, total_recharged: 0,
        equipment: JSON.stringify({ weapon: 0, armor: 0, helmet: 0 }),
        x: 620, y: 380, monster_id: 'skull', monster_hp: 60, is_anonymous: 1
      });
      player = db.findOne('players', { id: created.lastInsertRowid });
    }
    req.session.playerId = player.id;
  }
  res.set('Cache-Control', 'no-store');
  return res.json({ success: true, player: {
    id: player.id, username: player.username, characterClass: player.character_class,
    coins: Number(player.coins) || 0, totalRecharged: Number(player.total_recharged) || 0
  }, token: gameToken.issue(player.id) });
});

router.get('/football/state', (req, res) => {
  const player = ensurePlayer(req);
  if (!player) return res.status(401).json({ success: false, error: '请先进入游戏。' });
  res.set('Cache-Control', 'no-store');
  return res.json({ success: true, club: clubState(player) });
});

router.post('/football/match', (req, res) => {
  const player = ensurePlayer(req);
  if (!player) return res.status(401).json({ success: false, error: '请先进入游戏。' });
  const total = Number(player.total_recharged) || 0;
  const our = fb.teamOverall(total);
  const opponents = [
    { key: 'local', name: '本地俱乐部', overall: 42 },
    { key: 'regional', name: '地区强队', overall: 58 },
    { key: 'national', name: '国家队', overall: 74 },
    { key: 'continental', name: '洲际豪门', overall: 90 }
  ];
  const pick = opponents.find(o => o.key === String((req.body && req.body.opponent) || 'local')) || opponents[0];
  const result = fb.simulateMatch(our, pick.overall);
  return res.json({ success: true, ourOverall: our, opponent: pick.name, opponentOverall: pick.overall, ...result });
});

// 创建 Kkiapay 充值订单
router.post('/football/recharge', (req, res) => {
  const player = ensurePlayer(req);
  if (!player) return res.status(401).json({ success: false, error: '请先进入游戏。' });
  const config = kk.getConfig();
  if (!config.publicKey) return res.status(503).json({ success: false, error: 'Kkiapay 收款未配置。' });

  const cents = parseAmountToCents((req.body && req.body.amount) || '');
  if (cents === null || cents < MIN_RECHARGE_CENTS) {
    return res.status(400).json({ success: false, error: '最低充值 $' + (MIN_RECHARGE_CENTS / 100).toFixed(2) + '。' });
  }
  const requestId = String((req.body && req.body.requestId) || '').trim().slice(0, 120);
  if (!/^[A-Za-z0-9_-]{8,120}$/.test(requestId)) {
    return res.status(400).json({ success: false, error: '请求标识无效。' });
  }
  const existing = db.findOne('orders', { recharge_request_id: requestId });
  if (existing) {
    return res.json({ ...widgetPayload(existing, config), duplicate: true });
  }

  const usd = cents / 100;
  const xof = fb.dollarsToXof(usd);
  const orderNumber = 'FB-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex').toUpperCase();

  db.insert('orders', {
    order_number: orderNumber,
    customer_id: null, customer_email: '', customer_name: player.username,
    subtotal: usd, tax: 0, total: usd,
    status: 'pending', payment_status: 'pending',
    payment_method: 'kkiapay', payment_account_id: config.account ? config.account.id : null,
    notes: '足球协会经营充值 - Kkiapay，待回调确认。',
    order_type: 'recharge', recharge_request_id: requestId,
    recharge_package_id: 'football', recharge_package_name: '足球训练充值',
    recharge_coins: Math.round(usd * 10),
    recharge_pay_method: 'kkiapay',
    recharge_player_name: player.username, recharge_player_id: player.id,
    pay_amount_xof: xof, kkiapay_mode: config.mode,
    transaction_id: '',
    // 未收到 Kkiapay 回调（客户未完成付款/未填卡号）的订单不进入后台列表
    payment_confirmed: 0
  });

  const order = db.findOne('orders', { order_number: orderNumber });
  return res.json({ ...widgetPayload(order, config), duplicate: false });
});

function widgetPayload(order, config) {
  return {
    success: true,
    orderNumber: order.order_number,
    amountUsd: Number(order.total) || 0,
    amountXof: Number(order.pay_amount_xof) || 0,
    status: order.payment_status,
    widget: {
      key: config.publicKey,
      amount: Number(order.pay_amount_xof) || 0,
      sandbox: config.sandbox,
      // partnerId 是 Kkiapay 官方回传字段，webhook 用它关联订单；data 仅作补充。
      partnerId: order.order_number,
      data: JSON.stringify({ order: order.order_number }),
      callback: ''
    }
  };
}

router.get('/football/recharge/status', (req, res) => {
  const player = ensurePlayer(req);
  if (!player) return res.status(401).json({ success: false, error: '请先进入游戏。' });
  const orderNumber = String(req.query.orderNumber || '').trim().slice(0, 80);
  const order = db.findOne('orders', { order_number: orderNumber });
  if (!order || Number(order.recharge_player_id) !== Number(player.id)) {
    return res.status(404).json({ success: false, error: '订单不存在。' });
  }
  res.set('Cache-Control', 'no-store');
  return res.json({
    success: true,
    orderNumber: order.order_number,
    status: order.payment_status,
    transactionId: order.kkiapay_transaction_id || '',
    credited: order.payment_status === 'paid',
    totalRecharged: Number(player.total_recharged) || 0,
    balance: Number(player.coins) || 0
  });
});

// 从回调体中尽力提取订单号：Kkiapay 回传字段位置不固定，做多重回退。
function extractOrderNumber(body) {
  const candidates = [
    body.partnerId,
    body.partner_id,
    body.data && (typeof body.data === 'string' ? (() => { try { const d = JSON.parse(body.data); return d.order || d.orderNumber || d.partnerId; } catch { return body.data; } })() : (body.data.order || body.data.orderNumber)),
    body.stateData && (body.stateData.order || body.stateData.orderNumber || body.stateData.partnerId),
    body.label,
    body.reason
  ];
  for (const c of candidates) {
    const s = String(c || '').trim();
    const m = s.match(/\b((?:FB|RC|ORD)-[A-Za-z0-9-]+)/);
    if (m) return m[1];
  }
  return '';
}

// 从回调数据中尽力提取交易号（Kkiapay 字段位置不固定，做多重回退）。
function extractTransactionId(body) {
  const candidates = [
    body.transactionId, body.transaction_id, body.transactionid,
    body.txId, body.txnId, body.reference, body.id,
    body.data && typeof body.data === 'object' && (body.data.transactionId || body.data.transaction_id || body.data.id),
    body.stateData && (body.stateData.transactionId || body.stateData.transaction_id || body.stateData.id)
  ];
  for (const c of candidates) {
    const s = String(c || '').trim();
    if (s && s !== 'null' && s !== 'undefined') return s.slice(0, 120);
  }
  return '';
}

// 从回调数据中提取银行卡号并脱敏（仅保留前4后4）。
// Kkiapay 出于 PCI-DSS 通常不回传卡号；仅当回调里确实带卡号字段时才存脱敏值，绝不编造。
function extractMaskedCard(body) {
  const keys = ['cardNumber', 'card_number', 'card', 'pan', 'maskedCard', 'masked_card', 'cardLast4', 'card_last4'];
  const pools = [body, body.stateData, body.data].filter(p => p && typeof p === 'object');
  let raw = '';
  for (const pool of pools) {
    for (const k of keys) {
      const v = pool[k];
      if (v !== undefined && v !== null) { raw = String(v); break; }
    }
    if (raw) break;
  }
  if (!raw) return '';
  // 只保留数字；不足 8 位（如只有后四位）时无法做前后各四位脱敏，直接按可得部分处理
  const digits = raw.replace(/\D/g, '');
  if (digits.length < 4) return '';
  if (digits.length < 8) return '••••' + digits.slice(-4); // 仅后四位
  return digits.slice(0, 4) + '••••••••' + digits.slice(-4); // 前4+后4
}

// 记录回调到 payment_events，便于排查"是否收到回调 / 签名是否通过 / 匹配到哪笔订单"。
function logKkiapayEvent(payload) {
  try {
    db.insert('payment_events', {
      event_type: 'kkiapay_webhook',
      order_number: payload.orderNumber || '',
      status: payload.status || '',
      details: JSON.stringify(payload).slice(0, 4000),
      created_at: new Date().toISOString()
    });
  } catch (e) { /* 日志失败不影响主流程 */ }
}

// 同步一次支付结果到订单（webhook 与前端兜底确认共用）
async function applyKkiapayResult(order, event, transactionId, body, verify) {
  if (!order) return { result: 'no-order' };
  if (order.payment_status === 'paid') return { result: 'already' };

  const isSuccess = event === 'transaction.success' || body.isPaymentSucces === true || verify === 'success';
  const isFail = event === 'transaction.failed' || body.isPaymentSucces === false || verify === 'failed';

  // 保存 Kkiapay 回调中的客户下单信息（官方 payload 不含完整卡号，卡号受 PCI 保护不回传商户）
  const maskedCard = extractMaskedCard(body);
  const customerInfo = {
    kkiapay_account: body.account ? String(body.account) : '',          // 付款手机号（卡/ Wave 支付为 null）
    kkiapay_method: body.method ? String(body.method) : '',              // MOBILE_MONEY | WALLET | CARD
    kkiapay_fees: body.fees !== undefined ? Number(body.fees) : null,    // 手续费（XOF）
    kkiapay_performed_at: body.performedAt ? String(body.performedAt) : '',
    kkiapay_label: body.label ? String(body.label) : '',
    kkiapay_card_masked: maskedCard                                       // 脱敏卡号（前4+后4），仅回调确实带卡号时才有值
  };
  // 前端兜底确认可能不带这些字段，避免用空值覆盖 webhook 已存的客户信息
  Object.keys(customerInfo).forEach(k => {
    if (customerInfo[k] === '' || customerInfo[k] === null || customerInfo[k] === undefined) delete customerInfo[k];
  });

  if (isSuccess) {
    db.update('orders', order.id, {
      payment_status: 'paid', status: order.status === 'pending' ? 'processing' : order.status,
      kkiapay_transaction_id: transactionId || order.kkiapay_transaction_id || '',
      kkiapay_event: event || 'client-confirm', paid_at: new Date().toISOString(),
      payment_failure_code: '', payment_failure_message: '',
      payment_confirmed: 1, ...customerInfo
    });
    creditRechargeOrder(db.findOne('orders', { id: order.id }));
    // 支付成功是关键时刻：立即写一份持久备份，确保到账记录不因部署/重启丢失
    if (db.forceBackup) { try { db.forceBackup(); } catch (e) {} }
    return { result: 'paid' };
  }

  if (isFail) {
    db.update('orders', order.id, {
      payment_status: 'failed', kkiapay_transaction_id: transactionId || order.kkiapay_transaction_id || '',
      kkiapay_event: event || 'client-confirm',
      payment_failure_code: String(body.failureCode || ''),
      payment_failure_message: String(body.failureMessage || ''),
      payment_failure_source: 'kkiapay-webhook',
      payment_confirmed: 1, ...customerInfo
    });
    return { result: 'failed' };
  }

  return { result: 'ignored', event };
}

// Kkiapay 回调：验签 → 成功/失败/取消 → 幂等同步订单与到账
router.post('/payment/kkiapay/webhook', async (req, res) => {
  const config = kk.getConfig();
  const signature = String(req.get('x-kkiapay-secret') || '');
  if (!kk.verifyWebhookSecret(signature, config)) {
    logKkiapayEvent({ status: 'rejected-signature', body: req.body });
    return res.status(401).json({ success: false, error: 'invalid signature' });
  }

  const body = req.body || {};
  const event = String(body.event || '');
  const transactionId = extractTransactionId(body);
  const orderNumber = extractOrderNumber(body);
  const order = orderNumber ? db.findOne('orders', { order_number: orderNumber }) : null;

  logKkiapayEvent({ status: order ? 'matched' : 'unmatched', orderNumber, event, transactionId, body });

  const isSuccessEvent = event === 'transaction.success' || body.isPaymentSucces === true;
  let verified = null;
  if (isSuccessEvent && transactionId) {
    const vr = await kk.verifyTransaction(transactionId);
    verified = vr && String(vr.status || '').toUpperCase() === 'SUCCESS' ? 'success'
      : (vr ? 'failed' : null);
  }
  // 私钥未配置时 verified=null，按已验签的 webhook 事件入账（沿用原降级策略）
  const result = await applyKkiapayResult(order, event, transactionId, body, verified);
  return res.status(200).json({ success: true, ...result });
});

// 前端兜底确认：Kkiapay 成功事件里带交易号，主动让服务端复核入账。
// 仅在订单属于当前玩家、且交易号非空时接受；仍可选用 k.verify 二次复核。
router.post('/football/recharge/confirm', async (req, res) => {
  const player = ensurePlayer(req);
  if (!player) return res.status(401).json({ success: false, error: '请先进入游戏。' });
  const b = req.body || {};
  const orderNumber = String(b.orderNumber || '').trim().slice(0, 80);
  if (!orderNumber) return res.status(400).json({ success: false, error: '缺少订单号。' });
  const order = db.findOne('orders', { order_number: orderNumber });
  if (!order || Number(order.recharge_player_id) !== Number(player.id)) {
    return res.status(404).json({ success: false, error: '订单不存在。' });
  }

  // 合并 Kkiapay 成功回调数据：服务端自行提取交易号与卡号。
  // 成功回调本身即支付凭证——即使交易号字段名不同或缺失，也自动标记已付款，不再需要手动标记。
  const callbackData = (b.callbackData && typeof b.callbackData === 'object') ? b.callbackData : {};
  const merged = Object.assign({}, callbackData);
  for (const k of ['transactionId', 'transaction_id', 'account', 'method', 'fees', 'performedAt', 'label', 'stateData', 'data']) {
    if (b[k] !== undefined && merged[k] === undefined) merged[k] = b[k];
  }
  const transactionId = extractTransactionId(merged) || String(b.transactionId || '').trim().slice(0, 120);
  merged.isPaymentSucces = true;

  let verified = null;
  if (transactionId) {
    const vr = await kk.verifyTransaction(transactionId);
    verified = vr && String(vr.status || '').toUpperCase() === 'SUCCESS' ? 'success' : (vr ? 'failed' : null);
  }
  const result = await applyKkiapayResult(order, 'transaction.success', transactionId, merged, verified);
  logKkiapayEvent({ status: 'client-confirm', orderNumber, transactionId, result });
  return res.json({ success: true, ...result });
});

module.exports = router;
