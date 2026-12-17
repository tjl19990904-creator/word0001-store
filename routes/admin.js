const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const db = require('../db/init');
const { v4: uuidv4 } = require('uuid');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const stripe = require('stripe');
const { getStripeAccount } = require('../lib/stripe-config');
const ps = require('../lib/payment-status');

// 后台实时数据快照：玩家余额/累计充值 + 订单金额/状态 任一变化都会改变 revision。
// 仪表盘、玩家列表页面轮询此接口，变化即刷新，保证与玩家充值信息实时一致。
function getDataRevision() {
  const players = db.findAll('players').map(p => [
    p.id, p.username, Number(p.coins) || 0, Number(p.total_recharged) || 0,
    Number(p.level) || 1, p.updated_at || p.created_at || ''
  ]);
  const orders = db.findAll('orders').filter(o => o.order_type === 'recharge').map(o => [
    o.id, o.order_number, Number(o.total) || 0, o.payment_status,
    Number(o.recharge_coins) || 0, o.recharge_player_id,
    o.updated_at || o.created_at || ''
  ]);
  return crypto.createHash('sha256')
    .update(JSON.stringify({ players, orders }))
    .digest('hex');
}

router.get('/revision', requireAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  return res.json({ revision: getDataRevision() });
});

// ===== Auth Middleware =====
function requireAuth(req, res, next) {
  if (req.session && req.session.userId) {
    next();
  } else {
    res.redirect('/admin/login');
  }
}

// Helper: get settings
function getSettings() {
  return db.getAllSettings();
}

function isLiveStripeConfiguredInEnvironment() {
  return process.env.STRIPE_MODE === 'live' &&
    String(process.env.STRIPE_PUBLISHABLE_KEY || '').startsWith('pk_live_') &&
    String(process.env.STRIPE_SECRET_KEY || '').startsWith('sk_live_') &&
    String(process.env.STRIPE_WEBHOOK_SECRET || '').startsWith('whsec_');
}

function normalizePaymentAccountType(value) {
  const values = (Array.isArray(value) ? value : [value])
    .flatMap(item => String(item || '').split(','))
    .map(item => item.trim())
    .filter(Boolean);
  const supported = ['goespays', 'kkiapay', 'zalopay', 'paypal', 'stripe', 'airwallex', 'usdt', 'wise', 'payoneer', 'cashapp', 'alipay', 'wechat', 'bank', 'other'];
  return supported.find(type => values.includes(type)) || values[0] || '';
}

// Helper: render admin template
function renderAdmin(res, templateName, data = {}) {
  const settings = getSettings();
  const admin = db.findOne('users', { id: data.sessionUserId || 0 });
  const merged = { ...data, settings, admin: admin ? { id: admin.id, username: admin.username, email: admin.email } : null };
  const templatePath = path.join(__dirname, '..', 'views', 'admin', templateName);
  
  if (fs.existsSync(templatePath)) {
    let html = fs.readFileSync(templatePath, 'utf8');
    
    // Replace {{data:json:xxx}}
    html = html.replace(/\{\{data:json:(\w+)\}\}/g, (match, key) => {
      const val = merged[key];
      return val !== undefined ? JSON.stringify(val) : '[]';
    });
    
    // Replace {{settings.xxx}}
    html = html.replace(/\{\{settings\.(\w+)\}\}/g, (match, key) => {
      return settings[key] !== undefined ? String(settings[key]) : '';
    });
    
    // Replace {{data.xxx}}
    html = html.replace(/\{\{data\.(\w+(?:\.\w+)*)\}\}/g, (match, key) => {
      const parts = key.split('.');
      let val = merged;
      for (const part of parts) { val = val ? val[part] : undefined; }
      if (val === undefined || val === null) return '';
      if (typeof val === 'object') return JSON.stringify(val);
      return String(val);
    });
    
    // Replace {{xxx}}
    html = html.replace(/\{\{(\w+)\}\}/g, (match, key) => {
      return merged[key] !== undefined ? String(merged[key]) : '';
    });
    
    // Inject store name as data attribute
    html = html.replace('<html', `<html data-store-name="${settings.store_name || 'Store'}"`);
    
    res.send(html);
  } else {
    res.status(404).send('Admin template not found: ' + templateName);
  }
}

// ===== Login =====
// /admin 与 /admin/ 直接进入登录页（已登录则进仪表盘），避免 404
router.get(['/', ''], (req, res) => {
  return res.redirect(req.session && req.session.userId ? '/admin/dashboard' : '/admin/login');
});

router.get('/login', (req, res) => {
  if (req.session.userId) {
    return res.redirect('/admin/dashboard');
  }
  renderAdmin(res, 'login.html', { pageTitle: 'Admin Login' });
});

router.post('/login', (req, res) => {
  const { username, password } = req.body;
  const user = db.findOne('users', { username });
  
  if (!user || !bcrypt.compareSync(password, user.password)) {
    return renderAdmin(res, 'login.html', { pageTitle: 'Admin Login', error: 'Invalid username or password' });
  }

  req.session.userId = user.id;
  req.session.username = user.username;
  res.redirect('/admin/dashboard');
});

router.get('/logout', (req, res) => {
  req.session.destroy();
  res.redirect('/admin/login');
});

// ===== Dashboard =====
router.get('/dashboard', requireAuth, (req, res) => {
  const allOrders = db.findAll('orders');
  const today = new Date().toISOString().slice(0, 10);
  const isToday = order => String(order.created_at || '').slice(0, 10) === today;
  // 未完成付款：客户打开支付但未真正付款（payment_confirmed=0 且仍待付款），不计入有效订单/金额。
  const isIncompleteOrder = order => Number(order.payment_confirmed) === 0 &&
    (order.payment_status === 'pending' || order.payment_status === 'unpaid');
  const validOrders = allOrders.filter(o => !isIncompleteOrder(o));
  const paidOrders = allOrders.filter(order => order.payment_status === 'paid');
  const rechargeOrders = allOrders.filter(order => order.order_type === 'recharge');

  // 金额与笔数统计只计有效订单，未完成付款单独统计。
  const stats = {
    totalOrders: validOrders.length,
    unpaidIncomplete: allOrders.length - validOrders.length,
    rechargeOrders: rechargeOrders.filter(o => !isIncompleteOrder(o)).length,
    totalRevenue: validOrders.reduce((sum, order) => sum + (Number(order.total) || 0), 0),
    paidRevenue: paidOrders.reduce((sum, order) => sum + (Number(order.total) || 0), 0),
    todayRevenue: validOrders.filter(isToday).reduce((sum, order) => sum + (Number(order.total) || 0), 0),
    todayOrders: validOrders.filter(isToday).length,
    kkiapayPaid: allOrders.filter(o => o.payment_method === 'kkiapay' && o.payment_status === 'paid').length,
    kkiapayTotal: validOrders.filter(o => o.payment_method === 'kkiapay').length,
    totalPlayers: db.findAll('players').length,
    totalCoins: db.findAll('players').reduce((sum, player) => sum + (Number(player.coins) || 0), 0)
  };

  allOrders.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  const recentOrders = allOrders.slice(0, 10);

  // 套餐销售分布（按订单上的充值套餐名统计）
  const packageMap = {};
  rechargeOrders.forEach(order => {
    const name = order.recharge_package_name || '充值套餐';
    if (!packageMap[name]) packageMap[name] = { name, count: 0, revenue: 0, coins: 0 };
    packageMap[name].count += 1;
    packageMap[name].revenue += Number(order.total) || 0;
    packageMap[name].coins += Number(order.recharge_coins) || 0;
  });
  const topPackages = Object.values(packageMap).sort((a, b) => b.revenue - a.revenue).slice(0, 5);

  renderAdmin(res, 'dashboard.html', {
    stats, recentOrders, topPackages, revision: getDataRevision(),
    pageTitle: '游戏仪表盘', sessionUserId: req.session.userId
  });
});

// ===== Players (游戏玩家) =====
router.get('/players', requireAuth, (req, res) => {
  const search = String(req.query.search || '').trim().toLowerCase();
  let players = db.findAll('players');
  if (search) {
    players = players.filter(p =>
      String(p.username || '').toLowerCase().includes(search) ||
      String(p.character_class || '').toLowerCase().includes(search)
    );
  }
  players.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  const rows = players.map(p => ({
    id: p.id,
    username: p.username || '',
    characterClass: p.character_class || '',
    level: Number(p.level) || 1,
    gold: Number(p.gold) || 0,
    coins: Number(p.coins) || 0,
    totalRecharged: Number(p.total_recharged) || 0,
    createdAt: p.created_at || '',
    updatedAt: p.updated_at || ''
  }));
  const summary = {
    count: rows.length,
    totalCoins: rows.reduce((sum, p) => sum + p.coins, 0),
    totalRecharged: rows.reduce((sum, p) => sum + p.totalRecharged, 0)
  };
  renderAdmin(res, 'players.html', {
    players: rows, summary, search: String(req.query.search || '').trim(),
    revision: getDataRevision(),
    pageTitle: '游戏玩家', sessionUserId: req.session.userId
  });
});

