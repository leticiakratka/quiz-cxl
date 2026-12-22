/* Worker do Quiz Caixa Livre (Fluxo B) + painel /admin
 *
 * Página
 *   GET  /             public/app.html com o config publicado embutido, o GTM/UTMify do config
 *                      e o preload da foto da capa (a capa aparece sem esperar nenhuma API)
 *
 * Rotas públicas
 *   GET  /api/config   config publicado (ou o config-default.json, se nunca publicou)
 *   POST /api/lead     grava o lead no D1 (ignora reenvio da mesma sessão + e-mail) e, se tiver
 *                      webhook no config, repassa; se o D1 falhar, o webhook ainda recebe
 *   POST /api/event    lista de telas da sessão; 1 linha por sessão na tabela sessions, pro funil
 *
 * Rotas do admin (header Authorization: Bearer <ADMIN_PASSWORD>)
 *   POST /api/admin/webhook-teste      manda um lead de teste pro webhook dos campos (sem publicar)
 *   GET  /api/admin/webhook-envios     últimos envios do lead pro CRM
 *   POST /api/admin/login
 *   GET  /api/admin/config            rascunho + publicado
 *   PUT  /api/admin/config            salva rascunho
 *   POST /api/admin/publish           rascunho -> publicado (guarda histórico)
 *   GET  /api/admin/history           últimas publicações
 *   POST /api/admin/restore?id=N      volta uma publicação antiga pro rascunho
 *   GET  /api/admin/leads?q=&page=&from=&to=   lista de leads (período em ISO, to exclusivo)
 *   GET  /api/admin/leads.csv?q=&from=&to=     exportação (mesmo filtro da tela)
 *   GET  /api/admin/funnel?from=&to= (ou days=30)  sessões que chegaram em cada tela + vendas do quiz (tabela vendas, copiada da KV da CAPI a cada 30 min junto com as visitas)
 *
 * O resto é arquivo estático da pasta public/ (quiz em /, painel em /admin/).
 * As tabelas se criam sozinhas no primeiro acesso (schema.sql tem o mesmo SQL).
 */

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS quiz_config (id TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS config_history (id INTEGER PRIMARY KEY AUTOINCREMENT, json TEXT NOT NULL, published_at TEXT NOT NULL, note TEXT)`,
  `CREATE TABLE IF NOT EXISTS leads (id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL, nome TEXT, whatsapp TEXT, email TEXT, perfil TEXT, renda TEXT, sobra TEXT, gap_mes INTEGER, utm_source TEXT, utm_medium TEXT, utm_campaign TEXT, utm_content TEXT, utm_term TEXT, sid TEXT, page TEXT, respostas TEXT)`,
  `CREATE INDEX IF NOT EXISTS idx_leads_created ON leads(created_at)`,
  `CREATE TABLE IF NOT EXISTS events (sid TEXT NOT NULL, step TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (sid, step))`,
  `CREATE INDEX IF NOT EXISTS idx_events_created ON events(created_at)`,
  /* funil novo: 1 linha por sessão com a lista de telas (events fica só com o histórico antigo) */
  `CREATE TABLE IF NOT EXISTS sessions (sid TEXT PRIMARY KEY, steps TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_created ON sessions(created_at)`,
  /* registro dos envios do lead pro CRM (webhook), últimos 200 */
  /* vendas guardadas de vez (a lista da KV da CAPI só segura as últimas 100) */
  `CREATE TABLE IF NOT EXISTS vendas (invoice TEXT PRIMARY KEY, pago_em TEXT NOT NULL, valor REAL NOT NULL DEFAULT 0, campanha TEXT, versao TEXT, ext TEXT, origem TEXT)`,
  `CREATE INDEX IF NOT EXISTS idx_vendas_pago ON vendas(pago_em)`,
  /* sha256 do sid de cada sessão: é o external_id que a CAPI manda na venda, liga a venda à visita do quiz */
  `CREATE TABLE IF NOT EXISTS sessao_hash (hash TEXT PRIMARY KEY, sid TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS webhook_envios (id INTEGER PRIMARY KEY AUTOINCREMENT, criado_em TEXT NOT NULL, teste INTEGER, destino TEXT, status INTEGER, ok INTEGER, tentativas INTEGER, resposta TEXT, email TEXT)`
];
let schemaPronto = false;

async function ensureSchema(env) {
  if (schemaPronto) return;
  await env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s)));
  schemaPronto = true;
}

const json = (data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra } });
const agora = () => new Date().toISOString();
const corta = (v, n = 300) => (v == null ? '' : String(v).slice(0, n));

async function lerCorpo(request, limite = 400000) {
  const txt = await request.text();
  if (txt.length > limite) throw new Error('corpo grande demais');
  return txt ? JSON.parse(txt) : {};
}

async function configDefault(env, request) {
  const r = await env.ASSETS.fetch(new Request(new URL('/config-default.json', request.url)));
  return r.json();
}

async function getRow(env, id) {
  return env.DB.prepare('SELECT json, updated_at FROM quiz_config WHERE id = ?').bind(id).first();
}

/* Config publicado com cache: memória do isolate (20s) + Cache API do datacenter (60s).
   O D1 fica fora do Brasil, então sem isso cada visita pagaria uma ida e volta até lá.
   Publicar limpa os dois caches do datacenter de quem publicou; os outros pegam em até 1 min. */
const CFG_TTL = 60;
let memoCfg = null;
const chaveCfg = (request) => new Request(new URL('/__cache/config-publicado', request.url).toString());

async function configPublicado(env, request, ctx) {
  if (memoCfg && Date.now() - memoCfg.em < 20000) return memoCfg.cfg;
  const chave = chaveCfg(request);
  const hit = await caches.default.match(chave).catch(() => null);
  let cfg;
  if (hit) cfg = await hit.json();
  else {
    let row = null;
    try { row = await getRow(env, 'published'); } catch (e) { /* tabela ainda não criada */ }
    cfg = row ? JSON.parse(row.json) : await configDefault(env, request);
    const resp = new Response(JSON.stringify(cfg), { headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${CFG_TTL}` } });
    ctx.waitUntil(caches.default.put(chave, resp).catch(() => {}));
  }
  memoCfg = { cfg, em: Date.now() };
  return cfg;
}

