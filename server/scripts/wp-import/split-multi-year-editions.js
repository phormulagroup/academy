#!/usr/bin/env node
// Uma edição de teste do WP reutilizada em vários anos (título sem ano, ex.: "Vicombil – Maio") ficou num só curso com o ano da última tentativa.
// Este script divide cada curso de edição (id > 86) com tentativas em mais de um ano: um curso por ano (o do ano atual do curso fica; os outros criam-se
// com o ano no nome e data final a 31/12 desse ano, mesmo teste e perguntas). Cada aluno fica no curso do ano em que fez o teste, com a inscrição e a
// conclusão (certificado) à data desse ano. Só BD (sem e-mails).   node scripts/wp-import/split-multi-year-editions.js --target=local|staging [--apply]
const path = require("path");
const mysql = require("mysql2/promise");
const arg = (n) => process.argv.find((a) => a.startsWith(`--${n}=`))?.split("=")[1];
const TARGET = arg("target");
const APPLY = process.argv.includes("--apply");
if (!["local", "staging"].includes(TARGET)) throw new Error("Use --target=local ou --target=staging");
if (TARGET === "staging" && !APPLY) throw new Error("Na staging só com --apply (ensaie na local).");
const opts = { timezone: "Z", dateStrings: true, jsonStrings: true };
function targetConfig() {
  if (TARGET === "local") return { host: "127.0.0.1", port: 3307, user: "root", database: "academy_local", ...opts };
  require("dotenv").config({ path: path.join(__dirname, "..", "..", ".env.staging"), quiet: true });
  if (!process.env.DB_HOST || /^(127\.0\.0\.1|localhost)$/.test(process.env.DB_HOST)) throw new Error(".env.staging tem de apontar para a staging");
  return { host: process.env.DB_HOST, port: process.env.DB_PORT, user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME, ...opts };
}
const norm = (t) => String(t || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[–—-]/g, " ").replace(/\s+/g, " ").trim();

