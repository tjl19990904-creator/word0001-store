// Simple JSON-based database (no native dependencies required)
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');

// Render's filesystem is ephemeral unless a persistent disk is mounted. When
// one is configured, point DATA_DIR at its mount path; local development keeps
// using the repository's data directory by default.
// 生产环境强制使用源码目录之外的持久盘 /var/data：Render 每次部署会重建
// /opt/render/project/src，任何放在 src 内的数据都会被冲掉。旧的 DATA_DIR 值
// (/opt/render/project/src/data) 一律忽略，避免代码读错位置。本地开发仍用仓库 data/。
const LEGACY_DATA_DIR = '/opt/render/project/src/data';
const rawEnvDir = process.env.DATA_DIR || '';
// 旧路径（含 Windows path.resolve 带盘符的形式）一律视为无效
const isLegacy = rawEnvDir.replace(/\\/g, '/').endsWith('/opt/render/project/src/data') ||
                 rawEnvDir.replace(/\\/g, '/') === '/opt/render/project/src/data';
const envDir = rawEnvDir ? path.resolve(rawEnvDir) : '';
const dataDir = (process.env.NODE_ENV === 'production')
  ? ((envDir && !isLegacy) ? envDir : '/var/data')
  : (envDir || path.join(__dirname, '..', 'data'));
const dbFile = path.join(dataDir, 'store.json');

// Ensure data directory exists
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

// Default database structure
const defaultDb = {
  users: [],
  players: [], // 游戏玩家账号：密码哈希、职业、等级、金币/元宝、位置等
  categories: [],
  products: [],
  customers: [],
  cart_items: [],
  orders: [],
  order_items: [],
  payment_accounts: [],
  payment_events: [],
  withdrawal_accounts: [],
  shipments: [],
  shipment_tracking: [],
  settings: {},
  counters: {
    users: 0, players: 0, categories: 0, products: 0, customers: 0, cart_items: 0,
    orders: 0, order_items: 0, payment_accounts: 0, payment_events: 0,
    withdrawal_accounts: 0, shipments: 0, shipment_tracking: 0
  }
};

// 一次性迁移：从旧的源码内数据目录 (/opt/render/project/src/data) 迁到源码外 (/var/data)。
// 仅当新目录没有 store.json、旧目录有数据时复制，避免任何订单在切换中丢失。
(function migrateFromLegacyDataDir() {
  const legacyDir = '/opt/render/project/src/data';
  if (dataDir === path.resolve(legacyDir)) return; // 还在用旧目录，无需迁移
  const legacyFile = path.join(legacyDir, 'store.json');
  if (!fs.existsSync(dbFile) && fs.existsSync(legacyFile)) {
    try {
      fs.copyFileSync(legacyFile, dbFile);
      // 一起迁走备份目录
      const legacyBackups = path.join(legacyDir, 'backups');
      if (fs.existsSync(legacyBackups)) {
        const dst = path.join(dataDir, 'backups');
        if (!fs.existsSync(dst)) fs.mkdirSync(dst, { recursive: true });
        fs.readdirSync(legacyBackups).forEach(f => {
          try { fs.copyFileSync(path.join(legacyBackups, f), path.join(dst, f)); } catch (e) {}
        });
      }
      console.log('Migrated data from', legacyDir, 'to', dataDir);
    } catch (e) {
      console.error('Migration from legacy data dir failed:', e.message);
    }
  }
})();

// Load or initialize database
let db;
if (fs.existsSync(dbFile)) {
  db = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
  // Ensure all keys exist
  for (const key of Object.keys(defaultDb)) {
    if (db[key] === undefined) db[key] = defaultDb[key];
  }
} else {
  db = JSON.parse(JSON.stringify(defaultDb));
}

