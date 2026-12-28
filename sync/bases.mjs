// Bases do Plano de ação (Ducoco SP) -> Firestore "painel/bases".
// Roda de hora em hora e no botão Atualizar. Substitui as cópias fixas de 02/12 no painel:
//  VIS + DEM (tempo em loja), PRV (previsto × realizado), PQ (pesquisas de hoje), BUS (busca de cobertura),
//  L7D (lojas há mais de 7 dias), LOJ (base de PDVs com coordenadas) e ATV (promotores ativos no roteiro).
// Regras:
//  Dias fechados: 30 dias até ontem. Semana = segunda a domingo (W1 = última fechada, W0 = a anterior).
//  Previstas = visitas do roteiro, sem folga e feriado. Pendente em dia passado = sem tratamento.
//  Tempo em loja (VIS): check-out − check-in automáticos da Rock-at (manuais quando faltar), visitas completas.
//  Pesquisas: tarefas do dia; respondida = status "Sim"; só contam como "feitas" as de visita completa.
//  Lojas há mais de 7 dias: loja do roteiro atual sem visita completa há mais de 7 dias (ou nenhuma em 60 dias).
//  Cobertura: casa (bairro do cadastro, aproximado) ou loja roteirizada a até 10 km em linha reta.
import pg from "pg";
import fs from "node:fs";
import { initializeApp, cert, getApps } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

import { ESCOPO, SUF, BR, ufIs, grava, ufDoSetor } from "./escopo.mjs"; // SP ou BR (28/12/2026)
const UF = ESCOPO; // chave do total do escopo ("SP" ou "BR"); no BR cada UF também ganha a sua
const agoraBR = new Date(Date.now() - 3 * 3600e3);
const hoje = process.env.DIA || agoraBR.toISOString().slice(0, 10);
const addD = (d, n) => { const x = new Date(d + "T12:00:00Z"); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const dow = d => new Date(d + "T12:00:00Z").getUTCDay();
const segunda = d => addD(d, -((dow(d) + 6) % 7));
const rdd = d => d ? d.slice(8, 10) + "/" + d.slice(5, 7) : "";
const rfull = d => d ? d.split("-").reverse().join("/") : "";
const DS = ["dom", "seg", "ter", "qua", "qui", "sex", "sáb"];
const toMin = s => { if (!s) return null; const [h, m] = String(s).split(":"); return +h * 60 + +m; };
const med = a => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y), k = s.length >> 1; return s.length % 2 ? s[k] : (s[k - 1] + s[k]) / 2; };
const entre = (d, [a, b]) => d >= a && d <= b;
const semAc = s => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "");
const chave = s => semAc(s).toUpperCase().replace(/\s+-\s+(SP|AC|AL|AM|AP|BA|CE|DF|ES|GO|MA|MG|MS|MT|PA|PB|PE|PI|PR|RJ|RN|RO|RR|RS|SC|SE|TO)\s*$/, "").replace(/\s+/g, " ").trim();
const MAP = JSON.parse(fs.readFileSync(new URL("./mapas.json", import.meta.url)));
const LOJA = Object.fromEntries(MAP.LOJAS.map(l => [chave(l), l]));
const CURTO = Object.fromEntries(Object.entries(MAP.FULL).map(([c, f]) => [f, c]));
const PEQ = new Set(["DA", "DE", "DO", "DAS", "DOS", "E"]);
const titulo = s => String(s).toLowerCase().split(/\s+/).map((w, i) => { const U = w.toUpperCase(); if (i && PEQ.has(U)) return w; if (/^\d/.test(w)) return w.toUpperCase(); return w.charAt(0).toUpperCase() + w.slice(1); }).join(" ");
const nomeLoja = n => LOJA[chave(n)] || titulo(chave(n));
const nomeCurto = f => CURTO[f] || titulo(String(f).split(/\s+/).filter((w, i) => i === 0 || !PEQ.has(w)).slice(0, 2).join(" "));
const setorCurto = s => String(s || "").replace(/^DUCOCO\s+/, "").replace(/^PROMOTOR VENDEDOR\s+/, "PV ").trim();
const equipeDe = s => String(s || "").replace(/\s*-\s*\d+\s*$/, "").trim() || "sem setor";
const tel = c => { const d = String(c || "").replace(/\D/g, "").replace(/^55(?=\d{10,11}$)/, ""); return d.length === 11 ? `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}` : d.length === 10 ? `(${d.slice(0, 2)}) ${d.slice(2, 6)}-${d.slice(6)}` : ""; };
const semUF = n => String(n || "").replace(/\s*-\s*(SP|AC|AL|AM|AP|BA|CE|DF|ES|GO|MA|MG|MS|MT|PA|PB|PE|PI|PR|RJ|RN|RO|RR|RS|SC|SE|TO)\s*$/, "").trim();
const km = (a, b) => { if (!a || !b) return null; const R = 6371, r = Math.PI / 180, x = Math.sin((b[0] - a[0]) * r / 2) ** 2 + Math.cos(a[0] * r) * Math.cos(b[0] * r) * Math.sin((b[1] - a[1]) * r / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(x)); };
const r1 = x => Math.round(x * 10) / 10;
const contratar = n => /^CONTRATAR/i.test(n || "");
const ISENTO = m => /FOLGA|FERIADO|SUSPENS/i.test(m || "");
const DIA_IDX = { domingo: 0, segunda: 1, terca: 2, quarta: 3, quinta: 4, sexta: 5, sabado: 6 };
const diaIdx = s => { const k = semAc(s).toLowerCase().replace(/-feira/, "").trim(); return DIA_IDX[k] ?? null; };

