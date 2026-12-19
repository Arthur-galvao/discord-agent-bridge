# 03 — Escopos, isolamento multi-tenant, segurança e privacidade (T3 Code `/mcp`)

Lane somente-leitura no repo `t3code`. Caminhos relativos à raiz do repo. Nada aqui foi testado em servidor vivo.

## 1. Achados verificados

**Níveis de acesso e sessão OAuth**
- `AuthMcpClientAccess` = `read-only | approval-required | auto-accept-edits | auto | full-access` (`packages/contracts/src/auth.ts:270-277`); na UI `approval-required` aparece como "Supervised" e códigos de pareamento usam prefixos `READ/SUPERVISED/EDITS/AUTO/FULL` (`auth.ts:296-302`).
- Escopos por nível: `read-only` → só `orchestration:read`; os demais → read+operate; `full-access` adiciona `settings:write` e `source-control:write` (`auth.ts:280-290`).
- Sessão `mcp-client` é bearer token (sem DPoP, sem refresh token; `grant_types_supported: ["authorization_code"]`), TTL de 30 dias (`apps/server/src/auth/EnvironmentAuth.ts:90,1753-1776`; `McpOAuth.ts:102-103`). `runtimeModeCeiling` gravado = nível escolhido; `read-only` vira `access: "read-only"` na autenticação (`EnvironmentAuth.ts:1711-1723,1760`).
- Aprovação exige sessão de navegador com `access:write` + `orchestration:read` e CSRF (`McpOAuth.ts:432-448,507-516`) ou código de pareamento de uso único; "revoke all others" invalida aprovações em voo (`McpOAuth.ts:480-482`). Revogação individual via RFC 7009 (`auth/mcpOAuthHttp.ts:221-229`) ou Settings → Sharing & access (`docs/user/outside-agents.md:34`). Label do cliente = `client_name` do registro OAuth (`McpOAuth.ts:580`), `deviceType: "bot"`.
- `limits.maxRuntimeMode` da política gerenciada rebaixa silenciosamente o teto do cliente (`apps/server/src/mcp/McpHttpServer.ts:342,441`; `McpInvocationContext.ts:137-158`; `docs/user/managed-policy.md:100`). Header `T3-Mode-Limit` só estreita (`McpInvocationContext.ts:63-69,113-131`).

**O que um cliente externo (bot) pode chamar**
- Todo handler declara acesso estaticamente em `McpToolAccess` (`apps/server/src/mcp/McpToolAccess.ts`): `reads` (sem cerca), `writesThreads`/`startsThreads`/`writes` (recusados para `read-only`, `McpToolAccess.ts:124-136`, e limitados ao teto do cliente), `writesEnvironment` (projetos, settings, links: exige full-access, `:358-394`), `writesOwnerWork` (workflows: exige o modo mais amplo permitido, `:211-223`, `threadAccess.ts:312-323`).
- Ferramentas "agem como a thread" somem para clientes externos via `hiddenFromOutsideClients` (`McpInvocationContext.ts:239-243`): `delegate_task`, `task_status`, `task_cancel`, `request_secret`, `create_threads`, `send_to_user`, `python`, `preview_*`, `device_*`, `html_render`, `t3_worktree_handoff`, `t3_submit_output`, `tool_call/tool_search` (`toolkits/orchestrator/tools.ts:106,121,134,229,243`; `message/tools.ts:36`; `thread/tools.ts:279`; `docs/user/outside-agents.md:38`).
- Continuam disponíveis ao bot: `t3_thread_list`, `t3_thread_read`, `t3_thread_wait`, `t3_thread_search`, `t3_project_list/read`, `list_scheduled_tasks`, `t3_environment_links`, `memory_search`, `rsi_*`, `context_retrieve` (leituras) e `t3_thread_launch`, `t3_thread_send`, `t3_thread_send_attachments`, `t3_thread_update`, `t3_thread_interrupt`, `t3_queue`, `t3_thread_configure`, `schedule_task`, `delete_scheduled_task`, `t3_pending_request(respond)`, `t3_workflow`, PR/issue tools (escritas, sujeitas ao teto). Ver `toolkits/orchestrator/handlers.ts:111-238`, `toolkits/project/handlers.ts:334,871-893`.
- Cliente externo não tem `scope.thread`: precisa passar `projectId`/`threadId`, ou `allProjects: true` (`threadAccess.ts:325-347`; `OrchestratorMcpService.ts:4083-4091`; `docs/user/outside-agents.md:41`).
- **`linkOrigin` não cerca o bot comum.** O fencing (`assertSameLink`, `assertNotLinked`) só vale para `scope.client.linked === true` (peer links `t3code-peer-link`), `apps/server/src/mcp/linkOrigin.ts:19-35,47-63`; thread iniciada por cliente comum não recebe `linkOrigin` (`McpToolAccess.ts:291-309`). Leituras nunca são cercadas (`linkOrigin.ts:11-16`). Logo, um bot com token de ambiente lê/escreve qualquer thread/projeto dentro do teto.
- Corrida de modos: o usuário pode subir o modo da thread no meio da chamada; o orquestrador recheca sob lock e nega via `DispatchModeLimit` (`McpToolAccess.ts:254-277`; `McpToolAccess.race.test.ts:64-71,95-120`). Alvo acima do teto é recusado sem criar pedido de aprovação (`threadAccess.ts:239-256`).