async function limpaCacheConfig(request) {
  memoCfg = null;
  try { await caches.default.delete(chaveCfg(request)); } catch (e) { /* sem cache no workers.dev */ }
}

const escAttr = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* GTM carrega logo na abertura (não espera o window.load), com as conexões do Google e do Meta
   abertas cedo e o fbevents.js do Pixel (que o GTM injeta) já baixando em prioridade baixa. Medido
   em 20/10/2026 no domínio real: PageView do Meta de 1,8 s pra 1,1 s no 4G normal e de 5,5 s pra
   4,6 s no 4G lento, sem atrasar a capa no 4G normal. Quem fecha o quiz antes do PageView não vira
   visualização da página de destino no Meta. A UTMify fica depois do load pra não disputar banda.
   Nada disso carrega no localhost nem na prévia do admin (no localhost dá pra forçar com ?gtm=1).
   Robô declarado (webdriver ou user-agent de bot/pré-carregamento do Meta) também não carrega nada:
   sem isso o Pixel marcava PageView da onda de robô (20/10/2026: 1.482 eventos no quiz em 2 h contra
   472 sessões humanas). O filtro do GTM sozinho não resolve, porque só age depois do gtm.js carregar. */
function rastreioHtml(m) {
  const gtm = /^GTM-[A-Z0-9]{4,12}$/.test(m.gtmId || '') ? m.gtmId : '';
  const utmify = /^[a-f0-9]{24}$/i.test(m.utmifyPixelId || '') ? m.utmifyPixelId : '';
  const head = `<script>window.dataLayer=window.dataLayer||[];window.__lckTrk=true;(function(){var loc=location,d=document;` +
    `if(/[?&]preview=1/.test(loc.search))return;` +
    `if(/^(localhost|127\\.0\\.0\\.1|\\[::1\\])$/.test(loc.hostname)&&!/[?&]gtm=1/.test(loc.search))return;` +
    `if(navigator.webdriver||/bot|crawler|spider|crawling|headless|lighthouse|facebookexternalhit|facebot|meta-externalagent|meta-externalfetcher|preview|prerender/i.test(navigator.userAgent||''))return;` +
    (gtm ? `function lk(r,h,a){var l=d.createElement('link');l.rel=r;l.href=h;if(a){l.as=a;l.fetchPriority='low';}d.head.appendChild(l);}` +
      `lk('preconnect','https://www.googletagmanager.com');lk('preconnect','https://connect.facebook.net');lk('preconnect','https://www.facebook.com');` +
      `lk('preload','https://connect.facebook.net/en_US/fbevents.js','script');` +
      `(function(w,d,s,l,i){w[l]=w[l]||[];w[l].push({'gtm.start':new Date().getTime(),event:'gtm.js'});var f=d.getElementsByTagName(s)[0],j=d.createElement(s),dl=l!='dataLayer'?'&l='+l:'';j.async=true;j.src='https://www.googletagmanager.com/gtm.js?id='+i+dl;f.parentNode.insertBefore(j,f);})(window,document,'script','dataLayer','${gtm}');` : '') +
    (utmify ? `function ut(){window.pixelId='${utmify}';var u=d.createElement('script');u.src='https://cdn.utmify.com.br/scripts/pixel/pixel.js';u.async=true;u.defer=true;d.head.appendChild(u);}` +
      `if(d.readyState==='complete')ut();else window.addEventListener('load',ut);` : '') +
    `})();</script>`;
  const body = gtm ? `<noscript><iframe src="https://www.googletagmanager.com/ns.html?id=${gtm}" height="0" width="0" style="display:none;visibility:hidden"></iframe></noscript>` : '';
  return { head, body };
}

