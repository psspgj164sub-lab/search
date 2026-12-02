/**
 * 자료탐색 중계 서버 (Cloudflare Worker)
 *
 * 브라우저가 직접 부를 수 없는(CORS 미지원·API 키 필요) 자료원을 대신 호출한다.
 *   GET /health                 상태 확인
 *   GET /news?q=검색어           Google 뉴스 RSS (XML 그대로 전달)
 *   GET /kosis?q=검색어          KOSIS 통계표 통합검색 (환경변수 KOSIS_API_KEY 필요)
 *   GET /datasets?q=검색어       공공데이터 렌즈 MCP search_datasets
 *   GET /translate?sl=&tl=&q=    번역 보조 경로
 *
 * 환경변수(Cloudflare 대시보드 → Worker → Settings → Variables and Secrets)
 *   KOSIS_API_KEY    (Secret) KOSIS 공유서비스에서 발급받은 인증키
 *   ALLOWED_ORIGINS  (선택) 허용할 앱 주소. 쉼표로 여러 개. 비우면 모든 주소 허용
 *                    예: https://myname.github.io
 */

const PDL_URL = 'https://service.datahub.kr/projects/public-data-lens/mcp';
const UA = 'Mozilla/5.0 (compatible; JaryoTamsaek/1.0)';

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin') || '';
    const cors = corsHeaders(origin, env);

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (request.method !== 'GET') return json({ error: 'GET만 지원해요' }, 405, cors);
    if (cors === null) return json({ error: '허용되지 않은 출처예요 (ALLOWED_ORIGINS 확인)' }, 403, {});

    const url = new URL(request.url);
    const q = (url.searchParams.get('q') || '').trim().slice(0, 300);

    // 같은 요청은 10분간 Cloudflare 캐시에서 응답
    const cache = caches.default;
    const cacheKey = new Request(url.toString(), { method: 'GET' });
    const cacheable = url.pathname !== '/health';
    if (cacheable) {
      const hit = await cache.match(cacheKey);
      if (hit) return withHeaders(hit, cors);
    }

    let res;
    try {
      switch (url.pathname) {
        case '/':
        case '/health':
          res = json({ ok: true, kosisKey: Boolean(env.KOSIS_API_KEY), time: new Date().toISOString() });
          break;
        case '/news':
          if (!q) return json({ error: 'q가 필요해요' }, 400, cors);
          res = await news(q);
          break;
        case '/kosis':
          if (!q) return json({ error: 'q가 필요해요' }, 400, cors);
          res = await kosis(q, env);
          break;
        case '/datasets':
          if (!q) return json({ error: 'q가 필요해요' }, 400, cors);
          res = await datasets(q);
          break;
        case '/translate':
          res = await translate(url.searchParams.get('q') || '', url.searchParams.get('sl') || 'auto', url.searchParams.get('tl') || 'ko');
          break;
        default:
          return json({ error: '없는 경로예요' }, 404, cors);
      }
    } catch (e) {
      return json({ error: `자료원 호출 실패: ${e.message || e}` }, 502, cors);
    }

    if (cacheable && res.ok) {
      const toCache = new Response(res.clone().body, res);
      toCache.headers.set('Cache-Control', 'public, max-age=600');
      ctx.waitUntil(cache.put(cacheKey, toCache));
    }
    return withHeaders(res, cors);
  },
};

// ------------------------------------------------------------------ routes
async function news(q) {
  const u = `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=ko&gl=KR&ceid=KR:ko`;
  const r = await fetch(u, { headers: { 'User-Agent': UA, Accept: 'application/rss+xml, application/xml' } });
  if (!r.ok) throw new Error(`Google 뉴스 HTTP ${r.status}`);
  return new Response(await r.text(), { headers: { 'Content-Type': 'application/xml; charset=utf-8' } });
}

async function kosis(q, env) {
  if (!env.KOSIS_API_KEY) return json({ error: '중계 서버에 KOSIS_API_KEY가 설정되지 않았어요' }, 200);
  const p = new URLSearchParams({
    method: 'getList',
    apiKey: env.KOSIS_API_KEY,
    vwCd: 'MT_ZTITLE',
    searchNm: q,
    sort: 'RANK',
    startCount: '1',
    resultCount: '50',
    format: 'json',
    jsonVD: 'Y',
  });
  const r = await fetch(`https://kosis.kr/openapi/statisticsSearch.do?${p}`, { headers: { 'User-Agent': UA } });
  if (!r.ok) throw new Error(`KOSIS HTTP ${r.status}`);
  const text = await r.text();
  let data;
  try { data = JSON.parse(text); } catch { throw new Error('KOSIS 응답 형식 오류'); }
  return json(data);
}

async function datasets(q) {
  const base = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'User-Agent': UA };
  const post = async (body, sid) => {
    const r = await fetch(PDL_URL, { method: 'POST', headers: sid ? { ...base, 'Mcp-Session-Id': sid } : base, body: JSON.stringify(body) });
    if (!r.ok && r.status !== 202) throw new Error(`공공데이터 렌즈 HTTP ${r.status}`);
    return r;
  };
  const init = await post({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'jaryo-tamsaek-worker', version: '1.0' } },
  });
  const sid = init.headers.get('mcp-session-id') || '';
  await readRpc(init);
  await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, sid);
  const call = await post({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'search_datasets', arguments: { query: q, pageSize: 30 } } }, sid);
  const msg = await readRpc(call);
  if (msg.error) throw new Error(msg.error.message || 'MCP 오류');
  const result = msg.result || {};
  if (result.isError) throw new Error(result.content?.[0]?.text || '도구 실행 오류');
  const payload = result.structuredContent || JSON.parse(result.content?.[0]?.text || '{}');
  const data = payload.data || payload;
  return json({ items: data.items || [], total: data.totalEstimate ?? null, snapshot: payload.meta?.sourceSnapshot || null });
}

async function translate(text, sl, tl) {
  text = text.slice(0, 1000);
  if (!text) return json({ text: '' });
  const u = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(sl)}&tl=${encodeURIComponent(tl)}&dt=t&q=${encodeURIComponent(text)}`;
  const r = await fetch(u, { headers: { 'User-Agent': UA } });
  if (!r.ok) throw new Error(`번역 HTTP ${r.status}`);
  const j = await r.json();
  return json({ text: (j?.[0] || []).map((x) => x?.[0] || '').join('') });
}

// ------------------------------------------------------------------ helpers
async function readRpc(res) {
  const text = await res.text();
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('event-stream')) {
    const datas = text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).filter(Boolean);
    if (!datas.length) return {};
    return JSON.parse(datas[datas.length - 1]);
  }
  return text ? JSON.parse(text) : {};
}

function corsHeaders(origin, env) {
  const allowed = (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
  if (allowed.length && origin && !allowed.includes(origin)) return null;
  return {
    'Access-Control-Allow-Origin': allowed.length ? origin || allowed[0] : '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

function json(obj, status = 200, extra = {}) {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...extra } });
}

function withHeaders(res, extra) {
  const r = new Response(res.body, res);
  for (const [k, v] of Object.entries(extra || {})) r.headers.set(k, v);
  return r;
}
