#!/usr/bin/env node
// Cada edição antiga de um teste do WP (o curso era sempre o mesmo, o teste mudava de ano para ano) passa a ser um CURSO próprio ("REUMON® 2025 ES"):
// publicado, com data final a 31/12 desse ano (o catálogo não o mostra aos alunos; fica no histórico de quem tem atividade nele). Cada curso tem 1 módulo e
// 1 teste com as perguntas do WP. As tentativas (activity_type 'legacy_test', criadas por fix-wp-legacy-tests.js) passam para o teste novo e quem passou
// fica com o curso concluído (certificado) à data da 1.ª aprovação. Só INSERT/UPDATE/DELETE em BD: NÃO envia e-mails.
//   node scripts/wp-import/import-wp-editions.js --target=local|staging [--apply]     (sem --apply: ensaio com rollback; staging só com --apply)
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
// Mesmos casos de fix-wp-legacy-tests.js: título do teste atual que não coincide com o do quiz WP equivalente
// (o 64, REUMON ES, deixou de estar aqui: o seu teste passou a ser o de Noviembre 2026 - merge-editions-into-current.js)
const TITLE_OVERRIDE = { 63: "Prueba de conocimientos Neufil – Octubre 2026" };
const norm = (t) => String(t || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[–—-]/g, " ").replace(/\s+/g, " ").trim();
const plain = (t) => String(t || "").replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/\s+/g, " ").trim();
// As colunas de texto são latin1 (cp1252 no MySQL): – — ’ “ ” … € estão lá; o resto (ex.: ț) troca-se pela letra base
const CP1252 = "–—‘’‚“”„†‡•…‰‹›€™ŒœŠšŸŽž";
const latin1 = (t) => [...String(t)].map((c) => (c.charCodeAt(0) < 256 || CP1252.includes(c) ? c : c.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^\x00-\xff]/g, "?"))).join("");

// Respostas do WP (objetos PHP serializados WpProQuiz_Model_AnswerTypes): só o texto e se é a certa
function parseAnswers(data) {
  const out = [];
  const re = /\x00\*\x00_answer";s:\d+:"([\s\S]*?)";s:\d+:"\x00\*\x00_html";b:\d;s:\d+:"\x00\*\x00_points";[id]:[\d.]+;s:\d+:"\x00\*\x00_correct";b:([01]);/g;
  let m;
  while ((m = re.exec(data || ""))) out.push({ title: plain(m[1]), correct: m[2] === "1" });
  return out;
}

