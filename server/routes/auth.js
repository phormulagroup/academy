var express = require("express");
var dayjs = require("dayjs");
const { honeypot } = require("../utils/honeypot");
var router = express.Router();
const util = require("util");
const bcrypt = require("bcryptjs");

var db = require("../utils/database");
const crypto = require("crypto");
const { verifyToken, createSession, createImpersonationToken, refreshActivity, passwordFingerprint, createDeviceToken, isTrustedDevice, SECRET_FIELDS } = require("../utils/token");
const { IDLE_MINUTES, readSession, setSessionCookie, setAdminCookie, readAdminCookie, clearAdminCookie, clearSessionCookie, csrfOk, isIdle } = require("../utils/session");
const { tableReady } = require("../utils/audit");
const { createThrottle } = require("../utils/throttle");
const email = require("../utils/email");
const { notifyUser, notifyTeam, appUrl, emailLanguage } = require("../utils/notify");
const { mergeName } = require("../utils/userName");
const { ipKey } = require("../utils/clientIp");
const revokedSessions = require("../utils/revokedSessions");
const { isStrongPassword, PASSWORD_MESSAGE } = require("../utils/passwordPolicy");

const jwt_exp = (token) => require("jsonwebtoken").decode(token).exp;
const saltRounds = 10;

// Travão a tentativas em massa, por e-mail. Cada fluxo tem os seus limites; o scope é também o "limit" devolvido ao front com o tempo de espera.
// Pedir um código novo não depende dos códigos errados (são pedidos distintos): o código novo chega, mas só se valida no fim desse bloqueio.
const loginThrottle = createThrottle({ scope: "login", windowMs: 15 * 60 * 1000, max: 10 });
const loginCodeRequests = createThrottle({ scope: "otp_send", windowMs: 60 * 60 * 1000, max: 5 });
const loginCodeThrottle = createThrottle({ scope: "otp", windowMs: 15 * 60 * 1000, max: 5 });
const recoverRequests = createThrottle({ scope: "recover", windowMs: 60 * 60 * 1000, max: 5 });
const codeThrottle = createThrottle({ scope: "code", windowMs: 15 * 60 * 1000, max: 5 });
// Verificação em dois passos (2FA): validade do código enviado no login
const LOGIN_CODE_MINUTES = 10;
// Validade do código pedido em "Recuperar password"
const RECOVER_CODE_MINUTES = 15;
// Chave do IP de quem faz o pedido (utils/clientIp.js: nunca de um cabeçalho forjável; em IPv6 o bloco /64); serve para mostrar e, com TRUST_PROXY, para bloquear
const clientIp = (req) => ipKey(req).slice(0, 64);
// O e-mail vem sempre como texto (um objeto no lugar dele faria a consulta devolver todas as contas)
const asText = (value) => (typeof value === "string" ? value : "");
const emailKey = (value) => asText(value).trim().toLowerCase();
// Mensagens de bloqueio, uma por tipo de limite (o front mostra também quanto falta)
const TOO_MANY_PASSWORDS = "Too many wrong passwords. Wait before trying again.";
const TOO_MANY_CODES = "Too many wrong codes. Wait before verifying again.";
const TOO_MANY_REQUESTS = "Too many code requests. Wait before requesting a new code.";
// E-mail inexistente e password errada recebem a mesma resposta: quem testa e-mails não descobre quais têm conta
const INVALID_CREDENTIALS = "The e-mail or password is not correct, try again.";
// Hash de uma password qualquer: o login gasta o mesmo tempo quer o e-mail exista ou não
const DUMMY_HASH = bcrypt.hashSync("not-a-real-password", saltRounds);

// Entrega a sessão ao browser: cookie HttpOnly (o token não vai no corpo) e, no corpo, só quando termina e a inatividade permitida
async function startSession(req, res, user, extra = {}) {
  const { token, expires_at } = await createSession(user);
  setSessionCookie(req, res, token, expires_at);
  return res.send({ user, session: { expires_at, idle_minutes: IDLE_MINUTES }, ...extra });
}

