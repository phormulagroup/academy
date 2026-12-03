#!/usr/bin/env node
// Junta no curso atual (2026) as edições mais recentes do WP que import-wp-editions.js tinha criado à parte (o teste do WP era mais novo do que o do curso novo):
// o teste do curso atual passa a ter o título e as perguntas dessa edição; as tentativas e as conclusões dessa edição passam para o curso atual; o curso à parte é apagado.
// As tentativas do WP no teste antigo do curso atual voltam a 'legacy_test' (import-wp-editions.js corre a seguir e cria-lhes o curso da edição antiga).
// Só BD (sem e-mails).   node scripts/wp-import/merge-editions-into-current.js --target=local|staging [--apply]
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
// edição criada à parte (internal_name) → curso atual (internal_name)
const MERGE = {
  "BIPARFEN® 2026 PT (Outubro 2026)": "BIPARFEN® 2026 PT",
  "MISOFAR® 2026 PT (Novembro 2026)": "MISOFAR® 2026 PT",
  "REUMON® 2026 PT (Novembro 2026)": "REUMON® 2026 PT",
  "REUMON® 2026 ES (Noviembre 2026)": "REUMON® 2026 ES",
  "MIGRÉTIL® 2026 FR (Octobre 2026)": "MIGRÉTIL® 2026 FR",
  "ZENAVAN® 2026 FR (Novembre 2026)": "ZENAVAN® 2026 FR",
};
const norm = (t) => String(t || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[–—-]/g, " ").replace(/\s+/g, " ").trim();