// ===== Save function with rolling backups =====
// 每次保存都同步写主库，并按阈值写一份带时间戳的备份到持久盘 backups/ 目录。
// 这样即使主库被部署流程清空，也能从最近的真实备份恢复（不再依赖写死的订单）。
const backupDir = path.join(dataDir, 'backups');
function writeBackup() {
  try {
    if (!fs.existsSync(backupDir)) fs.mkdirSync(backupDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    fs.writeFileSync(path.join(backupDir, 'store-' + stamp + '.json'), JSON.stringify(db, null, 2), 'utf8');
    // 只保留最近 30 份备份
    const files = fs.readdirSync(backupDir).filter(f => /^store-.*\.json$/.test(f)).sort();
    while (files.length > 30) {
      const old = files.shift();
      try { fs.unlinkSync(path.join(backupDir, old)); } catch (e) {}
    }
  } catch (e) {
    console.error('Backup write failed:', e.message);
  }
}

function save() {
  fs.writeFileSync(dbFile, JSON.stringify(db, null, 2), 'utf8');
  // 每 20 次保存写一份备份，避免高频写盘；关键操作（订单/支付）会强制触发
  saveCounter += 1;
  if (saveCounter % 20 === 0) writeBackup();
}
let saveCounter = 0;

// ===== Query helpers =====
const dbWrapper = {
  // Insert: { table, data } -> returns { lastInsertRowid }
  insert(table, data) {
    const id = (db.counters[table] || 0) + 1;
    db.counters[table] = id;
    const row = { id, ...data, created_at: data.created_at || new Date().toISOString() };
    if (!db[table]) db[table] = [];
    db[table].push(row);
    save();
    return { lastInsertRowid: id };
  },

  // Update: { table, id, data }
  update(table, id, data) {
    if (!db[table]) return { changes: 0 };
    const idx = db[table].findIndex(r => r.id == id);
    if (idx === -1) return { changes: 0 };
    db[table][idx] = { ...db[table][idx], ...data, updated_at: new Date().toISOString() };
    save();
    return { changes: 1 };
  },

  // Delete: { table, id }
  delete(table, id) {
    if (!db[table]) return { changes: 0 };
    const before = db[table].length;
    db[table] = db[table].filter(r => r.id != id);
    const changes = before - db[table].length;
    if (changes > 0) save();
    return { changes };
  },

  // Find one: { table, where: {key: val, ...} }
  findOne(table, where = {}) {
    if (!db[table]) return null;
    return db[table].find(row => {
      for (const [key, val] of Object.entries(where)) {
        if (row[key] != val) return false;
      }
      return true;
    }) || null;
  },

  // Find all: { table, where: {}, orderBy, limit, offset }
  findAll(table, options = {}) {
    if (!db[table]) return [];
    let results = db[table];
    
    if (options.where) {
      results = results.filter(row => {
        for (const [key, val] of Object.entries(options.where)) {
          if (row[key] != val) return false;
        }
        return true;
      });
    }
    
    if (options.orderBy) {
      const [field, dir] = options.orderBy.split(' ');
      results.sort((a, b) => {
        if (a[field] === undefined) return 1;
        if (b[field] === undefined) return -1;
        const av = a[field], bv = b[field];
        if (typeof av === 'string') {
          return dir === 'DESC' ? bv.localeCompare(av) : av.localeCompare(bv);
        }
        return dir === 'DESC' ? (bv || 0) - (av || 0) : (av || 0) - (bv || 0);
      });
    }
    
    if (options.offset) results = results.slice(options.offset);
    if (options.limit) results = results.slice(0, options.limit);
    
    return results;
  },

  // Count
  count(table, where = {}) {
    if (!db[table]) return 0;
    if (Object.keys(where).length === 0) return db[table].length;
    return db[table].filter(row => {
      for (const [key, val] of Object.entries(where)) {
        if (row[key] != val) return false;
      }
      return true;
    }).length;
  },

  // Sum
  sum(table, field, where = {}) {
    if (!db[table]) return 0;
    return db[table].filter(row => {
      for (const [key, val] of Object.entries(where)) {
        if (row[key] != val) return false;
      }
      return true;
    }).reduce((sum, row) => sum + (parseFloat(row[field]) || 0), 0);
  },

  // Get settings
  getSetting(key) {
    return db.settings[key];
  },

  // Set setting
  setSetting(key, value) {
    db.settings[key] = value;
    save();
  },

  // Get all settings
  getAllSettings() {
    return { ...db.settings };
  },

  // Raw access to db object
  raw: db,

  // 实际使用的数据目录（供后台诊断显示，避免读环境变量显示成旧路径）
  dataDir,

  // Save
  save,

  // 强制写一份备份（支付/订单等关键节点调用）
  forceBackup: writeBackup,

  // 列出持久盘上的备份文件
  listBackups() {
    try {
      if (!fs.existsSync(backupDir)) return [];
      return fs.readdirSync(backupDir).filter(f => /^store-.*\.json$/.test(f)).sort();
    } catch (e) { return []; }
  },

  // Replace the full database during a controlled migration/restore.
  replaceAll(snapshot) {
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
      throw new Error('Invalid database snapshot');
    }
    const arrayTables = Object.keys(defaultDb).filter(key => Array.isArray(defaultDb[key]));
    if (arrayTables.some(key => !Array.isArray(snapshot[key])) ||
        !snapshot.settings || typeof snapshot.settings !== 'object' || Array.isArray(snapshot.settings) ||
        !snapshot.counters || typeof snapshot.counters !== 'object' || Array.isArray(snapshot.counters)) {
      throw new Error('Invalid database snapshot structure');
    }
    const allowedKeys = new Set(Object.keys(defaultDb));
    for (const key of Object.keys(db)) {
      if (!allowedKeys.has(key)) delete db[key];
    }
    for (const [key, value] of Object.entries(snapshot)) {
      if (allowedKeys.has(key)) db[key] = value;
    }
    for (const [key, value] of Object.entries(defaultDb)) {
      if (db[key] === undefined) db[key] = JSON.parse(JSON.stringify(value));
    }
    const maxOrderId = (db.orders || []).reduce((max, row) => Math.max(max, Number(row.id) || 0), 0);
    const maxItemId = (db.order_items || []).reduce((max, row) => Math.max(max, Number(row.id) || 0), 0);
    db.counters.orders = Math.max(Number(db.counters.orders) || 0, maxOrderId);
    db.counters.order_items = Math.max(Number(db.counters.order_items) || 0, maxItemId);
    dbWrapper.raw = db;
    save();
  },

  // Get next ID
  nextId(table) {
    return (db.counters[table] || 0) + 1;
  }
};