// ===== Products Management =====
router.get('/products', requireAuth, (req, res) => {
  const page = parseInt(req.query.page) || 1;
  const perPage = 20;
  const search = req.query.search;

  let products = db.findAll('products');
  
  if (search) {
    const s = search.toLowerCase();
    products = products.filter(p => 
      (p.name && p.name.toLowerCase().includes(s)) ||
      (p.sku && p.sku.toLowerCase().includes(s))
    );
  }

  products.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  
  const total = products.length;
  const totalPages = Math.ceil(total / perPage);
  const offset = (page - 1) * perPage;
  products = products.slice(offset, offset + perPage);

  products.forEach(p => {
    const cat = db.findOne('categories', { id: p.category_id });
    p.category_name = cat ? cat.name : '';
    p.image_list = p.images ? safeParseArr(p.images) : [];
    p.primary_image = p.image_list.length > 0 ? p.image_list[0] : '';
  });

  const categories = db.findAll('categories');
  categories.sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0));

  renderAdmin(res, 'products.html', { 
    products, categories, currentPage: page, totalPages, search: search || '',
    pageTitle: 'Products', sessionUserId: req.session.userId 
  });
});

// New product form
router.get('/products/new', requireAuth, (req, res) => {
  const categories = db.findAll('categories');
  categories.sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0));
  renderAdmin(res, 'product-form.html', { 
    product: null, categories, pageTitle: 'New Product', sessionUserId: req.session.userId, isEdit: false 
  });
});

// Edit product form
router.get('/products/:id/edit', requireAuth, (req, res) => {
  const product = db.findOne('products', { id: parseInt(req.params.id) });
  if (!product) {
    return res.redirect('/admin/products');
  }
  product.image_list = product.images ? safeParseArr(product.images) : [];
  const categories = db.findAll('categories');
  categories.sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0));
  renderAdmin(res, 'product-form.html', { 
    product, categories, pageTitle: 'Edit Product', sessionUserId: req.session.userId, isEdit: true 
  });
});

// Create product
router.post('/products/create', requireAuth, (req, res) => {
  const { name, description, short_description, price, compare_price, cost, sku, stock, category_id, 
    status, weight, dimensions, meta_title, meta_description, featured, sort_order, images } = req.body;

  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') + '-' + Date.now().toString(36);
  
  db.insert('products', {
    name, slug, description: description || '', short_description: short_description || '',
    price: parseFloat(price) || 0,
    compare_price: compare_price ? parseFloat(compare_price) : null,
    cost: cost ? parseFloat(cost) : 0,
    sku: sku || '', stock: parseInt(stock) || 0,
    category_id: category_id ? parseInt(category_id) : null,
    images: images || '[]', status: status || 'active',
    weight: parseFloat(weight) || 0, dimensions: dimensions || '',
    meta_title: meta_title || '', meta_description: meta_description || '',
    featured: featured ? 1 : 0, sort_order: parseInt(sort_order) || 0
  });

  res.redirect('/admin/products');
});

// Update product
router.post('/products/:id/update', requireAuth, (req, res) => {
  const id = parseInt(req.params.id);
  const { name, description, short_description, price, compare_price, cost, sku, stock, category_id,
    status, weight, dimensions, meta_title, meta_description, featured, sort_order, images } = req.body;

  db.update('products', id, {
    name, description: description || '', short_description: short_description || '',
    price: parseFloat(price) || 0,
    compare_price: compare_price ? parseFloat(compare_price) : null,
    cost: cost ? parseFloat(cost) : 0,
    sku: sku || '', stock: parseInt(stock) || 0,
    category_id: category_id ? parseInt(category_id) : null,
    images: images || '[]', status: status || 'active',
    weight: parseFloat(weight) || 0, dimensions: dimensions || '',
    meta_title: meta_title || '', meta_description: meta_description || '',
    featured: featured ? 1 : 0, sort_order: parseInt(sort_order) || 0
  });

  res.redirect('/admin/products');
});

// Delete product
router.post('/products/:id/delete', requireAuth, (req, res) => {
  db.delete('products', parseInt(req.params.id));
  res.redirect('/admin/products');
});

// ===== Categories Management =====
router.get('/categories', requireAuth, (req, res) => {
  const categories = db.findAll('categories');
  categories.sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0));
  renderAdmin(res, 'categories.html', { 
    categories, pageTitle: 'Categories', sessionUserId: req.session.userId 
  });
});

router.post('/categories/create', requireAuth, (req, res) => {
  const { name, description, sort_order } = req.body;
  db.insert('categories', { name, description: description || '', sort_order: parseInt(sort_order) || 0 });
  res.redirect('/admin/categories');
});

router.post('/categories/:id/update', requireAuth, (req, res) => {
  const { name, description, sort_order } = req.body;
  db.update('categories', parseInt(req.params.id), { name, description: description || '', sort_order: parseInt(sort_order) || 0 });
  res.redirect('/admin/categories');
});

router.post('/categories/:id/delete', requireAuth, (req, res) => {
  db.delete('categories', parseInt(req.params.id));
  res.redirect('/admin/categories');
});

// ===== Orders Management =====
// Admin-only full-store snapshot helpers for moving the live JSON database to a
// persistent Render disk. The export is private and must be saved securely.
router.get('/system/store-backup', requireAuth, (req, res) => {
  const snapshot = {
    format: 'word0001-store-full-backup',
    format_version: 1,
    created_at: new Date().toISOString(),
    database: JSON.parse(JSON.stringify(db.raw))
  };
  res.set('Cache-Control', 'no-store');
  res.set('Content-Disposition', 'attachment; filename="word0001-store-backup.json"');
  return res.json(snapshot);
});

router.post('/system/store-restore', requireAuth, (req, res) => {
  // Admin session + explicit confirmation string is the gate. Restore is a
  // one-shot operation (marked in settings) so it cannot be replayed.
  if (db.getSetting('store_restore_completed_at')) {
    return res.status(409).json({ success: false, error: 'A store restore has already completed.' });
  }
  const { snapshot, confirmation } = req.body || {};
  if (confirmation !== 'RESTORE_WORD0001_STORE_DATA' || !snapshot || typeof snapshot !== 'object') {
    return res.status(400).json({ success: false, error: 'Backup validation failed; no data was changed.' });
  }

  const fullSnapshot = snapshot.format === 'word0001-store-full-backup' && snapshot.format_version === 1;
  const legacyOrderSnapshot = Array.isArray(snapshot.orders) && Array.isArray(snapshot.order_items) && snapshot.counters;
  if (!fullSnapshot && !legacyOrderSnapshot) {
    return res.status(400).json({ success: false, error: 'Backup validation failed; no data was changed.' });
  }

  // Older backup exports contain only orders and line items. Restore those
  // records over the seeded application data; full snapshots restore all tables.
  const incomingDb = fullSnapshot
    ? snapshot.database
    : {
        ...JSON.parse(JSON.stringify(db.raw)),
        orders: snapshot.orders,
        order_items: snapshot.order_items,
        // Optional catalog capture so a migration keeps the live product list.
        ...(Array.isArray(snapshot.products) ? { products: snapshot.products } : {}),
        ...(Array.isArray(snapshot.categories) ? { categories: snapshot.categories } : {}),
        counters: {
          ...db.raw.counters,
          ...snapshot.counters,
          orders: Math.max(Number(db.raw.counters.orders) || 0, Number(snapshot.counters.orders) || 0),
          order_items: Math.max(Number(db.raw.counters.order_items) || 0, Number(snapshot.counters.order_items) || 0),
          products: Math.max(Number(db.raw.counters.products) || 0, Number((snapshot.counters || {}).products) || 0),
          categories: Math.max(Number(db.raw.counters.categories) || 0, Number((snapshot.counters || {}).categories) || 0)
        }
      };
  if (!incomingDb || !Array.isArray(incomingDb.orders) || !Array.isArray(incomingDb.order_items) ||
      !incomingDb.counters || typeof incomingDb.settings !== 'object' || !incomingDb.settings) {
    return res.status(400).json({ success: false, error: 'Backup database structure is invalid; no data was changed.' });
  }

  const allowedTables = [
    'users', 'categories', 'products', 'customers', 'cart_items', 'orders', 'order_items',
    'payment_accounts', 'payment_events', 'withdrawal_accounts', 'shipments', 'shipment_tracking'
  ];
  for (const table of allowedTables) {
    if (!Array.isArray(incomingDb[table])) {
      return res.status(400).json({ success: false, error: 'Backup is missing a required table; no data was changed.' });
    }
  }

  const incomingOrderNumbers = new Set(incomingDb.orders.map(order => String(order.order_number || '')));
  if (incomingOrderNumbers.size !== incomingDb.orders.length || incomingOrderNumbers.has('')) {
    return res.status(400).json({ success: false, error: 'Backup order numbers are missing or duplicated.' });
  }
  const ordersNotInBackup = db.findAll('orders').filter(order => !incomingOrderNumbers.has(String(order.order_number || '')));
  if (ordersNotInBackup.length > 0) {
    return res.status(409).json({
      success: false,
      error: 'New orders exist after this backup. Export a fresh backup before migrating; no data was changed.',
      newer_order_count: ordersNotInBackup.length
    });
  }

  const restoreDir = db.dataDir;
  if (!fs.existsSync(restoreDir)) fs.mkdirSync(restoreDir, { recursive: true });
  const backupPath = path.join(restoreDir, 'pre-restore-' + Date.now() + '.json');
  fs.writeFileSync(backupPath, JSON.stringify({
    format: 'word0001-store-full-backup',
    format_version: 1,
    created_at: new Date().toISOString(),
    database: db.raw
  }, null, 2), 'utf8');

  try {
    incomingDb.settings.store_restore_completed_at = new Date().toISOString();
    db.replaceAll(incomingDb);
  } catch (error) {
    console.error('Store restore failed:', error.message);
    return res.status(500).json({ success: false, error: 'Restore failed; use the pre-restore backup to recover.' });
  }

  return res.json({
    success: true,
    restored_orders: db.count('orders'),
    restored_order_items: db.count('order_items'),
    restored_products: db.count('products'),
    safety_backup_created: true
  });
});

