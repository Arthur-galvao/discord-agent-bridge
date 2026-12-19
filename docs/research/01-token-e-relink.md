# 01 — Ciclo de vida do token OAuth MCP e re-vínculo

Repo: `C:\Users\Arthur\Documents\t3code` (caminhos relativos à raiz).

## 1. Achados verificados

- **O servidor OAuth do T3 (`/oauth/mcp/*`) só emite `authorization_code`, sem `refresh_token`.** Metadados declaram `grant_types_supported: ["authorization_code"]` e `revocation_endpoint` (`apps/server/src/auth/McpOAuth.ts:94-108`); `exchangeCode` rejeita qualquer outro `grant_type` (`McpOAuth.ts:542-544`) e a resposta é só `access_token`/`token_type`/`expires_in`/`scope` (`McpOAuth.ts:597-602`; schema `packages/contracts/src/auth.ts:672-695`).
- **Validade do access token MCP: 30 dias fixos.** `MCP_CLIENT_SESSION_TTL = Duration.days(30)` (`apps/server/src/auth/EnvironmentAuth.ts:90`); `issueMcpClientSession` grava subject `"mcp-client"` (`EnvironmentAuth.ts:89`), method `"bearer-access-token"`, `deviceType: "bot"`, TTL de 30d, sem `renewalWindow` (`EnvironmentAuth.ts:1753-1777`). `SessionStore.renew` só renova token com claim `rnw` + DPoP `jkt` (`SessionStore.ts:978`), então **token MCP comum não é renovável**: expirou, só novo sign-in.
- **Exceção de longa duração: peer links** (ambiente↔ambiente), cuja sessão desliza +30d a cada uso (`EnvironmentAuth.ts:1681-1702,1724-1728`) e expõe header `t3-link-expires-at` (`McpHttpServer.ts:482-495`). Exige client registrado com `software_id` de peer link (`McpOAuth.ts:350`); não é caminho para bot.
- **Revogação é imediata.** `POST /oauth/mcp/revoke` (`apps/server/src/auth/mcpOAuthHttp.ts:221-229`) → `revokeMcpClientToken` (`EnvironmentAuth.ts:1735-1751`) → marca `revokedAt`. Admin também revoga em Settings / `t3 auth session revoke` (`EnvironmentAuth.ts:1538-1563`). Todo request revalida linha no banco (`SessionStore.ts:896-918`). "Revoke all others" invalida sign-ins pendentes via contador (`McpOAuth.ts:480-482,1772-1776`).
- **Como o cliente detecta token expirado/revogado:** `McpHttpServer.ts:144-174` responde **401** com corpo `{"error":"invalid_mcp_credential",...}` e `WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource/mcp", error="invalid_token"` (o `error` só aparece se veio token). **Ausente, inválido, expirado, revogado ou subject errado colapsam no mesmo 401** (`McpHttpServer.ts:408-434`; falha de auth vira `undefined` em `McpOAuth.ts:663-668`). O bot não distingue o motivo; precisa inferir pela própria validade armazenada ou simplesmente re-autenticar a cada 401.
- **Pairing code (`t3 auth pairing create`):** cria link one-time com subject `"one-time-token"`, scopes de `--scope` (default `AuthStandardClientScopes`), `--ttl` opcional (`apps/server/src/cli/auth.ts:103-134`); **TTL default 5 min** (`apps/server/src/auth/PairingGrantStore.ts:326,473-477`) e uso único. É digitado na página de aprovação; `McpOAuth.approve` → `consumeMcpApprovalCode` (`McpOAuth.ts:484-505`; `EnvironmentAuth.ts:1779-1802`). Códigos comuns são aceitos porque o SQL só restringe subjects `mcp-approval:%` (`apps/server/src/persistence/AuthPairingLinks.ts:246-249`). O nível de acesso efetivo vem da decisão do aprovador, e os scopes emitidos são sempre `mcpClientScopes(access)` (`packages/contracts/src/auth.ts:280-290`), não os scopes totais do código.
- **Códigos `AUTO-…`/`SUPERVISED-…`** (`mcpApprovalCode`, `contracts/src/auth.ts:296-324`) criados por `issuePairingCredential({access})` (UI/HTTP) já embutem o nível e ficam ocultos da lista de pairing (`EnvironmentAuth.ts:1299-1307`; `PairingGrantStore.ts:512-529`); `t3 auth pairing create` não os gera.
- **Aprovação sem código:** sessão de browser no próprio servidor, ou sessão T3 Connect no app hospedado (`/approve-agent`) quando o servidor está linkado ao Connect (`McpOAuth.ts:432-448`; `mcpOAuthHttp.ts:96-111,155-163`). Exige `AuthAccessWriteScope` + `AuthOrchestrationReadScope` na sessão e nível pedido ⊆ scopes da sessão (`McpOAuth.ts:511`). Peer link nunca vai para a página hospedada (`mcpOAuthHttp.ts:157-159`).
- **DCR é stateless:** `client_id` é JSON assinado com nome+redirect URIs (`McpOAuth.ts:280-307,328-374`), chave persistida em `ServerSecretStore` (`mcp-oauth-signing-key`, `McpOAuth.ts:55,273-275`). Redirect deve ser `https` ou `http` loopback (`McpOAuth.ts:110-122`). Re-vínculo pode reaproveitar o mesmo `client_id`; só um novo authorize/token é necessário.
- **Não há credencial longa de dispositivo que sirva em `/mcp`.** T3 Connect/device approval emite sessão DPoP renovável (1h, janela 30d; `EnvironmentAuth.ts:1156-1174,1204-1222`; `SessionStore.ts:965-1043`), mas `authenticateMcpClient` só aceita subject `"mcp-client"` + method `"bearer-access-token"` (`EnvironmentAuth.ts:1711-1714`). Connect serve só para **aprovar** o sign-in pelo app hospedado. Curiosidade: o cliente MCP *do* T3 (para servidores upstream) suporta refresh token (`apps/server/src/mcp/McpClientOAuth.ts:37-57,706-749`), o servidor dele não.

