require("./helpers/env");
const test = require("node:test");
const assert = require("node:assert/strict");
const { installFakeDb } = require("./helpers/fakeDb");

// Ficheiros: um documento só de Angola, um download só de Portugal e um material de um curso limitado a Angola e Moçambique
installFakeDb((sql) => {
  if (/FROM document WHERE/.test(sql)) return [{ file: "angola.pdf", country: JSON.stringify(["Angola"]) }, { file: "livre.pdf", country: null }];
  if (/FROM download_item/.test(sql)) return [{ file: "pt.pptx", country: JSON.stringify(["Portugal"]) }];
  if (/FROM course WHERE/.test(sql)) return [{ id: 1, settings: JSON.stringify({ country_limit: true, country: ["Angola", "Mozambique"] }), material: JSON.stringify([{ file: "rcm-ao.pdf", country: ["Angola"] }, { file: "rcm-comum.pdf" }]) }];
  return [];
});
const { allowedByCountry, filterRows, visibleMaterials, canOpenFile, clearRules } = require("../utils/countryAccess");

const aluno = (country) => ({ id: 7, id_role: 2, country });
const admin = { id: 1, id_role: 1, country: null };

test("allowedByCountry: sem lista todos, com lista só esses, Admin sempre", () => {
  assert.equal(allowedByCountry(null, aluno("Angola")), true);
  assert.equal(allowedByCountry("[]", aluno("Angola")), true);
  assert.equal(allowedByCountry('["Angola"]', aluno("Angola")), true);
  assert.equal(allowedByCountry('["Angola"]', aluno("Portugal")), false);
  assert.equal(allowedByCountry('["Angola"]', aluno(null)), false);
  assert.equal(allowedByCountry('["Angola"]', admin), true);
});

test("filterRows: o aluno só recebe as linhas do seu país", async () => {
  const rows = [{ id: 1, country: '["Angola"]' }, { id: 2, country: null }, { id: 3, country: '["Mozambique"]' }];
  assert.deepEqual((await filterRows(rows, aluno("Angola"), "document")).map((r) => r.id), [1, 2]);
  assert.equal((await filterRows(rows, admin, "document")).length, 3);
});

test("visibleMaterials: país do material e limite de países do curso", () => {
  const course = { settings: { country_limit: true, country: ["Angola", "Mozambique"] }, material: JSON.stringify([{ file: "a.pdf", country: ["Angola"] }, { file: "m.pdf", country: ["Mozambique"] }, { file: "x.pdf", country: ["Portugal"] }, { file: "all.pdf" }]) };
  assert.deepEqual(visibleMaterials(course, aluno("Angola")).map((m) => m.file), ["a.pdf", "all.pdf"]);
  assert.equal(visibleMaterials(course, admin).length, 4);
});

test("canOpenFile: ficheiros de outro país recusados, os livres e desconhecidos abrem", async () => {
  clearRules();
  assert.equal(await canOpenFile(aluno("Angola"), "angola.pdf"), true);
  assert.equal(await canOpenFile(aluno("Portugal"), "angola.pdf"), false);
  assert.equal(await canOpenFile(aluno("Portugal"), "livre.pdf"), true);
  assert.equal(await canOpenFile(aluno("Portugal"), "outro.pdf"), true);
  assert.equal(await canOpenFile(aluno("Portugal"), "pt.pdf"), true); // a versão PDF do PowerPoint segue o download
  assert.equal(await canOpenFile(aluno("Angola"), "pt.pptx"), false);
  assert.equal(await canOpenFile(aluno("Portugal"), "rcm-ao.pdf"), false);
  assert.equal(await canOpenFile(aluno("Mozambique"), "rcm-comum.pdf"), true);
  assert.equal(await canOpenFile(aluno("Portugal"), "rcm-comum.pdf"), false); // curso limitado a Angola e Moçambique
  assert.equal(await canOpenFile(admin, "angola.pdf"), true);
});