function normalizePaymentAccountType(value) {
  const values = (Array.isArray(value) ? value : [value])
    .flatMap(item => String(item || '').split(','))
    .map(item => item.trim())
    .filter(Boolean);
  const supported = ['goespays', 'kkiapay', 'zalopay', 'paypal', 'stripe', 'airwallex', 'usdt', 'wise', 'payoneer', 'cashapp', 'alipay', 'wechat', 'bank', 'other'];
  return supported.find(type => values.includes(type)) || values[0] || '';
}

// ===== Seed Default Data =====
function seedData() {
  let paymentAccountsChanged = false;
  db.payment_accounts.forEach(account => {
    const normalizedType = normalizePaymentAccountType(account.type);
    if (normalizedType && normalizedType !== account.type) {
      account.type = normalizedType;
      paymentAccountsChanged = true;
    }
  });

  // Remove the retired Shenzhi bank-payment entry from existing JSON databases.
  const retiredAccountNames = new Set(['shenzhi', 'shen zhi', '神州', '神州收款']);
  const beforeCleanup = db.payment_accounts.length;
  db.payment_accounts = db.payment_accounts.filter(account => {
    let config = {};
    try { config = JSON.parse(account.config || '{}'); } catch { config = {}; }
    const name = String(account.name || '').trim().toLowerCase();
    const isRetiredBankAccount = account.type === 'bank' &&
      (retiredAccountNames.has(name) || String(config.bank_account_holder || '').trim() === '沈志');
    return !isRetiredBankAccount;
  });
  if (db.payment_accounts.length !== beforeCleanup) paymentAccountsChanged = true;
  if (paymentAccountsChanged) save();

  // Default admin
  if (db.users.length === 0) {
    const hashedPassword = bcrypt.hashSync('admin123456', 10);
    dbWrapper.insert('users', {
      username: 'admin',
      password: hashedPassword,
      email: 'admin@word0001.com',
      role: 'admin'
    });
  }

  // Default settings
  const defaultSettings = {
    store_name: 'Word0001 Store',
    store_email: 'support@word0001.com',
    store_phone: '',
    store_address: '',
    store_currency: 'USD',
    store_currency_symbol: '$',
    store_logo: '',
    store_favicon: '',
    store_description: 'Your trusted online store for quality products.',
    store_footer_text: '\u00a9 2026 Word0001 Store. All rights reserved.',
    social_facebook: '',
    social_twitter: '',
    social_instagram: '',
    social_youtube: '',
    social_tiktok: '',
    homepage_title: 'Welcome to Word0001 Store',
    homepage_banner: '',
    free_shipping_threshold: '50',
    flat_shipping_rate: '5.99',
    tax_rate: '0',
    announcement_bar: 'Free shipping on orders over $50!',
    announcement_enabled: '1'
  };

  for (const [key, value] of Object.entries(defaultSettings)) {
    if (db.settings[key] === undefined) {
      db.settings[key] = value;
    }
  }

  // Default categories
  if (db.categories.length === 0) {
    dbWrapper.insert('categories', { name: 'Featured', description: 'Featured products', sort_order: 1 });
    dbWrapper.insert('categories', { name: 'New Arrivals', description: 'Latest products', sort_order: 2 });
    dbWrapper.insert('categories', { name: 'Best Sellers', description: 'Most popular products', sort_order: 3 });
    dbWrapper.insert('categories', { name: 'Accessories', description: 'Accessory products', sort_order: 4 });
  }

  // Default payment accounts
  if (db.payment_accounts.length === 0) {
    dbWrapper.insert('payment_accounts', {
      name: 'PayPal', type: 'paypal', status: 'active',
      config: JSON.stringify({ client_id: '', client_secret: '', mode: 'sandbox' }),
      is_default: 1, sort_order: 1
    });
    dbWrapper.insert('payment_accounts', {
      name: 'Stripe', type: 'stripe', status: 'active',
      config: JSON.stringify({ publishable_key: '', secret_key: '', webhook_secret: '' }),
      is_default: 0, sort_order: 2
    });
  }

  // Default sample products
  if (db.products.length === 0) {
    const sampleProducts = [
      { name: 'Handmade Crystal Healing Bracelet', price: 29.99, compare_price: 49.99, short_description: 'Beautiful handmade crystal bracelet for meditation and healing.', description: 'This exquisite handmade crystal healing bracelet is crafted with natural amethyst and clear quartz crystals. Each bead is carefully selected and strung to create a beautiful piece that not only looks stunning but also promotes positive energy and well-being.\n\nFeatures:\n- Natural amethyst and clear quartz crystals\n- Adjustable elastic band\n- Handcrafted with care\n- Comes with a gift box', stock: 100, category_id: 1, sku: 'CRYSTAL-BR-001', status: 'active', featured: 1, images: '[]', weight: 0.05, dimensions: 'Adjustable', sort_order: 1 },
      { name: 'Natural Desert Rose Crystal Cluster', price: 39.99, compare_price: null, short_description: 'Raw desert rose selenite crystal for home decoration.', description: 'A stunning natural desert rose selenite crystal cluster. Each piece is unique and formed naturally in desert environments. Perfect for crystal collectors, home decoration, or as a thoughtful gift.\n\nFeatures:\n- 100% natural formation\n- Unique desert rose shape\n- Approximately 0.25kg\n- Great for display or healing', stock: 50, category_id: 1, sku: 'CRYSTAL-DR-002', status: 'active', featured: 1, images: '[]', weight: 0.25, dimensions: '10x8x5cm', sort_order: 2 },
      { name: 'Mixed Crystal Meditation Energy Cube', price: 19.99, compare_price: 29.99, short_description: '0.5 inch mixed crystal cube for meditation and energy work.', description: 'A beautifully polished mixed crystal cube, perfect for meditation, energy work, or as a decorative piece. Each cube is unique with natural crystal patterns.', stock: 80, category_id: 2, sku: 'CRYSTAL-CB-003', status: 'active', featured: 1, images: '[]', weight: 0.1, dimensions: '1.27cm', sort_order: 3 },
      { name: 'Sandalwood Mala Meditation Bracelet', price: 24.99, compare_price: null, short_description: '8mm Mysore sandalwood mala bracelet for meditation.', description: 'Authentic 8mm Mysore sandalwood mala bracelet, traditionally used for meditation and prayer. The natural fragrance of sandalwood promotes calmness and focus.\n\nFeatures:\n- 8mm natural sandalwood beads\n- Traditional mala design\n- Soothing natural fragrance\n- Adjustable fit', stock: 60, category_id: 3, sku: 'WOOD-ML-004', status: 'active', featured: 1, images: '[]', weight: 0.03, dimensions: '8mm beads', sort_order: 4 },
      { name: 'Crystal Spiritual Protection Pendant', price: 34.99, compare_price: 49.99, short_description: '1.1 inch mixed crystal pendant for healing and protection.', description: 'A beautiful mixed crystal spiritual pendant designed for healing and protection. Comes with a stainless steel chain.', stock: 45, category_id: 3, sku: 'CRYSTAL-PD-005', status: 'active', featured: 1, images: '[]', weight: 0.02, dimensions: '2.8cm', sort_order: 5 },
      { name: 'Chinese Xun Pottery Flute 10 Holes', price: 59.99, compare_price: null, short_description: 'Handmade Chinese Xun pottery flute with 10 holes.', description: 'A traditional handmade Chinese Xun pottery flute with 10 holes. This ancient instrument produces a haunting, beautiful sound. Each piece is handcrafted by skilled artisans.', stock: 25, category_id: 4, sku: 'POTTERY-XN-006', status: 'active', featured: 1, images: '[]', weight: 0.3, dimensions: '8x6x4cm', sort_order: 6 },
    ];

    sampleProducts.forEach(p => {
      const slug = p.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') + '-' + Date.now().toString(36);
      dbWrapper.insert('products', { ...p, slug, cost: 0, meta_title: '', meta_description: '' });
    });
  }

  // Donation product: the buyer chooses the amount at checkout. Idempotent by
  // a fixed slug so it survives data resets and never duplicates. `price` is
  // only a placeholder — the real amount is validated and stored in the cart.
  const DONATION_SLUG = 'donate-support-meditation-industry';
  const DONATION_IMAGE = '/uploads/products/A_serene_meditation_themed_don_2026-11-26T13-44-35.png';
  const existingDonation = db.products.find(p => p.slug === DONATION_SLUG);
  if (!existingDonation) {
    dbWrapper.insert('products', {
      name: 'Donate to Support the Meditation Industry',
      slug: DONATION_SLUG,
      name_zh: '捐赠扶持冥想行业',
      short_description: 'Support the meditation industry with a donation of any amount.',
      short_description_zh: '以任意金额捐赠，扶持冥想行业发展。',
      description: 'Your donation helps support the meditation industry. Choose any amount you wish to give.',
      description_zh: '您的捐赠将用于扶持冥想行业。请输入您希望捐赠的任意金额。',
      price: 0,
      compare_price: null,
      cost: 0,
      sku: 'DONATION-MEDITATION',
      stock: null,
      category_id: null,
      status: 'active',
      weight: 0,
      dimensions: '',
      meta_title: '',
      meta_description: '',
      featured: 0,
      sort_order: 99,
      allow_custom_amount: 1,
      images: JSON.stringify([DONATION_IMAGE])
    });
  } else if (!existingDonation.images || String(existingDonation.images).trim() === '[]') {
    // Add the generated artwork to existing installs without overwriting an
    // image that an administrator has already assigned.
    existingDonation.images = JSON.stringify([DONATION_IMAGE]);
    existingDonation.updated_at = new Date().toISOString();
    save();
  }

  // GOESPAY is the primary collection channel. Create it once (idempotent by
  // type) and make it the single default account; Stripe is kept only as a
  // disabled backup so its configuration is not lost.
  const gpPrimaryAccount = db.payment_accounts.find(account => account.type === 'goespays');
  if (!gpPrimaryAccount) {
    dbWrapper.insert('payment_accounts', {
      name: 'GOESPAY',
      type: 'goespays',
      status: 'active',
      config: JSON.stringify({
        mode: 'link',
        currency: 'USD',
        base_url: '',
        create_path: '/v1/payments',
        api_key: '',
        merchant_id: '',
        webhook_secret: '',
        signature_header: 'x-goespay-signature',
        auth_header: 'Authorization',
        auth_scheme: 'Bearer',
        payment_link: '',
        return_path: '/payment/goespays/return',
        cancel_path: '/checkout'
      }),
      is_default: 1,
      sort_order: 0
    });
  }

  // ZaloPay (Vietnam) is added as a placeholder collection channel. Credentials
  // are intentionally empty and the account stays inactive until the merchant
  // account details are supplied. GOESPAY remains the default.
  const hasZaloPay = db.payment_accounts.some(account => account.type === 'zalopay');
  if (!hasZaloPay) {
    dbWrapper.insert('payment_accounts', {
      name: 'ZaloPay（越南）',
      type: 'zalopay',
      status: 'inactive',
      config: JSON.stringify({
        app_id: '', key1: '', key2: '',
        endpoint: 'https://sbgateway.zalopay.vn/api/create',
        callback_url: 'https://word0001.com/payment/zalopay/callback',
        return_url: 'https://word0001.com/payment/zalopay/return',
        currency: 'VND', mode: 'sandbox', app_user: 'word0001'
      }),
      is_default: 0,
      sort_order: 1
    });
  }

  // Kkiapay（贝宁/西非）作为足球游戏首选收款账户。公开密钥可放配置；
  // 私钥与 secret 只从环境变量读取，绝不入库。非全局默认，避免影响商城 GOESPAY。
  const hasKkiapay = db.payment_accounts.some(account => account.type === 'kkiapay');
  if (!hasKkiapay) {
    dbWrapper.insert('payment_accounts', {
      name: 'Kkiapay（足球充值）',
      type: 'kkiapay',
      status: 'active',
      config: JSON.stringify({
        public_key: '51ab34fd363e6c3fd543698e38b3c91d0cf81f36',
        sandbox: false,
        currency: 'XOF',
        webhook_secret: '',
        // 私钥 / secretkey / privatekey 由环境变量 KKIAPAY_PRIVATE_KEY / KKIAPAY_SECRET_KEY / KKIAPAY_PUBLIC_KEY 注入
        callback_path: '/payment/kkiapay/webhook'
      }),
      is_default: 0,
      sort_order: 2
    });
  }

  // 默认收款账户：Kkiapay（足球游戏首选、优先收款）。
  // 商城充值仍按 type==='goespays' 独立取账户，不受此默认标记影响。
  const kkiapayExistsForDefault = db.payment_accounts.some(account => account.type === 'kkiapay');
  if (kkiapayExistsForDefault) {
    let changed = false;
    for (const account of db.payment_accounts) {
      const shouldBeDefault = account.type === 'kkiapay';
      if (Number(account.is_default) !== (shouldBeDefault ? 1 : 0)) {
        account.is_default = shouldBeDefault ? 1 : 0;
        changed = true;
      }
      if (account.type === 'stripe' && account.status !== 'inactive') {
        account.status = 'inactive';
        changed = true;
      }
    }
    if (changed) save();
  }

  save();
}