**Perguntas do agente, aprovações e elicitation**
- `t3_pending_request` (`list`/`read` são leitura; `respond` é escrita de thread) envia `runtime-request.respond` com `createdBy: "agent"`, `creationSource: "mcp"` (`toolkits/thread/handlers.ts:353-393`). Não aprova pedidos de permissão do provedor (skill local do repo, não é contrato do código).
- `McpClientInput.askApproval`: para cliente externo sem sessão de thread, o "accept" do próprio cliente é aceito como resposta da pessoa (`McpClientInput.ts:61-73,126-128`; `docs/internals/04_environment-auth.md:126-128`). Cliente que não declara elicitation recebe `unavailable` (ex.: push roda com hooks desligados, `04_environment-auth.md:114`). Cliente sem sessão recebe `InputRequired` e precisa rechamar com `requestState` (`McpClientInput.ts:151-172`).

**Múltiplos clientes / sessões**
- `McpSessionRegistry` é para credenciais de thread (provedor), com janela de ociosidade de 24 h (`apps/server/src/mcp/McpSessionRegistry.ts:69-74,177`) — não é o registro de clientes OAuth externos. Estes vivem no `SessionStore`; não achei limite de quantidade nem rate limit por ambiente; cada sign-in vira uma linha revogável em Sharing & access (`EnvironmentAuth.ts:1521-1566`). Stream de resposta é cortado se a sessão for revogada, exceto `events/stream` (`McpHttpServer.ts:368-390`).
- `requestNamespace` do cliente = id da sessão (`McpInvocationContext.ts:212-213`); `clientRequestId` de `t3_thread_launch` deriva o `threadId` de `requestNamespace + key` (`toolkits/project/handlers.ts:344-348`).
- Eventos MCP (`io.modelcontextprotocol/events`) para bots: poll/stream/webhook, leases de até 1 h, buffer de 1.000 milestones em memória (`docs/user/outside-agents.md:42`).