// datas
const ref = addD(hoje, -1);
const W1 = [addD(segunda(ref), dow(ref) === 0 ? 0 : -7), null]; W1[1] = addD(W1[0], 6);
const W0 = [addD(W1[0], -7), addD(W1[0], -1)];
const PER = [addD(ref, -29), ref];
let d1 = null; for (let k = 1; k <= 7 && !d1; k++) { const d = addD(hoje, -k); if (dow(d) !== 0) d1 = d; }
const d1a = addD(d1, -7);
const INI = addD(ref, -59);

// leitura (somente leitura)
const db = new pg.Client({ host: process.env.DB_HOST, port: +(process.env.DB_PORT || 5432), database: process.env.DB_NAME,
  user: process.env.DB_USER, password: process.env.DB_PASSWORD, ssl: { rejectUnauthorized: false }, connectionTimeoutMillis: 15000, statement_timeout: 150000 });
await db.connect();
await db.query("begin transaction read only");
const q = async (s, p) => (await db.query(s, p)).rows;
const t0 = Date.now();
const VS = await q(`select pdv_uf_sigla::text uf, colaborador_nome nome, setor, pdv_nome loja, pdv_cnpj cnpj, pdv_rede rede, visita_data::text d, visita_fora_roteiro fora, visita_status st,
  nullif(visita_check_in_manual,'') ci, nullif(visita_check_out_manual,'') co, nullif(visita_check_in_automatico,'') cia, nullif(visita_check_out_automatico,'') coa,
  visita_justificativa_motivo motivo, coalesce(visita_total_foto,0) fotos
  from public.pdvq_visitas where ambiente_nome='DUCOCO' and ${ufIs("pdv_uf_sigla")} and visita_data between $1::date and $2::date`, [INI, hoje]);
const ROT = await q(`select pdv_uf_sigla::text uf, colaborador_nome nome, colaborador_setor setor, colaborador_ativo ativo, pdv_cnpj cnpj, pdv_nome loja, pdv_cidade cidade, pdv_bairro bairro, dia_semana dia
  from public.pdvq_roteiro_linha where ambiente_nome='DUCOCO' and ${ufIs("pdv_uf_sigla")}`);
// setor com dois ativos no roteiro: fica quem fez loja nos últimos 14 dias; o outro é sobra de cadastro (ex.: FT-13, Luan Kacone × Paulo Melo)
const SOBRA = (() => { const lim = addD(hoje, -14), feitas = new Set(VS.filter(v => v.d >= lim && /^complet/i.test(v.st || "")).map(v => v.nome)), por = {};
  for (const r of ROT) if (r.setor && !/^CONTRATAR/i.test(r.nome || "") && r.ativo !== false) (por[r.setor] ||= new Set()).add(r.nome);
  const s = new Set(); for (const ns of Object.values(por)) if (ns.size > 1 && [...ns].some(n => feitas.has(n))) for (const n of ns) if (!feitas.has(n)) s.add(n);
  return s; })();
