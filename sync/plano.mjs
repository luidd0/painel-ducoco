// Leitura ao vivo do Plano de ação (Ducoco SP) a partir da view da Rock-at -> Firestore.
// Regras (as mesmas documentadas no painel, em "Fontes e Dados"):
//  previstas = visitas do roteiro do dia; feitas = completas; em andamento = check-in sem check-out;
//  sem check-in = nenhuma visita com check-in e nem todas justificadas; falta = todas as do roteiro justificadas.
//  precisa = por loja que falta: tempo típico (mediana das completas em 30 dias; sem histórico 60 min)
//            + deslocamento (linha reta x 1,4 a 25 km/h, de 10 a 120 min; sem coordenada 20 min);
//            na loja atual só o que falta do tempo típico; ordem: a mais próxima primeiro.
//  resta = da leitura até o fim da jornada (seg-sex 16h, sáb 11h). saldo = resta - precisa.
//  nível: r = sem check-in, falta ou saldo < -30; a = saldo < 0 ou < 20 com lojas por fazer; g = o resto. Sem loja pendente: g.
//  terminou cedo = fez todas e o último check-out foi 60 min ou mais antes do fim.
//  visita curta = completa com menos de 30 min entre check-in e check-out manuais.
import pg from "pg";
import fs from "node:fs";
import { initializeApp, cert } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

import { ESCOPO, SUF, ufIs, doEscopo } from "./escopo.mjs"; // SP ou BR (28/12/2026)
const agoraBR = new Date(Date.now() - 3 * 3600e3);
const hoje = process.env.DIA || agoraBR.toISOString().slice(0, 10);
const hhmm = d => d.toISOString().slice(11, 16);
const nowMin = process.env.DIA ? 24 * 60 : agoraBR.getUTCHours() * 60 + agoraBR.getUTCMinutes();
const sabado = new Date(hoje + "T12:00:00Z").getUTCDay() === 6;
const FIM = sabado ? 11 * 60 : 16 * 60;
// fuso: a jornada termina 16h (sáb 11h) no horário local; MT, MS, AM, RO e RR estão 1h atrás de Brasília, AC 2h
const ATRAS = { MT: 1, MS: 1, AM: 1, RO: 1, RR: 1, AC: 2 };
const toMin = s => { if (!s) return null; const [h, m] = String(s).split(":"); return +h * 60 + +m; };
const fmt = m => String(Math.floor(m / 60)).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0");
const dur = m => Math.floor(m / 60) + ":" + String(m % 60).padStart(2, "0");

// nomes e lojas no padrão do painel
const MAP = JSON.parse(fs.readFileSync(new URL("./mapas.json", import.meta.url)));
const semAc = s => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "");
const chave = s => semAc(s).toUpperCase().replace(/\s+-\s+(SP|AC|AL|AM|AP|BA|CE|DF|ES|GO|MA|MG|MS|MT|PA|PB|PE|PI|PR|RJ|RN|RO|RR|RS|SC|SE|TO)\s*$/, "").replace(/\s+/g, " ").trim();
const LOJA = Object.fromEntries(MAP.LOJAS.map(l => [chave(l), l]));
const CURTO = Object.fromEntries(Object.entries(MAP.FULL).map(([c, f]) => [f, c]));
const ACENTO = { ASSAI: "Assaí", ATACADAO: "Atacadão", SAO: "São", JOSE: "José", JOAO: "João", ANDRE: "André", MAUA: "Mauá", CARAPICUIBA: "Carapicuíba", TATUAPE: "Tatuapé", FLORIANOPOLIS: "Florianópolis", ESPERANCA: "Esperança", CARRAO: "Carrão", JACANA: "Jaçanã", GRAVATAI: "Gravataí", AGUA: "Água", FABIO: "Fábio", ANTONIO: "Antônio", DAMIAO: "Damião", FLAVIO: "Flávio" };
const PEQ = new Set(["DA", "DE", "DO", "DAS", "DOS", "E"]);
const titulo = s => String(s).toLowerCase().split(/\s+/).map((w, i) => {
  const U = w.toUpperCase(); if (ACENTO[U]) return ACENTO[U]; if (i && PEQ.has(U)) return w;
  if (/^\d|^(24hrs|km|br|jk)$/i.test(w)) return /^24hrs$/i.test(w) ? "24HRS" : w.toUpperCase() === "JK" ? "Jk" : w.toUpperCase();
  return w.charAt(0).toUpperCase() + w.slice(1); }).join(" ");
