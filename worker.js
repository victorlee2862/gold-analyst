// 金价研判台 · 后台 (Cloudflare Worker, 单文件)
// 负责：抓行情(免费Yahoo)/宏观(FRED可选)/新闻(Google News) → 算技术指标 → 调用 AI(免费Gemini) → 返回 JSON。密钥只存在 Cloudflare 里。
// 路由：GET / (自检)  GET /api/market  POST /api/analyze   —— 除自检外都需要 x-access-token

// ===================== 技术指标 =====================
// 纯函数技术指标，无外部依赖
const last = (a) => a[a.length - 1];
const r2 = (x) => (x == null || Number.isNaN(x) ? null : Math.round(x * 100) / 100);

function ema(vals, p) {
  const k = 2 / (p + 1);
  const out = [];
  let prev;
  for (let i = 0; i < vals.length; i++) {
    if (i < p - 1) { out.push(null); continue; }
    if (i === p - 1) prev = vals.slice(0, p).reduce((a, b) => a + b, 0) / p;
    else prev = vals[i] * k + prev * (1 - k);
    out.push(prev);
  }
  return out;
}

function rsi(closes, p = 14) {
  const out = Array(closes.length).fill(null);
  if (closes.length <= p) return out;
  let g = 0, l = 0;
  for (let i = 1; i <= p; i++) {
    const d = closes[i] - closes[i - 1];
    if (d >= 0) g += d; else l -= d;
  }
  g /= p; l /= p;
  out[p] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  for (let i = p + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    g = (g * (p - 1) + Math.max(d, 0)) / p;
    l = (l * (p - 1) + Math.max(-d, 0)) / p;
    out[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  }
  return out;
}

function macd(closes) {
  const e12 = ema(closes, 12), e26 = ema(closes, 26);
  const line = closes.map((_, i) => (e12[i] != null && e26[i] != null ? e12[i] - e26[i] : null));
  const first = line.findIndex((v) => v != null);
  const signal = Array(closes.length).fill(null);
  if (first >= 0) ema(line.slice(first), 9).forEach((v, i) => (signal[first + i] = v));
  const hist = line.map((v, i) => (v != null && signal[i] != null ? v - signal[i] : null));
  return { line, signal, hist };
}

function bollinger(closes, p = 20, k = 2) {
  const upper = [], mid = [], lower = [];
  for (let i = 0; i < closes.length; i++) {
    if (i < p - 1) { upper.push(null); mid.push(null); lower.push(null); continue; }
    const w = closes.slice(i - p + 1, i + 1);
    const m = w.reduce((a, b) => a + b, 0) / p;
    const sd = Math.sqrt(w.reduce((a, b) => a + (b - m) ** 2, 0) / p);
    mid.push(m); upper.push(m + k * sd); lower.push(m - k * sd);
  }
  return { upper, mid, lower };
}

function atr(candles, p = 14) {
  const tr = candles.map((c, i) =>
    i === 0 ? c.h - c.l : Math.max(c.h - c.l, Math.abs(c.h - candles[i - 1].c), Math.abs(c.l - candles[i - 1].c))
  );
  const out = Array(candles.length).fill(null);
  if (candles.length < p) return out;
  let a = tr.slice(0, p).reduce((x, y) => x + y, 0) / p;
  out[p - 1] = a;
  for (let i = p; i < candles.length; i++) {
    a = (a * (p - 1) + tr[i]) / p;
    out[i] = a;
  }
  return out;
}

function pivotPoints(candles, w = 4) {
  const pts = [];
  for (let i = w; i < candles.length - w; i++) {
    const win = candles.slice(i - w, i + w + 1);
    if (candles[i].h === Math.max(...win.map((c) => c.h))) pts.push(candles[i].h);
    if (candles[i].l === Math.min(...win.map((c) => c.l))) pts.push(candles[i].l);
  }
  return pts;
}

function cluster(points, tol) {
  const sorted = [...points].sort((a, b) => a - b);
  const groups = [];
  for (const p of sorted) {
    const g = last(groups);
    if (g && Math.abs(p - g.sum / g.n) <= tol) { g.sum += p; g.n += 1; }
    else groups.push({ sum: p, n: 1 });
  }
  return groups.map((g) => ({ price: r2(g.sum / g.n), touches: g.n }));
}

// 用日线摆动高低点聚类得到支撑/阻力
function supportResistance(daily, price) {
  const recent = daily.slice(-150);
  const a = last(atr(daily)) || price * 0.01;
  const pts = pivotPoints(recent, 4);
  const r20 = recent.slice(-20);
  pts.push(Math.max(...r20.map((c) => c.h)), Math.min(...r20.map((c) => c.l)));
  const levels = cluster(pts, a * 0.6);
  const support = levels.filter((l) => l.price < price - a * 0.1).sort((x, y) => y.price - x.price).slice(0, 3);
  const resistance = levels.filter((l) => l.price > price + a * 0.1).sort((x, y) => x.price - y.price).slice(0, 3);
  return { support, resistance };
}

// 最新一根的指标快照
function summarize(candles) {
  const closes = candles.map((c) => c.c);
  const m = macd(closes);
  const b = bollinger(closes);
  const e20 = ema(closes, 20), e50 = ema(closes, 50), e200 = ema(closes, 200);
  const rs = rsi(closes);
  const at = atr(candles);
  const i = closes.length - 1;
  const width = b.upper[i] - b.lower[i];
  return {
    close: r2(closes[i]),
    ema20: r2(e20[i]), ema50: r2(e50[i]), ema200: r2(e200[i]),
    rsi: r2(rs[i]),
    macd: r2(m.line[i]), macdSignal: r2(m.signal[i]), macdHist: r2(m.hist[i]),
    bbUpper: r2(b.upper[i]), bbMid: r2(b.mid[i]), bbLower: r2(b.lower[i]),
    bbPercentB: width ? r2((closes[i] - b.lower[i]) / width) : null,
    atr: r2(at[i]),
  };
}

// 画图用：最近 n 根 + EMA20/50
function chartSeries(candles, n = 120) {
  const closes = candles.map((c) => c.c);
  const e20 = ema(closes, 20), e50 = ema(closes, 50);
  return candles.slice(-n).map((c, k) => {
    const i = candles.length - n + k;
    return { t: c.t, o: r2(c.o), h: r2(c.h), l: r2(c.l), c: r2(c.c), e20: r2(e20[i]), e50: r2(e50[i]) };
  });
}

// ===================== 数据获取 =====================
const TIMEOUT = 12000;
const round2 = (x) => Math.round(x * 100) / 100;

async function fetchTwelve(env, interval, size) {
  const url = `https://api.twelvedata.com/time_series?symbol=XAU/USD&interval=${interval}&outputsize=${size}&timezone=UTC&apikey=${env.TWELVEDATA_API_KEY}`;
  const j = await (await fetch(url, { signal: AbortSignal.timeout(TIMEOUT) })).json();
  if (j.status === 'error' || !Array.isArray(j.values)) throw new Error(`Twelve Data: ${j.message || '返回异常'}`);
  return j.values
    .map((v) => ({
      t: new Date(v.datetime.length > 10 ? v.datetime.replace(' ', 'T') + 'Z' : v.datetime + 'T00:00:00Z').getTime(),
      o: +v.open, h: +v.high, l: +v.low, c: +v.close,
    }))
    .sort((a, b) => a.t - b.t);
}

// 免费行情：Yahoo Finance 公开接口（非官方，可能偶尔失效或延迟）。先试现货 XAUUSD=X，不行再用期货 GC=F
async function fetchYahoo(interval, range, warnings) {
  const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
  let lastErr;
  for (const sym of ['XAUUSD=X', 'GC=F']) {
    for (const host of ['query1', 'query2']) {
      try {
        const url = `https://${host}.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=${interval}&range=${range}&includePrePost=false`;
        const r = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT), headers: { 'user-agent': UA, accept: 'application/json' } });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const j = await r.json();
        const res = j.chart?.result?.[0];
        if (!res?.timestamp) throw new Error(j.chart?.error?.description || '无数据');
        const q = res.indicators.quote[0], out = [];
        res.timestamp.forEach((t, i) => {
          const v = [q.open[i], q.high[i], q.low[i], q.close[i]];
          if (v.some((x) => x == null)) return;
          out.push({ t: t * 1000, o: v[0], h: v[1], l: v[2], c: v[3] });
        });
        if (out.length < 60) throw new Error('K线数量太少');
        if (sym === 'GC=F') warnings.push('现货行情暂时取不到，当前使用的是黄金期货(GC=F)价格，通常和现货相差数十美元');
        return out;
      } catch (e) { lastErr = e; }
    }
  }
  throw new Error('免费行情源(Yahoo Finance)获取失败：' + (lastErr?.message || '未知原因') + '。可稍后再试。');
}

