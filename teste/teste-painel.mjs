// Teste automático do painel antes de publicar.
// Abre public/index.html num navegador de verdade, passa por todas as telas no computador e no celular,
// com os dados reais do Firestore e também com o banco fora do ar. Falha (e barra a publicação) se:
// - aparecer erro de JavaScript;
// - alguma tela estourar a largura;
// - a página não carregar os dados reais quando o banco está no ar.
// O painel exige login. No teste, os dados reais são lidos com a conta de serviço (segredo do GitHub)
// e entregues à página só no endereço local; nada disso fica no código.
import { chromium } from "playwright";
import { initializeApp, cert } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";

const RAIZ = path.resolve("public");
const TIPOS = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".svg": "image/svg+xml", ".json": "application/json", ".ico": "image/x-icon", ".webp": "image/webp" };
const srv = http.createServer((q, r) => {
  let f = path.join(RAIZ, decodeURIComponent(new URL(q.url, "http://x").pathname));
  if (!f.startsWith(RAIZ)) { r.writeHead(403); return r.end(); }
  if (fs.existsSync(f) && fs.statSync(f).isDirectory()) f = path.join(f, "index.html");
  if (!fs.existsSync(f)) { r.writeHead(404); return r.end(); }
  r.writeHead(200, { "content-type": TIPOS[path.extname(f)] || "application/octet-stream" }); fs.createReadStream(f).pipe(r);
}).listen(8765);

const TELAS = ["inicio", "radar", "kanban", "presenca", "rota", "previsto", "comunicacao", "ontem", "ontem-auditoria", "ruptura", "ruptura-lojas", "ruptura-produtos", "promotores", "promotores-contatos", "escala", "escala-promotores", "vagas", "vagas-abertas", "vagas-rota", "como-ler"];
const CENARIOS = [
  { nome: "dados reais", bloquear: false },
  { nome: "banco fora do ar", bloquear: true },
];
const TAMANHOS = [{ nome: "computador", w: 1440, h: 900 }, { nome: "celular", w: 390, h: 844 }];

const falhas = [];
let DOCS = null;
if (process.env.FIREBASE_SERVICE_ACCOUNT) {
  initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
  const db = getFirestore(); DOCS = {};
  for (const p of ["painel/historico", "painel/bases", "painel/leitura_dash", "painel/vagas", "painel/escala", "painel/auditoria_gps"]) {
    const s = await db.doc(p).get(); DOCS[p] = s.exists ? JSON.parse(s.data().dados) : null;
  }
  const n = (await db.doc("painel/bases").get()).exists ? (DOCS["painel/bases"].LOJn || 0) : 0;
  for (let i = 0; i < n; i++) { const s = await db.doc("painel/bases_loj_" + i).get(); DOCS["painel/bases_loj_" + i] = s.exists ? JSON.parse(s.data().dados) : null; }
} else if (process.env.TESTE_DOCS) DOCS = JSON.parse(fs.readFileSync(process.env.TESTE_DOCS, "utf8"));
else falhas.push("sem a conta de serviço: não deu para ler os dados reais");
// no GitHub usa o Chrome que já vem instalado (economiza a instalação do navegador)
const b = await chromium.launch(process.env.CI ? { channel: "chrome" } : {});
for (const c of CENARIOS) for (const t of TAMANHOS) for (const tema of ["dark", "light"]) {
  if (tema === "light" && c.bloquear) continue;
  const pg = await b.newPage({ viewport: { width: t.w, height: t.h } });
  const erros = [];
  pg.on("pageerror", e => erros.push(String(e.message || e).slice(0, 160)));
  if (!c.bloquear && DOCS) await pg.addInitScript(d => { window.__TESTE = { docs: d }; }, DOCS);
  if (c.bloquear) await pg.route("**/*", r => /googleapis|gstatic|firebaseio/.test(r.request().url()) ? r.abort() : r.continue());
  await pg.goto("http://localhost:8765/#inicio", { waitUntil: "load" });
  await pg.waitForTimeout(2500);
  await pg.evaluate(x => { document.documentElement.dataset.theme = x; }, tema);
  if (!c.bloquear) {
    const ok = await pg.evaluate(() => !!(window.__HIST && window.__BASE && window.__DASH0 && document.getElementById("pqlg").hidden));
    if (!ok) falhas.push(`[${c.nome} · ${t.nome}] o painel não abriu com os dados (histórico, bases e leitura do dia)`);
  } else {
    const tela = await pg.evaluate(() => !document.getElementById("pqlg").hidden);
    if (!tela) falhas.push(`[${c.nome} · ${t.nome}] sem banco, a tela de entrada deveria aparecer`);
  }
  for (const h of TELAS) {
    await pg.evaluate(x => { location.hash = x; }, h);
    await pg.waitForTimeout(300);
    const sw = await pg.evaluate(() => document.documentElement.scrollWidth);
    if (sw > t.w + 2) falhas.push(`[${c.nome} · ${t.nome} · ${tema}] tela "${h}" estoura a largura (${sw}px em ${t.w}px)`);
  }
  for (const e of erros) falhas.push(`[${c.nome} · ${t.nome} · ${tema}] erro de JavaScript: ${e}`);
  console.log(`${c.nome} · ${t.nome} · ${tema}: ${erros.length} erro(s)`);
  await pg.close();
}
// Auditoria GPS (página própria): abre com os dados reais, sem erro de JavaScript e sem estourar a largura
for (const t of TAMANHOS) for (const tema of ["dark", "light"]) {
  const pg = await b.newPage({ viewport: { width: t.w, height: t.h } }); const erros = [];
  pg.on("pageerror", e => erros.push(String(e.message || e).slice(0, 160)));
  if (DOCS) await pg.addInitScript(d => { window.__TESTE = { docs: d }; try { localStorage.t = d.__tema; } catch (e) {} }, { ...DOCS, __tema: tema });
  await pg.goto("http://localhost:8765/auditoria-gps.html", { waitUntil: "load" }); await pg.waitForTimeout(1200);
  if (DOCS && DOCS["painel/auditoria_gps"]) { const n = await pg.$$eval("#tb tr.l", r => r.length).catch(() => 0); if (!n) falhas.push(`[auditoria GPS · ${t.nome} · ${tema}] a tabela de visitas não carregou`);
    await pg.click("#tb tr.l").catch(() => {}); await pg.waitForTimeout(200); }
  const sw = await pg.evaluate(() => document.documentElement.scrollWidth);
  if (sw > t.w + 2) falhas.push(`[auditoria GPS · ${t.nome} · ${tema}] estoura a largura (${sw}px em ${t.w}px)`);
  for (const e of erros) falhas.push(`[auditoria GPS · ${t.nome} · ${tema}] erro de JavaScript: ${e}`);
  console.log(`auditoria GPS · ${t.nome} · ${tema}: ${erros.length} erro(s)`); await pg.close();
}
await b.close(); srv.close();

const resumo = falhas.length ? `### ❌ Teste do painel reprovou (${falhas.length})\n\n${[...new Set(falhas)].map(f => "- " + f).join("\n")}\n\nNada foi publicado.` : `### ✅ Teste do painel aprovado\n\n${TELAS.length} telas · computador e celular · modo escuro e claro · com dados reais e com o banco fora do ar (tela de entrada).`;
console.log(resumo);
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, resumo + "\n");
process.exit(falhas.length ? 1 : 0);
