// Prova dos achados da quinta rodada: runId null normalizado, Teredo/faixas
// especiais SSRF, initialize sem sessao antiga no retry, prompt multilinha
// preservado e mensagem textual "was not found in project" como thread_gone.
import test from "node:test";
import assert from "node:assert/strict";
import { createMcpClient, McpHttpError } from "../src/mcp-client.mjs";
import { createMcpBridgeAdapter } from "../src/mcp-adapter.mjs";
import { createLinkStore } from "../src/link-store.mjs";
import { validateMcpUrl } from "../src/link-command.mjs";
import { parseMentionEvent } from "../src/discord.mjs";

const BOT = { id: "900000000000000001", username: "t3helper" };
const ALICE = { id: "111", username: "alice", bot: false };
const TOKEN_A = "token-alice-aaaaaaaaaaaaaaaaaaaaaaaa";
const TOOL_NAMES = ["t3_thread_launch", "t3_thread_send", "t3_thread_wait", "t3_thread_read", "t3_thread_list"];

const jsonResp = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

function mcpFetch(handle) {
  let initCount = 0;
  const fetchImpl = async (_url, init) => {
    const token = String(init.headers.Authorization ?? "").replace(/^Bearer /, "");
    if (token !== TOKEN_A) return jsonResp({ error: "invalid_mcp_credential" }, 401);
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

// ------------------------------------- 1. runId null normalizado

test("runId null: usa o runId conhecido do outro lado; ambos null -> erro", async () => {
  const scenarios = [
    { launchRunId: "run-atual", waitRunId: null, itemRunId: "run-atual", expectCode: 0, expectReply: "RESPOSTA-ATUAL" },
    { launchRunId: null, waitRunId: "run-1", itemRunId: "run-1", expectCode: 0, expectReply: "RESPOSTA-ATUAL" },
    { launchRunId: null, waitRunId: null, itemRunId: "run-antigo", expectCode: -1, expectReply: undefined },
  ];
  for (const scenario of scenarios) {
    const { fetchImpl } = mcpFetch(({ name, args }) => {
      if (name === "t3_thread_launch") return { threadId: "t-1", runId: scenario.launchRunId, status: "preparing" };
      if (name === "t3_thread_wait") return { threadId: args.threadId, runId: scenario.waitRunId, status: "completed", timedOut: false };
      return {
        thread: { threadId: args.threadId, pendingRequestCount: 0 },
        items: [{ position: 1, type: "assistant_message", runId: scenario.itemRunId, text: "RESPOSTA-ATUAL", status: "completed" }],
      };
    });
    const adapter = createMcpBridgeAdapter({ store: createLinkStore(), fetchImpl, projectId: "p" });
    await adapter.linkMember({ userId: ALICE.id, mcpUrl: "https://a.t3coderelay.com/mcp", token: TOKEN_A });
    const result = await adapter.startThread({ authorId: ALICE.id, prompt: "oi" });
    assert.equal(result.code, scenario.expectCode, JSON.stringify(scenario));
    assert.equal(result.reply, scenario.expectReply, JSON.stringify(scenario));
    if (scenario.expectCode === -1) assert.match(result.error, /sem runId/);
  }
});

// ------------------------------------- 2. SSRF: Teredo e faixas especiais

test("ssrf: Teredo, 2001:db8::/32, ORCHID e faixas IPv4 especiais sao bloqueados", () => {
  const blocked = [
    "https://[2001:0:4136:e378:8000:63bf:80ff:fffe]/mcp",
    "https://[2001:0:4136:e378:8000:63bf:5601:5601]/mcp",
    "https://[2001:db8::1]/mcp",
    "https://[2001:10::1]/mcp",
    "https://192.0.0.1/mcp",
    "https://198.18.0.1/mcp",
    "https://198.19.0.1/mcp",
    "https://192.88.99.1/mcp",
    "https://198.51.100.1/mcp",
    "https://203.0.113.1/mcp",
    "https://255.255.255.255/mcp",
    "https://240.0.0.1/mcp",
  ];
  for (const url of blocked) {
    assert.equal(validateMcpUrl(url, { allowAnyPublicHost: true }).ok, false, url);
  }
  assert.equal(validateMcpUrl("https://93.184.216.34/mcp", { allowAnyPublicHost: true }).ok, true);
});

// ------------------------------- 3. retry de initialize sem sessao antiga

test("initialize apos falha da notificacao nao reenvia MCP-Session-Id antigo", async () => {
  const initSessionHeaders = [];
  let initCount = 0;
  let failNotification = true;
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.method === "initialize") {
      initCount += 1;
      initSessionHeaders.push(init.headers["MCP-Session-Id"]);
      return jsonResp(
        {
          jsonrpc: "2.0",
          id: body.id,
          result: { protocolVersion: "2025-06-18", serverInfo: { name: "T3 Code" }, capabilities: {} },
        },
        200,
        { "mcp-session-id": `sess-${initCount}` },
      );
    }
    if (body.method === "notifications/initialized") {
      return failNotification ? new Response("boom", { status: 500 }) : new Response(null, { status: 202 });
    }
    return jsonResp({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] } });
  };
  const client = createMcpClient({ url: "https://x.t3coderelay.com/mcp", token: TOKEN_A, fetchImpl });
  await assert.rejects(() => client.initialize(), (error) => error instanceof McpHttpError && error.status === 500);
  failNotification = false;
  const init = await client.initialize();
  assert.equal(init.serverInfo.name, "T3 Code");
  assert.equal(initSessionHeaders.length, 2);
  assert.equal(initSessionHeaders[0], undefined);
  assert.equal(initSessionHeaders[1], undefined, "initialize nunca leva sessao");
  const call = await client.callTool("x");
  assert.deepEqual(call.parsed, { ok: true });
});