async function fetchCandles(env, interval, size, warnings) {
  if (env.TWELVEDATA_API_KEY) {
    try { return await fetchTwelve(env, interval, size); } catch (e) { warnings.push('Twelve Data 失败，已改用免费行情源：' + e.message); }
  }
  return interval === '1h' ? (await fetchYahoo('1h', '1mo', warnings)).slice(-size) : (await fetchYahoo('1d', '2y', warnings)).slice(-size);
}

const FRED_SERIES = [
  { id: 'DFII10', name: '美国10年期实际利率(TIPS)', unit: '%' },
  { id: 'DGS10', name: '美国10年期国债收益率', unit: '%' },
  { id: 'DGS2', name: '美国2年期国债收益率', unit: '%' },
  { id: 'T10YIE', name: '10年期通胀预期(盈亏平衡)', unit: '%' },
  { id: 'DTWEXBGS', name: '广义美元指数(贸易加权)', unit: '' },
  { id: 'VIXCLS', name: 'VIX 恐慌指数', unit: '' },
];

async function fetchFred(env, s) {
  const url = `https://api.stlouisfed.org/fred/series/observations?series_id=${s.id}&api_key=${env.FRED_API_KEY}&file_type=json&sort_order=desc&limit=12`;
  const j = await (await fetch(url, { signal: AbortSignal.timeout(TIMEOUT) })).json();
  const obs = (j.observations || []).filter((o) => o.value !== '.');
  if (!obs.length) throw new Error(`FRED ${s.id} 无数据`);
  const latest = +obs[0].value, prev = obs[Math.min(5, obs.length - 1)];
  return { id: s.id, name: s.name, unit: s.unit, value: round2(latest), date: obs[0].date, change5: round2(latest - +prev.value) };
}

