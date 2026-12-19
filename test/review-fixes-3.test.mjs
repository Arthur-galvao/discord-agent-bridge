// Prova dos achados da terceira rodada: corrida no refresh de sessao, erro HTTP
// SSE, LinkStore com conteudo invalido, runId obrigatorio, pendencia vencendo
// texto, IPv6 de transicao e anti DNS-rebinding no /link.
import test from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, randomBytes, scryptSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMcpClient, McpHttpError } from "../src/mcp-client.mjs";
import { createMcpBridgeAdapter } from "../src/mcp-adapter.mjs";
import { createLinkStore } from "../src/link-store.mjs";
import { validateMcpUrl } from "../src/link-command.mjs";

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

const sseResponse = (text, status = 200) =>
  new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(text));
        controller.close();
      },
    }),
    { status, headers: { "content-type": "text/event-stream" } },
  );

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
          result: { protocolVersion: "2025-06-18", serverInfo: { name: "T3 Code", version: "fake" }, capabilities: {} },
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

// ----------------------------------------- 1. corrida no refresh de sessao

test("sessao expirada com 2 callTool concorrentes: 1 initialize inicial + 1 refresh (total 2)", async () => {
  let initCount = 0;
  let sessionSeq = 0;
  const sessionsUsed = [];
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.method === "initialize") {
      initCount += 1;
      sessionSeq += 1;
      await sleep(10);
      return jsonResp(
        { jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", serverInfo: { name: "T3 Code" }, capabilities: {} } },
        200,
        { "mcp-session-id": `sess-${sessionSeq}` },
      );
    }
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    const session = init.headers["MCP-Session-Id"];
    sessionsUsed.push(session);
    if (session === "sess-1") return new Response("session expired", { status: 404 });
    return jsonResp({
      jsonrpc: "2.0",
      id: body.id,
      result: { content: [{ type: "text", text: JSON.stringify({ ok: session }) }] },
    });
  };
  const client = createMcpClient({ url: "https://x.t3coderelay.com/mcp", token: TOKEN_A, fetchImpl });
  const [a, b] = await Promise.all([client.callTool("um"), client.callTool("dois")]);
  assert.equal(initCount, 2, "1 inicial + 1 refresh, nunca 3");
  assert.deepEqual(a.parsed, { ok: "sess-2" });
  assert.deepEqual(b.parsed, { ok: "sess-2" });
  assert.equal(sessionsUsed.filter((s) => s === "sess-2").length, 2, "os dois retries usam a nova sessao");
});

test("refresh de sessao que falha limpa a promise e permite retry futuro", async () => {
  let initCount = 0;
  let sessionSeq = 0;
  let failRefresh = true;
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.method === "initialize") {
      initCount += 1;
      if (failRefresh && initCount === 2) return new Response("refresh boom", { status: 500 });
      sessionSeq += 1;
      return jsonResp(
        { jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", serverInfo: { name: "T3 Code" }, capabilities: {} } },
        200,
        { "mcp-session-id": `sess-${sessionSeq}` },
      );
    }
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    const session = init.headers["MCP-Session-Id"];
    if (session === "sess-1") return new Response("session expired", { status: 404 });
    return jsonResp({
      jsonrpc: "2.0",
      id: body.id,
      result: { content: [{ type: "text", text: JSON.stringify({ ok: session }) }] },
    });
  };
  const client = createMcpClient({ url: "https://x.t3coderelay.com/mcp", token: TOKEN_A, fetchImpl });
  const first = await client.callTool("um").then(() => "ok", (error) => error);
  assert.ok(first instanceof McpHttpError);
  assert.equal(first.status, 500);
  failRefresh = false;
  const second = await client.callTool("dois");
  assert.deepEqual(second.parsed, { ok: "sess-2" });
  assert.equal(initCount, 3, "1 inicial + 1 refresh falho + 1 retry");
});

// ------------------------------------- 2. erro HTTP com content-type SSE

test("401 com SSE vira McpHttpError(401) imediatamente, sem esperar id", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return sseResponse("Unauthorized", 401);
  };
  const client = createMcpClient({ url: "https://x.t3coderelay.com/mcp", token: TOKEN_A, fetchImpl, timeoutMs: 5000 });
  await assert.rejects(
    () => client.initialize(),
    (error) => error instanceof McpHttpError && error.status === 401 && error.body.includes("Unauthorized"),
  );
  assert.equal(calls, 1);
});

