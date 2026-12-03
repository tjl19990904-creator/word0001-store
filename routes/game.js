// ============================================================================
// 传奇单机版 · 游戏页与模拟充值
//   GET  /            游戏主页
//   POST /game/recharge  模拟支付：服务端按套餐定价、落库充值订单、直接到账
//   GET  /game/orders    按玩家名返回其充值订单（供游戏内“我的充值记录”）
// ============================================================================
const express = require('express');
const crypto = require('crypto');
const db = require('../db/init');
const renderPage = require('../lib/render');
const i18n = require('../lib/i18n');
const {
  MIN_RECHARGE_CENTS, COINS_PER_DOLLAR, QUICK_AMOUNTS,
  parseAmountToCents, coinsForCents
} = require('../lib/game-config');

const router = express.Router();

function escapeHtml(value) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// 仅保留银行卡（模拟）一种支付方式；微信、支付宝已移除。
const PAY_METHOD_NAMES = { card: '银行卡（模拟）' };

// 游戏首页（挂在 store 路由之前，覆盖原商城首页）
router.get('/', (req, res) => {
  const locale = req.locale || i18n.DEFAULT_LOCALE;
  const currentPath = String(req.originalUrl || '/').split('?')[0];
  const baseUrl = i18n.getBaseUrl(req);
  const links = i18n.localeLinks(baseUrl, currentPath, locale);
  const gameLangLinks = links.map(link => {
    // 词条 key 用 zh，URL locale 用 zh-CN，需要映射。
    const key = link.locale === 'zh-CN' ? 'zh' : link.locale;
    // 切换器用相对路径，避免绝对 URL 与当前域名/端口不一致。
    const href = i18n.pathForLocale(link.locale, '/');
    return '<a class="lang-link' + (link.active ? ' active' : '') + '" href="' + href + '"' +
      (link.active ? ' aria-current="page"' : '') + '>' + escapeHtml(i18n.t(locale, 'game.lang.' + key)) + '</a>';
  }).join('');

  renderPage(res, 'game.html', {
    rechargeConfig: {
      minAmount: MIN_RECHARGE_CENTS / 100,
      coinsPerDollar: COINS_PER_DOLLAR,
      quickAmounts: QUICK_AMOUNTS
    },
    gameLangLinks,
    baseUrl,
    pageTitle: i18n.t(locale, 'game.meta.title')
  });
});

// 充值：自定义金额，最低 5 美元、无业务上限；金额与元宝换算由服务端校验。
router.post('/game/recharge', (req, res) => {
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

  // 幂等：同一 requestId 重复提交只返回第一张订单，避免双击产生重复充值。
  const existing = db.findOne('orders', { recharge_request_id: requestId });
  if (existing) {
    return res.json({
      success: true,
      duplicate: true,
      orderNumber: existing.order_number,
      packageName: '自定义充值',
      coins: Number(existing.recharge_coins) || 0,
      total: Number(existing.total) || 0,
      status: existing.payment_status
    });
  }

  const playerName = String(body.playerName || '').trim().slice(0, 60) || '无名战士';
  const coins = coinsForCents(amountCents);
  const amount = amountCents / 100;
  const now = new Date();
  const orderNumber = 'RC-' + now.getTime() + '-' + crypto.randomBytes(3).toString('hex').toUpperCase();
  const transactionId = 'SIM-' + crypto.randomBytes(8).toString('hex').toUpperCase();

  const orderResult = db.insert('orders', {
    order_number: orderNumber,
    customer_id: null,
    customer_email: '',
    customer_name: playerName,
    shipping_address: '',
    shipping_city: '',
    shipping_state: '',
    shipping_zip: '',
    shipping_country: '',
    shipping_method: '',
    shipping_cost: 0,
    subtotal: amount,
    tax: 0,
    total: amount,
    status: 'completed',
    payment_status: 'paid',
    payment_method: PAY_METHOD_NAMES.card,
    payment_account_id: null,
    notes: '传奇单机版游戏内模拟充值，无真实资金划转。',
    transaction_id: transactionId,
    paid_at: now.toISOString(),
    order_type: 'recharge',
    recharge_request_id: requestId,
    recharge_package_id: 'custom',
    recharge_package_name: '自定义充值',
    recharge_coins: coins,
    recharge_pay_method: 'card',
    recharge_player_name: playerName
  });

  db.insert('order_items', {
    order_id: orderResult.lastInsertRowid,
    product_id: null,
    product_name: '自定义充值（' + coins + ' 元宝）',
    product_image: '',
    price: amount,
    quantity: 1,
    total: amount
  });

  // 游戏后台通过订单轮询即可看到新订单，无需额外推送。
  return res.json({
    success: true,
    duplicate: false,
    orderNumber,
    packageName: '自定义充值',
    coins,
    total: amount,
    status: 'paid'
  });
});

// 游戏内“我的充值记录”。按玩家名精确匹配，且只返回模拟充值订单。
router.get('/game/orders', (req, res) => {
  const player = String(req.query.player || '').trim().slice(0, 60);
  const orders = db.findAll('orders', { where: { order_type: 'recharge' } })
    .filter(order => player && String(order.recharge_player_name || order.customer_name || '') === player)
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
  return res.json({ orders });
});

module.exports = router;
