# 02 — Alcance do ambiente e UX de vínculo (link)

Repo: `C:\Users\Arthur\Documents\t3code` (caminhos abaixo relativos à raiz).

## 1. Achados verificados

**Endpoint MCP e requisito de origem**
- O issuer e o `resource` (`<origin>/mcp`) do OAuth MCP são derivados da requisição (`requestUrl` respeita `X-Forwarded-Proto: https` atrás de túnel/proxy): `apps/server/src/requestUrl.ts:9-13`, `apps/server/src/auth/McpOAuth.ts:76-82`.
- Metadados OAuth: `/oauth/mcp/authorize`, `/token`, `/register`, `/revoke`, só `authorization_code`, `token_endpoint_auth_methods_supported: ["none"]` (cliente público + PKCE S256): `McpOAuth.ts:94-108`.
- Docs confirmam: OAuth exige `https://` ou `localhost`; `http://` LAN/Tailscale não completa login: `docs/user/outside-agents.md:12`.

**Redirect URIs, registro dinâmico e limites**
- `parseRedirect`: aceita `https:` ou `http:` apenas em `localhost`/`127.0.0.1`/`[::1]`; rejeita `#`, userinfo e >512 chars: `McpOAuth.ts:110-122`.
- `redirectMatches`: HTTPS compara URL exata; loopback ignora a porta: `McpOAuth.ts:125-135`.
- `register`: 1–10 redirect URIs; qualquer HTTPS é aceito (sem allowlist de domínio); todos os clientes são públicos (`none`); `client_id` é JSON assinado em base64url contendo `name` + `redirect_uris`, com limite de 10.240 chars só quando há >5 URIs: `McpOAuth.ts:57-64,328-373`.
- Há teste explícito de bot hospedado com callback `https://bot.example/oauth/callback`: `apps/server/src/auth/McpOAuth.test.ts:428-488`.
- Código de autorização fica em memória (`Ref<Map>`), TTL 60 s: `McpOAuth.ts:56,276,450-473`. Token emitido é Bearer, sessão MCP dura 30 dias: `apps/server/src/auth/EnvironmentAuth.ts:89-90,1759`.

**URL pública e `t3 mcp url --json`**
- `t3 mcp url` lê o runtime state do servidor no `baseDir`; exige servidor rodando; se não houver T3 Connect e o host não for https/loopback, falha; `--json` imprime `{ url, connect }`: `apps/server/src/cli/connect.ts:695-757`.
- Com túnel ativo: `https://<connectTunnel.hostname>/mcp`; senão `<local.origin>/mcp`. Aviso em stderr quando só loopback: `connect.ts:746-754`.
- No web, a URL MCP prefere o endereço T3 Connect (quando conhecido) e só oferece https/loopback (`apps/web/src/components/mcp/mcpGate.ts:34-103`; `packages/client-runtime/src/connection/presentation.ts:156-190`; `apps/web/src/cloud/t3ConnectState.ts:46-59`).

**Fluxo de aprovação (página) e códigos**
- `GET /oauth/mcp/authorize`: valida cliente/redirect/PKCE e redireciona para a página hospedada `/approve-agent?<params>&environment=<id>` em `app.t3.codes` quando o ambiente está linked, não revogado e `tunnelHostname === host do issuer`; caso contrário vai para `<origin>/connect-agent?<params>`: `apps/server/src/auth/mcpOAuthHttp.ts:95-111,144-176`.
- Página hospedada (`/approve-agent`) exige sessão Clerk do dono na conta T3 Connect (ou oferece "Use a sign-in code instead"): `apps/web/src/components/auth/ApproveAgentSurface.tsx:73-199`. Página local (`/connect-agent`) aprova com cookie/DPoP do browser nessa origem (one-click se a sessão tem `access:write` + escopos) **ou** digitando um código: `ConnectAgentSurface.tsx:128-131,337-361`; `McpOAuth.ts:432-448`.
- Dois formatos de código funcionam na página:
  - **MCP approval code** prefixado e vinculado ao nível (`AUTO-…`, `READ-…`, `SUPERVISED-…`, `FULL-…`), one-time, gerado na UI "Use T3 Code in another app" (`createMcpApprovalCodeCommand`): `packages/contracts/src/auth.ts:296-324`; `packages/client-runtime/src/state/peerPairingCode.ts:129-141`.
  - **Pairing token comum** (`t3 auth pairing create`, subject `one-time-token`, sem prefixo) — aceito pela página porque o SQL só restringe subject de MCP approval codes (`apps/server/src/persistence/AuthPairingLinks.ts:246-249`), mas precisa ter todos os escopos do nível pedido (`McpOAuth.test.ts:337-357,594-643`); o CLI não tem flag de `access` e usa `AuthStandardClientScopes`: `apps/server/src/cli/auth.ts:103-134`.