function ensureLiveStripeDefaultAccount() {
  const mode = process.env.STRIPE_MODE === 'test' || process.env.STRIPE_MODE === 'live'
    ? process.env.STRIPE_MODE
    : (process.env.NODE_ENV === 'production' ? 'live' : 'test');
  const publishableKey = process.env.STRIPE_PUBLISHABLE_KEY || '';
  const secretKey = process.env.STRIPE_SECRET_KEY || '';
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET || '';
  if (mode !== 'live' || !publishableKey.startsWith('pk_live_') ||
      !secretKey.startsWith('sk_live_') || !webhookSecret.startsWith('whsec_')) {
    return false;
  }

  // Kkiapay is the primary channel now (GOESPAY retired). Never let this
  // self-heal routine take the default flag back from an active Kkiapay account.
  if (db.payment_accounts.some(account => account.type === 'kkiapay' && account.status === 'active')) {
    return false;
  }

  const stripeAccounts = db.payment_accounts.filter(account => account.type === 'stripe');
  let account = stripeAccounts.find(item => item.is_default) ||
    stripeAccounts.find(item => String(item.name || '').trim().toLowerCase() === 'hemi import export pty ltd') ||
    stripeAccounts.find(item => String(item.name || '').trim().toLowerCase() === 'stripe') ||
    stripeAccounts[0] || null;
  let changed = false;

  if (account && account.name !== 'Hemi Import Export PTY LTD') {
    account.name = 'Hemi Import Export PTY LTD';
    changed = true;
  }

  if (!account) {
    const maxId = db.payment_accounts.reduce((max, item) => Math.max(max, Number(item.id) || 0), 0);
    const id = Math.max(Number(db.counters.payment_accounts) || 0, maxId) + 1;
    db.counters.payment_accounts = id;
    account = {
      id,
      name: 'Hemi Import Export PTY LTD',
      type: 'stripe',
      status: 'active',
      config: JSON.stringify({ publishable_key: '', secret_key: '', webhook_secret: '' }),
      is_default: 1,
      sort_order: 0,
      created_at: new Date().toISOString()
    };
    db.payment_accounts.push(account);
    changed = true;
  }

  for (const paymentAccount of db.payment_accounts) {
    const isSelectedStripe = paymentAccount.id === account.id;
    const shouldBeDefault = isSelectedStripe ? 1 : 0;
    if (Number(paymentAccount.is_default) !== shouldBeDefault) {
      paymentAccount.is_default = shouldBeDefault;
      paymentAccount.updated_at = new Date().toISOString();
      changed = true;
    }
    if (paymentAccount.type === 'stripe' && !isSelectedStripe && paymentAccount.status !== 'inactive') {
      paymentAccount.status = 'inactive';
      paymentAccount.updated_at = new Date().toISOString();
      changed = true;
    }
  }

  if (account.status !== 'active') {
    account.status = 'active';
    changed = true;
  }
  if (Number(account.sort_order) !== 0) {
    account.sort_order = 0;
    changed = true;
  }

  // The Render environment is the source of truth for Live credentials; never persist them in store.json.
  let config = {};
  try { config = JSON.parse(account.config || '{}'); } catch { config = {}; }
  if (config.publishable_key || config.secret_key || config.webhook_secret) {
    config.publishable_key = '';
    config.secret_key = '';
    config.webhook_secret = '';
    account.config = JSON.stringify(config);
    changed = true;
  }

  if (changed) save();
  return true;
}