// Quem está com sessão: lê o cookie (ou, numa sessão guardada antes dos cookies, o token enviado no corpo, que passa a cookie).
// Se a sessão está bloqueada por inatividade devolve só a identidade mínima (idle: true) para o ecrã de desbloqueio.
router.post("/verifyToken", async (req, res, next) => {
  try {
    const stored = readSession(req);
    const legacyToken = typeof req.body?.data === "string" && req.body.data ? req.body.data : null;
    const session = stored ?? (legacyToken ? { token: legacyToken, source: "body" } : null);
    if (!session) return res.status(401).send("Invalid Token");
    if (!csrfOk(req, session.source)) return res.status(403).send("Invalid request origin");
    const result = await verifyToken(session.token);
    if (!result.token_valid) return res.status(401).send("Invalid Token");
    const query = util.promisify(db.query).bind(db);
    const user = await query("SELECT * FROM user WHERE id = ?", result.token_decoded.id);
    if (user.length === 0) return res.status(401).send("Invalid Token");
    // O token traz a impressão digital da password (pv); os antigos traziam o hash e continuam a valer até expirarem
    const decoded = result.token_decoded;
    const samePassword = decoded.pv !== undefined ? decoded.pv === passwordFingerprint(user[0].password) : user[0].password === decoded.password;
    if (!(user[0].email === decoded.email && samePassword && user[0].is_deleted === 0)) return res.status(401).send("Invalid Token");

    if (isIdle(result.token_la)) {
      // Sessão do cookie bloqueada: identidade mínima. Um token de uma sessão antiga (corpo) bloqueado já não é trocado por cookie
      if (session.source === "body") return res.status(401).send({ message: "Session locked due to inactivity", code: "session_idle" });
      return res.send({ token_valid: true, idle: true, user: { id: user[0].id, name: user[0].name, email: user[0].email }, session: { expires_at: result.token_exp, idle_minutes: IDLE_MINUTES } });
    }
    // Sessão antiga (token no localStorage): passa a cookie HttpOnly, com o mesmo fim
    if (session.source === "body" || session.source === "header") {
      const refreshed = await refreshActivity(session.token);
      if (refreshed) setSessionCookie(req, res, refreshed.token, refreshed.expires_at);
    }
    // Impersonate: a quem pertence a sessão (o Admin tem de continuar a ser Admin)
    let impersonator;
    if (decoded.imp !== undefined) {
      const admin = (await query("SELECT id, name, id_role, is_deleted FROM user WHERE id = ?", decoded.imp))[0];
      if (!admin || admin.is_deleted || Number(admin.id_role) !== 1) return res.status(401).send("Invalid Token");
      impersonator = { id: admin.id, name: admin.name };
    }
    res.send({ token_valid: true, user: user[0], session: { expires_at: result.token_exp, idle_minutes: IDLE_MINUTES }, ...(impersonator ? { impersonator } : {}) });
  } catch (err) {
    throw err;
  }
});

// Impersonate: um Admin vê a plataforma como um aluno (só leitura, máx. 1 hora). O token do Admin fica num cookie à parte para voltar a ele sem novo login.
async function auditImpersonation(req, adminId, action, target) {
  try {
    if (!(await tableReady())) return;
    const query = util.promisify(db.query).bind(db);
    await query("INSERT INTO audit_log SET ?", { id_user: adminId, resource: "user", action, record_id: String(target.id), label: String(target.email || "").slice(0, 200), changes: "{}", route: req.originalUrl.split("?")[0].slice(0, 120), ip: clientIp(req) || null });
  } catch (err) {
    console.error("[audit:impersonate]", err.message);
  }
}
const publicUser = (row) => {
  const out = { ...row };
  for (const field of SECRET_FIELDS) delete out[field];
  return out;
};

