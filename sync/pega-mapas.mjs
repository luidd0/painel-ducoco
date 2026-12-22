// Busca no Firestore (protegido) os mapas de nomes e lojas usados nas leituras. Não ficam no repositório.
import fs from "node:fs";
import { initializeApp, cert } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
const s = await getFirestore().doc("config/mapas").get();
if (!s.exists) { console.error("config/mapas não encontrado no Firestore"); process.exit(1); }
fs.writeFileSync(new URL("./mapas.json", import.meta.url), s.data().dados);
console.log("mapas ok");
