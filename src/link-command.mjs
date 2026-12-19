// Comando /link em DM: o membro manda a URL MCP do ambiente dele + o token
// (bearer mcp-client emitido com `t3 auth session issue`). O bot valida contra
// o /mcp de verdade (initialize + tools/list), guarda cifrado no LinkStore e
// responde sem nunca ecoar o token.
//
// SSRF: antes de qualquer fetch o host precisa passar pela allowlist
// (BRIDGE_ALLOWED_MCP_HOSTS ou o default *.t3coderelay.com) e faixas
// privadas/loopback/link-local/metadata sao bloqueadas, salvo host
// explicitamente listado pelo operador. Userinfo na URL e rejeitado.

const USAGE =
  "Uso (só no meu DM): `/link <url-mcp> <token>`. Pega a URL com `t3 mcp url --json` e o token com `t3 auth session issue --subject mcp-client --scope orchestration:read --scope orchestration:operate --ttl 365d --label \"Discord bot\" --token-only`.";

export const DEFAULT_ALLOWED_MCP_HOSTS = Object.freeze(["*.t3coderelay.com"]);

/** Normaliza uma lista de hosts (string separada por virgula ou array) para patterns minusculos. */
export function parseAllowedHosts(value) {
  if (value === undefined || value === null) return null;
  if (Array.isArray(value)) {
    const list = value.map((entry) => String(entry).trim().toLowerCase()).filter(Boolean);
    return list.length > 0 ? list : null;
  }
  const list = String(value).split(",").map((entry) => entry.trim().toLowerCase()).filter(Boolean);
  return list.length > 0 ? list : null;
}

export function allowedHostsFromEnv(env = process.env) {
  return parseAllowedHosts(env?.BRIDGE_ALLOWED_MCP_HOSTS);
}

/** Normaliza host/pattern: minusculo, sem brackets e sem ponto(s) final(is). */
function normalizeHost(hostname) {
  let host = String(hostname ?? "").trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  return host.replace(/\.+$/, "");
}

export function hostMatchesAllowlist(hostname, pattern) {
  const host = normalizeHost(hostname);
  const pat = normalizeHost(pattern);
  if (!pat) return false;
  if (pat.startsWith("*.")) {
    const suffix = pat.slice(1); // ".t3coderelay.com"
    return host.length > suffix.length && host.endsWith(suffix);
  }
  return host === pat;
}

function parseIpv4(host) {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return undefined;
  const octets = match.slice(1).map((part) => Number(part));
  return octets.every((n) => n >= 0 && n <= 255) ? octets : undefined;
}

// Inclui privadas/loopback/link-local/metadata, CGNAT, benchmarking, documentacao,
// atribuicoes IETF, relay 6to4 anycast, multicast e reservado (240/4, 255.255.255.255).
function isPrivateIpv4([a, b, c]) {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) || // link-local / metadata (169.254.169.254)
    (a === 100 && b >= 64 && b <= 127) || // CGNAT/shared address space
    (a === 192 && b === 0 && (c === 0 || c === 2)) || // 192.0.0.0/24 IETF + 192.0.2.0/24 TEST-NET-1
    (a === 198 && (b === 18 || b === 19)) || // 198.18.0.0/15 benchmarking
    (a === 192 && b === 88 && c === 99) || // 192.88.99.0/24 (6to4 relay anycast)
    (a === 198 && b === 51 && c === 100) || // 198.51.100.0/24 TEST-NET-2
    (a === 203 && b === 0 && c === 113) || // 203.0.113.0/24 TEST-NET-3
    a >= 224 // multicast / reservado (cobre 240/4 e 255.255.255.255)
  );
}

/**
 * Expande um IPv6 (com `::` e IPv4 embutido no fim) para 8 grupos de 16 bits.
 * Retorna undefined se nao for IPv6 valido.
 */