if (SOBRA.size) { console.log(`roteiro: ${SOBRA.size} sobra(s) de cadastro fora do cálculo`); for (let i = ROT.length - 1; i >= 0; i--) if (SOBRA.has(ROT[i].nome)) ROT.splice(i, 1); }
const PDV = await q(`select nome, cnpj, cidade, uf, rede, bairro, latitude la, longitude lo from public.pdvq_base_pdvs where ${ufIs("uf")}`);
const nomes = [...new Set(ROT.map(r => r.nome).filter(n => !contratar(n)))];
const CAD = Object.fromEntries((await q(`select nome, max(celular) cel, max(setor) setor, max(bairro) bairro, max(cidade) cidade
  from public.pdvq_base_promotores where ambiente='DUCOCO' and nome = any($1) group by 1`, [nomes])).map(r => [r.nome, r]));
const ATI = await q(`select pdv_uf_sigla::text uf, colaborador nome, pdv_nome loja, pdv_cnpj cnpj, formulario_nome f, tarefa_status s, pesquisas p
  from public.pdvq_atividades where ambiente_nome='DUCOCO' and ${ufIs("pdv_uf_sigla")} and visita_data=$1::date`, [hoje]);
// loja identificada pelo NOME (22/12/2026): o campo cnpj passa a guardar a chave do nome; o CNPJ real fica em cj só para achar a coordenada
for (const x of [...VS, ...ROT, ...ATI]) { x.cj = x.cnpj; x.cnpj = x.loja ? chave(x.loja) : null; }
await db.query("rollback"); await db.end();
console.log(`leitura: ${VS.length} visitas, ${ROT.length} roteiro, ${PDV.length} PDVs, ${ATI.length} tarefas em ${Math.round((Date.now() - t0) / 1000)} s`);

// coordenadas das lojas
const geoC = {}, geoN = {};
for (const p of PDV) { const la = +p.la, lo = +p.lo; if (!la || !lo || Math.abs(la) > 90) continue; if (p.cnpj) geoC[p.cnpj] = [r4(la), r4(lo)]; geoN[chave(p.nome)] = [r4(la), r4(lo)]; }
function r4(x) { return Math.round(x * 1e4) / 1e4; }
const geoL = (cnpj, nome) => geoN[chave(nome)] || geoC[cnpj] || null;

// ---------- VIS (tempo em loja) e DEM
const durA = v => { const a = toMin(v.cia), b = toMin(v.coa); if (a != null && b != null && b > a) return [b - a, v.cia, v.coa]; const c = toMin(v.ci), e = toMin(v.co); return c != null && e != null && e > c ? [e - c, v.ci, v.co] : null; };
const VP = [], VL = [], VSet = [""], VV = [], ix = (arr, k, mk) => { let i = arr.findIndex(x => (Array.isArray(x) ? x[0] : x) === k); if (i < 0) { arr.push(mk()); i = arr.length - 1; } return i; };
for (const v of VS) {
  if (v.st !== "Completa" || !entre(v.d, PER) || contratar(v.nome)) continue;
  const t = durA(v); if (!t) continue;
  const pi = ix(VP, v.nome, () => v.nome);
  const li = ix(VL, semUF(v.loja), () => [semUF(v.loja), v.uf, semAc(v.rede || "OUTRAS").toUpperCase()]);
  const si = v.setor ? ix(VSet, v.setor, () => v.setor) : 0;
  VV.push([pi, li, rdd(v.d), t[0], String(t[1]).slice(0, 5), String(t[2]).slice(0, 5), si]);
}
const VIS = { P: VP, L: VL, S: VSet, V: VV };
const diasDe = ([a, b]) => { const o = []; for (let d = a; d <= b; d = addD(d, 1)) o.push(rdd(d)); return o; };
const DEM = { per: `${rdd(PER[0])} a ${rfull(PER[1])}`, hoje: rfull(d1), semA: `${rdd(W1[0])} a ${rdd(W1[1])}`, semB: `${rdd(W0[0])} a ${rdd(W0[1])}`, dA: diasDe(W1), dB: diasDe(W0), HO: [], PR: [], LJ: [], fora: 0, tot: 0 };