const nomeLoja = n => LOJA[chave(n)] || titulo(chave(n));
const nomeCurto = f => CURTO[f] || titulo(f.split(/\s+/).filter((w, i) => i === 0 || !PEQ.has(w)).slice(0, 2).join(" "));
const setorCurto = s => String(s || "").replace(/^DUCOCO\s+/, "").replace(/^PROMOTOR VENDEDOR\s+/, "PV ").trim();
const tel = c => { const d = String(c || "").replace(/\D/g, "").replace(/^55(?=\d{10,11}$)/, ""); return d.length === 11 ? `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}` : d.length === 10 ? `(${d.slice(0, 2)}) ${d.slice(2, 6)}-${d.slice(6)}` : ""; };

// deslocamento
const km = (a, b) => { const R = 6371, r = x => x * Math.PI / 180, dLa = r(b[0] - a[0]), dLo = r(b[1] - a[1]);
  return 2 * R * Math.asin(Math.sqrt(Math.sin(dLa / 2) ** 2 + Math.cos(r(a[0])) * Math.cos(r(b[0])) * Math.sin(dLo / 2) ** 2)); };
const desloc = (a, b) => (!a || !b) ? 20 : Math.min(120, Math.max(10, Math.round(km(a, b) * 1.4 / 25 * 60)));

const db = new pg.Client({ host: process.env.DB_HOST, port: +(process.env.DB_PORT || 5432), database: process.env.DB_NAME,
  user: process.env.DB_USER, password: process.env.DB_PASSWORD, ssl: { rejectUnauthorized: false }, connectionTimeoutMillis: 15000, statement_timeout: 90000 });
await db.connect();
await db.query("begin transaction read only");
const q = async (s, p) => (await db.query(s, p)).rows;

const vis = await q(`select user_id, colaborador_nome nome, setor, colaborador_perfil perfil, pdv_uf_sigla uf, pdv_nome loja, pdv_cnpj cnpj, pdv_cidade cidade,
  visita_status st, visita_fora_roteiro fora, nullif(visita_check_in_manual,'') ci, nullif(visita_check_out_manual,'') co, nullif(visita_check_in_automatico,'') cia, visita_justificativa_motivo motivo, (coalesce(visita_justificativa_obs,'') ~* 'atest') atest
  from public.pdvq_visitas where ambiente_nome='DUCOCO' and visita_data=$1::date and ${ufIs("pdv_uf_sigla")} and colaborador_nome not ilike 'CONTRATAR%'
  order by colaborador_nome, nullif(visita_check_in_manual,'') nulls last`, [hoje]);
// loja identificada pelo NOME (22/12/2026): o campo cnpj passa a guardar a chave do nome; o CNPJ real fica em cj só para achar a coordenada
for (const v of vis) { v.cj = v.cnpj; v.cnpj = chave(v.loja); }
const lojasK = [...new Set(vis.map(v => v.cnpj).filter(Boolean))];
const lojasN = [...new Set(vis.map(v => v.loja).filter(Boolean))], cjs = [...new Set(vis.map(v => v.cj).filter(Boolean))];
const tip = Object.fromEntries((await q(`select pdv_nome c, round(percentile_cont(0.5) within group (order by extract(epoch from visita_tempo_loja_manual::interval)/60)) m
  from public.pdvq_visitas where ambiente_nome='DUCOCO' and visita_status='Completa' and pdv_nome = any($1) and visita_data between $2::date - 30 and $2::date - 1
  and visita_tempo_loja_manual ~ '^\\d+:\\d\\d' and visita_tempo_loja_manual::interval > interval '0' group by 1`, [lojasN, hoje])).map(r => [chave(r.c), +r.m]));
// coordenada pelo nome da loja (cadastro de PDVs); o CNPJ só ajuda quando o nome do cadastro é diferente
const geo = {};
{ const rows = (await q(`select nome, cnpj, latitude la, longitude lo from public.pdvq_base_pdvs where ${ufIs("uf")}`)).filter(r => +r.la && +r.lo);
  const porCj = Object.fromEntries(rows.filter(r => r.cnpj).map(r => [r.cnpj, [+r.la, +r.lo]]));
  for (const r of rows) geo[chave(r.nome)] ||= [+r.la, +r.lo];
  for (const v of vis) if (!geo[v.cnpj] && porCj[v.cj]) geo[v.cnpj] = porCj[v.cj]; }
