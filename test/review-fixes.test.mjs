import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMcpClient, McpHttpError } from "../src/mcp-client.mjs";
import { createMcpBridgeAdapter } from "../src/mcp-adapter.mjs";
import { createLinkStore } from "../src/link-store.mjs";
import {
  handleLinkCommand,
  parseLinkArgs,
  validateMcpUrl,
} from "../src/link-command.mjs";
import { createBot } from "../src/bot.mjs";

const BOT = { id: "900000000000000001", username: "t3helper" };
const ALICE = { id: "111", username: "alice", bot: false };
const BOB = { id: "222", username: "bob", bot: false };
const TOKEN_A = "token-alice-aaaaaaaaaaaaaaaaaaaaaaaa";
const TOKEN_B = "token-bob-bbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const TOOL_NAMES = ["t3_thread_launch", "t3_thread_send", "t3_thread_wait", "t3_thread_read", "t3_thread_list"];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function withEnv(value, fn) {
  const previous = process.env.BRIDGE_ALLOWED_MCP_HOSTS;
  if (value === undefined) delete process.env.BRIDGE_ALLOWED_MCP_HOSTS;
  else process.env.BRIDGE_ALLOWED_MCP_HOSTS = value;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.BRIDGE_ALLOWED_MCP_HOSTS;
    else process.env.BRIDGE_ALLOWED_MCP_HOSTS = previous;
  }
}

async function withEnvAsync(value, fn) {
  const previous = process.env.BRIDGE_ALLOWED_MCP_HOSTS;
  if (value === undefined) delete process.env.BRIDGE_ALLOWED_MCP_HOSTS;
  else process.env.BRIDGE_ALLOWED_MCP_HOSTS = value;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.BRIDGE_ALLOWED_MCP_HOSTS;
    else process.env.BRIDGE_ALLOWED_MCP_HOSTS = previous;
  }
}

const jsonResp = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const okP = (payload) => ({ kind: "ok", payload });
const failP = (payload) => ({ kind: "fail", payload });

/** Fake MCP roteado: delega tools/call para onCall({name,args,token}). */
function scriptedMcp({ onCall, validTokens = [TOKEN_A, TOKEN_B] }) {
  const calls = [];
  let initCount = 0;
  const fetchImpl = async (_url, init) => {
    const token = String(init.headers.Authorization ?? "").replace(/^Bearer /, "");
    if (!validTokens.includes(token)) return jsonResp({ error: "invalid_mcp_credential", message: "rejected" }, 401);
    const body = JSON.parse(init.body);
    if (body.method === "initialize") {
      initCount += 1;
      return jsonResp(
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
        { "mcp-session-id": `sess-${initCount}` },
      );
    }
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (!init.headers["MCP-Session-Id"]) {
      return jsonResp({ jsonrpc: "2.0", id: body.id, error: { code: -32600, message: "MCP-Session-Id header is required" } });
    }
    if (body.method === "tools/list") {
      return jsonResp({ jsonrpc: "2.0", id: body.id, result: { tools: TOOL_NAMES.map((name) => ({ name })) } });
    }
    if (body.method !== "tools/call") {
      return jsonResp({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "method not found" } });
    }
    const { name, arguments: args } = body.params;
    calls.push({ token, name, args });
    const out = await onCall({ name, args, token });
    if (out.kind === "fail") {
      return jsonResp({
        jsonrpc: "2.0",
        id: body.id,
        result: { isError: true, content: [{ type: "text", text: JSON.stringify(out.payload) }] },
      });
    }
    return jsonResp({
      jsonrpc: "2.0",
      id: body.id,
      result: { content: [{ type: "text", text: JSON.stringify(out.payload) }] },
    });
  };
  return { fetchImpl, calls };
}