router.post("/impersonate", async (req, res, next) => {
  try {
    const session = readSession(req);
    if (!session) return res.status(401).send("Invalid Token");
    if (!csrfOk(req, session.source)) return res.status(403).send("Invalid request origin");
    const result = await verifyToken(session.token);
    if (!result.token_valid) return res.status(401).send("Invalid Token");
    if (isIdle(result.token_la)) return res.status(401).send({ message: "Session locked due to inactivity", code: "session_idle" });
    // Só o Admin e nunca de dentro de outra sessão de impersonate
    if (result.token_decoded.imp !== undefined) return res.status(403).send({ message: "Already viewing as another user" });
    const query = util.promisify(db.query).bind(db);
    const admin = (await query("SELECT id, id_role, is_deleted FROM user WHERE id = ?", [result.token_decoded.id]))[0];
    if (!admin || admin.is_deleted || Number(admin.id_role) !== 1) return res.status(403).send({ message: "Not allowed" });
    const id = Number(req.body?.data?.id);
    if (!Number.isInteger(id) || id <= 0 || id === admin.id) return res.status(400).send({ message: "Invalid user" });
    // Só alunos ativos (nunca outro Admin/Gestor)
    const target = (await query("SELECT * FROM user WHERE id = ? AND id_role = 2 AND is_deleted = 0", [id]))[0];
    if (!target) return res.status(404).send({ message: "Student not found" });
    const token = await createImpersonationToken(target, admin.id);
    const exp = jwt_exp(token);
    setAdminCookie(req, res, session.token, result.token_exp);
    setSessionCookie(req, res, token, exp);
    await auditImpersonation(req, admin.id, "impersonate", target);
    res.send({ user: publicUser(target), session: { expires_at: exp, idle_minutes: IDLE_MINUTES } });
  } catch (err) {
    next(err);
  }
});

router.post("/impersonate/stop", async (req, res, next) => {
  try {
    const session = readSession(req);
    const adminToken = readAdminCookie(req);
    if (!session || !adminToken) return res.status(401).send("Invalid Token");
    if (!csrfOk(req, session.source)) return res.status(403).send("Invalid request origin");
    const current = await verifyToken(session.token);
    const original = await verifyToken(adminToken);
    if (!current.token_valid || current.token_decoded.imp === undefined || !original.token_valid || original.token_decoded.id !== current.token_decoded.imp) {
      clearAdminCookie(req, res);
      return res.status(401).send("Invalid Token");
    }
    const query = util.promisify(db.query).bind(db);
    const admin = (await query("SELECT * FROM user WHERE id = ?", [original.token_decoded.id]))[0];
    if (!admin || admin.is_deleted || Number(admin.id_role) !== 1) return res.status(401).send("Invalid Token");
    await revokedSessions.revoke(current.token_decoded, session.token, current.token_exp);
    const refreshed = await refreshActivity(adminToken);
    if (!refreshed) return res.status(401).send("Invalid Token");
    setSessionCookie(req, res, refreshed.token, refreshed.expires_at);
    clearAdminCookie(req, res);
    await auditImpersonation(req, admin.id, "stopImpersonate", { id: current.token_decoded.id, email: current.token_decoded.email });
    res.send({ user: publicUser(admin), session: { expires_at: refreshed.expires_at, idle_minutes: IDLE_MINUTES } });
  } catch (err) {
    next(err);
  }
});

// Sinal de atividade da pessoa (a webapp envia-o enquanto ela usa a plataforma, no máximo 1 por minuto): renova o limite de inatividade.
// Os pedidos automáticos (notificações, sinais do menu) não passam por aqui, por isso não mantêm a sessão viva sozinhos.
router.post("/ping", async (req, res, next) => {
  try {
    const session = readSession(req);
    if (!session) return res.status(401).send("Invalid Token");
    if (!csrfOk(req, session.source)) return res.status(403).send("Invalid request origin");
    const result = await verifyToken(session.token);
    if (!result.token_valid) return res.status(401).send("Invalid Token");
    if (isIdle(result.token_la)) return res.status(401).send({ message: "Session locked due to inactivity", code: "session_idle" });
    const refreshed = await refreshActivity(session.token);
    if (!refreshed) return res.status(401).send("Invalid Token");
    setSessionCookie(req, res, refreshed.token, refreshed.expires_at);
    res.send({ ok: true, expires_at: refreshed.expires_at });
  } catch (err) {
    throw err;
  }
});

