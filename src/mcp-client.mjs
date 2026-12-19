// Cliente MCP Streamable HTTP minimo (JSON-RPC 2.0) sem dependencias.
// Fala com o servidor `/mcp` do T3 Code (ou qualquer servidor MCP HTTP compativel).
// A sessao MCP (header MCP-Session-Id) e criada no initialize e reutilizada nas chamadas.

const DEFAULT_PROTOCOL = "2025-06-18";

function parseSseBlock(block) {
  const payload = block
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trimStart())
    .join("\n")
    .trim();
  if (!payload) return undefined;
  try {
    return JSON.parse(payload);
  } catch {
    return undefined;
  }
}

function parseSseText(text) {
  return text
    .split(/\r\n\r\n|\n\n/)
    .map(parseSseBlock)
    .filter(Boolean);
}

/**
 * Le o stream SSE incrementalmente ate o evento com o id esperado, sem
 * esperar o servidor fechar a conexao. Cancela o reader ao encontrar.
 */
async function readSseEvent(response, expectedId) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const drain = (flush) => {
    const events = [];
    let rest = buffer;
    for (;;) {
      const match = /\r\n\r\n|\n\n/.exec(rest);
      if (!match) break;
      const event = parseSseBlock(rest.slice(0, match.index));
      if (event) events.push(event);
      rest = rest.slice(match.index + match[0].length);
    }
    if (flush && rest.trim()) {
      const event = parseSseBlock(rest);
      if (event) events.push(event);
      rest = "";
    }
    buffer = rest;
    return events;
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const found = drain(false).find((event) => event.id === expectedId);
      if (found) {
        await reader.cancel().catch(() => {});
        return found;
      }
    }
    buffer += decoder.decode();
    const found = drain(true).find((event) => event.id === expectedId);
    if (found) return found;
    // Nunca aceita o ultimo evento qualquer: a resposta tem que ser do id esperado.
    throw new Error(`MCP SSE: resposta sem id ${expectedId}`);
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // reader ja liberado/cancelado
    }
  }
}

/**
 * Le o corpo de uma resposta de erro sem depender de achar um id e sem
 * bloquear num stream SSE aberto: timeout curto + limite de bytes.
 */
async function readErrorBody(response, { timeoutMs = 1000, maxChars = 4000 } = {}) {
  const reader = response.body?.getReader?.();
  if (!reader) {
    try {
      return await response.text();
    } catch {
      return "";
    }
  }
  const decoder = new TextDecoder();
  let text = "";
  try {
    for (;;) {
      const chunk = await Promise.race([
        reader.read(),
        new Promise((resolve) => {
          const timer = setTimeout(() => resolve({ timeout: true }), timeoutMs);
          timer.unref?.();
        }),
      ]);
      if (chunk.timeout || chunk.done) break;
      text += decoder.decode(chunk.value, { stream: true });
      if (text.length >= maxChars) break;
    }
    text += decoder.decode();
  } catch {
    // corpo de erro e best-effort
  } finally {
    try {
      await reader.cancel();
    } catch {
      // stream ja fechado
    }
    try {
      reader.releaseLock();
    } catch {
      // reader ja liberado
    }
  }
  return text;
}

export class McpHttpError extends Error {
  constructor(status, body, url) {
    super(`HTTP ${status} em ${url}`);
    this.name = "McpHttpError";
    this.status = status;
    this.body = body;
    this.url = url;
  }
}

