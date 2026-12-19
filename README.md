# discord-agent-bridge

Prova de conceito de um **bot de Discord único** que roteia menções para o **agente T3 Code de cada membro**: um token/ambiente por pessoa, roteado por `author.id` do Discord, com respostas efêmeras e aprovações sempre no app T3 do dono.

> Status: PoC verificada localmente contra um T3 Code real (`/mcp` público via T3 Connect). O gateway do Discord é simulado (o adapter `discord.js` ainda não está incluído — precisa de token de bot).

## Como funciona

```
Discord (um bot para todos)             Processo do bot                       Ambiente T3 Code de CADA membro
──────────────────────────              ──────────────────────                ────────────────────────────────
/alice: @bot faz X  ──MESSAGE_CREATE──▶ parseia menção e author.id
                                        links[alice.id] = {mcpUrl, token} ──Bearer──▶ https://<env-alice>/mcp
                                        t3_thread_launch / send / wait / read ─────▶ cria thread no projeto dela
◀── editReply (❗ ver nota) ─────────────  texto final do assistant_message         agente roda no teto do token (aprovações no app)
                                        guarda thread da Alice por (guild, canal, autor)
 /bob: @bot faz Y    ──MESSAGE_CREATE──▶ links[bob.id]     ──Bearer──▶ https://<env-bob>/mcp  (ambiente e thread do Bob)
/link <url> <token> (só DM) ──────────▶ valida allowlist + initialize+tools/list e guarda cifrado (AES-256-GCM)
```

> ❗ **Efêmero só no simulado:** a superfície aqui é simulada como interactions (`deferReply`/`editReply` efêmeros). Em produção, menção via `MESSAGE_CREATE` gera resposta **pública no canal** (essa via não tem ephemeral); o efêmero real exige slash command/interaction — é assim que `/link` deve ser exposto em produção (slash efêmero). O `ack em 0 ms` das provas é o emit síncrono do simulador, não latência de gateway.

- **Mesmo bot, destinos diferentes:** o bot é um só; cada membro conecta o próprio ambiente com `/link` (URL MCP + token emitido na máquina dele). O roteamento é sempre por `message.author.id` — nunca pelo texto da mensagem.
- **Sem token do membro, sem resposta:** quem ainda não fez `/link` recebe um aviso e nada é chamado no ambiente de outra pessoa.
- **Aprovações fora do escopo:** o bot só chama `t3_thread_launch`, `t3_thread_send`, `t3_thread_wait` e `t3_thread_read`. O bot **não verifica o nível do token** (o T3 não o expõe ao cliente MCP): ele solicita `approval-required`, mas o teto efetivo é imposto pelo servidor do membro conforme o token foi emitido. Com os escopos recomendados (`orchestration:read` + `orchestration:operate`) o resultado é Supervised, e o agente pausa no app T3 do membro para aprovações; o bot não aprova nada — pedido pendente (ou bloqueio por pergunta do agente) vira aviso "responda/aprove no seu app T3" (código 2).
- **Threads criadas pelo bot apenas:** o mapa `guild:canal:author.id → threadId` é a única memória de conversa; follow-up vai para a mesma thread via `t3_thread_send`. Mensagens concorrentes do mesmo autor são serializadas (mesmo em canais diferentes); thread morta/arquivada (`thread_not_sendable`) é esquecida e recriada uma vez; re-link em outro ambiente descarta a thread antiga.

## Prova real (executada em 2026-12-19)

Ambiente: T3 Code `v0.1.17-nightly.20261217.6361`, `/mcp` público `https://prod-9879b4ec2e0648fe.t3coderelay.com/mcp` (T3 Connect), modelo free `opencode/muse-ember-1.1-free`, thread em `runtimeMode=approval-required`.