/* Sistema de testes A/B da gestão (gestao.leticiakratka.com.br, página "Quiz Caixa Livre").
   O sistema lê o título original no HTML servido e troca o texto do primeiro [data-lck-headline] /
   [data-lck-subheadline] quando sorteia B/C. Como a capa é montada pelo quiz.js, o título e o subtítulo
   originais vão escondidos no HTML (.lck-ab) e a capa usa o texto que estiver neles (ver abTexto no
   quiz.js). Anti-piscada e script ficam fora do localhost, da prévia do painel e de robô declarado,
   igual ao GTM. */
const TESTES_PAGINA = 'f44a80eb-4550-4eee-ae66-c8e5a496126b';
const semMarca = (s) => String(s || '').replace(/\*\*/g, '').replace(/\{\{\s*\w+\s*\}\}/g, '').trim();
function testesHead(m) {
  const pag = /^[a-f0-9-]{36}$/.test(m.testesPagina || '') ? m.testesPagina : TESTES_PAGINA;
  return `\n  <style>.lck-wait .cover-title,.lck-wait .cover-sub{visibility:hidden}</style>` +
    `\n  <script>(function(){var l=location,d=document;if(/[?&]preview=1/.test(l.search))return;` +
    `if(/^(localhost|127\\.0\\.0\\.1|\\[::1\\])$/.test(l.hostname)&&!/[?&]gtm=1/.test(l.search))return;` +
    `if(navigator.webdriver||/bot|crawler|spider|crawling|headless|lighthouse|facebookexternalhit|facebot|meta-externalagent|meta-externalfetcher|preview|prerender/i.test(navigator.userAgent||''))return;` +
    `d.documentElement.classList.add('lck-wait');setTimeout(function(){d.documentElement.classList.remove('lck-wait')},1500);` +
    `var s=d.createElement('script');s.src='https://gestao.leticiakratka.com.br/tracker.js';s.setAttribute('data-page','${pag}');s.defer=true;d.head.appendChild(s);})();</script>`;
}
function testesBody(capa) {
  if (capa.type !== 'cover') return '';
  return `<div class="lck-ab" hidden><h1 data-lck-headline>${escAttr(semMarca(capa.title))}</h1>` +
    (capa.subtitle ? `<p data-lck-subheadline>${escAttr(semMarca(capa.subtitle))}</p>` : '') + '</div>\n  ';
}

async function paginaQuiz(request, env, ctx) {
  const [cfg, tpl] = await Promise.all([
    configPublicado(env, request, ctx),
    env.ASSETS.fetch(new Request(new URL('/app.html', request.url))).then(async (r) => {
      const loc = r.headers.get('Location');
      if (r.status >= 300 && r.status < 400 && loc) r = await env.ASSETS.fetch(new Request(new URL(loc, request.url)));
      return r.text();
    })
  ]);
  const capa = (cfg.screens || [])[0] || {};
  /* robô declarado nem recebe o bloco de rastreio (o navegador tem o mesmo teste, mas aqui corta antes) */
  const trk = ROBO_UA.test(request.headers.get('User-Agent') || '') ? { head: '', body: '' } : rastreioHtml(cfg.meta || {});
  const cfgJs = JSON.stringify(configPublico(cfg)).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  const head =
    (capa.type === 'cover' && capa.image ? `<link rel="preload" as="image" href="${escAttr(capa.image)}" fetchpriority="high">\n  ` : '') +
    `<script>window.__CFG=${cfgJs};</script>\n  ` + trk.head + testesHead(cfg.meta || {});
  const html = tpl.replace('<!--QUIZ_HEAD-->', () => head).replace('<!--QUIZ_BODY-->', () => trk.body + testesBody(capa));
  return new Response(request.method === 'HEAD' ? null : html, {
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' }
  });
}

function autorizado(request, env) {
  const h = request.headers.get('Authorization') || '';
  const senha = h.startsWith('Bearer ') ? h.slice(7) : '';
  const certa = env.ADMIN_PASSWORD || '';
  if (!certa || senha.length !== certa.length) return false;
  let dif = 0;
  for (let i = 0; i < certa.length; i++) dif |= senha.charCodeAt(i) ^ certa.charCodeAt(i);
  return dif === 0;
}

function validaConfig(c) {
  if (!c || typeof c !== 'object') return 'config vazio';
  if (!Array.isArray(c.screens) || !c.screens.length) return 'sem telas';
  if (!c.meta || !c.result || !c.offer || !c.profiles) return 'faltam seções (meta, result, offer, profiles)';
  const ids = new Set();
  for (const s of c.screens) {
    if (!s.id || !s.type) return 'tela sem id ou tipo';
    if (ids.has(s.id)) return 'id de tela repetido: ' + s.id;
    ids.add(s.id);
  }
  for (const obrig of ['renda', 'nome', 'sobra', 'captura', 'analise']) if (!ids.has(obrig)) return 'tela obrigatória faltando: ' + obrig;
  return null;
}

