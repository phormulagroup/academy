#!/usr/bin/env node
// Corrige as tentativas de teste importadas do WP (import-wp-history.js). No WP o curso era sempre o mesmo e o TESTE mudava de ano para ano;
// no eLearning cada curso tem 1 teste (a edição atual). Só as tentativas do quiz WP com o MESMO título do teste atual ficam nesse teste;
// as das edições antigas passam a activity_type = 'legacy_test' (sem teste associado), para não contarem como tentativas do teste atual.
//   node scripts/wp-import/fix-wp-legacy-tests.js --target=local|staging [--apply]     (sem --apply: ensaio com rollback; staging só com --apply)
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
const COURSE_MAP = {
  21: 67, 1026: 44, 1046: 39, 2453: 63, 2849: 69, 3480: 72, 3535: 84, 3587: 54, 4187: 56, 4225: 85, 4342: 65, 4422: 75, 4541: 68,
  4584: 49, 4624: 61, 4666: 81, 5391: 53, 5880: 76, 5932: 66, 6289: 45, 6994: 51, 7640: 48, 7706: 59, 7914: 79, 8189: 70, 8874: 73,
  9155: 55, 9579: 60, 9844: 80, 11423: 82, 11822: 74, 12395: 71, 12483: 46, 13369: 62, 15397: 78, 15881: 77, 16355: 58, 17048: 52,
  17104: 52, 17107: 52, 36499: 83, 38295: 86, 46680: 64, 78760: 50, 102104: 47, 113099: 57, 167686: 57, 168638: 39, 168659: 74,
};
// Cursos em que o título do teste atual não coincide com o do quiz WP equivalente (a verificar à mão)
const TITLE_OVERRIDE = { 63: "Prueba de conocimientos Neufil – Octubre 2026", 64: "Prueba de conocimientos Reumon – 2025" };
const norm = (t) => String(t || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[–—-]/g, " ").replace(/\s+/g, " ").trim();
const dt = (unix) => (unix ? new Date(Number(unix) * 1000).toISOString().slice(0, 19).replace("T", " ") : null);