| Passo | Resultado real |
|---|---|
| 0. Alice tenta `/link` em canal público | recusado (`dm_only`), nada salvo |
| 1. Alice manda `/link <url> <token>` no DM | validado via MCP `initialize` + `tools/list`: **74 ferramentas**; token guardado (nunca ecoado) |
| 2. Alice marca o bot ("responda MCPOK") | `defer` emitido sincronamente pelo simulador (**0 ms** = emit síncrono local, não latência de gateway) → `t3_thread_launch` via `/mcp` → `MCPOK` em **3,89 s** (`agentMs=3889`, parede 3928 ms), thread `mcp:065fd67e-049b-47cd-94e8-ba28d4759215`, efêmero no simulado |
| 3. Bob (sem link) marca o bot | "Você ainda não conectou seu agente…" — nenhuma chamada ao ambiente da Alice |
| 4. Follow-up da Alice | `t3_thread_send` na **mesma thread** → `MCPOK2` em **2,46 s** (`agentMs=2462`, parede 2513 ms) |
| 5. `t3 auth session revoke` | cliente novo com o token antigo recebe **401** |

Artefatos (transcript sem token; token substituído por `<redacted>`):
- Prova atual (código pós-rodada 5): [proof/local-proof-mcp-real-2026-12-19T17-19-37-866Z.txt](proof/local-proof-mcp-real-2026-12-19T17-19-37-866Z.txt) / [.json](proof/local-proof-mcp-real-2026-12-19T17-19-37-866Z.json)
- Provas anteriores: [17-02-19-707Z](proof/local-proof-mcp-real-2026-12-19T17-02-19-707Z.txt), [16-43-03-441Z](proof/local-proof-mcp-real-2026-12-19T16-43-03-441Z.txt), [15-56-19-583Z](proof/local-proof-mcp-real-2026-12-19T15-56-19-583Z.txt), [15-41-48-748Z](proof/local-proof-mcp-real-2026-12-19T15-41-48-748Z.txt)
- Prova anterior via CLI local (`t3 thread start/send --wait --json`, sem OAuth/túnel): [proof/local-proof-real-2026-12-19T13-03-10-988Z.txt](proof/local-proof-real-2026-12-19T13-03-10-988Z.txt)
- Nota: os `proof/*.txt` são UTF-8. No PowerShell use `Get-Content -Encoding UTF8` (o mojibake do console não é o conteúdo do arquivo).
- Testes: `node --test test/` → **66/66 no total — 11 da base + 55 das rodadas de revisão** (19 em `test/review-fixes.test.mjs`, 14 em `test/review-fixes-2.test.mjs`, 10 em `test/review-fixes-3.test.mjs`, 7 em `test/review-fixes-4.test.mjs` e 5 em `test/review-fixes-5.test.mjs`: `runId` null normalizado, Teredo/faixas especiais SSRF, initialize sem sessão antiga no retry, prompt multilinha e `was not found in project`).

## Setup do membro (o que gera o "secret" do `/link`)

Na máquina dele, com o T3 Code rodando e exposto (T3 Connect / túnel https):

```powershell
# 1) URL MCP pública do environment
t3 mcp url --json
# {"url":"https://<host>.t3coderelay.com/mcp","connect":true}

# 2) Token mcp-client de vida longa (com esses escopos o servidor deriva o teto approval-required;
#    o bot nao verifica o nivel — quem impoe o teto e o servidor do membro; revogue quando quiser)
t3 auth session issue --subject mcp-client `
  --scope orchestration:read --scope orchestration:operate `
  --ttl 365d --label "Discord bot" --token-only
```

Depois manda os dois valores para o bot **por DM**: `/link <url-mcp> <token>` (em produção, `/link` deve ser um slash command efêmero — ver Limitações). O `--subject mcp-client` é a string que o `/mcp` aceita (`EnvironmentAuth.authenticateMcpClient`); com os escopos acima o servidor deriva teto `approval-required` para esse token (o bot não verifica isso: usa o token como emitido), e ele expira quando o TTL escolhido vencer e é revogável em **Settings → Sharing & access** ou `t3 auth session revoke <sessionId>`.

## Rodar

Requer Node 20+ (testado com Node 26) e um T3 Code rodando com projectId conhecido.