const nomes = [...new Set(vis.map(v => v.nome))];
const cad = Object.fromEntries((await q(`select nome, max(celular) cel, max(setor) setor from public.pdvq_base_promotores where ambiente='DUCOCO' and nome = any($1) group by 1`, [nomes])).map(r => [r.nome, r]));
// afastamentos vigentes hoje (cadastro + histórico de afastamento da Rock-at), para cruzar com a escala 5x2
const dt = "case when %s ~ '^\\d{2}/\\d{2}/\\d{4}' then to_date(left(%s,10),'DD/MM/YYYY') end";
const afRows = await q(`select nome n, setor s, motivo_afastamento m, 'cadastro' o from public.pdvq_base_promotores
  where ambiente='DUCOCO' and coalesce(ativo,'SIM')='SIM' and afastado='SIM' and nome not ilike 'CONTRATAR%'
  union all select h."Colaborador", p.setor, h."Motivo", 'historico' from public.pdvq_historico_afastamento h
  left join public.pdvq_base_promotores p on p.nome=h."Colaborador" and p.ambiente='DUCOCO'
  where h."Ambiente"='DUCOCO' and ${dt.replace(/%s/g, 'h."Data_Inicio"')} <= $1::date and ${dt.replace(/%s/g, 'h."Data_Fim"')} >= $1::date`, [hoje]);
await db.query("rollback"); await db.end();

// por promotor
const porP = {};
for (const v of vis) (porP[v.nome] ||= []).push(v);
const P = [], PLD = {}, ROTD = {}, CID = [], FULL = {}, CURTAS = [], CEDO = [];
for (const [full, L] of Object.entries(porP)) {
  const n = nomeCurto(full); FULL[n] = full;
  // GPS: check-in automático numa loja pendente, depois do último registro manual, conta como loja atual
  const ultManual = Math.max(-1, ...L.flatMap(v => [toMin(v.ci), toMin(v.co)]).filter(x => x != null));
  if (!L.some(v => v.st === "Em Progresso")) {
    const auto = L.filter(v => v.st === "Pendente" && v.cia && toMin(v.cia) > ultManual).sort((a, b) => toMin(b.cia) - toMin(a.cia))[0];
    if (auto) { auto.st = "Em Progresso"; auto.ci = auto.cia; auto._gps = true; }
  }
  let rot = L.filter(v => v.fora !== "Sim");
  if (!rot.length) rot = L; // só avulsas no dia: contam como previstas
  const pv = rot.length, f = rot.filter(v => v.st === "Completa").length;
  const and = L.filter(v => v.st === "Em Progresso");
  const comCI = L.filter(v => v.ci);
  const todasJust = pv > 0 && rot.every(v => v.st === "Justificada");
  // só a marca "atestado" sai da observação (o texto livre não é guardado)
  const fal = todasJust ? String(rot[0].motivo || "justificada").toLowerCase() + (rot.some(v => v.atest) ? " · atestado" : "") : null;
  const sc = !comCI.length && !todasJust ? 1 : 0;
  // posição atual = última loja com check-in
  const ult = [...comCI].sort((a, b) => toMin(a.ci) - toMin(b.ci)).pop();
  let pos = ult ? geo[ult.cnpj] : null;
  const atual = and.sort((a, b) => toMin(b.ci) - toMin(a.ci))[0];
  let at = 0, precisa = 0;
  const resta = Math.max(0, FIM + 60 * (ATRAS[L[0].uf] || 0) - nowMin);
  if (atual) {
    const ini = toMin(atual.ci), dec = Math.max(0, nowMin - ini), t = tip[atual.cnpj] ?? null;
    at = [nomeLoja(atual.loja) + (atual.fora === "Sim" ? " (avulsa)" : ""), fmt(ini), dec, t];
    precisa += Math.max(0, (t ?? 60) - dec);
  }
  // lojas que faltam, da mais próxima para a mais distante
  let falta = rot.filter(v => v.st === "Pendente");
  const ordem = [];
  while (falta.length) {
    falta.sort((a, b) => desloc(pos, geo[a.cnpj]) - desloc(pos, geo[b.cnpj]));
    const x = falta.shift(); ordem.push(x); const d = desloc(pos, geo[x.cnpj]);
    x._need = d + (tip[x.cnpj] ?? 60); pos = geo[x.cnpj] || pos;
  }
  const nc = [];
  let acum = precisa;
  if (atual && resta <= 0) nc.push(nomeLoja(atual.loja));
  for (const x of ordem) { acum += x._need; if (acum > resta) nc.push(nomeLoja(x.loja)); }
  precisa = fal ? 0 : acum;
  const saldo = resta - precisa;
  const porFazer = ordem.length;
  // sem loja pendente (só a visita em andamento ou rota concluída) não é "rota não fecha": nenhuma loja fica sem visita
  const lv = (sc || fal) ? "r" : porFazer === 0 ? "g" : saldo < -30 ? "r" : (saldo < 0 || saldo < 20) ? "a" : "g";
  const c = cad[full] || {};
  const sv = L.find(v => v.setor && /DUCOCO|PROMOTOR VENDEDOR/i.test(v.setor))?.setor;
  const setor = setorCurto(sv || (/DUCOCO|PROMOTOR VENDEDOR/i.test(c.setor || "") ? c.setor : "") || L.find(v => v.setor)?.setor || c.setor || L[0].perfil);
  const setorOk = /\d/.test(setor) ? setor : "sem setor";
  const row = [n, setorOk, L[0].uf, tel(c.cel), pv, f, and.length, at, sc, lv, fal ? 0 : precisa, resta, fal ? [] : nc];
  if (fal) row.push(fal);
  P.push({ row, lv, saldo: fal ? 0 : saldo });
  PLD[n] = ordem.map(x => nomeLoja(x.loja));
  ROTD[n] = L.map(v => { const a = toMin(v.ci), b = toMin(v.co);
    return [nomeLoja(v.loja), v.st, v.ci ? v.ci.slice(0, 5) : "", v.co ? v.co.slice(0, 5) : "", a != null && b != null && b >= a ? dur(b - a) : "", v.fora === "Sim"]; });
  CID.push([...new Set(L.map(v => v.cidade).filter(Boolean))].join("|"));
  for (const v of L) { const a = toMin(v.ci), b = toMin(v.co);
    if (v.st === "Completa" && a != null && b != null && b - a < 30) CURTAS.push([n, nomeLoja(v.loja), v.ci.slice(0, 5), b - a, tip[v.cnpj] ?? null]); }
  if (pv && f === pv && !and.length) { const lastOut = Math.max(...rot.map(v => toMin(v.co) ?? 0)); if (lastOut && FIM - lastOut >= 60) CEDO.push([n, fmt(lastOut), FIM - lastOut]); }
}
const AF = []; { const vis2 = new Set(); for (const r of afRows.filter(r => doEscopo(r.s))) { const k = r.n + "|" + (r.m || ""); if (vis2.has(k)) continue; vis2.add(k);
  AF.push([nomeCurto(r.n), r.s ? setorCurto(r.s) : "", String(r.m || "afastado"), r.o]); FULL[nomeCurto(r.n)] ||= r.n; } }