/** Fake com threads ligadas ao token (como o T3 real): launch/thread/send/wait/read padrao, com hooks. */
function threadFake(hooks = {}) {
  const threads = new Map();
  let seq = 0;
  const { fetchImpl, calls } = scriptedMcp({
    onCall: ({ name, args, token }) => {
      if (name === "t3_thread_launch") {
        seq += 1;
        const threadId = `thread-${token.slice(-8)}-${seq}`;
        const run = { runId: `run-${threadId}-1`, userText: args.message, replies: [`reply:${args.message}`] };
        threads.set(threadId, { token, runs: [run] });
        return okP({ threadId, link: `t3-thread://${threadId}`, projectId: args.projectId, runId: run.runId, status: "preparing" });
      }
      const thread = threads.get(args.threadId);
      if (!thread) return failP({ code: "thread_not_found", message: `no thread ${args.threadId}` });
      if (thread.token !== token) return failP({ code: "thread_forbidden", message: "outro token" });
      if (name === "t3_thread_send") {
        const run = {
          runId: `run-${args.threadId}-${thread.runs.length + 1}`,
          userText: args.message,
          replies: [`reply:${args.message}`],
        };
        thread.runs.push(run);
        return okP({ threadId: args.threadId, runId: run.runId, status: "running", delivery: "started" });
      }
      if (name === "t3_thread_wait") {
        const run = thread.runs.find((candidate) => candidate.runId === args.runId) ?? thread.runs.at(-1);
        if (hooks.wait) return okP(hooks.wait({ thread, args, run }));
        return okP({ threadId: args.threadId, runId: run.runId, status: "completed", timedOut: false });
      }
      if (name === "t3_thread_read") {
        if (hooks.read) return okP(hooks.read({ thread, args }));
        const run = thread.runs.find((candidate) => candidate.runId === args.runId) ?? thread.runs.at(-1);
        const items = [{ position: 0, type: "user_message", runId: run.runId, text: run.userText, status: "completed" }];
        run.replies.forEach((entry, index) => {
          const base = { position: index + 1, type: "assistant_message", runId: run.runId, status: "completed" };
          items.push(typeof entry === "string" ? { ...base, text: entry } : { ...base, ...entry });
        });
        return okP({ thread: { threadId: args.threadId, pendingRequestCount: 0 }, items, hasMore: false });
      }
      return failP({ code: "unknown_tool", message: name });
    },
  });
  return { fetchImpl, calls, threads };
}

function mention(author, text, extra = {}) {
  return { guildId: "g1", channelId: "c1", author, content: `<@${BOT.id}> ${text}`, __receivedAt: 0, ...extra };
}

// ---------------------------------------------------------------- SSRF / allowlist

test("ssrf: validateMcpUrl aceita o relay e bloqueia privado/loopback/metadata/evil por padrao", () => {
  withEnv(undefined, () => {
    assert.equal(validateMcpUrl("https://prod-abc.t3coderelay.com/mcp").ok, true);
    const rejected = [
      "http://127.0.0.1/mcp",
      "http://localhost:3773/mcp",
      "https://localhost/mcp",
      "http://169.254.169.254/latest/meta-data",
      "https://169.254.169.254/mcp",
      "https://192.168.0.10/mcp",
      "https://10.1.2.3/mcp",
      "https://172.16.0.5/mcp",
      "https://[::1]/mcp",
      "https://[fd00::1]/mcp",
      "https://[fe80::1]/mcp",
      "https://evil.example/mcp",
      "https://user:pass@prod-abc.t3coderelay.com/mcp",
      "http://prod-abc.t3coderelay.com/mcp",
    ];
    for (const url of rejected) {
      assert.equal(validateMcpUrl(url).ok, false, url);
    }
    // host explicitamente listado pelo operador pode ser loopback (dev local)
    assert.equal(validateMcpUrl("http://127.0.0.1:3773/mcp", { allowedHosts: ["127.0.0.1"] }).ok, true);
    assert.equal(validateMcpUrl("http://localhost:3773/mcp", { allowedHosts: ["localhost"] }).ok, true);
  });
});