// ---------- PRV (previsto × realizado, dias fechados)
const mins = v => { const a = toMin(v.ci), b = toMin(v.co); return a != null && b != null && b >= a ? b - a : null; };
function stat(vs) {
  const rot = vs.filter(v => v.fora !== "Sim" && !ISENTO(v.motivo)), av = vs.filter(v => v.fora === "Sim");
  const comp = vs.filter(v => v.st === "Completa"), ms = comp.map(mins).filter(x => x != null), ft = comp.map(v => +v.fotos || 0);
  return { prog: rot.length, feitas: rot.filter(v => v.st === "Completa").length, just: rot.filter(v => v.st === "Justificada").length,
    pend: rot.filter(v => v.st !== "Completa" && v.st !== "Justificada").length,
    fi: rot.filter(v => /FALTA INJUSTIFICADA/i.test(v.motivo || "")).length, ri: rot.filter(v => /ROTEIRO INCOMPLETO/i.test(v.motivo || "")).length,
    fj: rot.filter(v => /^FALTA JUSTIFICADA/i.test(v.motivo || "")).length, av: av.length, avok: av.filter(v => v.st === "Completa").length,
    tmed: ms.length ? Math.round(med(ms)) : null, curtas: ms.filter(m => m < 30).length, fotos: ft.length ? med(ft) : null };
}
const fechado = VS.filter(v => v.d <= ref);
const inPer = fechado.filter(v => entre(v.d, PER));
const rotSetor = {}; for (const r of ROT) if (r.setor && !contratar(r.nome)) (rotSetor[r.setor] ||= new Set()).add(r.nome);
const porSetor = {}; for (const v of inPer) (porSetor[v.setor || "sem setor"] ||= []).push(v);
const setorRows = Object.entries(porSetor).map(([s, vs]) => {
  const cnt = {}; vs.forEach(v => cnt[v.nome] = (cnt[v.nome] || 0) + 1);
  const atual = rotSetor[s] ? [...rotSetor[s]].join(" / ") : Object.entries(cnt).sort((a, b) => b[1] - a[1])[0][0];
  return { ...stat(vs), setor: s, uf: vs[0].uf, colab: atual, equipe: equipeDe(s) };
}).sort((a, b) => a.setor.localeCompare(b.setor, "pt", { numeric: true }));
const porEq = {}; for (const v of inPer) (porEq[equipeDe(v.setor)] ||= []).push(v);
const lab = d => `${DS[dow(d)]} ${rdd(d)}`;
// total do escopo e, no BR, cada UF separada (o painel filtra pela UF escolhida)
const UFL = BR ? [...new Set(VS.map(v => v.uf))].sort() : [];
const porUF = (L, f) => Object.fromEntries([[UF, f(L)], ...UFL.map(u => [u, f(L.filter(v => v.uf === u))])]);
const PRV = { periodo: `${rdd(PER[0])} a ${rfull(PER[1])}`, uf: porUF(inPer, stat), ufs: UFL, equipe: Object.fromEntries(Object.entries(porEq).map(([e, vs]) => [e, stat(vs)])), setor: setorRows,
  cmp: { ant: lab(d1a), atu: lab(d1), uf: porUF(fechado, L => [stat(L.filter(v => v.d === d1a)), stat(L.filter(v => v.d === d1))]) },
  sem: { ant: `${rdd(W0[0])} a ${rdd(W0[1])}`, atu: `${rdd(W1[0])} a ${rdd(W1[1])}`, uf: porUF(fechado, L => [stat(L.filter(v => entre(v.d, W0))), stat(L.filter(v => entre(v.d, W1)))]) } };

