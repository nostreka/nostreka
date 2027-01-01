// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "../build/seszat/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { InMemoryTransport } from "../build/seszat/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js";
import { createServer, settings } from "../build/seszat/tet/integration-mail.mjs";

const LIMIT = 25 * 1024 * 1024;
const content = Buffer.from([0, 255, 61, 13, 10, 200, 32, 65]);

async function connect(t, config, ctx, libs, save = true) {
  const saved = [];
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer(config, {
    state: new Map(), now: Date.now, secret: () => "fixture", ...ctx,
    ...(save && { async saveMailAttachment(file) { saved.push(file); return { saved: file.name }; } }),
  }, libs).connect(b);
  await client.connect(a);
  t.after(() => client.close());
  return { client, saved, run: args => client.callTool({ name: "save_mail_attachment", arguments: args }) };
}

// body replaces the download response. size replaces the declared size.
async function jmapFixture(t, { body = () => new Response(content), size = content.length, save,
  downloadUrl = "https://mx.example/download/{accountId}/{blobId}/{name}?accept={type}" } = {}) {
  const downloads = [];
  const config = settings({ protocol: "jmap", sessionUrl: "https://mx.example/jmap/session", tokenEnv: "TEST_TOKEN" });
  const fixture = await connect(t, config, {
    async fetch(url, init) {
      assert.equal(init.redirect, "manual");
      if (url === config.sessionUrl) return Response.json({ apiUrl: "/jmap", downloadUrl,
        primaryAccounts: { "urn:ietf:params:jmap:mail": "account" } });
      if (init.method === "GET") {
        downloads.push(url);
        assert.equal(init.maxBytes, size);
        return body();
      }
      const [[method, args, tag]] = JSON.parse(init.body).methodCalls;
      assert.equal(method, "Email/get");
      const list = args.ids.filter(id => id === "mail").map(id => ({ id, attachments: [
        { blobId: "other", name: "other.txt", type: "text/plain", size: 5 },
        { blobId: "blob", name: "../memo.bin", type: "application/x-memo", size },
        { blobId: "unnamed", name: null, type: "application/x-memo", size },
      ] }));
      return Response.json({ methodResponses: [[method, { accountId: "account", list }, tag]] });
    },
  }, undefined, save);
  return { ...fixture, downloads, args: { id: "mail", blobId: "blob", name: "../memo.bin", projectId: "project" } };
}

// raw is what the server sends for part 2. size replaces its declared size.
async function imapFixture(t, { raw = Buffer.from(content.toString("base64") + "\r\n"), size = raw.length,
  encoding = "base64", fail, save } = {}) {
  const downloads = [];
  const config = settings({ protocol: "imap", imapHost: "imap.example", smtpHost: "smtp.example",
    username: "me@example.org", passwordEnv: "TEST_PASSWORD" });
  class ImapFlow {
    on() {}
    async connect() {}
    async logout() {}
    close() {}
    async getMailboxLock(path) {
      this.mailbox = { path, uidValidity: 7n };
      return { release() {} };
    }
    async search({ uid }) { return uid === "1" ? [1] : []; }
    async fetchOne(uid, query, options) {
      assert.equal(uid, "1");
      assert.equal(options.uid, true);
      if (query.bodyStructure) {
        const file = { type: "application/x-memo", disposition: "attachment", encoding, size };
        return { uid: 1, bodyStructure: { type: "multipart/mixed", childNodes: [
          { part: "1", type: "text/plain", encoding: "7bit", size: 5 },
          { ...file, part: "2", dispositionParameters: { filename: "../memo.bin" } },
          { ...file, part: "3" },
        ] } };
      }
      const [{ key, start, maxLength }] = query.bodyParts;
      assert.equal(query.bodyParts.length, 1);
      assert.equal(start, 0);
      downloads.push(key);
      if (fail) throw new Error("Connection closed");
      return { uid: 1, bodyParts: new Map([[key, raw.subarray(0, maxLength)]]) };
    }
  }
  const fixture = await connect(t, config, {}, { ImapFlow }, save);
  return { ...fixture, downloads, args: { id: "7:1:INBOX", blobId: "7:1:INBOX/2", name: "../memo.bin", projectId: "project" } };
}

const protocols = { JMAP: jmapFixture, IMAP: imapFixture };

async function refuses({ run, saved, args }, message, changes) {
  const result = await run({ ...args, ...changes });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, message);
  assert.deepEqual(saved, []);
}

