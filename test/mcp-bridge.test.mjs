import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMcpClient, McpHttpError } from "../src/mcp-client.mjs";
import { createMcpBridgeAdapter } from "../src/mcp-adapter.mjs";
import { createLinkStore } from "../src/link-store.mjs";
import { handleLinkCommand, parseLinkArgs } from "../src/link-command.mjs";
import { createBot } from "../src/bot.mjs";

const BOT = { id: "900000000000000001", username: "t3helper" };
const ALICE = { id: "111", username: "alice", bot: false };
const BOB = { id: "222", username: "bob", bot: false };
const TOKEN_A = "token-alice-aaaaaaaaaaaaaaaaaaaaaaaa";
const TOKEN_B = "token-bob-bbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const TOOL_NAMES = ["t3_thread_launch", "t3_thread_send", "t3_thread_wait", "t3_thread_read", "t3_thread_list"];

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

/** Servidor MCP falso com estado por token; imita o T3 real para launch/send/wait/read. */
function createFakeT3Mcp(validTokens = new Set([TOKEN_A, TOKEN_B])) {
  const calls = [];
  const threads = new Map();
  let seq = 0;
  const fetchImpl = async (_url, init) => {
    const token = String(init.headers.Authorization ?? "").replace(/^Bearer /, "");
    if (!validTokens.has(token)) {
      return json({ error: "invalid_mcp_credential", message: "rejected" }, 401);
    }
    const body = JSON.parse(init.body);
    if (body.method === "initialize") {
      return json(
        {
          jsonrpc: "2.0",
          id: body.id,
          result: {
            protocolVersion: "2025-06-18",
            serverInfo: { name: "T3 Code", version: "fake" },
            capabilities: { tools: { listChanged: true } },
          },
        },
        200,
        { "mcp-session-id": `sess-${++seq}` },
      );
    }
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (!init.headers["MCP-Session-Id"]) {
      return json({ jsonrpc: "2.0", id: body.id, error: { code: -32600, message: "MCP-Session-Id header is required" } });
    }
    if (body.method === "tools/list") {
      return json({ jsonrpc: "2.0", id: body.id, result: { tools: TOOL_NAMES.map((name) => ({ name })) } });
    }
    if (body.method !== "tools/call") {
      return json({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "method not found" } });
    }
    const { name, arguments: args } = body.params;
    calls.push({ token, name, args });
    const ok = (payload) => json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify(payload) }] } });
    const fail = (payload) => json({ jsonrpc: "2.0", id: body.id, result: { isError: true, content: [{ type: "text", text: JSON.stringify(payload) }] } });

    if (name === "t3_thread_launch") {
      const threadId = `thread-${token.slice(-8)}-${threads.size + 1}`;
      const runId = `run-${threadId}-1`;
      const run = { runId, reply: `reply:${args.message}`, userText: args.message };
      threads.set(threadId, { token, runs: [run] });
      return ok({ threadId, link: `t3-thread://${threadId}`, projectId: args.projectId, runId, status: "preparing" });
    }
    const thread = threads.get(args.threadId);
    if (!thread) return fail({ code: "thread_not_found", message: `no thread ${args.threadId}` });
    if (thread.token !== token) return fail({ code: "thread_forbidden", message: "outro token" });
    if (name === "t3_thread_send") {
      const runId = `run-${args.threadId}-${thread.runs.length + 1}`;
      thread.runs.push({ runId, reply: `reply:${args.message}`, userText: args.message });
      return ok({ threadId: args.threadId, runId, status: "running", delivery: "started" });
    }
    const run = thread.runs.find((candidate) => candidate.runId === args.runId) ?? thread.runs.at(-1);
    if (name === "t3_thread_wait") {
      return ok({ threadId: args.threadId, runId: run.runId, status: "completed", timedOut: false });
    }
    if (name === "t3_thread_read") {
      return ok({
        thread: { threadId: args.threadId },
        items: [
          { position: 0, type: "user_message", runId: run.runId, text: run.userText, status: "completed" },
          { position: 1, type: "assistant_message", runId: run.runId, text: run.reply, status: "completed" },
        ],
        nextPosition: 1,
        hasMore: false,
      });
    }
    return fail({ code: "unknown_tool", message: name });
  };
  return { fetchImpl, calls, threads };
}