// Terminar sessão: apaga o cookie e termina a sessão na API (o token deixa de valer de imediato, mesmo que alguém tenha uma cópia dele)
router.post("/logout", async (req, res) => {
  try {
    const stored = readSession(req);
    if (stored && csrfOk(req, stored.source)) {
      const result = await verifyToken(stored.token);
      if (result.token_valid) await revokedSessions.revoke(result.token_decoded, stored.token, result.token_exp);
    }
    // Terminar sessão a ver como um aluno termina também a do Admin
    const adminToken = readAdminCookie(req);
    if (adminToken && stored && csrfOk(req, stored.source)) {
      const original = await verifyToken(adminToken);
      if (original.token_valid) await revokedSessions.revoke(original.token_decoded, adminToken, original.token_exp);
    }
  } catch (err) {
    console.error(err);
  }
  clearAdminCookie(req, res);
  clearSessionCookie(req, res);
  res.send({ ok: true });
});

// 2FA: gera um código de 6 dígitos, guarda o hash com a validade e envia-o por e-mail (template "login_code", no idioma do utilizador)
async function sendLoginCode(query, user, lang) {
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
  const hash = await bcrypt.hash(code, saltRounds);
  await query("UPDATE user SET login_code = ?, login_code_expires = NOW() + INTERVAL ? MINUTE WHERE id = ?", [hash, LOGIN_CODE_MINUTES, user.id]);
  await notifyUser("login_code", { ...user, id_lang: await emailLanguage(user, lang) }, { login_code: code, minutes: LOGIN_CODE_MINUTES }, { strict: true });
}

router.post("/login", async (req, res, next) => {
  try {
    const query = util.promisify(db.query).bind(db);
    let data = req.body.data || {};
    const email = asText(data.email);
    const password = asText(data.password);
    const key = emailKey(email);
    const ip = clientIp(req);
    // retry_after: segundos até poder tentar outra vez (o front mostra a contagem e desativa o botão); limit: qual dos limites
    const wait = await loginThrottle.blocked(key, ip);
    if (wait) return res.status(429).send({ user: null, message: TOO_MANY_PASSWORDS, limit: "login", retry_after: wait });
    // Pendentes/não aprovados estão inativos (is_deleted = 1) mas continuam a ser encontrados para receberem a mensagem do estado
    const user = email
      ? await query("SELECT * FROM user WHERE email = ? AND (is_deleted = 0 OR status != 'approved') ORDER BY is_deleted ASC, id DESC", [email])
      : [];
    // A password confere-se SEMPRE (com um hash de mentira se a conta não existe): o tempo de resposta não revela se o e-mail tem conta
    const comparePassword = await bcrypt.compare(password, user[0]?.password || DUMMY_HASH);
    if (user.length > 0 && comparePassword) {
      await loginThrottle.reset(key, ip);
      // Contas aprovadas e ativas: 2FA, a sessão só é entregue depois de confirmar o código enviado por e-mail (/verifyLoginCode)
      if (user[0].status === "approved" && user[0].is_deleted === 0) {
        // Dispositivo de confiança (código confirmado neste browser há menos de 30 dias): entra sem novo código
        if (isTrustedDevice(data.device_token, user[0])) {
          return startSession(req, res, user[0], { message: "Welcome " + user[0].name + "!" });
        }
        // Cada login com sucesso envia um código: conta para o mesmo limite de pedidos do Reenviar
        const sendWait = await loginCodeRequests.blocked(key, ip);
        if (sendWait) return res.status(429).send({ user: null, message: TOO_MANY_REQUESTS, limit: "otp_send", retry_after: sendWait });
        await loginCodeRequests.fail(key, ip);
        await sendLoginCode(query, user[0], data.lang);
        // retry_after: se este foi o último pedido permitido, o Reenviar do passo do código já aparece bloqueado
        return res.send({ user: null, otp_required: true, email: user[0].email, name: user[0].name, retry_after: await loginCodeRequests.blocked(key, ip) });
      }
      // Pendentes/não aprovadas: não entram (sem sessão nem código); só o estado, para o front mostrar a mensagem certa
      return res.send({ user: null, status: user[0].status });
    }
    // E-mail inexistente ou password errada: a mesma falha, contada da mesma maneira (também as contas que não existem, senão testar e-mails
    // não tinha limite)
    await loginThrottle.fail(key, ip);
    // Esta falha esgotou as tentativas: avisa já com o tempo de espera
    const waitAfter = await loginThrottle.blocked(key, ip);
    if (waitAfter) return res.status(429).send({ user: null, message: TOO_MANY_PASSWORDS, limit: "login", retry_after: waitAfter });
    res.send({ user: null, message: INVALID_CREDENTIALS });
  } catch (err) {
    console.error(err);
    throw err;
  }
});