// Backward-compatible full snapshot endpoint. Includes customer/order data and
// payment-account configuration; access is limited to authenticated admins.
router.get('/orders/stripe-restore-backup', requireAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.set('Content-Disposition', 'attachment; filename="word0001-store-backup.json"');
  return res.json({
    format: 'word0001-store-full-backup',
    format_version: 1,
    created_at: new Date().toISOString(),
    database: JSON.parse(JSON.stringify(db.raw))
  });
});

router.post('/orders/stripe-restore', requireAuth, (req, res) => {
  const incoming = req.body && req.body.orders;
  if (!Array.isArray(incoming) || incoming.length < 1 || incoming.length > 200) {
    return res.status(400).json({ success: false, error: 'Invalid order import payload.' });
  }

  const seenOrderNumbers = new Set();
  const records = [];
  for (const row of incoming) {
    const originalId = Number(row && row.original_id);
    const orderNumber = String(row && row.order_number || '').trim();
    const currency = String(row && row.currency || '').toLowerCase();
    const totalCents = Number(row && row.total_cents);
    const createdAt = String(row && row.created_at || '');
    const paymentStatus = String(row && row.payment_status || '');
    const attempts = row && row.stripe_payment_attempts;

    if (!Number.isSafeInteger(originalId) || originalId < 1 ||
        !/^ORD-\d+-[A-F0-9]+$/i.test(orderNumber) || seenOrderNumbers.has(orderNumber) ||
        currency !== 'usd' || !Number.isSafeInteger(totalCents) || totalCents < 50 ||
        !Number.isFinite(Date.parse(createdAt)) ||
        !['paid', 'failed', 'pending', 'unpaid', 'refunded'].includes(paymentStatus) ||
        !Array.isArray(attempts) || attempts.length > 500) {
      return res.status(400).json({ success: false, error: 'Stripe order data failed validation.' });
    }
    seenOrderNumbers.add(orderNumber);

    const safeAttempts = [];
    for (const attempt of attempts) {
      const chargeId = String(attempt && attempt.charge_id || '');
      const attemptCents = Number(attempt && attempt.amount_cents);
      const attemptCurrency = String(attempt && attempt.currency || '').toLowerCase();
      if ((chargeId && !/^ch_[A-Za-z0-9]+$/.test(chargeId)) ||
          !Number.isSafeInteger(attemptCents) || attemptCents < 0 ||
          (attemptCurrency && attemptCurrency !== 'usd')) {
        return res.status(400).json({ success: false, error: 'Stripe payment attempt failed validation.' });
      }
      safeAttempts.push({
        charge_id: chargeId,
        amount_cents: attemptCents,
        currency: attemptCurrency || currency,
        status: String(attempt.status || '').slice(0, 60),
        captured: attempt.captured === true,
        decline_reason: String(attempt.decline_reason || '').slice(0, 120),
        seller_message: String(attempt.seller_message || '').slice(0, 500),
        created_date: String(attempt.created_date || '').slice(0, 40)
      });
    }

    const emails = String(row.customer_email || '').trim().slice(0, 254);
    records.push({
      originalId,
      orderNumber,
      currency,
      totalCents,
      createdAt: new Date(createdAt).toISOString(),
      paymentStatus,
      customerEmail: emails,
      attempts: safeAttempts,
      chargeIds: [...new Set(safeAttempts.map(a => a.charge_id).filter(Boolean))],
      transactionId: String(row.transaction_id || '').match(/^ch_[A-Za-z0-9]+$/) ? String(row.transaction_id) : '',
      failureCode: String(row.payment_failure_code || '').slice(0, 120),
      failureMessage: String(row.payment_failure_message || '').slice(0, 500),
      failureAt: String(row.payment_failure_at || '').slice(0, 40)
    });
  }

  records.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  const existingOrders = db.findAll('orders');
  const maxExistingId = existingOrders.reduce((max, order) => Math.max(max, Number(order.id) || 0), 0);
  let nextLocalId = maxExistingId + 1;
  const plan = [];

  for (const record of records) {
    const existing = existingOrders.find(order => order.order_number === record.orderNumber) || null;
    if (existing && Math.round((Number(existing.total) || 0) * 100) !== record.totalCents) {
      return res.status(409).json({
        success: false,
        error: 'An existing order amount differs from its Stripe record; nothing was imported.',
        order_number: record.orderNumber
      });
    }

    // Stripe's metadata order_id can be reused after the store database resets.
    // Use stable, unique local IDs and preserve the original value separately.
    const localId = existing ? Number(existing.id) : nextLocalId++;
    plan.push({ ...record, existing, localId });
  }

  // Server-side safety copy immediately before the first write.
  const backup = {
    exported_at: new Date().toISOString(),
    orders: db.findAll('orders'),
    order_items: db.findAll('order_items'),
    counters: {
      orders: db.raw.counters.orders || 0,
      order_items: db.raw.counters.order_items || 0
    }
  };
  const backupPath = path.join(__dirname, '..', 'data', 'stripe-restore-backup-' + Date.now() + '.json');
  fs.writeFileSync(backupPath, JSON.stringify(backup, null, 2), 'utf8');

  const stripeAccount = db.findAll('payment_accounts').find(account => account.type === 'stripe' && Number(account.is_default) === 1) ||
    db.findAll('payment_accounts').find(account => account.type === 'stripe') || null;
  let inserted = 0;
  let updated = 0;

  for (const record of plan) {
    const existing = record.existing;
    const refunded = record.paymentStatus === 'refunded' || Boolean(existing && existing.payment_status === 'refunded');
    const paid = !refunded && (record.paymentStatus === 'paid' || Boolean(existing && existing.payment_status === 'paid'));
    const attempts = record.attempts;
    const sourceNote = 'Stripe 付款记录已导入；Stripe 导出不含商品明细。';
    const oldNotes = String(existing && existing.notes || '').trim();
    const notes = oldNotes.includes(sourceNote) ? oldNotes : [oldNotes, sourceNote].filter(Boolean).join('\n');
    const data = {
      order_number: record.orderNumber,
      customer_id: existing ? existing.customer_id : null,
      customer_email: existing && existing.customer_email ? existing.customer_email : record.customerEmail,
      customer_name: existing ? existing.customer_name : '',
      customer_phone: existing ? existing.customer_phone : '',
      shipping_address: existing ? existing.shipping_address : '',
      shipping_city: existing ? existing.shipping_city : '',
      shipping_state: existing ? existing.shipping_state : '',
      shipping_zip: existing ? existing.shipping_zip : '',
      shipping_country: existing ? existing.shipping_country : '',
      shipping_method: existing ? existing.shipping_method : '',
      shipping_cost: existing ? Number(existing.shipping_cost) || 0 : 0,
      subtotal: existing ? Number(existing.subtotal) || 0 : record.totalCents / 100,
      tax: existing ? Number(existing.tax) || 0 : 0,
      total: record.totalCents / 100,
      status: existing ? (paid && existing.status === 'pending' ? 'processing' : existing.status) : (paid ? 'processing' : 'pending'),
      payment_status: paid ? 'paid' : refunded ? 'refunded' : record.paymentStatus,
      payment_method: 'stripe',
      payment_account_id: existing && existing.payment_account_id ? existing.payment_account_id : (stripeAccount ? stripeAccount.id : null),
      transaction_id: existing && existing.transaction_id ? existing.transaction_id : record.transactionId,
      notes,
      created_at: existing ? existing.created_at : record.createdAt,
      migrated_from_stripe: 1,
      stripe_original_order_id: record.originalId,
      stripe_currency: record.currency,
      stripe_imported: 1,
      stripe_imported_at: new Date().toISOString(),
      stripe_charge_ids: JSON.stringify(record.chargeIds),
      stripe_payment_attempts: JSON.stringify(attempts),
      payment_attempts: Math.max(Number(existing && existing.payment_attempts) || 0, attempts.length),
      payment_failure_code: paid || refunded ? '' : record.failureCode,
      payment_failure_decline_code: paid || refunded ? '' : record.failureCode,
      payment_failure_message: paid || refunded ? '' : record.failureMessage,
      payment_failure_type: paid || refunded ? '' : 'stripe_export',
      payment_failure_at: paid || refunded ? null : (record.failureAt || null),
      payment_failure_source: paid || refunded ? '' : 'stripe-export'
    };

    if (existing) {
      db.update('orders', existing.id, data);
      updated += 1;
    } else {
      db.insert('orders', { id: record.localId, ...data });
      inserted += 1;
    }
  }

  const actualMaxId = db.raw.orders.reduce((max, order) => Math.max(max, Number(order.id) || 0), 0);
  db.raw.counters.orders = Math.max(Number(db.raw.counters.orders) || 0, actualMaxId);
  db.save();

  return res.json({
    success: true,
    inserted,
    updated,
    total_orders: db.count('orders'),
    imported_order_numbers: plan.map(record => record.orderNumber),
    backup_created: true
  });
});

function getFilteredAdminOrders({ status, paymentStatus, search, orderType, method }) {
  let orders = db.findAll('orders');
  // 全部订单都显示：未付款订单不再隐藏，避免订单"看起来丢失"
  if (method && method !== 'all') orders = orders.filter(o => o.payment_method === method);
  if (orderType && orderType !== 'all') orders = orders.filter(o => o.order_type === orderType);
  if (status && status !== 'all') orders = orders.filter(o => o.status === status);
  if (paymentStatus && paymentStatus !== 'all') orders = orders.filter(o => o.payment_status === paymentStatus);
  if (search) {
    const term = String(search).toLowerCase();
    orders = orders.filter(o =>
      (o.order_number && String(o.order_number).toLowerCase().includes(term)) ||
      (o.customer_email && String(o.customer_email).toLowerCase().includes(term)) ||
      (o.customer_name && String(o.customer_name).toLowerCase().includes(term))
    );
  }
  return orders.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
}

