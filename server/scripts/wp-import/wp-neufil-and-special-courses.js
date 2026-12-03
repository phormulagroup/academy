#!/usr/bin/env node
// 1) NEUFIL ES (curso 63): o teste passa a ser o do WP ("Octubre 2026", 20 perguntas) em vez do de 10 perguntas criado à mão.
// 2) Os 7 cursos "Teste Especial" do WP (1 por produto, só para 1 pessoa) passam a cursos próprios, clonados do curso PT do produto (módulos e tópicos), com o teste
//    especial do WP, restritos à pessoa indicada (settings.restrict_to_users + course_user_access) e com a atividade importada.
// Só BD (sem e-mails).   node scripts/wp-import/wp-neufil-and-special-courses.js --target=local|staging [--apply]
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
const OWNER_EMAIL = "cristina.jorge@bial.com"; // a pessoa a quem os cursos especiais ficam abertos
// curso especial do WP → curso PT atual do produto (de onde se clona a estrutura)
const SPECIAL = { 189172: "DIACOL® 2026 PT", 189284: "MIGRÉTIL® 2026 PT", 189315: "RANTUDIL® 2026 PT", 189361: "REUMON® 2026 PT", 189410: "LINHA DA MATERNIDADE – FOLICIL, FOLIFER 2026 PT", 189643: "MISOFAR® 2026 PT", 189694: "SEDOXIL® 2026 PT" };
const plain = (t) => String(t || "").replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/\s+/g, " ").trim();
function parseAnswers(data) {
  const out = [];
  const re = /\x00\*\x00_answer";s:\d+:"([\s\S]*?)";s:\d+:"\x00\*\x00_html";b:\d;s:\d+:"\x00\*\x00_points";[id]:[\d.]+;s:\d+:"\x00\*\x00_correct";b:([01]);/g;
  let m;
  while ((m = re.exec(data || ""))) out.push({ title: plain(m[1]), correct: m[2] === "1" });
  return out;
}
const dt = (unix) => (Number.isFinite(Number(unix)) && Number(unix) > 86400 ? new Date(Number(unix) * 1000).toISOString().slice(0, 19).replace("T", " ") : null);