test("adapter: 401 SSE no initialize vira link_expired (nao erro generico de SSE)", async () => {
  await withEnv(undefined, async () => {
    const store = createLinkStore();
    store.set(ALICE.id, { mcpUrl: "https://a.t3coderelay.com/mcp", token: TOKEN_A });
    const adapter = createMcpBridgeAdapter({ store, fetchImpl: async () => sseResponse("Unauthorized", 401), projectId: "p" });
    await assert.rejects(
      () => adapter.startThread({ authorId: ALICE.id, prompt: "oi" }),
      (error) => error.code === "link_expired",
    );
  });
});

test("404 SSE na chamada dispara 1 retry de sessao e depois propaga o erro", async () => {
  let initCount = 0;
  let toolCalls = 0;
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
    toolCalls += 1;
    return sseResponse("session expired", 404);
  };
  const client = createMcpClient({ url: "https://x.t3coderelay.com/mcp", token: TOKEN_A, fetchImpl });
  await assert.rejects(
    () => client.callTool("x"),
    (error) => error instanceof McpHttpError && error.status === 404,
  );
  assert.equal(toolCalls, 2, "1 chamada + 1 retry");
  assert.equal(initCount, 2, "1 inicial + 1 refresh");
});

// ------------------------------------------- 3. LinkStore invalido

function sealPlaintext(plaintext, key) {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", scryptSync(key, salt, 32), iv);
  cipher.setAAD(Buffer.from("discord-agent-bridge/link-store/v1", "utf8"));
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(plaintext, "utf8")), cipher.final()]);
  return JSON.stringify({
    v: 2,
    salt: salt.toString("base64"),
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  });
}

test("link store: envelope JSON null/array/string/objeto vazio e plaintext null viram link_store_corrupted", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-store-r3-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const key = "chave-super-secreta-de-teste-123";
  const file = join(dir, "links.json");
  const payloads = [
    "null",
    "[]",
    JSON.stringify("oi"),
    "{}",
    sealPlaintext("null", key),
    sealPlaintext("[]", key),
  ];
  for (const payload of payloads) {
    writeFileSync(file, payload, "utf8");
    assert.throws(
      () => createLinkStore({ filePath: file, encryptionKey: key }),
      (error) =>
        error.code === "link_store_corrupted" && !(error instanceof TypeError) && /corrompido/i.test(error.message),
      payload.slice(0, 40),
    );
  }
});

// ------------------------------------- 4. runId obrigatorio

test("sem runId no launch e no wait: nao devolve resposta de run antigo", async () => {
  const fake = scriptedMcp({
    onCall: ({ name, args }) => {
      if (name === "t3_thread_launch") return okP({ threadId: "t-1", status: "preparing" });
      if (name === "t3_thread_wait") return okP({ threadId: args.threadId, status: "completed", timedOut: false });
      if (name === "t3_thread_read") {
        return okP({
          thread: { threadId: args.threadId, pendingRequestCount: 0 },
          items: [
            { position: 0, type: "assistant_message", runId: "run-antigo", text: "RESPOSTA-ANTIGA", status: "completed" },
            { position: 1, type: "assistant_message", runId: "run-atual", text: "parcial", status: "running" },
          ],
        });
      }
      return failP({ code: "unknown_tool", message: name });
    },
  });
  const adapter = createMcpBridgeAdapter({ store: createLinkStore(), fetchImpl: fake.fetchImpl, projectId: "p" });
  await adapter.linkMember({ userId: ALICE.id, mcpUrl: "https://a.t3coderelay.com/mcp", token: TOKEN_A });
  const result = await adapter.startThread({ authorId: ALICE.id, prompt: "oi" });
  assert.equal(result.code, -1);
  assert.equal(result.reply, undefined);
  assert.match(result.error, /sem runId/);
});

// ------------------------------------- 5. pendencia vence texto completed