function getAdminOrdersRevision(orders) {
  const snapshot = orders.map(order => [
    order.id,
    order.order_number,
    order.total,
    order.status,
    order.payment_status,
    order.updated_at || order.created_at
  ]);
  return crypto.createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
}

router.get('/orders', requireAuth, (req, res) => {
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const perPage = 20;
  const status = String(req.query.status || 'all');
  const paymentStatus = String(req.query.payment_status || 'all');
  const search = String(req.query.search || '').trim();
  const orderType = String(req.query.order_type || 'all');
  const method = String(req.query.method || 'all');
  const allFilteredOrders = getFilteredAdminOrders({ status, paymentStatus, search, orderType, method });
  // Kkiapay 到账汇总（真实回调确认的订单）
  const kkOrders = db.findAll('orders').filter(o => o.payment_method === 'kkiapay');
  const kkPaid = kkOrders.filter(o => o.payment_status === 'paid');
  const kkPaidXof = kkPaid.reduce((s, o) => s + (Number(o.pay_amount_xof) || Math.round((Number(o.total) || 0) * 600)), 0);
  const pendingNoticeHtml =
    '<div style="background:#eef4ff;border:1px solid #c7d9f5;color:#274b8a;padding:10px 14px;border-radius:6px;margin-bottom:14px;font-size:13px;">' +
    'Kkiapay 到账：<strong>' + kkPaid.length + ' 笔</strong>，合计 <strong>' + kkPaidXof.toLocaleString() + ' XOF</strong>；' +
    'Kkiapay 订单总数 ' + kkOrders.length + ' 笔（含待到账）。' +
    '<a href="/admin/orders?method=kkiapay" style="color:#274b8a;margin-left:8px;">只看 Kkiapay 订单</a></div>';
  const total = allFilteredOrders.length;
  const totalPages = Math.ceil(total / perPage);
  const revision = getAdminOrdersRevision(allFilteredOrders);
  const offset = (page - 1) * perPage;
  const orders = allFilteredOrders.slice(offset, offset + perPage);

  // 汇总单独计算，不影响订单表格的逐笔详情。
  const allOrders = db.findAll('orders');
  const today = new Date().toISOString().slice(0, 10);
  const summary = {
    orderCount: allOrders.length,
    // 未完成付款订单：客户点开支付但未真正付款（payment_confirmed=0 且仍待付款）。
    // 这些订单保留在列表中（不删不隐藏），但需与真实订单区分统计。
    unpaidIncompleteCount: allOrders.filter(order =>
      Number(order.payment_confirmed) === 0 &&
      (order.payment_status === 'pending' || order.payment_status === 'unpaid')).length,
    rechargeCount: allOrders.filter(order => order.order_type === 'recharge').length,
    // 金额汇总只计有效订单，未完成付款（payment_confirmed=0 且仍待付款）不计入。
    totalAmount: allOrders.filter(order => !(
      Number(order.payment_confirmed) === 0 &&
      (order.payment_status === 'pending' || order.payment_status === 'unpaid')
    )).reduce((sum, order) => sum + (Number(order.total) || 0), 0),
    paidAmount: allOrders.filter(order => order.payment_status === 'paid')
      .reduce((sum, order) => sum + (Number(order.total) || 0), 0),
    todayAmount: allOrders.filter(order =>
      String(order.created_at || '').slice(0, 10) === today &&
      !(Number(order.payment_confirmed) === 0 && (order.payment_status === 'pending' || order.payment_status === 'unpaid'))
    ).reduce((sum, order) => sum + (Number(order.total) || 0), 0)
  };

  renderAdmin(res, 'orders.html', {
    orders, revision, currentPage: page, totalPages, status, search,
    paymentStatus, orderType, method, pendingNoticeHtml, summary,
    pageTitle: '充值订单', sessionUserId: req.session.userId
  });
});

// The orders page polls this lightweight, authenticated revision endpoint. A
// change to a matching order (new order or Stripe webhook state transition)
// causes the page to reload and show the current filtered rows automatically.
router.get('/orders/revision', requireAuth, (req, res) => {
  const status = String(req.query.status || 'all');
  const paymentStatus = String(req.query.payment_status || 'all');
  const search = String(req.query.search || '').trim();
  const orderType = String(req.query.order_type || 'all');
  const method = String(req.query.method || 'all');
  const orders = getFilteredAdminOrders({ status, paymentStatus, search, orderType, method });
  res.set('Cache-Control', 'no-store');
  return res.json({ revision: getAdminOrdersRevision(orders), count: orders.length });
});

// Order detail
router.get('/orders/:id', requireAuth, (req, res) => {
  const raw = String(req.params.id || '').trim();
  // 支持数字 id 或订单号（如 FB-... / RC-...）查询详情，便于后台核对支付渠道。
  const order = /^\d+$/.test(raw)
    ? db.findOne('orders', { id: parseInt(raw, 10) })
    : db.findOne('orders', { order_number: raw });
  if (!order) {
    return res.redirect('/admin/orders');
  }
  const orderItems = db.findAll('order_items', { where: { order_id: order.id } });
  const paymentAccount = order.payment_account_id ? db.findOne('payment_accounts', { id: order.payment_account_id }) : null;

  // Existing retry link, if one was already generated and is still valid.
  let paymentLink = '';
  if (order.payment_method === 'stripe' && ps.isPayable(order) && ps.isTokenValid(order)) {
    paymentLink = ps.getBaseUrl(req) + '/pay/' + order.payment_token;
  }

  renderAdmin(res, 'order-detail.html', {
    order, orderItems, paymentAccount, paymentLink,
    pageTitle: '订单 #' + order.order_number, sessionUserId: req.session.userId
  });
});

// 只读付款状态查询：供订单详情页实时轮询，支付平台回调到账后自动刷新。
router.get('/orders/:id/payment-status', requireAuth, (req, res) => {
  const order = db.findOne('orders', { id: parseInt(req.params.id, 10) });
  if (!order) return res.status(404).json({ success: false });
  res.set('Cache-Control', 'no-store');
  return res.json({
    success: true,
    payment_status: order.payment_status,
    kkiapay_transaction_id: order.kkiapay_transaction_id || '',
    paid_at: order.paid_at || ''
  });
});

// Update order status
router.post('/orders/:id/status', requireAuth, (req, res) => {
  const { status } = req.body;

  // 付款状态不允许后台手动修改：到账情况只由支付平台（Kkiapay）回调驱动、实时同步。
  // 即使绕过前端直接提交 payment_status 也被忽略，防止人工干预到账数据。
  const updateData = {};
  if (status) updateData.status = status;

  db.update('orders', parseInt(req.params.id), updateData);
  res.redirect('/admin/orders/' + req.params.id);
});

// ===== Failed payment handling =====

// Reconcile an order with Stripe. Fixes orders whose webhook never arrived and
// fills in the decline reason for failures that happened before it was recorded.
router.post('/orders/:id/payment/sync', requireAuth, async (req, res) => {
  const order = db.findOne('orders', { id: parseInt(req.params.id) });
  if (!order) return res.status(404).json({ success: false, error: 'Order not found.' });
  if (order.payment_method !== 'stripe' || !order.transaction_id) {
    return res.status(400).json({ success: false, error: 'This order has no Stripe payment to sync.' });
  }

  const account = getStripeAccount(order.payment_account_id, true) || getStripeAccount(order.payment_account_id, false);
  if (!account) return res.status(503).json({ success: false, error: 'Stripe account is unavailable.' });

  try {
    const stripeClient = stripe(account.config_data.secret_key);
    let intent;
    if (String(order.transaction_id).startsWith('ch_')) {
      const charge = await stripeClient.charges.retrieve(order.transaction_id);
      const intentId = typeof charge.payment_intent === 'string'
        ? charge.payment_intent
        : (charge.payment_intent && charge.payment_intent.id) || '';
      if (!intentId) return res.status(409).json({ success: false, error: 'Stripe charge has no linked PaymentIntent.' });
      intent = await stripeClient.paymentIntents.retrieve(intentId);
    } else {
      intent = await stripeClient.paymentIntents.retrieve(order.transaction_id);
    }
    let result = 'unchanged';

    if (intent.status === 'succeeded') {
      if (!ps.markOrderPaid(order, intent)) {
        return res.status(409).json({ success: false, error: 'Stripe reports success but the amount does not match this order.' });
      }
      result = 'paid';
    } else if (intent.status === 'processing' || intent.status === 'requires_action' || intent.status === 'requires_confirmation') {
      db.update('orders', order.id, { payment_status: 'pending' });
      result = 'pending';
    } else if (intent.status === 'canceled') {
      db.update('orders', order.id, { payment_status: 'cancelled' });
      result = 'cancelled';
    } else {
      ps.recordPaymentFailure(order.id, intent, 'admin-sync');
      result = 'failed';
    }

    const updated = db.findOne('orders', { id: order.id });
    return res.json({
      success: true,
      result,
      paymentStatus: updated.payment_status,
      failureCode: updated.payment_failure_code || '',
      declineCode: updated.payment_failure_decline_code || '',
      failureMessage: updated.payment_failure_message || ''
    });
  } catch (error) {
    console.error('Admin Stripe sync failed:', error.message);
    return res.status(502).json({ success: false, error: 'Could not reach Stripe. Check the payment in the Stripe Dashboard.' });
  }
});

