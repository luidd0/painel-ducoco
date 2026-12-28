// Histórico diário (Ducoco SP): Ontem (D-1), Radar, Highlight (ruptura) e Notas dos promotores -> Firestore.
// Roda no mesmo agendamento da leitura do dia; só recalcula uma vez por dia (ou quando FORCAR=1).
// Fonte: views da Rock-at (somente leitura, transação READ ONLY).
//
// Regras (as mesmas escritas nas telas do painel):
//  Datas: ref = ontem. Semana = segunda a domingo. W1 = última semana fechada até ref; W0 = a anterior.
//  L4 = 30 dias até ref; L2 = de W0 até ref.
//  Previstas = visitas do roteiro (fora do roteiro não entram). Folga e feriado saem das previstas
//  (não dependem do promotor). Pendente em dia passado = não feita.
//  Efetividade do Radar também não conta falta justificada (aparece no sinal próprio).
//  Notas: rota 40 (feitas ÷ previstas) · tempo 20 (visitas entre 30 min e 1,5× o tempo típico da loja)
//         · horário 20 (dias com 1º check-in até 07:30, inclusive sábado) · pesquisas 20 (respondidas ÷ previstas
//         nas visitas feitas). Itens sem base saem da conta e o peso é redistribuído. Mínimo de 5 lojas previstas.
//  Ruptura: itens em falta ÷ itens pesquisados (loja × item), no último report de cada loja × item na semana
//           (mesma regra do Painel do Cliente). Ducoco + NotCo + Frooty, lojas de SP.
//           Semanas seguidas em falta: contam os reports do item na loja; semana sem report não quebra a sequência.
import pg from "pg";
import fs from "node:fs";
import { initializeApp, cert } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

import { ESCOPO, SUF, BR, ufIs, grava, ufDoSetor } from "./escopo.mjs"; // SP ou BR (28/12/2026)
const UF = ESCOPO; // rótulo de fallback; cada registro leva a UF real
const agoraBR = new Date(Date.now() - 3 * 3600e3);
const hoje = process.env.DIA || agoraBR.toISOString().slice(0, 10);
const addD = (d, n) => { const x = new Date(d + "T12:00:00Z"); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const dow = d => new Date(d + "T12:00:00Z").getUTCDay();
const segunda = d => addD(d, -((dow(d) + 6) % 7));
const rdd = d => d ? d.slice(8, 10) + "/" + d.slice(5, 7) : "";
const DS = ["dom", "seg", "ter", "qua", "qui", "sex", "sáb"];
const DSL = ["domingo", "segunda", "terça", "quarta", "quinta", "sexta", "sábado"];
const toMin = s => { if (!s) return null; const [h, m] = String(s).split(":"); return +h * 60 + +m; };
const fmt = m => String(Math.floor(m / 60)).padStart(2, "0") + ":" + String(Math.round(m) % 60).padStart(2, "0");
const dur = m => Math.floor(m / 60) + ":" + String(m % 60).padStart(2, "0");
const med = a => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y), k = s.length >> 1; return s.length % 2 ? s[k] : (s[k - 1] + s[k]) / 2; };
const ativo = v => /^(sim|true|t|1|ativo)$/i.test(String(v ?? "").trim());

// nomes e lojas no padrão do painel (iguais aos de plano.mjs)
const MAP = JSON.parse(fs.readFileSync(new URL("./mapas.json", import.meta.url)));
const semAc = s => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "");
const chave = s => semAc(s).toUpperCase().replace(/\s+-\s+(SP|AC|AL|AM|AP|BA|CE|DF|ES|GO|MA|MG|MS|MT|PA|PB|PE|PI|PR|RJ|RN|RO|RR|RS|SC|SE|TO)\s*$/, "").replace(/\s+/g, " ").trim();
const LOJA = Object.fromEntries(MAP.LOJAS.map(l => [chave(l), l]));
const CURTO = Object.fromEntries(Object.entries(MAP.FULL).map(([c, f]) => [f, c]));
const ACENTO = { ASSAI: "Assaí", ATACADAO: "Atacadão", SAO: "São", JOSE: "José", JOAO: "João", ANDRE: "André", MAUA: "Mauá", CARAPICUIBA: "Carapicuíba", TATUAPE: "Tatuapé", ESPERANCA: "Esperança", CARRAO: "Carrão", JACANA: "Jaçanã", AGUA: "Água", FABIO: "Fábio", ANTONIO: "Antônio", DAMIAO: "Damião", FLAVIO: "Flávio" };
const PEQ = new Set(["DA", "DE", "DO", "DAS", "DOS", "E"]);
const titulo = s => String(s).toLowerCase().split(/\s+/).map((w, i) => {
  const U = w.toUpperCase(); if (ACENTO[U]) return ACENTO[U]; if (i && PEQ.has(U)) return w;
  if (/^\d|^(24hrs|km|br|jk)$/i.test(w)) return /^24hrs$/i.test(w) ? "24HRS" : w.toUpperCase() === "JK" ? "Jk" : w.toUpperCase();
  return w.charAt(0).toUpperCase() + w.slice(1); }).join(" ");