## 2. Incertezas que precisam de teste

- Comportamento real do cliente OAuth do bot diante de 401 + `WWW-Authenticate` (se ele tenta discovery/re-registro ou só falha).
- Se "revoke all others" e `revokeConnectDevice` derrubam sessões `mcp-client` (ANALISAR `revokeAllExcept` sem filtro de subject; provável que sim).
- Persistência de tokens após restart do servidor/atualização e após rotação da signing key.
- Se o servidor expõe a página de aprovação hospedada quando o ambiente **não** está linkado ao T3 Connect (fluxo só com pairing code).
- Se o `runtimeModeCeiling` (managed policy) altera algo observável no 401 vs. negação de tool.

## 3. Direções possíveis (trade-offs)

- **A. Re-sign-in sob demanda por 401.** Bot guarda token por (usuário, ambiente) com `expires_at` e, ao receber 401, gera link de authorize novo (mesmo `client_id`, novo PKCE/state) e manda DM ao membro. Simples, sem tocar no T3; custo: interrupção a cada ~30 dias (ou após revogação) e exige aprovação do dono do ambiente (pairing code de 5 min ou página já logada).
- **B. Token de vida longa no T3** (ex.: `--ttl 365d` no pairing code não resolve o token; exigiria mudar `MCP_CLIENT_SESSION_TTL`, ou implementar `refresh_token`/rotação no `McpOAuth`). Menos atrito para o membro; custo: patch/fork no repo, guardar refresh token no bot (superfície de vazamento) e decisão de segurança do mantenedor.
- **C. Fluxo de aprovação hospedado via T3 Connect** como UX principal de vínculo: membro aprova no navegador (app.t3.codes) sem pairing code. Menos fricção no primeiro vínculo; depende de o ambiente estar linkado ao Connect e não muda a expiração de 30d.
- **D. Bot como único dono do re-vínculo:** 401 → tenta primeiro aprovação silenciosa (sessão browser/Connect) e só cai para pairing code `--scope orchestration:read orchestration:operate --ttl 10m` entregue no DM. Equilíbrio de fricção vs. segurança do código.

## 4. Perguntas abertas para o Arthur

- Interrupção a cada 30 dias com re-autenticação pelo membro é aceitável, ou vale propor `refresh_token`/TTL maior ao T3?
- Quem aprova o vínculo: o próprio membro (dono do ambiente na máquina dele) ou o admin do servidor Discord? Pairing code por DM vs. página hospedada?
- O bot pode guardar tokens de N membros? Precisa de criptografia em repouso/expiração local mais curta?
- Revogação no T3 (Settings/`t3 auth session revoke`) deve refletir no Discord (desvincular canal/avisar) ou só falhar na próxima chamada?
- Podemos assumir que o cliente do bot faz DCR + PKCE padrão, ou o bot será registrado com `client_id` fixo?
- Vale usar `t3 auth pairing create --ttl` (até 30d) para reduzir fricção do primeiro vínculo, aceitando a janela maior de código one-time?