// Generate (or refresh) a tokenized retry-payment link for this order.
router.post('/orders/:id/payment/link', requireAuth, (req, res) => {
  const order = db.findOne('orders', { id: parseInt(req.params.id) });
  if (!order) return res.status(404).json({ success: false, error: 'Order not found.' });
  if (!ps.isPayable(order)) {
    return res.status(409).json({ success: false, error: 'This order is already paid or cancelled.' });
  }

  const { token, expiresAt } = ps.ensurePaymentToken(order, true);
  return res.json({
    success: true,
    url: ps.getBaseUrl(req) + '/pay/' + token,
    expiresAt
  });
});

// Manually settle an order that was paid outside Stripe (bank transfer, Cash App
// on another device, etc.). A reference is mandatory so the record is auditable.
router.post('/orders/:id/payment/mark-paid', requireAuth, (req, res) => {
  const order = db.findOne('orders', { id: parseInt(req.params.id) });
  if (!order) return res.redirect('/admin/orders');

  // 到账状态只允许由支付平台回调/服务端复核写入，后台禁止任何手动标记。
  // 保留该路由仅为兼容旧链接，不再执行任何写入。
  return res.redirect('/admin/orders/' + order.id + '?notice=kkiapay_no_manual');

  const reference = String(req.body.reference || '').trim().slice(0, 160);
  const note = String(req.body.note || '').trim().slice(0, 500);
  if (!reference) {
    return res.redirect('/admin/orders/' + order.id + '?error=reference_required');
  }
  if (order.payment_status === 'paid') {
    return res.redirect('/admin/orders/' + order.id + '?notice=already_paid');
  }

  db.update('orders', order.id, {
    payment_status: 'paid',
    status: order.status === 'pending' ? 'processing' : order.status,
    manual_payment: 1,
    manual_payment_reference: reference,
    manual_payment_note: note,
    manual_payment_at: new Date().toISOString(),
    paid_at: new Date().toISOString(),
    payment_failure_code: '',
    payment_failure_decline_code: '',
    payment_failure_message: '',
    payment_failure_type: '',
    payment_failure_at: null,
    payment_failure_source: ''
  });

  // 游戏充值订单：后台确认到账后同步给玩家加元宝（幂等）。
  const { creditRechargeOrder } = require('../lib/recharge-credit');
  creditRechargeOrder(db.findOne('orders', { id: order.id }));

  return res.redirect('/admin/orders/' + order.id + '?notice=marked_paid');
});

// Cancel an unpaid order in one click.
router.post('/orders/:id/payment/cancel', requireAuth, (req, res) => {
  const order = db.findOne('orders', { id: parseInt(req.params.id) });
  if (!order) return res.redirect('/admin/orders');
  if (order.payment_status === 'paid') {
    return res.redirect('/admin/orders/' + order.id + '?error=already_paid');
  }
  db.update('orders', order.id, { status: 'cancelled', payment_status: 'cancelled' });
  return res.redirect('/admin/orders/' + order.id + '?notice=cancelled');
});

// ===== Payment Accounts Management (收款账户) =====
router.get('/payment-accounts', requireAuth, (req, res) => {
  // Self-heal before rendering: the environment-managed Live Stripe account must
  // always be present, active and default, even after an ephemeral disk reset.
  db.ensureLiveStripeDefaultAccount();
  let accounts = db.findAll('payment_accounts');
  accounts.sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0));
  
  accounts.forEach(a => {
    a.type = normalizePaymentAccountType(a.type);
    try { a.config_data = JSON.parse(a.config || '{}'); } catch { a.config_data = {}; }
    a.credentials_managed_by_env = a.type === 'stripe' && isLiveStripeConfiguredInEnvironment();
  });

  renderAdmin(res, 'payment-accounts.html', {
    accounts, pageTitle: '收款账户管理', sessionUserId: req.session.userId
  });
});

// Server-side connection check for the environment-managed Live Stripe account.
// Only non-sensitive status fields are returned; the secret key never leaves the server.
router.get('/payment-accounts/stripe-health', requireAuth, async (req, res) => {
  if (!isLiveStripeConfiguredInEnvironment()) {
    return res.json({ connected: false, error: '服务器未配置完整的 Stripe Live 环境变量，无法收款。' });
  }
  db.ensureLiveStripeDefaultAccount();
  const account = db.findOne('payment_accounts', { type: 'stripe', is_default: 1, status: 'active' });
  if (!account) {
    return res.json({ connected: false, error: '默认 Stripe 收款账户不可用。' });
  }
  try {
    const stripeClient = require('stripe')(process.env.STRIPE_SECRET_KEY);
    const info = await stripeClient.accounts.retrieveCurrent({}, { timeout: 10000 });
    return res.json({
      connected: true,
      mode: 'live',
      accountName: (info.business_profile && info.business_profile.name) ||
        (info.settings && info.settings.dashboard && info.settings.dashboard.display_name) ||
        info.display_name || '',
      chargesEnabled: Boolean(info.charges_enabled),
      payoutsEnabled: Boolean(info.payouts_enabled),
      country: info.country || '',
      defaultCurrency: String(info.default_currency || '').toUpperCase(),
      localAccountName: account.name
    });
  } catch (error) {
    console.error('Stripe connection health check failed:', error.type || error.code || error.message);
    return res.json({ connected: false, error: 'Stripe API 连接失败，请检查 Live 密钥是否有效或已被轮换。' });
  }
});

router.post('/payment-accounts/create', requireAuth, (req, res) => {
  const { name, type: typeInput, status, is_default, sort_order, client_id, client_secret, mode,
    publishable_key, secret_key, webhook_secret, merchant_id, api_key, other_config,
    bank_region, bank_account_holder, bank_account_number, bank_name, bank_branch,
    bank_swift_code, bank_iban, bank_currency,
    usdt_network, usdt_currency, usdt_wallet_address, usdt_merchant_id, usdt_api_key,
    wise_email, wise_account_id, wise_currency, wise_api_key, wise_link,
    payoneer_email, payoneer_customer_id, payoneer_currency, payoneer_account_type,
    cashapp_cashtag, cashapp_email, cashapp_currency, cashapp_link,
    cashapp_square_app_id, cashapp_square_access_token, cashapp_square_location_id, cashapp_square_environment,
    alipay_account, alipay_name, alipay_pid, alipay_app_id, alipay_private_key, alipay_type,
    wechat_account, wechat_name, wechat_mch_id, wechat_api_key, wechat_app_id, wechat_type,
    airwallex_client_id, airwallex_api_key, airwallex_webhook_secret, airwallex_currency,
    gpay_mode, gpay_currency, gpay_base_url, gpay_create_path, gpay_api_key,
    gpay_merchant_id, gpay_webhook_secret, gpay_signature_header, gpay_auth_header,
    gpay_auth_scheme, gpay_payment_link, gpay_return_path, gpay_cancel_path,
    zp_app_id, zp_key1, zp_key2, zp_endpoint, zp_callback_url, zp_return_url,
    zp_currency, zp_mode, zp_app_user,
    kk_sandbox, kk_currency, kk_public_key, kk_webhook_secret, kk_callback_path
  } = req.body;
  const type = normalizePaymentAccountType(typeInput);

  let config = {};
  if (type === 'paypal') {
    config = { client_id: client_id || '', client_secret: client_secret || '', mode: mode || 'sandbox' };
  } else if (type === 'stripe') {
    config = isLiveStripeConfiguredInEnvironment()
      ? { publishable_key: '', secret_key: '', webhook_secret: '' }
      : { publishable_key: publishable_key || '', secret_key: secret_key || '', webhook_secret: webhook_secret || '' };
  } else if (type === 'airwallex') {
    config = {
      client_id: airwallex_client_id || '',
      api_key: airwallex_api_key || '',
      webhook_secret: airwallex_webhook_secret || '',
      currency: airwallex_currency || 'USD'
    };
  } else if (type === 'bank') {
    config = {
      bank_region: bank_region || 'domestic',
      bank_account_holder: bank_account_holder || '',
      bank_account_number: bank_account_number || '',
      bank_name: bank_name || '',
      bank_branch: bank_branch || '',
      bank_swift_code: bank_swift_code || '',
      bank_iban: bank_iban || '',
      bank_currency: bank_currency || 'USD'
    };
  } else if (type === 'usdt') {
    config = {
      usdt_network: usdt_network || 'trc20',
      usdt_currency: usdt_currency || 'USDT',
      usdt_wallet_address: usdt_wallet_address || '',
      usdt_merchant_id: usdt_merchant_id || '',
      usdt_api_key: usdt_api_key || ''
    };
  } else if (type === 'wise') {
    config = {
      wise_email: wise_email || '',
      wise_account_id: wise_account_id || '',
      wise_currency: wise_currency || 'USD',
      wise_api_key: wise_api_key || '',
      wise_link: wise_link || ''
    };
  } else if (type === 'payoneer') {
    config = {
      payoneer_email: payoneer_email || '',
      payoneer_customer_id: payoneer_customer_id || '',
      payoneer_currency: payoneer_currency || 'USD',
      payoneer_account_type: payoneer_account_type || 'receiving'
    };
  } else if (type === 'cashapp') {
    config = {
      square_app_id: cashapp_square_app_id || '',
      square_access_token: cashapp_square_access_token || '',
      square_location_id: cashapp_square_location_id || '',
      square_environment: cashapp_square_environment || 'sandbox',
      cashapp_cashtag: cashapp_cashtag || '',
      cashapp_email: cashapp_email || '',
      cashapp_currency: cashapp_currency || 'USD',
      cashapp_link: cashapp_link || ''
    };
  } else if (type === 'alipay') {
    config = {
      alipay_account: alipay_account || '',
      alipay_name: alipay_name || '',
      alipay_pid: alipay_pid || '',
      alipay_app_id: alipay_app_id || '',
      alipay_private_key: alipay_private_key || '',
      alipay_type: alipay_type || 'personal'
    };
  } else if (type === 'wechat') {
    config = {
      wechat_account: wechat_account || '',
      wechat_name: wechat_name || '',
      wechat_mch_id: wechat_mch_id || '',
      wechat_api_key: wechat_api_key || '',
      wechat_app_id: wechat_app_id || '',
      wechat_type: wechat_type || 'personal'
    };
  } else if (type === 'goespays') {
    config = {
      mode: gpay_mode === 'api' ? 'api' : 'link',
      currency: String(gpay_currency || 'USD').toUpperCase(),
      base_url: gpay_base_url || '',
      create_path: gpay_create_path || '/v1/payments',
      api_key: gpay_api_key || '',
      merchant_id: gpay_merchant_id || '',
      webhook_secret: gpay_webhook_secret || '',
      signature_header: gpay_signature_header || 'x-goespay-signature',
      auth_header: gpay_auth_header || 'Authorization',
      auth_scheme: gpay_auth_scheme === undefined ? 'Bearer' : gpay_auth_scheme,
      payment_link: gpay_payment_link || '',
      return_path: gpay_return_path || '/payment/goespays/return',
      cancel_path: gpay_cancel_path || '/checkout'
    };
  } else if (type === 'zalopay') {
    config = {
      app_id: zp_app_id || '',
      key1: zp_key1 || '',
      key2: zp_key2 || '',
      endpoint: zp_endpoint || 'https://sbgateway.zalopay.vn/api/create',
      callback_url: zp_callback_url || 'https://word0001.com/payment/zalopay/callback',
      return_url: zp_return_url || 'https://word0001.com/payment/zalopay/return',
      currency: String(zp_currency || 'VND').toUpperCase(),
      mode: zp_mode === 'live' ? 'live' : 'sandbox',
      app_user: zp_app_user || 'word0001'
    };
  } else if (type === 'kkiapay') {
    config = {
      sandbox: kk_sandbox === 'sandbox',
      currency: String(kk_currency || 'XOF').toUpperCase(),
      public_key: kk_public_key || '',
      webhook_secret: kk_webhook_secret || '',
      callback_path: kk_callback_path || '/payment/kkiapay/webhook'
    };
  } else if (type === 'other') {
    config = { merchant_id: merchant_id || '', api_key: api_key || '', extra: other_config || '' };
  }

  if (is_default) {
    const all = db.findAll('payment_accounts');
    all.forEach(a => db.update('payment_accounts', a.id, { is_default: 0 }));
  }

  db.insert('payment_accounts', {
    name, type, status: status || 'active', config: JSON.stringify(config),
    is_default: is_default ? 1 : 0, sort_order: parseInt(sort_order) || 0
  });

  db.ensureLiveStripeDefaultAccount();
  res.redirect('/admin/payment-accounts');
});

