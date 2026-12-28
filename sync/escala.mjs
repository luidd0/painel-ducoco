// Escala 5x2 (Ducoco SP) -> Firestore "painel/escala".
// Junta a planilha de escala (Firestore "config/escala_planilha", carregada pelo painel ou pela semente)
// com o roteiro atual da Rock-at e calcula o impacto da folga por loja, setor e polo.
// Regras:
//  Loja identificada pelo NOME. Semana típica do roteiro (dias da semana com linha de roteiro).
//  A visita de um dia continua se algum setor que atende a loja naquele dia trabalha nesse dia.
//  Setor fora da planilha: considerado trabalhando todos os dias.
//  Criticidade: C = loja fica sem visita na semana · A = tinha 2+ e cai para 1 · M = perde visita · S = sem impacto.
//  Supervisão (SP ou SPI) vem da coluna "Supervisão" da planilha.
import pg from "pg";
import { initializeApp, cert, getApps } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

import { ESCOPO, SUF, BR, ufIs } from "./escopo.mjs"; // SP ou BR (28/12/2026)
const UF = ESCOPO;
const semAc = s => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "");
const chave = s => semAc(s).toUpperCase().replace(/\s+-\s+(SP|AC|AL|AM|AP|BA|CE|DF|ES|GO|MA|MG|MS|MT|PA|PB|PE|PI|PR|RJ|RN|RO|RR|RS|SC|SE|TO)\s*$/, "").replace(/\s+/g, " ").trim();
const DIAS = { segunda: 0, terca: 1, quarta: 2, quinta: 3, sexta: 4, sabado: 5, domingo: 6 }; // seg = 0 … dom = 6
const diaIdx = s => DIAS[semAc(s).toLowerCase().replace(/-feira/, "").trim()] ?? null;
const SIG = ["SEG", "TER", "QUA", "QUI", "SEX", "SÁB", "DOM"];
const setorNorm = s => { const m = /([A-Z]{2})\s*-\s*FT\s*-\s*(\d+)/i.exec(String(s || "")); return m ? `DUCOCO ${m[1].toUpperCase()} - FT - ${m[2].padStart(2, "0")}` : ""; };
const canalDe = n => /ATACAD|ASSAI|SPANI|TENDA|MAKRO|ROLDAO|SAMS|MAX ATAC|MIX MATEUS|ATACAREJO|ATACADISTA/i.test(n) ? "Atacarejo" : /HIPER/i.test(n) ? "Hipermercado" : "Supermercado";

if (!getApps().length) initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
const fsdb = getFirestore();
// SP: planilha de escala. BR: planilha própria (config/escala_planilha_br) se existir; sem ela, a escala sai do roteiro (sem folga conhecida)
const pl = await fsdb.doc("config/escala_planilha" + SUF).get();
if (!pl.exists && !BR) { console.log("escala: planilha ainda não carregada (config/escala_planilha)"); process.exit(0); }
const PL = pl.exists ? pl.data() : { fonte: "roteiro da Rock-at (sem planilha de escala do BR: folgas não informadas)" };
let ESCP = pl.exists ? JSON.parse(PL.dados) : null; // [{setor, col, sup, fol, dias:[seg..dom 1/0], obs}]
const old = await fsdb.doc("painel/escala" + SUF).get();
const POLO0 = {}; if (old.exists) { try { for (const s of JSON.parse(old.data().dados).S || []) POLO0[s.setor] = s.polo; } catch {} }

const db = new pg.Client({ host: process.env.DB_HOST, port: +(process.env.DB_PORT || 5432), database: process.env.DB_NAME,
  user: process.env.DB_USER, password: process.env.DB_PASSWORD, ssl: { rejectUnauthorized: false }, connectionTimeoutMillis: 15000, statement_timeout: 120000 });
await db.connect();
await db.query("begin transaction read only");
const ROT = (await db.query(`select pdv_uf_sigla::text uf, colaborador_nome nome, colaborador_setor setor, colaborador_ativo ativo, pdv_nome loja, pdv_rede rede, pdv_cidade cidade, dia_semana dia
  from public.pdvq_roteiro_linha where ambiente_nome='DUCOCO' and ${ufIs("pdv_uf_sigla")}`)).rows;
await db.query("rollback"); await db.end();

// BR sem planilha: um setor por linha de roteiro, trabalhando nos dias em que tem loja; a "supervisão" é a UF
if (!ESCP) { const m = {}; for (const r of ROT) { if (!r.loja || (r.ativo === false && !/^CONTRATAR/i.test(r.nome || ""))) continue; const st = setorNorm(r.setor) || setorNorm(r.nome); const d = diaIdx(r.dia); if (!st || d == null) continue;
    const x = (m[st] ||= { setor: st, col: "", sup: r.uf, fol: "", dias: [0, 0, 0, 0, 0, 0, 0], obs: "sem planilha de escala" }); x.dias[d] = 1; if (!/^CONTRATAR/i.test(r.nome || "")) x.col ||= r.nome; else x.col ||= "Vaga em Aberto"; }
  ESCP = Object.values(m).sort((a, b) => a.setor.localeCompare(b.setor, "pt", { numeric: true })); }
const ufS = {}; for (const r of ROT) { const st = setorNorm(r.setor) || setorNorm(r.nome); if (st) ufS[st] ||= r.uf; }
const E = Object.fromEntries(ESCP.map(x => [setorNorm(x.setor), x]));
const trab = (setor, d) => { const x = E[setor]; return !x || !!x.dias[d]; };
// linhas válidas: promotor ativo ou vaga (CONTRATAR); setor normalizado
const linhas = ROT.filter(r => r.loja && (r.ativo !== false || /^CONTRATAR/i.test(r.nome || ""))).map(r => ({ ...r, s: setorNorm(r.setor) || setorNorm(r.nome), d: diaIdx(r.dia), k: chave(r.loja) }))
  .filter(r => r.s && r.d != null);