(async () => {
  const dst = await mysql.createConnection(targetConfig());
  await dst.query("SET time_zone = '+00:00'");
  await dst.beginTransaction();
  const q = async (s, p) => (await dst.query(s, p))[0];
  try {
    const editions = await q(
      "SELECT c.id FROM course c JOIN course_module m ON m.id_course = c.id AND m.is_deleted = 0 JOIN course_test t ON t.id_course_module = m.id AND t.is_deleted = 0 " +
        "JOIN course_user_activity a ON a.id_course_test = t.id AND a.activity_type = 'test' WHERE c.id > 86 AND c.is_deleted = 0 GROUP BY c.id HAVING COUNT(DISTINCT YEAR(a.created_at)) > 1 ORDER BY c.id",
    );
    const taken = new Set((await q("SELECT internal_name FROM course WHERE is_deleted = 0")).map((c) => c.internal_name.toLowerCase()));
    const report = [];
    for (const { id } of editions) {
      const [E] = await q("SELECT * FROM course WHERE id = ?", [id]);
      const [M] = await q("SELECT * FROM course_module WHERE id_course = ? AND is_deleted = 0", [id]);
      const [T] = await q("SELECT * FROM course_test WHERE id_course_module = ? AND is_deleted = 0", [M.id]);
      const ownYear = Number(String(E.date_end).slice(0, 4));
      const tries = await q("SELECT id, id_user, is_completed, created_at FROM course_user_activity WHERE id_course = ? AND activity_type = 'test'", [id]);
      const years = [...new Set(tries.map((t) => Number(String(t.created_at).slice(0, 4))))].sort();
      const tail = String(T.title).split(/\s*[–—-]\s+/).pop().trim();
      const target = new Map(); // ano → { course, module, test }
      target.set(ownYear, { course: id, module: M.id, test: T.id });
      for (const y of years) {
        if (target.has(y)) continue;
        const swap = (s) => (/\b20\d\d\b/.test(s) ? s.replace(/\b20\d\d\b/, String(y)) : `${s} ${y}`);
        let internal = swap(E.internal_name), name = swap(E.name);
        if (taken.has(internal.toLowerCase())) { internal = `${internal} (${tail})`; name = `${name} (${tail})`; }
        let n = 2; const base = internal; while (taken.has(internal.toLowerCase())) { internal = `${base} #${n}`; name = `${name} #${n}`; n++; }
        taken.add(internal.toLowerCase());
        const settings = JSON.parse(E.settings || "{}");
        settings.course_access_expiration = true;
        settings.course_access_expiration_dates = { start_date: null, end_date: `${y}-12-31T23:59:59.000Z` };
        const [c] = await dst.query("INSERT INTO course (name, internal_name, img, thumbnail, id_lang, status, date_start, date_end, slug, enrollment, id_course_certificate, settings, id_product) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
          [name, internal, E.img, E.thumbnail, E.id_lang, "published", null, `${y}-12-31 23:59:59`, E.slug ? `${E.slug.replace(/-?20\d\d(?=-|$)/, "")}-${y}-${norm(tail).replace(/\s+/g, "-")}`.slice(0, 100) : null, E.enrollment, E.id_course_certificate, JSON.stringify(settings), E.id_product]);
        const [m] = await dst.query("INSERT INTO course_module (id_course, title, items, position) VALUES (?,?,?,1)", [c.insertId, M.title, "[]"]);
        const [t] = await dst.query("INSERT INTO course_test (id_course_module, title, question, settings, status) VALUES (?,?,?,?,'published')", [m.insertId, T.title, T.question, T.settings]);
        await dst.query("UPDATE course_module SET items = ? WHERE id = ?", [JSON.stringify([{ id: t.insertId, type: "test" }]), m.insertId]);
        target.set(y, { course: c.insertId, module: m.insertId, test: t.insertId, internal });
      }
      // Atividade: tentativas → curso do seu ano; inscrição e conclusão refeitas por aluno e ano
      const byUserYear = new Map();
      for (const t of tries) { const y = Number(String(t.created_at).slice(0, 4)); const k = `${t.id_user}|${y}`; (byUserYear.get(k) || byUserYear.set(k, []).get(k)).push(t); }
      const users = [...new Set(tries.map((t) => t.id_user))];
      await q("DELETE FROM course_user_activity WHERE id_course = ? AND activity_type <> 'test' AND id_user IN (?)", [id, users]);
      const add = [];
      for (const [k, list] of byUserYear) {
        const [user, y] = k.split("|").map(Number);
        const tg = target.get(y);
        list.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
        if (tg.course !== id) await q("UPDATE course_user_activity SET id_course = ?, id_course_test = ?, id_course_module = ? WHERE id IN (?)", [tg.course, tg.test, tg.module, list.map((r) => r.id)]);
        add.push([tg.course, user, "enroll", null, null, null, 1, null, list[0].created_at, list[0].created_at]);
        const pass = list.find((r) => Number(r.is_completed) === 1);
        if (pass) {
          add.push([tg.course, user, "module", null, null, tg.module, 1, null, pass.created_at, pass.created_at]);
          add.push([tg.course, user, "course", null, null, null, 1, null, pass.created_at, pass.created_at]);
        }
      }
      for (let i = 0; i < add.length; i += 500) await q("INSERT INTO course_user_activity (id_course, id_user, activity_type, id_course_test, id_course_topic, id_course_module, is_completed, meta_data, created_at, modified_at) VALUES ?", [add.slice(i, i + 500)]);
      report.push({ id, nome: E.internal_name, anos: years, cursos: [...target.entries()].map(([y, v]) => `${y}:${v.course}${v.internal ? " " + v.internal : ""}`) });
    }
    console.log(JSON.stringify(report, null, 1));
    if (APPLY) { await dst.commit(); console.log("GRAVADO."); } else { await dst.rollback(); console.log("ENSAIO: nada gravado."); }
  } catch (e) { await dst.rollback(); throw e; } finally { await dst.end(); }
})().catch((e) => { console.error("Erro:", e.message); process.exit(1); });
