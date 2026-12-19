// Adaptador real: fala MCP Streamable HTTP com o ambiente T3 Code de CADA membro
// (url + token guardados no LinkStore por discord_user_id) e usa as ferramentas
// t3_thread_launch / t3_thread_send / t3_thread_wait / t3_thread_read.
// O bot nunca aprova nada: threads rodam no teto do token (Supervised por padrao).

import { createMcpClient, McpHttpError } from "./mcp-client.mjs";

function bridgeError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function assertToolOk(name, parsed) {
  if (parsed === undefined || parsed === null) {
    throw bridgeError("tool_error", `${name}: resposta vazia do T3`);
  }
  if (typeof parsed === "object" && parsed.threadId === undefined && (parsed.code || parsed._tag || parsed.message)) {
    throw bridgeError("tool_error", `${name}: ${parsed.message ?? parsed.code ?? JSON.stringify(parsed)}`);
  }
  return parsed;
}

export function createMcpBridgeAdapter({
  store,
  fetchImpl = fetch,
  projectId,
  modelSelection,
  runtimeMode = "approval-required",
  waitTimeoutMs = 45_000,
  maxWaitMs = 10 * 60_000,
  now = () => performance.now(),
} = {}) {
  if (!store) throw new Error("createMcpBridgeAdapter exige store");
  if (!projectId) throw new Error("createMcpBridgeAdapter exige projectId");
  const clients = new Map(); // userId -> { client, token, mcpUrl }

  function clientFor(authorId) {
    const userId = String(authorId);
    const link = store.get(userId);
    if (!link) throw bridgeError("not_linked", `Usuário ${userId} sem agente vinculado`);
    let cached = clients.get(userId);
    if (!cached || cached.token !== link.token || cached.mcpUrl !== link.mcpUrl) {
      cached = {
        client: createMcpClient({ url: link.mcpUrl, token: link.token, fetchImpl, timeoutMs: waitTimeoutMs + 15_000 }),
        token: link.token,
        mcpUrl: link.mcpUrl,
      };
      clients.set(userId, cached);
    }
    return cached.client;
  }

  async function call(authorId, name, args) {
    try {
      const result = await clientFor(authorId).callTool(name, args);
      if (result.isError) {
        throw bridgeError("tool_error", `${name}: ${result.text || JSON.stringify(result.structured)}`);
      }
      return result.parsed;
    } catch (error) {
      if (error instanceof McpHttpError && (error.status === 401 || error.status === 403)) {
        clients.delete(String(authorId));
        throw bridgeError("link_expired", `Token do usuário ${authorId} recusado (HTTP ${error.status})`);
      }
      throw error;
    }
  }

  async function linkMember({ userId, mcpUrl, token }) {
    const client = createMcpClient({ url: mcpUrl, token, fetchImpl });
    try {
      const init = await client.initialize();
      const tools = await client.listTools();
      const names = (tools.tools ?? []).map((tool) => tool.name);
      for (const required of ["t3_thread_launch", "t3_thread_send", "t3_thread_wait", "t3_thread_read"]) {
        if (!names.includes(required)) {
          throw bridgeError("invalid_link", `O servidor em ${mcpUrl} não parece ser um T3 Code (falta ${required}).`);
        }
      }
      store.set(String(userId), {
        mcpUrl,
        token,
        label: init.serverInfo?.name ?? "T3 Code",
        server: init.serverInfo ?? null,
        toolsCount: names.length,
        linkedAt: new Date().toISOString(),
      });
      clients.set(String(userId), { client, token, mcpUrl });
      return { toolsCount: names.length, server: init.serverInfo ?? null };
    } catch (error) {
      if (error instanceof McpHttpError) {
        throw bridgeError(
          error.status === 401 || error.status === 403 ? "invalid_token" : "unreachable",
          `Servidor MCP respondeu HTTP ${error.status}`,
        );
      }
      if (error?.name === "TimeoutError" || error?.cause?.code === "ENOTFOUND" || error?.code === "ECONNREFUSED") {
        throw bridgeError("unreachable", `Não consegui alcançar ${mcpUrl}`);
      }
      throw error;
    }
  }

  async function waitForRun(authorId, threadId, runId) {
    const deadline = now() + maxWaitMs;
    let last;
    for (;;) {
      const args = { threadId, timeoutMs: Math.min(waitTimeoutMs, 45_000) };
      if (runId) args.runId = runId;
      last = await call(authorId, "t3_thread_wait", args);
      assertToolOk("t3_thread_wait", last);
      if (last.timedOut === false) return last;
      if (Array.isArray(last.pendingQuestionRequestIds) && last.pendingQuestionRequestIds.length > 0) return last;
      if (now() > deadline) return last;
    }
  }

  async function readFinalReply(authorId, threadId, runId) {
    const read = assertToolOk(
      "t3_thread_read",
      await call(authorId, "t3_thread_read", { threadId, view: "messages", limit: 50, runLimit: 5 }),
    );
    const items = Array.isArray(read.items) ? [...read.items].sort((a, b) => a.position - b.position) : [];
    let candidates = items.filter(
      (item) =>
        item.type === "assistant_message" &&
        typeof item.text === "string" &&
        item.text.trim().length > 0 &&
        item.status !== "running",
    );
    if (runId) {
      const sameRun = candidates.filter((item) => item.runId === runId);
      if (sameRun.length > 0) candidates = sameRun;
    }
    return {
      text: candidates.map((item) => item.text).join("\n"),
      thread: read.thread,
    };
  }

  async function finalize({ authorId, started, threadId, link, waited }) {
    const elapsed = Math.round(now() - started);
    const pending =
      Array.isArray(waited?.pendingQuestionRequestIds) && waited.pendingQuestionRequestIds.length > 0;
    if (pending) {
      return { code: 2, threadId, link, status: waited.status, ms: elapsed, runId: waited.runId ?? undefined };
    }
    if (waited?.timedOut === true) {
      throw bridgeError("timeout", `tempo esgotado aguardando o turno (thread ${threadId})`);
    }
    const { text } = await readFinalReply(authorId, threadId, waited?.runId);
    if (!text) {
      return { code: -1, threadId, link, status: waited?.status, error: "agente sem resposta de texto", ms: elapsed };
    }
    return {
      code: 0,
      threadId,
      link,
      reply: text,
      status: waited?.status ?? "completed",
      ms: elapsed,
      runId: waited?.runId ?? undefined,
    };
  }

  return {
    linkMember,
    async startThread({ authorId, prompt, title, projectId: projectOverride, clientRequestId }) {
      const started = now();
      const args = {
        projectId: projectOverride ?? projectId,
        title: (title ?? prompt).slice(0, 120) || "Discord",
        message: prompt,
        runtimeMode,
      };
      if (modelSelection) args.modelSelection = modelSelection;
      if (clientRequestId) args.clientRequestId = clientRequestId;
      const launch = assertToolOk("t3_thread_launch", await call(authorId, "t3_thread_launch", args));
      const waited = await waitForRun(authorId, launch.threadId, launch.runId);
      return finalize({ authorId, started, threadId: launch.threadId, link: launch.link, waited });
    },
    async sendToThread({ authorId, threadId, prompt }) {
      const started = now();
      const sent = assertToolOk(
        "t3_thread_send",
        await call(authorId, "t3_thread_send", { threadId, message: prompt, mode: "auto" }),
      );
      const waited = await waitForRun(authorId, threadId, sent.runId);
      return finalize({ authorId, started, threadId, link: sent.link, waited });
    },
  };
}