test("wait completed com texto mas thread pendente -> code 2; sem pendencia -> code 0", async () => {
  for (const pending of [1, 0]) {
    const fake = scriptedMcp({
      onCall: ({ name, args }) => {
        if (name === "t3_thread_launch") return okP({ threadId: "t-1", runId: "run-1", status: "preparing" });
        if (name === "t3_thread_wait") {
          return okP({ threadId: args.threadId, runId: "run-1", status: "completed", timedOut: false });
        }
        if (name === "t3_thread_read") {
          return okP({
            thread: { threadId: args.threadId, pendingRequestCount: pending },
            items: [{ position: 1, type: "assistant_message", runId: "run-1", text: "RESPOSTA", status: "completed" }],
          });
        }
        return failP({ code: "unknown_tool", message: name });
      },
    });
    const adapter = createMcpBridgeAdapter({ store: createLinkStore(), fetchImpl: fake.fetchImpl, projectId: "p" });
    await adapter.linkMember({ userId: ALICE.id, mcpUrl: "https://a.t3coderelay.com/mcp", token: TOKEN_A });
    const result = await adapter.startThread({ authorId: ALICE.id, prompt: "oi" });
    if (pending > 0) {
      assert.equal(result.code, 2);
      assert.equal(result.reply, undefined);
    } else {
      assert.equal(result.code, 0);
      assert.equal(result.reply, "RESPOSTA");
    }
  }
});

// ------------------------------------- 6. IPv6 de transicao + DNS rebinding

test("ssrf: v4-translated, NAT64 local-use e 6to4 com IPv4 privado sao bloqueados", () => {
  const blocked = [
    "https://[::ffff:0:127.0.0.1]/mcp", // v4-translated
    "https://[64:ff9b:1::7f00:1]/mcp", // NAT64 local-use
    "https://[2002:7f00:1::]/mcp", // 6to4 -> 127.0.0.1
    "https://[2002:a9fe:a9fe::]/mcp", // 6to4 -> 169.254.169.254
  ];
  for (const url of blocked) {
    assert.equal(validateMcpUrl(url, { allowAnyPublicHost: true }).ok, false, url);
  }
  // 6to4 com IPv4 publico continua aceito
  assert.equal(validateMcpUrl("https://[2002:0808:0808::]/mcp", { allowAnyPublicHost: true }).ok, true);
});

test("dns rebinding: host publico resolvendo para loopback/privado e recusado antes do fetch", async () => {
  await withEnv(undefined, async () => {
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
    for (const address of ["127.0.0.1", "::1", "10.0.0.5"]) {
      let fetchCalls = 0;
      const countingFetch = async (...inner) => {
        fetchCalls += 1;
        return fake.fetchImpl(...inner);
      };
      const adapter = createMcpBridgeAdapter({
        store: createLinkStore(),
        fetchImpl: countingFetch,
        lookupImpl: async () => [{ address, family: address.includes(":") ? 6 : 4 }],
        projectId: "p",
      });
      await assert.rejects(
        () => adapter.linkMember({ userId: ALICE.id, mcpUrl: "https://relay.example/mcp", token: TOKEN_A }),
        (error) => error.code === "url_not_allowed" && /resolve para/.test(error.message),
        address,
      );
      assert.equal(fetchCalls, 0, `nenhum fetch para ${address}`);
    }

    // um IP privado entre varios publicos tambem recusa
    const mixed = createMcpBridgeAdapter({
      store: createLinkStore(),
      fetchImpl: fake.fetchImpl,
      lookupImpl: async () => [{ address: "93.184.216.34" }, { address: "192.168.0.1" }],
      projectId: "p",
    });
    await assert.rejects(
      () => mixed.linkMember({ userId: ALICE.id, mcpUrl: "https://relay.example/mcp", token: TOKEN_A }),
      (error) => error.code === "url_not_allowed",
    );

    // resolucao publica segue para o fetch/initialize
    const publicAdapter = createMcpBridgeAdapter({
      store: createLinkStore(),
      fetchImpl: fake.fetchImpl,
      lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
      projectId: "p",
    });
    const linked = await publicAdapter.linkMember({
      userId: ALICE.id,
      mcpUrl: "https://relay.example/mcp",
      token: TOKEN_A,
    });
    assert.equal(linked.toolsCount, TOOL_NAMES.length);
  });
});