// 2FA: confirma o código enviado por e-mail no login e, se estiver certo e dentro da validade, entrega a sessão (token)
router.post("/verifyLoginCode", async (req, res, next) => {
  try {
    const query = util.promisify(db.query).bind(db);
    const data = req.body.data || {};
    const key = emailKey(data.email);
    const ip = clientIp(req);
    const wait = await loginCodeThrottle.blocked(key, ip);
    if (wait) return res.status(429).send({ user: null, message: TOO_MANY_CODES, limit: "otp", retry_after: wait });
    // A validade compara-se na base de dados (o mesmo relógio que a gravou com NOW()): comparar com a hora do Node falha se os dois fusos forem diferentes
    const user = await query("SELECT *, login_code_expires < NOW() AS code_expired FROM user WHERE email = ? AND is_deleted = 0 AND status = 'approved'", [asText(data.email)]);
    if (user.length === 0 || !user[0].login_code) return res.send({ user: null, restart: true, message: "Your verification session ended, log in again." });
    if (user[0].code_expired) return res.send({ user: null, expired: true, message: "The verification code has expired, request a new one." });
    const valid = typeof data.code === "string" && /^\d{6}$/.test(data.code) && (await bcrypt.compare(data.code, user[0].login_code));
    if (!valid) {
      // À 5.ª falha fica bloqueado até ao fim da janela (15 min desde a 1.ª falha). Continua no passo do código, com a contagem; o código
      // não precisa de ser anulado: vale 10 min desde o envio, por isso já expirou quando o bloqueio acaba e aí pede-se outro (Reenviar)
      if ((await loginCodeThrottle.fail(key, ip)) >= 5) {
        return res.status(429).send({ user: null, message: TOO_MANY_CODES, limit: "otp", retry_after: await loginCodeThrottle.blocked(key, ip) });
      }
      return res.send({ user: null, message: "The verification code is not correct, try again." });
    }
    await query("UPDATE user SET login_code = NULL, login_code_expires = NULL WHERE id = ?", [user[0].id]);
    await loginCodeThrottle.reset(key, ip);
    // device_token: o browser guarda-o e só volta a ser pedido código no login daqui a 30 dias
    return startSession(req, res, user[0], { device_token: await createDeviceToken(user[0]), message: "Welcome " + user[0].name + "!" });
  } catch (err) {
    throw err;
  }
});