**Riscos do desenho de bot (o que o T3 garante e o que não)**
- Prompt injection vinda do canal: o T3 trata injeção que fica dentro do modo do agente como responsabilidade do provedor (`SECURITY.md:101-103`); o nível de acesso do cliente vira o raio de dano das escritas que o bot dispara. Texto de canal repassado a `t3_thread_send`/`t3_thread_launch` não tem marcação de origem não confiável no T3.
- Vazamento em canal público: `t3_thread_read` devolve o transcrito completo ao portador do token; o T3 não tem conceito de canal/audiência. Redação e escolha de thread são do bot.
- Identidade: o T3 só conhece a sessão OAuth (label do app, `deviceType: "bot"`), não `author.id` do Discord. Vários membros usando o mesmo token são indistinguíveis em auditoria/`createdBy`; quem tem o token age como o cliente inteiro, dentro do teto.
- Tokens no bot: bearer de 30 dias sem refresh → exigem re-aprovação manual; posse do token = acesso; guardar por usuário/ambiente é custódia de credencial de shell potencial (com `full-access`, `SECURITY.md:16-22`).
- Aprovações: se o bot declarar elicitation e auto-responder, ele forja a resposta da pessoa; se declarar `t3_pending_request(respond)` no Discord, membros respondem perguntas do agente em nome do dono do ambiente.

## 2. Incertezas que precisam de teste
- Confirmar em servidor semeado que um cliente OAuth comum (não peer link) com `read-only` lista/lê todos os projetos e threads, incluindo `memory_search`/`rsi_*`/`context_retrieve` e `list_scheduled_tasks`.
- Formato exato de `t3_thread_read`: se inclui tool outputs, caminhos, anexos ou URLs assinadas que vazariam em canal público.
- Se `t3_pending_request(respond)` de cliente externo é aceito em thread acima do teto do cliente e como aparece no app (quem "respondeu").
- Comportamento quando `access` do cliente > `limits.maxRuntimeMode` (só rebaixa na sessão? aparece na UI de aprovação?).
- Se `respond` via `t3_pending_request` pode responder `user_input` de qualquer thread do ambiente (não só as que o bot lançou).
- Se o bot pode declarar elicitation e o que o servidor pede por ela hoje (push hooks e mais o quê).
- Concorrência: N sessões/tokens do mesmo cliente no mesmo ambiente, e se `t3_thread_launch` com mesmo `clientRequestId` em sessões diferentes duplica thread.

## 3. Direções possíveis (trade-offs)
- **A. Um token por ambiente em `read-only`** (bot só consulta). Menor superfície; dispensa lidar com aprovações e injeção que dispara execução. Em troca, não lança nem responde threads.
- **B. Um token por ambiente em `approval-required`/`auto-accept-edits`** (bot lança, envia, responde). Tudo que passar do teto é recusado pelo T3 sem pedido de aprovação ("have the user act directly in the target thread"); o bot precisa mostrar ao membro que a ação exige o app T3. Trade-off: confiança no filtro do bot para não deixar um membro escrever na thread de outro.
- **C. Isolamento por ambiente: um token/ambiente T3 por membro do Discord** (mapeia `author.id` → token de sessão próprio). O único isolamento real que o T3 oferece é o ambiente; evita leitura cruzada e dá auditoria/revoção por pessoa. Custos: N ambientes, N aprovações de 30 dias, gestão de credenciais por usuário.
- **D. Fronteira de autorização no bot com um token compartilhado.** O bot mantém allowlist thread/projeto por membro antes de chamar `/mcp`. Barato e usa uma sessão só; T3 não endossa nem audita essa fronteira, e qualquer bug do bot vira acesso total ao teto do token.

## 4. Perguntas abertas para a thread principal
- O desenho é "um ambiente T3 por membro" ou "um ambiente compartilhado com o bot como único cliente"?
- Qual teto mínimo o Arthur aceita para o token do bot: `read-only`, `approval-required`, ou mais? Quem é o "dono" que aprova o OAuth — cada membro no próprio T3, ou o Arthur?
- Respostas do agente devem aparecer no Discord só como resumo do bot, ou o T3 precisa saber que foi relaying de terceiro?
- O bot deve poder responder `t3_pending_request`/elicitations em nome de alguém, ou isso fica sempre no app T3?
- Como tratar expiração de 30 dias e revogação (re-autorizar via DM? aviso no canal? quota por membro)?
- Pode haver leitura de threads que o bot não criou (conhecimento compartilhado), ou só das threads que ele mesmo lançou?
