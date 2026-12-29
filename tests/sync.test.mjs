// Saving, tabs and sync, in a real browser. The API is the actual function from aws/template.yaml
// on a simulated DynamoDB; the sign-in page is a stand-in that checks PKCE. Nothing touches AWS.
//
//   npm install --no-save playwright @aws-sdk/client-dynamodb @aws-sdk/lib-dynamodb
//   pip install 'moto[server]' && moto_server -p 5555 &
//   node --test tests/*.mjs
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

const require = createRequire(process.env.TEST_MODULES ?? import.meta.url);
const { chromium } = createRequire(import.meta.url)("playwright");
const { DynamoDBClient, CreateTableCommand } = require("@aws-sdk/client-dynamodb");

Object.assign(process.env, {
  AWS_ENDPOINT_URL: process.env.AWS_ENDPOINT_URL ?? "http://127.0.0.1:5555", AWS_REGION: "eu-north-1",
  AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test", TABLE: "notes-" + randomUUID(),
});
const template = readFileSync(new URL("../aws/template.yaml", import.meta.url), "utf8");
const code = template.match(/ZipFile: \|\n((?: {10}.*\n|\n)+)/)[1].replace(/^ {10}/gm, "");
const lambda = { exports: {} };
new Function("require", "exports", code)(require, lambda.exports);

let browser, server, origin;
const tokens = new Map(), codes = new Map(); // token -> user, code -> { user, challenge }
let dropNextAnswer = false, expireTokens = false;

