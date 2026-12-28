// Consulta de loja: uma ficha por loja do roteiro Ducoco (SP) -> Firestore (coleção "lojas" + índice).
// Ficha: dias desde a última visita concluída, última visita, promotor atual, 4 semanas (feitas x previstas
// pelo roteiro + avulsas), dias do roteiro e próxima visita, fotos de gôndola por marca (última visita com
// fotos, 60 dias) e visitas das últimas 8 semanas.
// Previstas em 4 semanas = visitas por semana no roteiro x 4 (a view apaga as pendentes depois que o dia fecha).
import pg from "pg";
import fs from "node:fs";
import { initializeApp, cert, getApps } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

import { ESCOPO, SUF, ufIs } from "./escopo.mjs"; // SP ou BR (28/12/2026); fichas na mesma coleção "lojas", índice separado
const agoraBR = new Date(Date.now() - 3 * 3600e3);
const hoje = agoraBR.toISOString().slice(0, 10);
const DS = ["dom", "seg", "ter", "qua", "qui", "sex", "sáb"];
const DIA_IDX = { domingo: 0, segunda: 1, terca: 2, quarta: 3, quinta: 4, sexta: 5, sabado: 6 };
const semAc = s => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "");
const MAP = JSON.parse(fs.readFileSync(new URL("./mapas.json", import.meta.url)));
const chave = s => semAc(s).toUpperCase().replace(/\s+-\s+(SP|AC|AL|AM|AP|BA|CE|DF|ES|GO|MA|MG|MS|MT|PA|PB|PE|PI|PR|RJ|RN|RO|RR|RS|SC|SE|TO)\s*$/, "").replace(/\s+/g, " ").trim();
const LOJA = Object.fromEntries(MAP.LOJAS.map(l => [chave(l), l]));
const CURTO = Object.fromEntries(Object.entries(MAP.FULL).map(([c, f]) => [f, c]));
const PEQ = new Set(["DA", "DE", "DO", "DAS", "DOS", "E"]);
const ACENTO = { ASSAI: "Assaí", ATACADAO: "Atacadão", SAO: "São", JOSE: "José", JOAO: "João", ANDRE: "André", MAUA: "Mauá", CARAPICUIBA: "Carapicuíba", TATUAPE: "Tatuapé", FLORIANOPOLIS: "Florianópolis", ESPERANCA: "Esperança", CARRAO: "Carrão", JACANA: "Jaçanã", GRAVATAI: "Gravataí", AGUA: "Água" };
const titulo = s => String(s).toLowerCase().split(/\s+/).map((w, i) => { const U = w.toUpperCase(); if (ACENTO[U]) return ACENTO[U]; if (i && PEQ.has(U)) return w; if (/^\d/.test(w)) return w.toUpperCase(); return w.charAt(0).toUpperCase() + w.slice(1); }).join(" ");
const nomeLoja = n => LOJA[chave(n)] || titulo(chave(n));
const nomeCurto = f => CURTO[f] || titulo(String(f).split(/\s+/).filter((w, i) => i === 0 || !PEQ.has(w)).slice(0, 2).join(" "));
const setorCurto = s => String(s || "").replace(/^DUCOCO\s+/, "").replace(/^PROMOTOR VENDEDOR\s+/, "PV ").trim();
const dt = d => { const x = new Date(String(d).slice(0, 10) + "T12:00:00Z"); return `${DS[x.getUTCDay()]} ${String(x.getUTCDate()).padStart(2, "0")}/${String(x.getUTCMonth() + 1).padStart(2, "0")}`; };
const iso = d => (d instanceof Date ? d.toISOString() : String(d)).slice(0, 10);
const diasEntre = (a, b) => Math.round((new Date(b + "T12:00:00Z") - new Date(a + "T12:00:00Z")) / 864e5);
const hm = s => s ? String(s).slice(0, 5) : "";
const urls = v => String(v || "").split(/[\s,;|]+(?=https?:)/).map(x => x.trim()).filter(x => /^https?:\/\//.test(x));

const db = new pg.Client({ host: process.env.DB_HOST, port: +(process.env.DB_PORT || 5432), database: process.env.DB_NAME,
  user: process.env.DB_USER, password: process.env.DB_PASSWORD, ssl: { rejectUnauthorized: false }, connectionTimeoutMillis: 15000, statement_timeout: 120000 });
await db.connect();
await db.query("begin transaction read only");
const q = async (s, p) => (await db.query(s, p)).rows;

const rot = await q(`select pdv_nome loja, pdv_cidade cidade, pdv_uf_sigla::text uf, colaborador_nome nome, colaborador_setor setor, colaborador_ativo ativo, frequencia freq, dia_semana dia
  from public.pdvq_roteiro_linha where ambiente_nome='DUCOCO' and ${ufIs("pdv_uf_sigla")}`);
// toda loja é identificada pelo NOME (decisão de 22/12/2026: CNPJ não é usado; parte das lojas vem sem CNPJ na Rock-at)
rot.splice(0, rot.length, ...rot.filter(r => r.loja));
for (const r of rot) r.k = chave(r.loja);
const nomes = [...new Set(rot.map(r => r.loja))];
// linha de vaga ("CONTRATAR - DUCOCO SP - FT - 10") pode vir sem setor: tira do nome
for (const r of rot) if (!r.setor) r.setor = ((/DUCOCO\s+[A-Z]{2}\s*-\s*FT\s*-\s*\d+/i.exec(r.nome || "") || [])[0] || "");
const vis = await q(`select pdv_nome loja, visita_data::text d, colaborador_nome nome, visita_status st, visita_fora_roteiro fora,
  nullif(visita_check_in_manual,'') ci, nullif(visita_check_out_manual,'') co
  from public.pdvq_visitas where ambiente_nome='DUCOCO' and pdv_nome = any($1) and visita_data between $2::date - 56 and $2::date
  order by visita_data desc, nullif(visita_check_in_manual,'') desc nulls last`, [nomes, hoje]);
for (const v of vis) v.k = chave(v.loja);
// setor com dois ativos no roteiro: fica quem fez loja nos últimos 14 dias (ex.: FT-13, Luan Kacone × Paulo Melo)
{ const lim = new Date(Date.parse(hoje + "T12:00:00Z") - 14 * 864e5).toISOString().slice(0, 10), feitas = new Set(vis.filter(v => v.d >= lim && /^complet/i.test(v.st || "")).map(v => v.nome)), por = {};
  for (const r of rot) if (r.setor && !/^CONTRATAR/i.test(r.nome || "") && r.ativo !== false) (por[r.setor] ||= new Set()).add(r.nome);
  const s = new Set(); for (const ns of Object.values(por)) if (ns.size > 1 && [...ns].some(n => feitas.has(n))) for (const n of ns) if (!feitas.has(n)) s.add(n);
  if (s.size) { console.log(`roteiro: ${s.size} sobra(s) de cadastro fora do cálculo`); for (let i = rot.length - 1; i >= 0; i--) if (s.has(rot[i].nome)) rot.splice(i, 1); } }
const FOTOS = { Ducoco: "pdvq_exec_ducoco_fotos_categoria", NotCo: "pdvq_exec_notco_fotos_categoria", Frooty: "pdvq_exec_frooty_fotos_categoria" };
const fot = {};
for (const [marca, tab] of Object.entries(FOTOS)) {
  const rows = await q(`select "Nome do PDV" loja, "Data e Hora da pesquisa"::text d, "FOTO DO ANTES" a, "FOTO DO DEPOIS" b, "FOTO DO PONTO EXTRA" c
    from public.${tab} where "Nome do PDV" = any($1) and "Data e Hora da pesquisa" >= $2::date - 60 order by "Data e Hora da pesquisa" desc`, [nomes, hoje]);
  for (const r of rows) {
    const f = ((fot[chave(r.loja)] ||= {})[marca] ||= { d: r.d.slice(0, 10), u: [] });
    if (r.d.slice(0, 10) !== f.d || f.u.length >= 12) continue; // só o dia mais recente com fotos
    for (const [tipo, v] of [["Antes", r.a], ["Depois", r.b], ["Ponto extra", r.c]]) for (const u of urls(v)) if (f.u.length < 12 && !f.u.some(x => x[0] === u)) f.u.push([u, tipo]);
  }
}
await db.query("rollback"); await db.end();

// monta as fichas
const porLoja = {};
for (const r of rot) {
  const L = (porLoja[r.k] ||= { k: r.k, n: nomeLoja(r.loja), cid: titulo(r.cidade || ""), uf: r.uf, rot: [] });
  L.rot.push(r);
}
const visPor = {};
for (const v of vis) (visPor[v.k] ||= []).push(v);
const fichas = [], idx = [];
// vaga: "Vaga em Aberto - 10" (número do setor), padrão pedido em 22/12/2026
const vagaLbl = x => { const m = /FT\s*-\s*(\d+)/i.exec(x || ""); return "Vaga em Aberto" + (m ? " - " + m[1] : ""); };
const docId = k => (ESCOPO === "BR" ? "br-" : "n-") + semAc(String(k)).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
for (const L of Object.values(porLoja)) {
  const R = L.rot;
  const titular = R.find(r => !/^CONTRATAR/i.test(r.nome)) || R[0];
  const vaga = /^CONTRATAR/i.test(titular.nome);
  const dias = [...new Set(R.map(r => DIA_IDX[semAc(r.dia).toLowerCase().replace("-feira", "").trim()]).filter(x => x != null))].sort();
  const V = visPor[L.k] || [];
  const comp = V.filter(v => v.st === "Completa");
  const ult = comp[0];
  const diasDesde = ult ? diasEntre(ult.d, hoje) : null;
  const ini4 = new Date(new Date(hoje + "T12:00:00Z") - 27 * 864e5).toISOString().slice(0, 10);
  const v4 = V.filter(v => v.d >= ini4);
  const feitas4 = v4.filter(v => v.st === "Completa" && v.fora !== "Sim").length;
  const av4 = v4.filter(v => v.st === "Completa" && v.fora === "Sim").length;
  // próxima visita pelo roteiro (hoje conta se ainda não houve visita completa hoje)
  let prox = null;
  for (let k = 0; k < 8 && dias.length; k++) {
    const d = new Date(new Date(hoje + "T12:00:00Z").getTime() + k * 864e5);
    if (dias.includes(d.getUTCDay()) && !(k === 0 && comp.some(v => v.d === hoje))) { prox = d.toISOString().slice(0, 10); break; }
  }
  const status = diasDesde == null ? "sem visita" : diasDesde <= 7 ? "em dia" : diasDesde <= 13 ? "atenção" : "atrasada";
  const f = {
    id: docId(L.k), n: L.n, cid: L.cid, uf: L.uf, setor: setorCurto(titular.setor), prom: vaga ? vagaLbl(titular.setor || titular.nome) : nomeCurto(titular.nome),
    dias: diasDesde, status,
    ult: ult ? { d: dt(ult.d), h: ult.ci ? `${hm(ult.ci)}–${hm(ult.co) || "…"}` : "", p: nomeCurto(ult.nome), av: ult.fora === "Sim" } : null,
    s4: { feitas: feitas4, prev: dias.length * 4, av: av4, periodo: `${dt(ini4)} a ${dt(hoje)}` },
    rot: { dias, freq: R[0].freq || "", prox: prox ? dt(prox) : "", p: vaga ? vagaLbl(titular.setor || titular.nome) : nomeCurto(titular.nome) },
    fotos: Object.fromEntries(Object.entries(fot[L.k] || {}).map(([m, x]) => [m, { d: dt(x.d), u: x.u }])),
    vis: V.slice(0, 40).map(v => [dt(v.d), /^CONTRATAR/i.test(v.nome || "") ? vagaLbl(v.nome) : nomeCurto(v.nome), hm(v.ci), hm(v.co), v.st, v.fora === "Sim" ? 1 : 0]),
    vper: `${dt(new Date(new Date(hoje + "T12:00:00Z") - 56 * 864e5).toISOString())} a ${dt(hoje)}`,
    gerado: hoje + " " + agoraBR.toISOString().slice(11, 16),
  };
  fichas.push(f);
  idx.push([f.id, f.n, f.cid, f.uf, f.setor, f.prom, f.status, f.dias]);
}
idx.sort((a, b) => a[1].localeCompare(b[1], "pt"));
const comFoto = fichas.filter(f => Object.keys(f.fotos).length).length;
const resumo = `lojas ${fichas.length} · com foto em 60 dias ${comFoto} · em dia ${fichas.filter(f => f.status === "em dia").length} · atenção ${fichas.filter(f => f.status === "atenção").length} · atrasadas ${fichas.filter(f => f.status === "atrasada").length} · sem visita em 8 semanas ${fichas.filter(f => f.status === "sem visita").length}`;
console.log(resumo);
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n### Consulta de loja ${ESCOPO}\n${resumo}\n`);

if (process.env.FIREBASE_SERVICE_ACCOUNT && !process.env.SO_TESTE) {
  if (!getApps().length) initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
  const fsdb = getFirestore();
  for (let i = 0; i < fichas.length; i += 400) {
    const b = fsdb.batch();
    for (const f of fichas.slice(i, i + 400)) b.set(fsdb.doc(`lojas/${f.id}`), { dados: JSON.stringify(f) });
    await b.commit();
  }
  await fsdb.doc("painel/lojas_idx" + SUF).set({ gerado: new Date().toISOString(), dados: JSON.stringify(idx) });
  console.log("fichas gravadas");
}