const rk = { r: 0, a: 1, g: 2 };
const idx = P.map((p, i) => i).sort((i, j) => rk[P[i].lv] - rk[P[j].lv] || P[i].saldo - P[j].saldo);
const cortes = ["08:30", "11:00", "13:30", "15:30"].filter(c => toMin(c) <= nowMin);
const dados = {
  D: { dia: hoje.split("-").reverse().join("/"), gerado: process.env.DIA ? "23:59" : hhmm(agoraBR), corte: cortes.pop() || "08:30", fim: fmt(FIM),
    P: idx.map(i => P[i].row), AF, CEDO: CEDO.sort((a, b) => b[2] - a[2]), CURTAS: CURTAS.sort((a, b) => a[3] - b[3]), FORM: [] },
  FULL, PLD, ROTD, CID: idx.map(i => CID[i]),
  fonte: { dia: hoje, agora: hhmm(agoraBR), view: true, gerado_em: new Date().toISOString() },
};

const resumo = `${hoje} ${dados.D.gerado} · ${P.length} promotores · r ${P.filter(p => p.lv === "r").length} · a ${P.filter(p => p.lv === "a").length} · g ${P.filter(p => p.lv === "g").length} · afastados hoje ${AF.length} · curtas ${CURTAS.length} · cedo ${CEDO.length} · lojas sem tempo típico ${lojasK.filter(c => tip[c] == null).length}/${lojasK.length} · sem coordenada ${lojasK.filter(c => !geo[c]).length}`;
console.log(resumo);
// o resumo público mostra só números (o repositório é público: nada de nomes nos registros)
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Leitura ${ESCOPO}\n${resumo}\n`);

if (process.env.FIREBASE_SERVICE_ACCOUNT && !process.env.SO_TESTE) {
  initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
  await getFirestore().doc("painel/leitura_dash" + SUF).set({ lida_em: new Date().toISOString(), dados: JSON.stringify(dados) });
  console.log("gravado no Firestore");
}
