#!/usr/bin/env node
// Importa utilizadores e histórico (inscrição, conclusão/certificado, testes) do dump WordPress/LearnDash (BD temporária local `wp_import`)
// para a BD do eLearning. SÓ faz INSERT SQL: não usa o módulo de e-mail nem as rotas, por isso NÃO envia e-mails.
//
//   node scripts/wp-import/import-wp-history.js --target=local              ensaio na BD local (academy_local): corre tudo e desfaz (rollback)
//   node scripts/wp-import/import-wp-history.js --target=local --apply      grava na BD local
//   node scripts/wp-import/import-wp-history.js --target=staging --apply    grava na staging (.env.staging); sem --apply recusa
//
// Idempotente: utilizadores já existentes (pelo e-mail) não são alterados; um par (utilizador, curso) que já tenha atividade não é tocado.
const path = require("path");
const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const mysql = require("mysql2/promise");

const arg = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1];
const TARGET = arg("target");
const APPLY = process.argv.includes("--apply");
if (!["local", "staging"].includes(TARGET)) throw new Error("Use --target=local ou --target=staging");
if (TARGET === "staging" && !APPLY) throw new Error("Na staging só com --apply (faça o ensaio na BD local).");

// Países do WP escritos de forma diferente das listas da app (language.country): normalizam-se ao importar
const COUNTRY_NAMES = { "Republica Dominicana": "Dominican Republic", Moldavia: "Moldova", UAE: "United Arab Emirates", "Côte d'Ivoire": "Ivory Coast", Congo: "Republic of the Congo" };
const SRC = { host: "127.0.0.1", port: 3307, user: "root", database: "wp_import", timezone: "Z", dateStrings: true, jsonStrings: true };
function targetConfig() {
  if (TARGET === "local") return { host: "127.0.0.1", port: 3307, user: "root", database: "academy_local", timezone: "Z", dateStrings: true, jsonStrings: true };
  require("dotenv").config({ path: path.join(__dirname, "..", "..", ".env.staging"), quiet: true });
  if (!process.env.DB_HOST || /^(127\.0\.0\.1|localhost)$/.test(process.env.DB_HOST)) throw new Error(".env.staging tem de apontar para a staging");
  return { host: process.env.DB_HOST, port: process.env.DB_PORT, user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME, timezone: "Z", dateStrings: true, jsonStrings: true };
}

// Curso WP (id) → curso novo (id). Produto + idioma dominante dos alunos inscritos (ver relatório). Ids não listados NÃO são importados.
const COURSE_MAP = {
  21: 67, 1026: 44, 1046: 39, 2453: 63, 2849: 69, 3480: 72, 3535: 84, 3587: 54, 4187: 56, 4225: 85, 4342: 65, 4422: 75, 4541: 68,
  4584: 49, 4624: 61, 4666: 81, 5391: 53, 5880: 76, 5932: 66, 6289: 45, 6994: 51, 7640: 48, 7706: 59, 7914: 79, 8189: 70, 8874: 73,
  9155: 55, 9579: 60, 9844: 80, 11423: 82, 11822: 74, 12395: 71, 12483: 46, 13369: 62, 15397: 78, 15881: 77, 16355: 58, 17048: 52,
  17104: 52, 17107: 52, 36499: 83, 38295: 86, 46680: 64, 78760: 50, 102104: 47, 113099: 57, 167686: 57, 168638: 39, 168659: 74,
};
const LANG = { pt: 3, es: 4, en: 5, fr: 6 };
const ACADEMIC = { "titulo universitario": "University Degree", université: "University Degree", universidade: "University Degree", "university degree": "University Degree", "secondary school": "Secondary School", lycée: "Secondary School", phd: "PhD", doctorat: "PhD" };

const report = { users: { created: 0, existing: 0, byStatus: {}, skipped: [] }, courses: { pairs: 0, completed: 0, skippedExisting: 0, tests: 0 }, unmapped: {}, lockRisk: [] };
const bump = (o, k) => (o[k] = (o[k] || 0) + 1);
// A tabela user é latin1: carateres fora dele (ex.: ț) trocam-se pela letra base, senão o INSERT falha
const latin1 = (t) => [...String(t)].map((c) => (c.charCodeAt(0) < 256 ? c : c.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^\x00-\xff]/g, "?"))).join("");
const dt = (unix) => (unix ? new Date(Number(unix) * 1000).toISOString().slice(0, 19).replace("T", " ") : null);