(async () => {
  const dst = await mysql.createConnection(targetConfig());
  await dst.query("SET time_zone = '+00:00'");
  await dst.beginTransaction();
  const q = async (s, p) => (await dst.query(s, p))[0];
  try {
    const report = [];
    for (const [eName, nName] of Object.entries(MERGE)) {
      const [E] = await q("SELECT id, id_lang FROM course WHERE internal_name = ? AND is_deleted = 0", [eName]);
      const [N] = await q("SELECT id FROM course WHERE internal_name = ? AND is_deleted = 0 AND id_lang = ?", [nName, E?.id_lang]);
      if (!E || !N) { report.push({ eName, erro: "curso não encontrado (já juntado?)" }); continue; }
      const [eTest] = await q("SELECT t.id, t.id_course_module, t.title, t.question FROM course_test t JOIN course_module m ON m.id = t.id_course_module WHERE m.id_course = ? AND t.is_deleted = 0", [E.id]);
      const [nTest] = await q("SELECT t.id, t.id_course_module, t.title, t.settings FROM course_test t JOIN course_module m ON m.id = t.id_course_module WHERE m.id_course = ? AND m.is_deleted = 0 AND t.is_deleted = 0", [N.id]);
      const eModule = eTest.id_course_module;
      const nModules = (await q("SELECT id, items FROM course_module WHERE id_course = ? AND is_deleted = 0", [N.id])).map((m) => ({ id: m.id, items: JSON.parse(m.items || "[]") }));

      // 1. As tentativas do WP no teste antigo do curso atual voltam a legacy_test (ficam sem teste; o curso da edição antiga cria-se a seguir)
      const oldRows = await q("SELECT id FROM course_user_activity WHERE id_course = ? AND id_course_test = ? AND activity_type = 'test' AND meta_data LIKE '%\"source\":\"wordpress\"%' AND meta_data LIKE '%\"quiz\":\"%'", [N.id, nTest.id]);
      if (oldRows.length) await q("UPDATE course_user_activity SET activity_type = 'legacy_test', id_course_test = NULL, id_course_module = NULL WHERE id IN (?)", [oldRows.map((r) => r.id)]);
      const [{ native }] = await q("SELECT COUNT(*) native FROM course_user_activity WHERE id_course = ? AND id_course_test = ? AND activity_type = 'test'", [N.id, nTest.id]);

      // 2. O teste do curso atual fica com o título e as perguntas da edição recente (definições - tempo, tentativas, datas - mantêm-se)
      await q("UPDATE course_test SET title = ?, question = ? WHERE id = ?", [eTest.title, eTest.question, nTest.id]);

      // 3. Tentativas da edição recente → teste do curso atual
      const moved = (await q("UPDATE course_user_activity SET id_course = ?, id_course_test = ?, id_course_module = ? WHERE id_course = ? AND activity_type = 'test'", [N.id, nTest.id, nTest.id_course_module, E.id])).affectedRows;

      // 4. Conclusões da edição recente → curso atual (tópicos, módulos e curso, à data da conclusão), sem repetir o que já existe
      const done = await q("SELECT id_user, MIN(created_at) at FROM course_user_activity WHERE id_course = ? AND activity_type = 'course' AND is_completed = 1 GROUP BY id_user", [E.id]);
      const enrolls = await q("SELECT id_user, MIN(created_at) at FROM course_user_activity WHERE id_course = ? AND activity_type = 'enroll' GROUP BY id_user", [E.id]);
      const have = new Set((await q("SELECT CONCAT(id_user, ':', activity_type, ':', COALESCE(id_course_topic, ''), ':', COALESCE(id_course_module, '')) k FROM course_user_activity WHERE id_course = ? AND is_deleted = 0 AND activity_type <> 'test'", [N.id])).map((r) => r.k));
      const add = [];
      const push = (user, type, topic, module, at) => { const k = `${user}:${type}:${topic ?? ""}:${module ?? ""}`; if (have.has(k)) return; have.add(k); add.push([N.id, user, type, null, topic, module, 1, null, at, at]); };
      for (const e of enrolls) push(e.id_user, "enroll", null, null, e.at);
      for (const d of done) {
        for (const m of nModules) {
          for (const i of m.items) if (i.type === "topic") push(d.id_user, "topic", Number(i.id), m.id, d.at);
          if (m.items.length) push(d.id_user, "module", null, m.id, d.at);
        }
        push(d.id_user, "course", null, null, d.at);
      }
      if (add.length) await q("INSERT INTO course_user_activity (id_course, id_user, activity_type, id_course_test, id_course_topic, id_course_module, is_completed, meta_data, created_at, modified_at) VALUES ?", [add]);

      // 5. Quem já tem aprovação real no teste: sai a nota "concluído no WP sem tentativa registada"
      const synIds = (await q("SELECT s.id FROM course_user_activity s WHERE s.id_course = ? AND s.activity_type = 'test' AND s.meta_data LIKE '%previous edition of the test%' AND EXISTS (SELECT 1 FROM course_user_activity p WHERE p.id_user = s.id_user AND p.id_course = s.id_course AND p.activity_type = 'test' AND p.is_completed = 1 AND p.meta_data LIKE '%\"quiz\":\"%')", [N.id])).map((r) => r.id);
      const syn = synIds.length;
      if (syn) await q("DELETE FROM course_user_activity WHERE id IN (?)", [synIds]);

      // 6. Curso à parte apagado (e o que lhe sobra: inscrições, módulos, conclusões)
      await q("DELETE FROM course_user_activity WHERE id_course = ?", [E.id]);
      await q("UPDATE course_test SET is_deleted = 1 WHERE id = ?", [eTest.id]);
      await q("UPDATE course_module SET is_deleted = 1 WHERE id_course = ?", [E.id]);
      await q("UPDATE course SET is_deleted = 1 WHERE id = ?", [E.id]);

      // Risco de bloqueio por tentativas no teste atual (reprovadas >= limite e nenhuma aprovada)
      const retries = Number(JSON.parse(nTest.settings || "{}").retries_allowed) || 0;
      const lock = retries ? (await q("SELECT id_user FROM course_user_activity WHERE id_course = ? AND id_course_test = ? AND activity_type = 'test' GROUP BY id_user HAVING SUM(is_completed = 1) = 0 AND SUM(is_completed = 0) >= ?", [N.id, nTest.id, retries])).length : 0;
      report.push({ edicao: eName, atual: `${N.id} ${nName}`, testeAntigo: nTest.title, testeNovo: eTest.title, tentativasAntigasParaLegacy: oldRows.length, tentativasNativasNoTeste: native, tentativasMovidas: moved, conclusoes: done.length, linhasAdicionadas: add.length, notasSinteticasRemovidas: syn, limite: retries, emRiscoDeBloqueio: lock });
    }
    console.log(JSON.stringify(report, null, 1));
    if (APPLY) { await dst.commit(); console.log("GRAVADO."); } else { await dst.rollback(); console.log("ENSAIO: nada gravado."); }
  } catch (e) { await dst.rollback(); throw e; } finally { await dst.end(); }
})().catch((e) => { console.error("Erro:", e.message); process.exit(1); });