const nomeLoja = n => LOJA[chave(n)] || titulo(chave(n));
const nomeCurto = f => CURTO[f] || titulo(String(f).split(/\s+/).filter((w, i) => i === 0 || !PEQ.has(w)).slice(0, 2).join(" "));
const nomePL = f => { const w = String(f).trim().split(/\s+/); return titulo(w.length > 1 ? w[0] + " " + w[w.length - 1] : w[0]); };
const setorCurto = s => String(s || "").replace(/^DUCOCO\s+/, "").replace(/^PROMOTOR VENDEDOR\s+/, "PV ").trim();
const tel = c => { const d = String(c || "").replace(/\D/g, "").replace(/^55(?=\d{10,11}$)/, ""); return d.length === 11 ? `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}` : d.length === 10 ? `(${d.slice(0, 2)}) ${d.slice(2, 6)}-${d.slice(6)}` : ""; };
const DIA_IDX = { domingo: 0, segunda: 1, terca: 2, quarta: 3, quinta: 4, sexta: 5, sabado: 6, dom: 0, seg: 1, ter: 2, qua: 3, qui: 4, sex: 5, sab: 6 };
const diaIdx = s => { const k = semAc(s).toLowerCase().replace(/-feira/, "").trim(); return DIA_IDX[k] ?? DIA_IDX[k.slice(0, 3)] ?? (/^\d$/.test(k) ? (+k) % 7 : null); };

// motivos que não dependem do promotor (saem das previstas) e falta justificada (sai só da efetividade do Radar)
const ISENTO = m => /FOLGA|FERIADO|SUSPENS/i.test(m || "");
const FJ = m => /^FALTA JUSTIFICADA/i.test(m || "");

// ----- datas de referência
const ref = addD(hoje, -1);
const W1 = [addD(segunda(ref), dow(ref) === 0 ? 0 : -7), null]; W1[1] = addD(W1[0], 6);
const W0 = [addD(W1[0], -7), addD(W1[0], -1)];
const L4 = [addD(ref, -29), ref], L2 = [W0[0], ref];
const J = { A: [addD(ref, -29), ref], B: [addD(ref, -59), addD(ref, -30)], O: [addD(ref, -44), ref] };
const INI = addD(ref, -64);
const RINI = "2026-11-02"; // a view de ruptura começa em 03/11/2026
const entre = (d, [a, b]) => d >= a && d <= b;

// ----- força / pula
let fsdb = null;
if (process.env.FIREBASE_SERVICE_ACCOUNT) {
  initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
  fsdb = getFirestore();
  if (!process.env.FORCAR && !process.env.SO_TESTE) {
    const x = await fsdb.doc("painel/historico" + SUF).get();
    if (x.exists && x.data().ref === ref) { console.log(`histórico de ${ref} já calculado: nada a fazer`); process.exit(0); }
  }
}

// ----- leitura (somente leitura)
const db = new pg.Client({ host: process.env.DB_HOST, port: +(process.env.DB_PORT || 5432), database: process.env.DB_NAME,
  user: process.env.DB_USER, password: process.env.DB_PASSWORD, ssl: { rejectUnauthorized: false }, connectionTimeoutMillis: 15000, statement_timeout: 150000 });
await db.connect();
await db.query("begin transaction read only");
const q = async (s, p) => (await db.query(s, p)).rows;
const t0 = Date.now();
const VIS = await q(`select user_id uid, pdv_uf_sigla::text uf, colaborador_nome nome, colaborador_ativo ativo, setor, pdv_nome loja, pdv_rede rede, pdv_cidade cidade, pdv_cnpj cnpj,
  visita_data::text d, visita_fora_roteiro fora, visita_status st, nullif(visita_check_in_manual,'') ci, nullif(visita_check_out_manual,'') co,
  (nullif(visita_foto_check_out,'') is not null) fco, visita_justificativa_motivo motivo,
  coalesce(visita_pesquisa_prevista,0) pp, coalesce(visita_pesquisa_respondida,0) pr
  from public.pdvq_visitas where ambiente_nome='DUCOCO' and ${ufIs("pdv_uf_sigla")} and visita_data between $1::date and $2::date`, [INI, ref]);
const ROT = await q(`select pdv_uf_sigla::text uf, colaborador_nome nome, colaborador_setor setor, colaborador_ativo ativo, pdv_cnpj cnpj, pdv_nome loja, pdv_rede rede, pdv_cidade cidade, frequencia freq, dia_semana dia, numero_semana sem
  from public.pdvq_roteiro_linha where ambiente_nome='DUCOCO' and ${ufIs("pdv_uf_sigla")}`);
// setor com dois ativos no roteiro: fica quem fez loja nos últimos 14 dias; o outro é sobra de cadastro (ex.: FT-13, Luan Kacone × Paulo Melo)
const SOBRA = (() => { const lim = addD(hoje, -14), feitas = new Set(VIS.filter(v => v.d >= lim && /^complet/i.test(v.st || "")).map(v => v.nome)), por = {};
  for (const r of ROT) if (r.setor && !/^CONTRATAR/i.test(r.nome || "") && r.ativo !== false) (por[r.setor] ||= new Set()).add(r.nome);
  const s = new Set(); for (const ns of Object.values(por)) if (ns.size > 1 && [...ns].some(n => feitas.has(n))) for (const n of ns) if (!feitas.has(n)) s.add(n);
  return s; })();