// cidade principal de cada setor (para setor sem polo conhecido)
const cidS = {}; for (const r of linhas) { const c = (cidS[r.s] ||= {}); c[r.cidade] = (c[r.cidade] || 0) + 1; }
const topCid = s => Object.entries(cidS[s] || {}).sort((a, b) => b[1] - a[1]).map(([c]) => c);
const tc = s => String(s || "").toLowerCase().replace(/(^|\s)\S/g, c => c.toUpperCase());
const poloDe = s => (E[s] && E[s].polo) || POLO0[s] || (topCid(s)[0] ? tc(topCid(s)[0]) : "Sem polo");
const supDe = s => (E[s] && E[s].sup) || (BR ? ufS[s] || "BR" : "SP");

// por loja
const LJ = {};
for (const r of linhas) {
  const l = (LJ[r.k] ||= { pdv: r.loja, rede: r.rede || "", cid: r.cidade || "", dias: {}, setores: new Set(), prom: "" });
  (l.dias[r.d] ||= new Set()).add(r.s); l.setores.add(r.s);
  if (!/^CONTRATAR/i.test(r.nome || "")) l.prom = l.prom || r.nome;
}
let id = 0; const L = [], IM = [];
for (const l of Object.values(LJ)) {
  id++;
  const ds = Object.keys(l.dias).map(Number), fa = ds.length;
  const perde = ds.filter(d => ![...l.dias[d]].some(s => trab(s, d)));
  const fd = fa - perde.length, vp = perde.length;
  const cr = fd === 0 ? "C" : fa >= 2 && fd === 1 ? "A" : vp > 0 ? "M" : "S";
  const s0 = [...l.setores].sort()[0];
  const prom = l.prom || (E[s0] ? E[s0].col : "Vaga em Aberto");
  L.push({ uf: BR ? ufS[s0] || UF : UF, sup: supDe(s0), polo: poloDe(s0), rede: l.rede, ban: l.rede, canal: canalDe(l.pdv + " " + l.rede), id, pdv: l.pdv, cid: l.cid, prom: E[s0] ? E[s0].col : prom, fa, fd, vp, cr });
  for (const d of perde) for (const s of l.dias[d]) IM.push({ setor: s, id, dia: SIG[d], fa, fd });
}
// por setor
const S = ESCP.map(x => {
  const s = setorNorm(x.setor), my = linhas.filter(r => r.s === s);
  const lojas = [...new Set(my.map(r => r.k))];
  const va = lojas.reduce((t, k) => t + new Set(my.filter(r => r.k === k).map(r => r.d)).size, 0);
  const vd = lojas.reduce((t, k) => t + [...new Set(my.filter(r => r.k === k).map(r => r.d))].filter(d => trab(s, d)).length, 0);
  const lr = lojas.filter(k => { const l = LJ[k]; return l && Object.keys(l.dias).some(d => ![...l.dias[d]].some(z => trab(z, +d))); }).length;
  return { uf: BR ? ufS[s] || x.sup || UF : UF, sup: x.sup || (BR ? ufS[s] || "BR" : "SP"), polo: poloDe(s), setor: s, col: x.col, cid: topCid(s).slice(0, 3).join(", "), lj: lojas.length, va, fol: x.fol, dias: x.dias, vp: va - vd, vd, lr, obs: x.obs || "" };
});
// por polo
const PO = Object.values(S.reduce((o, x) => { const p = (o[x.sup + "|" + x.polo] ||= { uf: BR ? x.uf : UF, sup: x.sup, polo: x.polo, n: 0, t: 0, q: 0, qi: 0 }); p.n++; if (x.fol === "TER") p.t++; if (x.fol === "QUA") p.q++; if (x.fol === "QUI") p.qi++; return o; }, {}))
  .map(p => ({ ...p, min: p.n - Math.max(p.t, p.q, p.qi), st: p.n === 1 ? "Promotor único no polo – dia de menor impacto" : p.n - Math.max(p.t, p.q, p.qi) > 0 ? "OK – polo sempre coberto" : "Atenção – polo fica sem promotor em um dia" }))
  .sort((a, b) => a.sup.localeCompare(b.sup) || a.polo.localeCompare(b.polo));
const ESC = { S, L, IM, PO, fonte: PL.fonte || "planilha de escala", base: `roteiro Rock-at de ${new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10).split("-").reverse().join("/")} · ${linhas.length} linhas · ${S.length} setores (${[...new Set(S.map(x => x.sup))].sort().map(u => `${u} ${S.filter(x => x.sup === u).length}`).join(" · ")})` };

const porSup = [...new Set(S.map(x => x.sup))].sort().map(u => `${u} ${S.filter(x => x.sup === u).length}`).join(", ");
const resumo = `escala: ${S.length} setores (${porSup}) · ${L.length} lojas · perdem visita ${L.filter(l => l.vp > 0).length} · sem visita na semana ${L.filter(l => l.cr === "C").length}`;
console.log(resumo);
if (process.env.GITHUB_STEP_SUMMARY) (await import("node:fs")).appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n### Escala 5x2 ${ESCOPO}\n${resumo}\n`);
if (!process.env.SO_TESTE) { await fsdb.doc("painel/escala" + SUF).set({ lida_em: new Date().toISOString(), dados: JSON.stringify(ESC) }); console.log("escala gravada"); }
