// Adaptador real: fala MCP Streamable HTTP com o ambiente T3 Code de CADA membro
// (url + token guardados no LinkStore por discord_user_id) e usa as ferramentas
// t3_thread_launch / t3_thread_send / t3_thread_wait / t3_thread_read.
// O bot nunca aprova nada: solicita threads em approval-required, mas o teto
// efetivo e o do token emitido pelo membro (imposto pelo servidor dele).
//
// Leitura: maxCharsPerItem 20000 e, se o item vier truncado, continua via
// itemId + textOffset (ate 5 paginas extras). A resposta final e o ultimo
// assistant_message concluido DO run; sem item do run, nao usa runs antigos.
// Aprovacao pendente: t3_thread_wait so acorda para user_input; a cada fatia
// com timedOut, relê a thread e detecta pendingRequestCount > 0 -> code 2.

import { createHash } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { createMcpClient, McpHttpError } from "./mcp-client.mjs";
import {
  DEFAULT_ALLOWED_MCP_HOSTS,
  allowedHostsFromEnv,
  isPrivateOrLoopbackHost,
  parseAllowedHosts,
  validateMcpUrl,
} from "./link-command.mjs";

const MAX_CONTINUATION_PAGES = 5;
const MAX_CHARS_PER_ITEM = 20_000;

function bridgeError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function isThreadGoneText(text) {
  return /thread_not_found|thread not found|not found in project|archived and cannot receive messages/i.test(
    String(text ?? ""),
  );
}

function isQuestionBlockText(text) {
  return /waiting on a question|blocked by (a )?question/i.test(String(text ?? ""));
}

/**
 * Classifica falhas do T3 que precisam de tratamento no bot:
 * - pergunta pendente bloqueando o send -> awaiting_input (bot mostra code 2 amigavel)
 * - thread inexistente/arquivada/nao-sendable -> thread_gone (bot relanca 1x)
 * O T3 manda {code,message} em JSON no texto da falha; a classificacao usa
 * structuredContent.code e/ou o texto (o code nem sempre sobrevive ao resultado).
 */
function threadFailureFrom({ code, text, threadId } = {}) {
  const message = String(text ?? "");
  if (isQuestionBlockText(message)) {
    const error = bridgeError("awaiting_input", `O agente aguarda uma resposta: ${message}`);
    if (threadId) error.threadId = threadId;
    return error;
  }
  if (code === "thread_not_found" || isThreadGoneText(message)) {
    const error = bridgeError("thread_gone", `thread inexistente ou arquivada (${message || code})`);
    if (threadId) error.threadId = threadId;
    return error;
  }
  if (code === "thread_not_sendable") {
    const error = bridgeError("thread_gone", `thread nao pode receber mensagens (${message || code})`);
    if (threadId) error.threadId = threadId;
    return error;
  }
  return undefined;
}

function assertToolOk(name, parsed) {
  if (parsed === undefined || parsed === null) {
    throw bridgeError("tool_error", `${name}: resposta vazia do T3`);
  }
  if (typeof parsed === "object" && parsed.threadId === undefined && (parsed.code || parsed._tag || parsed.message)) {
    const failure = threadFailureFrom({ code: parsed.code, text: parsed.message ?? parsed.code });
    if (failure) throw failure;
    throw bridgeError("tool_error", `${name}: ${parsed.message ?? parsed.code ?? JSON.stringify(parsed)}`);
  }
  return parsed;
}

function linkFingerprint(mcpUrl, token) {
  return createHash("sha256").update(`${mcpUrl}\0${token}`).digest("hex").slice(0, 32);
}

