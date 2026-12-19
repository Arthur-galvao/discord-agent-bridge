// Prova dos achados da quarta rodada: thread arquivada recupera, bloqueio por
// pergunta vira aviso code 2, DNS re-checado por uso (TOCTOU documentado),
// LinkStore transacional, runId divergente e fila de concorrencia por autor.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMcpBridgeAdapter } from "../src/mcp-adapter.mjs";
import { createLinkStore } from "../src/link-store.mjs";
import { createBot } from "../src/bot.mjs";

const BOT = { id: "900000000000000001", username: "t3helper" };
const ALICE = { id: "111", username: "alice", bot: false };
const BOB = { id: "222", username: "bob", bot: false };
const TOKEN_A = "token-alice-aaaaaaaaaaaaaaaaaaaaaaaa";
const TOOL_NAMES = ["t3_thread_launch", "t3_thread_send", "t3_thread_wait", "t3_thread_read", "t3_thread_list"];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const jsonResp = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

function mention(author, text, channelId = "c1") {
  return { guildId: "g1", channelId, author, content: `<@${BOT.id}> ${text}`, __receivedAt: 0 };
}

/**
 * Fetch MCP fake: initialize/tools/list padrao; tools/call delegam para handle.
 * handle pode retornar payload normal ou { isErrorResult } no formato real do T3.
 */
function mcpFetch(handle) {
  let initCount = 0;
  const fetchImpl = async (_url, init) => {
    const token = String(init.headers.Authorization ?? "").replace(/^Bearer /, "");
    if (token !== TOKEN_A) return jsonResp({ error: "invalid_mcp_credential", message: "rejected" }, 401);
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
    const out = await handle({ name, args });
    if (out?.isErrorResult) return jsonResp({ jsonrpc: "2.0", id: body.id, result: out.isErrorResult });
    return jsonResp({
      jsonrpc: "2.0",
      id: body.id,
      result: { content: [{ type: "text", text: JSON.stringify(out) }] },
    });
  };
  return { fetchImpl };
}

// ---------------------------------- 1. thread arquivada / pergunta bloqueando

test("thread arquivada (thread_not_sendable): bot apaga mapping, relanca e reenvia 1x", async () => {
  const state = { launches: 0, runs: new Map(), archived: new Set(["t-1", "t-2"]) };
  const { fetchImpl } = mcpFetch(({ name, args }) => {
    if (name === "t3_thread_launch") {
      state.launches += 1;
      const threadId = `t-${state.launches}`;
      const runId = `run-${state.launches}`;
      state.runs.set(threadId, { runId, reply: `reply:${args.message}` });
      return { threadId, runId, link: `t3-thread://${threadId}`, status: "preparing" };
    }
    const run = state.runs.get(args.threadId);
    if (!run) {
      return { isErrorResult: { isError: true, content: [{ type: "text", text: `thread not found ${args.threadId}` }] } };
    }
    if (name === "t3_thread_send") {
      if (state.archived.has(args.threadId)) {
        const message = `Thread ${args.threadId} is archived and cannot receive messages.`;
        const structured = args.threadId === "t-1";
        return {
          isErrorResult: {
            isError: true,
            ...(structured ? { structuredContent: { code: "thread_not_sendable", message } } : {}),
            content: [{ type: "text", text: message }],
          },
        };
      }
      run.reply = `reply:${args.message}`;
      return { threadId: args.threadId, runId: run.runId, status: "running", delivery: "started" };
    }
    if (name === "t3_thread_wait") return { threadId: args.threadId, runId: run.runId, status: "completed", timedOut: false };
    if (name === "t3_thread_read") {
      return {
        thread: { threadId: args.threadId, pendingRequestCount: 0 },
        items: [{ position: 1, type: "assistant_message", runId: run.runId, text: run.reply, status: "completed" }],
      };
    }
    throw new Error(`tool inesperada ${name}`);
  });
  const adapter = createMcpBridgeAdapter({ store: createLinkStore(), fetchImpl, projectId: "p" });
  await adapter.linkMember({ userId: ALICE.id, mcpUrl: "https://a.t3coderelay.com/mcp", token: TOKEN_A });
  const bot = createBot({ adapter, botUser: BOT, project: "p" });

  const first = await bot.handleMessage(mention(ALICE, "um"));
  assert.equal(first.events.at(-1).content, "reply:um");
  assert.equal(state.launches, 1);

  // 2a: erro com structuredContent.code; 3a: so a mensagem (como o MCP real)
  const second = await bot.handleMessage(mention(ALICE, "dois"));
  assert.equal(second.events.at(-1).content, "reply:dois");
  assert.equal(state.launches, 2, "relancou a thread");
  const third = await bot.handleMessage(mention(ALICE, "tres"));
  assert.equal(third.events.at(-1).content, "reply:tres");
  assert.equal(state.launches, 3, "relancou de novo pela mensagem de archived");
});