```powershell
node --test test/                      # testes unitários (sem custo)
node src/simulate.mjs --fake           # prova local determinística (adaptador falso)
node src/simulate.mjs --real           # CLI local `t3 thread` (sem OAuth)
$env:PROOF_PROJECT_ID="<projectId>"; node src/simulate-mcp.mjs   # prova real via /mcp público
```

Variáveis: `PROOF_PROJECT_ID` (obrigatória na prova MCP), `PROOF_PROVIDER`/`PROOF_MODEL` (default `opencode` / `opencode/muse-ember-1.1-free`), `T3CODE_CLI_EXE`/`T3CODE_CLI_BIN` (default: instalação Windows do T3 Code Nightly), `BRIDGE_ALLOWED_MCP_HOSTS` (allowlist SSRF do `/link`: hosts exatos ou `*.dominio`, separados por vírgula; default `*.t3coderelay.com`), `BRIDGE_ENCRYPTION_KEY` (chave do arquivo de vínculos na prova MCP; sem ela, uma chave efêmera aleatória só para aquela execução).

## Estrutura

- `src/discord.mjs` — parsing de menção, filtro de bots, chunking 2000, chave de sessão.
- `src/bot.mjs` — núcleo: defer < 3 s → roteia por `author.id` → edição em chunks/efêmero; serializa mensagens por autor (o mapa de threads segue por `sessionKey`), recupera thread morta/arquivada (apaga mapping, relança e reenvia uma vez), salva `threadId` vindo de erro e descarta thread em re-link (`linkVersion`).
- `src/mcp-client.mjs` — cliente MCP Streamable HTTP mínimo (JSON-RPC 2.0, `MCP-Session-Id`, SSE incremental com cancelamento, JSON, sem dependências); sessão expirada (404/`MCP-Session-Id required`) reinicializa e repete a chamada uma vez.
- `src/mcp-adapter.mjs` — adapter real: `linkMember` (com allowlist SSRF e `redirect: "error"`), `startThread` → `t3_thread_launch`, `sendToThread` → `t3_thread_send`, `t3_thread_wait` (loop em fatias ≤ 45 s, com detecção de aprovação pendente via `pendingRequestCount` → código 2), `t3_thread_read` com `maxCharsPerItem: 20000` + continuação `itemId`/`textOffset` (último `assistant_message` com status `completed` do run, sem cair para runs antigos; run `failed/cancelled/interrupted` vira erro, nunca sucesso). Erros carregam `threadId` quando a thread já existe; thread inexistente vira `thread_gone`.
- `src/link-store.mjs` — vínculo `discord_user_id → {mcpUrl, token, label, linkedAt, linkVersion}` em memória ou arquivo **AES-256-GCM** (scrypt com salt aleatório por escrita, escrita atômica via temp+rename; `set`/`remove` só atualizam a memória depois do flush, com rollback se o disco falhar; recusa gravar sem chave; arquivo adulterado/corrompido lança erro claro).
- `src/link-command.mjs` — `/link` só em DM (recusa em canal público antes de tocar no token), valida allowlist SSRF + o `/mcp`, nunca ecoa o token nem promete um nível não verificado.
- `src/t3-adapter.mjs` — adapter alternativo via CLI local (`t3 thread ... --wait --json`).
- `src/simulate.mjs` — cenário CLI (real/fake). `src/simulate-mcp.mjs` — cenário MCP real com `/link` + emissão/revogação do token.
- `docs/design.md` — decisões e trade-offs. `docs/research/` — 6 memos de pesquisa que embasaram o desenho.
- `proof/` — transcripts reais.

## Segurança