router.post('/payment-accounts/:id/update', requireAuth, (req, res) => {
  const { name, type: typeInput, status, is_default, sort_order, client_id, client_secret, mode,
    publishable_key, secret_key, webhook_secret, merchant_id, api_key, other_config,
    bank_region, bank_account_holder, bank_account_number, bank_name, bank_branch,
    bank_swift_code, bank_iban, bank_currency,
    usdt_network, usdt_currency, usdt_wallet_address, usdt_merchant_id, usdt_api_key,
    wise_email, wise_account_id, wise_currency, wise_api_key, wise_link,
    payoneer_email, payoneer_customer_id, payoneer_currency, payoneer_account_type,
    cashapp_cashtag, cashapp_email, cashapp_currency, cashapp_link,
    cashapp_square_app_id, cashapp_square_access_token, cashapp_square_location_id, cashapp_square_environment,
    alipay_account, alipay_name, alipay_pid, alipay_app_id, alipay_private_key, alipay_type,
    wechat_account, wechat_name, wechat_mch_id, wechat_api_key, wechat_app_id, wechat_type,
    airwallex_client_id, airwallex_api_key, airwallex_webhook_secret, airwallex_currency,
    gpay_mode, gpay_currency, gpay_base_url, gpay_create_path, gpay_api_key,
    gpay_merchant_id, gpay_webhook_secret, gpay_signature_header, gpay_auth_header,
    gpay_auth_scheme, gpay_payment_link, gpay_return_path, gpay_cancel_path,
    zp_app_id, zp_key1, zp_key2, zp_endpoint, zp_callback_url, zp_return_url,
    zp_currency, zp_mode, zp_app_user,
    kk_sandbox, kk_currency, kk_public_key, kk_webhook_secret, kk_callback_path
  } = req.body;
  const type = normalizePaymentAccountType(typeInput);

  let config = {};
  if (type === 'paypal') {
    config = { client_id: client_id || '', client_secret: client_secret || '', mode: mode || 'sandbox' };
  } else if (type === 'stripe') {
    config = isLiveStripeConfiguredInEnvironment()
      ? { publishable_key: '', secret_key: '', webhook_secret: '' }
      : { publishable_key: publishable_key || '', secret_key: secret_key || '', webhook_secret: webhook_secret || '' };
  } else if (type === 'airwallex') {
    config = {
      client_id: airwallex_client_id || '',
      api_key: airwallex_api_key || '',
      webhook_secret: airwallex_webhook_secret || '',
      currency: airwallex_currency || 'USD'
    };
  } else if (type === 'bank') {
    config = {
      bank_region: bank_region || 'domestic',
      bank_account_holder: bank_account_holder || '',
      bank_account_number: bank_account_number || '',
      bank_name: bank_name || '',
      bank_branch: bank_branch || '',
      bank_swift_code: bank_swift_code || '',
      bank_iban: bank_iban || '',
      bank_currency: bank_currency || 'USD'
    };
  } else if (type === 'usdt') {
    config = {
      usdt_network: usdt_network || 'trc20',
      usdt_currency: usdt_currency || 'USDT',
      usdt_wallet_address: usdt_wallet_address || '',
      usdt_merchant_id: usdt_merchant_id || '',
      usdt_api_key: usdt_api_key || ''
    };
  } else if (type === 'wise') {
    config = {
      wise_email: wise_email || '',
      wise_account_id: wise_account_id || '',
      wise_currency: wise_currency || 'USD',
      wise_api_key: wise_api_key || '',
      wise_link: wise_link || ''
    };
  } else if (type === 'payoneer') {
    config = {
      payoneer_email: payoneer_email || '',
      payoneer_customer_id: payoneer_customer_id || '',
      payoneer_currency: payoneer_currency || 'USD',
      payoneer_account_type: payoneer_account_type || 'receiving'
    };
  } else if (type === 'cashapp') {
    config = {
      square_app_id: cashapp_square_app_id || '',
      square_access_token: cashapp_square_access_token || '',
      square_location_id: cashapp_square_location_id || '',
      square_environment: cashapp_square_environment || 'sandbox',
      cashapp_cashtag: cashapp_cashtag || '',
      cashapp_email: cashapp_email || '',
      cashapp_currency: cashapp_currency || 'USD',
      cashapp_link: cashapp_link || ''
    };
  } else if (type === 'alipay') {
    config = {
      alipay_account: alipay_account || '',
      alipay_name: alipay_name || '',
      alipay_pid: alipay_pid || '',
      alipay_app_id: alipay_app_id || '',
      alipay_private_key: alipay_private_key || '',
      alipay_type: alipay_type || 'personal'
    };
  } else if (type === 'wechat') {
    config = {
      wechat_account: wechat_account || '',
      wechat_name: wechat_name || '',
      wechat_mch_id: wechat_mch_id || '',
      wechat_api_key: wechat_api_key || '',
      wechat_app_id: wechat_app_id || '',
      wechat_type: wechat_type || 'personal'
    };
  } else if (type === 'goespays') {
    config = {
      mode: gpay_mode === 'api' ? 'api' : 'link',
      currency: String(gpay_currency || 'USD').toUpperCase(),
      base_url: gpay_base_url || '',
      create_path: gpay_create_path || '/v1/payments',
      api_key: gpay_api_key || '',
      merchant_id: gpay_merchant_id || '',
      webhook_secret: gpay_webhook_secret || '',
      signature_header: gpay_signature_header || 'x-goespay-signature',
      auth_header: gpay_auth_header || 'Authorization',
      auth_scheme: gpay_auth_scheme === undefined ? 'Bearer' : gpay_auth_scheme,
      payment_link: gpay_payment_link || '',
      return_path: gpay_return_path || '/payment/goespays/return',
      cancel_path: gpay_cancel_path || '/checkout'
    };
  } else if (type === 'zalopay') {
    config = {
      app_id: zp_app_id || '',
      key1: zp_key1 || '',
      key2: zp_key2 || '',
      endpoint: zp_endpoint || 'https://sbgateway.zalopay.vn/api/create',
      callback_url: zp_callback_url || 'https://word0001.com/payment/zalopay/callback',
      return_url: zp_return_url || 'https://word0001.com/payment/zalopay/return',
      currency: String(zp_currency || 'VND').toUpperCase(),
      mode: zp_mode === 'live' ? 'live' : 'sandbox',
      app_user: zp_app_user || 'word0001'
    };
  } else if (type === 'kkiapay') {
    config = {
      sandbox: kk_sandbox === 'sandbox',
      currency: String(kk_currency || 'XOF').toUpperCase(),
      public_key: kk_public_key || '',
      webhook_secret: kk_webhook_secret || '',
      callback_path: kk_callback_path || '/payment/kkiapay/webhook'
    };
  } else if (type === 'other') {
    config = { merchant_id: merchant_id || '', api_key: api_key || '', extra: other_config || '' };
  }

  if (is_default) {
    const all = db.findAll('payment_accounts');
    all.forEach(a => db.update('payment_accounts', a.id, { is_default: 0 }));
  }

  db.update('payment_accounts', parseInt(req.params.id), {
    name, type, status: status || 'active', config: JSON.stringify(config),
    is_default: is_default ? 1 : 0, sort_order: parseInt(sort_order) || 0
  });

  db.ensureLiveStripeDefaultAccount();
  res.redirect('/admin/payment-accounts');
});

