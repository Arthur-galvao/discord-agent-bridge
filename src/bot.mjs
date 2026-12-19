// Nucleo do bot: recebe um evento MESSAGE_CREATE (simulado), roteia por author.id
// para o adaptador do T3 Code e devolve eventos de interaction no formato do Discord:
// defer -> (trabalho) -> editReply em chunks <= 2000 chars, efemero por padrao.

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
  };
}

const USER_MESSAGES = {
  not_linked:
    "Você ainda não conectou seu agente do T3 Code. Manda `/link <url-mcp> <token>` no meu DM que eu salvo o seu.",
  link_expired:
    "Seu link do T3 Code expirou ou foi revogado (401). Roda de novo `/link` no meu DM com a URL e um token novo.",
};

function failureMessage(error) {
  const code = typeof error?.code === "string" ? error.code : undefined;
  if (code && USER_MESSAGES[code]) return USER_MESSAGES[code];
  return `Falha ao falar com o agente (${error?.message ?? String(error)}).`;
}

export function createBot({
  adapter,
  botUser,
  store = defaultStore(),
  project,
  ephemeral = true,
  now = () => performance.now(),
}) {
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
      push({
        type: "deferReply",
        ephemeral,
        atMs: now() - (message.__receivedAt ?? now()),
        withinBudget: now() - (message.__receivedAt ?? now()) < INTERACTION_ACK_BUDGET_MS,
      });

      const key = sessionKey(message);
      const existing = store.get(key);
      const title = parsed.prompt.slice(0, 80);
      const authorId = message.author.id;
      let result;
      let failure;
      try {
        result = existing
          ? await adapter.sendToThread({
              threadId: existing,
              prompt: parsed.prompt,
              authorId,
              message,
            })
          : await adapter.startThread({
              project,
              prompt: parsed.prompt,
              title,
              authorId,
              message,
            });
        if (!existing && result.threadId) store.set(key, result.threadId);
      } catch (error) {
        failure = failureMessage(error);
        result = { code: -1, ms: 0 };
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
            ? `O agente pediu uma decisão (aguardando input). thread=${result.threadId ?? existing ?? "?"}`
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
    },
  };
}