if (SOBRA.size) { console.log(`roteiro: ${SOBRA.size} sobra(s) de cadastro fora do cálculo`); for (let i = ROT.length - 1; i >= 0; i--) if (SOBRA.has(ROT[i].nome)) ROT.splice(i, 1); }
const nomesCad = [...new Set([...VIS.map(v => v.nome), ...ROT.map(r => r.nome)])];
const CAD = Object.fromEntries((await q(`select nome, max(celular) cel, max(setor) setor from public.pdvq_base_promotores where ambiente='DUCOCO' and nome = any($1) group by 1`, [nomesCad])).map(r => [r.nome, r]));
const RUPQ = (t, tab) => `select '${t}' t, date_trunc('week', "Data e Hora da pesquisa")::date::text w, "CNPJ do PDV" c, "Nome do PDV" loja, "Rede" rede, "Cidade" cid,
  "Colaborador" col, "Categoria" cat, "Produto" p, "STATUS DO PRODUTO" s, "Data e Hora da pesquisa"::text d, "UF (Sigla)"::text uf
  from public.${tab} where ${ufIs('"UF (Sigla)"')} and "Data e Hora da pesquisa" >= $1::date and "Data e Hora da pesquisa" < $2::date + 1`;
const RUPR = await q(`select distinct on (t, c, p, w) * from (${RUPQ("DUCOCO", "pdvq_exec_ducoco_ruptura")} union all ${RUPQ("NOTCO", "pdvq_exec_notco_ruptura")} union all ${RUPQ("FROOTY", "pdvq_exec_frooty_ruptura")}) x
  order by t, c, p, w, d desc`, [RINI, W1[1]]);
// loja identificada pelo NOME (22/12/2026): o campo cnpj passa a guardar a chave do nome
for (const v of VIS) v.cnpj = chave(v.loja);
for (const r of ROT) r.cnpj = r.loja ? chave(r.loja) : null;
for (const r of RUPR) r.c = chave(r.loja);
await db.query("rollback"); await db.end();
console.log(`leitura: ${VIS.length} visitas, ${ROT.length} linhas de roteiro, ${RUPR.length} itens de ruptura (loja × item × semana) em ${Math.round((Date.now() - t0) / 1000)} s`);

const contratar = n => /^CONTRATAR/i.test(n || "");
const rotV = VIS.filter(v => v.fora !== "Sim");
const prevV = rotV.filter(v => !ISENTO(v.motivo));          // previstas (sem folga/feriado)
const feita = v => v.st === "Completa";
const durV = v => { const a = toMin(v.ci), b = toMin(v.co); return a != null && b != null && b >= a ? b - a : null; };

// tempo típico por loja: mediana das completas nos 60 dias
const tipL = {};
{ const g = {}; for (const v of VIS) if (feita(v)) { const m = durV(v); if (m != null && m > 0) (g[v.cnpj] ||= []).push(m); }
  for (const [c, a] of Object.entries(g)) tipL[c] = med(a); }

// ================= ONTEM (D-1)
let d1dia = null;
for (let k = 1; k <= 7 && !d1dia; k++) { const d = addD(hoje, -k); if (dow(d) !== 0 && rotV.some(v => v.d === d)) d1dia = d; } // domingo não tem jornada
const D1 = { dia: d1dia, dlab: d1dia ? `${DSL[dow(d1dia)]} ${rdd(d1dia)}` : "", lido: `${rdd(hoje)} às ${fmt(agoraBR.getUTCHours() * 60 + agoraBR.getUTCMinutes())}`, P: [], cedo: [], r: {} };
if (d1dia) {
  const fim = dow(d1dia) === 6 ? 11 * 60 : 16 * 60;
  const L = VIS.filter(v => v.d === d1dia && !contratar(v.nome));
  const porN = {}; for (const v of L) (porN[v.nome] ||= []).push(v);
  for (const [full, vs] of Object.entries(porN)) {
    const n = nomeCurto(full), c = CAD[full] || {};
    const setor = setorCurto(vs.find(v => /DUCOCO|PROMOTOR VENDEDOR/i.test(v.setor || ""))?.setor || c.setor || vs[0].setor || "");
    D1.P.push([n, /\d/.test(setor) ? setor : "sem setor", vs[0].uf || UF]);
    vs.sort((a, b) => (toMin(a.ci) ?? 9999) - (toMin(b.ci) ?? 9999));
    D1.r[n] = vs.map(v => { const m = durV(v); return [nomeLoja(v.loja), v.st, v.ci ? v.ci.slice(0, 5) : "", v.co ? v.co.slice(0, 5) : "", m != null ? dur(m) : "", v.fora === "Sim", v.motivo || ""]; });
    const outs = vs.map(v => toMin(v.co)).filter(x => x != null);
    if (outs.length) { const last = Math.max(...outs); if (last < fim - 30) D1.cedo.push([n, fmt(last), fim - last]); }
  }
  D1.P.sort((a, b) => a[1].localeCompare(b[1], "pt", { numeric: true }));
  D1.cedo.sort((a, b) => b[2] - a[2]);
}