router.post('/payment-accounts/:id/delete', requireAuth, (req, res) => {
  db.delete('payment_accounts', parseInt(req.params.id));
  db.ensureLiveStripeDefaultAccount();
  res.redirect('/admin/payment-accounts');
});

// ===== Withdrawal Accounts Management (提款账户) =====
router.get('/withdrawal-accounts', requireAuth, (req, res) => {
  let accounts = db.findAll('withdrawal_accounts');
  accounts.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  renderAdmin(res, 'withdrawal-accounts.html', { 
    accounts, pageTitle: '提款账户管理', sessionUserId: req.session.userId 
  });
});

router.post('/withdrawal-accounts/create', requireAuth, (req, res) => {
  const { name, type, account_holder, account_number, bank_name, bank_branch, swift_code, iban,
    paypal_email, wallet_address, currency, status, is_default, notes } = req.body;

  if (is_default) {
    const all = db.findAll('withdrawal_accounts');
    all.forEach(a => db.update('withdrawal_accounts', a.id, { is_default: 0 }));
  }

  db.insert('withdrawal_accounts', {
    name, type, account_holder: account_holder || '', account_number: account_number || '',
    bank_name: bank_name || '', bank_branch: bank_branch || '',
    swift_code: swift_code || '', iban: iban || '', paypal_email: paypal_email || '',
    wallet_address: wallet_address || '', currency: currency || 'USD',
    status: status || 'active', is_default: is_default ? 1 : 0, notes: notes || ''
  });

  res.redirect('/admin/withdrawal-accounts');
});

router.post('/withdrawal-accounts/:id/update', requireAuth, (req, res) => {
  const { name, type, account_holder, account_number, bank_name, bank_branch, swift_code, iban,
    paypal_email, wallet_address, currency, status, is_default, notes } = req.body;

  if (is_default) {
    const all = db.findAll('withdrawal_accounts');
    all.forEach(a => db.update('withdrawal_accounts', a.id, { is_default: 0 }));
  }

  db.update('withdrawal_accounts', parseInt(req.params.id), {
    name, type, account_holder: account_holder || '', account_number: account_number || '',
    bank_name: bank_name || '', bank_branch: bank_branch || '',
    swift_code: swift_code || '', iban: iban || '', paypal_email: paypal_email || '',
    wallet_address: wallet_address || '', currency: currency || 'USD',
    status: status || 'active', is_default: is_default ? 1 : 0, notes: notes || ''
  });

  res.redirect('/admin/withdrawal-accounts');
});

router.post('/withdrawal-accounts/:id/delete', requireAuth, (req, res) => {
  db.delete('withdrawal_accounts', parseInt(req.params.id));
  res.redirect('/admin/withdrawal-accounts');
});

// ===== Shipping / Logistics Management (物流管理) =====
router.get('/shipments', requireAuth, (req, res) => {
  const page = parseInt(req.query.page) || 1;
  const perPage = 20;
  const status = req.query.status;

  let shipments = db.findAll('shipments');
  
  if (status && status !== 'all') {
    shipments = shipments.filter(s => s.status === status);
  }

  // Add order info
  shipments.forEach(s => {
    const order = db.findOne('orders', { id: s.order_id });
    s.order_number = order ? order.order_number : '';
    s.customer_name = order ? order.customer_name : '';
    s.customer_email = order ? order.customer_email : '';
    s.order_total = order ? order.total : 0;
  });

  shipments.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  
  const total = shipments.length;
  const totalPages = Math.ceil(total / perPage);
  const offset = (page - 1) * perPage;
  shipments = shipments.slice(offset, offset + perPage);

  renderAdmin(res, 'shipments.html', { 
    shipments, currentPage: page, totalPages, status: status || 'all',
    pageTitle: '物流管理', sessionUserId: req.session.userId 
  });
});

// Shipment detail
router.get('/shipments/:id', requireAuth, (req, res) => {
  const shipment = db.findOne('shipments', { id: parseInt(req.params.id) });
  
  if (!shipment) {
    return res.redirect('/admin/shipments');
  }

  const order = db.findOne('orders', { id: shipment.order_id });
  shipment.order_number = order ? order.order_number : '';
  shipment.customer_name = order ? order.customer_name : '';
  shipment.customer_email = order ? order.customer_email : '';
  shipment.order_total = order ? order.total : 0;

  const orderItems = db.findAll('order_items', { where: { order_id: shipment.order_id } });
  const trackingHistory = db.findAll('shipment_tracking', { where: { shipment_id: shipment.id } });
  trackingHistory.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));

  renderAdmin(res, 'shipment-detail.html', { 
    shipment, orderItems, trackingHistory,
    pageTitle: '物流详情', sessionUserId: req.session.userId 
  });
});

// Update shipment
router.post('/shipments/:id/update', requireAuth, (req, res) => {
  const { tracking_number, carrier, shipping_method, status, estimated_delivery, notes } = req.body;

  const oldShipment = db.findOne('shipments', { id: parseInt(req.params.id) });
  
  const updateData = {
    tracking_number: tracking_number || '',
    carrier: carrier || '',
    shipping_method: shipping_method || '',
    status: status || 'pending',
    estimated_delivery: estimated_delivery || null,
    notes: notes || ''
  };

  if (status === 'shipped' && oldShipment.status !== 'shipped') {
    updateData.shipped_at = new Date().toISOString();
  }
  if (status === 'delivered' && oldShipment.status !== 'delivered') {
    updateData.delivered_at = new Date().toISOString();
  }

  db.update('shipments', parseInt(req.params.id), updateData);

  // Update order status
  if (shipment_status_matches(status, ['shipped', 'delivered'])) {
    db.update('orders', oldShipment.order_id, { status });
  }

  // Add tracking history if tracking number changed
  if (tracking_number && tracking_number !== oldShipment.tracking_number) {
    db.insert('shipment_tracking', {
      shipment_id: parseInt(req.params.id),
      status: status || 'updated',
      location: '',
      description: `Tracking number updated: ${tracking_number}`
    });
  }

  res.redirect('/admin/shipments/' + req.params.id);
});

// Add tracking event
router.post('/shipments/:id/tracking', requireAuth, (req, res) => {
  const { status, location, description } = req.body;
  
  db.insert('shipment_tracking', {
    shipment_id: parseInt(req.params.id),
    status: status || 'info',
    location: location || '',
    description: description || ''
  });

  res.redirect('/admin/shipments/' + req.params.id);
});

// ===== Settings =====
router.get('/settings', requireAuth, (req, res) => {
  renderAdmin(res, 'settings.html', { 
    pageTitle: 'Settings', sessionUserId: req.session.userId 
  });
});

router.post('/settings', requireAuth, (req, res) => {
  const allowedKeys = [
    'store_name', 'store_email', 'store_phone', 'store_address', 'store_currency',
    'store_currency_symbol', 'store_logo', 'store_favicon', 'store_description',
    'store_footer_text', 'social_facebook', 'social_twitter', 'social_instagram',
    'social_youtube', 'social_tiktok', 'homepage_title', 'homepage_banner',
    'free_shipping_threshold', 'flat_shipping_rate', 'tax_rate',
    'announcement_bar', 'announcement_enabled'
  ];

  for (const key of allowedKeys) {
    if (req.body[key] !== undefined) {
      db.setSetting(key, req.body[key]);
    }
  }

  renderAdmin(res, 'settings.html', { 
    pageTitle: 'Settings', sessionUserId: req.session.userId, saved: true 
  });
});

// ===== Change Password =====
router.get('/change-password', requireAuth, (req, res) => {
  renderAdmin(res, 'change-password.html', { 
    pageTitle: 'Change Password', sessionUserId: req.session.userId 
  });
});

router.post('/change-password', requireAuth, (req, res) => {
  const { current_password, new_password, confirm_password } = req.body;
  
  if (new_password !== confirm_password) {
    return renderAdmin(res, 'change-password.html', { 
      pageTitle: 'Change Password', sessionUserId: req.session.userId, error: 'New passwords do not match' 
    });
  }

  const user = db.findOne('users', { id: req.session.userId });
  if (!bcrypt.compareSync(current_password, user.password)) {
    return renderAdmin(res, 'change-password.html', { 
      pageTitle: 'Change Password', sessionUserId: req.session.userId, error: 'Current password is incorrect' 
    });
  }

  const hashedPassword = bcrypt.hashSync(new_password, 10);
  db.update('users', req.session.userId, { password: hashedPassword });

  renderAdmin(res, 'change-password.html', { 
    pageTitle: 'Change Password', sessionUserId: req.session.userId, success: true 
  });
});