/* ---------------- webhook do lead (CRM) ----------------
   O lead vai em JSON com os nomes de campo mais comuns de CRM (nome, email, telefone, fonte, respostas,
   utm_*), mais variações (whatsapp, origem, dados_formulario) pra servir sem ajuste na maioria das
   entradas. As respostas vão com o texto da pergunta, legíveis no CRM. URL, cabeçalho e token ficam só
   no servidor: nunca vão pra página pública (ver configPublico). */
const limpa = (s) => String(s || '').replace(/\*\*/g, '').replace(/\{\{\s*\w+\s*\}\}/g, '').replace(/\s+/g, ' ').trim();
function payloadCrm(cfg, lead, respostasPorTela, teste) {
  const m = (cfg && cfg.meta) || {}, porId = {};
  ((cfg && cfg.screens) || []).forEach((s) => { porId[s.id] = limpa(s.title || s.quote || s.id); });
  const respostas = {};
  Object.entries(respostasPorTela || {}).forEach(([id, v]) => { if (v !== '' && v != null) respostas[porId[id] || id] = String(v); });
  const fora = String(lead.whatsapp || '').charAt(0) === '+';   // número de fora já vem com o código do país
  const zap = String(lead.whatsapp || '').replace(/\D/g, '');
  const perfil = (cfg && cfg.profiles && cfg.profiles[lead.perfil]) || {};
  return {
    fonte: m.webhookFonte || 'Quiz Análise', origem: 'Quiz Análise Financeira', formulario: 'quiz_analise_cxl',
    nome: lead.nome || '', email: lead.email || '', telefone: !fora && zap.length >= 10 && zap.length <= 11 ? '55' + zap : zap, whatsapp: zap,
    utm_source: lead.utm_source || '', utm_medium: lead.utm_medium || '', utm_campaign: lead.utm_campaign || '',
    utm_content: lead.utm_content || '', utm_term: lead.utm_term || '',
    perfil: lead.perfil || '', perfil_nome: limpa(perfil.name), renda: lead.renda || '', sobra: lead.sobra || '',
    diferenca_mes: Number(lead.gap_mes) || 0, respostas, dados_formulario: respostas,
    pagina: lead.page || '', sessao: lead.sid || '', criado_em: lead.created_at || new Date().toISOString(), teste: !!teste
  };
}
function cabecalhosCrm(m) {
  const h = { 'Content-Type': 'application/json' };
  const nome = String(m.webhookHeader || '').trim(), valor = String(m.webhookToken || '').trim();
  if (nome && valor && /^[A-Za-z0-9-]{1,60}$/.test(nome)) h[nome] = valor;
  return h;
}
/* até 3 tentativas (0, 2 e 5 s); cada envio fica registrado em webhook_envios pro painel mostrar */
async function enviaCrm(env, url, m, payload) {
  let status = 0, resposta = '', ok = false, tent = 0;
  for (const espera of [0, 2000, 5000]) {
    if (espera) await new Promise((r) => setTimeout(r, espera));
    tent++;
    try {
      const r = await fetch(url, { method: 'POST', headers: cabecalhosCrm(m), body: JSON.stringify(payload), redirect: 'follow' });
      status = r.status; resposta = (await r.text()).slice(0, 600); ok = r.ok;
      if (ok || (status >= 400 && status < 500 && status !== 408 && status !== 429)) break;
    } catch (e) { status = 0; resposta = String(e && e.message || e).slice(0, 300); }
  }
  try {
    await env.DB.prepare('INSERT INTO webhook_envios (criado_em, teste, destino, status, ok, tentativas, resposta, email) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)')
      .bind(new Date().toISOString(), payload.teste ? 1 : 0, (() => { try { return new URL(url).host; } catch (e) { return ''; } })(), status, ok ? 1 : 0, tent, resposta, payload.email || '').run();
    await env.DB.prepare('DELETE FROM webhook_envios WHERE id NOT IN (SELECT id FROM webhook_envios ORDER BY id DESC LIMIT 200)').run();
  } catch (e) { /* registro é acessório */ }
  return { ok, status, tentativas: tent, resposta };
}
/* o que vai pra página pública (HTML e /api/config): sem nada do webhook */
function configPublico(cfg) {
  const meta = { ...((cfg && cfg.meta) || {}) };
  ['webhookUrl', 'webhookHeader', 'webhookToken', 'webhookFonte', 'webhookAtivo'].forEach((k) => delete meta[k]);
  return { ...cfg, meta };
}

/* período vindo do painel: ?from= e ?to= em ISO (UTC), "to" exclusivo. O painel converte o dia de
   Brasília em ISO, então "de 20/10 até 20/10" pega o dia 20 inteiro no horário daqui. */
