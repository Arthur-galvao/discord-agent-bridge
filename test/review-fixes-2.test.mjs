// Prova dos achados da segunda rodada de review: run falho nunca vira sucesso,
// fallback de runId, aviso de code 2, SSRF IPv6 mapeado/compativel, http so
// loopback explicito, redirect:error no cliente cacheado, LinkStore null,
// chunk vazio, initialize deduplicado e id de resposta conferido.
import test from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, randomBytes, scryptSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMcpClient } from "../src/mcp-client.mjs";
import { createMcpBridgeAdapter } from "../src/mcp-adapter.mjs";
import { createLinkStore } from "../src/link-store.mjs";
import { parseLinkArgs, validateMcpUrl } from "../src/link-command.mjs";
import { chunkDiscordMessage } from "../src/discord.mjs";
import { createBot } from "../src/bot.mjs";

const BOT = { id: "900000000000000001", username: "t3helper" };
const ALICE = { id: "111", username: "alice", bot: false };
const TOKEN_A = "token-alice-aaaaaaaaaaaaaaaaaaaaaaaa";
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

const jsonResp = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const okP = (payload) => ({ kind: "ok", payload });
const failP = (payload) => ({ kind: "fail", payload });

/** Fake MCP roteado: delega tools/call para onCall({name,args,token}). */
function scriptedMcp({ onCall, validTokens = [TOKEN_A] }) {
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

function mention(author, text) {
  return { guildId: "g1", channelId: "c1", author, content: `<@${BOT.id}> ${text}`, __receivedAt: 0 };
}

async function linkedAdapter(fake, options = {}) {
  const adapter = createMcpBridgeAdapter({
    store: createLinkStore(),
    fetchImpl: fake.fetchImpl,
    projectId: "p",
    ...options,
  });
  await adapter.linkMember({ userId: ALICE.id, mcpUrl: "https://a.t3coderelay.com/mcp", token: TOKEN_A });
  return adapter;
}

// -------------------------------------------------- 1. run com status falho

test("run falho/cancelado/interrompido nunca vira code 0 com texto parcial", async () => {
  const cases = [
    { waitStatus: "failed", assistantStatus: "completed" },
    { waitStatus: "cancelled", assistantStatus: "cancelled" },
    { waitStatus: "interrupted", assistantStatus: "waiting" },
  ];
  for (const scenario of cases) {
    const fake = scriptedMcp({
      onCall: ({ name, args }) => {
        if (name === "t3_thread_launch") return okP({ threadId: "t-1", runId: "run-1", status: "preparing" });
        if (name === "t3_thread_wait") {
          return okP({ threadId: args.threadId, runId: "run-1", status: scenario.waitStatus, timedOut: false });
        }
        if (name === "t3_thread_read") {
          return okP({
            thread: { threadId: args.threadId, pendingRequestCount: 0 },
            items: [
              {
                position: 1,
                type: "assistant_message",
                runId: "run-1",
                text: "TEXTO-PARCIAL",
                status: scenario.assistantStatus,
              },
            ],
          });
        }
        return failP({ code: "unknown_tool", message: name });
      },
    });
    const adapter = await linkedAdapter(fake);
    const result = await adapter.startThread({ authorId: ALICE.id, prompt: "oi" });
    assert.notEqual(result.code, 0, `${scenario.waitStatus}/${scenario.assistantStatus} nao pode ser sucesso`);
    assert.equal(result.reply, undefined);
    assert.equal(result.code, -1, scenario.waitStatus);
    assert.match(result.error, new RegExp(`run ${scenario.waitStatus}`));
  }
});

test("run completed com assistant completed vira code 0 com o texto; assistant nao-completed nao", async () => {
  for (const assistantStatus of ["completed", "cancelled", "waiting"]) {
    const fake = scriptedMcp({
      onCall: ({ name, args }) => {
        if (name === "t3_thread_launch") return okP({ threadId: "t-1", runId: "run-1", status: "preparing" });
        if (name === "t3_thread_wait") {
          return okP({ threadId: args.threadId, runId: "run-1", status: "completed", timedOut: false });
        }
        if (name === "t3_thread_read") {
          return okP({
            thread: { threadId: args.threadId, pendingRequestCount: 0 },
            items: [
              { position: 1, type: "assistant_message", runId: "run-1", text: "RESPOSTA", status: assistantStatus },
            ],
          });
        }
        return failP({ code: "unknown_tool", message: name });
      },
    });
    const adapter = await linkedAdapter(fake);
    const result = await adapter.startThread({ authorId: ALICE.id, prompt: "oi" });
    if (assistantStatus === "completed") {
      assert.equal(result.code, 0);
      assert.equal(result.reply, "RESPOSTA");
    } else {
      assert.equal(result.code, -1, assistantStatus);
      assert.equal(result.reply, undefined);
    }
  }
});

// -------------------------------------- 2. runId conhecido como fallback

test("wait sem runId usa o runId do launch: nunca pega resposta de run antigo", async () => {
  const scenarios = [
    {
      name: "atual sem texto final",
      waitRunId: null,
      currentStatus: "running",
      expectCode: -1,
      expectReply: undefined,
    },
    {
      name: "atual completed",
      waitRunId: undefined, // campo omitido
      currentStatus: "completed",
      expectCode: 0,
      expectReply: "RESPOSTA-ATUAL",
    },
  ];
  for (const scenario of scenarios) {
    const fake = scriptedMcp({
      onCall: ({ name, args }) => {
        if (name === "t3_thread_launch") return okP({ threadId: "t-1", runId: "run-atual", status: "preparing" });
        if (name === "t3_thread_wait") {
          const waited = { threadId: args.threadId, status: "completed", timedOut: false };
          if (scenario.waitRunId !== undefined) waited.runId = scenario.waitRunId;
          return okP(waited);
        }
        if (name === "t3_thread_read") {
          return okP({
            thread: { threadId: args.threadId, pendingRequestCount: 0 },
            items: [
              { position: 0, type: "assistant_message", runId: "run-antigo", text: "RESPOSTA-ANTIGA", status: "completed" },
              {
                position: 1,
                type: "assistant_message",
                runId: "run-atual",
                text: scenario.currentStatus === "completed" ? "RESPOSTA-ATUAL" : "parcial",
                status: scenario.currentStatus,
              },
            ],
          });
        }
        return failP({ code: "unknown_tool", message: name });
      },
    });
    const adapter = await linkedAdapter(fake);
    const result = await adapter.startThread({ authorId: ALICE.id, prompt: "oi" });
    assert.equal(result.code, scenario.expectCode, scenario.name);
    assert.equal(result.reply, scenario.expectReply, scenario.name);
    assert.notEqual(result.reply, "RESPOSTA-ANTIGA", scenario.name);
  }
});

// ------------------------------------------------ 3. aviso de code 2

test("code 2 no bot manda responder/aprovar no app T3 e mantem 'pediu uma decisão'", async () => {
  const stub = {
    async startThread() {
      return { code: 2, threadId: "t-42", ms: 1 };
    },
  };
  const bot = createBot({ adapter: stub, botUser: BOT, project: "p" });
  const out = await bot.handleMessage(mention(ALICE, "faz algo"));
  const content = out.events.at(-1).content;
  assert.match(content, /pediu uma decisão/);
  assert.match(content, /aprove no seu app T3/);
  assert.match(content, /t-42/);
});

// ------------------------------------------------------------- 4. SSRF

test("ssrf: IPv6 v4-mapeado/compativel/NAT64 e faixas especiais sao bloqueados", () => {
  const blocked = [
    "https://[::ffff:127.0.0.1]/mcp",
    "https://[::ffff:a9fe:a9fe]/mcp", // 169.254.169.254
    "https://[::ffff:0a00:0001]/mcp", // 10.0.0.1
    "https://[::ffff:10.0.0.1]/mcp",
    "https://[::127.0.0.1]/mcp", // v4-compativel
    "https://[64:ff9b::127.0.0.1]/mcp", // NAT64
    "https://[::]/mcp",
    "https://[::1]/mcp",
    "https://[fc00::1]/mcp",
    "https://[fe80::1]/mcp",
    "https://[fec0::1]/mcp",
    "https://[ff02::1]/mcp",
    "https://[100::1]/mcp",
  ];
  for (const url of blocked) {
    assert.equal(validateMcpUrl(url, { allowAnyPublicHost: true }).ok, false, url);
  }
  // v4-mapeado publico continua aceito (nao bloquear demais)
  assert.equal(validateMcpUrl("https://[::ffff:8.8.8.8]/mcp", { allowAnyPublicHost: true }).ok, true);
});

test("ssrf: parseLinkArgs recusa mapped metadata, localhost com ponto final; allowlist normaliza ponto final", () => {
  withEnv(undefined, () => {
    assert.equal(parseLinkArgs(`/link https://[::ffff:169.254.169.254]/mcp ${TOKEN_A}`).ok, false);
    assert.equal(parseLinkArgs(`/link https://[::ffff:127.0.0.1]/mcp ${TOKEN_A}`).ok, false);
    assert.equal(parseLinkArgs(`/link https://localhost./mcp ${TOKEN_A}`).ok, false);
    assert.equal(parseLinkArgs(`/link https://foo.local./mcp ${TOKEN_A}`).ok, false);
  });
  assert.equal(validateMcpUrl("https://prod-abc.t3coderelay.com./mcp", { allowedHosts: ["*.t3coderelay.com"] }).ok, true);
  // https loopback explicitamente listado continua permitido (dev local); http segue a regra propria
  assert.equal(validateMcpUrl("https://LOCALHOST./mcp", { allowedHosts: ["localhost"] }).ok, true);
});

// ------------------------------------- 5. http so loopback explicito

test("http: host publico/dominio so com https; http loopback exige allowlist exata", () => {
  withEnv("*.t3coderelay.com", () => {
    assert.equal(validateMcpUrl("http://prod-abc.t3coderelay.com/mcp").ok, false);
    assert.equal(validateMcpUrl("https://prod-abc.t3coderelay.com/mcp").ok, true);
  });
  assert.equal(validateMcpUrl("http://localhost:3773/mcp", { allowedHosts: ["localhost"] }).ok, true);
  assert.equal(validateMcpUrl("http://127.0.0.1:3773/mcp", { allowedHosts: ["127.0.0.1"] }).ok, true);
  assert.equal(validateMcpUrl("http://localhost:3773/mcp", { allowedHosts: ["*.t3coderelay.com"] }).ok, false);
  assert.equal(validateMcpUrl("http://localhost:3773/mcp").ok, false, "sem allowlist explicita http loopback nao passa");
});

// ------------------------------------- 6. redirect:error no cliente cacheado

test("adapter: cliente cacheado (store pre-populada) tambem envia redirect:error", async () => {
  await withEnvAsync(undefined, async () => {
    const inits = [];
    const fake = scriptedMcp({
      onCall: ({ name, args }) => {
        if (name === "t3_thread_launch") return okP({ threadId: "t-1", runId: "run-1", status: "preparing" });
        if (name === "t3_thread_wait") return okP({ threadId: args.threadId, runId: "run-1", status: "completed", timedOut: false });
        if (name === "t3_thread_read") {
          return okP({
            thread: { threadId: args.threadId, pendingRequestCount: 0 },
            items: [{ position: 1, type: "assistant_message", runId: "run-1", text: "ok", status: "completed" }],
          });
        }
        return failP({ code: "unknown_tool", message: name });
      },
    });
    const capturingFetch = async (url, init) => {
      inits.push(init);
      return fake.fetchImpl(url, init);
    };
    const store = createLinkStore();
    store.set(ALICE.id, { mcpUrl: "https://a.t3coderelay.com/mcp", token: TOKEN_A });
    const adapter = createMcpBridgeAdapter({ store, fetchImpl: capturingFetch, projectId: "p" });
    const result = await adapter.startThread({ authorId: ALICE.id, prompt: "oi" });
    assert.equal(result.code, 0);
    assert.ok(inits.length > 0);
    for (const init of inits) assert.equal(init.redirect, "error");
  });
});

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

// ------------------------------------------------- 7. LinkStore com null

test("link store: conteudo selado null vira erro claro link_store_corrupted, nao TypeError", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-store-null-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "links.json");
  const key = "chave-super-secreta-de-teste-123";
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", scryptSync(key, salt, 32), iv);
  cipher.setAAD(Buffer.from("discord-agent-bridge/link-store/v1", "utf8"));
  const ciphertext = Buffer.concat([cipher.update(Buffer.from("null", "utf8")), cipher.final()]);
  writeFileSync(
    file,
    JSON.stringify({
      v: 2,
      salt: salt.toString("base64"),
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      ciphertext: ciphertext.toString("base64"),
    }),
    "utf8",
  );
  assert.throws(
    () => createLinkStore({ filePath: file, encryptionKey: key }),
    (error) => error.code === "link_store_corrupted" && !(error instanceof TypeError),
  );
});

