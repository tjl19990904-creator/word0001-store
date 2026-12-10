// ============================================================================
// 足球协会经营 · 充值 → 球员能力成长规则（服务端唯一权威）
//
// 成长曲线（按累计充值美元分段累进，边际递减，设 99 能力上限）：
//   $0    - $50    ：每 $1 = 全队每项属性 +0.12
//   $50   - $200   ：每 $1 = 全队每项属性 +0.06
//   $200  - $500   ：每 $1 = 全队每项属性 +0.03
//   $500  - $1000  ：每 $1 = 全队每项属性 +0.015
//   $1000 以上     ：每 $1 = 全队每项属性 +0.008（长尾，极缓逼近 99）
//
// 公式：totalGain(amount) = Σ 各区间金额 × 该区间系数
// 单属性最终值 = min(99, round(base + 位置加成 + totalGain(amount)))
// 说明：能力值由累计充值金额直接推导（无状态函数），因此充值到账后无需
// 迁移旧数据，重新计算即可；重复到账不会重复加成。
// ============================================================================

// 充值以美元计价展示，Kkiapay 以 XOF（西非法郎）收款。固定换算用于下单，
// 后台可按需调整；最小充值 $5 = 3000 XOF。
const USD_TO_XOF = 600;
function dollarsToXof(usd) { return Math.round((Number(usd) || 0) * USD_TO_XOF); }
function xofToDollars(xof) { return (Number(xof) || 0) / USD_TO_XOF; }

const ATTRS = ['shooting', 'passing', 'dribbling', 'defending', 'physical', 'speed'];

const TIERS = [
  { upto: 50, rate: 0.12 },
  { upto: 200, rate: 0.06 },
  { upto: 500, rate: 0.03 },
  { upto: 1000, rate: 0.015 },
  { upto: Infinity, rate: 0.008 }
];

// 累计充值美元 → 每项属性的加成点数（浮点，最终 round）
function growthPoints(totalDollars) {
  const amount = Math.max(0, Number(totalDollars) || 0);
  let points = 0;
  let lower = 0;
  for (const tier of TIERS) {
    if (amount <= lower) break;
    const upper = Math.min(amount, tier.upto);
    points += (upper - lower) * tier.rate;
    lower = tier.upto;
  }
  return points;
}

// 一套首发的模板：位置 + 基础属性（未满级时也能踢）
const SQUAD_TEMPLATE = [
  { no: 1, nameKey: 'gk',     pos: 'GK', base: { shooting: 12, passing: 35, dribbling: 15, defending: 55, physical: 45, speed: 30 } },
  { no: 2, nameKey: 'rb',     pos: 'DF', base: { shooting: 25, passing: 40, dribbling: 35, defending: 55, physical: 55, speed: 50 } },
  { no: 3, nameKey: 'cb',     pos: 'DF', base: { shooting: 20, passing: 35, dribbling: 25, defending: 62, physical: 62, speed: 40 } },
  { no: 4, nameKey: 'lb',     pos: 'DF', base: { shooting: 22, passing: 42, dribbling: 38, defending: 52, physical: 52, speed: 52 } },
  { no: 5, nameKey: 'dm',     pos: 'MF', base: { shooting: 32, passing: 52, dribbling: 45, defending: 50, physical: 55, speed: 48 } },
  { no: 6, nameKey: 'cm',     pos: 'MF', base: { shooting: 40, passing: 60, dribbling: 55, defending: 40, physical: 50, speed: 52 } },
  { no: 7, nameKey: 'am',     pos: 'MF', base: { shooting: 52, passing: 58, dribbling: 62, defending: 28, physical: 45, speed: 60 } },
  { no: 8, nameKey: 'rw',     pos: 'FW', base: { shooting: 60, passing: 45, dribbling: 65, defending: 20, physical: 48, speed: 68 } },
  { no: 9, nameKey: 'st',     pos: 'FW', base: { shooting: 68, passing: 42, dribbling: 60, defending: 18, physical: 58, speed: 62 } },
  { no: 10, nameKey: 'lw',    pos: 'FW', base: { shooting: 58, passing: 48, dribbling: 66, defending: 20, physical: 46, speed: 66 } },
  { no: 11, nameKey: 'sub',   pos: 'MF', base: { shooting: 45, passing: 50, dribbling: 50, defending: 35, physical: 48, speed: 55 } }
];

// 位置对属性的固定加成（叠加在基础值上，再叠加充值成长）
const POS_BONUS = {
  GK: { defending: 10, passing: 2 },
  DF: { defending: 8, physical: 5 },
  MF: { passing: 6, dribbling: 4 },
  FW: { shooting: 8, speed: 4 }
};

function buildSquad(totalDollars) {
  const gain = growthPoints(totalDollars);
  return SQUAD_TEMPLATE.map(t => {
    const attrs = {};
    ATTRS.forEach(a => {
      const posBonus = (POS_BONUS[t.pos] && POS_BONUS[t.pos][a]) || 0;
      attrs[a] = Math.min(99, Math.round(t.base[a] + posBonus + gain));
    });
    const overall = Math.round(ATTRS.reduce((s, a) => s + attrs[a], 0) / ATTRS.length);
    return { no: t.no, nameKey: t.nameKey, pos: t.pos, attrs, overall };
  });
}

function teamOverall(totalDollars) {
  const squad = buildSquad(totalDollars);
  return Math.round(squad.reduce((s, p) => s + p.overall, 0) / squad.length);
}

// 比赛模拟：实力 + 随机波动，返回进球数
function simulateMatch(ourOverall, opponentOverall) {
  const diff = (Number(ourOverall) || 40) - (Number(opponentOverall) || 40);
  const strength = Math.max(1, Math.min(99, 50 + diff * 0.9));
  const ourGoals = Math.max(0, Math.round((strength / 22) + (Math.random() * 2.2 - 0.7)));
  const oppGoals = Math.max(0, Math.round(((110 - strength) / 26) + (Math.random() * 2 - 0.8)));
  return { ourGoals, oppGoals, win: ourGoals > oppGoals, draw: ourGoals === oppGoals };
}

module.exports = {
  ATTRS, TIERS, growthPoints, buildSquad, teamOverall, simulateMatch,
  SQUAD_TEMPLATE, POS_BONUS, USD_TO_XOF, dollarsToXof, xofToDollars
};