async function fetchMacro(env, warnings) {
  if (!env.FRED_API_KEY) { warnings.push('未配置 FRED_API_KEY：缺少美元/实际利率等宏观读数'); return []; }
  const rs = await Promise.allSettled(FRED_SERIES.map((s) => fetchFred(env, s)));
  const ok = rs.filter((r) => r.status === 'fulfilled').map((r) => r.value);
  if (ok.length < FRED_SERIES.length) warnings.push(`宏观数据部分获取失败（${ok.length}/${FRED_SERIES.length}）`);
  return ok;
}

const NEWS_QUERIES = [
  'gold price', 'Federal Reserve interest rate', 'US dollar Treasury yields',
  'central bank gold buying', 'geopolitical tensions safe haven', 'US inflation jobs data',
];
const decodeXml = (s) => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, '&').trim();
const tag = (block, name) => { const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`)); return m ? decodeXml(m[1]) : ''; };

function parseRss(xml) {
  const out = [];
  for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const b = m[1];
    out.push({
      title: tag(b, 'title').replace(/\s+-\s+[^-]+$/, ''),
      link: tag(b, 'link'), source: tag(b, 'source'), t: new Date(tag(b, 'pubDate')).getTime(),
    });
  }
  return out;
}

async function fetchNewsQuery(q) {
  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(q + ' when:2d')}&hl=en-US&gl=US&ceid=US:en`;
  const xml = await (await fetch(url, { signal: AbortSignal.timeout(TIMEOUT), headers: { 'user-agent': 'Mozilla/5.0 gold-analyst' } })).text();
  return parseRss(xml).slice(0, 12).map((n) => ({ ...n, topic: q }));
}