test("bloqueio por pergunta vira aviso amigavel code 2 (sem JSON cru)", async () => {
  const state = { launches: 0 };
  const question =
    "Nothing was sent: thread t-1 is waiting on a question, and a message cannot reach it. Read the question with t3_pending_request action read, threadId t-1, and requestId req-1.";
  const { fetchImpl } = mcpFetch(({ name, args }) => {
    if (name === "t3_thread_launch") {
      state.launches += 1;
      return { threadId: "t-1", runId: "run-1", link: "t3-thread://t-1", status: "preparing" };
    }
    if (name === "t3_thread_send") {
      return { isErrorResult: { isError: true, content: [{ type: "text", text: question }] } };
    }
    if (name === "t3_thread_wait") return { threadId: args.threadId, runId: "run-1", status: "completed", timedOut: false };
    if (name === "t3_thread_read") {
      return {
        thread: { threadId: args.threadId, pendingRequestCount: 0 },
        items: [{ position: 1, type: "assistant_message", runId: "run-1", text: "r", status: "completed" }],
      };
    }
    throw new Error(`tool inesperada ${name}`);
  });
  const adapter = createMcpBridgeAdapter({ store: createLinkStore(), fetchImpl, projectId: "p" });
  await adapter.linkMember({ userId: ALICE.id, mcpUrl: "https://a.t3coderelay.com/mcp", token: TOKEN_A });
  const bot = createBot({ adapter, botUser: BOT, project: "p" });
  await bot.handleMessage(mention(ALICE, "um"));
  const blocked = await bot.handleMessage(mention(ALICE, "dois"));
  const content = blocked.events.at(-1).content;
  assert.match(content, /pediu uma decisão/);
  assert.match(content, /app T3/);
  assert.doesNotMatch(content, /Nothing was sent/);
  assert.equal(state.launches, 1);
});

test("falha em result.parsed (sem isError) tambem vira thread_gone/awaiting_input", async () => {
  const cases = [
    {
      payload: { code: "thread_not_sendable", message: "Thread t-1 is archived and cannot receive messages." },
      expect: "thread_gone",
    },
    {
      payload: {
        code: "thread_not_sendable",
        message: "Nothing was sent: thread t-1 is waiting on a question, and a message cannot reach it.",
      },
      expect: "awaiting_input",
    },
  ];
  for (const scenario of cases) {
    const { fetchImpl } = mcpFetch(({ name, args }) => {
      if (name === "t3_thread_launch") return { threadId: "t-1", runId: "run-1", status: "preparing" };
      if (name === "t3_thread_send") return scenario.payload;
      if (name === "t3_thread_wait") return { threadId: args.threadId, runId: "run-1", status: "completed", timedOut: false };
      return {
        thread: { threadId: args.threadId, pendingRequestCount: 0 },
        items: [{ position: 1, type: "assistant_message", runId: "run-1", text: "r", status: "completed" }],
      };
    });
    const adapter = createMcpBridgeAdapter({ store: createLinkStore(), fetchImpl, projectId: "p" });
    await adapter.linkMember({ userId: ALICE.id, mcpUrl: "https://a.t3coderelay.com/mcp", token: TOKEN_A });
    const started = await adapter.startThread({ authorId: ALICE.id, prompt: "oi" });
    assert.equal(started.code, 0);
    await assert.rejects(
      () => adapter.sendToThread({ authorId: ALICE.id, threadId: started.threadId, prompt: "dois" }),
      (error) => error.code === scenario.expect && error.threadId === started.threadId,
    );
  }
});

// ------------------------------------------ 2. DNS re-checado a cada uso

test("dns rebinding: lookup publico no /link e privado depois -> startThread rejeita sem fetch", async () => {
  const previous = process.env.BRIDGE_ALLOWED_MCP_HOSTS;
  delete process.env.BRIDGE_ALLOWED_MCP_HOSTS;
  try {
    let fetchCalls = 0;
    const { fetchImpl } = mcpFetch(({ name, args }) => {
      if (name === "t3_thread_launch") return { threadId: "t-1", runId: "run-1", link: "l", status: "preparing" };
      if (name === "t3_thread_wait") return { threadId: args.threadId, runId: "run-1", status: "completed", timedOut: false };
      return {
        thread: { threadId: args.threadId, pendingRequestCount: 0 },
        items: [{ position: 1, type: "assistant_message", runId: "run-1", text: "ok", status: "completed" }],
      };
    });
    const countingFetch = async (...inner) => {
      fetchCalls += 1;
      return fetchImpl(...inner);
    };
    let lookups = 0;
    const lookupImpl = async () => {
      lookups += 1;
      return lookups === 1 ? [{ address: "93.184.216.34", family: 4 }] : [{ address: "127.0.0.1", family: 4 }];
    };
    const adapter = createMcpBridgeAdapter({ store: createLinkStore(), fetchImpl: countingFetch, lookupImpl, projectId: "p" });
    await adapter.linkMember({ userId: ALICE.id, mcpUrl: "https://relay.example/mcp", token: TOKEN_A });
    const afterLink = fetchCalls;
    assert.ok(afterLink > 0);
    await assert.rejects(
      () => adapter.startThread({ authorId: ALICE.id, prompt: "oi" }),
      (error) => error.code === "url_not_allowed" && /resolve para 127\.0\.0\.1/.test(error.message),
    );
    assert.equal(fetchCalls, afterLink, "nenhum fetch extra apos o DNS mudar");
    assert.equal(lookups, 2, "re-checou no uso, nao so no /link");
  } finally {
    if (previous === undefined) delete process.env.BRIDGE_ALLOWED_MCP_HOSTS;
    else process.env.BRIDGE_ALLOWED_MCP_HOSTS = previous;
  }
});

