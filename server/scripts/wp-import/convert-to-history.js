#!/usr/bin/env node
// Passa para o histórico (course_history) tudo o que é de anos anteriores ao ano atual: um registo por aluno e curso, com a nota e a conclusão (certificado),
// e apaga a atividade respetiva. Os cursos de edição (id > 86) que ficam sem atividade são apagados (is_deleted = 1, com os módulos e testes).
// Regra por par (aluno, curso): o ano é o da conclusão ou, sem conclusão, o da última atividade. Ano anterior ao atual → histórico; um par com qualquer
// atividade do ano atual fica como está. Só BD (sem e-mails).
//   node scripts/wp-import/convert-to-history.js --target=local|staging [--apply]     (sem --apply: ensaio com rollback; staging só com --apply)
const path = require("path");
const fs = require("fs");
const mysql = require("mysql2/promise");
const arg = (n) => process.argv.find((a) => a.startsWith(`--${n}=`))?.split("=")[1];
const TARGET = arg("target");
const APPLY = process.argv.includes("--apply");
if (!["local", "staging"].includes(TARGET)) throw new Error("Use --target=local ou --target=staging");
if (TARGET === "staging" && !APPLY) throw new Error("Na staging só com --apply (ensaie na local).");
const opts = { timezone: "Z", dateStrings: true, jsonStrings: true, multipleStatements: true };
function targetConfig() {
  if (TARGET === "local") return { host: "127.0.0.1", port: 3307, user: "root", database: "academy_local", ...opts };
  require("dotenv").config({ path: path.join(__dirname, "..", "..", ".env.staging"), quiet: true });
  if (!process.env.DB_HOST || /^(127\.0\.0\.1|localhost)$/.test(process.env.DB_HOST)) throw new Error(".env.staging tem de apontar para a staging");
  return { host: process.env.DB_HOST, port: process.env.DB_PORT, user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME, ...opts };
}
const CURRENT_YEAR = new Date().getFullYear();
const yearOf = (d) => Number(String(d).slice(0, 4));
const latin1 = (t) => t; // as colunas novas são utf8mb4

