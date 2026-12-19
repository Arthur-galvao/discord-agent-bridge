// Regras observaveis da superficie do Discord usadas pela prova local.
// O gateway real (discord.js) nao e usado aqui: os eventos tem o formato minimo
// de MESSAGE_CREATE e as respostas seguem as regras de interaction do Discord.

export const DISCORD_MESSAGE_LIMIT = 2000;
export const INTERACTION_ACK_BUDGET_MS = 3000;

export function mentionPattern(botUserId) {
  return new RegExp(`<@!?${String(botUserId).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}>`, "g");
}

/** Interpreta uma mensagem como um comando dirigido ao bot. */
export function parseMentionEvent(message, botUserId) {
  if (message.author?.bot) return { accepted: false, reason: "author_is_bot" };
  const pattern = mentionPattern(botUserId);
  if (!pattern.test(message.content ?? "")) return { accepted: false, reason: "not_mentioned" };
  // Preserva quebras de linha (blocos de codigo/paragrafos); colapsa so espacos/tabs.
  const prompt = String(message.content ?? "")
    .replace(pattern, " ")
    .replace(/[ \t]+/g, " ")
    .trim();
  if (!prompt) return { accepted: false, reason: "empty_prompt" };
  return { accepted: true, prompt };
}

/**
 * Divide a resposta em mensagens <= 2000 chars, como o Discord exige.
 * Prefere quebrar em newline/espaco para nao cortar palavra no meio.
 */
export function chunkDiscordMessage(text, limit = DISCORD_MESSAGE_LIMIT) {
  const clean = String(text ?? "").replace(/\r\n/g, "\n");
  if (clean.length === 0) return [""];
  const chunks = [];
  let rest = clean;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf("\n", limit);
    if (cut < Math.floor(limit * 0.5)) cut = rest.lastIndexOf(" ", limit);
    if (cut < Math.floor(limit * 0.5)) cut = limit;
    const piece = rest.slice(0, cut).trimEnd();
    // Sobra so separador/quebra: nao empurra chunk vazio.
    if (piece.length > 0) chunks.push(piece);
    rest = rest.slice(cut).replace(/^\n/, "").trimStart();
  }
  if (rest.length > 0) chunks.push(rest);
  if (chunks.length === 0) chunks.push("");
  return chunks;
}

/** Chave de sessao: cada usuario tem a propria conversa por canal/servidor. */
export function sessionKey(message) {
  return `${message.guildId ?? "dm"}:${message.channelId}:${message.author.id}`;
}