// ===== 一次性恢复：补回被误覆盖的 11 笔订单（幂等、需确认串） =====
// 仅在订单号不存在时插入；已存在则跳过，绝不修改或删除现有订单。
const RECOVER_ORDERS = [
  { id: 3, order_number: 'FB-1797039983619-6D9104', amount: 5555, method: 'kkiapay', type: 'recharge', payment_status: 'pending', created_at: '2026-12-12T01:46:23.619Z' },
  { id: 4, order_number: 'FB-1797071653348-FBCC99', amount: 500, method: 'kkiapay', type: 'recharge', payment_status: 'pending', created_at: '2026-12-12T10:34:13.348Z' },
  { id: 5, order_number: 'FB-1797071735101-6F8712', amount: 6000, method: 'kkiapay', type: 'recharge', payment_status: 'pending', created_at: '2026-12-12T10:35:35.101Z' },
  { id: 6, order_number: 'FB-1797071762867-B0456D', amount: 6000, method: 'kkiapay', type: 'recharge', payment_status: 'pending', created_at: '2026-12-12T10:36:02.867Z' },
  { id: 7, order_number: 'FB-1797080017581-7B910E', amount: 20, method: 'kkiapay', type: 'recharge', payment_status: 'pending', created_at: '2026-12-12T12:53:37.581Z' },
  { id: 8, order_number: 'FB-1797080252674-C13516', amount: 5, method: 'kkiapay', type: 'recharge', payment_status: 'pending', created_at: '2026-12-12T12:57:32.674Z' },
  { id: 9, order_number: 'FB-1797080308897-8BFB91', amount: 5, method: 'kkiapay', type: 'recharge', payment_status: 'pending', created_at: '2026-12-12T12:58:28.897Z' },
  { id: 10, order_number: 'FB-1797081371997-46C799', amount: 5, method: 'kkiapay', type: 'recharge', payment_status: 'pending', created_at: '2026-12-12T13:16:11.997Z' },
  { id: 11, order_number: 'ORD-1797086625203-5E914BA9', amount: 500, method: 'goespays', type: 'normal', payment_status: 'cancelled', created_at: '2026-12-12T14:43:45.203Z' },
  { id: 12, order_number: 'FB-1797086983760-FFCF82', amount: 50, method: 'kkiapay', type: 'recharge', payment_status: 'pending', created_at: '2026-12-12T14:49:43.760Z' },
  { id: 13, order_number: 'ORD-1797167382066-EF20CDE6', amount: 33, method: 'goespays', type: 'normal', payment_status: 'pending', created_at: '2026-12-13T13:09:42.066Z' },
  { id: 12, order_number: 'ORD-1794403463636-ED78C8C0', amount: 188.88, method: 'stripe', type: 'normal', payment_status: 'cancelled', created_at: '2026-11-11T13:24:23.636Z' },
  { id: 13, order_number: 'FB-1796989999537-CD705C', amount: 100, method: 'kkiapay', type: 'recharge', payment_status: 'pending', created_at: '2026-12-11T11:53:19.537Z' }
];

router.post('/system/recover-overwritten-orders', requireAuth, (req, res) => {
  if (String((req.body && req.body.confirmation) || '') !== 'RECOVER_OVERWRITTEN_ORDERS_2026') {
    return res.status(400).json({ success: false, error: 'confirmation required' });
  }
  const inserted = [], skipped = [];
  for (const item of RECOVER_ORDERS) {
    if (db.findOne('orders', { order_number: item.order_number })) { skipped.push(item.order_number); continue; }
    const isRecharge = item.type === 'recharge';
    const row = {
      id: item.id,
      order_number: item.order_number,
      customer_id: null, customer_email: '', customer_name: '',
      subtotal: item.amount, tax: 0, total: item.amount,
      status: item.payment_status === 'cancelled' ? 'cancelled' : 'pending',
      payment_status: item.payment_status,
      payment_method: item.method,
      payment_account_id: item.method === 'kkiapay' ? 10 : (item.method === 'goespays' ? 7 : null),
      notes: '数据恢复重建：原订单于 2026-12-14 被误覆盖，依据后台记录补回核心字段。',
      created_at: item.created_at, updated_at: item.created_at,
      recovered: 1
    };
    if (isRecharge) {
      Object.assign(row, {
        order_type: 'recharge',
        recharge_package_id: 'football',
        recharge_package_name: '足球训练充值',
        recharge_coins: Math.round(item.amount * 10),
        recharge_pay_method: item.method,
        pay_amount_xof: Math.round(item.amount * 600),
        kkiapay_mode: 'live'
      });
    }
    // 直接写入 raw，保留原订单 id（db.insert 会自动分配并打乱编号）
    db.raw.orders.push(row);
    inserted.push(item.order_number);
  }
  const maxId = db.findAll('orders').reduce((m, o) => Math.max(m, Number(o.id) || 0), 0);
  db.raw.counters.orders = maxId;
  db.save();
  return res.json({ success: true, inserted, skipped, totalOrders: db.findAll('orders').length });
});

// ===== 诊断：列出持久盘上的数据备份文件（只读，不改动任何数据） =====
router.get('/system/data-backups', requireAuth, (req, res) => {
  const dataDir = db.dataDir;
  const files = fs.existsSync(dataDir) ? fs.readdirSync(dataDir).filter(f => f.endsWith('.json')) : [];
  const list = files.map(f => {
    const fp = path.join(dataDir, f);
    try {
      const stat = fs.statSync(fp);
      let orderCount = null, format = '';
      const raw = fs.readFileSync(fp, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed.database && Array.isArray(parsed.database.orders)) {
        orderCount = parsed.database.orders.length;
        format = 'full-backup';
      } else if (Array.isArray(parsed.orders)) {
        orderCount = parsed.orders.length;
        format = 'store';
      }
      return { name: f, size: stat.size, mtime: stat.mtime.toISOString(), orders: orderCount, format };
    } catch (e) {
      return { name: f, error: 'unreadable' };
    }
  });
  const heal = db.getSetting('self_heal_20261214_done') || null;
  const orders = db.findAll('orders').map(o => ({
    id: o.id, number: o.order_number, created: o.created_at,
    amount: o.total, status: o.payment_status, recovered: !!o.recovered
  }));
  // Kkiapay 回调诊断（只显示是否配置，不回显明文）
  let kkDiag = null;
  try {
    const kk = require('../lib/kkiapay');
    const cfg = kk.getConfig();
    kkDiag = {
      mode: cfg.mode,
      publicKeySet: !!cfg.publicKey,
      webhookSecretSet: !!cfg.webhookSecret,
      webhookSecretLen: cfg.webhookSecret ? String(cfg.webhookSecret).length : 0,
      canServerVerify: kk.canVerifyServerSide(cfg),
      accountId: cfg.account && cfg.account.id,
      accountStatus: cfg.account && cfg.account.status
    };
  } catch (e) { kkDiag = { error: e.message }; }
  res.json({ success: true, dir: dataDir, files: list, heal, orders, kkiapay: kkDiag });
});

// ===== 支付密钥配置（加密存储，前端不回显明文） =====
const secretStore = require('../lib/secret-store');

function paymentSecretsView() {
  const rows = [
    ['Kkiapay 私钥', secretStore.hasSecret('kkiapay_private_key', 'KKIAPAY_PRIVATE_KEY')],
    ['Kkiapay Secret Key', secretStore.hasSecret('kkiapay_secret_key', 'KKIAPAY_SECRET_KEY')],
    ['Stripe Publishable Key', secretStore.hasSecret('stripe_publishable_key', 'STRIPE_PUBLISHABLE_KEY')],
    ['Stripe Secret Key', secretStore.hasSecret('stripe_secret_key', 'STRIPE_SECRET_KEY')]
  ];
  return rows.map(function (r) {
    return r[0] + '：<span style="color:' + (r[1] ? '#1b6b3a' : '#b00') + ';">' + (r[1] ? '已配置' : '未配置') + '</span>';
  }).join('<br>');
}

router.get('/payment-secrets', requireAuth, (req, res) => {
  renderAdmin(res, 'payment-secrets.html', {
    pageTitle: '支付密钥配置', sessionUserId: req.session.userId,
    statusHtml: paymentSecretsView(), savedHtml: ''
  });
});

router.post('/payment-secrets', requireAuth, (req, res) => {
  // 空值=清除；非空=加密保存。明文只在本次请求内存中出现，不写日志。
  ['kkiapay_private_key', 'kkiapay_secret_key', 'stripe_publishable_key', 'stripe_secret_key'].forEach(function (name) {
    if (req.body[name] !== undefined) secretStore.saveSecret(name, String(req.body[name]).trim());
  });
  renderAdmin(res, 'payment-secrets.html', {
    pageTitle: '支付密钥配置', sessionUserId: req.session.userId,
    statusHtml: paymentSecretsView(),
    savedHtml: '<div style="background:#e8f7ee;border:1px solid #7cbf9a;color:#1b6b3a;padding:10px 14px;border-radius:6px;margin-bottom:14px;">已保存。密钥已加密存储，下次部署后生效。</div>'
  });
});

// Helper functions
function safeParseArr(str) {
  try { 
    const arr = JSON.parse(str); 
    return Array.isArray(arr) ? arr : []; 
  } catch { 
    return []; 
  }
}

function shipment_status_matches(status, list) {
  return list.includes(status);
}

module.exports = router;