// ------------------------------------------------------- 8. chunk vazio

test("chunking: sobra de newline/espacos nao gera chunk vazio", () => {
  const chunks = chunkDiscordMessage("a".repeat(1999) + "\n" + " ".repeat(5));
  assert.deepEqual(chunks, ["a".repeat(1999)]);
  const many = chunkDiscordMessage(Array.from({ length: 120 }, (_, i) => `linha ${i}: ${"a".repeat(40)}`).join("\n"));
  assert.ok(many.length > 1);
  assert.ok(many.every((chunk) => chunk.length > 0 && chunk.length <= 2000));
});

// ------------------------------------- 9. initialize dedup + id de resposta

test("mcp client: dois callTool concorrentes chamam initialize uma vez so", async () => {
  let initCount = 0;
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.method === "initialize") {
      initCount += 1;
      await sleep(30);
      return jsonResp(
        { jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", serverInfo: { name: "T3 Code" }, capabilities: {} } },
        200,
        { "mcp-session-id": "sess-1" },
      );
    }
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    return jsonResp({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] } });
  };
  const client = createMcpClient({ url: "https://x.t3coderelay.com/mcp", token: TOKEN_A, fetchImpl });
  const [a, b] = await Promise.all([client.callTool("um"), client.callTool("dois")]);
  assert.deepEqual(a.parsed, { ok: true });
  assert.deepEqual(b.parsed, { ok: true });
  assert.equal(initCount, 1);
});