// ---------- PQ (pesquisas de hoje)
const MARCA = { FROOTY: "Frooty", DUCOCO: "Ducoco", NOTCO: "NotCo" };
const TIPO = { "FOTOS": "Fotos", "RUPTURA": "Ruptura", "FOTO DO RELATORIO DE ESTOQUE": "Foto do relatório de estoque", "FOTOS DO PEDIDO": "Fotos do pedido", "SOLICITACAO DE PEDIDO": "Solicitação de pedido" };
const parseF = f => { const m = semAc(f).toUpperCase().match(/-\s*(\w+)\s*-\s*(.+?)\s*\((\w+)\)\s*$/); return m ? { marca: MARCA[m[1]] || titulo(m[1]), tipo: TIPO[m[2]] || titulo(m[2]), eq: m[3] } : { marca: "Outro", tipo: f, eq: "EXC" }; };
const visHoje = {}; for (const v of VS) if (v.d === hoje) visHoje[v.nome + "|" + v.cnpj] = v.st === "Completa" || visHoje[v.nome + "|" + v.cnpj] === true;
const FQ = {}, LAm = {};
for (const t of ATI) {
  const z = () => ({ prev: 0, feita: 0, resp: 0, prod: 0, prodr: 0 }), fu = (FQ[t.f] ||= { f: t.f, ...parseF(t.f), uf: { [UF]: z() } }).uf;
  const xs = BR ? [fu[UF], (fu[t.uf] ||= z())] : [fu[UF]];
  const inc = (k, n = 1) => xs.forEach(o => o[k] += n);
  inc("prev");
  if (!visHoje[t.nome + "|" + t.cnpj]) continue;
  const ok = /^sim/i.test(t.s || ""), arr = Array.isArray(t.p) ? t.p : null;
  inc("feita"); if (ok) inc("resp");
  inc("prod", arr && arr.length ? arr.length : 1); inc("prodr", arr && arr.length ? arr.filter(b => b === true || b === "t").length : (ok ? 1 : 0));
  if (!ok) { const k = t.nome + "|" + t.cnpj; const l = (LAm[k] ||= [nomeCurto(t.nome), nomeLoja(t.loja), t.uf, []]); const p = parseF(t.f); l[3].push(`${p.marca} · ${p.tipo}`); }
}
const PQ = { dia: rfull(hoje), F: Object.values(FQ).sort((a, b) => a.f.localeCompare(b.f)), LA: Object.values(LAm).sort((a, b) => b[3].length - a[3].length) };

// ---------- promotores ativos, casas (CEP) e lojas do roteiro
const ativos = new Map(), ufP = {}; for (const r of ROT) if (!contratar(r.nome) && r.ativo !== false) { ativos.set(r.nome, r.setor || ativos.get(r.nome) || ""); ufP[r.nome] ||= r.uf; }
let fsdb = null;
if (process.env.FIREBASE_SERVICE_ACCOUNT) { if (!getApps().length) initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) }); fsdb = getFirestore(); }
// casa do promotor: posição aproximada pelo bairro (centro das lojas da Rock-at no mesmo bairro; sem bairro, a cidade).
// Nada é enviado para serviços de fora: só dados que já estão na Rock-at.
const centro = (cid, bai) => { const L = PDV.filter(p => chave(p.cidade) === chave(cid) && (!bai || chave(p.bairro) === chave(bai)) && +p.la && +p.lo); if (!L.length) return null; return [r4(L.reduce((t, p) => t + +p.la, 0) / L.length), r4(L.reduce((t, p) => t + +p.lo, 0) / L.length), 1]; };
const casaDe = n => { const c = CAD[n] || {}; return (c.bairro && centro(c.cidade, c.bairro)) || centro(c.cidade); };
const PRO = [];
for (const [n, s] of [...ativos].sort((a, b) => a[0].localeCompare(b[0]))) { const c = CAD[n] || {}; PRO.push([n, s || c.setor || "", tel(c.cel), titulo(c.bairro || ""), titulo(c.cidade || ""), ufP[n] || ufDoSetor(s), casaDe(n)]); }
const pIdx = Object.fromEntries(PRO.map((p, i) => [p[0], i]));
const RL = {}; // lojas do roteiro por CNPJ
for (const r of ROT) {
  const k = r.cnpj || chave(r.loja);
  const l = (RL[k] ||= { cnpj: r.cnpj, cj: r.cj, uf: r.uf, loja: r.loja, cidade: r.cidade, bairro: r.bairro, setores: new Set(), donos: new Set(), vaga: false, dias: new Set() });
  if (r.setor && (r.ativo !== false || contratar(r.nome))) l.setores.add(r.setor); if (contratar(r.nome)) { l.vaga = true; if (!r.setor) l.setores.add(String(r.nome).replace(/^CONTRATAR\s*-\s*/i, "")); } else if (r.ativo !== false) l.donos.add(r.nome); /* linha antiga de quem saiu não conta como dono */
  const di = diaIdx(r.dia); if (di != null) l.dias.add(di);
}
const lojasRot = Object.values(RL).map(l => ({ ...l, geo: geoL(l.cj, l.loja), setor: [...l.setores][0] || "" }));
const BUS = { PRO, LJ: lojasRot.map(l => [semUF(l.loja), titulo(semAc(l.cidade || "")), l.uf, setorCurto(l.setor), [...l.donos][0] || (l.vaga ? "CONTRATAR" : ""), l.geo ? [...l.geo, 0] : null, [...l.donos].map(n => pIdx[n]).filter(x => x != null), titulo(l.bairro || ""), [...l.dias].sort((a, b) => a - b).join("")]) };