test("ssrf: parseLinkArgs bloqueia loopback/privado/metadata/userinfo; env libera localhost", () => {
  withEnv(undefined, () => {
    assert.equal(parseLinkArgs(`/link https://prod-abc.t3coderelay.com/mcp ${TOKEN_A}`).ok, true);
    for (const url of ["http://127.0.0.1/mcp", "http://localhost:3773/mcp", "http://169.254.169.254/x", "https://[::1]/mcp", "https://u:p@prod-abc.t3coderelay.com/mcp"]) {
      assert.equal(parseLinkArgs(`/link ${url} ${TOKEN_A}`).reason, "bad_url", url);
    }
  });
  withEnv("localhost,127.0.0.1", () => {
    assert.equal(parseLinkArgs(`/link http://localhost:3773/mcp ${TOKEN_A}`).ok, true);
    assert.equal(parseLinkArgs(`/link http://127.0.0.1:3773/mcp ${TOKEN_A}`).ok, true);
    assert.equal(parseLinkArgs(`/link https://evil.example/mcp ${TOKEN_A}`).reason, "bad_url");
  });
});

test("ssrf: linkMember rejeita host fora da allowlist antes de qualquer fetch; privado sempre bloqueado", async () => {
  const fake = threadFake();

  await withEnvAsync("*.t3coderelay.com", async () => {
    let fetchCalls = 0;
    const countingFetch = async (...inner) => {
      fetchCalls += 1;
      return fake.fetchImpl(...inner);
    };
    const adapter = createMcpBridgeAdapter({ store: createLinkStore(), fetchImpl: countingFetch, projectId: "p" });
    await assert.rejects(
      () => adapter.linkMember({ userId: ALICE.id, mcpUrl: "https://evil.example/mcp", token: TOKEN_A }),
      (error) => error.code === "url_not_allowed",
    );
    assert.equal(fetchCalls, 0, "fetch nenhum antes da validacao");
    const linked = await adapter.linkMember({ userId: ALICE.id, mcpUrl: "https://prod-abc.t3coderelay.com/mcp", token: TOKEN_A });
    assert.equal(linked.toolsCount, TOOL_NAMES.length);
    assert.ok(fetchCalls > 0);
  });

  // sem allowlist configurada e com fetch injetado, faixas privadas continuam bloqueadas
  const adapter2 = createMcpBridgeAdapter({ store: createLinkStore(), fetchImpl: fake.fetchImpl, projectId: "p" });
  withEnv(undefined, () => {});
  await withEnvAsync(undefined, async () => {
    await assert.rejects(
      () => adapter2.linkMember({ userId: ALICE.id, mcpUrl: "http://127.0.0.1:3773/mcp", token: TOKEN_A }),
      (error) => error.code === "url_not_allowed",
    );
  });
});

// ------------------------------------------------------- leitura / truncamento / run

test("read: maxCharsPerItem 20000 e continua item truncado via itemId+textOffset ate juntar tudo", async () => {
  const fullText = "0123456789".repeat(5000); // 50_000 chars
  const fake = scriptedMcp({
    onCall: ({ name, args }) => {
      if (name === "t3_thread_launch") return okP({ threadId: "t-trunc", runId: "run-1", status: "preparing" });
      if (name === "t3_thread_wait") return okP({ threadId: args.threadId, runId: "run-1", status: "completed", timedOut: false });
      if (name === "t3_thread_read") {
        const offset = args.textOffset ?? 0;
        const max = args.maxCharsPerItem ?? 500;
        const slice = fullText.slice(offset, offset + max);
        const end = offset + slice.length;
        return okP({
          thread: { threadId: args.threadId, pendingRequestCount: 0 },
          items: [
            {
              position: 1,
              itemId: "item-1",
              type: "assistant_message",
              runId: "run-1",
              text: slice,
              status: "completed",
              textTruncated: end < fullText.length,
              nextTextOffset: end < fullText.length ? end : null,
            },
          ],
          hasMore: false,
        });
      }
      return failP({ code: "unknown_tool", message: name });
    },
  });
  const store = createLinkStore();
  const adapter = createMcpBridgeAdapter({ store, fetchImpl: fake.fetchImpl, projectId: "p" });
  await adapter.linkMember({ userId: ALICE.id, mcpUrl: "https://a.t3coderelay.com/mcp", token: TOKEN_A });
  const result = await adapter.startThread({ authorId: ALICE.id, prompt: "oi" });
  assert.equal(result.code, 0);
  assert.equal(result.reply, fullText);
  const reads = fake.calls.filter((call) => call.name === "t3_thread_read");
  assert.equal(reads[0].args.maxCharsPerItem, 20000);
  assert.equal(reads[1].args.itemId, "item-1");
  assert.equal(reads[1].args.textOffset, 20000);
  assert.equal(reads[2].args.textOffset, 40000);
});