// 2FA: reenvia um código novo. Só para quem acabou de acertar a password (há um código pendente), com limite por hora
router.post("/resendLoginCode", async (req, res, next) => {
  try {
    const query = util.promisify(db.query).bind(db);
    const data = req.body.data || {};
    const key = emailKey(data.email);
    const ip = clientIp(req);
    // Limite de pedidos de código do 2FA (partilhado com o login). Com códigos errados a mais o código novo é enviado na mesma, mas só se
    // valida no fim desse bloqueio
    const wait = await loginCodeRequests.blocked(key, ip);
    if (wait) return res.status(429).send({ status: false, message: TOO_MANY_REQUESTS, limit: "otp_send", retry_after: wait });
    await loginCodeRequests.fail(key, ip);
    const user = await query("SELECT * FROM user WHERE email = ? AND is_deleted = 0 AND status = 'approved' AND login_code IS NOT NULL", [asText(data.email)]);
    if (user.length === 0) return res.send({ status: false, restart: true, message: "Your verification session ended, log in again." });
    await sendLoginCode(query, user[0], data.lang);
    // Se este foi o último pedido permitido, o front já mostra quando pode pedir outro
    res.send({ status: true, retry_after: await loginCodeRequests.blocked(key, ip) });
  } catch (err) {
    throw err;
  }
});

const REGISTER_FIELDS =["name", "email", "password", "country", "gender", "birth_date", "bial_starting_date", "academic_background", "id_lang"];
// Opções do formulário de registo (webapp/src/utils/userFields.js)
const GENDERS = ["Male", "Female", "Prefer not to say"];
const ACADEMIC_BACKGROUNDS = ["Secondary School", "University Degree", "Master's Degree", "PhD", "Other"];

// Todos os campos do registo são obrigatórios: devolve os que faltam ou são inválidos (vazio = pode criar o utilizador)
async function invalidRegisterFields(query, raw, data) {
  const filled = (v) => typeof v === "string" && v.trim() !== "";
  const pastDate = (v) => filled(v) && dayjs(v).isValid() && !dayjs(v).isAfter(dayjs());
  const invalid = [];
  if (!filled(raw.first_name)) invalid.push("first_name");
  if (!filled(raw.last_name)) invalid.push("last_name");
  if (!filled(data.email) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.email.trim())) invalid.push("email");
  if (!isStrongPassword(data.password)) invalid.push("password");
  if (!GENDERS.includes(data.gender)) invalid.push("gender");
  if (!ACADEMIC_BACKGROUNDS.includes(data.academic_background)) invalid.push("academic_background");
  if (!pastDate(data.birth_date)) invalid.push("birth_date");
  if (!pastDate(data.bial_starting_date)) invalid.push("bial_starting_date");
  // País: um dos países do idioma escolhido
  const [language] = data.id_lang ? await query("SELECT country FROM language WHERE id = ?", [data.id_lang]) : [];
  let countries = [];
  try {
    countries = JSON.parse(language?.country || "[]");
  } catch {
    countries = [];
  }
  if (!language || !countries.includes(data.country)) invalid.push("country");
  return invalid;
}