async function fetchNews(warnings) {
  const rs = await Promise.allSettled(NEWS_QUERIES.map(fetchNewsQuery));
  const all = rs.filter((r) => r.status === 'fulfilled').flatMap((r) => r.value);
  if (!all.length) warnings.push('新闻获取失败：本次分析没有新闻输入');
  const seen = new Set(), cutoff = Date.now() - 48 * 3600 * 1000;
  return all
    .filter((n) => n.title && n.t > cutoff)
    .filter((n) => { const k = n.title.toLowerCase().slice(0, 60); if (seen.has(k)) return false; seen.add(k); return true; })
    .sort((a, b) => b.t - a.t).slice(0, 30);
}

function assemble({ h1, d1, macro, news, warnings }) {
  const price = h1[h1.length - 1].c;
  const prevClose = d1.length > 1 ? d1[d1.length - 2].c : d1[0].c;
  return {
    fetchedAt: Date.now(), mock: false, symbol: 'XAU/USD',
    market: {
      price: round2(price), prevClose: round2(prevClose),
      change: round2(price - prevClose), changePct: round2(((price - prevClose) / prevClose) * 100),
      lastCandleTime: h1[h1.length - 1].t,
      h1: { series: chartSeries(h1, 120), ind: summarize(h1) },
      d1: { series: chartSeries(d1, 120), ind: summarize(d1) },
      levels: supportResistance(d1, price),
    },
    macro, news, warnings: [...new Set(warnings)],
    _raw: { h1: h1.slice(-48), d1: d1.slice(-30) },
  };
}

async function buildSnapshot(env) {
  const warnings = [];
  const [h1, d1, macro, news] = await Promise.all([
    fetchCandles(env, '1h', 300, warnings), fetchCandles(env, '1day', 260, warnings), fetchMacro(env, warnings), fetchNews(warnings),
  ]);
  return assemble({ h1, d1, macro, news, warnings });
}

// ===================== Claude 分析 =====================
const SYSTEM = `你是一名资深黄金（XAU/USD）市场分析师，为用户的个人研究工具撰写"情景分析报告"。

硬性规则：
1. 只能使用用户消息里提供的数据（K线、指标、宏观读数、新闻）。不得编造任何价格、数据、新闻或事件；缺失的信息写进 data_gaps，不要猜。
2. 你输出的是"多空倾向与情景概率"，不是交易指令。不要使用"立即买入/卖出""稳赚""必涨"之类措辞。bias 只能是 偏多、偏空、观望 之一。
3. 要诚实：公开信息已被市场大部分消化。若技术面与基本面互相矛盾，或证据薄弱，应给出"观望"或低置信度，并说明原因。不要为了显得有结论而硬给方向。
4. 价位必须来自提供的数据（支撑/阻力、均线、布林带、近期高低点）或在其基础上用 ATR 做的合理推算，并说明依据。
5. 新闻引用用提供的编号 index；只挑真正影响黄金定价的（美联储/利率、美元、美债收益率、通胀与就业数据、央行购金、地缘风险、ETF 资金流等），忽略噪音。
6. 全部用简体中文。用普通投资者听得懂的大白话，少用术语；不得不用时，在括号里用一句话解释（例如“RSI（衡量最近涨得太快还是跌得太多的指标）”）。情景名要通俗，如“冲高回落”“跌破后反弹”。

只输出一个 JSON 对象，不要 Markdown 代码块，不要任何额外文字。结构如下：
{
  "bias": "偏多" | "偏空" | "观望",
  "score": 整数 -100..100（负=偏空，正=偏多，0=中性）,
  "confidence": "低" | "中" | "高",
  "headline": "一句话结论（30字内）",
  "summary": "150-250字综述：先说结论，再说最关键的两三个依据，并点出最大的不确定性",
  "timeframes": { "short": "未来1-3天的看法", "medium": "未来1-4周的看法" },
  "scenarios": [ { "name": "情景名", "direction": "涨" | "震荡" | "跌", "probability": 整数, "trigger": "触发条件", "target": "目标区间（含价位）", "invalidation": "失效条件（含价位）" } ],   // 3个情景，概率之和=100
  "key_levels": { "support": [数字,...最多3个], "resistance": [数字,...最多3个] },
  "drivers": [ { "factor": "因素", "direction": "利多" | "利空" | "中性", "detail": "依据（引用具体数据）" } ],   // 4-6条
  "news_highlights": [ { "index": 新闻编号, "takeaway": "对金价的含义" } ],   // 最多5条
  "risks": ["可能让以上判断失效的事件或数据，最多4条"],
  "data_gaps": ["本次分析缺失或不可靠的信息"]
}`;