export function createMcpBridgeAdapter({
  store,
  fetchImpl,
  projectId,
  modelSelection,
  runtimeMode = "approval-required",
  waitTimeoutMs = 45_000,
  maxWaitMs = 10 * 60_000,
  allowedMcpHosts,
  lookupImpl,
  now = () => performance.now(),
} = {}) {
  if (!store) throw new Error("createMcpBridgeAdapter exige store");
  if (!projectId) throw new Error("createMcpBridgeAdapter exige projectId");
  const transportFetch = fetchImpl ?? globalThis.fetch;
  const injectedFetch = fetchImpl !== undefined && fetchImpl !== null;
  const resolver = lookupImpl ?? dnsLookup;
  // Em producao (fetch real) sempre resolve o host; com fetch injetado so quando
  // o teste injeta lookupImpl (os testes atuais usam hosts fake sem DNS).
  const shouldResolveHost = !injectedFetch || lookupImpl !== undefined;
  const clients = new Map(); // userId -> { client, token, mcpUrl }

  function assertLinkUrlAllowed(mcpUrl) {
    let policy;
    if (allowedMcpHosts !== undefined) {
      policy = parseAllowedHosts(allowedMcpHosts) ?? [];
    } else {
      const fromEnv = allowedHostsFromEnv();
      // Sem transporte injetado (fetch real), o default e restrito a *.t3coderelay.com.
      // Com fetch injetado pelo operador e sem allowlist configurada, vale apenas o
      // bloqueio de faixas privadas (o transporte injetado nao faz rede real).
      policy = fromEnv ?? (injectedFetch ? null : [...DEFAULT_ALLOWED_MCP_HOSTS]);
    }
    const validated =
      policy === null
        ? validateMcpUrl(mcpUrl, { allowAnyPublicHost: true })
        : validateMcpUrl(mcpUrl, { allowedHosts: policy });
    if (!validated.ok) {
      throw bridgeError(
        "url_not_allowed",
        `URL MCP nao permitida: ${mcpUrl} (padrao: *.t3coderelay.com; defina BRIDGE_ALLOWED_MCP_HOSTS para liberar outro host).`,
      );
    }
    return validated.url.toString();
  }

  /**
   * Anti DNS-rebinding: no caminho real, o host publico da allowlist precisa
   * resolver apenas para IPs publicos. Host literal privado/loopback ja foi
   * decidido pela allowlist exata no validateMcpUrl.
   */
  async function assertHostResolvesPublic(mcpUrl) {
    if (!shouldResolveHost) return;
    let hostname = new URL(mcpUrl).hostname;
    if (hostname.startsWith("[") && hostname.endsWith("]")) hostname = hostname.slice(1, -1);
    if (isPrivateOrLoopbackHost(hostname)) return;
    let resolved;
    try {
      resolved = await resolver(hostname, { all: true });
    } catch (error) {
      throw bridgeError("unreachable", `Nao consegui resolver ${hostname}: ${error?.message ?? error}`);
    }
    const addresses = Array.isArray(resolved) ? resolved : [resolved];
    for (const entry of addresses) {
      const address = typeof entry === "string" ? entry : entry?.address;
      if (isPrivateOrLoopbackHost(address)) {
        throw bridgeError(
          "url_not_allowed",
          `Host ${hostname} resolve para ${address} (privado/loopback): recusado.`,
        );
      }
    }
  }

  function linkVersionFor(authorId) {
    const link = store.get(String(authorId));
    if (!link) return undefined;
    if (typeof link.linkVersion === "string" && link.linkVersion) return link.linkVersion;
    return linkFingerprint(link.mcpUrl, link.token);
  }

  async function clientFor(authorId) {
    const userId = String(authorId);
    const link = store.get(userId);
    if (!link) throw bridgeError("not_linked", `Usuário ${userId} sem agente vinculado`);
    const validatedUrl = assertLinkUrlAllowed(link.mcpUrl);
    // Revalida o DNS a cada uso (nao so no /link): o host pode ter mudado desde o vinculo.
    await assertHostResolvesPublic(validatedUrl);
    let cached = clients.get(userId);
    if (!cached || cached.token !== link.token || cached.mcpUrl !== link.mcpUrl) {
      cached = {
        client: createMcpClient({
          url: validatedUrl,
          token: link.token,
          fetchImpl: transportFetch,
          timeoutMs: waitTimeoutMs + 15_000,
          redirect: "error",
        }),
        token: link.token,
        mcpUrl: link.mcpUrl,
      };
      clients.set(userId, cached);
    }
    return cached.client;
  }

  async function call(authorId, name, args) {
    try {
      const client = await clientFor(authorId);
      const result = await client.callTool(name, args);
      if (result.isError) {
        const text = result.text || JSON.stringify(result.structured ?? result.parsed ?? "");
        const failure = threadFailureFrom({
          code: result.structured?.code ?? result.parsed?.code,
          text,
          threadId: args?.threadId,
        });
        if (failure) throw failure;
        throw bridgeError("tool_error", `${name}: ${text}`);
      }
      const parsedText =
        typeof result.parsed === "string" ? result.parsed : (result.parsed?.message ?? result.parsed?.code);
      const parsedFailure = threadFailureFrom({
        code: result.parsed?.code,
        text: parsedText,
        threadId: args?.threadId,
      });
      if (parsedFailure) throw parsedFailure;
      return result.parsed;
    } catch (error) {
      if (error instanceof McpHttpError && (error.status === 401 || error.status === 403)) {
        clients.delete(String(authorId));
        const wrapped = bridgeError("link_expired", `Token do usuário ${authorId} recusado (HTTP ${error.status})`);
        if (args?.threadId) wrapped.threadId = args.threadId;
        throw wrapped;
      }
      throw error;
    }
  }

  async function linkMember({ userId, mcpUrl, token }) {
    const validatedUrl = assertLinkUrlAllowed(mcpUrl);
    await assertHostResolvesPublic(validatedUrl);
    const client = createMcpClient({ url: validatedUrl, token, fetchImpl: transportFetch, redirect: "error" });
    try {
      const init = await client.initialize();
      const tools = await client.listTools();
      const names = (tools.tools ?? []).map((tool) => tool.name);
      for (const required of ["t3_thread_launch", "t3_thread_send", "t3_thread_wait", "t3_thread_read"]) {
        if (!names.includes(required)) {
          throw bridgeError("invalid_link", `O servidor em ${mcpUrl} não parece ser um T3 Code (falta ${required}).`);
        }
      }
      const linkVersion = linkFingerprint(validatedUrl, token);
      store.set(String(userId), {
        mcpUrl: validatedUrl,
        token,
        label: init.serverInfo?.name ?? "T3 Code",
        server: init.serverInfo ?? null,
        toolsCount: names.length,
        linkedAt: new Date().toISOString(),
        linkVersion,
      });
      clients.set(String(userId), { client, token, mcpUrl: validatedUrl });
      return { toolsCount: names.length, server: init.serverInfo ?? null, linkVersion };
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

  async function probePendingThread(authorId, threadId) {
    try {
      const read = assertToolOk(
        "t3_thread_read",
        await call(authorId, "t3_thread_read", {
          threadId,
          view: "messages",
          limit: 1,
          maxCharsPerItem: MAX_CHARS_PER_ITEM,
        }),
      );
      return read?.thread ?? null;
    } catch (error) {
      if (["thread_gone", "link_expired", "not_linked", "url_not_allowed"].includes(error?.code)) throw error;
      return null;
    }
  }

  function hasPending(thread) {
    if (!thread) return false;
    if ((thread.pendingRequestCount ?? 0) > 0) return true;
    return Array.isArray(thread.pendingQuestionRequestIds) && thread.pendingQuestionRequestIds.length > 0;
  }

  async function waitForRun(authorId, threadId, runId) {
    const deadline = now() + maxWaitMs;
    let last;
    for (;;) {
      const args = { threadId, timeoutMs: Math.min(waitTimeoutMs, 45_000) };
      if (runId) args.runId = runId;
      last = assertToolOk("t3_thread_wait", await call(authorId, "t3_thread_wait", args));
      if (Array.isArray(last.pendingQuestionRequestIds) && last.pendingQuestionRequestIds.length > 0) return last;
      if (last.timedOut === false) return last;
      // Fatia esgotada: aprovacao de permissao nao acorda o wait. Rele a thread:
      // pendingRequestCount > 0 sem fim do turno = aguardando decisao no app T3.
      const thread = await probePendingThread(authorId, threadId);
      if (hasPending(thread)) {
        return {
          ...last,
          pendingApproval: true,
          pendingRequestCount: thread.pendingRequestCount ?? 0,
          pendingQuestionRequestIds: thread.pendingQuestionRequestIds ?? last.pendingQuestionRequestIds,
        };
      }
      if (now() > deadline) return last;
    }
  }

  async function fetchContinuationText(authorId, threadId, item) {
    let text = typeof item.text === "string" ? item.text : "";
    let current = item;
    let pages = 0;
    while (current?.textTruncated === true && current.nextTextOffset != null && pages < MAX_CONTINUATION_PAGES) {
      const itemId = current.itemId ?? item.itemId;
      if (!itemId) break;
      const offset = current.nextTextOffset;
      const page = assertToolOk(
        "t3_thread_read",
        await call(authorId, "t3_thread_read", {
          threadId,
          itemId,
          textOffset: offset,
          view: "messages",
          limit: 50,
          maxCharsPerItem: MAX_CHARS_PER_ITEM,
        }),
      );
      const items = Array.isArray(page.items) ? page.items : [];
      const next = items.find((candidate) => candidate.itemId === itemId) ?? items[0];
      if (!next || typeof next.text !== "string") break;
      text += next.text;
      current = next;
      pages += 1;
      if (current.textTruncated === true && current.nextTextOffset != null && current.nextTextOffset <= offset) break;
    }
    return text;
  }

  async function readFinalReply(authorId, threadId, runId) {
    const read = assertToolOk(
      "t3_thread_read",
      await call(authorId, "t3_thread_read", {
        threadId,
        view: "messages",
        limit: 50,
        runLimit: 5,
        maxCharsPerItem: MAX_CHARS_PER_ITEM,
      }),
    );
    const items = Array.isArray(read.items)
      ? [...read.items].sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
      : [];
    const candidates = items.filter(
      (item) =>
        item.type === "assistant_message" &&
        item.status === "completed" &&
        typeof item.text === "string" &&
        item.text.trim().length > 0,
    );
    // Sem runId confiavel nao da para saber de qual run e o texto: nunca escolhe
    // um item arbitrario (o ultimo completed pode ser de um run antigo).
    if (!runId) return { text: "", thread: read.thread };
    const sameRun = candidates.filter((item) => item.runId === runId);
    // Nunca cai para runs antigos: sem item do run atual, nao ha resposta final.
    if (sameRun.length === 0) return { text: "", thread: read.thread };
    const chosen = sameRun.at(-1);
    const text = chosen.textTruncated ? await fetchContinuationText(authorId, threadId, chosen) : chosen.text;
    return { text, thread: read.thread };
  }

  async function finalize({ authorId, started, threadId, link, waited, knownRunId }) {
    const elapsed = Math.round(now() - started);
    const status = waited?.status;
    // Contrato admite runId null (NullOr(RunId)): normaliza para undefined.
    const waitedRunId = waited?.runId ?? undefined;
    const known = knownRunId ?? undefined;
    // runId do wait divergindo do launch/send indica leitura do run errado: nunca
    // entrega texto de outro run como resposta.
    if (known !== undefined && waitedRunId !== undefined && waitedRunId !== known) {
      return {
        code: -1,
        threadId,
        link,
        status,
        error: `runId divergente (wait: ${waitedRunId}, launch/send: ${known})`,
        ms: elapsed,
      };
    }
    const runId = known ?? waitedRunId;
    // Run que terminou mal nunca vira sucesso com texto parcial/antigo.
    if (status === "failed" || status === "cancelled" || status === "interrupted" || status === "error") {
      return { code: -1, threadId, link, status, error: `run ${status}`, ms: elapsed };
    }
    const pendingQuestion =
      Array.isArray(waited?.pendingQuestionRequestIds) && waited.pendingQuestionRequestIds.length > 0;
    if (pendingQuestion || waited?.pendingApproval || status === "waiting") {
      return {
        code: 2,
        threadId,
        link,
        status,
        ms: elapsed,
        runId,
        pendingRequestCount: waited.pendingRequestCount ?? undefined,
      };
    }
    if (waited?.timedOut === true) {
      const error = bridgeError("timeout", `tempo esgotado aguardando o turno (thread ${threadId})`);
      error.threadId = threadId;
      throw error;
    }
    const { text, thread } = await readFinalReply(authorId, threadId, runId);
    // Pendencia no thread vence ate texto: o membro precisa responder/aprovar
    // no app T3 antes de qualquer resposta ser tratada como final.
    if (hasPending(thread)) {
      return { code: 2, threadId, link, status, ms: elapsed, runId };
    }
    if (!text) {
      if (!runId) {
        return { code: -1, threadId, link, status, error: "sem runId para identificar a resposta", ms: elapsed };
      }
      return { code: -1, threadId, link, status, error: "agente sem resposta de texto", ms: elapsed };
    }
    const effectiveStatus = status ?? "completed";
    // So um run completed pode virar code 0: running/pending/idle com texto = incompleto.
    if (effectiveStatus !== "completed") {
      return { code: -1, threadId, link, status: effectiveStatus, error: `run ${effectiveStatus}`, ms: elapsed };
    }
    return {
      code: 0,
      threadId,
      link,
      reply: text,
      status: effectiveStatus,
      ms: elapsed,
      runId,
    };
  }

  function attachThreadId(error, threadId) {
    if (error && typeof error === "object" && threadId && error.threadId === undefined) {
      error.threadId = threadId;
    }
    return error;
  }

  return {
    linkMember,
    linkVersionFor,
    async startThread({ authorId, prompt, title, projectId: projectOverride, clientRequestId }) {
      const started = now();
      let threadId;
      try {
        const args = {
          projectId: projectOverride ?? projectId,
          title: (title ?? prompt).slice(0, 120) || "Discord",
          message: prompt,
          runtimeMode,
        };
        if (modelSelection) args.modelSelection = modelSelection;
        if (clientRequestId) args.clientRequestId = clientRequestId;
        const launch = assertToolOk("t3_thread_launch", await call(authorId, "t3_thread_launch", args));
        threadId = launch.threadId;
        const waited = await waitForRun(authorId, launch.threadId, launch.runId);
        return await finalize({ authorId, started, threadId: launch.threadId, link: launch.link, waited, knownRunId: launch.runId });
      } catch (error) {
        throw attachThreadId(error, threadId);
      }
    },
    async sendToThread({ authorId, threadId, prompt }) {
      const started = now();
      try {
        const sent = assertToolOk(
          "t3_thread_send",
          await call(authorId, "t3_thread_send", { threadId, message: prompt, mode: "auto" }),
        );
        const waited = await waitForRun(authorId, threadId, sent.runId);
        return await finalize({ authorId, started, threadId, link: sent.link, waited, knownRunId: sent.runId });
      } catch (error) {
        throw attachThreadId(error, threadId);
      }
    },
  };
}
