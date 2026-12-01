const test = require("node:test");
const assert = require("node:assert");
const { createPool } = require("../src/pool");
const { createTestRedis } = require("./redis");

async function setup(t, options = {}) {
  const redis = await createTestRedis();
  t.after(() => redis.quit());
  const pool = createPool({ redis, instances: "http://oo-1|http://pub-1,http://oo-2|http://pub-2", ...options });
  return Object.assign(pool, { redis });
}

const PENDING_TTL_SECONDS = 60 * 5;

const load = async (pool) => Object.fromEntries((await pool.status()).map((inst) => [inst.url, inst.activeDocuments]));

test("aperturas simultáneas del mismo documento comparten instancia y key", async (t) => {
  const pool = await setup(t);
  const [a, b] = await Promise.all([pool.assign("t:doc", "key-a"), pool.assign("t:doc", "key-b")]);

  assert.strictEqual(a.instanceUrl, b.instanceUrl);
  assert.strictEqual(a.documentKey, b.documentKey);
  assert.deepStrictEqual([a.joined, b.joined].sort(), [false, true]);
  assert.deepStrictEqual(await load(pool), { "http://oo-1": 1, "http://oo-2": 0 });
});

test("reparte documentos por carga y libera la carga al cerrar", async (t) => {
  const pool = await setup(t);
  const a = await pool.assign("t:a", "ka");
  const b = await pool.assign("t:b", "kb");
  assert.notStrictEqual(a.instanceUrl, b.instanceUrl);
  assert.strictEqual(b.publicUrl, b.instanceUrl.replace("oo", "pub"));

  const joined = await pool.assign("t:a", "otra");
  assert.deepStrictEqual([joined.instanceUrl, joined.documentKey, joined.joined], [a.instanceUrl, "ka", true]);
  assert.deepStrictEqual(await pool.lookup("t:a"), { instanceUrl: a.instanceUrl, documentKey: "ka", assignedAt: (await pool.lookup("t:a")).assignedAt, pending: true });

  await pool.release("t:a");
  assert.strictEqual(await pool.lookup("t:a"), null);
  assert.deepStrictEqual(await load(pool), { [a.instanceUrl]: 0, [b.instanceUrl]: 1 });
});

test("una asignación sin editor conectado vence en su plazo corto y deja de contar como carga", async (t) => {
  const pool = await setup(t, { pendingTtlSeconds: 1 });
  await pool.assign("t:a", "ka");
  await new Promise((resolve) => setTimeout(resolve, 1100));

  assert.strictEqual(await pool.lookup("t:a"), null);
  assert.deepStrictEqual(await load(pool), { "http://oo-1": 0, "http://oo-2": 0 });
  assert.strictEqual((await pool.assign("t:b", "kb")).instanceUrl, "http://oo-1");
});

test("reabrir una asignación pendiente no la extiende al plazo completo; confirmarla sí", async (t) => {
  const pool = await setup(t);
  const ttl = () => pool.redis.ttl("doc:t:a");
  const loadExpiresIn = async () => (Number(await pool.redis.zscore("load:http://oo-1", "t:a")) - Date.now()) / 1000;

  await pool.assign("t:a", "ka");
  await pool.assign("t:a", "otra");
  assert.ok((await ttl()) <= PENDING_TTL_SECONDS);
  assert.ok((await loadExpiresIn()) <= PENDING_TTL_SECONDS);

  await pool.confirm("t:a", "otra");
  assert.ok((await ttl()) <= PENDING_TTL_SECONDS, "una key que no es la activa no confirma");

  await pool.confirm("t:a", "ka");
  assert.strictEqual((await pool.lookup("t:a")).pending, undefined);
  assert.ok((await ttl()) > PENDING_TTL_SECONDS);
  assert.ok((await loadExpiresIn()) > PENDING_TTL_SECONDS);

  const joined = await pool.assign("t:a", "otra");
  assert.deepStrictEqual([joined.documentKey, joined.joined], ["ka", true]);
  assert.ok((await ttl()) > PENDING_TTL_SECONDS);
});

test("confirmar un documento sin asignación no lo asigna", async (t) => {
  const pool = await setup(t);
  await pool.confirm("t:a", "ka");
  assert.strictEqual(await pool.lookup("t:a"), null);
});
