# Desenho e decisões

Decisões consolidadas na thread principal (Arthur) + evidência das pesquisas em `docs/research/`.

## 1. Tenancy: um ambiente/token por membro

Cada membro conecta o **próprio** ambiente T3 Code. Um bot só, N vínculos.

- O `/mcp` do T3 não cerca clientes OAuth comuns: `linkOrigin` fencing só vale para peer links; um token de bot lê/escreve qualquer thread/projeto dentro do teto (`docs/research/03-escopos-e-seguranca.md`). Logo o isolamento real é **por ambiente**.
- Roteamento sempre por `message.author.id` → `links[author.id] → {mcpUrl, token}`. Texto da mensagem nunca escolhe destino.
- Sem vínculo → resposta efêmera pedindo `/link`, nada é chamado.

## 2. Nível padrão: Supervised (`approval-required`)

O nível do token define o que o bot pode chamar e o teto de `runtimeMode` das threads (`delegatedTaskModes.ts`, `auth.ts:270-290`).

| Nível | Efeito | Uso |
|---|---|---|
| `read-only` | só leitura; não envia prompt | não serve ao bridge |
| `approval-required` (Supervised) | lança/envia threads; ações do agente que pedem aprovação param no app T3; bot não aprova | **escolhido** |
| `auto-accept-edits` | edições auto-aceitas; comandos pedem aprovação | opt-in futuro do membro |
| `auto` / `full-access` | aceita mais/tudo; full inclui `settings:write`, `source-control:write` | fora do escopo |

Quem aprova é o dono do ambiente (o membro). Aprovações de permissão ficam fora do bot: só `t3_thread_launch/send/wait/read`.

## 3. Conexão "permanente": token CLI `mcp-client` de TTL longo

Testado contra o `/mcp` público (ver README/proof): `t3 auth session issue --subject mcp-client --scope orchestration:read --scope orchestration:operate --ttl 365d --label "Discord bot" --token-only` emite bearer aceito em `authenticateMcpClient` (`EnvironmentAuth.ts:1711-1723`), com teto `approval-required` (não há `runtimeModeCeiling`; access derivado de `orchestration:operate ?? "approval-required"`).

- **Por que não OAuth agora:** OAuth MCP só emite `authorization_code`, sessão de 30 dias fixa, sem refresh (`McpOAuth.ts:94-108`, `EnvironmentAuth.ts:90,1753-1777`). Revogação é imediata; 401 é uniforme para expirado/inválido/revogado.
- **Alternativas se precisar:** (a) `refresh_token` com rotação no fork (~300–600 linhas, migração — `docs/research/05`); (b) TTL configurável para `mcp-client` (~15–40 linhas); (c) fluxo OAuth de navegador com re-link a cada 30 dias.
- **Cuidados:** bearer de vida longa = segredo; se vazar até revogar; `revoke all others` em Settings derruba também; guardar cifrado no bot.

## 4. Como o membro entrega a conexão: `/link` em DM

- Membro manda `/link <mcpUrl> <token>` **só em DM**. Em canal público o comando é recusado antes de tocar no token.
- O bot valida de verdade: `initialize` → `tools/list` (exige `t3_thread_launch/send/wait/read`) → só então salva.
- `LinkStore`: mapa por `discord_user_id`; persistência opcional em arquivo **AES-256-GCM** (chave via scrypt; `createLinkStore` recusa `filePath` sem chave).
- Alternativa OAuth (não implementada): link `/oauth/mcp/authorize` com PKCE + `client_id` assinado; aprovação hospedada T3 Connect ou `/connect-agent`; fallback por approval code prefixado (`SUPERVISED-…`, TTL 5 min). **Nunca** usar `t3 auth pairing create`/`t3 pair` como secret (nível não fixado; sessão ampla — `docs/research/06`).

## 5. Superfície Discord

- `deferReply` imediato (< 3 s; medido 0 ms) → `editReply` em chunks ≤ 2000 chars, `ephemeral` por padrão.
- Filtro `author.bot` (sem loop); sem menção → ignorado.
- Mapa de thread: `${guildId}:${channelId}:${authorId} → threadId`; primeiro contato `t3_thread_launch`, próximos `t3_thread_send` na mesma thread.
- Espera: `t3_thread_wait` default 30 s / máx 45 s; adapter repete até `maxWaitMs` (10 min). Resposta = último `assistant_message` concluído do run lido por `t3_thread_read` (`limit: 50`, `runLimit: 5`).
- Sem stream parcial na v1. Notificações proativas (eventos MCP/webhook) e `t3_pending_request` ficam para depois.

## 6. Limitações conhecidas / próximos passos

- Adapter real `discord.js` (gateway + interactions/slash) ainda não incluído — a prova usa eventos no formato `MESSAGE_CREATE`.
- Sem refresh token: 401 → mensagem pedindo novo `/link`; guardar `expiresAt` para avisar antes.
- Turno que pede input (`t3_thread_wait` retorna `pendingQuestionRequestIds`): bot devolve código 2 e avisa para responder no T3; não responde perguntas.
- Sem streaming parcial: só texto final.
- Persistência de `threadId` por guild/canal/autor: em memória na prova; para produção usar SQLite/arquivo (não contém segredo).
- `PROOF_PROJECT_ID` é config do bot; em produção o membro pode informar/descobrir o projeto ao qual o bot deve despachar (hoje: projeto fixo do ambiente).
- Membros precisam de T3 Connect (ou túnel https) para o bot remoto alcançar o `/mcp`; o usuário aprova/revoga em Sharing & access.