// ---------- L7D (lojas há mais de 7 dias sem visita completa)
const ultC = {}; for (const v of VS) if (v.st === "Completa" && v.d <= ref) { const k = v.cnpj; if (!ultC[k] || v.d > ultC[k]) ultC[k] = v.d; }
const vPorLoja = {}; for (const v of fechado) if (entre(v.d, PER)) (vPorLoja[v.cnpj] ||= []).push(v);
const L7D = [];
lojasRot.forEach((l, i) => {
  const u = ultC[l.cnpj] || null, dias = u ? Math.round((new Date(hoje + "T12:00:00Z") - new Date(u + "T12:00:00Z")) / 864e5) : null;
  if (u && dias <= 7) return;
  const vs = (vPorLoja[l.cnpj] || []).filter(v => v.fora !== "Sim" && !ISENTO(v.motivo));
  const mc = {}; vs.filter(v => v.motivo).forEach(v => mc[v.motivo] = (mc[v.motivo] || 0) + 1);
  const donos = [...l.donos];
  const casa = [], rota = [];
  let nca = null, nro = null;
  if (l.geo) {
    for (const p of PRO) { if (donos.includes(p[0]) || !p[6]) continue; const d = km(l.geo, p[6]); if (d == null) continue;
      const o = { n: p[0], st: p[1], tel: p[2], km: r1(d), ap: !!p[6][2], b: p[3], cedo: false };
      if (d <= 10) casa.push(o); else if (!nca || d < nca.km) nca = o; }
    for (const m of lojasRot) { if (m === l || !m.geo) continue; const d = km(l.geo, m.geo); if (d == null) continue; const dn = [...m.donos][0] || "";
      const o = { loja: nomeLoja(m.loja), km: r1(d), st: m.setor, n: dn, vaga: !dn, bloq: false, cedo: false, tel: dn && pIdx[dn] != null ? PRO[pIdx[dn]][2] : "", ap: false };
      if (d <= 10) rota.push(o); else if (!nro || d < nro.km) nro = o; }
  }
  casa.sort((a, b) => a.km - b.km); rota.sort((a, b) => a.km - b.km);
  const av = VS.filter(v => v.cnpj === l.cnpj && v.fora === "Sim" && v.d >= addD(hoje, -7)).map(v => [v.nome, rdd(v.d), v.st]);
  L7D.push({ id: i, loja: semUF(l.loja), cidade: titulo(semAc(l.cidade || "")), bairro: titulo(l.bairro || ""), uf: l.uf, setor: l.setor, dono: donos.join(" / "), vaga: l.vaga && !donos.length,
    ult: u ? rfull(u) : "", ultd: u ? DS[dow(u)] : "", dias, prog: vs.length, nc: vs.filter(v => v.st === "Completa").length, nj: vs.filter(v => v.st === "Justificada").length,
    mot: Object.entries(mc).sort((a, b) => b[1] - a[1])[0]?.[0] || "", geo: !!l.geo, gap: false, av, casa: casa.slice(0, 8), rota: rota.slice(0, 14), nca: casa.length ? null : nca, nro: rota.length ? null : nro });
});
L7D.sort((a, b) => (b.dias ?? 999) - (a.dias ?? 999));