test("read: continuacao para apos o limite de seguranca (5 paginas extras)", async () => {
  const fake = scriptedMcp({
    onCall: ({ name, args }) => {
      if (name === "t3_thread_launch") return okP({ threadId: "t-cap", runId: "run-1", status: "preparing" });
      if (name === "t3_thread_wait") return okP({ threadId: args.threadId, runId: "run-1", status: "completed", timedOut: false });
      if (name === "t3_thread_read") {
        const offset = args.textOffset ?? 0;
        return okP({
          thread: { threadId: args.threadId, pendingRequestCount: 0 },
          items: [
            {
              position: 1,
              itemId: "item-1",
              type: "assistant_message",
              runId: "run-1",
              text: "x".repeat(10),
              status: "completed",
              textTruncated: true,
              nextTextOffset: offset + 10,
            },
          ],
        });
      }
      return failP({ code: "unknown_tool", message: name });
    },
  });
  const adapter = createMcpBridgeAdapter({ store: createLinkStore(), fetchImpl: fake.fetchImpl, projectId: "p" });
  await adapter.linkMember({ userId: ALICE.id, mcpUrl: "https://a.t3coderelay.com/mcp", token: TOKEN_A });
  const result = await adapter.startThread({ authorId: ALICE.id, prompt: "oi" });
  assert.equal(result.reply.length, 60); // pagina inicial + 5 continuacoes
  assert.equal(fake.calls.filter((call) => call.name === "t3_thread_read").length, 6);
});

test("read final: so o ultimo assistant concluido do run; sem item do run nao cai para run antigo", async () => {
  const scenarios = [
    {
      name: "multi",
      waitRunId: "run-1",
      items: [
        { position: 0, type: "assistant_message", runId: "run-1", text: "parte-antiga", status: "completed" },
        { position: 1, type: "assistant_message", runId: "run-1", text: "FINAL", status: "completed" },
        { position: 2, type: "assistant_message", runId: "run-1", text: "parcial", status: "running" },
      ],
      expectCode: 0,
      expectReply: "FINAL",
    },
    {
      name: "old-run",
      waitRunId: "run-2",
      items: [{ position: 0, type: "assistant_message", runId: "run-1", text: "resposta-antiga", status: "completed" }],
      expectCode: -1,
      expectReply: undefined,
    },
  ];
  for (const scenario of scenarios) {
    const fake = scriptedMcp({
      onCall: ({ name, args }) => {
        if (name === "t3_thread_launch") return okP({ threadId: "t-1", runId: scenario.waitRunId, status: "preparing" });
        if (name === "t3_thread_wait") return okP({ threadId: args.threadId, runId: scenario.waitRunId, status: "completed", timedOut: false });
        if (name === "t3_thread_read") return okP({ thread: { threadId: args.threadId, pendingRequestCount: 0 }, items: scenario.items });
        return failP({ code: "unknown_tool", message: name });
      },
    });
    const adapter = createMcpBridgeAdapter({ store: createLinkStore(), fetchImpl: fake.fetchImpl, projectId: "p" });
    await adapter.linkMember({ userId: ALICE.id, mcpUrl: "https://a.t3coderelay.com/mcp", token: TOKEN_A });
    const result = await adapter.startThread({ authorId: ALICE.id, prompt: "oi" });
    assert.equal(result.code, scenario.expectCode, scenario.name);
    assert.equal(result.reply, scenario.expectReply, scenario.name);
  }
});

// ------------------------------------------------------------------ aprovacao