const isoOk = (v) => (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(v || '') ? v : '');
function filtroLeads(url) {
  const conds = [], args = [];
  const q = corta(url.searchParams.get('q'), 80).trim();
  if (q) { const l = '%' + q + '%'; conds.push('(nome LIKE ? OR email LIKE ? OR whatsapp LIKE ? OR utm_campaign LIKE ? OR utm_medium LIKE ? OR utm_content LIKE ?)'); args.push(l, l, l, l, l, l); }
  const de = isoOk(url.searchParams.get('from')), ate = isoOk(url.searchParams.get('to'));
  if (de) { conds.push('created_at >= ?'); args.push(de); }
  if (ate) { conds.push('created_at < ?'); args.push(ate); }
  return { where: conds.length ? 'WHERE ' + conds.join(' AND ') : '', args };
}

/* robôs não entram no funil (o quiz também filtra do lado de lá). CORTE_ROBO: antes da correção de
   20/10/2026 a capa contava no carregamento, então sessão antiga que só tem a capa é quase toda robô
   ou pré-carregamento do Meta (502 de 521 nas primeiras horas de anúncio). Fica no banco, só não conta. */
const ROBO_UA = /bot|crawler|spider|crawling|headless|lighthouse|facebookexternalhit|facebot|meta-externalagent|meta-externalfetcher|preview|prerender/i;
const CORTE_ROBO = '2026-10-20T18:04:10.000Z';

/* vendas do quiz
   A fonte é a lista "eventos_eduzz" que o worker lck-tracking-meta-capi grava na KV TRACKING a cada
   venda da Eduzz (só leitura aqui). Essa lista guarda só as últimas 100 vendas, então cada venda é
   copiada pra tabela vendas do D1 do quiz (de hora em hora pelo cron e a cada abertura do funil) e
   nunca mais some. É venda do quiz a que bate em qualquer um destes:
   - o external_id (sha256 do sid) é de uma sessão do quiz;
   - a versão do teste A/B é de um teste do quiz (147cf977 = Teste Headline - Quiz Caixa Livre);
   - a campanha tem "QUIZ" no nome (a partir de 20/10/2026; antes disso [QUIZ] era o xQuiz). */
const QUIZ_DESDE = '2026-10-20T03:00:00.000Z';
const QUIZ_VERSOES = ['147cf977'];
async function sha256Hex(t) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
}
async function sincronizaVendas(env) {
  await ensureSchema(env);
  /* hash das sessões que ainda não têm (aos poucos, pra caber no limite de CPU) */
  const novas = (await env.DB.prepare('SELECT sid FROM sessions WHERE sid NOT IN (SELECT sid FROM sessao_hash) LIMIT 400').all()).results;
  if (novas.length) {
    const st = [];
    for (const r of novas) st.push(env.DB.prepare('INSERT OR IGNORE INTO sessao_hash (hash, sid) VALUES (?1, ?2)').bind(await sha256Hex(r.sid), r.sid));
    await env.DB.batch(st);
  }
  if (!env.TRACKING) return;
  let lista = [];
  try { lista = JSON.parse((await env.TRACKING.get('eventos_eduzz')) || '[]'); } catch (e) { return; }
  const st = [];
  for (const it of lista) {
    if (!it || it.ignorado || !it.invoice_id) continue;
    const ev = it.evento || {}, ud = ev.user_data || {};
    const ext = Array.isArray(ud.external_id) ? ud.external_id[0] : ud.external_id;
    st.push(env.DB.prepare('INSERT OR IGNORE INTO vendas (invoice, pago_em, valor, campanha, versao, ext, origem) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)').bind(
      String(it.invoice_id), it.montado_em || agora(), Number(ev.custom_data && ev.custom_data.value) || 0,
      corta(it.utms && it.utms.campaign, 300) || null, it.versao_pagina || null, ext || null, 'kv'));
  }
  if (st.length) await env.DB.batch(st);
}
/* sem cron (a conta grátis já usa os 5 permitidos): a cópia roda junto com as visitas do quiz, no
   máximo 1 vez a cada 30 min (trava no cache da Cloudflare). 100 vendas na KV duram semanas. */
async function sincronizaDeVezEmQuando(env, request) {
  try {
    const trava = new Request(new URL('/__sync-vendas', request.url).toString());
    if (await caches.default.match(trava)) return;
    await caches.default.put(trava, new Response('1', { headers: { 'Cache-Control': 'max-age=1800' } }));
    await sincronizaVendas(env);
  } catch (e) { console.error('sync vendas: ' + String(e).slice(0, 160)); }
}
async function vendasDoQuiz(env, desde, ate) {
  try { await sincronizaVendas(env); } catch (e) { console.error('sync vendas: ' + String(e).slice(0, 160)); }
  const ini = desde > QUIZ_DESDE ? desde : QUIZ_DESDE;
  const versoes = QUIZ_VERSOES.map((v) => "versao LIKE '" + v + "-%'").join(' OR ');
  const r = await env.DB.prepare(
    `SELECT COUNT(*) AS n, COALESCE(SUM(valor), 0) AS valor FROM vendas WHERE pago_em >= ?1 AND pago_em < ?2 AND (
       ext IN (SELECT hash FROM sessao_hash) OR ${versoes} OR campanha LIKE '%quiz%')`
  ).bind(ini, ate).first();
  return { n: r.n, valor: Math.round(r.valor * 100) / 100 };
}