(async () => {
  const src = await mysql.createConnection(SRC);
  const dst = await mysql.createConnection(targetConfig());
  await dst.query("SET time_zone = '+00:00'");
  await dst.beginTransaction();
  try {
    // ---------- Utilizadores ----------
    const [wpUsers] = await src.query("SELECT ID, user_email, display_name, user_registered FROM dme_users ORDER BY ID");
    const [metaRows] = await src.query(
      "SELECT user_id, meta_key, meta_value FROM dme_usermeta WHERE meta_key IN ('first_name','last_name','country','ur_registered_language','um_registered_language','account_status','birth_date','academicBack')",
    );
    const meta = new Map();
    for (const r of metaRows) (meta.get(r.user_id) || meta.set(r.user_id, {}).get(r.user_id))[r.meta_key] = r.meta_value;

    const [existing] = await dst.query("SELECT id, email FROM user");
    const byEmail = new Map(existing.map((u) => [u.email.toLowerCase(), u.id]));
    const userMap = new Map(); // WP id → id novo
    for (const u of wpUsers) {
      const m = meta.get(u.ID) || {};
      const email = (u.user_email || "").trim();
      if (!email) { report.users.skipped.push(`${u.ID} sem e-mail`); continue; }
      if (byEmail.has(email.toLowerCase())) { userMap.set(u.ID, byEmail.get(email.toLowerCase())); report.users.existing++; continue; }
      const wpStatus = m.account_status || "approved";
      const [status, deleted] = wpStatus === "approved" ? ["approved", 0] : wpStatus === "awaiting_admin_review" ? ["pending", 0] : ["not_approved", 1]; // inactive
      const name = `${m.first_name || ""} ${m.last_name || ""}`.trim() || u.display_name || email;
      const lang = LANG[(m.ur_registered_language || m.um_registered_language || "pt").toLowerCase()] || 3;
      const birth = /^\d{4}\/\d{2}\/\d{2}$/.test(m.birth_date || "") ? m.birth_date.replace(/\//g, "-") : null;
      const password = await bcrypt.hash(crypto.randomBytes(32).toString("hex"), 10); // inutilizável: a pessoa define uma nova via "recuperar"
      const [res] = await dst.query(
        "INSERT INTO user (name, email, password, country, birth_date, academic_background, status, id_role, id_lang, is_deleted, created_at) VALUES (?,?,?,?,?,?,?,2,?,?,?)",
        [latin1(name), email, password, COUNTRY_NAMES[m.country] || m.country || null, birth, ACADEMIC[(m.academicBack || "").toLowerCase()] || null, status, lang, deleted, u.user_registered],
      );
      userMap.set(u.ID, res.insertId);
      byEmail.set(email.toLowerCase(), res.insertId);
      report.users.created++;
      bump(report.users.byStatus, `${wpStatus} -> ${status}${deleted ? " (is_deleted)" : ""}`);
    }

    // ---------- Cursos novos: módulos, itens e teste ----------
    const newIds = [...new Set(Object.values(COURSE_MAP))];
    const [mods] = await dst.query("SELECT id, id_course, items FROM course_module WHERE id_course IN (?) AND is_deleted = 0", [newIds]);
    const [tests] = await dst.query(
      "SELECT t.id, t.id_course_module, m.id_course, t.settings FROM course_test t JOIN course_module m ON m.id = t.id_course_module WHERE m.id_course IN (?) AND m.is_deleted = 0 AND t.is_deleted = 0",
      [newIds],
    );
    const structure = new Map(); // curso novo → { modules:[{id,items}], test }
    for (const id of newIds) structure.set(id, { modules: [], test: null });
    for (const m of mods) structure.get(m.id_course).modules.push({ id: m.id, items: JSON.parse(m.items || "[]") });
    for (const t of tests) structure.get(t.id_course).test = t;

    // ---------- Histórico ----------
    const [acts] = await src.query(
      "SELECT activity_id, user_id, course_id, activity_type, activity_status, activity_started, activity_completed FROM dme_learndash_user_activity WHERE activity_type IN ('course','quiz','access')",
    );
    const [qm] = await src.query(
      "SELECT m.activity_id, m.activity_meta_key k, m.activity_meta_value v FROM dme_learndash_user_activity_meta m JOIN dme_learndash_user_activity a ON a.activity_id = m.activity_id " +
        "WHERE a.activity_type = 'quiz' AND m.activity_meta_key IN ('score','count','pass','percentage','timespent','quiz','points','total_points')",
    );
    const quizMeta = new Map();
    for (const r of qm) (quizMeta.get(r.activity_id) || quizMeta.set(r.activity_id, {}).get(r.activity_id))[r.k] = r.v;
    const [titles] = await src.query("SELECT ID, post_title FROM dme_posts WHERE post_type = 'sfwd-quiz'");
    const quizTitle = new Map(titles.map((t) => [t.ID, t.post_title]));

    const groups = new Map(); // `${novoUser}:${novoCurso}` → { started, completedAt, quizzes:[] }
    for (const a of acts) {
      if (!a.course_id) continue;
      const course = COURSE_MAP[a.course_id];
      const user = userMap.get(a.user_id);
      if (!course) { if (user && a.activity_type === "course") (report.unmapped[a.course_id] ||= new Set()).add(a.user_id); continue; }
      if (!user) continue;
      const g = groups.get(`${user}:${course}`) || groups.set(`${user}:${course}`, { user, course, started: null, completedAt: null, quizzes: [], seen: false }).get(`${user}:${course}`);
      if (a.activity_type === "quiz") {
        g.quizzes.push({ a, meta: quizMeta.get(a.activity_id) || {} });
      } else if (a.activity_type === "course") {
        g.seen = true;
        if (a.activity_started && (!g.started || a.activity_started < g.started)) g.started = a.activity_started;
        if (Number(a.activity_status) === 1 && a.activity_completed && (!g.completedAt || a.activity_completed < g.completedAt)) g.completedAt = a.activity_completed;
      } else if (a.activity_started && (!g.started || a.activity_started < g.started)) g.started = a.activity_started; // access
    }

    const unsafe = [];
    for (const g of groups.values()) {
      if (!g.seen && !g.quizzes.length) continue;
      const [[have]] = await dst.query("SELECT COUNT(*) n FROM course_user_activity WHERE id_user = ? AND id_course = ?", [g.user, g.course]);
      if (have.n) { report.courses.skippedExisting++; continue; }
      const st = structure.get(g.course);
      const started = dt(g.started || (g.quizzes[0] && g.quizzes[0].a.activity_started) || g.completedAt) || dt(Date.now() / 1000);
      const rows = []; // id_course,id_user,type,test,topic,module,completed,meta,created_at
      const add = (type, ids, completed, meta, at) => rows.push([g.course, g.user, type, ids.test ?? null, ids.topic ?? null, ids.module ?? null, completed, meta, at, at]);
      add("enroll", {}, 1, null, started);

      // Tentativas de teste do WP (perguntas e testes eram outros): ficam no teste atual do curso, com os dados originais em meta_data.legacy
      let passed = false;
      if (st.test) {
        for (const { a, meta: q } of g.quizzes.sort((x, y) => x.a.activity_started - y.a.activity_started)) {
          const ok = Number(q.pass) === 1;
          if (ok) passed = true;
          const legacy = { source: "wordpress", quiz: quizTitle.get(Number(a.post_id)) || null, score: Number(q.score) || 0, count: Number(q.count) || 0, percentage: Number(q.percentage) || 0, pass: ok };
          add("test", { test: st.test.id, module: st.test.id_course_module }, ok ? 1 : 0, JSON.stringify({ items: [], time: Math.round(Number(q.timespent) || 0), legacy }), dt(a.activity_completed || a.activity_started));
          report.courses.tests++;
        }
      }
      if (g.completedAt) {
        const at = dt(g.completedAt);
        // Curso concluído: tópicos, módulos e teste concluídos (como "concluir em nome do aluno"), com a data da conclusão
        if (st.test && !passed) add("test", { test: st.test.id, module: st.test.id_course_module }, 1, JSON.stringify({ items: [], time: 0, legacy: { source: "wordpress", note: "course completed in WordPress without a recorded passing attempt" } }), at);
        for (const m of st.modules) {
          for (const i of m.items) if (i.type === "topic") add("topic", { topic: Number(i.id), module: m.id }, 1, null, at);
          if (m.items.length) add("module", { module: m.id }, 1, null, at);
        }
        add("course", {}, 1, null, at);
        report.courses.completed++;
      } else if (st.test && !passed) {
        const retries = Number(JSON.parse(st.test.settings || "{}").retries_allowed);
        const failed = g.quizzes.filter((x) => Number(x.meta.pass) !== 1).length;
        if (retries > 0 && failed >= retries) unsafe.push(`${g.user}:${g.course}`);
      }
      await dst.query("INSERT INTO course_user_activity (id_course, id_user, activity_type, id_course_test, id_course_topic, id_course_module, is_completed, meta_data, created_at, modified_at) VALUES ?", [rows]);
      report.courses.pairs++;
    }
    report.lockRisk = unsafe;

    const out = { ...report, unmapped: Object.fromEntries(Object.entries(report.unmapped).map(([k, v]) => [k, v.size])), lockRisk: unsafe.length };
    console.log(JSON.stringify(out, null, 2));
    if (APPLY) { await dst.commit(); console.log("\nGRAVADO."); } else { await dst.rollback(); console.log("\nENSAIO: nada gravado (rollback)."); }
  } catch (err) {
    await dst.rollback();
    throw err;
  } finally {
    await src.end();
    await dst.end();
  }
})().catch((err) => { console.error("Erro:", err.message); process.exit(1); });
