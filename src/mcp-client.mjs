// Cliente MCP Streamable HTTP minimo (JSON-RPC 2.0) sem dependencias.
// Fala com o servidor `/mcp` do T3 Code (ou qualquer servidor MCP HTTP compativel).
// A sessao MCP (header MCP-Session-Id) e criada no initialize e reutilizada nas chamadas.

const DEFAULT_PROTOCOL = "2025-06-18";

async function readRpcResponse(response, expectedId) {
  const contentType = response.headers.get("content-type") ?? "";
  const text = await response.text();
  if (!text.trim()) return undefined;
  if (contentType.includes("text/event-stream")) {
    const events = text
      .split(/\r?\n\r?\n/)
      .map((block) =>
        block
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n"),
      )
      .filter(Boolean)
      .map((payload) => {
        try {
          return JSON.parse(payload);
        } catch {
          return undefined;
        }
      })
      .filter(Boolean);
    return events.find((event) => event.id === expectedId) ?? events.at(-1);
  }
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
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
}) {
  let sessionId;
  let nextId = 1;
  let initialized = false;

  async function post(method, params, { notification = false } = {}) {
    const id = notification ? undefined : nextId++;
    const headers = {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(sessionId ? { "MCP-Session-Id": sessionId, "MCP-Protocol-Version": protocolVersion } : {}),
    };
    const body = JSON.stringify({
      jsonrpc: "2.0",
      ...(notification ? {} : { id }),
      method,
      ...(params === undefined ? {} : { params }),
    });
    const response = await fetchImpl(url, {
      method: "POST",
      headers,
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const headerSession = response.headers.get("mcp-session-id");
    if (headerSession) sessionId = headerSession;
    if (notification) {
      if (!response.ok && response.status !== 202) {
        throw new McpHttpError(response.status, await response.text().catch(() => ""), url);
      }
      return undefined;
    }
    const message = await readRpcResponse(response, id);
    if (!response.ok) {
      throw new McpHttpError(response.status, message ?? (await response.text().catch(() => "")), url);
    }
    if (!message) throw new Error(`Resposta JSON-RPC vazia para ${method}`);
    if (message.error) {
      const error = new Error(`MCP ${method}: ${message.error.message ?? JSON.stringify(message.error)}`);
      error.rpc = message.error;
      throw error;
    }
    return message.result;
  }

  async function ensureInitialized() {
    if (initialized) return;
    const result = await post("initialize", {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: clientName, version: clientVersion },
    });
    initialized = true;
    await post("notifications/initialized", undefined, { notification: true });
    return result;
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