router.post("/register", honeypot({ insertId: 1, affectedRows: 1 }), async (req, res, next) => {

  db.getConnection(async (error, conn) => {
    if (error) return res.status(500).send({ message: "Some error on server." });
    const query = util.promisify(conn.query).bind(conn);
    const transaction = util.promisify(conn.beginTransaction).bind(conn);
    const commit = util.promisify(conn.commit).bind(conn);
    const rollback = util.promisify(conn.rollback).bind(conn);
    try {
      await transaction();
      // Nome + Apelido do formulário → coluna name
      const raw = { ...(req.body.data || {}) };
      const merged = mergeName(req.body.data || {});
      // Só os campos do formulário de registo: nunca a função, o estado ou outros campos escolhidos pelo cliente
      const data = {};
      for (const field of REGISTER_FIELDS) if (merged[field] !== undefined) data[field] = merged[field];
      // Só se cria o utilizador com todos os campos preenchidos e válidos (também para pedidos feitos fora do formulário)
      const fields = await invalidRegisterFields(query, raw, data);
      if (fields.length > 0) {
        await commit();
        conn.release();
        return res.send({ message: "Some fields are missing", fields });
      }
      // Contas pendentes/não aprovadas (inativas) também bloqueiam o e-mail
      const user = await query("SELECT * FROM user WHERE email = ? AND (is_deleted = 0 OR status != 'approved')", [data.email]);
      if (user.length > 0) {
        await commit();
        conn.release();
        res.send({ message: "This e-mail already exists in our database!" });
      } else {
        // Novo registo: estado pendente e atividade inativa (is_deleted = 1) até ser aprovado
        data.status = "pending";
        data.is_deleted = 1;
        data.password = await bcrypt.hash(data.password, saltRounds);
        const insertedRow = await query("INSERT INTO user SET ?", data);
        // "Registo recebido": à parte, um e-mail que falhe nunca desfaz o registo
        notifyUser("registration_received", data);
        // E a equipa (Admin e quem pode ver os utilizadores) fica a saber que há um registo para aprovar
        notifyTeam("registration_new", "user", { name: data.name || "", email: data.email, country: data.country || "—", id_user: insertedRow.insertId }, { translate: ["country"] }).catch((err) => console.error("[notify:registration_new]", err.message));
        await commit();
        conn.release();
        res.send(insertedRow);
      }
    } catch (err) {
      await rollback();
      conn.release();
      throw err;
    }
  });
});

router.post("/recover", honeypot({ status: true, retry_after: 60 }), async (req, res, next) => {

  db.getConnection(async (error, conn) => {
    if (error) return res.status(500).send({ message: "Some error on server." });
    const query = util.promisify(conn.query).bind(conn);
    const transaction = util.promisify(conn.beginTransaction).bind(conn);
    const commit = util.promisify(conn.commit).bind(conn);
    const rollback = util.promisify(conn.rollback).bind(conn);
    try {
      await transaction();
      let data = req.body.data || {};
      // Pedidos de código de recuperação (Enviar código e Reenviar partilham o limite). Com códigos errados a mais o código novo é enviado
      // na mesma, mas só se valida no fim desse bloqueio
      const wait = await recoverRequests.blocked(emailKey(data.email), clientIp(req));
      if (wait) {
        await commit();
        conn.release();
        return res.status(429).send({ status: false, message: TOO_MANY_REQUESTS, limit: "recover", retry_after: wait });
      }
      await recoverRequests.fail(emailKey(data.email), clientIp(req));
      // Pendentes/não aprovados (inativos) recebem a mensagem do estado em vez de "e-mail inexistente"
      const user = await query(
        "SELECT * FROM user WHERE email = ? AND (is_deleted = 0 OR status != 'approved') ORDER BY is_deleted ASC, id DESC",
        [asText(data.email)],
      );
      if (user.length > 0) {
        if (user[0].status !== "approved") {
          await commit();
          conn.release();
          res.send({
            status: false,
            message:
              user[0].status === "pending"
                ? "This account is waiting for approval, contact your representative for more information"
                : "This account is not approved, contact your representative for more information",
          });
        } else {
          let code = "";
          let characters = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
          let charactersLength = characters.length;
          for (var i = 0; i < 6; i++) {
            code += characters.charAt(crypto.randomInt(charactersLength));
          }
          const codeEncrypt = await bcrypt.hash(code, saltRounds);
          await query("UPDATE user SET recover_code = ?, recover_code_expires = NOW() + INTERVAL ? MINUTE WHERE id = ?", [codeEncrypt, RECOVER_CODE_MINUTES, user[0].id]);
          const emailResult = await email.recover({ ...user[0], id_lang: await emailLanguage(user[0], data.lang), code: code, minutes: RECOVER_CODE_MINUTES, url: `${appUrl()}/recover` });
          await commit();
          conn.release();
          // Se este foi o último pedido permitido, o front já mostra quando pode pedir outro
          res.send({ status: true, retry_after: await recoverRequests.blocked(emailKey(data.email), clientIp(req)) });
        }
      } else {
        // E-mail sem conta: a mesma resposta de quem recebeu o código (nada é enviado). Quem testa e-mails não descobre quais têm conta; o
        // pedido já contou para o limite acima.
        await commit();
        conn.release();
        res.send({ status: true, retry_after: await recoverRequests.blocked(emailKey(data.email), clientIp(req)) });
      }
    } catch (err) {
      await rollback();
      conn.release();
            console.error(err);
      throw err;
    }
  });
});