const f = (c) => `${new Date(c.t).toISOString().slice(5, 16).replace('T', ' ')} ${c.o.toFixed(1)}/${c.h.toFixed(1)}/${c.l.toFixed(1)}/${c.c.toFixed(1)}`;

function buildUserMessage(s) {
  const m = s.market;
  const news = s.news.map((n, i) => `[${i}] ${new Date(n.t).toISOString().slice(5, 16).replace('T', ' ')}Z | ${n.source} | ${n.title}`).join('\n') || '（无）';
  const macro = s.macro.map((x) => `${x.name}: ${x.value}${x.unit}（${x.date}，近一周变化 ${x.change5 >= 0 ? '+' : ''}${x.change5}）`).join('\n') || '（无）';
  return `当前时间(UTC): ${new Date(s.fetchedAt).toISOString()}
品种: XAU/USD
最新价: ${m.price}（相对前一日收盘 ${m.change >= 0 ? '+' : ''}${m.change}，${m.changePct}%）

【技术指标·1小时】${JSON.stringify(m.h1.ind)}
【技术指标·日线】${JSON.stringify(m.d1.ind)}
（RSI=14；MACD=12/26/9；布林=20,2；bbPercentB 为价格在布林带中的位置，0=下轨，1=上轨；ATR=14）

【日线级别支撑】${JSON.stringify(m.levels.support)}
【日线级别阻力】${JSON.stringify(m.levels.resistance)}

【宏观读数(FRED)】
${macro}

【最近48小时新闻标题(编号, UTC时间, 来源, 标题)】
${news}

【近30根日线 时间 开/高/低/收】
${s._raw.d1.map(f).join('\n')}

【近48根1小时线 时间 开/高/低/收】
${s._raw.h1.map(f).join('\n')}

请按系统要求输出 JSON 报告。`;
}

function parseJson(text) {
  const a = text.indexOf('{'), b = text.lastIndexOf('}');
  if (a < 0 || b < 0) throw new Error('模型没有返回 JSON');
  return JSON.parse(text.slice(a, b + 1));
}

function normalize(a, s) {
  const score = Math.max(-100, Math.min(100, Math.round(Number(a.score) || 0)));
  const sc = (a.scenarios || []).slice(0, 4).map((x) => ({ ...x, probability: Math.max(0, Math.round(Number(x.probability) || 0)) }));
  const sum = sc.reduce((t, x) => t + x.probability, 0);
  if (sc.length && sum > 0 && sum !== 100) {
    sc.forEach((x) => (x.probability = Math.round((x.probability * 100) / sum)));
    const diff = 100 - sc.reduce((t, x) => t + x.probability, 0);
    sc[0].probability += diff;
  }
  const bias = ['偏多', '偏空', '观望'].includes(a.bias) ? a.bias : '观望';
  const hl = (a.news_highlights || [])
    .filter((x) => Number.isInteger(x.index) && s.news[x.index])
    .slice(0, 5)
    .map((x) => ({ ...s.news[x.index], takeaway: x.takeaway }));
  return {
    bias, score,
    confidence: a.confidence || '低',
    headline: a.headline || '', summary: a.summary || '',
    timeframes: a.timeframes || {},
    scenarios: sc,
    key_levels: a.key_levels || { support: [], resistance: [] },
    drivers: (a.drivers || []).slice(0, 6),
    news_highlights: hl,
    risks: (a.risks || []).slice(0, 4),
    data_gaps: [...(a.data_gaps || []), ...s.warnings],
  };
}

async function callClaude(env, s) {
  const model = env.CLAUDE_MODEL || 'claude-sonnet-5-5';
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model, max_tokens: 3000, system: SYSTEM, messages: [{ role: 'user', content: buildUserMessage(s) }] }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error(`Claude API：${j.error?.message || r.status}`);
  return { text: (j.content || []).filter((b) => b.type === 'text').map((b) => b.text).join(''), model };
}