// ------------------------------------------- 3. LinkStore transacional

test("link store: falha de flush em set/remove nao muta a memoria", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-store-r4-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "links.json");
  const key = "chave-super-secreta-de-teste-123";
  const store = createLinkStore({ filePath: file, encryptionKey: key });
  store.set(ALICE.id, { token: TOKEN_A });
  // quebra o destino: o path do arquivo vira um diretorio
  rmSync(file);
  mkdirSync(file);
  assert.throws(() => store.set(BOB.id, { token: "token-bob-bbbbbbbbbbbbbbbbbbbbbbbbbbbb" }));
  assert.equal(store.get(BOB.id), undefined, "set falho nao fica em memoria");
  assert.equal(store.get(ALICE.id).token, TOKEN_A, "estado anterior preservado");
  assert.throws(() => store.remove(ALICE.id));
  assert.equal(store.get(ALICE.id).token, TOKEN_A, "remove falho nao apaga da memoria");
});

// ------------------------------------------- 4. runId divergente

test("runId do wait divergente do launch/send nunca entrega texto de outro run", async () => {
  for (const scenario of [
    { waitRunId: "run-antigo", expectCode: -1, expectReply: undefined },
    { waitRunId: undefined, expectCode: 0, expectReply: "RESPOSTA-NOVA" },
  ]) {
    const { fetchImpl } = mcpFetch(({ name, args }) => {
      if (name === "t3_thread_launch") return { threadId: "t-1", runId: "run-novo", status: "preparing" };
      if (name === "t3_thread_wait") {
        const waited = { threadId: args.threadId, status: "completed", timedOut: false };
        if (scenario.waitRunId !== undefined) waited.runId = scenario.waitRunId;
        return waited;
      }
      return {
        thread: { threadId: args.threadId, pendingRequestCount: 0 },
        items: [
          { position: 0, type: "assistant_message", runId: "run-antigo", text: "RESPOSTA-ANTIGA", status: "completed" },
          { position: 1, type: "assistant_message", runId: "run-novo", text: "RESPOSTA-NOVA", status: "completed" },
        ],
      };
    });
    const adapter = createMcpBridgeAdapter({ store: createLinkStore(), fetchImpl, projectId: "p" });
    await adapter.linkMember({ userId: ALICE.id, mcpUrl: "https://a.t3coderelay.com/mcp", token: TOKEN_A });
    const result = await adapter.startThread({ authorId: ALICE.id, prompt: "oi" });
    assert.equal(result.code, scenario.expectCode);
    assert.equal(result.reply, scenario.expectReply);
    assert.notEqual(result.reply, "RESPOSTA-ANTIGA");
    if (scenario.waitRunId) assert.match(result.error, /runId divergente/);
  }
});

// ------------------------------------------- 5. fila por autor

test("concorrencia serializa por autor (2 canais) e mantem autores diferentes em paralelo", async () => {
  const makeAdapter = (delayMs) => {
    let inFlight = 0;
    let maxInFlight = 0;
    return {
      get maxInFlight() {
        return maxInFlight;
      },
      async startThread({ authorId, prompt }) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await sleep(delayMs);
        inFlight -= 1;
        return { code: 0, threadId: `t-${authorId}-${prompt}`, reply: `r:${prompt}`, ms: delayMs };
      },
      async sendToThread({ threadId, prompt }) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await sleep(delayMs);
        inFlight -= 1;
        return { code: 0, threadId, reply: `r:${prompt}`, ms: delayMs };
      },
    };
  };

  // mesmo autor em 2 canais: nunca roda em paralelo
  const serial = makeAdapter(40);
  const bot = createBot({ adapter: serial, botUser: BOT, project: "p" });
  await Promise.all([
    bot.handleMessage(mention(ALICE, "um", "canal-1")),
    bot.handleMessage(mention(ALICE, "dois", "canal-2")),
  ]);
  assert.equal(serial.maxInFlight, 1, "mesmo autor serializado mesmo em canais diferentes");

  // autores diferentes: paralelo
  const parallel = makeAdapter(40);
  const bot2 = createBot({ adapter: parallel, botUser: BOT, project: "p" });
  await Promise.all([
    bot2.handleMessage(mention(ALICE, "um", "canal-1")),
    bot2.handleMessage(mention(BOB, "dois", "canal-2")),
  ]);
  assert.equal(parallel.maxInFlight, 2, "autores diferentes nao se bloqueiam");
});