// Confere o código de recuperação enviado por e-mail, com limite de tentativas: à 5.ª falha o código é anulado e é preciso pedir outro
async function checkRecoverCode(email, code, ip) {
  const query = util.promisify(db.query).bind(db);
  const key = emailKey(email);
  const wait = await codeThrottle.blocked(key, ip);
  if (wait) return { ok: false, message: TOO_MANY_CODES, retry_after: wait };
  const user = await query("SELECT *, recover_code_expires < NOW() AS code_expired FROM user WHERE email = ? AND is_deleted = 0", [asText(email)]);
  // Conta inexistente, ou sem código pedido: a mesma resposta e a mesma contagem de um código errado (não revela quais e-mails têm conta)
  if (user.length === 0 || !user[0].recover_code) {
    if ((await codeThrottle.fail(key, ip)) >= 5) return { ok: false, message: TOO_MANY_CODES, retry_after: await codeThrottle.blocked(key, ip) };
    return { ok: false, message: "The recover code is not correct, try again." };
  }
  // Como no 2FA: código fora da validade não conta como tentativa errada, é preciso pedir outro (sem data = código de acesso, não expira)
  if (user[0].recover_code_expires && user[0].code_expired)
    return { ok: false, expired: true, message: "The recover code has expired, request a new one." };
  if (typeof code === "string" && code !== "" && (await bcrypt.compare(code, user[0].recover_code))) return { ok: true, user: user[0] };
  if (await codeThrottle.fail(key, ip) >= 5) {
    await query("UPDATE user SET recover_code = NULL, recover_code_expires = NULL WHERE id = ?", [user[0].id]);
    return { ok: false, message: TOO_MANY_CODES, retry_after: await codeThrottle.blocked(key, ip) };
  }
  return { ok: false, message: "The recover code is not correct, try again." };
}

router.post("/verifyRecoverCode", async (req, res, next) => {
  try {
    const data = req.body.data || {};
    const result = await checkRecoverCode(data.email, data.code, clientIp(req));
    if (result.ok) res.send({ user: true, message: "The recover code is correct, now you will need to choose your new password!" });
    else res.status(result.retry_after ? 429 : 200).send({ user: false, message: result.message, expired: result.expired, limit: result.retry_after ? "code" : undefined, retry_after: result.retry_after });
  } catch (err) {
    throw err;
  }
});

// Nova password: exige o código de recuperação (o mesmo que foi verificado no passo anterior) e só o aceita uma vez
router.post("/password", async (req, res, next) => {
  try {
    const data = req.body.data || {};
    if (!isStrongPassword(data.password)) return res.status(400).send({ status: false, message: PASSWORD_MESSAGE });
    const query = util.promisify(db.query).bind(db);
    const result = await checkRecoverCode(data.email, data.code, clientIp(req));
    if (!result.ok) return res.status(result.retry_after ? 429 : 200).send({ status: false, message: result.message, expired: result.expired, limit: result.retry_after ? "code" : undefined, retry_after: result.retry_after });
    const hash = await bcrypt.hash(data.password, saltRounds);
    await query("UPDATE user SET recover_code = NULL, recover_code_expires = NULL, password = ? WHERE id = ?", [hash, result.user.id]);
    await codeThrottle.reset(emailKey(data.email));
    await loginThrottle.reset(emailKey(data.email));
    notifyUser("password_changed", { ...result.user, id_lang: await emailLanguage(result.user, data.lang) });
    res.send({ status: true, message: "Congrats! You have a new password, now you can login!" });
  } catch (err) {
    throw err;
  }
});

module.exports = router;