// 免费方案：Google Gemini API（有免费额度，型号与额度以 Google AI Studio 为准）
async function callGemini(env, s) {
  const models = [...new Set([env.GEMINI_MODEL || 'gemini-flash-latest', 'gemini-flash-lite-latest'])];
  let lastErr;
  for (const model of models) {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST',
      signal: AbortSignal.timeout(90000),
      headers: { 'content-type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM }] },
        contents: [{ role: 'user', parts: [{ text: buildUserMessage(s) }] }],
        generationConfig: { responseMimeType: 'application/json', temperature: 0.3, maxOutputTokens: 8192 },
      }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      lastErr = new Error(`Gemini(${model})：${j.error?.message || r.status}`);
      if ([403, 404, 429].includes(r.status)) continue; // 额度用完/型号不可用：换备用型号
      throw lastErr;
    }
    const text = (j.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
    if (!text) { lastErr = new Error(`Gemini(${model})：没有返回内容（${j.candidates?.[0]?.finishReason || j.promptFeedback?.blockReason || '原因未知'}）`); continue; }
    return { text, model };
  }
  throw lastErr;
}

async function analyze(env, s) {
  let out;
  if (env.GEMINI_API_KEY) out = await callGemini(env, s);
  else if (env.ANTHROPIC_API_KEY) out = await callClaude(env, s);
  else throw new Error('后台没有设置 GEMINI_API_KEY（免费）。请按说明在 Cloudflare 里添加。');
  const a = normalize(parseJson(out.text), s);
  a._model = out.model;
  return a;
}

// ===================== 路由 =====================
// Worker 实例会被复用一段时间，这里的内存缓存是“尽力而为”，用来省额度
let snapCache = { at: 0, promise: null };
let anaCache = { key: 0, at: 0, promise: null };

const publicSnap = (s) => { const { _raw, ...rest } = s; return rest; };

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const cors = {
      'access-control-allow-origin': env.ALLOW_ORIGIN || '*',
      'access-control-allow-headers': 'content-type,x-access-token',
      'access-control-allow-methods': 'GET,POST,OPTIONS',
      vary: 'origin',
    };
    const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...cors, 'content-type': 'application/json; charset=utf-8' } });
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (url.pathname === '/') return new Response('gold-analyst worker ok', { headers: { ...cors, 'content-type': 'text/plain; charset=utf-8' } });

    if (!env.ACCESS_TOKEN) return json({ error: '后台没有设置 ACCESS_TOKEN，为防止别人消耗你的额度，已拒绝服务' }, 500);
    if (req.headers.get('x-access-token') !== env.ACCESS_TOKEN) return json({ error: '需要访问口令' }, 401);

    const snapTtl = (+env.SNAPSHOT_CACHE_SECONDS || 45) * 1000;
    const anaTtl = (+env.ANALYSIS_CACHE_SECONDS || 60) * 1000;
    const getSnap = () => {
      if (snapCache.promise && Date.now() - snapCache.at < snapTtl) return snapCache.promise;
      const p = buildSnapshot(env);
      snapCache = { at: Date.now(), promise: p };
      p.catch(() => { snapCache = { at: 0, promise: null }; });
      return p;
    };

    try {
      if (url.pathname === '/api/market' && req.method === 'GET') {
        const { market, fetchedAt, mock, symbol, warnings } = publicSnap(await getSnap());
        return json({ fetchedAt, mock, symbol, warnings, market });
      }
      if (url.pathname === '/api/analyze' && req.method === 'POST') {
        const s = await getSnap();
        if (!(anaCache.promise && anaCache.key === s.fetchedAt && Date.now() - anaCache.at < anaTtl)) {
          const p = analyze(env, s);
          anaCache = { key: s.fetchedAt, at: Date.now(), promise: p };
          p.catch(() => { anaCache = { key: 0, at: 0, promise: null }; });
        }
        const analysis = await anaCache.promise;
        return json({ ...publicSnap(s), analysis, model: analysis._model || '' });
      }
      return json({ error: 'not found' }, 404);
    } catch (e) {
      return json({ error: e.message }, 502);
    }
  },
};
