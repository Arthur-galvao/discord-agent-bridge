# Desenho e decisões

Decisões consolidadas na thread principal (Arthur) + evidência das pesquisas em `docs/research/`.

## 1. Tenancy: um ambiente/token por membro

Cada membro conecta o **próprio** ambiente T3 Code. Um bot só, N vínculos.

- O `/mcp` do T3 não cerca clientes OAuth comuns: `linkOrigin` fencing só vale para peer links; um token de bot lê/escreve qualquer thread/projeto dentro do teto (`docs/research/03-escopos-e-seguranca.md`). Logo o isolamento real é **por ambiente**.
- Roteamento sempre por `message.author.id` → `links[author.id] → {mcpUrl, token}`. Texto da mensagem nunca escolhe destino.
- Sem vínculo → resposta efêmera pedindo `/link`, nada é chamado.

## 2. Nível do token: não verificado pelo bot; teto imposto pelo ambiente

O T3 **não expõe o nível do token ao cliente MCP**, então o bot não promete "Supervised": ele usa o token exatamente como foi emitido e apenas *solicita* `runtimeMode: approval-required` ao lançar threads. O teto efetivo é imposto pelo servidor do membro, conforme o token foi emitido — com `--scope orchestration:read --scope orchestration:operate` o servidor deriva `approval-required` (Supervised), que é o arranjo recomendado.

O nível do token define o que o bot pode chamar e o teto de `runtimeMode` das threads (`delegatedTaskModes.ts`, `auth.ts:270-290`).

| Nível | Efeito | Uso |
|---|---|---|
| `read-only` | só leitura; não envia prompt | não serve ao bridge |
| `approval-required` (Supervised) | lança/envia threads; ações do agente que pedem aprovação param no app T3; bot não aprova | **recomendado via escopos** (não verificado pelo bot) |
| `auto-accept-edits` | edições auto-aceitas; comandos pedem aprovação | opt-in futuro do membro |
| `auto` / `full-access` | aceita mais/tudo; full inclui `settings:write`, `source-control:write` | fora do escopo |

Quem aprova é o dono do ambiente (o membro). Aprovações de permissão ficam fora do bot: só `t3_thread_launch/send/wait/read`.

## 3. Conexão "permanente": token CLI `mcp-client` de TTL longo

Testado contra o `/mcp` público (ver README/proof): `t3 auth session issue --subject mcp-client --scope orchestration:read --scope orchestration:operate --ttl 365d --label "Discord bot" --token-only` emite bearer aceito em `authenticateMcpClient` (`EnvironmentAuth.ts:1711-1723`), com teto `approval-required` (não há `runtimeModeCeiling`; access derivado de `orchestration:operate ?? "approval-required"`).

- **Por que não OAuth agora:** OAuth MCP só emite `authorization_code`, sessão de 30 dias fixa, sem refresh (`McpOAuth.ts:94-108`, `EnvironmentAuth.ts:90,1753-1777`). Revogação é imediata; 401 é uniforme para expirado/inválido/revogado.
- **Alternativas se precisar:** (a) `refresh_token` com rotação no fork (~300–600 linhas, migração — `docs/research/05`); (b) TTL configurável para `mcp-client` (~15–40 linhas); (c) fluxo OAuth de navegador com re-link a cada 30 dias.
- **Cuidados:** bearer de vida longa = segredo; se vazar até revogar; `revoke all others` em Settings derruba também; guardar cifrado no bot.

## 4. Como o membro entrega a conexão: `/link` em DM

- Membro manda `/link <mcpUrl> <token>` **só em DM**. Em canal público o comando é recusado **antes de tocar no token** (a recusa, no simulado, sai `ephemeral: true` e manda apagar a mensagem; em produção `/link` deve ser **slash command efêmero**, porque `MESSAGE_CREATE` não entrega ephemeral).
- **Allowlist SSRF antes do fetch:** no caminho de fetch real (`fetch` do processo) o default é estrito: apenas `*.t3coderelay.com`; `BRIDGE_ALLOWED_MCP_HOSTS` (vírgula, suporta `*.dominio`) libera outros hosts. O validador isolado (`parseLinkArgs`/`validateMcpUrl`) aceita `https` público quando não há allowlist configurada, e transporte `fetchImpl` injetado (testes) não faz rede real. Loopback/privado/link-local/metadata (127/8, 10/8, 172.16/12, 192.168/16, 169.254/16, CGNAT, `::1`, `::`, v4-mapeado/compatível e NAT64 para essas faixas, `fc00::/7`, `fe80::/10`, `fec0::/10`, `ff00::/8`, `100::/64`, `localhost`/`.local` com ponto final normalizado) bloqueados salvo host exatamente listado; `http` só para loopback real (`localhost`, 127/8, `::1`) listado por pattern exato; no caminho real o host é resolvido (`dns.lookup`, injetável em teste) no `/link` e a cada uso do cliente, recusando se qualquer IP resolvido for privado/loopback; é uma checagem pré-voo (o `fetch` do undici resolve de novo), então TOCTOU residual não é eliminado sem pin de IP/Agent custom; userinfo rejeitado; fetch de validação e cliente cacheado usam `redirect: "error"`.
- O bot valida de verdade: `initialize` → `tools/list` (exige `t3_thread_launch/send/wait/read`) → só então salva. A resposta não promete nível (ver §2).
- `LinkStore`: mapa por `discord_user_id`; persistência opcional em arquivo **AES-256-GCM** (scrypt com **salt aleatório por escrita**, guardado no arquivo selado; escrita **atômica** temp no mesmo diretório + rename; `createLinkStore` recusa `filePath` sem chave; `set`/`remove` são transacionais — o Map só muda depois do flush, com rollback se o disco falhar; arquivo adulterado/corrompido lança erro claro em vez de crash silencioso). No Windows o `mode` do arquivo não é confiável — aceito nesta PoC.
- Alternativa OAuth (não implementada): link `/oauth/mcp/authorize` com PKCE + `client_id` assinado; aprovação hospedada T3 Connect ou `/connect-agent`; fallback por approval code prefixado (`SUPERVISED-…`, TTL 5 min). **Nunca** usar `t3 auth pairing create`/`t3 pair` como secret (nível não fixado; sessão ampla — `docs/research/06`).