// ================= NOTAS
const PESOS = { rota: 40, tempo: 20, hora: 20, pesq: 20 };
const promAtivos = new Map(); // nome -> setor
for (const r of ROT) if (!contratar(r.nome) && r.ativo !== false) promAtivos.set(r.nome, r.setor || promAtivos.get(r.nome) || "");
const visP = {}; for (const v of VIS) (visP[v.nome] ||= []).push(v);
function comp(vs, [a, b]) {
  const W = vs.filter(v => entre(v.d, [a, b]));
  const prev = W.filter(v => v.fora !== "Sim" && !ISENTO(v.motivo));
  const f = prev.filter(feita).length;
  const C = {};
  C.rota = prev.length ? { v: f / prev.length, x: [f, prev.length] } : null;
  const comp = W.filter(feita).map(v => [v, durV(v)]).filter(([, m]) => m != null);
  let ok = 0, lon = 0, cur = 0;
  for (const [v, m] of comp) { const t = tipL[v.cnpj] ?? 60; if (m < 30) cur++; else if (m > 1.5 * t) lon++; else ok++; }
  C.tempo = comp.length ? { v: ok / comp.length, x: [ok, comp.length, lon, cur] } : null;
  const dias = {}; for (const v of W) { const m = toMin(v.ci); if (m != null) dias[v.d] = Math.min(dias[v.d] ?? 9999, m); }
  const dd = Object.values(dias), hok = dd.filter(m => m <= 7 * 60 + 30).length;
  C.hora = dd.length ? { v: hok / dd.length, x: [hok, dd.length] } : null;
  const pp = W.filter(feita).reduce((t, v) => t + v.pp, 0), pr = W.filter(feita).reduce((t, v) => t + Math.min(v.pr, v.pp), 0);
  C.pesq = pp ? { v: pr / pp, x: [pr, pp] } : null;
  let s = 0, w = 0; for (const k of Object.keys(PESOS)) if (C[k]) { s += C[k].v * PESOS[k]; w += PESOS[k]; }
  return { nota: prev.length >= 5 && w ? Math.round(s / w * 100) : null, base: prev.length, C };
}
const NOTP = [];
for (const [full, setor] of promAtivos) {
  const vs = visP[full] || [], c = CAD[full] || {};
  const A = comp(vs, J.A), B = comp(vs, J.B);
  const Ow = vs.filter(v => entre(v.d, J.O) && dow(v.d) >= 1 && dow(v.d) <= 5);
  const ini = {}, fim = {}; for (const v of Ow) { const a = toMin(v.ci), b = toMin(v.co); if (a != null) ini[v.d] = Math.min(ini[v.d] ?? 9999, a); if (b != null) fim[v.d] = Math.max(fim[v.d] ?? -1, b); }
  const mi = med(Object.values(ini)), mf = med(Object.values(fim));
  const g = {}; for (const v of vs) if (v.fora !== "Sim" && !ISENTO(v.motivo) && entre(v.d, [J.B[0], ref])) (g[v.d] ||= []).push(v);
  const D = Object.keys(g).sort().map(d => { const a = g[d], ci = a.map(v => toMin(v.ci)).filter(x => x != null);
    return [d, a.length, a.filter(feita).length, ci.length ? fmt(Math.min(...ci)) : "", a.filter(v => !feita(v)).map(v => [v.loja, v.st, v.motivo || ""])]; });
  const row = { id: full, n: full, s: setor || c.setor || "", uf: (vs[0] && vs[0].uf) || ufDoSetor(setor || c.setor), t: tel(c.cel), A, B, O: { ini: mi != null ? fmt(mi) : "", fim: mf != null ? fmt(mf) : "", dias: Object.keys(ini).length }, D };
  if (A.nota == null) row.novo = 1;
  NOTP.push(row);
}
NOTP.sort((a, b) => a.n.localeCompare(b.n, "pt"));
const NOT = { gerado: hoje, J, pesos: PESOS, P: NOTP,
  fonte: `Rock-at, view de visitas (${rdd(J.B[0])} a ${rdd(ref)}/${ref.slice(0, 4)})`,
  aviso: "Folga e feriado ficam fora das lojas previstas. Só promotores ativos no roteiro atual da Rock-at; quem tem menos de 5 lojas previstas em 30 dias aparece como \"Sem base\". Com menos de 10 lojas feitas a nota aparece como provisória, e item com menos de 5 visitas fica em cinza." };