test("link store: cifra o arquivo em disco e faz roundtrip com a mesma chave", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-store-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "links.json");
  const key = "chave-super-secreta-de-teste-123";
  const store = createLinkStore({ filePath: file, encryptionKey: key });
  store.set(ALICE.id, { mcpUrl: "https://env.example/mcp", token: TOKEN_A, label: "T3 Code" });
  const raw = readFileSync(file, "utf8");
  assert.ok(!raw.includes(TOKEN_A), "token nao pode aparecer em claro no arquivo");
  assert.ok(!raw.includes("env.example"));
  const reloaded = createLinkStore({ filePath: file, encryptionKey: key });
  assert.equal(reloaded.get(ALICE.id).token, TOKEN_A);
  assert.equal(reloaded.summary()[0].token, undefined);
  assert.throws(() => createLinkStore({ filePath: file, encryptionKey: "outra-chave-qualquer-000" }));
  assert.throws(() => createLinkStore({ filePath: file }), /encryptionKey/);
});

test("mcp client: initialize guarda sessao, tools/list funciona e 401 vira McpHttpError", async () => {
  const fake = createFakeT3Mcp();
  const client = createMcpClient({ url: "https://env.example/mcp", token: TOKEN_A, fetchImpl: fake.fetchImpl });
  const init = await client.initialize();
  assert.equal(init.serverInfo.name, "T3 Code");
  assert.ok(client.sessionId);
  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map((tool) => tool.name), TOOL_NAMES);
  const bad = createMcpClient({ url: "https://env.example/mcp", token: "token-invalido-xxxxxxxxxxxxxxxxxxxx", fetchImpl: fake.fetchImpl });
  await assert.rejects(() => bad.initialize(), (error) => error instanceof McpHttpError && error.status === 401);
});

test("adapter mcp: cada author.id usa o proprio token e o proprio ambiente; follow-up vai para a mesma thread", async () => {
  const fake = createFakeT3Mcp();
  const store = createLinkStore();
  const adapter = createMcpBridgeAdapter({
    store,
    fetchImpl: fake.fetchImpl,
    projectId: "proj-1",
    modelSelection: { instanceId: "opencode", model: "m" },
  });
  const aliceLink = await adapter.linkMember({ userId: ALICE.id, mcpUrl: "https://alice.env/mcp", token: TOKEN_A });
  assert.equal(aliceLink.toolsCount, TOOL_NAMES.length);
  await adapter.linkMember({ userId: BOB.id, mcpUrl: "https://bob.env/mcp", token: TOKEN_B });

  const aliceTurn = await adapter.startThread({ authorId: ALICE.id, prompt: "oi alice", title: "t" });
  assert.equal(aliceTurn.code, 0);
  assert.equal(aliceTurn.reply, "reply:oi alice");
  const bobTurn = await adapter.startThread({ authorId: BOB.id, prompt: "oi bob", title: "t" });
  assert.equal(bobTurn.reply, "reply:oi bob");
  assert.notEqual(aliceTurn.threadId, bobTurn.threadId);

  const followUp = await adapter.sendToThread({ authorId: ALICE.id, threadId: aliceTurn.threadId, prompt: "de novo" });
  assert.equal(followUp.threadId, aliceTurn.threadId);
  assert.equal(followUp.reply, "reply:de novo");

  const launchCalls = fake.calls.filter((call) => call.name === "t3_thread_launch");
  assert.equal(launchCalls[0].token, TOKEN_A);
  assert.equal(launchCalls[1].token, TOKEN_B);
  assert.equal(launchCalls[0].args.runtimeMode, "approval-required");
  assert.equal(launchCalls[0].args.projectId, "proj-1");
  const sendCall = fake.calls.find((call) => call.name === "t3_thread_send");
  assert.equal(sendCall.token, TOKEN_A);
});