- A aprovação consume o código e redireciona ao `redirect_uri` com `code`, `state` e `iss` (`McpOAuth.ts:475-529`); o bot troca `code` em `/oauth/mcp/token` com `client_id` + `code_verifier` (e `redirect_uri` idêntico). Nível de acesso (`read-only` … `full-access`) é escolhido pelo usuário na página; teto de política gerenciada pode reduzir: `McpOAuth.ts:606-612,178-199`.
- Não encontrei deep link/URL que já leve o `authorize` com sessão pré-aprovada nem device grant para MCP; o fluxo é sempre abrir a URL de autorização e aprovar.

## 2. Incertezas que precisam de teste

- Comportamento real em host headless só com pairing code comum vs hosted approval; e se `t3 auth pairing create` cobre níveis acima de `auto` (escopos padrão).
- Se a página `/approve-agent` funciona para qualquer usuário logado no T3 Connect quando o ambiente exige aprovação de dispositivo (`requireConnectDeviceApproval`), e como aparece para o usuário comum.
- Tamanho real do `client_id`/URL de autorização com 1 callback HTTPS curto (cabe no browser/Discord sem truncar?).
- Reinício do servidor entre `authorize` e `/token` invalida o code (60 s, em memória) — relevante em fluxo de bot?
- Expiração do approval code/pairing token (TTL padrão do one-time token) e do link exibido no Discord.
- O que acontece se o usuário abrir o link do bot num browser sem sessão T3 Code (celular) e sem T3 Connect: cai em `/connect-agent` pedindo código.
- Como cada usuário informa sua URL MCP ao bot (o T3 não expõe descoberta por Discord; `t3 mcp url` é local no host) e o que ocorre se o túnel estiver offline (URL existe mas não responde).

## 3. Direções possíveis (com trade-offs)

- **A. Bot como cliente OAuth público com callback HTTPS próprio.** Usuário recebe link de autorização do seu ambiente (`https://<env-host>/oauth/mcp/authorize?...`), aprova na página (T3 Connect ou código) e o bot recebe `code` e troca por Bearer de 30 dias. Prós: fluxo padrão OAuth, sem segredo, funciona como qualquer "hosted bot". Contras: exige callback público e que o bot guarde `code_verifier`/state por sign-in; aprovação ainda depende de T3 Connect ligado ou sessão/código; URL do ambiente precisa ser conhecida pelo bot.
- **B. Só link + sessão T3 Connect (sem código).** Bot mostra o link e assume que o usuário usa o app.t3.codes/desktop já logado; aprovação em um clique. Prós: UX mínima. Contras: ruim para hosts sem T3 Connect/headless; usuário pode abrir no celular e cair na página local sem sessão; exige explicar fallback.
- **C. Código como caminho assistido.** Bot passa o link e instrui onde obter um código (UI "Use T3 Code in another app" gera approval code já com nível, ou `t3 auth pairing create` na máquina) quando não há sessão no browser. Prós: funciona sem T3 Connect, respeita nível escolhido. Contras: passo manual extra, código one-time e expira; colar código em canal público é risco (equivalente a senha; doc trata pairing URLs/codes como passwords: `docs/user/remote-access.md:139`).
- **D. Vínculo em duas etapas no Discord.** Primeiro o bot registra o usuário ↔ URL MCP do ambiente (usuário cola `t3 mcp url`/URL do app), depois dispara o OAuth. Prós: separa descoberta de autorização e deixa claro qual máquina está conectada. Contras: mais estado/UX; erro se a URL for LAN/http (rejeitada pelo servidor e pelo fluxo OAuth).

## 4. Perguntas abertas para o Arthur

- O bot deve ser um único OAuth client (um `client_id` assinado com seu callback) ou um client por instalação?
- Qual perfil de usuário esperamos: maioria com T3 Connect ligado (approve-agent) ou hosts locais/headless?
- Como o bot descobre o ambiente de cada usuário: comando no Discord onde ele cola a URL, ou integração com o app para publicar a URL?
- O vínculo será por DM/thread privada (pode mostrar código) ou só link público?
- Nível de acesso padrão a pedir (Read only / Supervised / Full) e o que fazer quando a política gerenciada limita?
- Aceitamos que o vínculo dure 30 dias e exija reautorização, ou o bot tenta avisar/renovar antes de expirar?