// ================= RADAR
const DPT = d => rdd(d);
const ef = (vs, w, semFJ) => { const p = vs.filter(v => v.fora !== "Sim" && entre(v.d, w) && !ISENTO(v.motivo) && !(semFJ && FJ(v.motivo))); return [p.filter(feita).length, p.length]; };
const RPROM = [];
for (const [full, setor] of promAtivos) {
  const vs = (visP[full] || []).filter(v => v.d >= L4[0]);
  if (!vs.length) continue;
  const s = []; let sc = 0;
  const e1 = ef(vs, W1, true), e0 = ef(vs, W0, true);
  // dia a dia da semana W1 (seg a sáb): [feitas, previstas, marca] · marca: F folga/feriado, J falta justificada
  const d1 = [0, 1, 2, 3, 4, 5].map(i => { const d = addD(W1[0], i), x = vs.filter(v => v.fora !== "Sim" && v.d === d), p = x.filter(v => !ISENTO(v.motivo) && !FJ(v.motivo));
    return [p.filter(feita).length, p.length, x.some(v => ISENTO(v.motivo)) ? "F" : x.some(v => FJ(v.motivo)) ? "J" : ""]; });
  const p1 = e1[1] ? e1[0] / e1[1] : null, p0 = e0[1] ? e0[0] / e0[1] : null;
  if (p1 != null && p0 != null && e0[1] >= 3 && e1[1] >= 3 && p0 - p1 >= 0.15) { sc += 3; s.push(["q", `Efetividade caiu: ${e0[0]} de ${e0[1]} lojas (${DPT(W0[0])} a ${DPT(W0[1])}) → ${e1[0]} de ${e1[1]} (${DPT(W1[0])} a ${DPT(W1[1])})`]); }
  // dias sem nenhuma loja feita (4 semanas)
  const pd = {}; for (const v of vs) if (v.fora !== "Sim" && entre(v.d, L4)) (pd[v.d] ||= []).push(v);
  const zero = [];
  for (const [d, a] of Object.entries(pd)) {
    if (a.some(feita)) continue;
    if (a.every(v => ISENTO(v.motivo) || FJ(v.motivo))) continue;
    const ms = a.map(v => v.motivo || "");
    const tipo = ms.every(m => /FALTA INJUSTIFICADA/i.test(m)) ? "falta injustificada" : ms.every(m => /ROTEIRO INCOMPLETO/i.test(m)) ? "roteiro incompleto o dia todo"
      : a.every(v => !v.ci && !v.motivo) ? "sem check-in e sem justificativa" : ms.some(m => /FALTA INJUSTIFICADA/i.test(m)) ? "falta injustificada" : ms.some(m => /ROTEIRO INCOMPLETO/i.test(m)) ? "roteiro incompleto o dia todo" : "sem check-in e sem justificativa";
    zero.push([d, tipo]);
  }
  const porDow = {}; zero.forEach(([d]) => porDow[dow(d)] = (porDow[dow(d)] || 0) + 1);
  const rep = Object.entries(porDow).filter(([, k]) => k >= 2).sort((a, b) => b[1] - a[1])[0];
  if (zero.length >= 3 || rep) {
    sc += 2; const tp = {}; zero.forEach(([, t]) => tp[t] = (tp[t] || 0) + 1);
    s.push(["f", `${zero.length} dia(s) sem nenhuma loja feita em 4 semanas (${Object.entries(tp).map(([t, k]) => `${k} ${t}`).join(", ")})${rep ? `; repete na ${DS[+rep[0]]} (${rep[1]}x)` : ""}`]);
  }
  // falta justificada (informação)
  const fjd = [...new Set(vs.filter(v => v.fora !== "Sim" && entre(v.d, L2) && FJ(v.motivo)).map(v => v.d))].sort();
  if (fjd.length) s.push(["a", `Falta justificada em ${fjd.length} dia(s) desde ${DPT(L2[0])} (${fjd.map(DPT).join(", ")}): lojas do setor sem visita nesses dias`]);
  // roteiro incompleto
  const ri = vs.filter(v => v.fora !== "Sim" && entre(v.d, L2) && /ROTEIRO INCOMPLETO/i.test(v.motivo || ""));
  const rid = new Set(ri.map(v => v.d)).size;
  if (ri.length >= 3 && rid >= 2) { sc += 2; s.push(["r", `${ri.length} lojas justificadas como "roteiro incompleto" em ${rid} dias desde ${DPT(L2[0])}: o dia não fecha`]); }
  // entrada mais tarde
  const ent = w => { const g = {}; for (const v of vs) if (entre(v.d, w)) { const m = toMin(v.ci); if (m != null) g[v.d] = Math.min(g[v.d] ?? 9999, m); } const a = Object.values(g); return a.length ? a.reduce((x, y) => x + y, 0) / a.length : null; };
  const h0 = ent(W0), h1 = ent(W1);
  if (h0 != null && h1 != null && h1 - h0 >= 20 && h1 > 7 * 60 + 30) { sc += 1; s.push(["h", `Entrada mais tarde: 1º check-in médio ${fmt(h0)} → ${fmt(h1)} (limite 07:30)`]); }
  // visitas curtas
  const cur = w => vs.filter(v => entre(v.d, w) && feita(v) && durV(v) != null && durV(v) < 30).length;
  const c0 = cur(W0), c1 = cur(W1);
  if (c1 > c0 && c1 >= 3) { sc += 1; s.push(["c", `Visitas com menos de 30 min subiram: ${c0} → ${c1} na semana`]); }
  // sem foto de check-out
  const sf = vs.filter(v => entre(v.d, L2) && feita(v) && !v.fco).length;
  if (sf >= 3) { sc += 1; s.push(["p", `${sf} visitas concluídas sem foto de check-out desde ${DPT(L2[0])}: risco de coleta sem registro`]); }
  // dias com mais de 3 lojas no roteiro
  const g6 = {}; for (const v of vs) if (v.fora !== "Sim" && entre(v.d, L2) && !ISENTO(v.motivo)) g6[v.d] = (g6[v.d] || 0) + 1;
  const d6 = Object.values(g6).filter(k => k > 3).length;
  if (d6 >= 2) { sc += 1; s.push(["6", `${d6} dias com mais de 3 lojas no roteiro (regra de alerta)`]); }
  const ord = ["q", "f", "a", "r", "h", "c", "p", "6"];
  s.sort((a, b) => ord.indexOf(a[0]) - ord.indexOf(b[0]));
  if (s.length) RPROM.push({ n: full, setor, sc, s, e1, e0, d1, fj: fjd.length });
}
RPROM.sort((a, b) => b.sc - a.sc);
// colaboradores que saíram (inativos com visita no período)
const ult = {}; for (const v of VIS) if (!contratar(v.nome)) { const u = (ult[v.nome] ||= { d: "", at: v.ativo, setor: "" }); if (v.d >= u.d) { u.d = v.d; u.at = v.ativo; if (v.setor) u.setor = v.setor; } }
const antigos = Object.entries(ult).filter(([n, u]) => !ativo(u.at) && !promAtivos.has(n)).map(([n, u]) => ({ n, setor: u.setor, ult: u.d, saida: null, e: ef(visP[n] || [], L4) }))
  .sort((a, b) => b.ult.localeCompare(a.ult));
