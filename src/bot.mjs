// Nucleo do bot: recebe um evento MESSAGE_CREATE (simulado), roteia por author.id
// para o adaptador do T3 Code e devolve eventos de interaction no formato do Discord:
// defer -> (trabalho) -> editReply em chunks <= 2000 chars, efemero por padrao.
// Na superficie simulada o defer e um emit sincrono (nao e latencia de gateway).
//
// Concorrencia: mensagens da mesma chave de sessao sao serializadas (fila de
// promises) para nao criar duas threads. Thread morta (thread_gone) apaga o
// mapeamento e relanca uma vez. Re-link com outra URL/token descarta a thread
// antiga via linkVersion exposto pelo adapter.

import {
  INTERACTION_ACK_BUDGET_MS,
  chunkDiscordMessage,
  parseMentionEvent,
  sessionKey,
} from "./discord.mjs";

function defaultStore() {
  const threads = new Map();
  return {
    get(key) {
      return threads.get(key);
    },
    set(key, threadId) {
      threads.set(key, threadId);
    },
    delete(key) {
      return threads.delete(key);
    },
  };
}

const USER_MESSAGES = {
  not_linked:
    "Você ainda não conectou seu agente do T3 Code. Manda `/link <url-mcp> <token>` no meu DM que eu salvo o seu.",
  link_expired:
    "Seu link do T3 Code expirou ou foi revogado (401). Roda de novo `/link` no meu DM com a URL e um token novo.",
  thread_gone:
    "A conversa anterior não existe mais no seu ambiente T3 Code. Manda a mensagem de novo que eu começo uma conversa nova.",
};

function failureMessage(error) {
  const code = typeof error?.code === "string" ? error.code : undefined;
  if (code && USER_MESSAGES[code]) return USER_MESSAGES[code];
  return `Falha ao falar com o agente (${error?.message ?? String(error)}).`;
}

function adapterLinkVersion(adapter, authorId) {
  try {
    return typeof adapter?.linkVersionFor === "function" ? adapter.linkVersionFor(authorId) : undefined;
  } catch {
    return undefined;
  }
}

/** Bloqueio por pergunta do agente vira o mesmo aviso de decisão (code 2). */
function awaitingInputResult(error, fallbackThreadId) {
  if (error?.code !== "awaiting_input") return undefined;
  return { code: 2, threadId: error.threadId ?? fallbackThreadId, ms: 0 };
}

export function createBot({
  adapter,
  botUser,
  store = defaultStore(),
  project,
  ephemeral = true,
  now = () => performance.now(),
}) {
  const tails = new Map(); // sessionKey -> promessa cauda da fila (nunca rejeita)
  const linkVersions = new Map(); // sessionKey -> ultimo linkVersion visto

  function enqueue(key, task) {
    const previous = tails.get(key) ?? Promise.resolve();
    const current = previous.then(
      () => task(),
      () => task(),
    );
    const tail = current.then(
      () => {},
      () => {},
    );
    tails.set(key, tail);
    tail.finally(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
    return current;
  }

  function deleteThread(key) {
    if (typeof store.delete === "function") store.delete(key);
    else store.set(key, undefined);
  }

  return {
    /**
     * @returns {Promise<{ignored?: string, events: Array<object>}>}
     * events sao emitidos em ordem: defer -> editReply (1..N).
     */
    async handleMessage(message, emit = () => {}) {
      const events = [];
      const push = (event) => {
        events.push(event);
        emit(event);
      };

      const parsed = parseMentionEvent(message, botUser.id);
      if (!parsed.accepted) return { ignored: parsed.reason, events };

      // Acknowledge imediato (o Discord exige < 3 s). O trabalho do agente continua.
      // No simulado isto e apenas o emit sincrono abaixo, nao latencia de gateway.
      push({
        type: "deferReply",
        ephemeral,
        atMs: now() - (message.__receivedAt ?? now()),
        withinBudget: now() - (message.__receivedAt ?? now()) < INTERACTION_ACK_BUDGET_MS,
      });

      const key = sessionKey(message);
      const title = parsed.prompt.slice(0, 80);
      const authorId = message.author.id;

      // Fila por AUTOR: o mesmo token/ambiente nao roda dois turnos ao mesmo tempo,
      // mesmo que a pessoa fale em canais diferentes. O mapa de threads segue por sessao.
      return enqueue(authorId, async () => {
        // Re-link (URL/token novos) invalida a thread criada no ambiente antigo.
        const version = adapterLinkVersion(adapter, authorId);
        const seenVersion = linkVersions.get(key);
        if (version !== undefined && seenVersion !== undefined && seenVersion !== version) {
          deleteThread(key);
        }
        if (version !== undefined) linkVersions.set(key, version);

        const existing = store.get(key);
        let result;
        let failure;
        try {
          result = existing
            ? await adapter.sendToThread({ threadId: existing, prompt: parsed.prompt, authorId, message })
            : await adapter.startThread({ project, prompt: parsed.prompt, title, authorId, message });
          if (result?.threadId) store.set(key, result.threadId);
        } catch (error) {
          const awaiting = awaitingInputResult(error, existing);
          if (awaiting) {
            result = awaiting;
            if (error?.threadId) store.set(key, error.threadId);
          } else if (error?.code === "thread_gone") {
            deleteThread(key);
            try {
              result = await adapter.startThread({ project, prompt: parsed.prompt, title, authorId, message });
              if (result?.threadId) store.set(key, result.threadId);
            } catch (retryError) {
              const retryAwaiting = awaitingInputResult(retryError, existing);
              if (retryAwaiting) {
                result = retryAwaiting;
                if (retryError?.threadId) store.set(key, retryError.threadId);
              } else {
                failure = failureMessage(retryError);
                result = { code: -1, ms: 0 };
                if (retryError?.threadId && retryError.code !== "thread_gone") store.set(key, retryError.threadId);
              }
            }
          } else {
            failure = failureMessage(error);
            result = { code: -1, ms: 0 };
            if (error?.threadId) store.set(key, error.threadId);
          }
        }

        const ok =
          failure === undefined &&
          result.code === 0 &&
          typeof result.reply === "string" &&
          result.reply.trim().length > 0;
        const text =
          failure ??
          (ok
            ? result.reply
            : result.code === 2
              ? `O agente pediu uma decisão (aguardando input). Responda ou aprove no seu app T3 Code (thread=${result.threadId ?? existing ?? "?"}).`
              : `Falha ao falar com o agente (code=${result.code}${result.error ? `, ${result.error}` : ""}).`);

        const chunks = chunkDiscordMessage(text);
        chunks.forEach((chunk, i) => {
          push({
            type: "editReply",
            ephemeral,
            chunk: i + 1,
            totalChunks: chunks.length,
            content: chunk,
            threadId: result.threadId ?? existing,
            agentMs: result.ms,
            status: ok ? "ok" : "error",
          });
        });
        return { events, ignored: undefined };
      });
    },
  };
}