test("aprovacao pendente: wait nao acorda, adapter detecta pendingRequestCount e devolve code 2", async () => {
  const fake = threadFake({
    wait: ({ args }) => ({ threadId: args.threadId, runId: args.runId, status: "running", timedOut: true }),
    read: ({ args }) => ({ thread: { threadId: args.threadId, pendingRequestCount: 1 }, items: [] }),
  });
  const adapter = createMcpBridgeAdapter({
    store: createLinkStore(),
    fetchImpl: fake.fetchImpl,
    projectId: "p",
    maxWaitMs: 60_000,
  });
  await adapter.linkMember({ userId: ALICE.id, mcpUrl: "https://a.t3coderelay.com/mcp", token: TOKEN_A });
  const started = Date.now();
  const result = await adapter.startThread({ authorId: ALICE.id, prompt: "faz algo arriscado" });
  assert.equal(result.code, 2);
  assert.ok(result.threadId);
  assert.ok(Date.now() - started < 5_000, "nao deve esperar o maxWaitMs inteiro");

  const bot = createBot({ adapter, botUser: BOT, project: "p" });
  const viaBot = await bot.handleMessage(mention(ALICE, "outra coisa"));
  assert.match(viaBot.events.at(-1).content, /pediu uma decisão/);
});

test("aprovacao: pendingQuestionRequestIds (user_input) continua virando code 2", async () => {
  const fake = threadFake({
    wait: ({ args }) => ({ threadId: args.threadId, runId: args.runId, status: "waiting", timedOut: false, pendingQuestionRequestIds: ["q-1"] }),
  });
  const adapter = createMcpBridgeAdapter({ store: createLinkStore(), fetchImpl: fake.fetchImpl, projectId: "p" });
  await adapter.linkMember({ userId: ALICE.id, mcpUrl: "https://a.t3coderelay.com/mcp", token: TOKEN_A });
  const result = await adapter.startThread({ authorId: ALICE.id, prompt: "pergunta" });
  assert.equal(result.code, 2);
});

// ------------------------------------------------------------- ciclo de vida

test("thread morta: adapter lanca thread_gone e o bot apaga o mapping, relanca e reenvia", async () => {
  const fake = threadFake();
  const adapter = createMcpBridgeAdapter({ store: createLinkStore(), fetchImpl: fake.fetchImpl, projectId: "p" });
  await adapter.linkMember({ userId: ALICE.id, mcpUrl: "https://a.t3coderelay.com/mcp", token: TOKEN_A });

  const first = await adapter.startThread({ authorId: ALICE.id, prompt: "um" });
  fake.threads.delete(first.threadId);
  await assert.rejects(
    () => adapter.sendToThread({ authorId: ALICE.id, threadId: first.threadId, prompt: "dois" }),
    (error) => error.code === "thread_gone" && error.threadId === first.threadId,
  );

  // bot: conversa existente morre entre turnos; a mencao seguinte se recupera sozinha
  const bot = createBot({ adapter, botUser: BOT, project: "p" });
  const m1 = await bot.handleMessage(mention(ALICE, "primeiro"));
  const thread1 = m1.events.at(-1).threadId;
  assert.ok(thread1);
  fake.threads.delete(thread1);
  const m2 = await bot.handleMessage(mention(ALICE, "segundo"));
  assert.equal(m2.events.at(-1).content, "reply:segundo");
  assert.notEqual(m2.events.at(-1).threadId, thread1);
});