test("adapter mcp: sem link -> not_linked; token revogado -> link_expired", async () => {
  const fake = createFakeT3Mcp();
  const store = createLinkStore();
  const adapter = createMcpBridgeAdapter({ store, fetchImpl: fake.fetchImpl, projectId: "p" });
  await assert.rejects(() => adapter.startThread({ authorId: "sem-link", prompt: "x" }), (error) => error.code === "not_linked");

  // link valido, depois o servidor passa a recusar o token (revogado)
  await adapter.linkMember({ userId: ALICE.id, mcpUrl: "https://a/mcp", token: TOKEN_A });
  const revoked = createFakeT3Mcp(new Set());
  const adapter2 = createMcpBridgeAdapter({ store, fetchImpl: revoked.fetchImpl, projectId: "p" });
  await assert.rejects(() => adapter2.startThread({ authorId: ALICE.id, prompt: "x" }), (error) => error.code === "link_expired");
});

test("link command: recusa canal publico, aceita DM e nunca ecoa o token", async () => {
  const fake = createFakeT3Mcp();
  const store = createLinkStore();
  const adapter = createMcpBridgeAdapter({ store, fetchImpl: fake.fetchImpl, projectId: "p" });
  assert.deepEqual(parseLinkArgs(`/link https://env.example/mcp ${TOKEN_A}`).ok, true);
  assert.equal(parseLinkArgs(`/link https://env.example/mcp ${TOKEN_A}`).mcpUrl, "https://env.example/mcp");
  assert.equal(parseLinkArgs("/link https://env.example/mcp curto").reason, "bad_token");
  assert.equal(parseLinkArgs(`/link http://example.com/mcp ${TOKEN_A}`).reason, "bad_url");

  const publicEvents = [];
  const pub = await handleLinkCommand({
    message: { guildId: "g1", channelId: "c1", author: ALICE, content: `/link https://env.example/mcp ${TOKEN_A}` },
    adapter,
    emit: (event) => publicEvents.push(event),
  });
  assert.equal(pub.ok, false);
  assert.equal(publicEvents[0].code, "dm_only");
  assert.equal(store.get(ALICE.id), undefined);

  const dmEvents = [];
  const dm = await handleLinkCommand({
    message: { guildId: null, channelId: "dm", author: ALICE, content: `/link https://env.example/mcp ${TOKEN_A}` },
    adapter,
    emit: (event) => dmEvents.push(event),
  });
  assert.equal(dm.ok, true);
  assert.equal(dmEvents[0].code, "linked");
  assert.ok(!dmEvents[0].content.includes(TOKEN_A), "resposta nao pode conter o token");
  assert.equal(store.get(ALICE.id).token, TOKEN_A);
});

test("bot + adapter mcp: roteia por author.id, resposta efemera e sem link pede /link", async () => {
  const fake = createFakeT3Mcp();
  const store = createLinkStore();
  const adapter = createMcpBridgeAdapter({ store, fetchImpl: fake.fetchImpl, projectId: "p" });
  await adapter.linkMember({ userId: ALICE.id, mcpUrl: "https://a/mcp", token: TOKEN_A });
  const bot = createBot({ adapter, botUser: BOT, project: "p" });
  const mention = (author, text) => ({
    guildId: "g1",
    channelId: "c1",
    author,
    content: `<@${BOT.id}> ${text}`,
    __receivedAt: 0,
  });

  const a1 = await bot.handleMessage(mention(ALICE, "oi"));
  assert.equal(a1.events[0].type, "deferReply");
  assert.equal(a1.events.at(-1).content, "reply:oi");

  const b1 = await bot.handleMessage(mention(BOB, "oi"));
  assert.match(b1.events.at(-1).content, /ainda não conectou/);
  assert.equal(b1.events.at(-1).threadId, undefined);

  const a2 = await bot.handleMessage(mention(ALICE, "segundo"));
  assert.equal(a2.events.at(-1).content, "reply:segundo");
  assert.equal(a2.events.at(-1).threadId, a1.events.at(-1).threadId);
});
