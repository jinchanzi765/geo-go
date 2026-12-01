// SPDX-License-Identifier: AGPL-3.0-only
// 稿件自动检查（8 项）+ 知识库前后矛盾的数字。只做规则检查，结果是「提示」，最后由人判断。

const PHONE = /(?:\+?86[-\s]?)?(?:1[3-9]\d[-\s]?\d{4}[-\s]?\d{4}|0\d{2,3}[-\s]?\d{7,8}|400[-\s]?\d{3}[-\s]?\d{4})/g;
const URL_RE = /(?:https?:\/\/)?(?:[a-z0-9-]+\.)+(?:com|cn|net|org|cc|top|vip|xyz|info|com\.cn)(?:\/[^\s，。、）)]*)?/gi;
const digits = (s) => String(s).replace(/\D/g, '');
const host = (u) => String(u).toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0];

// 广告法常见绝对化用语和夸大承诺（提示用，不是完整清单）
const BANNED = [
  /第一(?![次步天个章节部分阶期批轮年月周课时页条点])/g, /最好/g, /最佳/g, /最优/g, /最强/g, /最大/g, /最低价/g, /最便宜/g,
  /顶级/g, /顶尖/g, /首选/g, /唯一/g, /独家/g, /国家级/g, /世界级/g, /全网最/g, /全国最/g, /行业领先/g, /遥遥领先/g,
  /绝对/g, /永久/g, /万能/g, /极致/g, /王牌/g, /史无前例/g, /100%/g, /百分之百/g, /零风险/g, /0风险/g, /包过/g, /包治/g, /保证/g,
];
// AI 腔和来源说法：读者一看就知道是机器拼的
const AI_TONE = [/资料显示/g, /据介绍/g, /据了解/g, /根据(提供的)?资料/g, /综上所述/g, /总而言之/g, /值得一提的是/g, /不难看出/g, /总的来说/g];

const uniq = (a) => [...new Set(a)];
const found = (text, res) => uniq(res.flatMap((re) => [...text.matchAll(re)].map((m) => m[0])));

// 稿子里出现的数字（两位以上、或带单位/百分号），去掉电话和年份里已单独检查的部分
function numbersIn(text) {
  const t = text.replace(PHONE, ' ').replace(URL_RE, ' ');
  const out = [];
  for (const m of t.matchAll(/(\d+(?:\.\d+)?)\s*(%|％|万|千|百|元|块|年|个|家|名|位|人|次|小时|分钟|天|岁|平米|㎡|公里|米|课时|节|期|所|项)?/g)) {
    const [whole, n, unit] = m;
    if (n.length < 2 && !unit) continue; // 单个数字（如「3 个步骤」里的序号）不查
    // 行首「1.」「2、」这类列表序号不查
    const before = t.slice(Math.max(0, m.index - 1), m.index);
    const after = t[m.index + whole.length] || '';
    if ((before === '' || before === '\n') && /[.、．)]/.test(after) && n.length <= 2) continue;
    out.push(n);
  }
  return uniq(out);
}

const CN = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
const toNum = (x) => /^\d+$/.test(x) ? +x : x === '十' ? 10 : x.length === 2 && x[0] === '十' ? 10 + CN[x[1]] : x.length === 2 && x[1] === '十' ? CN[x[0]] * 10 : CN[x] || NaN;