test("timeout: erro carrega threadId e o bot guarda a thread mesmo quando o turno falha", async () => {
  const fake = threadFake({
    wait: ({ args }) => ({ threadId: args.threadId, runId: args.runId, status: "running", timedOut: true }),
  });
  const adapter = createMcpBridgeAdapter({
    store: createLinkStore(),
    fetchImpl: fake.fetchImpl,
    projectId: "p",
    waitTimeoutMs: 10,
    maxWaitMs: 30,
  });
  await adapter.linkMember({ userId: ALICE.id, mcpUrl: "https://a.t3coderelay.com/mcp", token: TOKEN_A });
  let caught;
  try {
    await adapter.startThread({ authorId: ALICE.id, prompt: "lento" });
  } catch (error) {
    caught = error;
  }
  assert.equal(caught?.code, "timeout");
  assert.ok(caught?.threadId, "erro de timeout deve carregar o threadId");

  // nivel bot, adapter stub: a thread do erro e reusada na mensagem seguinte
  const calls = [];
  const stub = {
    async startThread() {
      calls.push({ kind: "start" });
      const error = new Error("timed out");
      error.code = "timeout";
      error.threadId = "t-salva";
      throw error;
    },
    async sendToThread({ threadId, prompt }) {
      calls.push({ kind: "send", threadId, prompt });
      return { code: 0, threadId, reply: "depois", ms: 1 };
    },
  };
  const bot = createBot({ adapter: stub, botUser: BOT, project: "p" });
  await bot.handleMessage(mention(ALICE, "um"));
  const second = await bot.handleMessage(mention(ALICE, "dois"));
  assert.equal(calls[1].kind, "send");
  assert.equal(calls[1].threadId, "t-salva");
  assert.equal(second.events.at(-1).content, "depois");
});

test("concorrencia: duas mencoes simultaneas da mesma sessao viram start+send (uma thread so)", async () => {
  const calls = [];
  let seq = 0;
  const stub = {
    async startThread() {
      await sleep(60);
      seq += 1;
      calls.push({ kind: "start" });
      return { code: 0, threadId: `t-${seq}`, reply: "r-start", ms: 60 };
    },
    async sendToThread({ threadId }) {
      calls.push({ kind: "send", threadId });
      return { code: 0, threadId, reply: "r-send", ms: 1 };
    },
  };
  const bot = createBot({ adapter: stub, botUser: BOT, project: "p" });
  const [a, b] = await Promise.all([bot.handleMessage(mention(ALICE, "um")), bot.handleMessage(mention(ALICE, "dois"))]);
  assert.deepEqual(calls.map((call) => call.kind), ["start", "send"]);
  assert.equal(calls[1].threadId, "t-1");
  assert.deepEqual([a.events.at(-1).content, b.events.at(-1).content].sort(), ["r-send", "r-start"]);

  // autores diferentes nao se bloqueiam: dois starts
  const calls2 = [];
  const stub2 = {
    async startThread({ authorId }) {
      await sleep(40);
      calls2.push({ kind: "start", authorId });
      return { code: 0, threadId: `t-${authorId}`, reply: "ok", ms: 40 };
    },
    async sendToThread() {
      calls2.push({ kind: "send" });
      return { code: 0, reply: "send", ms: 1 };
    },
  };
  const bot2 = createBot({ adapter: stub2, botUser: BOT, project: "p" });
  await Promise.all([bot2.handleMessage(mention(ALICE, "um")), bot2.handleMessage(mention(BOB, "dois"))]);
  assert.equal(calls2.filter((call) => call.kind === "start").length, 2);
});

test("re-link em outro ambiente: linkVersion muda e a thread antiga e descartada", async () => {
  const fake = threadFake();
  const adapter = createMcpBridgeAdapter({ store: createLinkStore(), fetchImpl: fake.fetchImpl, projectId: "p" });
  await adapter.linkMember({ userId: ALICE.id, mcpUrl: "https://a.t3coderelay.com/mcp", token: TOKEN_A });
  const bot = createBot({ adapter, botUser: BOT, project: "p" });

  const m1 = await bot.handleMessage(mention(ALICE, "um"));
  const threadA = m1.events.at(-1).threadId;
  const versionA = adapter.linkVersionFor(ALICE.id);
  assert.ok(versionA);

  await adapter.linkMember({ userId: ALICE.id, mcpUrl: "https://b.t3coderelay.com/mcp", token: TOKEN_B });
  const versionB = adapter.linkVersionFor(ALICE.id);
  assert.notEqual(versionB, versionA);

  const m2 = await bot.handleMessage(mention(ALICE, "dois"));
  assert.equal(m2.events.at(-1).content, "reply:dois");
  assert.notEqual(m2.events.at(-1).threadId, threadA);
  const sendsToOld = fake.calls.filter((call) => call.name === "t3_thread_send" && call.args.threadId === threadA);
  assert.equal(sendsToOld.length, 0, "nada deve ser enviado a thread do ambiente antigo");
  assert.equal(fake.calls.filter((call) => call.name === "t3_thread_launch" && call.token === TOKEN_B).length, 1);
});

