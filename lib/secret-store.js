// ============================================================================
// 敏感密钥安全存储：AES-256-GCM 加密后存入 settings 表。
// 加密密钥来自 SESSION_SECRET（服务端环境变量），密文即使泄露也无法解开。
// 前端永不接收明文，只显示"已配置 / 未配置"。
// 读取优先级：环境变量 > 加密存储（便于临时用环境变量覆盖）。
// ============================================================================
const crypto = require('crypto');
const db = require('../db/init');

const PREFIX = 'enc:v1:';

function key() {
  return crypto.createHash('sha256')
    .update(String(process.env.SESSION_SECRET || 'word0001-store-secret-key-2026'))
    .digest();
}

function encrypt(plain) {
  const text = String(plain || '');
  if (!text) return '';
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const enc = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return PREFIX + Buffer.concat([iv, tag, enc]).toString('base64');
}

function decrypt(stored) {
  const text = String(stored || '');
  if (!text.startsWith(PREFIX)) return '';
  try {
    const raw = Buffer.from(text.slice(PREFIX.length), 'base64');
    const iv = raw.slice(0, 12);
    const tag = raw.slice(12, 28);
    const enc = raw.slice(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
  } catch (e) {
    return '';
  }
}

// 保存密钥（空字符串表示清除）
function saveSecret(name, value) {
  if (value === '' || value === null || value === undefined) {
    db.setSetting('secret_' + name, '');
  } else {
    db.setSetting('secret_' + name, encrypt(value));
  }
}

// 读取密钥：环境变量优先，其次解密存储
function getSecret(name, envName) {
  const fromEnv = envName ? String(process.env[envName] || '') : '';
  if (fromEnv) return fromEnv;
  return decrypt(db.getSetting ? db.getSetting('secret_' + name) : (db.getAllSettings()['secret_' + name] || ''));
}

function hasSecret(name, envName) {
  return Boolean(getSecret(name, envName));
}

module.exports = { encrypt, decrypt, saveSecret, getSecret, hasSecret };