test("mcp client: initialize concorrente que falha limpa a promessa e permite retry", async () => {
  let initCount = 0;
  let fail = true;
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.method === "initialize") {
      initCount += 1;
      await sleep(10);
      if (fail) return new Response("boom", { status: 500 });
      return jsonResp(
        { jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", serverInfo: { name: "T3 Code" }, capabilities: {} } },
        200,
        { "mcp-session-id": "sess-1" },
      );
    }
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    return jsonResp({ jsonrpc: "2.0", id: body.id, result: {} });
  };
  const client = createMcpClient({ url: "https://x.t3coderelay.com/mcp", token: TOKEN_A, fetchImpl });
  const results = await Promise.allSettled([client.initialize(), client.initialize()]);
  assert.ok(results.every((entry) => entry.status === "rejected"));
  assert.equal(initCount, 1, "as duas concorrentes compartilham a mesma tentativa");
  fail = false;
  const init = await client.initialize();
  assert.equal(init.serverInfo.name, "T3 Code");
  assert.equal(initCount, 2, "retry depois do erro");
});

test("mcp client: SSE que fecha com evento de id errado rejeita (nao aceita o ultimo)", async () => {
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id: body.id + 100,
      result: { protocolVersion: "2025-06-18", serverInfo: { name: "T3 Code" }, capabilities: {} },
    });
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`data: ${payload}\n\n`));
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream", "mcp-session-id": "s" } });
  };
  const client = createMcpClient({ url: "https://x.t3coderelay.com/mcp", token: TOKEN_A, fetchImpl, timeoutMs: 5000 });
  await assert.rejects(() => client.initialize(), /sem id/);
});

test("mcp client: JSON com id errado rejeita; JSON com id certo funciona", async () => {
  const makeFetch = (offset) => async (_url, init) => {
    const body = JSON.parse(init.body);
    return jsonResp({
      jsonrpc: "2.0",
      id: body.id + offset,
      result: { protocolVersion: "2025-06-18", serverInfo: { name: "T3 Code" }, capabilities: {} },
    });
  };
  const wrong = createMcpClient({ url: "https://x/mcp", token: TOKEN_A, fetchImpl: makeFetch(50) });
  await assert.rejects(() => wrong.initialize(), /id/);
  const right = createMcpClient({ url: "https://x/mcp", token: TOKEN_A, fetchImpl: makeFetch(0) });
  const init = await right.initialize();
  assert.equal(init.serverInfo.name, "T3 Code");
});