// ------------------------------------------------------------------- link store

test("link store: salt aleatorio por escrita, escrita atomica e erro claro se adulterado/corrompido", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-store2-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "links.json");
  const key = "chave-super-secreta-de-teste-123";
  const store = createLinkStore({ filePath: file, encryptionKey: key });
  store.set(ALICE.id, { mcpUrl: "https://a.t3coderelay.com/mcp", token: TOKEN_A });
  const first = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(first.v, 2);
  assert.ok(typeof first.salt === "string" && first.salt.length > 0, "salt gravado no arquivo selado");

  store.set(BOB.id, { mcpUrl: "https://b.t3coderelay.com/mcp", token: TOKEN_B });
  const second = JSON.parse(readFileSync(file, "utf8"));
  assert.notEqual(second.salt, first.salt, "cada escrita usa um salt novo");
  assert.ok(!readFileSync(file, "utf8").includes(TOKEN_A));
  assert.deepEqual(readdirSync(dir).filter((name) => name.includes(".tmp")), [], "sem temporarios esquecidos");

  const reloaded = createLinkStore({ filePath: file, encryptionKey: key });
  assert.equal(reloaded.get(ALICE.id).token, TOKEN_A);
  assert.equal(reloaded.get(BOB.id).token, TOKEN_B);

  // adulterar o ciphertext -> erro claro, sem crash silencioso
  const tampered = { ...second, ciphertext: (second.ciphertext[0] === "A" ? "B" : "A") + second.ciphertext.slice(1) };
  writeFileSync(file, JSON.stringify(tampered), "utf8");
  assert.throws(() => createLinkStore({ filePath: file, encryptionKey: key }), /corrompido/);

  writeFileSync(file, "this is not json", "utf8");
  assert.throws(() => createLinkStore({ filePath: file, encryptionKey: key }), /corrompido/);
});

// ------------------------------------------------------------------ mcp client

test("mcp client: erro HTTP le o body uma vez e o reutiliza no McpHttpError", async () => {
  const fetchImpl = async () => new Response("corpo-do-erro-401", { status: 401 });
  const client = createMcpClient({ url: "https://x.t3coderelay.com/mcp", token: TOKEN_A, fetchImpl });
  await assert.rejects(
    () => client.initialize(),
    (error) => error instanceof McpHttpError && error.status === 401 && error.body === "corpo-do-erro-401",
  );
});

test("mcp client: SSE que nao fecha retorna assim que o evento com o id chega (stream cancelado)", async () => {
  let cancelled = false;
  const payload = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    result: {
      protocolVersion: "2025-06-18",
      serverInfo: { name: "T3 Code", version: "sse" },
      capabilities: {},
    },
  });
  const wire = `data: ${payload}\n\n`;
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    const stream = new ReadableStream({
      start(controller) {
        const enc = new TextEncoder();
        controller.enqueue(enc.encode(wire.slice(0, 40))); // evento partido entre chunks
        controller.enqueue(enc.encode(wire.slice(40)));
        // nao fecha: servidor segurando o stream aberto
      },
      cancel() {
        cancelled = true;
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "content-type": "text/event-stream", "mcp-session-id": "sess-sse" },
    });
  };
  const client = createMcpClient({ url: "https://x.t3coderelay.com/mcp", token: TOKEN_A, fetchImpl, timeoutMs: 5000 });
  const init = await client.initialize();
  assert.equal(init.serverInfo.name, "T3 Code");
  await sleep(20);
  assert.equal(cancelled, true, "reader deve ser cancelado apos o evento");
});