// ---------- LOJ (base de PDVs) e ATV
// BR: a base de PDVs do país inteiro passa de 59 mil lojas; fica só o que está nas cidades atendidas pelo roteiro (cobertura e mapa)
const cidRot = new Set(ROT.map(r => chave(r.cidade || "")));
const LOJ = PDV.filter(p => !BR || cidRot.has(chave(p.cidade || ""))).map(p => [p.nome, semAc(p.cidade || "").toUpperCase(), String(p.uf || ""), p.rede || "", +p.la ? r4(+p.la) : null, +p.lo ? r4(+p.lo) : null]).sort((a, b) => a[0].localeCompare(b[0]));
const ATV = {}; for (const [n, s] of ativos) ATV[n] = { s: s || null, e: equipeDe(s), l: lojasRot.filter(l => l.donos.has(n)).length, uf: ufP[n] || ufDoSetor(s) };

// ---------- resumo e gravação
const resumo = [
  `Tempo em loja: ${VV.length} visitas completas de ${DEM.per} · semana ${DEM.semA}`,
  `Previsto × realizado ${PRV.periodo}: ${PRV.uf[UF].feitas} de ${PRV.uf[UF].prog} feitas · ${PRV.uf[UF].just} justificadas · ${PRV.uf[UF].pend} sem tratamento · ${setorRows.length} setores`,
  `Pesquisas ${PQ.dia}: ${PQ.F.reduce((t, f) => t + f.uf[UF].resp, 0)} de ${PQ.F.reduce((t, f) => t + f.uf[UF].feita, 0)} respondidas em visita feita · ${PQ.LA.length} visitas com pesquisa faltando`,
  `Cobertura: ${PRO.length} promotores (${PRO.filter(p => p[6] && !p[6][2]).length} com casa pelo CEP, ${PRO.filter(p => p[6] && p[6][2]).length} aproximada, ${PRO.filter(p => !p[6]).length} sem) · ${lojasRot.length} lojas no roteiro (${lojasRot.filter(l => l.geo).length} no mapa)`,
  `Lojas há mais de 7 dias: ${L7D.length} (${L7D.filter(l => l.dias == null).length} sem visita em 60 dias) · PDVs na base: ${LOJ.length}`,
];
console.log(resumo.join("\n"));
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, "### Bases do Plano de ação " + ESCOPO + "\n" + resumo.map(x => "- " + x).join("\n") + "\n");
// a base de PDVs vai em documentos próprios (limite de 1 MB por documento no Firestore)
const LOJtxt = [], PASSO = 6000; for (let i = 0; i < LOJ.length; i += PASSO) LOJtxt.push(JSON.stringify(LOJ.slice(i, i + PASSO)));
const dados = { gerado: new Date().toISOString(), hoje, VIS, DEM, PRV, PQ, BUS, L7D, LOJn: LOJtxt.length, ATV };
const txt = JSON.stringify(dados);
console.log(`tamanho: ${Math.round(txt.length / 1024)} KB + base de PDVs em ${LOJtxt.length} partes (${LOJtxt.map(s => Math.round(s.length / 1024) + " KB").join(", ")})`);
if (process.env.SAIDA) fs.writeFileSync(process.env.SAIDA, txt);
if (fsdb && !process.env.SO_TESTE) {
  for (const [i, s] of LOJtxt.entries()) { if (s.length > 1000000) throw new Error("parte da base de PDVs grande demais"); await fsdb.doc(`painel/bases${SUF}_loj_${i}`).set({ lida_em: new Date().toISOString(), dados: s }); }
  await grava(fsdb, "painel/bases" + SUF, { lida_em: new Date().toISOString() }, txt);
  console.log("gravado no Firestore");
}
