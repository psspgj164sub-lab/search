/* 자료탐색 — 주제별 자료 검색 PWA
 * 섹션: 논문(OpenAlex) · 보도자료(Google 뉴스 RSS) · 국가데이터처(KOSIS) · 행정·공공기관(공공데이터 렌즈 MCP)
 * 논문은 브라우저에서 바로 조회, 나머지는 중계 서버(Cloudflare Worker)를 거쳐 조회한다.
 */
(() => {
  'use strict';

  // ---------------------------------------------------------------- settings
  const LS = {
    settings: 'jt.settings.v1',
    recent: 'jt.recent.v1',
    tcache: 'jt.tcache.v1',
  };
  const DEFAULT_PROXY = 'https://wispy-leaf-f9fa.l-miji-simuln.workers.dev'; // 기본 중계 서버. 설정에서 다른 주소를 넣으면 그 주소를 쓴다.
  const PDL_URL = 'https://service.datahub.kr/projects/public-data-lens/mcp';
  const PAGE = 15;

  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* 저장 불가 환경 */ } },
  };
  let settings = Object.assign({ proxy: '', mail: '' }, store.get(LS.settings, {}));
  // 'xxx.workers.dev'처럼 https:// 없이 입력해도 동작하도록 보정
  const normalizeProxy = (v) => {
    v = String(v || '').trim().replace(/\/+$/, '');
    if (v && !/^https?:\/\//i.test(v)) v = `https://${v}`;
    return v;
  };
  const proxyBase = () => normalizeProxy(settings.proxy || DEFAULT_PROXY);

  // ---------------------------------------------------------------- sections
  const SECTIONS = [
    { id: 'papers', label: '논문', title: '논문', via: 'OpenAlex 학술 데이터베이스', needsProxy: false },
    { id: 'news', label: '보도자료', title: '보도자료', via: '뉴스 검색 (언론 보도 · 정부 보도자료)', needsProxy: true },
    { id: 'stats', label: '국가데이터처', title: '국가데이터처 통계', via: 'KOSIS 국가통계포털', needsProxy: true },
    { id: 'public', label: '행정·공공기관', title: '행정·공공기관 자료', via: '공공데이터포털 (공공데이터 렌즈)', needsProxy: true },
  ];

  const NEWS_SCOPES = [
    { id: 'all', label: '전체 보도', q: (q) => q },
    { id: 'press', label: '보도자료', q: (q) => `${q} 보도자료` },
    { id: 'gov', label: '정책브리핑', q: (q) => `${q} site:korea.kr` },
  ];

  const state = {
    q: '',
    seq: 0,
    tab: 'papers',
    data: {}, // id -> { status, items, error, shown, sort, filter }
  };
  const freshSection = () => ({ status: 'idle', items: [], error: '', shown: PAGE, sort: 'rel', filter: 'all' });

  // ---------------------------------------------------------------- utils
  const $ = (s, r = document) => r.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const stripTags = (s) => String(s ?? '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
  const hasHangul = (s) => /[가-힣]/.test(s || '');
  const safeUrl = (u) => (/^https?:\/\//i.test(u || '') ? u : '');

  function fmtDate(v) {
    if (!v) return '';
    const s = String(v).trim();
    if (/^\d{8}$/.test(s)) return `${s.slice(0, 4)}.${s.slice(4, 6)}.${s.slice(6, 8)}`;
    if (/^\d{6}$/.test(s)) return `${s.slice(0, 4)}.${s.slice(4, 6)}`;
    if (/^\d{4}$/.test(s)) return `${s}년`;
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s.replace(/-/g, '.');
    const d = new Date(s);
    if (!isNaN(d)) {
      const p = (n) => String(n).padStart(2, '0');
      return `${d.getFullYear()}.${p(d.getMonth() + 1)}.${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
    }
    return s;
  }
  function dateKey(v) {
    if (!v) return 0;
    const s = String(v).replace(/[^0-9]/g, '');
    if (/^\d{4}/.test(String(v)) && s.length >= 4) return Number((s + '00000000').slice(0, 8));
    const d = new Date(v);
    return isNaN(d) ? 0 : Number(`${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`);
  }

  async function getJSON(url, opts = {}, timeout = 20000) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeout);
    try {
      const r = await fetch(url, { ...opts, signal: ctl.signal });
      if (!r.ok) throw new Error(await errorText(r));
      return await r.json();
    } finally { clearTimeout(t); }
  }
  async function getText(url, timeout = 20000) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeout);
    try {
      const r = await fetch(url, { signal: ctl.signal });
      if (!r.ok) throw new Error(await errorText(r));
      return await r.text();
    } finally { clearTimeout(t); }
  }
  // 중계 서버가 돌려준 오류 설명이 있으면 함께 보여 준다
  async function errorText(r) {
    try { const j = await r.json(); if (j && j.error) return `${j.error} (HTTP ${r.status})`; } catch { /* JSON 아님 */ }
    return `HTTP ${r.status}`;
  }

  async function pool(items, n, fn) {
    let i = 0;
    const run = async () => { while (i < items.length) { const k = i++; await fn(items[k], k); } };
    await Promise.all(Array.from({ length: Math.min(n, items.length) }, run));
  }

  let toastTimer;
  function toast(msg) {
    const el = $('#toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2200);
  }

  // ---------------------------------------------------------------- translation
  const tcache = store.get(LS.tcache, {});
  let tcacheDirty = 0;
  function tcacheSave() {
    const keys = Object.keys(tcache);
    if (keys.length > 1500) keys.slice(0, keys.length - 1200).forEach((k) => delete tcache[k]);
    store.set(LS.tcache, tcache);
  }

  async function translate(text, sl, tl) {
    text = (text || '').trim();
    if (!text) return '';
    const key = `${sl}>${tl}:${text}`;
    if (tcache[key]) return tcache[key];
    const tries = [
      async () => {
        const j = await getJSON(`https://translate.googleapis.com/translate_a/single?client=gtx&sl=${sl}&tl=${tl}&dt=t&q=${encodeURIComponent(text)}`, {}, 10000);
        return (j?.[0] || []).map((x) => x?.[0] || '').join('');
      },
      async () => {
        if (!proxyBase()) throw new Error('no proxy');
        const j = await getJSON(`${proxyBase()}/translate?sl=${sl}&tl=${tl}&q=${encodeURIComponent(text)}`, {}, 10000);
        return j.text || '';
      },
      async () => {
        const src = sl === 'auto' ? 'en' : sl;
        const mail = settings.mail ? `&de=${encodeURIComponent(settings.mail)}` : '';
        const j = await getJSON(`https://api.mymemory.translated.net/get?q=${encodeURIComponent(text.slice(0, 480))}&langpair=${src}|${tl}${mail}`, {}, 10000);
        const out = j?.responseData?.translatedText || '';
        if (/MYMEMORY WARNING|QUERY LENGTH LIMIT/i.test(out)) throw new Error('limit');
        return out;
      },
    ];
    for (const fn of tries) {
      try {
        const out = (await fn()).trim();
        if (out) {
          tcache[key] = out;
          if (++tcacheDirty % 5 === 0) tcacheSave();
          return out;
        }
      } catch { /* 다음 번역 경로 시도 */ }
    }
    return '';
  }

  // ---------------------------------------------------------------- sources
  // 1) 논문 — OpenAlex
  function normalizeWork(w) {
    const title = stripTags(w.display_name || w.title || '');
    const lang = (w.language || '').toLowerCase();
    const domestic = lang === 'ko' || hasHangul(title);
    const authors = (w.authorships || []).map((a) => a?.author?.display_name).filter(Boolean);
    const inst = (w.authorships || []).flatMap((a) => (a.institutions || []).map((i) => i.display_name)).filter(Boolean);
    const src = w.primary_location?.source || {};
    return {
      kind: 'paper',
      id: w.id,
      title,
      titleKo: domestic ? '' : null, // null = 번역 대기
      domestic,
      lang: lang || (domestic ? 'ko' : ''),
      authors,
      institution: inst[0] || '',
      source: src.display_name || '',
      publisher: src.host_organization_name || '',
      date: w.publication_date || (w.publication_year ? String(w.publication_year) : ''),
      year: w.publication_year || '',
      url: safeUrl(w.doi) || safeUrl(w.primary_location?.landing_page_url) || safeUrl(w.id),
      cited: w.cited_by_count || 0,
      type: w.type || '',
      via: 'OpenAlex',
    };
  }

  async function openAlex(q) {
    const params = new URLSearchParams({
      search: q,
      'per-page': '25',
      select: 'id,doi,display_name,publication_date,publication_year,authorships,primary_location,language,cited_by_count,type',
    });
    if (settings.mail) params.set('mailto', settings.mail);
    const j = await getJSON(`https://api.openalex.org/works?${params}`);
    return (j.results || []).map(normalizeWork);
  }

  async function searchPapers(q, onUpdate) {
    const ko = hasHangul(q);
    const alt = await translate(q, ko ? 'ko' : 'auto', ko ? 'en' : 'ko').catch(() => '');
    const queries = [q];
    if (alt && alt.toLowerCase() !== q.toLowerCase()) queries.push(alt);
    const settled = await Promise.allSettled(queries.map(openAlex));
    const lists = settled.filter((s) => s.status === 'fulfilled').map((s) => s.value);
    if (!lists.length) throw settled[0].reason || new Error('논문 검색 실패');
    // 두 검색 결과를 번갈아 합치고 중복 제거
    const seen = new Set();
    const merged = [];
    const max = Math.max(...lists.map((l) => l.length));
    for (let i = 0; i < max; i++) {
      for (const l of lists) {
        const it = l[i];
        if (it && !seen.has(it.id)) { seen.add(it.id); merged.push(it); }
      }
    }
    // 해외 논문 제목 번역(비동기, 완료되는 대로 화면 갱신)
    const foreign = merged.filter((p) => !p.domestic);
    let pending = 0;
    pool(foreign, 4, async (p) => {
      p.titleKo = (await translate(p.title, 'auto', 'ko')) || '';
      if (++pending % 3 === 0 || pending === foreign.length) onUpdate();
    }).then(() => { tcacheSave(); onUpdate(); });
    return merged;
  }

  // 2) 보도자료 — Google 뉴스 RSS (중계 서버 경유)
  function parseNewsRss(xml) {
    const doc = new DOMParser().parseFromString(xml, 'text/xml');
    if (doc.querySelector('parsererror')) throw new Error('뉴스 응답을 해석하지 못했어요');
    return [...doc.querySelectorAll('item')].map((it) => {
      const get = (t) => it.querySelector(t)?.textContent?.trim() || '';
      const srcEl = it.querySelector('source');
      const source = srcEl?.textContent?.trim() || '';
      let title = get('title');
      if (source && title.endsWith(` - ${source}`)) title = title.slice(0, -(source.length + 3));
      const desc = stripTags(new DOMParser().parseFromString(get('description'), 'text/html').body.textContent || '');
      const link = get('link');
      const host = (() => { try { return new URL(srcEl?.getAttribute('url') || '').hostname.replace(/^www\./, ''); } catch { return ''; } })();
      const isGov = /korea\.kr$|\.go\.kr$/.test(host);
      return {
        kind: 'news',
        id: link,
        title,
        snippet: desc && desc !== title && !desc.startsWith(title) ? desc : '',
        source,
        host,
        isGov,
        date: get('pubDate'),
        url: safeUrl(link),
        via: 'Google 뉴스',
      };
    });
  }
  async function searchNews(q, scopeId) {
    const scope = NEWS_SCOPES.find((s) => s.id === scopeId) || NEWS_SCOPES[0];
    const body = await getText(`${proxyBase()}/news?q=${encodeURIComponent(scope.q(q))}`);
    if (!body.trim().startsWith('{')) return parseNewsRss(body); // 이전 버전 중계 서버(XML 응답)
    const j = JSON.parse(body);
    if (j.error) throw new Error(j.error);
    return (j.items || []).map((n) => {
      const host = (n.host || '').replace(/^www\./, '');
      return {
        kind: 'news',
        id: n.url,
        title: stripTags(n.title),
        snippet: n.snippet && n.snippet !== n.title ? stripTags(n.snippet) : '',
        source: n.source || host,
        host,
        isGov: /korea\.kr$|\.go\.kr$/.test(host),
        date: n.date,
        url: safeUrl(n.url),
        via: j.provider || '뉴스 검색',
      };
    });
  }

  // 3) 국가데이터처 — KOSIS 통계표 통합검색 (중계 서버 경유)
  const KOSIS_TOPIC_HOME = 'https://kosis.kr/statisticsList/statisticsListIndex.do?vwcd=MT_ZTITLE&menuId=M_01_01';
  const kosisAbs = (u) => {
    u = String(u || '').trim();
    if (!u) return '';
    if (u.startsWith('//')) return `https:${u}`;
    if (u.startsWith('/')) return `https://kosis.kr${u}`;
    return safeUrl(u.replace(/^http:\/\//i, 'https://'));
  };
  function normalizeKosis(r) {
    const orgId = r.ORG_ID || '';
    const tblId = r.TBL_ID || '';
    // LINK_URL = 통계표로 이동, TBL_VIEW_URL = 목록(주제별 통계 위치)으로 이동
    const tableUrl = kosisAbs(r.LINK_URL) ||
      (orgId && tblId ? `https://kosis.kr/statHtml/statHtml.do?orgId=${encodeURIComponent(orgId)}&tblId=${encodeURIComponent(tblId)}` : 'https://kosis.kr');
    const listUrl = kosisAbs(r.TBL_VIEW_URL);
    const path = stripTags(r.MT_ATITLE || '');
    const pathParts = path.split(/\s*(?:>|›|＞|\/)\s*/).map((x) => x.trim()).filter(Boolean);
    const s = r.STRT_PRD_DE || '';
    const e = r.END_PRD_DE || '';
    return {
      kind: 'stats',
      id: `${orgId}:${tblId}`,
      title: stripTags(r.TBL_NM || r.STAT_NM || '(제목 없음)'),
      statName: stripTags(r.STAT_NM || ''),
      org: r.ORG_NM || '',
      path: pathParts.join(' › '),
      pathParts,
      viewCode: r.VW_CD || '',
      isTopic: !r.VW_CD || r.VW_CD === 'MT_ZTITLE',
      listUrl,
      recommended: r.REC_TBL_SE === 'Y',
      snippet: stripTags(r.CONTENTS || ''),
      period: s || e ? `${s}${e && e !== s ? ` ~ ${e}` : ''}` : '',
      date: e || s || '',
      url: tableUrl,
      via: 'KOSIS',
    };
  }

  // 결과들의 위치(주제 › 세부주제)를 묶어 '관련 주제별 통계' 목록을 만든다
  function kosisTopicGroups(items) {
    const groups = new Map();
    for (const it of items) {
      if (!it.pathParts.length) continue;
      const parts = it.pathParts.slice(0, Math.min(2, it.pathParts.length));
      const key = parts.join(' › ');
      const g = groups.get(key) || { label: key, count: 0, url: '', topic: false };
      g.count++;
      if (!g.url && it.listUrl) g.url = it.listUrl;
      if (it.isTopic) g.topic = true;
      groups.set(key, g);
    }
    return [...groups.values()]
      .filter((g) => g.url)
      .sort((a, b) => (b.topic - a.topic) || (b.count - a.count))
      .slice(0, 8);
  }
  async function searchStats(q) {
    const j = await getJSON(`${proxyBase()}/kosis?q=${encodeURIComponent(q)}`);
    if (j && !Array.isArray(j)) {
      if (j.err === '30' || /없/.test(j.errMsg || '')) return [];
      throw new Error(j.error || j.errMsg || 'KOSIS 조회 실패');
    }
    return (j || []).map(normalizeKosis);
  }

  // 4) 행정·공공기관 — 공공데이터 렌즈 MCP (중계 서버 경유, 실패 시 직접 호출 시도)
  const LIST_TYPE = { FILE: '파일데이터', API: '오픈API', STD: '표준데이터' };
  const CYCLE = { DAILY: '매일', WEEKLY: '매주', MONTHLY: '매월', QUARTERLY: '분기', SEMIANNUAL: '반기', ANNUAL: '매년', IRREGULAR: '수시', UNSPECIFIED: '' };
  function normalizeDataset(d) {
    return {
      kind: 'public',
      id: d.recordId || d.listKey || d.portalUrl,
      title: stripTags(d.title || ''),
      org: d.orgName || '',
      theme: [d.theme?.top, d.theme?.sub].filter(Boolean).join(' › '),
      listType: LIST_TYPE[d.listType] || d.listType || '',
      formats: (d.formats || []).join(', '),
      cycle: CYCLE[d.updateCycle] ?? d.updateCycle ?? '',
      date: d.modifiedDate || '',
      url: safeUrl(d.portalUrl) || 'https://www.data.go.kr',
      via: '공공데이터포털',
    };
  }
  async function mcpDirect(q) {
    const h = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
    const post = async (body, sid) => {
      const r = await fetch(PDL_URL, { method: 'POST', headers: sid ? { ...h, 'Mcp-Session-Id': sid } : h, body: JSON.stringify(body) });
      if (!r.ok && r.status !== 202) throw new Error(`HTTP ${r.status}`);
      return r;
    };
    const parse = async (r) => {
      const t = await r.text();
      if ((r.headers.get('content-type') || '').includes('event-stream')) {
        const lines = t.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).filter(Boolean);
        return JSON.parse(lines[lines.length - 1]);
      }
      return JSON.parse(t);
    };
    const r1 = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'jaryo-tamsaek', version: '1.0' } } });
    const sid = r1.headers.get('mcp-session-id') || '';
    await parse(r1);
    await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, sid);
    const r3 = await post({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'search_datasets', arguments: { query: q, pageSize: 30 } } }, sid);
    const msg = await parse(r3);
    const res = msg.result || {};
    const payload = res.structuredContent || JSON.parse(res.content?.[0]?.text || '{}');
    return (payload.data || payload).items || [];
  }
  async function searchPublic(q) {
    let items;
    if (proxyBase()) {
      const j = await getJSON(`${proxyBase()}/datasets?q=${encodeURIComponent(q)}`, {}, 30000);
      if (j.error) throw new Error(j.error);
      items = j.items || [];
    } else {
      items = await mcpDirect(q); // 서버가 브라우저 직접 호출(CORS)을 허용할 때만 성공
    }
    return items.map(normalizeDataset);
  }

  // ---------------------------------------------------------------- search orchestration
  const FETCHERS = {
    papers: (q, sec, rerender) => searchPapers(q, rerender),
    news: (q, sec) => searchNews(q, sec.filter),
    stats: (q) => searchStats(q),
    public: (q) => searchPublic(q),
  };

  async function runSection(id, q, seq) {
    const sec = state.data[id];
    const def = SECTIONS.find((s) => s.id === id);
    if (def.needsProxy && !proxyBase() && id !== 'public') {
      sec.status = 'needsProxy';
      render();
      return;
    }
    sec.status = 'loading';
    sec.error = '';
    render();
    try {
      const items = await FETCHERS[id](q, sec, () => { if (seq === state.seq) render(); });
      if (seq !== state.seq) return;
      sec.items = items;
      sec.shown = PAGE;
      sec.status = 'ok';
    } catch (e) {
      if (seq !== state.seq) return;
      sec.items = [];
      if (id === 'public' && !proxyBase()) sec.status = 'needsProxy';
      else { sec.status = 'error'; sec.error = humanError(e); }
    }
    render();
  }

  function humanError(e) {
    const m = String(e?.message || e || '');
    if (e?.name === 'AbortError') return '응답이 너무 늦어요. 잠시 후 다시 시도해 주세요.';
    if (/Failed to fetch|NetworkError|Load failed/i.test(m)) return navigator.onLine ? '서버에 연결하지 못했어요. 중계 서버 주소를 확인해 주세요.' : '인터넷 연결이 끊겨 있어요.';
    return m || '알 수 없는 오류가 발생했어요.';
  }

  function search(q) {
    q = (q || '').trim();
    if (!q) { $('#q').focus(); return; }
    state.q = q;
    state.seq++;
    const prev = state.data;
    state.data = {};
    for (const s of SECTIONS) {
      state.data[s.id] = freshSection();
      if (prev[s.id]) { state.data[s.id].sort = prev[s.id].sort; state.data[s.id].filter = s.id === 'news' ? prev[s.id].filter : 'all'; }
    }
    addRecent(q);
    $('#q').value = q;
    $('#q').blur();
    $('#home').hidden = true;
    $('#tabs').hidden = false;
    $('#hero').classList.add('compact');
    const url = new URL(location.href);
    url.searchParams.set('q', q);
    history.replaceState(null, '', url);
    const seq = state.seq;
    SECTIONS.forEach((s) => runSection(s.id, q, seq));
    render();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  // ---------------------------------------------------------------- recent searches
  function addRecent(q) {
    const list = [q, ...store.get(LS.recent, []).filter((x) => x !== q)].slice(0, 8);
    store.set(LS.recent, list);
    renderRecent();
  }
  function renderRecent() {
    const list = store.get(LS.recent, []);
    $('#recent').innerHTML = list.map((q) => `<button type="button" class="chip-recent" data-q="${esc(q)}">${esc(q)}</button>`).join('');
  }

  // ---------------------------------------------------------------- rendering
  function render() {
    renderTabs();
    renderPanel();
  }

  function visibleItems(id) {
    const sec = state.data[id];
    let items = sec.items.slice();
    if (id === 'papers' && sec.filter !== 'all') items = items.filter((p) => (sec.filter === 'domestic' ? p.domestic : !p.domestic));
    if (sec.sort === 'new') items.sort((a, b) => dateKey(b.date) - dateKey(a.date));
    if (sec.sort === 'cited') items.sort((a, b) => (b.cited || 0) - (a.cited || 0));
    return items;
  }

  function renderTabs() {
    const tabs = $('#tabs');
    if (tabs.hidden) return;
    tabs.innerHTML = SECTIONS.map((s) => {
      const d = state.data[s.id] || freshSection();
      const badge = d.status === 'loading' ? '<span class="spin"></span>' :
        d.status === 'ok' ? `<span class="count">${d.items.length}</span>` :
        d.status === 'error' ? '<span class="count">!</span>' :
        d.status === 'needsProxy' ? '<span class="count">–</span>' : '';
      return `<button class="tab" role="tab" data-tab="${s.id}" aria-selected="${state.tab === s.id}">${esc(s.label)}${badge}</button>`;
    }).join('');
  }

  function renderPanel() {
    const panels = $('#panels');
    if (!state.q) { panels.innerHTML = ''; return; }
    const def = SECTIONS.find((s) => s.id === state.tab);
    const sec = state.data[def.id];
    let body = '';

    if (sec.status === 'loading') {
      body = '<div class="list">' + '<div class="skeleton"></div>'.repeat(3) + '</div>';
    } else if (sec.status === 'needsProxy') {
      body = `<div class="state"><b>중계 서버 연결이 필요해요</b><p>‘${esc(def.label)}’ 섹션은 중계 서버(Cloudflare Worker)를 거쳐 불러와요.<br>설정에서 주소를 입력해 주세요.</p><button class="btn-sm primary" data-act="settings">설정 열기</button></div>`;
    } else if (sec.status === 'error') {
      body = `<div class="state"><b>자료를 불러오지 못했어요</b><p>${esc(sec.error)}</p><button class="btn-sm" data-act="retry" data-id="${def.id}">다시 시도</button></div>`;
    } else if (sec.status === 'ok') {
      const items = visibleItems(def.id);
      if (!items.length) {
        body = `<div class="state"><b>검색 결과가 없어요</b><p>다른 검색어나 더 짧은 키워드로 검색해 보세요.</p></div>`;
      } else {
        body = '<div class="list">' + items.slice(0, sec.shown).map(card).join('') + '</div>';
        if (items.length > sec.shown) body += `<button class="btn-sm more" data-act="more" data-id="${def.id}">더 보기 (${items.length - sec.shown}건 남음)</button>`;
      }
    }

    const total = sec.status === 'ok' ? visibleItems(def.id).length : null;
    panels.innerHTML = `
      <section class="panel" aria-labelledby="ph-${def.id}">
        <div class="panel-head">
          <div>
            <h2 id="ph-${def.id}">${esc(def.title)}${total != null ? ` <small style="color:var(--ink-3);font-weight:600;font-size:14px">${total}건</small>` : ''}</h2>
            <div class="sub">‘${esc(state.q)}’ · 데이터: ${esc(def.via)}</div>
          </div>
        </div>
        ${def.id === 'stats' && sec.status === 'ok' ? kosisTopicsBox(sec.items) : ''}
        ${controls(def.id, sec)}
        ${body}
        ${notice(def.id)}
      </section>`;
  }

  function kosisTopicsBox(items) {
    const groups = kosisTopicGroups(items);
    const chips = groups.map((g) => `<a class="topic-chip" href="${esc(g.url)}" target="_blank" rel="noopener noreferrer">${esc(g.label)}<span class="n">${g.count}</span></a>`).join('');
    return `<div class="topics-box">
      <div class="topics-head"><b>관련 KOSIS 주제별 통계</b><span>누르면 KOSIS의 해당 분류 목록이 열려요</span></div>
      ${chips ? `<div class="topic-chips">${chips}</div>` : '<p class="topics-empty">분류 위치 정보가 없는 결과예요.</p>'}
      <div class="topics-links">
        <a href="${KOSIS_TOPIC_HOME}" target="_blank" rel="noopener noreferrer">KOSIS 주제별 통계 전체 ›</a>
        <a href="https://kosis.kr/search/search.do?query=${encodeURIComponent(state.q)}" target="_blank" rel="noopener noreferrer">KOSIS에서 ‘${esc(state.q)}’ 검색 ›</a>
      </div>
    </div>`;
  }

  function seg(id, key, opts, current) {
    return `<div class="seg" role="group">${opts.map(([v, l]) => `<button type="button" data-seg="${key}" data-id="${id}" data-v="${v}" aria-pressed="${current === v}">${l}</button>`).join('')}</div>`;
  }
  function controls(id, sec) {
    const parts = [];
    if (id === 'papers') {
      parts.push(seg(id, 'filter', [['all', '전체'], ['domestic', '국내'], ['foreign', '해외']], sec.filter));
      parts.push(seg(id, 'sort', [['rel', '관련도'], ['new', '최신순'], ['cited', '피인용순']], sec.sort));
    } else if (id === 'news') {
      parts.push(seg(id, 'filter', NEWS_SCOPES.map((s) => [s.id, s.label]), sec.filter));
      parts.push(seg(id, 'sort', [['rel', '관련도'], ['new', '최신순']], sec.sort));
    } else {
      parts.push(seg(id, 'sort', [['rel', '관련도'], ['new', '최신순']], sec.sort));
    }
    return `<div class="controls">${parts.join('')}</div>`;
  }

  function notice(id) {
    const n = {
      papers: '해외 논문의 번역 제목은 기계 번역이에요. 정확한 내용은 원제와 원문을 확인하세요. 제작 시점은 논문 발행일입니다.',
      news: '제작자는 기사를 낸 언론사·기관이에요. ‘보도자료’는 검색어에 ‘보도자료’를, ‘정책브리핑’은 정부 정책브리핑(korea.kr)만 골라 찾아요.',
      stats: '국가데이터처(옛 통계청)가 운영하는 KOSIS에는 다른 기관이 작성한 통계도 함께 있어요. 제작자는 통계 작성기관이고, 제작 시점은 수록기간입니다. ‘주제별 목록’은 그 통계표가 들어 있는 KOSIS 분류 목록으로, ‘통계표 보기’는 통계표로 바로 이동해요.',
      public: '공공데이터포털 목록 정보 기준이에요. 실제 데이터의 내용·품질은 원문에서 확인하세요. 제작 시점은 포털 목록의 최종 수정일입니다.',
    }[id];
    return `<p class="notice">${esc(n)}</p>`;
  }

  function metaRows(rows) {
    return `<dl class="meta">${rows.filter(([, v]) => v).map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>`;
  }
  function authorsText(a) {
    if (!a.length) return '';
    return a.length > 3 ? `${a.slice(0, 3).join(', ')} 외 ${a.length - 3}명` : a.join(', ');
  }

  function card(it) {
    const link = it.url ? `<a class="btn-sm primary" href="${esc(it.url)}" target="_blank" rel="noopener noreferrer">원문 보기</a>` : '';
    const copy = `<button class="btn-sm" data-act="cite" data-kind="${it.kind}" data-id="${esc(it.id)}">출처 복사</button>`;
    const titleLink = (t) => it.url ? `<a href="${esc(it.url)}" target="_blank" rel="noopener noreferrer">${esc(t)}</a>` : esc(t);

    if (it.kind === 'paper') {
      const badges = [
        it.domestic ? '<span class="badge domestic">국내 논문</span>' : '<span class="badge foreign">해외 논문</span>',
        it.lang && !it.domestic ? `<span class="badge muted">${esc(it.lang.toUpperCase())}</span>` : '',
        it.cited ? `<span class="badge muted">피인용 ${it.cited.toLocaleString()}회</span>` : '',
      ].join('');
      let titleBlock;
      if (it.domestic) {
        titleBlock = `<h3>${titleLink(it.title)}</h3>`;
      } else {
        const ko = it.titleKo === null ? '<span class="pending">제목 번역 중…</span>' : (it.titleKo || '');
        titleBlock = it.titleKo
          ? `<h3>${titleLink(it.titleKo)}</h3><p class="orig"><span class="lbl">원제</span>${esc(it.title)}</p>`
          : `<h3>${titleLink(it.title)}</h3><p class="orig"><span class="lbl">번역 제목</span>${ko || '<span class="pending">번역하지 못했어요</span>'}</p>`;
      }
      const src = [it.source, it.publisher && it.publisher !== it.source ? it.publisher : ''].filter(Boolean).join(' · ');
      return `<article class="card paper">
        <div class="badges">${badges}</div>
        ${titleBlock}
        ${metaRows([
          ['제작자', [authorsText(it.authors), it.institution ? `(${it.institution})` : ''].filter(Boolean).join(' ')],
          ['출처', src || '학술지 정보 없음'],
          ['제작 시점', fmtDate(it.date)],
        ])}
        <div class="card-foot"><span class="via">데이터: ${esc(it.via)}</span><span class="acts">${copy}${link}</span></div>
      </article>`;
    }

    if (it.kind === 'news') {
      const badges = it.isGov ? '<span class="badge">정부·공공기관</span>' : '<span class="badge muted">언론 보도</span>';
      return `<article class="card news">
        <div class="badges">${badges}</div>
        <h3>${titleLink(it.title)}</h3>
        ${it.snippet ? `<p class="snippet">${esc(it.snippet)}</p>` : ''}
        ${metaRows([
          ['제작자', it.source],
          ['출처', it.host || it.source],
          ['제작 시점', fmtDate(it.date)],
        ])}
        <div class="card-foot"><span class="via">데이터: ${esc(it.via)}</span><span class="acts">${copy}${link}</span></div>
      </article>`;
    }

    if (it.kind === 'stats') {
      const where = it.path
        ? `<div class="topic-path"><span class="lbl">${it.isTopic ? '주제별 통계' : 'KOSIS 위치'}</span>${it.listUrl
            ? `<a href="${esc(it.listUrl)}" target="_blank" rel="noopener noreferrer">${esc(it.path)}</a>`
            : esc(it.path)}</div>`
        : '';
      const listBtn = it.listUrl ? `<a class="btn-sm" href="${esc(it.listUrl)}" target="_blank" rel="noopener noreferrer">주제별 목록</a>` : '';
      return `<article class="card stats">
        <div class="badges"><span class="badge">국가통계</span>${it.recommended ? '<span class="badge">추천 통계표</span>' : ''}${it.statName && it.statName !== it.title ? `<span class="badge muted">${esc(it.statName)}</span>` : ''}</div>
        <h3>${titleLink(it.title)}</h3>
        ${where}
        ${metaRows([
          ['제작자', it.org],
          ['출처', 'KOSIS 국가통계포털 (국가데이터처)'],
          ['제작 시점', it.period ? `수록기간 ${it.period}` : ''],
        ])}
        <div class="card-foot"><span class="via">데이터: ${esc(it.via)}</span><span class="acts">${copy}${listBtn}${link.replace('원문 보기', '통계표 보기')}</span></div>
      </article>`;
    }

    // public
    const badges = [it.listType ? `<span class="badge">${esc(it.listType)}</span>` : '', it.formats ? `<span class="badge muted">${esc(it.formats)}</span>` : '', it.cycle ? `<span class="badge muted">${esc(it.cycle)} 갱신</span>` : ''].join('');
    return `<article class="card public">
      <div class="badges">${badges}</div>
      <h3>${titleLink(it.title)}</h3>
      ${it.theme ? `<p class="snippet">${esc(it.theme)}</p>` : ''}
      ${metaRows([
        ['제작자', it.org],
        ['출처', '공공데이터포털 (data.go.kr)'],
        ['제작 시점', it.date ? `${fmtDate(it.date)} 수정` : ''],
      ])}
      <div class="card-foot"><span class="via">데이터: ${esc(it.via)}</span><span class="acts">${copy}${link}</span></div>
    </article>`;
  }

  function citation(it) {
    const d = fmtDate(it.date);
    if (it.kind === 'paper') {
      const t = it.domestic ? it.title : `${it.title}${it.titleKo ? ` [${it.titleKo}]` : ''}`;
      return `${authorsText(it.authors) || '저자 미상'} (${it.year || d}). ${t}. ${it.source || ''}. ${it.url}`;
    }
    if (it.kind === 'news') return `${it.source} (${d}). ${it.title}. ${it.url}`;
    if (it.kind === 'stats') return `${it.org}, 「${it.title}」, 수록기간 ${it.period}, KOSIS 국가통계포털${it.path ? `(${it.path})` : ''}. ${it.url}`;
    return `${it.org}, 「${it.title}」, 공공데이터포털(${d} 수정). ${it.url}`;
  }

  // ---------------------------------------------------------------- events
  $('#searchForm').addEventListener('submit', (e) => { e.preventDefault(); search($('#q').value); });

  $('#recent').addEventListener('click', (e) => {
    const b = e.target.closest('[data-q]');
    if (b) search(b.dataset.q);
  });

  $('#tabs').addEventListener('click', (e) => {
    const b = e.target.closest('[data-tab]');
    if (!b) return;
    state.tab = b.dataset.tab;
    render();
    b.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' });
  });

  $('#panels').addEventListener('click', async (e) => {
    const s = e.target.closest('[data-seg]');
    if (s) {
      const sec = state.data[s.dataset.id];
      if (s.dataset.seg === 'sort') sec.sort = s.dataset.v;
      if (s.dataset.seg === 'filter') {
        sec.filter = s.dataset.v;
        sec.shown = PAGE;
        if (s.dataset.id === 'news') { runSection('news', state.q, state.seq); return; }
      }
      render();
      return;
    }
    const a = e.target.closest('[data-act]');
    if (!a) return;
    const act = a.dataset.act;
    if (act === 'settings') openSettings();
    if (act === 'retry') runSection(a.dataset.id, state.q, state.seq);
    if (act === 'more') { state.data[a.dataset.id].shown += PAGE; render(); }
    if (act === 'cite') {
      const secId = { paper: 'papers', news: 'news', stats: 'stats', public: 'public' }[a.dataset.kind];
      const it = state.data[secId].items.find((x) => String(x.id) === a.dataset.id);
      if (!it) return;
      const text = citation(it);
      try { await navigator.clipboard.writeText(text); toast('출처를 복사했어요'); }
      catch { prompt('아래 내용을 복사하세요', text); }
    }
  });

  // settings dialog
  const dlg = $('#settings');
  function openSettings() {
    $('#proxyInput').value = settings.proxy || '';
    $('#mailInput').value = settings.mail || '';
    $('#proxyTestMsg').textContent = '';
    if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
  }
  $('#settingsBtn').addEventListener('click', openSettings);
  dlg.addEventListener('close', () => {
    if (dlg.returnValue !== 'save') return;
    settings.proxy = normalizeProxy($('#proxyInput').value);
    settings.mail = $('#mailInput').value.trim();
    store.set(LS.settings, settings);
    toast('설정을 저장했어요');
    if (state.q) search(state.q);
  });
  $('#proxyTestBtn').addEventListener('click', async () => {
    const base = normalizeProxy($('#proxyInput').value || DEFAULT_PROXY);
    if ($('#proxyInput').value) $('#proxyInput').value = base;
    const msg = $('#proxyTestMsg');
    if (!base) { msg.textContent = '주소를 입력해 주세요.'; return; }
    msg.innerHTML = '<span class="spin"></span>';
    try {
      const j = await getJSON(`${base}/health`, {}, 10000);
      const k = j.kosisKey ? 'KOSIS 키 설정됨' : 'KOSIS 키 없음(국가데이터처 섹션 비활성)';
      msg.textContent = `연결됨 · ${k}`;
      msg.style.color = j.kosisKey ? 'var(--blue-700)' : '#b45309';
    } catch (err) {
      msg.textContent = `연결 실패: ${humanError(err)}`;
      msg.style.color = '#b91c1c';
    }
  });
  $('#clearRecentBtn').addEventListener('click', () => { store.set(LS.recent, []); renderRecent(); toast('최근 검색어를 지웠어요'); });

  // install prompt (Android/Chrome)
  let deferredPrompt = null;
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e;
    $('#installBtn').hidden = false;
  });
  $('#installBtn').addEventListener('click', async () => {
    if (!deferredPrompt) return;
    deferredPrompt.prompt();
    await deferredPrompt.userChoice.catch(() => null);
    deferredPrompt = null;
    $('#installBtn').hidden = true;
  });
  window.addEventListener('appinstalled', () => { $('#installBtn').hidden = true; toast('홈 화면에 설치했어요'); });

  window.addEventListener('pagehide', tcacheSave);

  // service worker
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
  }

  // init
  renderRecent();
  const initial = new URL(location.href).searchParams.get('q');
  if (initial) search(initial);

  // 테스트용 노출
  window.__jt = { parseNewsRss, normalizeKosis, normalizeDataset, normalizeWork, citation, fmtDate, state, render };
})();