// ------------------------------------- 4. prompt multilinha

test("parseMentionEvent preserva quebras de linha e blocos de codigo", () => {
  const content = `<@${BOT.id}> linha1\n\n\`\`\`js\nconst x = 1;\n\`\`\``;
  const parsed = parseMentionEvent({ author: ALICE, content }, BOT.id);
  assert.equal(parsed.accepted, true);
  assert.equal(parsed.prompt, "linha1\n\n```js\nconst x = 1;\n```");
  // espacos/tabs continuam colapsando (teste da base)
  assert.equal(parseMentionEvent({ author: ALICE, content: `<@${BOT.id}>  oi  tudo bem ` }, BOT.id).prompt, "oi tudo bem");
});

// ------------------------------------- nit: mensagem textual do T3

test("mensagem textual 'was not found in project' tambem vira thread_gone", async () => {
  const { fetchImpl } = mcpFetch(({ name, args }) => {
    if (name === "t3_thread_launch") return { threadId: "t-1", runId: "run-1", status: "preparing" };
    if (name === "t3_thread_send") {
      return {
        isErrorResult: {
          isError: true,
          content: [{ type: "text", text: `Thread ${args.threadId} was not found in project proj-1` }],
        },
      };
    }
    if (name === "t3_thread_wait") return { threadId: args.threadId, runId: "run-1", status: "completed", timedOut: false };
    return {
      thread: { threadId: args.threadId, pendingRequestCount: 0 },
      items: [{ position: 1, type: "assistant_message", runId: "run-1", text: "r", status: "completed" }],
    };
  });
  const adapter = createMcpBridgeAdapter({ store: createLinkStore(), fetchImpl, projectId: "p" });
  await adapter.linkMember({ userId: ALICE.id, mcpUrl: "https://a.t3coderelay.com/mcp", token: TOKEN_A });
  const started = await adapter.startThread({ authorId: ALICE.id, prompt: "oi" });
  await assert.rejects(
    () => adapter.sendToThread({ authorId: ALICE.id, threadId: started.threadId, prompt: "dois" }),
    (error) => error.code === "thread_gone" && error.threadId === started.threadId,
  );
});