// setores sem promotor (roteiro com CONTRATAR)
const vg = {};
for (const r of ROT) if (contratar(r.nome)) {
  const setor = r.setor || String(r.nome).replace(/^CONTRATAR\s*-\s*/i, "");
  const x = (vg[setor] ||= { setor, uf: r.uf || UF, vis: 0, lojas: {} }); x.vis++;
  const di = diaIdx(r.dia); (x.lojas[r.loja] ||= new Set()); if (di != null) x.lojas[r.loja].add(di);
}
const vagos = Object.values(vg).map(x => {
  const ant = VIS.filter(v => !contratar(v.nome) && !promAtivos.has(v.nome) && v.setor && chave(v.setor) === chave(x.setor)).sort((a, b) => b.d.localeCompare(a.d))[0];
  return { setor: x.setor, uf: x.uf, vis: x.vis, novo: /PROMOTOR VENDEDOR/i.test(x.setor) && !ant ? true : undefined, antigo: ant ? ant.nome : null, ult: ant ? ant.d : null,
    lojas: Object.entries(x.lojas).map(([l, s]) => [l, [...s].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7)).map(i => DS[i])]) };
}).sort((a, b) => b.vis - a.vis);
// lojas esquecidas: com promotor, 7+ dias sem visita feita e 2+ perdidas em 4 semanas
const LJ = {};
for (const v of VIS) {
  const l = (LJ[v.cnpj || v.loja] ||= { loja: v.loja, rede: v.rede, uf: v.uf, cid: v.cidade, last: null, prog: 0, perd: 0, vago: 0, setor: "", nome: "", dn: "" });
  if (feita(v) && (!l.last || v.d > l.last)) l.last = v.d;
  if (v.fora !== "Sim" && entre(v.d, L4) && !ISENTO(v.motivo)) { l.prog++; if (!feita(v)) l.perd++; if (v.d >= l.dn) { l.dn = v.d; l.nome = v.nome; l.setor = v.setor || l.setor; } }
}
const rotAtivo = {}; for (const r of ROT) if (!contratar(r.nome) && r.ativo !== false && r.cnpj) rotAtivo[r.cnpj] = r.setor || rotAtivo[r.cnpj] || "";
const lojas = Object.entries(LJ).filter(([k, l]) => rotAtivo[k] !== undefined && l.prog && l.perd >= 2 && (!l.last || l.last <= addD(ref, -7)))
  .map(([k, { nome, dn, ...l }]) => ({ ...l, setor: rotAtivo[k] || l.setor })).sort((a, b) => b.perd - a.perd || String(a.last || "").localeCompare(String(b.last || "")));
// redes: semana × anterior
const RD = {};
for (const v of prevV) { const r = (RD[v.rede || "—"] ||= { rede: v.rede || "—", a: [0, 0], b: [0, 0] }); const k = entre(v.d, W1) ? "a" : entre(v.d, W0) ? "b" : null; if (!k) continue; r[k][1]++; if (feita(v)) r[k][0]++; }
const redes = Object.values(RD).filter(r => r.a[1] || r.b[1]).sort((a, b) => b.a[1] - a.a[1]);
// dia da semana (4 semanas)
const dowA = {}; for (let i = 1; i <= 6; i++) dowA[DS[i]] = [0, 0];
for (const v of prevV) if (entre(v.d, L4) && dow(v.d) >= 1) { dowA[DS[dow(v.d)]][1]++; if (feita(v)) dowA[DS[dow(v.d)]][0]++; }
const just = Object.entries(rotV.filter(v => entre(v.d, L4) && v.motivo).reduce((o, v) => (o[v.motivo] = (o[v.motivo] || 0) + 1, o), {})).sort((a, b) => b[1] - a[1]);
const RAD = { ref, W1, W0, L4, L2, prom: RPROM, antigos, vagos, lojas, redes, dow: dowA, just, aud: null };

