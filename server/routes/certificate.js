var express = require("express");
var dayjs = require("dayjs");
var util = require("util");
var fs = require("fs");
var path = require("path");
var router = express.Router();

var db = require("../utils/database");
const { toId, setClause, columnList } = require("../utils/sql");
const { requirePermission, hasPermission, hasFullAccess, denied } = require("../utils/permissions");
const { visibleCourses } = require("../utils/courseAccess");
const { generateCertificatePdf } = require("../utils/certificatePdf");

const { MEDIA_DIR } = require("../utils/paths");

router.get("/read", async (req, res) => {
  const query = util.promisify(db.query).bind(db);
  try {
    const rows = await query("SELECT * FROM course_certificate");
    res.send(rows);
  } catch (e) {
    throw e;
  }
});

router.get("/readById", async (req, res) => {
  const query = util.promisify(db.query).bind(db);
  try {
    const rows = await query("SELECT * FROM course_certificate WHERE id = ?", [req.query.id]);
    res.send(rows);
  } catch (e) {
    throw e;
  }
});

// Lê a imagem de fundo da pasta de multimédia (só o nome do ficheiro, nunca um caminho). null se não existir.
function readBackground(name) {
  if (!name) return null;
  const file = path.join(MEDIA_DIR, path.basename(String(name)));
  return fs.existsSync(file) ? fs.readFileSync(file) : null;
}

// Gera o PDF do certificado. Devolve null (e já respondeu) se o fundo não existir ou não for uma imagem que o PDF aceite.
function buildCertificate(res, template, variables) {
  if (!template.background) {
    res.status(400).send({ message: "This certificate has no background image yet" });
    return null;
  }
  const backgroundBuffer = readBackground(template.background);
  if (!backgroundBuffer) {
    res.status(404).send({ message: "The background image was not found" });
    return null;
  }
  try {
    return generateCertificatePdf({
      backgroundBuffer,
      text: template.text,
      // Certificados antigos (ou BD ainda sem as colunas) ficam à esquerda e com posição automática
      align: template.text_align,
      x: template.text_x,
      y: template.text_y,
      ...variables,
    });
  } catch (err) {
    console.error(err);
    // O PDF só aceita PNG e JPG como fundo
    res.status(422).send({ message: "The background must be a PNG or JPG image" });
    return null;
  }
}

function sendPdf(res, doc, fileName, disposition) {
  // O nome do ficheiro leva nomes de curso/aluno: acentos num header em bruto são inválidos (setHeader lança erro).
  // filename= leva uma versão só ASCII e filename*= (RFC 5987) o nome real em UTF-8.
  const safe = fileName.replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "_");
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `${disposition}; filename="${safe}"; filename*=UTF-8''${encodeURIComponent(fileName)}`);
  doc.pipe(res);
  doc.end();
}

// Pré-visualização no backoffice: o PDF REAL, gerado pelo mesmo código do download, a partir do que está no formulário
// (ainda sem guardar). `sample` traz o nome/curso de exemplo para testar textos compridos.
router.post("/preview", requirePermission("certificate", "read"), (req, res) => {
  try {
    const { background, text, text_align, text_x, text_y, sample } = req.body.data || {};
    const doc = buildCertificate(res, { background, text, text_align, text_x, text_y }, {
      name: sample?.name || "Maria Silva",
      course: sample?.course || "Example course",
      date: sample?.date || dayjs().format("YYYY-MM-DD HH:mm"),
    });
    if (doc) sendPdf(res, doc, "certificate-preview.pdf", "inline");
  } catch (err) {
    console.error(err);
    res.status(500).send({ message: "Could not generate the preview" });
  }
});

