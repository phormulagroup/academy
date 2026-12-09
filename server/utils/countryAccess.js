const path = require("path");
const util = require("util");
const db = require("./database");
const { cached } = require("./authCache");
const { ADMIN_ROLE_ID, hasPermission } = require("./permissions");
const { countryLimit } = require("./courseAccess");

const query = util.promisify(db.query).bind(db);

// ---- Restrição por país de documentos, downloads e materiais dos cursos ----
// A lista de países vem da BD (JSON ou texto); vazia ou ausente = sem restrição. O Admin vê sempre tudo.
function parseCountries(value) {
  let list = value;
  if (typeof list === "string") {
    try {
      list = JSON.parse(list);
    } catch {
      return null;
    }
  }
  return Array.isArray(list) && list.length > 0 ? list : null;
}

function allowedByCountry(countries, user) {
  if (Number(user?.id_role) === ADMIN_ROLE_ID) return true;
  const list = parseCountries(countries);
  return !list || list.includes(user?.country);
}

// Quem gere a secção (permissão de leitura) vê tudo no backoffice; os restantes só o do seu país
async function canSeeAll(user, resource) {
  return hasPermission(user, resource, "read");
}

async function filterRows(rows, user, resource) {
  if (await canSeeAll(user, resource)) return rows;
  return rows.filter((row) => allowedByCountry(row.country, user));
}

// Materiais de um curso que o utilizador pode ver (mesma regra do ecrã do curso: país do material e, se o curso tem limite de países, só os
// materiais desses países ou sem restrição)
function visibleMaterials(course, user) {
  let materials;
  try {
    materials = typeof course.material === "string" ? JSON.parse(course.material || "[]") : course.material || [];
  } catch {
    return [];
  }
  if (!Array.isArray(materials)) return [];
  if (Number(user?.id_role) === ADMIN_ROLE_ID) return materials;
  const courseCountries = countryLimit(course) || [];
  return materials.filter((m) => {
    const countries = parseCountries(m.country);
    if (!allowedByCountry(countries, user)) return false;
    return courseCountries.length === 0 || !countries || countries.some((c) => courseCountries.includes(c));
  });
}

// ---- Ficheiros (/media e /document/readFile) ----
// Cada ficheiro ligado a um documento, download ou material fica com as regras de quem o usa; pode abrir-se se alguma das regras o permitir.
// Um ficheiro que nenhum deles usa (logótipos, anexos...) continua aberto a quem tem sessão. Lista em cache de 30 s.
let rulesCache = { at: 0, map: new Map() };
const addRule = (map, file, rule) => {
  if (!file || typeof file !== "string") return;
  const name = path.basename(file);
  // O PowerPoint de um download é servido também em PDF (mesmo nome, extensão .pdf)
  for (const key of new Set([name, name.replace(/\.[^.]+$/, ".pdf")])) {
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(rule);
  }
};

async function loadRules() {
  if (Date.now() - rulesCache.at < 30 * 1000) return rulesCache.map;
  const map = new Map();
  try {
    for (const d of await query("SELECT file, country FROM document WHERE is_deleted = 0")) addRule(map, d.file, { countries: d.country });
    for (const i of await query("SELECT download_item.file, download.country FROM download_item JOIN download ON download.id = download_item.id_download WHERE download_item.is_deleted = 0 AND download.is_deleted = 0")) addRule(map, i.file, { countries: i.country });
    for (const c of await query("SELECT id, settings, material FROM course WHERE is_deleted = 0 AND material IS NOT NULL")) {
      let materials = [];
      try {
        materials = JSON.parse(c.material || "[]");
      } catch {
        continue;
      }
      if (!Array.isArray(materials)) continue;
      const course = countryLimit(c);
      for (const m of materials) addRule(map, m.file, { countries: m.country, course });
    }
  } catch (err) {
    // Sem as tabelas (ambiente por migrar): sem regras, como antes
    if (err.code !== "ER_NO_SUCH_TABLE") console.error("[countryAccess]", err.message);
  }
  rulesCache = { at: Date.now(), map };
  return map;
}

function clearRules() {
  rulesCache = { at: 0, map: new Map() };
}

async function canOpenFile(user, fileName) {
  if (Number(user?.id_role) === ADMIN_ROLE_ID) return true;
  const rules = (await loadRules()).get(path.basename(String(fileName || "")));
  if (!rules) return true;
  if (rules.some((r) => allowedByCountry(r.countries, user) && allowedByCountry(r.course, user))) return true;
  // Quem gere documentos, downloads ou cursos (backoffice) abre qualquer ficheiro
  for (const resource of ["document", "download", "course"]) if (await hasPermission(user, resource, "read")) return true;
  return false;
}

// Quem faz o pedido, com o país da conta (a mesma consulta e cache do middleware de sessão)
async function authUser(id) {
  return cached("user", id, async () => (await query("SELECT id, id_role, id_lang, country, is_deleted, password FROM user WHERE id = ?", [id]))[0] ?? null);
}

module.exports = { parseCountries, allowedByCountry, canSeeAll, filterRows, visibleMaterials, canOpenFile, clearRules, authUser };