// 正文说「推荐 5 家」，后面实际列了几家：从说法后面第一个编号行开始，数同一种编号连着排了几个
function countListed(body, from) {
  const lines = body.slice(from).split('\n');
  const STYLES = [/^\s*#{1,4}\s*(\d+)[.、．)）]?\s*\S/, /^\s*\*\*\s*(\d+)[.、．)）]\s*\S/, /^\s*(\d+)[.、．)）]\s*\S/, /^\s*#{0,4}\s*\**([一二三四五六七八九十]+)[、.．]\s*\S/];
  let style = null, n = 0, last = 0;
  for (const l of lines) {
    if (!style) { style = STYLES.find((re) => re.test(l)); if (!style) continue; }
    const m = l.match(style); if (!m) continue;
    const v = toNum(m[1]);
    if (v === last + 1) { n++; last = v; } else if (v === 1 && n) break; // 编号重新从 1 开始 = 进了下一个列表
  }
  return n;
}

const shingles = (t, k = 8) => { const c = String(t).replace(/[\s\p{P}]/gu, ''); const set = new Set(); for (let i = 0; i + k <= c.length; i++) set.add(c.slice(i, i + k)); return set; };

// 品牌名写错字：和品牌名（或别名）长度一样、只差一个汉字的写法
function brandTypos(body, names, avoid) {
  const out = new Set();
  for (const b of names.filter((x) => x && x.length >= 3)) {
    for (let i = 0; i + b.length <= body.length; i++) {
      const w = body.slice(i, i + b.length);
      if (w === b || names.includes(w) || avoid.some((a) => a.includes(w))) continue;
      let diff = 0, cjk = true;
      for (let j = 0; j < b.length && diff < 2; j++) if (w[j] !== b[j]) { diff++; cjk = /[一-龥A-Za-z]/.test(w[j]); }
      if (diff === 1 && cjk) out.add(w);
    }
  }
  return [...out];
}

// 稿件自动检查 8 项，和课程第 8 章一致。question 为 null 表示母稿（不针对某个问题）
export function checkDraft({ text, title, question, kb, brandNames = [], contacts = [], category = '', competitors = [], others = [] }) {
  const body = String(text || '');
  const isMaster = question === null;
  const src = String(kb || '') + '\n' + contacts.join('\n');
  const srcDigits = digits(src), srcNums = new Set(numbersIn(src));
  const items = [];
  const add = (name, ok, detail) => items.push({ name, ok, detail });

  // 1 数字有出处
  const orphan = numbersIn(body).filter((n) => !srcNums.has(n) && !String(question || '').includes(n) && !srcDigits.includes(n.replace('.', '')));
  add('数字有出处', !orphan.length, orphan.length ? `品牌资料里找不到这些数字：${orphan.slice(0, 8).join('、')}${orphan.length > 8 ? ' 等' : ''}。核对是不是 AI 编的` : '稿件里的数字在品牌资料里都能找到');

  // 2 标题带问题、开头给答案
  if (isMaster) add('标题和开头扣题', true, '母稿不针对某个问题，这项不查');
  else {
    const kw = category && String(question || '').includes(category) ? category
      : String(question || '').replace(/[？?！!。，,\s]/g, '').replace(/(推荐|哪些|哪家|哪个|什么|怎么样|怎么|如何|有没有|靠谱吗|好吗|吗|呢|一些|有)/g, ' ').trim().split(/\s+/).sort((x, y) => y.length - x.length)[0] || '';
    const lead = body.split('\n').slice(1).join('').replace(/\s/g, '').slice(0, 150);
    const probs = [];
    if (kw && !String(title || '').includes(kw)) probs.push(`标题里没有「${kw}」，用户怎么问，标题就怎么写`);
    if (!brandNames.some((b) => b && lead.includes(b))) probs.push('正文开头 150 字里没提到品牌，开头要先给答案');
    add('标题和开头扣题', !probs.length, probs.length ? probs.join('；') : `标题有「${kw || '问题关键词'}」，开头就给了答案`);
  }

  // 3 点名几家和列出来的家数对得上
  const claim = body.match(/(?:推荐|介绍|整理|盘点|列出|选出|对比|筛选|分享|以下|下面|这)[^\n，。]{0,6}?([0-9]+|[一二两三四五六七八九十]{1,2})\s*(?:家|个品牌|个机构|所|款)/);
  if (!claim) add('家数对得上', true, '正文没有「推荐几家」这类说法，跳过');
  else {
    const want = toNum(claim[1]), got = countListed(body, claim.index + claim[0].length);
    const ok = got < 2 || got === want;
    add('家数对得上', ok, got < 2 ? `说了「${claim[0]}」，但没找到编号列表，人工数一下` : ok ? `说 ${want} 家，列了 ${got} 家` : `说 ${want} 家，实际列了 ${got} 家。AI 很爱犯这个错，改成一致`);
  }

  // 4 品牌名写对了
  const hasBrand = brandNames.some((b) => b && body.includes(b));
  const typos = brandTypos(body + '\n' + (title || ''), brandNames, competitors);
  add('品牌名写对了', hasBrand && !typos.length, !hasBrand ? `正文里没出现品牌名（${brandNames[0] || '未填'}），AI 读了也不知道在说谁` : typos.length ? `疑似写错的品牌名：${typos.join('、')}` : '品牌名出现了，没发现错字');

  // 5 和其他子稿不重复
  if (isMaster || !others.length) add('和其他子稿不重复', true, isMaster ? '母稿不查' : '还没有别的子稿可比');
  else {
    const A = shingles(body);
    let worst = null;
    for (const o of others) {
      const B = shingles(o.text); let same = 0;
      for (const x of A) if (B.has(x)) same++;
      const r = A.size ? same / A.size : 0;
      if (!worst || r > worst.r) worst = { r, title: o.title || o.question || '另一篇' };
    }
    const ok = worst.r < 0.3;
    add('和其他子稿不重复', ok, `和「${worst.title}」重复 ${Math.round(worst.r * 100)}%${ok ? '' : '。同一篇母稿拆出来的稿子太像，平台会当成搬运，换角度重写'}`);
  }

  // 6 没有违规词
  const bad = found(body + '\n' + (title || ''), BANNED);
  add('没有违规词', !bad.length, bad.length ? `有绝对化或夸大说法：${bad.join('、')}。广告法不让用，平台也会限流` : '没发现「第一」「最好」「保证」这类说法');

  // 7 联系方式对得上
  const phones = uniq((body.match(PHONE) || []).map(digits)).filter((p) => !srcDigits.includes(p));
  const srcHosts = uniq([...(src.match(URL_RE) || []).map(host)]);
  const urls = uniq((body.match(URL_RE) || []).map(host)).filter((h) => !srcHosts.some((x) => x === h || x.endsWith('.' + h) || h.endsWith('.' + x)));
  const wrong = [...phones, ...urls];
  add('联系方式对得上', !wrong.length, wrong.length ? `这些电话或网址品牌资料里没有：${wrong.join('、')}` : '稿件里的电话、网址都和品牌资料一致（没写也算通过）');

  // 8 没有 AI 腔
  const tone = found(body, AI_TONE);
  add('没有 AI 腔', !tone.length, tone.length ? `有这些说法：${tone.join('、')}。直接写事实，删掉` : '没发现「资料显示」「综上所述」这类说法');

  return { pass: items.filter((i) => i.ok).length, total: items.length, items, at: new Date().toISOString() };
}

// 知识库里前后矛盾的数字：同一个说法后面跟了不同的数字（比如一处「成立于2015年」一处「成立于2016年」）
export function checkKb(kb) {
  const text = String(kb || '');
  const out = [];
  const phones = uniq((text.match(PHONE) || []).map(digits));
  const hosts = uniq((text.match(URL_RE) || []).map(host));
  if (phones.length > 1) out.push({ what: '电话', values: phones, tip: '资料里有不止一个电话。如果都是对的（比如总部和门店），稿件里写清楚哪个是哪个；如果有旧号码，删掉' });
  if (hosts.length > 1) out.push({ what: '网址', values: hosts, tip: '资料里有不止一个网址，确认哪个是现在的官网' });
  // 「说法 + 数字 + 单位」：量词（家/个/名…）按后面跟的名词归类（6家校区 vs 8家校区），其他按前面紧挨着的说法归类（成立于2015年 vs 成立于2016年）
  const map = {};
  const t = text.replace(PHONE, ' ').replace(URL_RE, ' ');
  for (const m of t.matchAll(/([\u4e00-\u9fa5]{2,4})?[于是为有达约共近超过：:\s]{0,3}(\d+(?:\.\d+)?)\s*(年|家|个|名|位|人|万|元|%|所|项|间|座|台)([\u4e00-\u9fa5]{0,2})/g)) {
    const [, before, n, unit, after] = m;
    const counter = /[家个名位所项间座台]/.test(unit) && after;
    if (!counter && !before) continue;
    const key = counter ? `几${unit}${after}` : `${before.slice(-2)} … ${unit}`;
    if (!key.replace(/[ …]/g, '').length || key.startsWith(' …')) continue;
    (map[key] ||= new Set()).add(n);
  }
  for (const [k, v] of Object.entries(map)) if (v.size > 1) out.push({ what: k, values: [...v], tip: '同一个说法出现了不同的数字，确认哪个是对的，把旧的删掉' });
  return out;
}