test("mcp client: initialized so vira true depois de notifications/initialized ter sucesso", async () => {
  let failNotification = true;
  let initCalls = 0;
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.method === "initialize") {
      initCalls += 1;
      return jsonResp(
        { jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", serverInfo: { name: "T3 Code" }, capabilities: {} } },
        200,
        { "mcp-session-id": "sess-n" },
      );
    }
    if (body.method === "notifications/initialized") {
      return failNotification ? new Response("boom", { status: 500 }) : new Response(null, { status: 202 });
    }
    return jsonResp({ jsonrpc: "2.0", id: body.id, result: {} });
  };
  const client = createMcpClient({ url: "https://x.t3coderelay.com/mcp", token: TOKEN_A, fetchImpl });
  await assert.rejects(() => client.initialize(), (error) => error instanceof McpHttpError && error.status === 500);
  failNotification = false;
  const init = await client.initialize();
  assert.equal(init.serverInfo.name, "T3 Code");
  assert.equal(initCalls, 2, "initialize deve ser repetido apos a falha da notificacao");
});

test("mcp client: sessao expirada (404 ou MCP-Session-Id required) reinicializa uma vez e repete a chamada", async () => {
  for (const mode of ["http404", "rpc-required"]) {
    let initCount = 0;
    let callCount = 0;
    const fetchImpl = async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.method === "initialize") {
        initCount += 1;
        return jsonResp(
          { jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", serverInfo: { name: "T3 Code" }, capabilities: {} } },
          200,
          { "mcp-session-id": `sess-${initCount}` },
        );
      }
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (body.method === "tools/call") {
        callCount += 1;
        if (init.headers["MCP-Session-Id"] === "sess-1") {
          return mode === "http404"
            ? new Response("session expired", { status: 404 })
            : jsonResp({ jsonrpc: "2.0", id: body.id, error: { code: -32600, message: "MCP-Session-Id header is required" } });
        }
        return jsonResp({
          jsonrpc: "2.0",
          id: body.id,
          result: { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] },
        });
      }
      return jsonResp({ jsonrpc: "2.0", id: body.id, result: {} });
    };
    const client = createMcpClient({ url: "https://x.t3coderelay.com/mcp", token: TOKEN_A, fetchImpl });
    const result = await client.callTool("t3_thread_read", { threadId: "t" });
    assert.deepEqual(result.parsed, { ok: true }, mode);
    assert.equal(initCount, 2, mode);
    assert.equal(callCount, 2, mode);
  }
});

// ------------------------------------------------------------- comando /link

test("/link em canal publico: recusa ephemeral sem tocar o token e orienta apagar a mensagem", async () => {
  let linkCalls = 0;
  const spyAdapter = {
    async linkMember() {
      linkCalls += 1;
      return { toolsCount: 3, server: { name: "T3 Code", version: "x" } };
    },
  };
  const events = [];
  const pub = await handleLinkCommand({
    message: {
      guildId: "g1",
      channelId: "c1",
      author: ALICE,
      content: `/link https://prod-abc.t3coderelay.com/mcp ${TOKEN_A}`,
    },
    adapter: spyAdapter,
    emit: (event) => events.push(event),
  });
  assert.equal(pub.ok, false);
  assert.equal(events[0].code, "dm_only");
  assert.equal(events[0].ephemeral, true);
  assert.match(events[0].content, /Apaga esta mensagem/);
  assert.equal(linkCalls, 0, "adapter nao deve ser chamado com o token do canal publico");
});

test("/link em DM: resposta nao promete nivel; diz que o teto e do ambiente do membro", async () => {
  const spyAdapter = {
    async linkMember() {
      return { toolsCount: 5, server: { name: "T3 Code", version: "x" } };
    },
  };
  const events = [];
  const dm = await handleLinkCommand({
    message: { guildId: null, channelId: "dm", author: ALICE, content: `/link https://prod-abc.t3coderelay.com/mcp ${TOKEN_A}` },
    adapter: spyAdapter,
    emit: (event) => events.push(event),
  });
  assert.equal(dm.ok, true);
  assert.doesNotMatch(events[0].content, /Nível padrão/);
  assert.match(events[0].content, /como foi emitido/);
  assert.match(events[0].content, /teto.*imposto pelo seu ambiente T3/);
  assert.match(events[0].content, /orchestration:operate/);
  assert.ok(!events[0].content.includes(TOKEN_A));
});
