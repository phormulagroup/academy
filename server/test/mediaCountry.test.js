require("./helpers/env");
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { installFakeDb } = require("./helpers/fakeDb");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "media-country-"));
fs.writeFileSync(path.join(dir, "angola.pdf"), "%PDF-");
fs.writeFileSync(path.join(dir, "livre.pdf"), "%PDF-");
let country = "Portugal";
installFakeDb((sql) => {
  if (/FROM user WHERE id/.test(sql)) return [{ id: 7, id_role: 2, country, is_deleted: 0, password: "h" }];
  if (/FROM document WHERE/.test(sql)) return [{ file: "angola.pdf", country: JSON.stringify(["Angola"]) }];
  return [];
});
const express = require("express");
const { mediaAccess } = require("../utils/mediaAccess");
const { createToken } = require("../utils/token");
const { COOKIE_NAME } = require("../utils/session");
const { clear } = require("../utils/authCache");
const app = express();
app.use("/media", mediaAccess, express.static(dir));
let server, base;
test.before(async () => { server = http.createServer(app); await new Promise((r) => server.listen(0, "127.0.0.1", r)); base = `http://127.0.0.1:${server.address().port}`; });
test.after(() => server.close());

test("/media: documento de outro país é recusado (403), do próprio país e ficheiros livres abrem", async () => {
  const token = await createToken({ id: 7, name: "Ana", email: "a@example.com", id_role: 2, password: "h" });
  const get = async (p) => (await fetch(base + p, { headers: { cookie: `${COOKIE_NAME}=${token}` } })).status;
  assert.equal(await get("/media/angola.pdf"), 403);
  assert.equal(await get("/media/livre.pdf"), 200);
  country = "Angola";
  clear();
  assert.equal(await get("/media/angola.pdf"), 200);
});