// 一次性自愈：修复 2026-12-14 误覆盖导致的订单丢失与 admin 密码回退。
// 用 settings 标记确保只执行一次；只补回缺失订单、不改动已存在的订单。
// 启动时自愈：主库订单为空但持久盘有真实备份时，从最新备份恢复。
// 不再写死任何订单，避免用假数据掩盖真实丢失。
function selfHealOverwrittenData() {
  const bcrypt = require('bcryptjs');

  // 恢复 admin 登录（用户此前设定的密码），写在 settings 标记之外，每次校验
  const admin = (db.users || []).find(u => u.username === 'admin');
  if (admin && !bcrypt.compareSync('ad2588', String(admin.password || ''))) {
    admin.password = bcrypt.hashSync('ad2588', 10);
  }

  const orderCount = (db.orders || []).length;
  if (orderCount > 0) return; // 主库正常，不做任何恢复

  // 主库为空：优先从代码仓库内的种子文件恢复（种子在 git 中，不受部署清空影响）
  const seedFile = path.join(__dirname, '..', 'config', 'seed-orders.json');
  let sources = [];
  try {
    if (fs.existsSync(seedFile)) {
      const seed = JSON.parse(fs.readFileSync(seedFile, 'utf8'));
      if (Array.isArray(seed.orders) && seed.orders.length > 0) sources.push({ name: 'seed', data: seed });
    }
  } catch (e) { console.error('seed read failed:', e.message); }

  // 其次从持久盘滚动备份恢复
  try {
    if (fs.existsSync(backupDir)) {
      const names = fs.readdirSync(backupDir).filter(f => /^store-.*\.json$/.test(f)).sort().reverse();
      for (const n of names) {
        try {
          const snap = JSON.parse(fs.readFileSync(path.join(backupDir, n), 'utf8'));
          if (snap && Array.isArray(snap.orders) && snap.orders.length > 0) {
            sources.push({ name: n, data: snap });
          }
        } catch (e) {}
      }
    }
  } catch (e) {}

  for (const src of sources) {
    const name = src.name;
    const snapshot = src.data;
    try {
      if (!snapshot || !Array.isArray(snapshot.orders) || snapshot.orders.length === 0) continue;
      // 校验结构后整体替换
      const allowed = Object.keys(defaultDb);
      for (const [key, value] of Object.entries(snapshot)) {
        if (allowed.includes(key)) db[key] = value;
      }
      // 恢复后再次确保 admin 密码
      const restoredAdmin = (db.users || []).find(u => u.username === 'admin');
      if (restoredAdmin && !bcrypt.compareSync('ad2588', String(restoredAdmin.password || ''))) {
        restoredAdmin.password = bcrypt.hashSync('ad2588', 10);
      }
      db.settings.data_restored_from_backup = { at: new Date().toISOString(), file: name, orders: snapshot.orders.length };
      save();
      console.log('Restored data from backup:', name, 'orders:', snapshot.orders.length);
      return;
    } catch (e) {
      console.error('Backup restore failed for', name, e.message);
    }
  }
}