export function createMcpClient({
  url,
  token,
  fetchImpl = fetch,
  clientName = "discord-agent-bridge",
  clientVersion = "0.1.0",
  protocolVersion = DEFAULT_PROTOCOL,
  timeoutMs = 60_000,
  redirect = "error",
} = {}) {
  let sessionId;
  let nextId = 1;
  let initialized = false;
  let initResult;
  let initPromise;

  function isSessionExpiredError(error) {
    if (error instanceof McpHttpError && error.status === 404) return true;
    const text = [error?.message, error?.body, error?.rpc ? JSON.stringify(error.rpc) : ""]
      .filter(Boolean)
      .join(" ");
    return /mcp-session-id/i.test(text) && /(required|missing|expired|invalid|unknown)/i.test(text);
  }

  async function postOnce(method, params, { notification = false } = {}) {
    const id = notification ? undefined : nextId++;
    const isInitialize = method === "initialize";
    const headers = {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      // initialize abre a sessao: nunca manda MCP-Session-Id/Protocol-Version antigos.
      ...(sessionId && !isInitialize
        ? { "MCP-Session-Id": sessionId, "MCP-Protocol-Version": protocolVersion }
        : {}),
    };
    const body = JSON.stringify({
      jsonrpc: "2.0",
      ...(notification ? {} : { id }),
      method,
      ...(params === undefined ? {} : { params }),
    });
    const init = {
      method: "POST",
      headers,
      body,
      signal: AbortSignal.timeout(timeoutMs),
    };
    if (redirect !== undefined) init.redirect = redirect;
    const response = await fetchImpl(url, init);
    const headerSession = response.headers.get("mcp-session-id");
    if (headerSession) sessionId = headerSession;

    // Erro HTTP ANTES de ler SSE como resposta: um 401/404 com content-type SSE
    // vira McpHttpError(status) imediatamente (adapter mapeia link_expired; 404
    // dispara o retry de sessao), sem esperar id nem stream aberto.
    if (!response.ok) {
      throw new McpHttpError(response.status, await readErrorBody(response), url);
    }
    if (notification) return undefined;

    const contentType = response.headers.get("content-type") ?? "";
    const isSse = contentType.includes("text/event-stream");
    let message;
    let rawBody = "";
    if (isSse && typeof response.body?.getReader === "function") {
      message = await readSseEvent(response, id);
    } else {
      rawBody = await response.text().catch(() => "");
      if (rawBody.trim()) {
        if (isSse) {
          const events = parseSseText(rawBody);
          message = events.find((event) => event.id === id) ?? events.at(-1);
        } else {
          try {
            message = JSON.parse(rawBody);
          } catch {
            message = undefined;
          }
        }
      }
    }
    if (!message) throw new Error(`Resposta JSON-RPC vazia para ${method}`);
    if (message.id === undefined || String(message.id) !== String(id)) {
      throw new Error(`MCP ${method}: resposta com id ${message.id} (esperado ${id})`);
    }
    if (message.error) {
      const error = new Error(`MCP ${method}: ${message.error.message ?? JSON.stringify(message.error)}`);
      error.rpc = message.error;
      throw error;
    }
    return message.result;
  }

  let refreshPromise;

  /**
   * Single-flight do refresh de sessao: o primeiro caller reseta e
   * reinicializa; os concorrentes aguardam a MESMA promise. Em erro a promise
   * e limpa, permitindo um retry futuro.
   */
  async function refreshSession() {
    if (!refreshPromise) {
      sessionId = undefined;
      initialized = false;
      initResult = undefined;
      initPromise = undefined;
      refreshPromise = (async () => {
        await ensureInitialized();
      })().finally(() => {
        refreshPromise = undefined;
      });
    }
    return refreshPromise;
  }

  async function post(method, params, options = {}) {
    const used = sessionId;
    try {
      return await postOnce(method, params, options);
    } catch (error) {
      if (options.notification || method === "initialize" || !isSessionExpiredError(error)) throw error;
      // Sessao expirada (restart do servidor): renova UMA vez e repete.
      if (refreshPromise) {
        await refreshPromise;
        return postOnce(method, params, options);
      }
      // Outro caller ja renovou (a sessao mudou desde a usada): so repete.
      if (initialized && sessionId !== used) {
        return postOnce(method, params, options);
      }
      await refreshSession();
      return postOnce(method, params, options);
    }
  }

  async function ensureInitialized() {
    if (initialized) return initResult;
    // Chamadas concorrentes compartilham UM initialize; erro limpa para permitir retry.
    if (!initPromise) {
      initPromise = (async () => {
        const result = await postOnce("initialize", {
          protocolVersion,
          capabilities: {},
          clientInfo: { name: clientName, version: clientVersion },
        });
        await postOnce("notifications/initialized", undefined, { notification: true });
        initialized = true;
        initResult = result;
        return result;
      })();
    }
    try {
      return await initPromise;
    } catch (error) {
      // Erro no initialize/notificacao: descarta a sessao aberta pela tentativa
      // para o retry nao reenviar MCP-Session-Id antigo.
      initPromise = undefined;
      sessionId = undefined;
      initResult = undefined;
      throw error;
    }
  }

  return {
    get sessionId() {
      return sessionId;
    },
    initialize: ensureInitialized,
    async listTools() {
      await ensureInitialized();
      return post("tools/list", {});
    },
    async callTool(name, args = {}) {
      await ensureInitialized();
      const result = await post("tools/call", { name, arguments: args });
      const structured = result?.structuredContent;
      const text = result?.content
        ?.filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("\n");
      let parsed = structured;
      if (parsed === undefined && typeof text === "string" && text.length > 0) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = text;
        }
      }
      return { isError: result?.isError === true, structured, text, parsed };
    },
  };
}