for (const [protocol, fixture] of Object.entries(protocols)) {
  // Catch the tool running without confirmation or appearing where the home cannot save files.
  test(`${protocol} offers saving only when the home supports it, always with confirmation`, async t => {
    const find = async ({ client }) => (await client.listTools()).tools.find(tool => tool.name === "save_mail_attachment");
    assert.equal(await find(await fixture(t, { save: false })), undefined);
    const tool = await find(await fixture(t));
    assert.equal(tool._meta["nostreka/class"], "confirm");
    assert.deepEqual(tool.inputSchema.required.toSorted(), ["blobId", "id", "name", "projectId"]);
  });

  test(`${protocol} saves exactly the chosen attachment`, async t => {
    const { run, saved, args, downloads } = await fixture(t);
    const result = await run(args);
    assert.ok(!result.isError, result.content[0].text);
    assert.deepEqual(result.structuredContent, { saved: "../memo.bin" });
    const { projectId, ...source } = args;
    assert.ok(Buffer.isBuffer(saved[0].bytes));
    assert.deepEqual(saved, [{ ...source, type: "application/x-memo", bytes: content }]);
    assert.equal(downloads.length, 1);
    const unnamed = args.blobId.replace(/blob$/, "unnamed").replace(/2$/, "3");
    assert.ok(!(await run({ ...args, blobId: unnamed, name: "attachment" })).isError);
    assert.equal(saved[1].blobId, unnamed);
  });

  // Catch an approval for one file saving another one.
  test(`${protocol} downloads nothing when the part, name or message does not match`, async t => {
    const mail = await fixture(t);
    await refuses(mail, /not found/, { blobId: "7:1:INBOX/9" });
    await refuses(mail, /not found/, { blobId: "7:1:INBOX/1", name: "attachment" });
    await refuses(mail, /not found/, { name: "other.txt" });
    await refuses(mail, /not found/, { id: "7:2:INBOX" });
    assert.deepEqual(mail.downloads, []);
  });

  test(`${protocol} does not download an attachment declared too large`, async t => {
    const mail = await fixture(t, { size: LIMIT * 2 });
    await refuses(mail, /too large/);
    assert.deepEqual(mail.downloads, []);
  });

  test(`${protocol} does not save a download shorter than declared`, async t => {
    await refuses(await fixture(t, { size: 100 }), /incomplete/);
  });
}

test("JMAP does not save an interrupted, longer, partial or redirected download", async t => {
  const interrupted = () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(content); },
    pull(controller) { controller.error(new Error("Connection closed")); },
  }));
  await refuses(await jmapFixture(t, { body: interrupted }), /incomplete/);
  await refuses(await jmapFixture(t, { body: () => new Response(Buffer.concat([content, content])) }), /too large/);
  await refuses(await jmapFixture(t, { body: () => new Response(content, { status: 206 }) }), /Could not download/);
  const redirected = await jmapFixture(t, { body: () => new Response(null, { status: 302, headers: { location: "/file" } }) });
  await refuses(redirected, /Could not download/);
  assert.equal(redirected.downloads.length, 1);
});

// Catch the access token leaving for another server and the sender's file name steering the request.
test("JMAP downloads only from its own origin, without the sender's file name in the address", async t => {
  const external = await jmapFixture(t, { downloadUrl: "https://files.example/{accountId}/{blobId}/{name}" });
  await refuses(external, /origin/);
  assert.deepEqual(external.downloads, []);
  const own = await jmapFixture(t);
  await own.run(own.args);
  assert.deepEqual(own.downloads, ["https://mx.example/download/account/blob/attachment?accept=application%2Foctet-stream"]);
});

test("IMAP does not save an interrupted, oversize or unreadable download", async t => {
  await refuses(await imapFixture(t, { fail: true }), /interrupted/);
  await refuses(await imapFixture(t, { encoding: "7bit", raw: Buffer.alloc(LIMIT + 1), size: 1 }), /too large/);
  await refuses(await imapFixture(t, { raw: Buffer.from(Buffer.alloc(LIMIT + 1).toString("base64")) }), /too large/);
  await refuses(await imapFixture(t, { encoding: "x-uuencode" }), /Unsupported/);
});

test("IMAP decodes quoted-printable and plain attachments", async t => {
  for (const [encoding, raw] of [["binary", content], ["quoted-printable", Buffer.from("=00=FF=3D=0D= \r\n=0a=C8=\r\n A")]]) {
    const { run, saved, args } = await imapFixture(t, { encoding, raw });
    assert.ok(!(await run(args)).isError);
    assert.deepEqual(saved[0].bytes, content);
  }
});