function parseIpv6(host) {
  if (!host.includes(":")) return undefined;
  let text = host;
  const lastColon = text.lastIndexOf(":");
  if (lastColon >= 0 && text.slice(lastColon + 1).includes(".")) {
    const embedded = parseIpv4(text.slice(lastColon + 1));
    if (!embedded) return undefined;
    const hi = ((embedded[0] << 8) | embedded[1]).toString(16);
    const lo = ((embedded[2] << 8) | embedded[3]).toString(16);
    text = `${text.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const toGroups = (part) => (part === "" ? [] : part.split(":"));
  const head = toGroups(halves[0]);
  const tail = halves.length === 2 ? toGroups(halves[1]) : [];
  let groups;
  if (halves.length === 2) {
    const missing = 8 - head.length - tail.length;
    if (missing < 1) return undefined;
    groups = [...head, ...Array(missing).fill("0"), ...tail];
  } else {
    groups = head;
  }
  if (groups.length !== 8) return undefined;
  const nums = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return undefined;
    nums.push(parseInt(group, 16));
  }
  return nums;
}

function ipv4FromGroups(hi, lo) {
  return [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff];
}

function isPrivateIpv6([g0, g1, g2, g3, g4, g5, g6, g7]) {
  const v4Prefix = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
  if (v4Prefix && g5 === 0 && g6 === 0 && g7 === 0) return true; // :: unspecified
  if (v4Prefix && g5 === 0 && g6 === 0 && g7 === 1) return true; // ::1 loopback
  if (v4Prefix && g5 === 0xffff) return isPrivateIpv4(ipv4FromGroups(g6, g7)); // ::ffff:0:0/96 (v4-mapeado)
  if (v4Prefix && g5 === 0) return isPrivateIpv4(ipv4FromGroups(g6, g7)); // ::/96 (v4-compativel)
  // ::ffff:0:0:0/96 (v4-translated, SIIT): IPv4 nos dois ultimos grupos.
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
    return isPrivateIpv4(ipv4FromGroups(g6, g7));
  }
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return isPrivateIpv4(ipv4FromGroups(g6, g7)); // 64:ff9b::/96 (NAT64)
  }
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 1) return true; // 64:ff9b:1::/48 (NAT64 local-use)
  // 2002::/16 (6to4): IPv4 embutido nos grupos 1-2.
  if (g0 === 0x2002) return isPrivateIpv4(ipv4FromGroups(g1, g2));
  if (g0 === 0x2001 && g1 === 0) return true; // 2001::/32 Teredo (IPv4 embutido XOR)
  if (g0 === 0x2001 && g1 === 0x0db8) return true; // 2001:db8::/32 documentacao
  if (g0 === 0x2001 && ((g1 & 0xfff0) === 0x0010 || (g1 & 0xfff0) === 0x0020)) return true; // ORCHID /28
  if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7 (unique local)
  if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10 (link-local)
  if ((g0 & 0xffc0) === 0xfec0) return true; // fec0::/10 (site-local, legado)
  if ((g0 & 0xff00) === 0xff00) return true; // ff00::/8 (multicast)
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true; // 100::/64 (discard)
  return false;
}

/** True para loopback, privado, link-local, metadata e nomes locais (localhost/.local). */
export function isPrivateOrLoopbackHost(hostname) {
  if (!hostname) return true;
  let host = normalizeHost(hostname);
  const zone = host.indexOf("%");
  if (zone >= 0) host = host.slice(0, zone);
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true;
  const v4 = parseIpv4(host);
  if (v4) return isPrivateIpv4(v4);
  const v6 = parseIpv6(host);
  if (v6) return isPrivateIpv6(v6);
  return false;
}

function isLoopbackIpv6([g0, g1, g2, g3, g4, g5, g6, g7]) {
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return (g6 === 0 && g7 === 1) || g6 >> 8 === 127; // ::1 / ::127.x
  }
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return g6 >> 8 === 127; // ::ffff:127.x
  }
  return false;
}

/** Loopback real: localhost, 127.0.0.0/8 ou ::1 (inclui v4-mapeado/compativel). */
function isLoopbackHost(host) {
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  const v4 = parseIpv4(host);
  if (v4) return v4[0] === 127;
  const v6 = parseIpv6(host);
  if (v6) return isLoopbackIpv6(v6);
  return false;
}

function normalizeHostname(hostname) {
  return normalizeHost(hostname);
}

/**
 * Valida a URL do /mcp contra a allowlist. Sem `allowedHosts`, usa
 * BRIDGE_ALLOWED_MCP_HOSTS (env) ou o default *.t3coderelay.com.
 * `allowAnyPublicHost` pula a etapa da allowlist publica, mas mantem o
 * bloqueio de faixas privadas e a exigencia de https.
 */
export function validateMcpUrl(input, { allowedHosts, allowAnyPublicHost = false } = {}) {
  let url;
  try {
    url = new URL(input);
  } catch {
    return { ok: false, reason: "bad_url" };
  }
  if (url.username || url.password) return { ok: false, reason: "bad_url" };
  if (url.protocol !== "https:" && url.protocol !== "http:") return { ok: false, reason: "bad_url" };

  const host = normalizeHostname(url.hostname);
  let patterns;
  let explicit = false;
  if (allowedHosts !== undefined) {
    patterns = parseAllowedHosts(allowedHosts) ?? [];
    explicit = true;
  } else {
    const fromEnv = allowedHostsFromEnv();
    if (fromEnv) {
      patterns = fromEnv;
      explicit = true;
    } else {
      patterns = [...DEFAULT_ALLOWED_MCP_HOSTS];
    }
  }
  const listed = patterns.some((pattern) => hostMatchesAllowlist(host, pattern));
  // Host exatamente listado pelo operador pode ser loopback/privado (dev local).
  const exactListed = explicit && patterns.some((pattern) => !pattern.startsWith("*") && pattern === host);

  if (isPrivateOrLoopbackHost(host) && !exactListed) return { ok: false, reason: "url_not_allowed" };
  // http so para loopback REAL e listado explicitamente (pattern exato, nunca `*.`):
  // qualquer host publico/dominio exige https.
  if (url.protocol === "http:" && !(exactListed && isLoopbackHost(host))) {
    return { ok: false, reason: "bad_url" };
  }
  if (!allowAnyPublicHost && !listed) return { ok: false, reason: "url_not_allowed" };
  return { ok: true, url, hostname: host };
}

export function parseLinkArgs(content, { allowedHosts } = {}) {
  const parts = String(content ?? "").trim().split(/\s+/);
  if (parts[0] !== "/link") return { ok: false, reason: "not_link" };
  if (parts.length !== 3) return { ok: false, reason: "usage" };
  const [, mcpUrl, token] = parts;
  const explicit = allowedHosts !== undefined ? parseAllowedHosts(allowedHosts) : allowedHostsFromEnv();
  const validated = explicit
    ? validateMcpUrl(mcpUrl, { allowedHosts: explicit })
    : validateMcpUrl(mcpUrl, { allowAnyPublicHost: true });
  if (!validated.ok) return { ok: false, reason: "bad_url" };
  if (token.length < 20) return { ok: false, reason: "bad_token" };
  return { ok: true, mcpUrl: validated.url.toString(), token };
}

const LINK_FAILURES = {
  bad_url:
    "URL inválida ou não permitida: precisa ser `https://<host>.t3coderelay.com/mcp` (http só para loopback listado explicitamente; host privado/loopback só se o operador liberar na allowlist).",
  url_not_allowed:
    "URL não permitida: uso apenas hosts `*.t3coderelay.com` por padrão (loopback/privado somente se o operador liberar em BRIDGE_ALLOWED_MCP_HOSTS).",
  bad_token: "Token inválido (curto demais).",
  usage: USAGE,
  invalid_token: "O ambiente recusou o token (401). Gera outro com `t3 auth session issue …` na sua máquina.",
  invalid_link: "A URL respondeu, mas não parece um ambiente T3 Code com `/mcp`.",
  unreachable: "Não consegui alcançar essa URL do meu lado. Ela é pública (T3 Connect/túnel)?",
};

export async function handleLinkCommand({ message, adapter, emit = () => {}, allowedHosts } = {}) {
  const events = [];
  const push = (event) => {
    events.push(event);
    emit(event);
  };
  const reply = (content, extra = {}) => {
    push({
      type: "reply",
      ephemeral: extra.ephemeral ?? message.guildId == null,
      content,
      ...extra,
    });
    return { ok: extra.ok !== false, events };
  };

  if (message.author?.bot) return { ignored: "author_is_bot", events };
  const firstWord = String(message.content ?? "").trim().split(/\s+/)[0];
  if (firstWord !== "/link") return { ignored: "not_link", events };

  // Segredo so em DM: recusa ANTES de olhar o token, para nao toca-lo em canal publico.
  if (message.guildId != null) {
    return reply(
      "Por segurança, manda o `/link` só no meu DM — o token é uma senha. Apaga esta mensagem do canal agora.",
      { ok: false, code: "dm_only", ephemeral: true },
    );
  }

  const parsed = parseLinkArgs(message.content, { allowedHosts });
  if (!parsed.ok) return reply(LINK_FAILURES[parsed.reason] ?? USAGE, { ok: false, code: parsed.reason });

  try {
    const result = await adapter.linkMember({ userId: message.author.id, mcpUrl: parsed.mcpUrl, token: parsed.token });
    const server = result.server?.name ? `${result.server.name} ${result.server.version ?? ""}`.trim() : "T3 Code";
    return reply(
      `Vinculado! ${server} respondeu com ${result.toolsCount} ferramentas MCP. Seu token fica guardado só aqui e é usado apenas quando você marcar o bot. Eu uso o token exatamente como foi emitido — o teto (escopos e aprovações) é imposto pelo seu ambiente T3, não é verificado por mim. Emita com \`--scope orchestration:read --scope orchestration:operate\` para resultar em Supervised, com aprovações no seu app T3.`,
      { ok: true, code: "linked", toolsCount: result.toolsCount },
    );
  } catch (error) {
    const code = typeof error?.code === "string" ? error.code : "unknown";
    return reply(LINK_FAILURES[code] ?? `Falha no /link: ${error?.message ?? error}`, { ok: false, code });
  }
}
