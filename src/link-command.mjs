// Comando /link em DM: o membro manda a URL MCP do ambiente dele + o token
// (bearer mcp-client emitido com `t3 auth session issue`). O bot valida contra
// o /mcp de verdade (initialize + tools/list), guarda cifrado no LinkStore e
// responde sem nunca ecoar o token.

const USAGE =
  "Uso (só no meu DM): `/link <url-mcp> <token>`. Pega a URL com `t3 mcp url --json` e o token com `t3 auth session issue --subject mcp-client --scope orchestration:read --scope orchestration:operate --ttl 365d --label \"Discord bot\" --token-only`.";

export function parseLinkArgs(content) {
  const parts = String(content ?? "").trim().split(/\s+/);
  if (parts[0] !== "/link") return { ok: false, reason: "not_link" };
  if (parts.length !== 3) return { ok: false, reason: "usage" };
  const [, mcpUrl, token] = parts;
  let url;
  try {
    url = new URL(mcpUrl);
  } catch {
    return { ok: false, reason: "bad_url" };
  }
  const allowed = url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname));
  if (!allowed) return { ok: false, reason: "bad_url" };
  if (token.length < 20) return { ok: false, reason: "bad_token" };
  return { ok: true, mcpUrl: url.toString(), token };
}

const LINK_FAILURES = {
  bad_url: "URL inválida: precisa ser `https://…/mcp` (ou http://localhost).",
  bad_token: "Token inválido (curto demais).",
  usage: USAGE,
  invalid_token: "O ambiente recusou o token (401). Gera outro com `t3 auth session issue …` na sua máquina.",
  invalid_link: "A URL respondeu, mas não parece um ambiente T3 Code com `/mcp`.",
  unreachable: "Não consegui alcançar essa URL do meu lado. Ela é pública (T3 Connect/túnel)?",
};

export async function handleLinkCommand({ message, adapter, emit = () => {} }) {
  const events = [];
  const push = (event) => {
    events.push(event);
    emit(event);
  };
  const reply = (content, extra = {}) => {
    push({ type: "reply", ephemeral: message.guildId == null, content, ...extra });
    return { ok: extra.ok !== false, events };
  };

  if (message.author?.bot) return { ignored: "author_is_bot", events };
  const parsed = parseLinkArgs(message.content);
  if (!parsed.ok && parsed.reason === "not_link") return { ignored: "not_link", events };

  // Segredo só em DM: em canal público nem tenta.
  if (message.guildId != null) {
    return reply("Por segurança, manda o `/link` só no meu DM — o token é uma senha.", {
      ok: false,
      code: "dm_only",
    });
  }
  if (!parsed.ok) return reply(LINK_FAILURES[parsed.reason] ?? USAGE, { ok: false, code: parsed.reason });

  try {
    const result = await adapter.linkMember({ userId: message.author.id, mcpUrl: parsed.mcpUrl, token: parsed.token });
    const server = result.server?.name ? `${result.server.name} ${result.server.version ?? ""}`.trim() : "T3 Code";
    return reply(
      `Vinculado! ${server} respondeu com ${result.toolsCount} ferramentas MCP. Seu token fica guardado só aqui e é usado apenas quando você marcar o bot. Nível padrão: Supervised (aprovações seguem no seu app T3).`,
      { ok: true, code: "linked", toolsCount: result.toolsCount },
    );
  } catch (error) {
    const code = typeof error?.code === "string" ? error.code : "unknown";
    return reply(LINK_FAILURES[code] ?? `Falha no /link: ${error?.message ?? error}`, { ok: false, code });
  }
}
