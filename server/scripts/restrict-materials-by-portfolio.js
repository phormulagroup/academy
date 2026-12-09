#!/usr/bin/env node
// Materiais dos cursos SEM país (visíveis a todos) passam a ficar só nos países do Excel do portfolio que têm o produto, mais os países do idioma
// que não estão no Excel (esses vêem todos os produtos). Só mexe no campo course.material de cursos com produto presente no Excel; um material que
// já tem países não é alterado. Só BD (sem e-mails).
//   node scripts/restrict-materials-by-portfolio.js --target=local|staging [--file="~/Downloads/Portfolio DME_dec_2026.xlsx"] [--apply]
//   (sem --apply: ensaio, só mostra o que mudaria e não escreve nada)
const path = require("path");
const os = require("os");
const mysql = require("mysql2/promise");
const X = require("../vendor/xlsx");

const arg = (n) => process.argv.find((a) => a.startsWith(`--${n}=`))?.split("=").slice(1).join("=");
const TARGET = arg("target");
const APPLY = process.argv.includes("--apply");
const FILE = (arg("file") || "~/Downloads/Portfolio DME_dec_2026.xlsx").replace(/^~/, os.homedir());
if (!["local", "staging"].includes(TARGET)) throw new Error("Use --target=local ou --target=staging");

// Colunas do Excel (linha 3) → nome do país como nas listas de idioma da app
const COUNTRY = { CR: "Costa Rica", SV: "El Salvador", HN: "Honduras", NI: "Nicaragua", PA: "Panama", DO: "Dominican Republic", MX: "Mexico", CO: "Colombia", AO: "Angola", MZ: "Mozambique", BJ: "Benin", RCI: "Ivory Coast", CM: "Cameroon", GN: "Guinea", GA: "Gabon", MG: "Madagascar", ML: "Mali", MR: "Mauritania", SN: "Senegal", AL: "Albania", CY: "Cyprus", MD: "Moldova", EAU: "United Arab Emirates", MT: "Malta" };
// Texto da célula → produto (id em product); a linha "Folicil/Ferfoli/Folifer" é a linha materna (produto 1)
const PRODUCT = [[/^clavamox/i, 9], [/^noprilam/i, 22], [/^tricef/i, 6], [/^diacol/i, 10], [/^dextos/i, 18], [/^vicombil/i, 17], [/^rantudil/i, 13], [/^neufil/i, 20], [/^rinialer/i, 5], [/^sedoxil/i, 16], [/^melex/i, 19], [/^migr/i, 11], [/^(ferfoli|folifer|fidela|folicil|bialfer)/i, 1], [/^reumon/i, 15], [/^zenavan/i, 23], [/^misofar/i, 12], [/^zebinix/i, 21], [/^biparfen/i, 8], [/^retilyv/i, 14]];
// Células azuis (lançamento futuro) e cinzentas/amarelas (descontinuado) não contam
const SKIP_FILLS = new Set(["DEEBF7", "t0:-0.1", "FFFF00"]);

function readPortfolio() {
  const wb = X.readFile(FILE, { cellStyles: true });
  const ws = wb.Sheets[wb.SheetNames[0]];
  const fill = (s) => (s && s.patternType === "solid" ? (s.fgColor?.rgb || `t${s.fgColor?.theme}:${(s.fgColor?.tint || 0).toFixed(1)}`) : "");
  const byProduct = {};
  for (let r = 4; r <= 40; r++) {
    if (!(ws[`A${r}`] || {}).v) continue;
    for (const col of "BCDEFGHIJKLMNOPQRSTUVWXY".split("")) {
      const cell = ws[`${col}${r}`];
      const text = cell && cell.v ? String(cell.v).trim() : "";
      const country = COUNTRY[(ws[`${col}3`] || {}).v];
      if (!text || !country || SKIP_FILLS.has(fill(cell.s))) continue;
      const product = PRODUCT.find(([re]) => re.test(text));
      if (product) (byProduct[product[1]] ||= new Set()).add(country);
    }
  }
  return byProduct;
}

function targetConfig() {
  const opts = { timezone: "Z", dateStrings: true, jsonStrings: true };
  if (TARGET === "local") return { host: "127.0.0.1", port: 3307, user: "root", database: "academy_local", ...opts };
  require("dotenv").config({ path: path.join(__dirname, "..", ".env.staging"), quiet: true });
  if (!process.env.DB_HOST || /^(127\.0\.0\.1|localhost)$/.test(process.env.DB_HOST)) throw new Error(".env.staging tem de apontar para a staging");
  return { host: process.env.DB_HOST, port: process.env.DB_PORT, user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME, ...opts };
}

(async () => {
  const portfolio = readPortfolio();
  const db = await mysql.createConnection(targetConfig());
  try {
    const langs = Object.fromEntries((await db.query("SELECT id, country FROM language"))[0].map((l) => [l.id, JSON.parse(l.country || "[]")]));
    const dme = new Set(Object.values(COUNTRY));
    const courses = (await db.query("SELECT id, internal_name, id_lang, id_product, material FROM course WHERE is_deleted = 0 AND id_product IS NOT NULL AND material IS NOT NULL"))[0];
    let changed = 0;
    for (const course of courses) {
      const sheet = portfolio[course.id_product];
      if (!sheet) continue; // produto fora do Excel (ex.: Retilyv): decide-se à parte
      let materials;
      try {
        materials = JSON.parse(course.material || "[]");
      } catch {
        continue;
      }
      if (!Array.isArray(materials)) continue;
      const language = langs[course.id_lang] || [];
      const allowed = language.filter((k) => sheet.has(k) || !dme.has(k));
      let touched = 0;
      for (const m of materials) {
        if (!m.file || (Array.isArray(m.country) && m.country.length > 0)) continue;
        m.country = allowed;
        touched++;
        console.log(`  ${course.internal_name} (${course.id}) · ${m.name} → ${allowed.length} países: ${allowed.join(", ")}`);
      }
      if (!touched) continue;
      changed += touched;
      if (APPLY) await db.query("UPDATE course SET material = ? WHERE id = ?", [JSON.stringify(materials), course.id]);
    }
    console.log(APPLY ? `GRAVADO: ${changed} materiais.` : `ENSAIO: ${changed} materiais (nada gravado).`);
  } finally {
    await db.end();
  }
})().catch((e) => {
  console.error("Erro:", e.message);
  process.exit(1);
});