- **Token = senha.** Só por DM; o bot nunca ecoa, nunca loga; em disco só cifrado.
- **SSRF/allowlist:** no caminho de fetch real o `/link` só aceita hosts da allowlist — por padrão apenas `*.t3coderelay.com` (túnel do T3 Connect); o operador pode liberar outros via `BRIDGE_ALLOWED_MCP_HOSTS` (ex.: `localhost,127.0.0.1` para dev local). O validador isolado (`parseLinkArgs`/`validateMcpUrl`) aceita `https` público quando não há allowlist configurada; com transporte `fetchImpl` injetado (testes) não há rede real. Faixas privadas/loopback/link-local/metadata (127/8, 10/8, 172.16/12, 192.168/16, 169.254/16, CGNAT, `::1`, `::`, v4-mapeado/compatível e NAT64 apontando para essas faixas, `fc00::/7`, `fe80::/10`, `fec0::/10`, `ff00::/8`, `100::/64`, hostnames `localhost`/`.local` — com ponto final normalizado) são sempre bloqueadas salvo se o host estiver explicitamente listado na allowlist; `http` só é aceito para loopback real (`localhost`, 127/8, `::1`) listado por pattern exato; no caminho real o host também é resolvido via DNS (no `/link` e a cada uso do cliente) e recusado se qualquer IP resolvido for privado/loopback; é uma checagem pré-voo — o `fetch` resolve de novo, então TOCTOU residual não é eliminado sem pin de IP; userinfo na URL é rejeitado e o fetch do `/link` e o cliente cacheado usam `redirect: "error"`.
- **Não use** código de `t3 auth pairing create` / `t3 pair` como secret: não fixa nível no prefixo e pode virar sessão ampla de cliente; preferir `t3 auth session issue --subject mcp-client` com `--scope orchestration:read --scope orchestration:operate` (o servidor deriva o teto Supervised desse token; o bot não verifica o nível) ou, no fluxo OAuth, approval codes prefixados (`SUPERVISED-…`) de 5 min.
- **Revogação imediata** via `t3 auth session revoke` / Settings; "revoke all others" derruba também tokens de bot.
- **Sem aprovação pelo bot:** nada de elicitation/pending-request; o membro aprova no T3.
- **Prompt injection do canal** não escala além do teto do token do membro: qualquer ação que peça aprovação para no app dele.
- **Escopo v1:** não há refresh token no OAuth MCP; token expirado/revogado → 401 → bot pede novo `/link` (texto já pronto em `bot.mjs`).

Limitações reais:
- **Superfície Discord simulada:** eventos no formato `MESSAGE_CREATE` + interactions; o `defer` em 0 ms é emit síncrono do simulador, não latência de gateway. Em produção, `/link` deve ser **slash command efêmero** (a recusa em canal público, no simulado, é marcada `ephemeral: true` e manda apagar a mensagem — no Discord real, `MESSAGE_CREATE` não entrega ephemeral); **menção gera resposta pública no canal**, salvo se o bot usar slash/interaction para responder de forma efêmera.
- **Sem streaming parcial** (`/mcp` só expõe marcos e leitura por `t3_thread_read`); só o texto final.
- **Truncamento tratado, com limite:** `t3_thread_read` com `maxCharsPerItem: 20000` e continuação via `itemId`+`textOffset` por no máximo 5 páginas extras por item; acima disso a resposta pode vir cortada.
- **Sem `expiresAt`/nível verificados:** o bot guarda `linkedAt`/`linkVersion`, mas não sabe quando o token expira nem qual o nível dele (o T3 não expõe isso ao cliente MCP); expiração só aparece como 401 na chamada, e o teto é o do ambiente do membro.
- **Espera:** o adapter envia `timeoutMs = min(waitTimeoutMs, 45 s)` a cada `t3_thread_wait` (default `waitTimeoutMs=45_000`, teto de 45 s por chamada) e repete em loop até `maxWaitMs` (10 min). Aprovação de permissão não acorda o `wait` (só `user_input` acorda); o adapter detecta `pendingRequestCount > 0` relendo a thread a cada fatia esgotada e devolve código 2 ("responda ou aprove no seu app T3"). Run `failed/cancelled/interrupted` nunca vira sucesso: o adapter devolve erro (-1) em vez de texto parcial.
- O ambiente precisa ser alcançável pelo bot via HTTPS (T3 Connect) — o bot pode rodar em qualquer lugar com saída para a internet.

Licença MIT — veja [LICENSE](LICENSE).