(async () => {
  const src = await mysql.createConnection({ host: "127.0.0.1", port: 3307, user: "root", database: "wp_import", charset: "utf8mb4", ...opts });
  const dst = await mysql.createConnection(targetConfig());
  await dst.query("SET time_zone = '+00:00'");
  await dst.beginTransaction();
  try {
    const [rows] = await dst.query("SELECT id, id_course, id_user, is_completed, meta_data, created_at FROM course_user_activity WHERE activity_type = 'legacy_test'");
    const groups = new Map(); // `${curso}|${título normalizado}` → { course, title, rows[] }
    let noTitle = 0;
    for (const r of rows) {
      const meta = JSON.parse(r.meta_data);
      if (!meta.legacy?.quiz) { noTitle++; continue; }
      const k = `${r.id_course}|${norm(meta.legacy.quiz)}`;
      if (!groups.has(k)) groups.set(k, { course: r.id_course, title: meta.legacy.quiz, rows: [] });
      groups.get(k).rows.push({ ...r, meta });
    }

    // Quiz WP (post) de cada edição: o que tem mais tentativas desse título nos cursos WP ligados ao curso novo
    const [qposts] = await src.query("SELECT a.post_id, a.course_id, p.post_title, COUNT(*) n FROM dme_learndash_user_activity a JOIN dme_posts p ON p.ID = a.post_id WHERE a.activity_type = 'quiz' GROUP BY a.post_id, a.course_id, p.post_title");
    const [proIds] = await src.query("SELECT post_id, meta_value FROM dme_postmeta WHERE meta_key = 'quiz_pro_id'");
    const proOf = new Map(proIds.map((r) => [r.post_id, Number(r.meta_value)]));
    const [wpQuestions] = await src.query("SELECT quiz_id, sort, title, question, answer_type, points, answer_data FROM dme_learndash_pro_quiz_question WHERE online = 1 ORDER BY quiz_id, sort");
    const [ldq] = await src.query("SELECT post_id, meta_value FROM dme_postmeta WHERE meta_key = 'ld_quiz_questions'");
    const questionIds = new Map(ldq.map((r) => [r.post_id, [...r.meta_value.matchAll(/i:\d+;i:(\d+);/g)].map((m) => Number(m[1]))]));
    const [allQ] = await src.query("SELECT id, quiz_id, sort, title, question, answer_type, points, answer_data FROM dme_learndash_pro_quiz_question");
    const qById = new Map(allQ.map((q) => [q.id, q]));
    const qByQuiz = new Map();
    for (const q of wpQuestions) (qByQuiz.get(q.quiz_id) || qByQuiz.set(q.quiz_id, []).get(q.quiz_id)).push(q);

    const newIds = [...new Set(rows.map((r) => r.id_course))];
    const [courses] = await dst.query("SELECT * FROM course WHERE id IN (?)", [newIds.length ? newIds : [0]]);
    const courseOf = new Map(courses.map((c) => [c.id, c]));
    const [current] = await dst.query("SELECT t.id, m.id_course, t.title FROM course_test t JOIN course_module m ON m.id = t.id_course_module WHERE m.id_course IN (?) AND m.is_deleted = 0 AND t.is_deleted = 0", [newIds.length ? newIds : [0]]);
    const currentTitle = new Map(current.map((t) => [t.id_course, norm(TITLE_OVERRIDE[t.id_course] || t.title)]));
    const [existingNames] = await dst.query("SELECT internal_name FROM course WHERE is_deleted = 0");
    const taken = new Set(existingNames.map((c) => (c.internal_name || "").toLowerCase()));

    const stat = { editions: 0, coursesCreated: 0, questions: 0, skippedQuestions: 0, attempts: 0, completions: 0, removedFromCurrent: 0, editionsWithoutQuestions: [], noTitle };
    const editions = [...groups.values()].sort((a, b) => a.course - b.course || String(a.rows[0].created_at).localeCompare(String(b.rows[0].created_at)));
    const passedOld = new Map(); // `${user}|${curso atual}` → true se passou numa edição antiga
    for (const g of editions) {
      const base = courseOf.get(g.course);
      if (!base || norm(g.title) === currentTitle.get(g.course)) continue;
      stat.editions++;
      const dates = g.rows.map((r) => r.created_at).sort();
      const year = (g.title.match(/\b(20\d\d)\b/) || [])[1] || dates[dates.length - 1].slice(0, 4);
      const tail = g.title.split(/\s[–—-]\s/).pop().trim();
      const swapYear = (s) => (/\b20\d\d\b/.test(s) ? s.replace(/\b20\d\d\b/, year) : `${s} ${year}`);
      let internal = swapYear(base.internal_name || base.name);
      let name = swapYear(base.name);
      if (taken.has(internal.toLowerCase())) { internal = `${internal} (${tail})`; name = `${name} (${tail})`; }
      taken.add(internal.toLowerCase());

      // Perguntas do WP
      const post = qposts.filter((p) => norm(p.post_title) === norm(g.title)).sort((a, b) => b.n - a.n)[0];
      const ids = (post && questionIds.get(post.post_id)) || [];
      const wq = ids.length ? ids.map((id) => qById.get(id)).filter(Boolean) : (post && qByQuiz.get(proOf.get(post.post_id))) || [];
      const questions = [];
      for (const q of wq) {
        if (!["single", "multiple"].includes(q.answer_type)) { stat.skippedQuestions++; continue; }
        const answers = parseAnswers(q.answer_data);
        if (answers.length < 2 || !answers.some((a) => a.correct)) { stat.skippedQuestions++; continue; }
        questions.push({ title: plain(q.question) || plain(q.title), answer: answers.map((a) => (a.correct ? { title: a.title, is_correct: true } : { title: a.title })) });
      }
      stat.questions += questions.length;
      if (!questions.length) stat.editionsWithoutQuestions.push(internal);

      const settings = { ...JSON.parse(base.settings || "{}"), course_access_expiration: true, course_access_expiration_dates: { start_date: null, end_date: `${year}-12-31T23:59:59.000Z` } };
      const [c] = await dst.query(
        "INSERT INTO course (name, internal_name, img, thumbnail, id_lang, status, date_start, date_end, slug, enrollment, id_course_certificate, settings, id_product) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
        [latin1(name), latin1(internal), base.img, base.thumbnail, base.id_lang, "published", null, `${year}-12-31 23:59:59`, base.slug ? `${base.slug}-${year}${tail && internal.includes("(") ? "-" + norm(tail).replace(/\s+/g, "-") : ""}`.slice(0, 100) : null, base.enrollment, base.id_course_certificate, JSON.stringify(settings), base.id_product],
      );
      stat.coursesCreated++;
      const [mod] = await dst.query("INSERT INTO course_module (id_course, title, items, position) VALUES (?,?,?,1)", [c.insertId, latin1(g.title).slice(0, 255), "[]"]);
      const [test] = await dst.query("INSERT INTO course_test (id_course_module, title, question, settings, status) VALUES (?,?,?,?,'published')", [mod.insertId, latin1(g.title).slice(0, 255), JSON.stringify(questions), JSON.stringify({ passing_score: 75, randomize_answers: false, randomize_questions: false, show_correct_answers: false })]);
      await dst.query("UPDATE course_module SET items = ? WHERE id = ?", [JSON.stringify([{ id: test.insertId, type: "test" }]), mod.insertId]);

      // Atividade: tentativas → teste novo; inscrição e conclusão por aluno
      const byUser = new Map();
      for (const r of g.rows) (byUser.get(r.id_user) || byUser.set(r.id_user, []).get(r.id_user)).push(r);
      const acts = [];
      for (const [user, list] of byUser) {
        list.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
        const first = list[0].created_at;
        const pass = list.find((r) => Number(r.is_completed) === 1);
        acts.push([c.insertId, user, "enroll", null, null, null, 1, null, first, first]);
        if (pass) {
          acts.push([c.insertId, user, "module", null, null, mod.insertId, 1, null, pass.created_at, pass.created_at]);
          acts.push([c.insertId, user, "course", null, null, null, 1, null, pass.created_at, pass.created_at]);
          stat.completions++;
          passedOld.set(`${user}|${g.course}`, true);
        }
        await dst.query("UPDATE course_user_activity SET activity_type = 'test', id_course = ?, id_course_test = ?, id_course_module = ? WHERE id IN (?)", [c.insertId, test.insertId, mod.insertId, list.map((r) => r.id)]);
        stat.attempts += list.length;
      }
      if (acts.length) await dst.query("INSERT INTO course_user_activity (id_course, id_user, activity_type, id_course_test, id_course_topic, id_course_module, is_completed, meta_data, created_at, modified_at) VALUES ?", [acts]);
    }

    // Quem só passou numa edição antiga não concluiu o curso atual: sai do curso atual o que o importador lá pôs (tópicos, módulos, conclusão e inscrição).
    // Fica se tiver tentativa no teste atual (edição atual) com título igual
    for (const key of passedOld.keys()) {
      const [user, course] = key.split("|").map(Number);
      const [[cur]] = await dst.query("SELECT COUNT(*) n FROM course_user_activity WHERE id_user = ? AND id_course = ? AND activity_type = 'test' AND meta_data LIKE '%\"quiz\":\"%' AND is_completed = 1", [user, course]);
      if (cur.n) continue;
      const [del] = await dst.query("DELETE FROM course_user_activity WHERE id_user = ? AND id_course = ? AND is_deleted = 0 AND (meta_data IS NULL OR meta_data LIKE '%\"source\":\"wordpress\"%')", [user, course]);
      stat.removedFromCurrent += del.affectedRows;
    }
    console.log(JSON.stringify(stat, null, 2));
    if (APPLY) { await dst.commit(); console.log("GRAVADO."); } else { await dst.rollback(); console.log("ENSAIO: nada gravado."); }
  } catch (e) { await dst.rollback(); throw e; } finally { await src.end(); await dst.end(); }
})().catch((e) => { console.error("Erro:", e.message); process.exit(1); });