(async () => {
  const src = await mysql.createConnection({ host: "127.0.0.1", port: 3307, user: "root", database: "wp_import", ...opts });
  const dst = await mysql.createConnection(targetConfig());
  await dst.query("SET time_zone = '+00:00'");
  await dst.beginTransaction();
  try {
    const MARK = "%\"source\":\"wordpress\"%";
    const [old] = await dst.query("SELECT DISTINCT id_user, id_course FROM course_user_activity WHERE activity_type = 'test' AND meta_data LIKE ?", [MARK]);
    const pairs = new Set(old.map((r) => `${r.id_user}:${r.id_course}`));
    const [del] = await dst.query("DELETE FROM course_user_activity WHERE activity_type = 'test' AND meta_data LIKE ?", [MARK]);
    console.log("tentativas WP apagadas para reinserir:", del.affectedRows, "| pares:", pairs.size);

    const newIds = [...new Set(Object.values(COURSE_MAP))];
    const [tests] = await dst.query("SELECT t.id, t.id_course_module, t.title, m.id_course FROM course_test t JOIN course_module m ON m.id = t.id_course_module WHERE m.id_course IN (?) AND m.is_deleted = 0 AND t.is_deleted = 0", [newIds]);
    const testOf = new Map(tests.map((t) => [t.id_course, t]));

    const [wpUsers] = await src.query("SELECT ID, user_email FROM dme_users");
    const [targetUsers] = await dst.query("SELECT id, email FROM user");
    const byEmail = new Map(targetUsers.map((u) => [u.email.toLowerCase(), u.id]));
    const userMap = new Map(wpUsers.map((u) => [u.ID, byEmail.get((u.user_email || "").trim().toLowerCase())]));

    const [acts] = await src.query("SELECT a.activity_id, a.user_id, a.post_id, a.course_id, a.activity_status, a.activity_started, a.activity_completed, p.post_title FROM dme_learndash_user_activity a LEFT JOIN dme_posts p ON p.ID = a.post_id WHERE a.activity_type = 'quiz'");
    const [qm] = await src.query("SELECT m.activity_id, m.activity_meta_key k, m.activity_meta_value v FROM dme_learndash_user_activity_meta m JOIN dme_learndash_user_activity a ON a.activity_id = m.activity_id WHERE a.activity_type = 'quiz' AND m.activity_meta_key IN ('score','count','pass','percentage','timespent')");
    const qmeta = new Map();
    for (const r of qm) (qmeta.get(r.activity_id) || qmeta.set(r.activity_id, {}).get(r.activity_id))[r.k] = r.v;

    const [completed] = await dst.query("SELECT id_user, id_course, MIN(created_at) at FROM course_user_activity WHERE activity_type = 'course' AND is_completed = 1 GROUP BY 1, 2");
    const completedAt = new Map(completed.map((r) => [`${r.id_user}:${r.id_course}`, r.at]));

    const rows = [];
    const stat = { current: 0, previous: 0, synthetic: 0 };
    const matchedCourses = new Set();
    const hasPass = new Set();
    const list = acts.filter((a) => COURSE_MAP[a.course_id] && userMap.get(a.user_id)).sort((x, y) => x.activity_started - y.activity_started);
    for (const a of list) {
      const course = COURSE_MAP[a.course_id], user = userMap.get(a.user_id), key = `${user}:${course}`;
      if (!pairs.has(key)) continue;
      const t = testOf.get(course);
      const q = qmeta.get(a.activity_id) || {};
      const ok = Number(q.pass) === 1;
      const isCurrent = !!t && norm(a.post_title) === norm(TITLE_OVERRIDE[course] || t.title);
      const legacy = { source: "wordpress", quiz: a.post_title || null, score: Number(q.score) || 0, count: Number(q.count) || 0, percentage: Number(q.percentage) || 0, pass: ok };
      const meta = JSON.stringify({ items: [], time: Math.round(Number(q.timespent) || 0), legacy });
      const at = dt(a.activity_completed || a.activity_started);
      if (isCurrent) { rows.push([course, user, "test", t.id, null, t.id_course_module, ok ? 1 : 0, meta, at, at]); stat.current++; matchedCourses.add(course); if (ok) hasPass.add(key); }
      else { rows.push([course, user, "legacy_test", null, null, null, ok ? 1 : 0, meta, at, at]); stat.previous++; }
    }
    // Curso concluído sem aprovação no teste atual (concluiu com uma edição antiga): o teste atual conta como feito, sem notas
    for (const key of pairs) {
      const [user, course] = key.split(":").map(Number);
      const t = testOf.get(course);
      if (!t || hasPass.has(key) || !completedAt.has(key)) continue;
      const at = completedAt.get(key);
      rows.push([course, user, "test", t.id, null, t.id_course_module, 1, JSON.stringify({ items: [], time: 0, legacy: { source: "wordpress", note: "course completed in WordPress with a previous edition of the test" } }), at, at]);
      stat.synthetic++;
    }
    for (let i = 0; i < rows.length; i += 500)
      await dst.query("INSERT INTO course_user_activity (id_course, id_user, activity_type, id_course_test, id_course_topic, id_course_module, is_completed, meta_data, created_at, modified_at) VALUES ?", [rows.slice(i, i + 500)]);
    console.log(stat);
    console.log("cursos novos com teste atual sem NENHUM quiz WP com o mesmo título:", newIds.filter((c) => testOf.has(c) && !matchedCourses.has(c)).map((c) => `${c} (${testOf.get(c).title})`));
    if (APPLY) { await dst.commit(); console.log("GRAVADO."); } else { await dst.rollback(); console.log("ENSAIO: nada gravado."); }
  } catch (e) { await dst.rollback(); throw e; } finally { await src.end(); await dst.end(); }
})().catch((e) => { console.error("Erro:", e.message); process.exit(1); });
