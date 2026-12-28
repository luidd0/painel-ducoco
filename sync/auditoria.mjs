// Auditoria GPS x atuação em loja (Ducoco SP) -> Firestore "painel/auditoria_gps".
// Fonte: BI da Rock-at (somente leitura): pdvq_visitas (check-in/out manual x automático, coordenada do check-in,
// fotos de check-in/out, tempo em loja) + pdvq_base_pdvs (coordenada cadastrada da loja).
// Período: hoje e os 13 dias anteriores (a página mostra 7 dias e compara cada dia com o mesmo dia da semana anterior).
// Regras (decididas em 24/12/2026):
//  Raio: até 200 m = dentro · 200–500 m = zona cinza (não acusa sozinho) · acima de 500 m = fora.
//  Check-in na loja anterior: check-in a até 200 m da loja da visita anterior do dia e fora do raio da loja atual.
//  GPS fixo: a mesma coordenada (10+ casas decimais, texto idêntico) em 3+ check-ins do promotor.
//  Check-in remoto recorrente: a mais de 2 km da loja e a até 300 m de outro check-in remoto do mesmo promotor.
//  Pouco tempo pelo GPS: tempo automático < 50% do manual = atenção; < 25% = crítico (só com entrada e saída automáticas).
//  A view traz só a LATITUDE do check-in: a distância usada é a mínima (norte-sul); pega quem está longe, nunca acusa por engano.
//  Sem detecção automática: a Rock-at não registrou entrada/saída automática (GPS) na loja, só a marcação manual.
//  Cadastro: coordenada da loja zerada ou a mais de 50 km do check-in = cadastro inválido; check-ins de 2+ promotores
//  diferentes concordando entre si (até 150 m) e longe do cadastro = provável cadastro errado. Nesses casos a distância
//  não acusa o promotor (vira observação).
//  Fotos (revisto em 24/12/2026 com o Luiz): sem foto = CRÍTICO, salvo visita de hoje com menos de 90 min (aguardando sincronização).
//  Escura, cor sólida (lente tapada) ou tremida = errada (automático, crítico). O resto passa pela IA gratuita (CLIP, comparada com o book):
//  IA marca correta/incorreta pelo padrão em config/padrao_fotos (book de fotos boas); incorreta pela IA = atenção; revisão humana
//  no painel (config/revisao_fotos) vale sobre tudo: incorreta confirmada = crítico, correta = ok.
//  Pesquisas: pdvq_atividades por visita (respondidas / previstas), para mostrar 9/9, 7/9...
// Duas auditorias separadas na mesma leitura:
//  GPS (onde a pessoa estava): latitude do check-in x loja, entrada/saída automática, tempo pelo GPS, GPS fixo, remoto, cadastro.
//  Check-in e check-out (como marcou): horários x jornada (atraso após 07:40; saída 30+ min antes do fim: 16h, sáb 11h),
//   sequência do dia com o deslocamento entre lojas (coordenadas do cadastro): check-in antes de fechar a anterior,
//   check-out e check-in no mesmo minuto em lojas distantes, deslocamento impossível (>80 km/h), visita curta (<20 min),
//   visita sem check-out, marcação fora do horário, e as fotos de check-in/out.
// Lojas são identificadas pelo NOME.
import pg from "pg";
import sharp from "sharp";
import { initializeApp, cert, getApps } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