// feriados: lojas e setores com visita no roteiro naquele dia da semana
const HB = JSON.parse(fs.readFileSync(new URL("./feriados.json", import.meta.url)));
const HOLS = HB.filter(h => h.d >= addD(hoje, -1) && h.d <= addD(hoje, 45) && (!h.uf || (h.uf === "SP") !== BR)).map(h => { // feriados nacionais e os da UF do escopo
  const di = dow(h.d), cid = h.cid ? new Set(h.cid.map(chave)) : null;
  const R = ROT.filter(r => diaIdx(r.dia) === di && (!h.uf || r.uf === h.uf) && (!cid || cid.has(chave(r.cidade))));
  const g = {}; for (const r of R) { const k = contratar(r.nome) ? "Setor sem promotor|" + (r.setor || r.nome.replace(/^CONTRATAR\s*-\s*/i, "")) : r.nome + "|" + (r.setor || ""); (g[k] ||= new Set()).add(r.loja); }
  return { ...h, prom: Object.entries(g).map(([k, s]) => [k.split("|")[0], k.split("|")[1], [...s].sort()]).sort((a, b) => b[2].length - a[2].length), lojas: new Set(R.map(r => r.loja)).size };
});

// ================= RUPTURA (Highlight)
const semanas = [...new Set(RUPR.map(r => r.w))].filter(w => w <= W1[0]).sort();
const iA = semanas.indexOf(W1[0]), wA = W1[0], wB = W0[0];
const MK = ["DUCOCO", "NOTCO", "FROOTY"];
const falta = r => r.s === "RUPTURA TOTAL";
const M = Object.fromEntries(MK.map(m => [m, semanas.map(() => [0, 0])]));
for (const r of RUPR) { const i = semanas.indexOf(r.w); if (i < 0) continue; M[r.t][i][0]++; if (falta(r)) M[r.t][i][1]++; }
// produtos
const pk = r => r.t + "|" + r.p;
const PRD = {}; for (const r of RUPR) { if (r.w !== wA && r.w !== wB) continue; const x = (PRD[pk(r)] ||= { n: r.p, m: r.t, c: r.cat || "", a: [0, 0], b: [0, 0] }); const k = r.w === wA ? "a" : "b"; x[k][0]++; if (falta(r)) x[k][1]++; }
const Pl = Object.values(PRD).sort((a, b) => b.a[0] - a.a[0] || a.n.localeCompare(b.n));
const pIdx = Object.fromEntries(Pl.map((p, i) => [p.m + "|" + p.n, i]));
// sequência de semanas em falta por loja × item (semana sem report não quebra)
const hist = {}; for (const r of RUPR) (hist[r.c + "|" + pk(r)] ||= {})[r.w] = falta(r);
const streak = key => { const h = hist[key]; let s = 0; for (let i = iA; i >= 0; i--) { const v = h[semanas[i]]; if (v === undefined) continue; if (v) s++; else break; } return s; };
// promotores e lojas
const promL = []; const pi = n => { const k = nomePL(n || "—"); let i = promL.indexOf(k); if (i < 0) { promL.push(k); i = promL.length - 1; } return i; };
const LJR = {};
for (const r of RUPR) {
  if (r.w !== wA && r.w !== wB) continue;
  const l = (LJR[r.c] ||= { n: r.loja, rede: r.rede || "", cid: titulo(r.cid || ""), col: "", dcol: "", a: [0, 0], b: [0, 0], dt: "", it: [] });
  const k = r.w === wA ? "a" : "b"; l[k][0]++; if (falta(r)) l[k][1]++;
  if (r.w === wA) { if (r.d > l.dt) l.dt = r.d; if (r.d >= l.dcol) { l.dcol = r.d; l.col = r.col; } if (falta(r)) l.it.push(`${pIdx[pk(r)]}.${streak(r.c + "|" + pk(r))}`); }
}
const LjA = Object.values(LJR).filter(l => l.a[0]);
const Lj = LjA.sort((a, b) => b.a[1] - a.a[1]).map(l => [l.n, l.rede, l.cid, pi(l.col), l.a[0], l.a[1], l.b[0], l.b[1], rdd(l.dt.slice(0, 10)), l.it.join(" "), ""]);
const agr = key => { const o = {}; for (const r of RUPR) { if (r.w !== wA && r.w !== wB) continue; const k = key(r); const x = (o[k] ||= { a: [0, 0], b: [0, 0], la: new Set(), lr: new Set() }); const kk = r.w === wA ? "a" : "b"; x[kk][0]++; if (falta(r)) x[kk][1]++; if (kk === "a") { x.la.add(r.c); if (falta(r)) x.lr.add(r.c); } } return o; };
const R = Object.entries(agr(r => r.rede || "—")).map(([k, x]) => [k, x.a[0], x.a[1], x.b[0], x.b[1], x.la.size, x.lr.size]).sort((a, b) => b[1] - a[1]);
const PRr = Object.entries(agr(r => { const l = LJR[r.c]; return l ? (l.col || "—") : (r.col || "—"); })).map(([k, x]) => [pi(k), x.a[0], x.a[1], x.b[0], x.b[1], x.la.size, x.lr.size]).sort((a, b) => b[2] - a[2]);
const ultRep = RUPR.filter(r => r.w === wA).reduce((m, r) => r.d > m ? r.d : m, "");
// cobertura: lojas do roteiro (promotor ativo) que tiveram pesquisa de ruptura na semana, por marca
const dig = s => String(s || "");
const rotL = new Set(ROT.filter(r => r.ativo !== false && !contratar(r.nome) && r.cnpj).map(r => dig(r.cnpj)));
const covW = w => { const o = {}, all = new Set(); for (const m of MK) o[m] = new Set(); for (const r of RUPR) if (r.w === w && rotL.has(dig(r.c))) { o[r.t].add(dig(r.c)); all.add(dig(r.c)); } return { ...Object.fromEntries(MK.map(m => [m, o[m].size])), T: all.size }; };
const COV = { rot: rotL.size, a: covW(wA), b: covW(wB) };
const RUP = { COV, W: semanas.map(rdd), M, P: Pl.map(p => [p.n, p.m, p.c, p.a[0], p.a[1], p.b[0], p.b[1]]), R, PR: PRr, prom: promL, Lj,
  RW: { a: `${rdd(wA)} a ${rdd(W1[1])}`, b: `${rdd(wB)} a ${rdd(W0[1])}`, ult: rdd(ultRep.slice(0, 10)), ini: rdd(semanas[0] || wA), fim: rdd(W1[1]) } };

