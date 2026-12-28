// Escopo da busca: SP (padrão) ou BR (todas as outras UFs da Ducoco). Decisão do Luiz em 28/12/2026:
// o painel alterna SP | BR; no BR as equipes se separam por UF. Cada escopo grava seus próprios documentos (BR com sufixo _br).
export const ESCOPO = process.env.ESCOPO === "BR" ? "BR" : "SP";
export const SUF = ESCOPO === "BR" ? "_br" : "";
export const BR = ESCOPO === "BR";
// filtro SQL de UF: SP -> "= 'SP'"; BR -> "<> 'SP'" (vale para coluna texto ou enum)
export const ufIs = col => `${col}::text ${BR ? "<>" : "="} 'SP'`;
export const UFS_BR = ["AC","AL","AM","AP","BA","CE","DF","ES","GO","MA","MG","MS","MT","PA","PB","PE","PI","PR","RJ","RN","RO","RR","RS","SC","SE","TO"];
// UF pelo nome do setor (ex.: "DUCOCO RJ - FT - 03"); sem UF no nome = SP
export const ufDoSetor = s => { const m = String(s || "").toUpperCase().match(new RegExp(`\\b(${UFS_BR.join("|")})\\b`)); return m ? m[1] : "SP"; };
export const doEscopo = s => (ufDoSetor(s) !== "SP") === BR;

// Grava um documento grande em partes (o Firestore aceita até 1 MB por documento).
// Principal: { ...extra, dados } quando cabe; senão { ...extra, partes: n } e as partes em "<caminho>_p0", "_p1"…
const LIM = 900000;
export async function grava(db, caminho, extra, txt) {
  if (txt.length <= LIM) { await db.doc(caminho).set({ ...extra, dados: txt }); return 1; }
  const n = Math.ceil(txt.length / LIM);
  for (let i = 0; i < n; i++) await db.doc(`${caminho}_p${i}`).set({ dados: txt.slice(i * LIM, (i + 1) * LIM) });
  await db.doc(caminho).set({ ...extra, partes: n }); // por último: quem lê só vê as partes novas completas
  return n;
}
export async function le(db, caminho) {
  const s = await db.doc(caminho).get(); if (!s.exists) return null; const x = s.data();
  if (!x.partes) return x.dados ?? null;
  const ps = await Promise.all(Array.from({ length: x.partes }, (_, i) => db.doc(`${caminho}_p${i}`).get()));
  return ps.map(p => p.data()?.dados || "").join("");
}