import { ESCOPO, SUF, BR, ufIs, grava, le } from "./escopo.mjs";
const DIAS = 14, R_DENTRO = 200, R_CINZA = 500, MAX_FOTOS_POR_RODADA = 160, MAX_IA_POR_RODADA = 80, IA_MODELO = "CLIP ViT-B/32 (gratuita)";
const semAc = s => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "");
const chave = s => semAc(s).toUpperCase().replace(/\s+-\s+(SP|AC|AL|AM|AP|BA|CE|DF|ES|GO|MA|MG|MS|MT|PA|PB|PE|PI|PR|RJ|RN|RO|RR|RS|SC|SE|TO)\s*$/, "").replace(/\s+/g, " ").trim();
const hoje = new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);
const ini = new Date(Date.parse(hoje + "T12:00:00Z") - (DIAS - 1) * 864e5).toISOString().slice(0, 10);
const hv = (a, b, c, d) => { if ([a, b, c, d].some(v => v == null || !isFinite(v))) return null; const t = Math.PI / 180, x = Math.sin((c - a) * t / 2) ** 2 + Math.cos(a * t) * Math.cos(c * t) * Math.sin((d - b) * t / 2) ** 2; return Math.round(2 * 6371000 * Math.asin(Math.sqrt(x))); };
const min = s => { const m = /(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(String(s || "")); return m ? +m[1] * 60 + +m[2] + (+m[3] || 0) / 60 : null; };
const hm = s => { const m = /(\d{1,2}):(\d{2})/.exec(String(s || "")); return m ? m[1].padStart(2, "0") + ":" + m[2] : null; };
// coordenada do check-in: o campo pode vir "lat,lng", "lat lng" ou só a latitude; guarda também o texto (para GPS fixo)
const coord = s => { const n = String(s || "").match(/-?\d+(?:\.\d+)?/g) || []; const f = n.map(Number).filter(v => isFinite(v) && v !== 0);
  const dec = Math.max(0, ...n.slice(0, 2).map(x => (x.split(".")[1] || "").length));
  if (f.length >= 2 && Math.abs(f[0]) <= 90 && Math.abs(f[1]) <= 180) return { la: f[0], lo: f[1], txt: String(s).trim(), dec };
  if (f.length === 1 && Math.abs(f[0]) <= 90) return { la: f[0], lo: null, so_lat: true, txt: String(s).trim(), dec }; // a view só traz a latitude
  return { la: null, lo: null, txt: String(s || "").trim(), n: f.length }; };

if (!getApps().length) initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
const fsdb = getFirestore();
const db = new pg.Client({ host: process.env.DB_HOST, port: +(process.env.DB_PORT || 5432), database: process.env.DB_NAME,
  user: process.env.DB_USER, password: process.env.DB_PASSWORD, ssl: { rejectUnauthorized: false }, connectionTimeoutMillis: 15000, statement_timeout: 120000 });
await db.connect();
await db.query("begin transaction read only");
const VS = (await db.query(`select visita_id id, pdv_uf_sigla::text uf, colaborador_nome nome, setor, colaborador_superior sup, colaborador_ativo ativo, pdv_nome loja, pdv_cidade cidade,
  pdv_endereco ender, pdv_numero num, pdv_bairro bairro, pdv_cep cep, visita_data::text d, visita_status st, visita_tipo_check_in tipo, visita_fora_roteiro fora,
  nullif(visita_check_in_manual,'') ci, nullif(visita_check_out_manual,'') co, nullif(visita_check_in_automatico,'') cia, nullif(visita_check_out_automatico,'') coa,
  nullif(visita_tempo_loja_manual,'') tlm, nullif(visita_tempo_loja_automatico,'') tla, check_in_latitude gps,
  nullif(visita_foto_check_in,'') fci, nullif(visita_foto_check_out,'') fco, visita_justificativa_motivo motivo
  from public.pdvq_visitas where ambiente_nome='DUCOCO' and ${ufIs("pdv_uf_sigla")} and visita_data between $1::date and $2::date`, [ini, hoje])).rows;
const PDV = (await db.query(`select nome, latitude la, longitude lo from public.pdvq_base_pdvs where ${ufIs("uf")}`)).rows;
// pesquisas por visita (formulários do dia na loja): respondidas x previstas
const ATI = (await db.query(`select colaborador nome, pdv_nome loja, visita_data::text d, formulario_nome f, tarefa_status s
  from public.pdvq_atividades where ambiente_nome='DUCOCO' and ${ufIs("pdv_uf_sigla")} and visita_data between $1::date and $2::date`, [ini, hoje])).rows;
await db.query("rollback"); await db.end();

const PQK = {}; for (const a of ATI) { const k = a.nome + "|" + chave(a.loja) + "|" + a.d, x = (PQK[k] ||= { t: 0, r: 0, f: [] }); x.t++;
  if (/^sim/i.test(a.s || "")) x.r++; else { const m = semAc(a.f || "").toUpperCase().match(/-\s*(\w+)\s*-\s*(.+?)\s*\(/); x.f.push(m ? (m[1][0] + m[1].slice(1).toLowerCase()) + " · " + m[2][0] + m[2].slice(1).toLowerCase() : String(a.f || "").slice(0, 40)); } }
const LJ = {}; for (const p of PDV) { const la = +p.la, lo = +p.lo; LJ[chave(p.nome)] = { la: isFinite(la) && la ? la : null, lo: isFinite(lo) && lo ? lo : null }; }
// só visitas com check-in (as demais não têm GPS para auditar); promotores ativos e fora vagas
const V = VS.filter(v => v.ci && !/^CONTRATAR/i.test(v.nome || "")).map(v => ({ ...v, k: chave(v.loja), g: coord(v.gps) }));
const fmt = { dois: V.filter(v => v.g.lo != null).length, so_lat: V.filter(v => v.g.so_lat).length, vazio: V.filter(v => v.g.la == null).length };

// ---------- fotos: análise automática (escura, cor sólida, tremida), com cache por URL ----------
const cacheDoc = fsdb.doc("painel/auditoria_fotos" + SUF);
const C = JSON.parse((await le(fsdb, "painel/auditoria_fotos" + SUF)) || "{}");
const urls = [...new Set([...V].sort((a, b) => b.d.localeCompare(a.d)).flatMap(v => [v.fci, v.fco]).filter(Boolean))].filter(u => !C[u]); // mais recentes primeiro
async function analisa(u) {
  try {
    const r = await fetch(u, { signal: AbortSignal.timeout(20000) }); if (!r.ok) return { e: r.status };
    const buf = Buffer.from(await r.arrayBuffer());
    const { data, info } = await sharp(buf).rotate().resize(96, 128, { fit: "inside" }).greyscale().raw().toBuffer({ resolveWithObject: true });
    const n = data.length, W = info.width, H = info.height; let s = 0, s2 = 0; for (const x of data) { s += x; s2 += x * x; }
    const m = s / n, sd = Math.sqrt(Math.max(0, s2 / n - m * m)); let lap = 0, k = 0;
    for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) { const i = y * W + x, v = 4 * data[i] - data[i - 1] - data[i + 1] - data[i - W] - data[i + W]; lap += v * v; k++; }
    const st = await sharp(buf).resize(32, 32, { fit: "inside" }).stats();
    const sat = st.channels.length >= 3 ? Math.round(Math.max(...st.channels.slice(0, 3).map(c => c.mean)) - Math.min(...st.channels.slice(0, 3).map(c => c.mean))) : 0;
    return { l: Math.round(m), s: Math.round(sd), b: Math.round(lap / (k || 1)), c: sat };
  } catch (e) { return { e: String(e.name || e).slice(0, 20) }; }
}
let feitas = 0; const fila = urls.slice(0, MAX_FOTOS_POR_RODADA);
await Promise.all(Array.from({ length: 4 }, async () => { while (fila.length) { const u = fila.shift(); C[u] = { ...(await analisa(u)), t: hoje }; feitas++; } }));
for (const u of Object.keys(C)) if (C[u].t < ini) delete C[u]; // cache só do período
// ---------- IA: foto correta x incorreta pelo padrão (book de fotos boas em config/padrao_fotos) ----------
const ini7 = new Date(Date.parse(hoje + "T12:00:00Z") - 6 * 864e5).toISOString().slice(0, 10);
const PADRAO_PADRAO = "Check-in: foto tirada na chegada, mostrando a loja (fachada com o nome, entrada ou o interior da loja/área de vendas). " +
  "Check-out: foto tirada na saída, mostrando a loja ou a área trabalhada (gôndola, ponto extra, produtos Ducoco/Frooty/NotCo). " +
  "Incorreta: carro, rua, estacionamento sem a loja, chão, céu, parede, roupa/uniforme, selfie sem a loja, tela de celular, foto escura ou sem conteúdo.";
const padDoc = await fsdb.doc("config/padrao_fotos").get(), PAD = padDoc.exists ? padDoc.data() : {};
const PADRAO = String(PAD.texto || PADRAO_PADRAO), PADV = PAD.versao || 0;
const revDoc = await fsdb.doc("config/revisao_fotos").get(), REV = revDoc.exists ? revDoc.data() : {};
const tipoUrl = {}, diaUrl = {}; for (const v of V) { if (v.fci) { tipoUrl[v.fci] ||= "check-in"; diaUrl[v.fci] = v.d; } if (v.fco) { tipoUrl[v.fco] ||= "check-out"; diaUrl[v.fco] = v.d; } }
let iaFeitas = 0, iaErro = "";
// IA GRATUITA (CLIP, código aberto, roda aqui no GitHub Actions): compara cada foto com o book (config/padrao_fotos, treinado no repositório privado)
const IA_ATIVA = !!(PAD.book && PAD.txt && PAD.limite);
if (IA_ATIVA) {
  try {
    const { env, AutoProcessor, CLIPVisionModelWithProjection, RawImage } = await import("@huggingface/transformers");
    env.cacheDir = new URL("./.modelos", import.meta.url).pathname;
    const f32 = b => { const x = Buffer.from(b, "base64"); return new Float32Array(x.buffer, x.byteOffset, x.length / 4); };
    const D = PAD.dim, fb = f32(PAD.book), ft = f32(PAD.txt), fn = PAD.neg ? f32(PAD.neg) : new Float32Array(0);
    const NG = Array.from({ length: fn.length / D }, (_, i) => fn.subarray(i * D, (i + 1) * D));
    const BK = Array.from({ length: fb.length / D }, (_, i) => fb.subarray(i * D, (i + 1) * D)), TX = Array.from({ length: ft.length / D }, (_, i) => ft.subarray(i * D, (i + 1) * D));
    const ROT = PAD.rotulos, LIM = PAD.limite;
    const proc = await AutoProcessor.from_pretrained(PAD.modelo), vis = await CLIPVisionModelWithProjection.from_pretrained(PAD.modelo, { dtype: PAD.dtype || "q8" });
    const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
    const iaFoto = async u => {
      const r = await fetch(u, { signal: AbortSignal.timeout(20000) }); if (!r.ok) throw new Error("foto " + r.status);
      const jpg = await sharp(Buffer.from(await r.arrayBuffer())).rotate().resize(384, 384, { fit: "inside" }).jpeg({ quality: 80 }).toBuffer();
      const im = await RawImage.fromBlob(new Blob([jpg], { type: "image/jpeg" }));
      const { image_embeds } = await vis(await proc(im)); const e = image_embeds.data; let n = 0; for (const x of e) n += x * x; n = Math.sqrt(n) || 1;
      const en = Float32Array.from(e, x => x / n);
      const lg = TX.map(t => 100 * dot(en, t)), m = Math.max(...lg), ex = lg.map(x => Math.exp(x - m)), S = ex.reduce((a, b) => a + b, 0), pr = ex.map(x => x / S);
      const pok = ROT.reduce((a, r, i) => a + (r[0] === "ok" ? pr[i] : 0), 0); let bi = -1, bp = -1; ROT.forEach((r, i) => { if (r[0] !== "ok" && pr[i] > bp) { bp = pr[i]; bi = i; } });
      let kp = -1; for (const b of BK) kp = Math.max(kp, dot(en, b));
      let kn = 0; if (NG.length) { kn = -1; for (const b of NG) kn = Math.max(kn, dot(en, b)); }
      // v2 (book + suas marcações): peso × (P(letreiro) − 0,5) + (semelhança com as boas − com as ruins) > corte
      const ok = LIM.modo === "v2" ? LIM.a * (pok - 0.5) + (kp - kn) > LIM.t : (pok >= LIM.pok || kp >= LIM.knn);
      return { ok, mot: ok ? "letreiro/fachada da loja" : "parece " + ROT[bi][1], v: PADV };
    };
    const autoErr = f => f && !f.e && (f.l < 35 || f.s < 14 || f.b < 60);
    const fa = Object.keys(tipoUrl).filter(u => C[u] && !C[u].e && !autoErr(C[u]) && (!C[u].ia || C[u].ia.v !== PADV) && (diaUrl[u] || "") >= ini7)
      .sort((a, b) => (diaUrl[b] || "").localeCompare(diaUrl[a] || "")).slice(0, MAX_IA_POR_RODADA); // mais recentes primeiro
    for (const u of fa) { try { C[u].ia = await iaFoto(u); iaFeitas++; } catch (e) { iaErro = String(e.message || e).slice(0, 40); } }
  } catch (e) { iaErro = "modelo: " + String(e.message || e).slice(0, 40); }
}
const agoraMin = (() => { const b = new Date(Date.now() - 3 * 3600e3); return b.getUTCHours() * 60 + b.getUTCMinutes(); })();
// st: ok | erro | ausente | aguardando | revisar · por: humano | ia | auto
const fotoSt = (u, v, k) => {
  const rv = REV[v.id + "_" + k];
  if (!u) { const ref = min(k === "in" ? v.ci : (v.co || v.ci)); if (v.d === hoje && ref != null && agoraMin - ref < 90) return { st: "aguardando", mot: "Aguardando sincronização da foto" };
    return { st: "ausente", mot: "Sem foto" }; }
  if (rv && (rv.s === "ok" || rv.s === "x")) return { st: rv.s === "ok" ? "ok" : "erro", mot: rv.s === "ok" ? "Correta (revisada)" : "Incorreta (revisada)" + (rv.m ? ": " + rv.m : ""), url: u, por: "humano" };
  const f = C[u]; if (!f) return { st: "revisar", mot: "Análise pendente", url: u };
  if (f.e) return { st: "revisar", mot: "Não foi possível abrir a foto", url: u };
  if (f.l < 35) return { st: "erro", mot: "Foto escura/preta", url: u, por: "auto" };
  if (f.s < 14) return { st: "erro", mot: f.c > 60 ? "Lente tapada (cor sólida)" : "Imagem sem conteúdo (cor sólida)", url: u, por: "auto" };
  if (f.b < 60) return { st: "erro", mot: "Foto tremida/borrada", url: u, por: "auto" };
  if (f.ia && f.ia.v === PADV) return { st: f.ia.ok ? "ok" : "erro", mot: (f.ia.ok ? "Correta pela IA" : "Incorreta pela IA") + (f.ia.mot ? ": " + f.ia.mot : ""), url: u, por: "ia" };
  return { st: "revisar", mot: "Aguardando análise da IA", url: u };
};

// ---------- regras ----------
const cnt = {}; for (const v of V) if (v.g.la != null && v.g.dec >= 10) { const c = v.nome + "|" + v.g.txt; cnt[c] = (cnt[c] || 0) + 1; }
for (const v of V) { const p = LJ[v.k]; v.p = p || { la: null, lo: null };
  v.dci = v.g.lo != null && p && p.la != null ? hv(p.la, p.lo, v.g.la, v.g.lo) : null;
  v.dmin = v.dci == null && v.g.so_lat && p && p.la != null ? Math.round(Math.abs(v.g.la - p.la) * 111320) : null; } // distância mínima (só norte-sul)
// cadastro: inválido / provável errado (2+ promotores concordando)
const CAD = {}; const porLoja = {}; for (const v of V) if (v.dci != null) (porLoja[v.k] ||= []).push(v);
for (const v of V) if (v.dmin != null && v.dmin > 50000) CAD[v.k] = { tipo: "invalido" };
for (const [k, L] of Object.entries(porLoja)) {
  if (L.some(v => v.dci > 50000)) { CAD[k] = { tipo: "invalido" }; continue; }
  const far = L.filter(v => v.dci > R_DENTRO);
  const ag = far.filter(x => far.some(y => y.nome !== x.nome && hv(x.g.la, x.g.lo, y.g.la, y.g.lo) <= 150));
  if (ag.length >= 2) CAD[k] = { tipo: "provavel", m: Math.round(ag.reduce((t, v) => t + v.dci, 0) / ag.length) };
}
for (const v of V) if (v.p.la == null && v.g.la != null) CAD[v.k] ||= { tipo: "sem_coord" };
// cadastro provável pela latitude: 2+ promotores com latitudes concordando (até 150 m) e longe da loja
for (const [k, L] of Object.entries(V.filter(v => v.dmin != null && !CAD[v.k]).reduce((o, v) => ((o[v.k] ||= []).push(v), o), {}))) {
  const far = L.filter(v => v.dmin > R_DENTRO), ag = far.filter(x => far.some(y => y.nome !== x.nome && Math.abs(x.g.la - y.g.la) * 111320 <= 150));
  if (ag.length >= 2) CAD[k] = { tipo: "provavel", m: Math.round(ag.reduce((t, v) => t + v.dmin, 0) / ag.length) }; }
const porDia = {}; for (const v of V) (porDia[v.nome + "|" + v.d] ||= []).push(v);
for (const L of Object.values(porDia)) L.sort((a, b) => (min(a.ci) ?? 0) - (min(b.ci) ?? 0)).forEach((v, i) => { v.ordem = i + 1; v.ant = L[i - 1] || null; });
const G = ["ok", "observacao", "atencao", "critico"];
const faixa = d => d == null ? "sem_gps" : d <= R_DENTRO ? "dentro" : d <= R_CINZA ? "cinza" : "fora";
const fm = m => m == null ? "sem GPS" : m >= 1000 ? (m / 1000).toFixed(1).replace(".", ",") + " km" : m + " m";
const out = V.map(v => {
  const A = []; const add = (g, cod, txt) => A.push([g, cod, txt]);
  const cad = CAD[v.k], fx = v.dci != null ? faixa(v.dci) : v.dmin != null ? (v.dmin > R_CINZA ? "fora" : v.dmin > R_DENTRO ? "cinza" : "lat_ok") : "sem_gps";
  if (v.g.la == null) add(2, "ci_sem_gps", "Check-in sem coordenada de GPS");
  else if (cad) add(1, "cadastro", cad.tipo === "invalido" ? "Coordenada da loja inválida no cadastro: distância não avaliável" : cad.tipo === "sem_coord" ? "Loja sem coordenada no cadastro" : `Provável coordenada errada no cadastro (check-ins de promotores diferentes concordam a ~${fm(cad.m)})`);
  else if (fx === "fora" && v.dci != null) add(3, "ci_fora", `Check-in a ${fm(v.dci)} da loja`);
  else if (v.dmin != null && v.dmin > R_CINZA) add(3, "ci_fora", `Check-in a no mínimo ${fm(v.dmin)} da loja (pela latitude)`);
  else if (v.dmin != null && v.dmin > R_DENTRO) add(1, "ci_cinza", `Check-in a no mínimo ${fm(v.dmin)} da loja (zona cinza, pela latitude)`);
  else if (fx === "cinza") add(1, "ci_cinza", `Check-in na zona cinza (${fm(v.dci)})`);
  const completa = /complet/i.test(v.st || "");
  // Tipo de check-in/out "Manual" na Rock-at = marcou fora do raio da loja (o GPS não confirmou). Validado em 28/12/2026:
  // 100% dos check-ins "Manual" estão sem entrada automática; pela latitude, 61% (SP) e 72% (BR) deles estão claramente fora da loja, contra 13–17% dos "Manual + GPS".
  // Entrada e saída fora do raio = crítico; só uma das duas = atenção.
  const entFora = !v.cia, saiFora = completa && !!v.co && !v.coa, gR = entFora && saiFora ? 3 : 2;
  if (entFora) add(gR, "sem_auto_in", `Entrada fora do raio da loja: check-in "Manual" na Rock-at (o GPS não confirmou a presença)${saiFora ? "; a saída também" : ""}`);
  if (saiFora) add(gR, "sem_auto_out", `Saída fora do raio da loja: check-out "Manual" na Rock-at (o GPS não confirmou a presença)${entFora ? "; a entrada também" : ""}`);
  const tm = min(v.tlm), ta = min(v.tla);
  if (v.cia && v.coa && tm != null && ta != null && tm >= 30 && ta < tm * 0.5)
    add(ta < tm * 0.25 ? 3 : 2, "tempo_gps_baixo", `Pelo GPS ficou ${hm(v.tla) || Math.round(ta) + " min"} na loja, contra ${hm(v.tlm)} marcado (${Math.round(100 * ta / tm)}%)`);
  const dAnt = v.ant && v.ant.p.la != null && v.g.la != null ? (v.g.lo != null ? hv(v.ant.p.la, v.ant.p.lo, v.g.la, v.g.lo) : Math.round(Math.abs(v.g.la - v.ant.p.la) * 111320)) : null;
  const dAqui = v.dci ?? v.dmin;
  if (dAnt != null && dAqui != null && dAqui > R_CINZA && !cad && dAnt <= (v.g.lo != null ? R_DENTRO : 100) && v.ant.k !== v.k)
    add(3, "troca_loja", `Check-in feito ainda na loja anterior (${v.ant.loja.replace(/ - [A-Z]{2}$/, "")})`);
  if (v.g.la != null && v.g.dec >= 10 && cnt[v.nome + "|" + v.g.txt] >= 3) add(3, "coord_identica", `Coordenada idêntica repetida em ${cnt[v.nome + "|" + v.g.txt]} check-ins: GPS fixo/falso`);
  if (dAqui != null && dAqui > 2000 && !cad) { const o = V.filter(x => x !== v && x.nome === v.nome && x.k !== v.k && (x.dci ?? x.dmin) > 2000 && x.g.la != null && Math.abs(x.g.la - v.g.la) * 111320 <= 150 && (x.g.lo == null || v.g.lo == null || hv(x.g.la, x.g.lo, v.g.la, v.g.lo) <= 300)).length;
    if (o) add(3, "remoto_recorrente", `Check-in a ${v.dci != null ? "" : "no mínimo "}${fm(dAqui)} da loja, do mesmo ponto (latitude) usado em ${o} check-in(s) de outras lojas (confirmar endereço da loja)`); }
  // ---------- check-in e check-out ----------
  const ci = min(v.ci), co = min(v.co), dow = new Date(v.d + "T12:00:00Z").getUTCDay(), fimJ = dow === 6 ? 11 * 60 : 16 * 60;
  const dia = porDia[v.nome + "|" + v.d], ult = dia[dia.length - 1] === v;
  if (v.ordem === 1 && ci != null && ci > 7 * 60 + 40) add(1, "cc_atraso", `1º check-in do dia às ${hm(v.ci)} (jornada 07h, tolerância 07:40)`);
  if (ult && co != null && co < fimJ - 30 && v.d < hoje) add(1, "cc_saida_cedo", `Último check-out do dia às ${hm(v.co)} (jornada até ${fimJ / 60}h)`);
  if (ci != null && (ci < 6 * 60 || ci > 18 * 60)) add(1, "cc_horario", `Check-in fora do horário (${hm(v.ci)})`);
  if (ci != null && co != null && co - ci < 20 && co >= ci) add(2, "cc_curta", `Visita de ${Math.round(co - ci)} min`);
  if (!v.co && v.d < hoje) add(2, "cc_sem_checkout", "Visita sem check-out");
  if (v.ant) { const ca = min(v.ant.co), gap = ci != null && ca != null ? ci - ca : null;
    const dl = v.ant.p.la != null && v.p.la != null && v.ant.p.lo != null && v.p.lo != null ? hv(v.ant.p.la, v.ant.p.lo, v.p.la, v.p.lo) : null;
    if (ca == null && v.ant.ci) add(3, "cc_sobreposta", `Check-in feito com a visita anterior (${v.ant.loja.replace(/ - [A-Z]{2}$/, "")}) ainda aberta`);
    else if (gap != null && gap < -1) add(3, "cc_sobreposta", `Check-in ${Math.round(-gap)} min antes do check-out da visita anterior (${v.ant.loja.replace(/ - [A-Z]{2}$/, "")})`);
    else if (gap != null && dl != null && dl > 1000 && gap <= 2) add(3, "cc_mesmo_minuto", `Check-out em ${v.ant.loja.replace(/ - [A-Z]{2}$/, "")} e check-in aqui ${gap <= 0 ? "no mesmo minuto" : "em " + Math.round(gap) + " min"}, com ${fm(dl)} entre as lojas`);
    else if (gap != null && dl != null && dl > 2000 && dl / 1000 / (gap / 60) > 80) add(3, "cc_deslocamento", `${fm(dl)} entre as lojas em ${Math.round(gap)} min (${Math.round(dl / 1000 / (gap / 60))} km/h): deslocamento impossível`);
    v.desl = dl != null && gap != null ? { km: +(dl / 1000).toFixed(1), min: Math.round(gap) } : null; }
  const fotos = { in: fotoSt(v.fci, v, "in"), out: completa || v.co ? fotoSt(v.fco, v, "out") : null };
  for (const [k, n] of [["in", "check-in"], ["out", "check-out"]]) { const f = fotos[k]; if (!f) continue;
    if (f.st === "ausente") add(3, `cc_foto_${k}_ausente`, `Sem foto de ${n}`);
    else if (f.st === "aguardando") add(1, `cc_foto_${k}_sync`, `Foto de ${n} ainda não sincronizada`);
    else if (f.st === "erro") add(f.por === "ia" ? 2 : 3, `cc_foto_${k}_erro`, `Foto de ${n} incorreta: ${f.mot.replace(/^Incorreta( pela IA| \(revisada\))?:?\s*/i, "").toLowerCase() || "fora do padrão"}`); }
  const pq = PQK[v.nome + "|" + v.k + "|" + v.d] || null;
  if (pq && pq.t && pq.r < pq.t && (completa || v.co)) add(1, "cc_pesquisa", `Pesquisas ${pq.r}/${pq.t} respondidas`);
  A.sort((a, b) => b[0] - a[0]);
  const g = A.length ? A[0][0] : 0, gx = f => Math.max(0, ...A.filter(a => f(a[1])).map(a => a[0])), cc = c => c.startsWith("cc_");
  return { id: v.id, uf: v.uf, ent: v.cia ? 1 : 0, sai: /complet/i.test(v.st || "") && v.co ? (v.coa ? 1 : 0) : null, d: v.d, nome: v.nome, setor: v.setor || "", sup: v.sup || "", loja: v.loja, cid: v.cidade || "", ordem: v.ordem, st: v.st, fora: v.fora,
    ci: hm(v.ci), co: hm(v.co), cia: hm(v.cia), coa: hm(v.coa), tlm: hm(v.tlm), tla: hm(v.tla), dci: v.dci, dmin: v.dmin, fx, gps: v.g.lo != null ? [+v.g.la.toFixed(6), +v.g.lo.toFixed(6)] : null, lat: v.g.la != null ? +v.g.la.toFixed(6) : null,
    pdv: v.p.la != null ? [v.p.la, v.p.lo] : null, ender: [v.ender, v.num, v.bairro, v.cep].filter(Boolean).join(", "), fotos, pq: pq ? [pq.r, pq.t, pq.f.slice(0, 6)] : null, desl: v.desl || null, g: G[g], gg: G[gx(c => !cc(c))], gc: G[gx(cc)], al: A.map(([a, c, t]) => ({ g: G[a], c, t, a: cc(c) ? "cc" : "gps" })) };
});

const meta = { ini, fim: hoje, lida_em: new Date().toISOString(), raio: { dentro: R_DENTRO, cinza: R_CINZA }, visitas: out.length, versao_regras: 2,
  formato_gps: fmt, ia: { ativa: IA_ATIVA, gratuita: true, erro: iaErro || null, modelo: IA_MODELO, feitas: iaFeitas, padrao_versao: PADV, book: !!padDoc.exists }, fotos_analisadas_agora: feitas, fotos_pendentes: Math.max(0, urls.length - feitas), versao: 1 };
const resumo = `auditoria GPS: ${out.length} visitas (${ini} a ${hoje}) · ` + G.map(g => `${g} ${out.filter(o => o.g === g).length}`).join(" · ") +
  ` · coordenada do check-in: ${fmt.dois} lat+lng, ${fmt.so_lat} só latitude, ${fmt.vazio} vazias · fotos analisadas agora ${feitas}, pendentes ${meta.fotos_pendentes}` +
  `\nalertas: ` + Object.entries(out.flatMap(o => o.al.map(a => a.c)).reduce((o, c) => (o[c] = (o[c] || 0) + 1, o), {})).sort((a, b) => b[1] - a[1]).map(([c, n]) => c + " " + n).join(" · ") +
  `\ncampos: entrada automática ${V.filter(v => v.cia).length}/${V.length} · saída automática ${V.filter(v => v.coa).length}/${V.filter(v => v.co).length} · tempo automático ${V.filter(v => v.tla).length} · tipo de check-in: ` +
  Object.entries(V.reduce((o, v) => (o[String(v.tipo)] = (o[String(v.tipo)] || 0) + 1, o), {})).map(([t, n]) => t + " " + n).join(", ") +
  `\nGPS: ` + G.map(g => `${g} ${out.filter(o => o.gg === g).length}`).join(" · ") + ` | check-in/out: ` + G.map(g => `${g} ${out.filter(o => o.gc === g).length}`).join(" · ") +
  ` · status: ` + Object.entries(V.reduce((o, v) => (o[String(v.st)] = (o[String(v.st)] || 0) + 1, o), {})).map(([t, n]) => t + " " + n).join(", ") +
  ` · IA gratuita ${IA_ATIVA ? `ativa: ${iaFeitas} fotos agora${iaErro ? ", último erro " + iaErro : ""}` : "sem padrão treinado"} · pesquisas ligadas ${out.filter(o => o.pq).length}/${out.length} · fotos erradas (auto) ${Object.values(C).filter(f => !f.e && (f.l < 35 || f.s < 14 || f.b < 60)).length}/${Object.keys(C).length}`;
console.log(resumo);
if (process.env.GITHUB_STEP_SUMMARY) (await import("node:fs")).appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n### Auditoria GPS ${ESCOPO}\n${resumo}\n`);
if (!process.env.SO_TESTE) {
  await grava(fsdb, "painel/auditoria_gps" + SUF, { lida_em: meta.lida_em }, JSON.stringify({ meta, V: out }));
  await grava(fsdb, "painel/auditoria_fotos" + SUF, { lida_em: meta.lida_em }, JSON.stringify(C));
  console.log("auditoria gravada");
}