// ================= resumo e gravação
const tot = w => MK.reduce((t, m) => { const i = semanas.indexOf(w); return i < 0 ? t : [t[0] + M[m][i][0], t[1] + M[m][i][1]]; }, [0, 0]);
const ta = tot(wA), tb = tot(wB), pc = x => x[0] ? (x[1] / x[0] * 100).toFixed(1) + "%" : "—";
const resumo = [
  `ref ${ref} · W1 ${W1.join("..")} · W0 ${W0.join("..")}`,
  `D-1 ${d1dia}: ${D1.P.length} promotores · ${Object.values(D1.r).flat().length} visitas (${["Completa", "Justificada", "Pendente"].map(s => s + " " + Object.values(D1.r).flat().filter(x => x[1] === s).length).join(", ")}) · saída cedo ${D1.cedo.length}`,
  `Notas: ${NOTP.length} promotores ativos · com nota ${NOTP.filter(p => p.A.nota != null).length} · média ${Math.round(NOTP.filter(p => p.A.nota != null).reduce((t, p) => t + p.A.nota, 0) / Math.max(1, NOTP.filter(p => p.A.nota != null).length))}%`,
  `Radar: ${RPROM.length} promotores com sinal (alto ${RPROM.filter(p => p.sc >= 5).length}) · ${vagos.length} setores sem promotor · ${lojas.length} lojas esquecidas · ${antigos.length} saíram · dias roteiro: ${[...new Set(ROT.map(r => r.dia))].join("/")}`,
  `Ruptura ${ESCOPO}: semana ${RUP.RW.a} = ${pc(ta)} (${ta[1]} de ${ta[0]}) · anterior ${RUP.RW.b} = ${pc(tb)} (${tb[1]} de ${tb[0]}) · ${Lj.length} lojas · ${Pl.length} produtos · semanas ${RUP.W.join(" ")}`,
  `Ruptura por marca (semana): ${MK.map(m => `${m} ${pc(M[m][iA] || [0, 0])}`).join(" · ")}`,
  `Cobertura da pesquisa (semana): ${MK.map(m => `${m} ${COV.a[m]} de ${COV.rot}`).join(" · ")} lojas do roteiro`,
];
console.log(resumo.join("\n"));
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, "### Histórico " + ESCOPO + "\n" + resumo.map(x => "- " + x).join("\n") + "\n");

const dados = { ref, gerado: new Date().toISOString(), D1, NOT, RAD, HOLS, RUP };
const txt = JSON.stringify(dados);
console.log(`tamanho: ${Math.round(txt.length / 1024)} KB`);
if (process.env.SAIDA) fs.writeFileSync(process.env.SAIDA, txt);
if (fsdb && !process.env.SO_TESTE) {
  // acima de 900 KB o documento é gravado em partes (escopo.mjs)
  await grava(fsdb, "painel/historico" + SUF, { ref, lida_em: new Date().toISOString() }, txt);
  await grava(fsdb, "painel/leitura_notas" + SUF, { lida_em: new Date().toISOString() }, JSON.stringify(NOT));
  console.log("gravado no Firestore");
}