(async () => {
  const src = await mysql.createConnection({ host: "127.0.0.1", port: 3307, user: "root", database: "wp_import", charset: "utf8mb4", ...opts });
  const dst = await mysql.createConnection(targetConfig());
  await dst.query("SET time_zone = '+00:00'");
  await dst.beginTransaction();
  const q = async (s, p) => (await dst.query(s, p))[0];
  const w = async (s, p) => (await src.query(s, p))[0];
  try {
    const questionsOfQuiz = async (postId) => {
      const [meta] = await w("SELECT meta_value FROM dme_postmeta WHERE post_id = ? AND meta_key = 'ld_quiz_questions'", [postId]);
      const ids = meta ? [...meta.meta_value.matchAll(/i:\d+;i:(\d+);/g)].map((m) => Number(m[1])) : [];
      if (!ids.length) return [];
      const rows = await w("SELECT id, title, question, answer_type, answer_data FROM dme_learndash_pro_quiz_question WHERE id IN (?)", [ids]);
      const byId = new Map(rows.map((r) => [r.id, r]));
      const out = [];
      for (const id of ids) {
        const r = byId.get(id);
        if (!r || !["single", "multiple"].includes(r.answer_type)) continue;
        const answers = parseAnswers(r.answer_data);
        if (answers.length < 2 || !answers.some((a) => a.correct)) continue;
        out.push({ title: plain(r.question) || plain(r.title), answer: answers.map((a) => (a.correct ? { title: a.title, is_correct: true } : { title: a.title })) });
      }
      return out;
    };
    const report = {};

    // ---- 1. NEUFIL ES ----
    const [neufil] = await q("SELECT t.id, t.title FROM course_test t JOIN course_module m ON m.id = t.id_course_module WHERE m.id_course = 63 AND t.is_deleted = 0");
    const [nq] = await w("SELECT ID, post_title FROM dme_posts WHERE post_type = 'sfwd-quiz' AND post_title LIKE 'Prueba de conocimientos Neufil%Octubre 2026' LIMIT 1");
    const neufilQuestions = await questionsOfQuiz(nq.ID);
    await q("UPDATE course_test SET title = ?, question = ? WHERE id = ?", [nq.post_title, JSON.stringify(neufilQuestions), neufil.id]);
    report.neufil = { antes: neufil.title, depois: nq.post_title, perguntas: neufilQuestions.length };

    // ---- 2. Cursos especiais ----
    const [owner] = await q("SELECT id FROM user WHERE email = ? AND is_deleted = 0", [OWNER_EMAIL]);
    if (!owner) throw new Error(`utilizador ${OWNER_EMAIL} não existe`);
    const wpUsers = await w("SELECT ID, user_email FROM dme_users");
    const targetUsers = await q("SELECT id, email FROM user");
    const byEmail = new Map(targetUsers.map((u) => [u.email.toLowerCase(), u.id]));
    const userOf = new Map(wpUsers.map((u) => [u.ID, byEmail.get((u.user_email || "").trim().toLowerCase())]));
    report.especiais = [];
    for (const [wpCourse, baseName] of Object.entries(SPECIAL)) {
      const [N] = await q("SELECT * FROM course WHERE internal_name = ? AND is_deleted = 0 AND id_lang = 3", [baseName]);
      if (!N) throw new Error(`curso base não encontrado: ${baseName}`);
      const internal = `${N.internal_name.replace(/ PT$/, "")} PT – Teste Especial`;
      if ((await q("SELECT id FROM course WHERE internal_name = ? AND is_deleted = 0", [internal])).length) { report.especiais.push({ internal, erro: "já existe" }); continue; }
      const [quiz] = await w("SELECT p.ID, p.post_title FROM dme_postmeta m JOIN dme_posts p ON p.ID = m.post_id WHERE m.meta_key = 'course_id' AND m.meta_value = ? AND p.post_type = 'sfwd-quiz' LIMIT 1", [wpCourse]);
      const questions = await questionsOfQuiz(quiz.ID);
      const settings = { ...JSON.parse(N.settings || "{}"), restrict_to_users: true };
      const [c] = await dst.query("INSERT INTO course (name, internal_name, img, thumbnail, id_lang, status, date_start, date_end, slug, enrollment, id_course_certificate, settings, id_product) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
        [`${N.name} – Teste Especial`, internal, N.img, N.thumbnail, N.id_lang, "published", null, null, `${N.slug}-teste-especial`.slice(0, 100), N.enrollment, N.id_course_certificate, JSON.stringify(settings), N.id_product]);
      await dst.query("INSERT INTO course_user_access (id_course, id_user) VALUES (?,?)", [c.insertId, owner.id]);
      // Estrutura clonada: módulos e tópicos copiados; o teste é o especial
      const mods = await q("SELECT * FROM course_module WHERE id_course = ? AND is_deleted = 0 ORDER BY position, id", [N.id]);
      let testId = null, testModule = null, topicsCopied = 0;
      const structure = [];
      for (const m of mods) {
        const items = JSON.parse(m.items || "[]");
        const newItems = [];
        const [nm] = await dst.query("INSERT INTO course_module (id_course, title, description, items, position) VALUES (?,?,?,?,?)", [c.insertId, m.title, m.description, "[]", m.position]);
        for (const it of items) {
          if (it.type === "topic") {
            const [t] = await q("SELECT title, content, slug FROM course_topic WHERE id = ? AND is_deleted = 0", [it.id]);
            if (!t) continue;
            const [nt] = await dst.query("INSERT INTO course_topic (id_course_module, title, content, slug) VALUES (?,?,?,?)", [nm.insertId, t.title, t.content, t.slug]);
            newItems.push({ id: nt.insertId, type: "topic" }); topicsCopied++;
          } else if (it.type === "test") {
            const [ot] = await q("SELECT settings FROM course_test WHERE id = ? AND is_deleted = 0", [it.id]);
            if (!ot) continue;
            const [nt] = await dst.query("INSERT INTO course_test (id_course_module, title, question, settings, status) VALUES (?,?,?,?,'published')", [nm.insertId, quiz.post_title, JSON.stringify(questions), ot.settings]);
            newItems.push({ id: nt.insertId, type: "test" }); testId = nt.insertId; testModule = nm.insertId;
          }
        }
        await dst.query("UPDATE course_module SET items = ? WHERE id = ?", [JSON.stringify(newItems), nm.insertId]);
        structure.push({ id: nm.insertId, items: newItems });
      }
      // Atividade do WP neste curso especial
      const acts = await w("SELECT a.activity_id, a.user_id, a.activity_type, a.activity_status, a.activity_started, a.activity_completed FROM dme_learndash_user_activity a WHERE a.course_id = ? AND a.activity_type IN ('course','quiz')", [wpCourse]);
      const meta = new Map();
      for (const r of await w("SELECT m.activity_id, m.activity_meta_key k, m.activity_meta_value v FROM dme_learndash_user_activity_meta m JOIN dme_learndash_user_activity a ON a.activity_id = m.activity_id WHERE a.course_id = ? AND a.activity_type = 'quiz' AND m.activity_meta_key IN ('score','count','pass','percentage','timespent')", [wpCourse])) (meta.get(r.activity_id) || meta.set(r.activity_id, {}).get(r.activity_id))[r.k] = r.v;
      const rows = [];
      const byUser = new Map();
      for (const a of acts) { const u = userOf.get(a.user_id); if (!u) continue; (byUser.get(u) || byUser.set(u, []).get(u)).push(a); }
      let completed = 0;
      for (const [u, list] of byUser) {
        const started = dt(Math.min(...list.map((a) => a.activity_started).filter((x) => x > 86400))) || dt(Date.now() / 1000);
        rows.push([c.insertId, u, "enroll", null, null, null, 1, null, started, started]);
        for (const a of list.filter((x) => x.activity_type === "quiz").sort((x, y) => x.activity_started - y.activity_started)) {
          const qm = meta.get(a.activity_id) || {}; const ok = Number(qm.pass) === 1; const at = dt(a.activity_completed || a.activity_started);
          rows.push([c.insertId, u, "test", testId, null, testModule, ok ? 1 : 0, JSON.stringify({ items: [], time: Math.round(Number(qm.timespent) || 0), legacy: { source: "wordpress", quiz: quiz.post_title, score: Number(qm.score) || 0, count: Number(qm.count) || 0, percentage: Number(qm.percentage) || 0, pass: ok } }), at, at]);
        }
        const done = list.find((a) => a.activity_type === "course" && Number(a.activity_status) === 1 && a.activity_completed > 86400);
        if (done) {
          const at = dt(done.activity_completed);
          for (const m of structure) { for (const i of m.items) if (i.type === "topic") rows.push([c.insertId, u, "topic", null, i.id, m.id, 1, null, at, at]); rows.push([c.insertId, u, "module", null, null, m.id, 1, null, at, at]); }
          rows.push([c.insertId, u, "course", null, null, null, 1, null, at, at]); completed++;
        }
      }
      if (rows.length) await dst.query("INSERT INTO course_user_activity (id_course, id_user, activity_type, id_course_test, id_course_topic, id_course_module, is_completed, meta_data, created_at, modified_at) VALUES ?", [rows]);
      report.especiais.push({ curso: c.insertId, internal, teste: quiz.post_title, perguntas: questions.length, topicos: topicsCopied, alunos: byUser.size, concluidos: completed });
    }
    console.log(JSON.stringify(report, null, 1));
    if (APPLY) { await dst.commit(); console.log("GRAVADO."); } else { await dst.rollback(); console.log("ENSAIO: nada gravado."); }
  } catch (e) { await dst.rollback(); throw e; } finally { await src.end(); await dst.end(); }
})().catch((e) => { console.error("Erro:", e.message); process.exit(1); });