// Certificado para descarregar. Calcula-se aqui, a partir da BD: o nome, o curso, a data e o modelo NUNCA vêm do pedido (antes, qualquer aluno
// gerava um certificado de qualquer curso, com o nome e a data que quisesse, sem o ter concluído). Só se emite a quem concluiu o curso.
// `id_user` é o aluno (por omissão, quem pede); o de outra pessoa exige poder ver utilizadores (a equipa, nos resultados de um aluno).
router.post("/generate", async (req, res) => {
  try {
    const { id_course, id_user, id_history } = req.body.data || {};
    // Certificado de um registo do histórico (anos anteriores): o nome, o curso e a data vêm do registo; só se emite se passou
    if (id_history !== undefined && id_history !== null) {
      const query = util.promisify(db.query).bind(db);
      const [row] = await query(
        "SELECT h.id_user, h.passed, h.course_name, h.id_course_certificate, DATE_FORMAT(h.completed_at, '%Y-%m-%d %H:%i') AS completed_at, user.name AS user_name " +
          "FROM course_history h INNER JOIN user ON user.id = h.id_user WHERE h.id = ? AND h.is_deleted = 0 AND user.is_deleted = 0",
        [toId(id_history)],
      );
      if (!row) return res.status(404).send({ message: "Not found" });
      if (row.id_user !== req.user.id && !(await hasPermission(req.user, "user", "read"))) return denied(res);
      if (!row.passed || !row.completed_at) return res.status(403).send({ message: "The course was not completed" });
      const [template] = row.id_course_certificate ? await query("SELECT * FROM course_certificate WHERE id = ?", [row.id_course_certificate]) : [];
      if (!template) return res.status(404).send({ message: "This course has no certificate" });
      const doc = buildCertificate(res, template, { name: row.user_name, course: row.course_name, date: row.completed_at });
      if (doc) sendPdf(res, doc, `${row.course_name}-${String(row.user_name).replace(/\s+/g, "-")}.pdf`, "attachment");
      return;
    }
    const courseId = toId(id_course);
    const userId = id_user === undefined || id_user === null ? req.user.id : toId(id_user);
    if (userId !== req.user.id && !(await hasPermission(req.user, "user", "read"))) return denied(res);

    const query = util.promisify(db.query).bind(db);
    const [course] = await query("SELECT id, name, id_course_certificate, settings, status FROM course WHERE id = ? AND is_deleted = 0", [courseId]);
    if (!course?.id_course_certificate) return res.status(404).send({ message: "This course has no certificate" });
    // Quem pede o seu: tem de ter acesso ao curso (publicado, do seu país e, se restrito, a que pertence), como no catálogo
    if (userId === req.user.id && !hasFullAccess(req.user) && (course.status === "draft" || (await visibleCourses(query, [course], req.user)).length === 0)) {
      return res.status(404).send({ message: "This course has no certificate" });
    }
    const [person] = await query("SELECT id, name FROM user WHERE id = ? AND is_deleted = 0", [userId]);
    if (!person) return res.status(404).send({ message: "User not found" });
    // Só quem concluiu o curso; a data é a da última conclusão
    const [done] = await query(
      "SELECT DATE_FORMAT(created_at, '%Y-%m-%d %H:%i') AS completed_at FROM course_user_activity WHERE id_user = ? AND id_course = ? AND activity_type = 'course' " +
        "AND is_completed = 1 AND (is_deleted = 0 OR is_deleted IS NULL) ORDER BY created_at DESC, id DESC LIMIT 1",
      [userId, courseId],
    );
    if (!done) return res.status(403).send({ message: "The course was not completed" });
    const [template] = await query("SELECT * FROM course_certificate WHERE id = ?", [course.id_course_certificate]);
    if (!template) return res.status(404).send({ message: "Certificate template not found" });

    const doc = buildCertificate(res, template, { name: person.name, course: course.name, date: done.completed_at });
    if (doc) sendPdf(res, doc, `${course.name}-${String(person.name).replace(/\s+/g, "-")}.pdf`, "attachment");
  } catch (err) {
    if (err.status && err.status < 500) return res.status(err.status).send({ message: err.message });
    console.error(err);
    res.status(500).send({ message: "Could not generate the certificate" });
  }
});

router.post("/create", requirePermission("certificate", "create"), async (req, res, next) => {
  try {
    const query = util.promisify(db.query).bind(db);
    const data = req.body.data;
    const insertedRow = await query("INSERT INTO course_certificate SET ?", data);
    res.send(insertedRow);
  } catch (err) {
    throw err;
  }
});

router.post("/update", requirePermission("certificate", "update"), async (req, res, next) => {
  try {
    let data = req.body.data;
    let whereId = data.id;
    delete data.id;

    const columns = Object.keys(data);
    const values = Object.values(data);

    const query = util.promisify(db.query).bind(db);
    const updatedRow = await query("UPDATE course_certificate SET " + setClause(columns) + " WHERE id = ?", [...values, toId(whereId)]);

    res.send(updatedRow);
  } catch (err) {
    throw err;
  }
});

router.post("/delete", requirePermission("certificate", "delete"), async (req, res, next) => {
  try {
    const query = util.promisify(db.query).bind(db);
    const deletedRow = await query("UPDATE course_certificate SET is_deleted = 1 WHERE id = ?", [toId(req.body.data.id)]);
    res.send(deletedRow);
  } catch (err) {
    throw err;
  }
});

module.exports = router;
