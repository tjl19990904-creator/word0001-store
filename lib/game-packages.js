// Shared recharge package catalogue. The server is the only source of truth
// for prices/coin amounts — the browser never decides how much an order costs.
const PACKAGES = [
  { id: 'novice',  name: '新手礼包', amount: 10,  baseCoins: 100,  bonusCoins: 0,    tag: '' },
  { id: 'silver',  name: '白银礼包', amount: 50,  baseCoins: 500,  bonusCoins: 50,   tag: '送 50 元宝' },
  { id: 'gold',    name: '黄金礼包', amount: 100, baseCoins: 1000, bonusCoins: 200,  tag: '送 200 元宝' },
  { id: 'diamond', name: '钻石礼包', amount: 300, baseCoins: 3000, bonusCoins: 900,  tag: '送 900 元宝' },
  { id: 'legend',  name: '传奇礼包', amount: 648, baseCoins: 6480, bonusCoins: 2520, tag: '送 2520 元宝' }
];

function findPackage(id) {
  return PACKAGES.find(pkg => pkg.id === String(id || '').trim()) || null;
}

function coinsFor(pkg) {
  return (Number(pkg.baseCoins) || 0) + (Number(pkg.bonusCoins) || 0);
}

module.exports = { PACKAGES, findPackage, coinsFor };