## 5. Superfície Discord

- `deferReply` imediato (< 3 s) → `editReply` em chunks ≤ 2000 chars, `ephemeral` por padrão **no simulado**. Os "0 ms" medidos são o emit síncrono do simulador, **não** latência de gateway. Em produção, menção via `MESSAGE_CREATE` gera resposta **pública no canal**; efêmero real só via slash/interaction (é como `/link` deve ser exposto — §4).
- Filtro `author.bot` (sem loop); sem menção → ignorado.
- Mapa de thread: `${guildId}:${channelId}:${authorId} → threadId`; primeiro contato `t3_thread_launch`, próximos `t3_thread_send` na mesma thread. Mensagens concorrentes do **mesmo autor** são **serializadas** (fila de promises por `author.id` no `createBot`, mesmo em canais diferentes), para não rodar dois turnos no mesmo token/ambiente; o mapa de threads segue por sessão.
- Ciclo de vida: `thread_not_found` (ou `thread_not_sendable`/thread arquivada, mensagem `is archived and cannot receive messages`) em send/read/wait vira erro `thread_gone` — o bot apaga o mapping, lança uma thread nova e reenvia o prompt uma vez. Bloqueio por pergunta (`OrchestratorSteerBlockedByQuestionError`, `is waiting on a question`) vira `awaiting_input` e o bot mostra o aviso de código 2 ("pediu uma decisão … app T3"), nunca o JSON cru. Erros após a thread existir carregam `error.threadId` e o bot guarda a thread mesmo em falha. Re-link com outra URL/token muda o `linkVersion` (fingerprint de URL+token exposto pelo adapter) e o bot descarta a thread do ambiente antigo.
- Espera: cada `t3_thread_wait` envia `timeoutMs = min(waitTimeoutMs, 45 s)` (default `waitTimeoutMs=45_000`, teto de 45 s por chamada) e o adapter repete em loop até `maxWaitMs` (10 min). O wait só acorda cedo para perguntas `user_input` (`pendingQuestionRequestIds`); **aprovação de permissão não acorda o wait** — a cada fatia esgotada o adapter relê a thread e, com `pendingRequestCount > 0`, devolve código 2 ("responda ou aprove no seu app T3") em vez de esperar o timeout.
- Resposta = **último `assistant_message` com status `completed` do run** lido por `t3_thread_read` (`limit: 50`, `runLimit: 5`, `maxCharsPerItem: 20000`); item truncado continua via `itemId`+`textOffset` por até 5 páginas extras. Sem item do run atual, o adapter **não** cai para runs antigos (devolve vazio/erro). O `runId` do wait é `NullOr`, então o adapter usa o `runId` do launch/send como fallback; **sem nenhum runId confiável** ele não escolhe item de run arbitrário e devolve erro (`sem runId para identificar a resposta`). Run `failed/cancelled/interrupted` nunca vira `code 0`: o adapter devolve erro (-1) com `run <status>`. Pendência na thread (`pendingRequestCount > 0`) vence até texto: mesmo com run `completed` e texto, o resultado é código 2. Sem stream parcial na v1. Notificações proativas (eventos MCP/webhook) e `t3_pending_request` ficam para depois.

## 6. Limitações conhecidas / próximos passos

- Adapter real `discord.js` (gateway + interactions/slash) ainda não incluído — a prova usa eventos no formato `MESSAGE_CREATE`. Em produção: `/link` como slash efêmero; menção (`MESSAGE_CREATE`) = resposta pública no canal.
- Sem refresh token: 401 → mensagem pedindo novo `/link`. O bot **não verifica `expiresAt` nem o nível do token** (o T3 não os expõe ao cliente MCP); expiração só aparece como 401 na chamada.
- Turno que pede input ou aprovação (`pendingQuestionRequestIds` no wait, ou `pendingRequestCount > 0` na releitura entre fatias): bot devolve código 2 e avisa para responder/aprovar no T3; não responde perguntas nem aprova nada.
- Sem streaming parcial: só texto final, com a continuação de truncamento limitada a 5 páginas extras por item.
- Persistência de `threadId` por guild/canal/autor: em memória na prova; para produção usar SQLite/arquivo (não contém segredo).
- `PROOF_PROJECT_ID` é config do bot; em produção o membro pode informar/descobrir o projeto ao qual o bot deve despachar (hoje: projeto fixo do ambiente).
- Membros precisam de T3 Connect (ou túnel https) para o bot remoto alcançar o `/mcp`; o usuário aprova/revoga em Sharing & access. Allowlist SSRF por padrão só aceita `*.t3coderelay.com` (outros hosts/túneis exigem `BRIDGE_ALLOWED_MCP_HOSTS` no operador).