(async () => {
  const dst = await mysql.createConnection(targetConfig());
  await dst.query("SET time_zone = '+00:00'");
  // A tabela vem da migração (em staging aplica-se com migrate:staging); em local cria-se aqui
  if (TARGET === "local") await dst.query(fs.readFileSync(path.join(__dirname, "..", "..", "database", "migrations", "2026-12-03-course-history.sql"), "utf8"));
  await dst.beginTransaction();
  const q = async (s, p) => (await dst.query(s, p))[0];
  try {
    const courses = new Map((await q("SELECT id, name, id_lang, id_course_certificate FROM course WHERE is_deleted = 0 AND id < 200")).map((c) => [c.id, c]));
    const testTitle = new Map((await q("SELECT m.id_course, t.title FROM course_test t JOIN course_module m ON m.id = t.id_course_module WHERE t.is_deleted = 0 AND m.is_deleted = 0")).map((r) => [r.id_course, r.title]));
    const rows = await q("SELECT id, id_user, id_course, activity_type, is_completed, meta_data, created_at FROM course_user_activity WHERE activity_type IN ('enroll','topic','module','test','course')");
    const pairs = new Map();
    for (const r of rows) {
      if (!courses.has(r.id_course)) continue;
      const k = `${r.id_user}|${r.id_course}`;
      const p = pairs.get(k) || pairs.set(k, { user: r.id_user, course: r.id_course, ids: [], completed: null, last: "", tests: [], hasCurrent: false }).get(k);
      p.ids.push(r.id);
      if (r.created_at > p.last) p.last = r.created_at;
      if (yearOf(r.created_at) >= CURRENT_YEAR) p.hasCurrent = true;
      if (r.activity_type === "course" && Number(r.is_completed) === 1 && (!p.completed || r.created_at < p.completed)) p.completed = r.created_at;
      if (r.activity_type === "test") p.tests.push(r);
    }
    const history = [];
    const del = [];
    const stat = { pares: pairs.size, historico: 0, comCertificado: 0, ficam: 0, ficamPorTerAtividadeDoAnoAtual: 0, porAno: {} };
    for (const p of pairs.values()) {
      const year = yearOf(p.completed || p.last);
      if (year >= CURRENT_YEAR) { stat.ficam++; continue; }
      if (p.hasCurrent) { stat.ficamPorTerAtividadeDoAnoAtual++; continue; }
      const c = courses.get(p.course);
      // Melhor tentativa: a de maior percentagem (nota original do WP em meta.legacy ou a calculada pelas respostas)
      let best = null;
      for (const t of p.tests) {
        let m; try { m = JSON.parse(t.meta_data || "{}"); } catch { m = {}; }
        const items = Array.isArray(m.items) ? m.items : [];
        const legacy = !items.length && m.legacy ? m.legacy : null;
        const score = legacy ? Number(legacy.score) || 0 : items.filter((i) => i.is_correct).length;
        const total = legacy ? Number(legacy.count) || 0 : items.length;
        const percentage = legacy ? Number(legacy.percentage) || 0 : total ? (score * 100) / total : 0;
        const cand = { score, total, percentage, title: legacy?.quiz || null, passed: Number(t.is_completed) === 1 };
        if (!best || (cand.passed && !best.passed) || (cand.passed === best.passed && cand.percentage > best.percentage)) best = cand;
      }
      const name = /\b20\d\d\b/.test(c.name) ? c.name : `${c.name} ${year}`;
      const passed = !!p.completed;
      history.push([p.user, c.id_lang, c.id_course_certificate, latin1(name).slice(0, 255), (best?.title || testTitle.get(p.course) || null)?.slice(0, 255) ?? null, year, best ? best.score : null, best ? best.total : null, best ? best.percentage.toFixed(2) : null, passed ? 1 : 0, p.tests.length, p.completed]);
      del.push(...p.ids);
      stat.historico++; if (passed) stat.comCertificado++;
      stat.porAno[year] = (stat.porAno[year] || 0) + 1;
    }
    for (let i = 0; i < history.length; i += 500) await q("INSERT INTO course_history (id_user, id_lang, id_course_certificate, course_name, test_title, year, score, total, percentage, passed, attempts, completed_at) VALUES ?", [history.slice(i, i + 500)]);
    for (let i = 0; i < del.length; i += 2000) await q("DELETE FROM course_user_activity WHERE id IN (?)", [del.slice(i, i + 2000)]);
    // Cursos de edição (id > 86) que ficaram sem atividade
    const empty = await q("SELECT c.id FROM course c WHERE c.id > 86 AND c.id < 200 AND c.is_deleted = 0 AND NOT EXISTS (SELECT 1 FROM course_user_activity a WHERE a.id_course = c.id)");
    if (empty.length) {
      const ids = empty.map((c) => c.id);
      await q("UPDATE course_test t JOIN course_module m ON m.id = t.id_course_module SET t.is_deleted = 1 WHERE m.id_course IN (?)", [ids]);
      await q("UPDATE course_module SET is_deleted = 1 WHERE id_course IN (?)", [ids]);
      await q("UPDATE course SET is_deleted = 1 WHERE id IN (?)", [ids]);
    }
    stat.cursosApagados = empty.length;
    stat.linhasApagadas = del.length;
    stat.cursosRestantes = (await q("SELECT COUNT(*) n FROM course WHERE is_deleted = 0"))[0].n;
    console.log(JSON.stringify(stat, null, 1));
    if (APPLY) { await dst.commit(); console.log("GRAVADO."); } else { await dst.rollback(); console.log("ENSAIO: nada gravado."); }
  } catch (e) { await dst.rollback(); throw e; } finally { await dst.end(); }
})().catch((e) => { console.error("Erro:", e.message); process.exit(1); });