before(async () => {
  await new DynamoDBClient({}).send(new CreateTableCommand({
    TableName: process.env.TABLE, BillingMode: "PAY_PER_REQUEST",
    AttributeDefinitions: [{ AttributeName: "user", AttributeType: "S" }, { AttributeName: "id", AttributeType: "S" }],
    KeySchema: [{ AttributeName: "user", KeyType: "HASH" }, { AttributeName: "id", KeyType: "RANGE" }],
  }));
  server = createServer(async (req, res) => {
    const url = new URL(req.url, origin);
    let body = "";
    for await (const chunk of req) body += chunk;
    const send = (status, value) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    if (url.pathname === "/app/") {
      const html = readFileSync(new URL("../index.html", import.meta.url), "utf8").replace(/^const AWS = {[^}]*};/m,
        `const AWS = ${JSON.stringify({ api: origin, auth: origin, client: "client", app: origin + "/app/" })};`);
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(html);
    }
    if (url.pathname === "/oauth2/authorize") {
      const q = url.searchParams, code = randomUUID();
      codes.set(code, { user: req.headers.cookie.match(/user=([\w-]+)/)[1], challenge: q.get("code_challenge") });
      res.writeHead(302, { location: `${q.get("redirect_uri")}?code=${code}&state=${q.get("state")}` });
      return res.end();
    }
    if (url.pathname === "/oauth2/token") {
      const f = new URLSearchParams(body);
      let user;
      if (f.get("grant_type") === "refresh_token") user = f.get("refresh_token").replace("refresh-", "");
      else {
        const grant = codes.get(f.get("code"));
        if (createHash("sha256").update(f.get("code_verifier")).digest("base64url") !== grant?.challenge) return send(400, {});
        user = grant.user;
      }
      const token = `h.${Buffer.from(JSON.stringify({ sub: user, jti: randomUUID() })).toString("base64url")}.s`;
      tokens.set(token, user);
      return send(200, { access_token: token, expires_in: 3600, ...(f.has("code") && { refresh_token: "refresh-" + user }) });
    }
    if (url.pathname === "/logout") { res.writeHead(302, { location: url.searchParams.get("logout_uri") }); return res.end(); }
    if (url.pathname.startsWith("/notes")) {
      if (expireTokens) { tokens.clear(); expireTokens = false; }
      const sub = tokens.get(req.headers.authorization?.slice(7));
      if (!sub) return send(401, {});
      const id = url.pathname.split("/")[2];
      const answer = await lambda.exports.handler({
        routeKey: `${req.method} /notes${id ? "/{id}" : ""}`, body, isBase64Encoded: false,
        pathParameters: { id }, queryStringParameters: Object.fromEntries(url.searchParams),
        requestContext: { authorizer: { jwt: { claims: { sub } } } },
      });
      if (dropNextAnswer && req.method === "PUT") { dropNextAnswer = false; return req.socket.destroy(); }
      return send(answer.statusCode, JSON.parse(answer.body));
    }
    send(200, {});
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch();
});
after(async () => { await browser?.close(); server?.closeAllConnections(); server?.close(); });

/** A separate computer: its own storage. */
async function device(user) {
  const context = await browser.newContext();
  await context.addCookies([{ name: "user", value: user, url: origin }]);
  const page = await tab(context);
  return page;
}
async function tab(context) {
  const page = await context.newPage();
  page.on("pageerror", e => { throw e; });
  await page.goto(origin + "/app/");
  return page;
}
async function signIn(page) {
  await page.getByRole("button", { name: "Sign in to sync" }).click();
  await page.getByText("Synced").waitFor();
  assert.equal(new URL(page.url()).search, "");
}
async function add(page, text) {
  await page.getByRole("button", { name: "New note" }).click();
  await page.keyboard.type(text);
  await page.keyboard.press("Escape");
}
const texts = page => page.locator("textarea").evaluateAll(all => all.map(a => a.value).sort());
const stored = page => page.evaluate(() => JSON.parse(localStorage.getItem("clingnote.v1")));
const sync = async (...pages) => { for (const p of pages) await p.evaluate(() => sync()); };
const area = (page, text) => page.evaluateHandle(t => [...document.querySelectorAll("textarea")].find(a => a.value === t), text);
const write = async (page, text, more) => { await (await area(page, text)).focus(); await page.keyboard.press("End"); await page.keyboard.type(more); };
const remove = async (page, text) => (await area(page, text)).evaluate(a => a.closest(".note").querySelector('[data-do="remove"]').click());
/** Two computers that both have a note saying "one". */
async function pair() {
  const user = randomUUID(), a = await device(user), b = await device(user);
  await signIn(a); await add(a, "one"); await sync(a);
  await signIn(b);
  assert.deepEqual(await texts(b), ["one"]);
  return [a, b];
}

test("two tabs: typing in one keeps a note made in the other", async () => {
  const a = await device("x"), b = await tab(a.context());
  await add(a, "first");
  await write(a, "first", "!");
  await add(b, "second");
  await write(a, "first!", "?");
  for (const p of [a, b]) { await p.waitForTimeout(100); assert.deepEqual(await texts(p), ["first!?", "second"]); }
  assert.equal((await stored(a)).length, 2);
});

test("two tabs: moving in one while writing in the other keeps both; a deleted note stays deleted", async () => {
  const a = await device("x"), b = await tab(a.context());
  await add(a, "one"); await add(a, "two");
  await write(a, "one", "+");
  const before = (await stored(a)).find(n => n.text === "one+");
  await b.waitForTimeout(100);
  await (await area(b, "one+")).evaluate(t => t.closest(".note").focus());
  await b.keyboard.press("ArrowDown");
  await remove(b, "two");
  await write(a, "one+", "+");
  const now = await stored(a);
  assert.deepEqual(now.map(n => n.text), ["one++"]);
  assert.equal(now[0].y, before.y + 12);
  await a.reload();
  assert.deepEqual(await texts(a), ["one++"]);
});

test("notes saved by the earlier version still load, links included", async () => {
  const a = await device("x");
  await a.evaluate(() => localStorage.setItem("clingnote.v1", JSON.stringify([
    { id: "p", text: "parent", color: "#ffd95a", x: 300, y: 50, parent: null },
    { id: "c", text: "child", color: "#9bdcb4", x: 1, y: 1, parent: "p" }])));
  await a.reload();
  assert.deepEqual(await texts(a), ["child", "parent"]);
  assert.equal(await a.locator(".note.child").count(), 1);
});

test("notes, edits and deletions reach the other computer", async () => {
  const [a, b] = await pair();
  await add(b, "two"); await write(b, "one", " more"); await sync(b, a);
  assert.deepEqual(await texts(a), ["one more", "two"]);
  await remove(a, "two"); await sync(a, b);
  assert.deepEqual(await texts(b), ["one more"]);
  await a.getByRole("button", { name: "Undo" }).click(); await sync(a, b);
  assert.deepEqual(await texts(b), ["one more", "two"]);
});

test("the same note written on both computers keeps both texts", async () => {
  const [a, b] = await pair();
  await write(a, "one", " A"); await write(b, "one", " B");
  await sync(a, b, a);
  for (const p of [a, b]) assert.deepEqual(await texts(p), ["one A", "one B"]);
});

test("a note deleted on one computer but written on the other survives", async () => {
  const [a, b] = await pair();
  await remove(a, "one"); await write(b, "one", " B");
  await sync(a, b, a);
  for (const p of [a, b]) assert.deepEqual(await texts(p), ["one B"]);
});

test("changes made offline are sent later", async () => {
  const [a, b] = await pair();
  await a.context().setOffline(true);
  await write(a, "one", " offline"); await add(a, "new"); await sync(a);
  await a.getByText("Offline").waitFor();
  await a.context().setOffline(false); // it notices by itself
  await a.getByText("Synced").waitFor(); await sync(b);
  assert.deepEqual(await texts(b), ["new", "one offline"]);
});

test("a lost answer does not make a copy", async () => {
  const [a, b] = await pair();
  await write(a, "one", " x"); dropNextAnswer = true; await sync(a);
  await write(a, "one x", "y"); await sync(a, b);
  for (const p of [a, b]) assert.deepEqual(await texts(p), ["one xy"]);
});

test("an expired token is renewed; cleared storage is not taken for deletions", async () => {
  const [a, b] = await pair();
  expireTokens = true; await add(a, "two"); await sync(a);
  await a.getByText("Synced").waitFor();
  await a.evaluate(() => localStorage.removeItem("clingnote.v1")); await a.reload(); await sync(a, b);
  for (const p of [a, b]) assert.deepEqual(await texts(p), ["one", "two"]);
});

test("signing out keeps the notes here; another user does not see them", async () => {
  const [a] = await pair();
  await a.getByRole("button", { name: "Sign out" }).click();
  await a.getByRole("button", { name: "Sign in to sync" }).waitFor();
  assert.deepEqual(await texts(a), ["one"]);
  const other = await device(randomUUID());
  await signIn(other);
  assert.deepEqual(await texts(other), []);
});

test("the API refuses stale and malformed notes", async () => {
  const put = (note, base = null) => lambda.exports.handler({
    routeKey: "PUT /notes/{id}", pathParameters: { id: "n" }, body: JSON.stringify({ base, note }),
    requestContext: { authorizer: { jwt: { claims: { sub: "api" } } } },
  }).then(r => r.statusCode);
  const note = { rev: "1", text: "", color: "#fff", x: 0, y: 0.1234567890123, parent: null };
  assert.equal(await put(note), 200);
  assert.equal(await put({ ...note, rev: "2" }), 409);
  assert.equal(await put({ ...note, rev: "2" }, "1"), 200);
  assert.equal(await put({ ...note, x: "0" }, "2"), 400);
  assert.equal(await put({ ...note, text: "å".repeat(200000) }, "2"), 413);
});