function csvCampo(v) {
  const s = v == null ? '' : String(v);
  return /[",;\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(sincronizaVendas(env).catch((e) => console.error('cron vendas: ' + String(e).slice(0, 160))));
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const p = url.pathname;

    if (!p.startsWith('/api/')) {
      if (p === '/admin') return Response.redirect(new URL('/admin/', url), 301);
      if ((p === '/' || p === '/index.html') && (request.method === 'GET' || request.method === 'HEAD')) {
        ctx.waitUntil(sincronizaDeVezEmQuando(env, request));
        return paginaQuiz(request, env, ctx);
      }
      return env.ASSETS.fetch(request);
    }

    try {
      /* ---------------- públicas ---------------- */
      if (p === '/api/config' && request.method === 'GET') {
        return json(configPublico(await configPublicado(env, request, ctx)), 200, { 'Cache-Control': 'public, max-age=30' });
      }

      /* se o banco estiver fora (ex.: limite diário do plano), o lead ainda tem saída pelo webhook */
      let bancoOk = true;
      try { await ensureSchema(env); } catch (e) { bancoOk = false; }

      if (p === '/api/lead' && request.method === 'POST') {
        const d = await lerCorpo(request, 20000);
        /* número de fora chega com "+" na frente (código do país) e fica guardado assim, pra não
           ganhar um 55 errado no CRM nem no link do WhatsApp; celular do Brasil segue só dígitos */
        const zapBruto = corta(d.whatsapp, 20).trim(), zapDig = zapBruto.replace(/\D/g, '');
        const zap = zapBruto.charAt(0) === '+' ? '+' + zapDig : zapDig;
        const email = corta(d.email, 160).trim();
        if (zapDig.length < (zap.charAt(0) === '+' ? 8 : 10) || !/@/.test(email)) return json({ ok: false, erro: 'contato inválido' }, 400);
        const u = d.utm || {};
        const lead = {
          created_at: agora(), nome: corta(d.nome, 80), whatsapp: zap, email, perfil: corta(d.perfil, 4),
          renda: corta(d.renda, 60), sobra: corta(d.sobra, 80), gap_mes: Number(d.gap_mes) || 0,
          utm_source: corta(u.utm_source, 200), utm_medium: corta(u.utm_medium, 200), utm_campaign: corta(u.utm_campaign, 200),
          utm_content: corta(u.utm_content, 200), utm_term: corta(u.utm_term, 200), sid: corta(d.sid, 60), page: corta(d.page, 500),
          respostas: JSON.stringify(d.respostas || {}).slice(0, 8000)
        };
        let gravou = false, repetido = false;
        if (bancoOk) {
          try {
            /* o quiz reenvia quando a rede falha: mesma sessão + mesmo e-mail nas últimas 24h = já está salvo */
            const ja = lead.sid ? await env.DB.prepare(`SELECT 1 FROM leads WHERE sid = ?1 AND email = ?2 AND created_at >= ?3 LIMIT 1`)
              .bind(lead.sid, lead.email, new Date(Date.now() - 86400000).toISOString()).first() : null;
            if (ja) repetido = true;
            else {
              await env.DB.prepare(
                `INSERT INTO leads (created_at, nome, whatsapp, email, perfil, renda, sobra, gap_mes, utm_source, utm_medium, utm_campaign, utm_content, utm_term, sid, page, respostas)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)`
              ).bind(lead.created_at, lead.nome, lead.whatsapp, lead.email, lead.perfil, lead.renda, lead.sobra, lead.gap_mes,
                lead.utm_source, lead.utm_medium, lead.utm_campaign, lead.utm_content, lead.utm_term, lead.sid, lead.page, lead.respostas).run();
            }
            gravou = true;
          } catch (e) { /* cai no webhook abaixo */ }
        }
        if (repetido) return json({ ok: true, repetido: true });
        let cfgPub = null;
        try { cfgPub = await configPublicado(env, request, ctx); } catch (e) { }
        const mPub = (cfgPub && cfgPub.meta) || {}, hook = mPub.webhookUrl || '';
        const temHook = mPub.webhookAtivo === true && /^https:\/\//.test(hook);
        if (temHook) ctx.waitUntil(enviaCrm(env, hook, mPub, payloadCrm(cfgPub, lead, d.respostas || {}, false)));
        /* sem banco e sem webhook: 503 faz o quiz guardar o lead no aparelho e tentar de novo depois */
        if (!gravou && !temHook) return json({ ok: false, erro: 'não deu pra salvar agora' }, 503);
        return json({ ok: true, banco: gravou });
      }

      if (!bancoOk) return json({ erro: 'banco indisponível' }, 503);

      /* funil: o quiz manda a lista de telas da sessão; vira 1 linha por sessão (união com o que já tinha) */
      if (p === '/api/event' && request.method === 'POST') {
        const d = await lerCorpo(request, 6000);
        if (ROBO_UA.test(request.headers.get('User-Agent') || '')) return new Response(null, { status: 204 });
        const sid = corta(d.sid, 60);
        const passos = (Array.isArray(d.steps) ? d.steps : [d.step]).map((s) => corta(s, 60)).filter(Boolean).slice(0, 80);
        if (sid && passos.length) {
          const t = agora();
          await env.DB.prepare(
            `INSERT INTO sessions (sid, steps, created_at, updated_at) VALUES (?1, ?2, ?3, ?3)
             ON CONFLICT(sid) DO UPDATE SET updated_at = excluded.updated_at,
               steps = (SELECT json_group_array(value) FROM (SELECT value FROM json_each(sessions.steps) UNION SELECT value FROM json_each(excluded.steps)))`
          ).bind(sid, JSON.stringify(passos), t).run();
        }
        return new Response(null, { status: 204 });
      }

      /* ---------------- admin ---------------- */
      if (p.startsWith('/api/admin/')) {
        if (!env.ADMIN_PASSWORD) return json({ erro: 'ADMIN_PASSWORD não configurada no Worker' }, 500);
        if (!autorizado(request, env)) return json({ erro: 'senha inválida' }, 401);

        if (p === '/api/admin/login') return json({ ok: true });

        /* botão "Enviar lead de teste": usa o que está nos campos (sem publicar) e devolve a resposta do CRM */
        if (p === '/api/admin/webhook-teste' && request.method === 'POST') {
          const d = await lerCorpo(request, 400000); /* vem com o rascunho inteiro, pra usar as perguntas atuais */
          const url = String(d.url || '').trim();
          if (!/^https:\/\//.test(url)) return json({ erro: 'O endereço precisa começar com https://' }, 400);
          let cfgT = null;
          try { cfgT = d.config && d.config.screens ? d.config : await configPublicado(env, request, ctx); } catch (e) { }
          const m = { webhookHeader: d.header, webhookToken: d.token, webhookFonte: d.fonte };
          const zap = String(d.whatsapp || '').replace(/\D/g, '') || '00000000000';
          const respostasExemplo = {};
          ((cfgT && cfgT.screens) || []).forEach((s) => {
            if (s.options && s.options.length) respostasExemplo[s.id] = s.options[0].label;
            else if (s.type === 'statement') respostasExemplo[s.id] = 'SIM';
          });
          const lead = {
            created_at: agora(), nome: corta(d.nome, 80) || 'TESTE QUIZ (pode apagar)', email: corta(d.email, 160) || 'teste-quiz@exemplo.com', whatsapp: zap,
            perfil: 'R1', renda: 'De R$8 mil a R$12 mil', sobra: 'Nada, zera certinho', gap_mes: 3000,
            utm_source: 'teste', utm_medium: 'teste', utm_campaign: 'teste do webhook', utm_content: 'teste', utm_term: '', sid: 'teste-' + Date.now().toString(36), page: 'https://quiz.leticiakratka.com.br/'
          };
          const cfgFonte = { ...(cfgT || {}), meta: { ...((cfgT && cfgT.meta) || {}), webhookFonte: d.fonte } };
          const payload = payloadCrm(cfgFonte, lead, respostasExemplo, true);
          const r = await enviaCrm(env, url, m, payload);
          return json({ ...r, enviado: payload });
        }

        if (p === '/api/admin/webhook-envios' && request.method === 'GET') {
          const { results } = await env.DB.prepare('SELECT criado_em, teste, destino, status, ok, tentativas, resposta, email FROM webhook_envios ORDER BY id DESC LIMIT 30').all();
          return json({ items: results });
        }

        if (p === '/api/admin/config' && request.method === 'GET') {
          const [draft, pub] = await Promise.all([getRow(env, 'draft'), getRow(env, 'published')]);
          const def = (!draft || !pub) ? await configDefault(env, request) : null;
          return json({
            draft: draft ? JSON.parse(draft.json) : (pub ? JSON.parse(pub.json) : def),
            draftUpdatedAt: draft ? draft.updated_at : null,
            published: pub ? JSON.parse(pub.json) : null,
            publishedAt: pub ? pub.updated_at : null
          });
        }

        if (p === '/api/admin/config' && request.method === 'PUT') {
          const cfg = await lerCorpo(request);
          const erro = validaConfig(cfg);
          if (erro) return json({ erro }, 400);
          const t = agora();
          await env.DB.prepare('INSERT INTO quiz_config (id, json, updated_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at')
            .bind('draft', JSON.stringify(cfg), t).run();
          return json({ ok: true, draftUpdatedAt: t });
        }

        if (p === '/api/admin/publish' && request.method === 'POST') {
          const d = await lerCorpo(request, 2000).catch(() => ({}));
          const draft = await getRow(env, 'draft');
          if (!draft) return json({ erro: 'não há rascunho salvo' }, 400);
          const erro = validaConfig(JSON.parse(draft.json));
          if (erro) return json({ erro }, 400);
          const t = agora();
          await env.DB.batch([
            env.DB.prepare('INSERT INTO quiz_config (id, json, updated_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at').bind('published', draft.json, t),
            env.DB.prepare('INSERT INTO config_history (json, published_at, note) VALUES (?, ?, ?)').bind(draft.json, t, corta(d.note, 200)),
            env.DB.prepare('DELETE FROM config_history WHERE id NOT IN (SELECT id FROM config_history ORDER BY id DESC LIMIT 30)')
          ]);
          await limpaCacheConfig(request);
          return json({ ok: true, publishedAt: t });
        }

        if (p === '/api/admin/history' && request.method === 'GET') {
          const { results } = await env.DB.prepare('SELECT id, published_at, note FROM config_history ORDER BY id DESC LIMIT 30').all();
          return json({ items: results });
        }

        if (p === '/api/admin/restore' && request.method === 'POST') {
          const id = Number(url.searchParams.get('id'));
          const row = await env.DB.prepare('SELECT json FROM config_history WHERE id = ?').bind(id).first();
          if (!row) return json({ erro: 'versão não encontrada' }, 404);
          const t = agora();
          await env.DB.prepare('INSERT INTO quiz_config (id, json, updated_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at').bind('draft', row.json, t).run();
          return json({ ok: true, draft: JSON.parse(row.json), draftUpdatedAt: t });
        }

        if (p === '/api/admin/leads' && request.method === 'GET') {
          const page = Math.max(1, Number(url.searchParams.get('page')) || 1), size = 50;
          const { where, args } = filtroLeads(url);
          const total = await env.DB.prepare(`SELECT COUNT(*) AS n FROM leads ${where}`).bind(...args).first();
          const { results } = await env.DB.prepare(`SELECT id, created_at, nome, whatsapp, email, perfil, renda, sobra, gap_mes, utm_source, utm_campaign, utm_medium, utm_content, respostas FROM leads ${where} ORDER BY id DESC LIMIT ${size} OFFSET ${(page - 1) * size}`).bind(...args).all();
          const porPerfil = await env.DB.prepare(`SELECT perfil, COUNT(*) AS n FROM leads ${where} GROUP BY perfil`).bind(...args).all();
          return json({ total: total.n, page, size, items: results, porPerfil: porPerfil.results });
        }

        if (p === '/api/admin/leads.csv' && request.method === 'GET') {
          const { where, args } = filtroLeads(url);
          const { results } = await env.DB.prepare(`SELECT created_at, nome, whatsapp, email, perfil, renda, sobra, gap_mes, utm_source, utm_medium, utm_campaign, utm_content, utm_term, respostas FROM leads ${where} ORDER BY id DESC LIMIT 20000`).bind(...args).all();
          const cab = ['data', 'nome', 'whatsapp', 'email', 'perfil', 'renda', 'sobra', 'diferenca_mes', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'respostas'];
          const linhas = results.map((r) => [r.created_at, r.nome, r.whatsapp, r.email, r.perfil, r.renda, r.sobra, r.gap_mes, r.utm_source, r.utm_medium, r.utm_campaign, r.utm_content, r.utm_term, r.respostas].map(csvCampo).join(';'));
          return new Response('﻿' + [cab.join(';'), ...linhas].join('\n'), {
            headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="leads-quiz-analise-cxl.csv"', 'Cache-Control': 'no-store' }
          });
        }

        if (p === '/api/admin/funnel' && request.method === 'GET') {
          const dias = Math.min(3650, Math.max(1, Number(url.searchParams.get('days')) || 30));
          const desde = isoOk(url.searchParams.get('from')) || new Date(Date.now() - dias * 86400000).toISOString();
          const ate = isoOk(url.searchParams.get('to')) || '9999-12-31T00:00:00.000Z';
          /* sessões novas (tabela sessions, lista de telas em JSON) + histórico antigo (events, 1 linha por tela) */
          const { results } = await env.DB.prepare(
            `SELECT step, COUNT(DISTINCT sid) AS n FROM (
               SELECT sid, step FROM events WHERE created_at >= ?1 AND created_at < ?2
                 AND sid IN (SELECT sid FROM events GROUP BY sid HAVING COUNT(*) > 1)
               UNION ALL
               SELECT s.sid AS sid, j.value AS step FROM sessions s, json_each(s.steps) j WHERE s.created_at >= ?1 AND s.created_at < ?2
                 AND NOT (s.steps = '["capa"]' AND s.created_at < ?3)
             ) GROUP BY step`
          ).bind(desde, ate, CORTE_ROBO).all();
          const leads = await env.DB.prepare('SELECT COUNT(*) AS n FROM leads WHERE created_at >= ?1 AND created_at < ?2').bind(desde, ate).first();
          const vendas = await vendasDoQuiz(env, desde, ate);
          return json({ days: dias, steps: results, leads: leads.n, vendas });
        }

        return json({ erro: 'rota não encontrada' }, 404);
      }

      return json({ erro: 'rota não encontrada' }, 404);
    } catch (e) {
      return json({ erro: String(e && e.message || e) }, 500);
    }
  }
};