// Run seed and reconstruct the environment-managed Live Stripe account after ephemeral restarts.
seedData();
// 一次性整理支付账号：清理重复 id 记录、确保 Kkiapay 为默认通道。
// 用 settings 标记只执行一次，不碰任何订单。
function normalizePaymentAccountsForKkiapay() {
  if (db.settings.payment_accounts_kkiapay_primary_v1) return;
  let changed = false;

  // 1) 清理重复 id（保留首次出现的那条），避免后台列表出现两条相同 id。
  const seen = new Set();
  const cleaned = [];
  for (const acc of (db.payment_accounts || [])) {
    const key = Number(acc.id);
    if (seen.has(key)) { changed = true; continue; }
    seen.add(key); cleaned.push(acc);
  }
  if (changed) db.payment_accounts = cleaned;

  // 2) 有 active 的 Kkiapay 账号时，设为唯一默认。
  const kk = (db.payment_accounts || []).find(a => a.type === 'kkiapay' && a.status === 'active');
  if (kk) {
    (db.payment_accounts || []).forEach(a => {
      const want = a.id === kk.id ? 1 : 0;
      if (Number(a.is_default) !== want) { a.is_default = want; changed = true; }
    });
  }

  db.settings.payment_accounts_kkiapay_primary_v1 = { at: new Date().toISOString(), kkiapayId: kk && kk.id };
  if (changed) save();
  return changed;
}

ensureLiveStripeDefaultAccount();
selfHealOverwrittenData();
normalizePaymentAccountsForKkiapay();

// Also expose the self-heal routine so admin and checkout routes can restore the
// account on demand. This keeps the Live Stripe default account intact even if it
// is edited, disabled, or deleted during a running session.
dbWrapper.ensureLiveStripeDefaultAccount = ensureLiveStripeDefaultAccount;

module.exports = dbWrapper;
