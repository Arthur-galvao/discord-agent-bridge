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
◀── editReply efêmero (só Alice vê) ──  texto final do assistant_message         agente roda Supervised (aprovações no app)
                                        guarda thread da Alice por (guild, canal, autor)
/bob: @bot faz Y    ──MESSAGE_CREATE──▶ links[bob.id]     ──Bearer──▶ https://<env-bob>/mcp  (ambiente e thread do Bob)
/link <url> <token> (só DM) ──────────▶ valida initialize+tools/list e guarda cifrado (AES-256-GCM)
```

- **Mesmo bot, destinos diferentes:** o bot é um só; cada membro conecta o próprio ambiente com `/link` (URL MCP + token emitido na máquina dele). O roteamento é sempre por `message.author.id` — nunca pelo texto da mensagem.
- **Sem token do membro, sem resposta:** quem ainda não fez `/link` recebe um aviso efêmero e nada é chamado no ambiente de outra pessoa.
- **Aprovações fora do escopo:** o bot só chama `t3_thread_launch`, `t3_thread_send`, `t3_thread_wait` e `t3_thread_read`. Nível do token = **Supervised** (`approval-required`): o agente pausa no app T3 do membro para qualquer ação que precise de aprovação; o bot não aprova nada.
- **Threads criadas pelo bot apenas:** o mapa `guild:canal:author.id → threadId` é a única memória de conversa; follow-up vai para a mesma thread via `t3_thread_send`.

## Prova real (executada em 2026-12-19)

Ambiente: T3 Code `v0.1.17-nightly.20261217.6361`, `/mcp` público `https://prod-9879b4ec2e0648fe.t3coderelay.com/mcp` (T3 Connect), modelo free `opencode/muse-ember-1.1-free`, thread em `runtimeMode=approval-required`.

| Passo | Resultado real |
|---|---|
| 0. Alice tenta `/link` em canal público | recusado (`dm_only`), nada salvo |
| 1. Alice manda `/link <url> <token>` no DM | validado via MCP `initialize` + `tools/list`: **74 ferramentas**; token guardado (nunca ecoado) |
| 2. Alice marca o bot ("responda MCPOK") | `defer` em **0 ms** → `t3_thread_launch` via `/mcp` → `MCPOK` em **3,16 s**, thread `mcp:790ed5ad-…`, efêmero |
| 3. Bob (sem link) marca o bot | "Você ainda não conectou seu agente…" — nenhuma chamada ao ambiente da Alice |
| 4. Follow-up da Alice | `t3_thread_send` na **mesma thread** → `MCPOK2` em **1,82 s** |
| 5. `t3 auth session revoke` | cliente novo com o token antigo recebe **401** |

Artefatos (transcript sem token; token substituído por `<redacted>`):
- [proof/local-proof-mcp-real-2026-12-19T15-41-48-748Z.txt](proof/local-proof-mcp-real-2026-12-19T15-41-48-748Z.txt) / [.json](proof/local-proof-mcp-real-2026-12-19T15-41-48-748Z.json)
- Prova anterior via CLI local (`t3 thread start/send --wait --json`, sem OAuth/túnel): [proof/local-proof-real-2026-12-19T13-03-10-988Z.txt](proof/local-proof-real-2026-12-19T13-03-10-988Z.txt)
- Testes: `node --test test/` → **11/11** (bot, chunking, MCP client, adapter MCP, link store cifrado, `/link`, roteamento por `author.id`).

## Setup do membro (o que gera o "secret" do `/link`)

Na máquina dele, com o T3 Code rodando e exposto (T3 Connect / túnel https):

```powershell
# 1) URL MCP pública do environment
t3 mcp url --json
# {"url":"https://<host>.t3coderelay.com/mcp","connect":true}

# 2) Token mcp-client de vida longa (Supervised garantido pelo servidor; revogue quando quiser)
t3 auth session issue --subject mcp-client `
  --scope orchestration:read --scope orchestration:operate `
  --ttl 365d --label "Discord bot" --token-only
```

Depois manda os dois valores para o bot **por DM**: `/link <url-mcp> <token>`. O `--subject mcp-client` é a string que o `/mcp` aceita (`EnvironmentAuth.authenticateMcpClient`); o token resultante tem teto `approval-required`, expira quando o TTL escolhido vencer e é revogável em **Settings → Sharing & access** ou `t3 auth session revoke <sessionId>`.

## Rodar

Requer Node 20+ (testado com Node 26) e um T3 Code rodando com projectId conhecido.

```powershell
node --test test/                      # testes unitários (sem custo)
node src/simulate.mjs --fake           # prova local determinística (adaptador falso)
node src/simulate.mjs --real           # CLI local `t3 thread` (sem OAuth)
$env:PROOF_PROJECT_ID="<projectId>"; node src/simulate-mcp.mjs   # prova real via /mcp público
```

Variáveis: `PROOF_PROJECT_ID` (obrigatória na prova MCP), `PROOF_PROVIDER`/`PROOF_MODEL` (default `opencode` / `opencode/muse-ember-1.1-free`), `T3CODE_CLI_EXE`/`T3CODE_CLI_BIN` (default: instalação Windows do T3 Code Nightly).

## Estrutura

- `src/discord.mjs` — parsing de menção, filtro de bots, chunking 2000, chave de sessão.
- `src/bot.mjs` — núcleo: defer < 3 s → roteia por `author.id` → edição em chunks/efêmero.
- `src/mcp-client.mjs` — cliente MCP Streamable HTTP mínimo (JSON-RPC 2.0, `MCP-Session-Id`, SSE/JSON, sem dependências).
- `src/mcp-adapter.mjs` — adapter real: `linkMember`, `startThread` → `t3_thread_launch`, `sendToThread` → `t3_thread_send`, `t3_thread_wait` (loop ≤ 45 s), `t3_thread_read` (último `assistant_message` do run).
- `src/link-store.mjs` — vínculo `discord_user_id → {mcpUrl, token, label, linkedAt}` em memória ou arquivo **AES-256-GCM** (scrypt; recusa gravar sem chave).
- `src/link-command.mjs` — `/link` só em DM, valida contra o `/mcp`, nunca ecoa o token.
- `src/t3-adapter.mjs` — adapter alternativo via CLI local (`t3 thread ... --wait --json`).
- `src/simulate.mjs` — cenário CLI (real/fake). `src/simulate-mcp.mjs` — cenário MCP real com `/link` + emissão/revogação do token.
- `docs/design.md` — decisões e trade-offs. `docs/research/` — 6 memos de pesquisa que embasaram o desenho.
- `proof/` — transcripts reais.

## Segurança

- **Token = senha.** Só por DM; o bot nunca ecoa, nunca loga; em disco só cifrado.
- **Não use** código de `t3 auth pairing create` / `t3 pair` como secret: não fixa nível no prefixo e pode virar sessão ampla de cliente; preferir `t3 auth session issue --subject mcp-client` (teto Supervised) ou, no fluxo OAuth, approval codes prefixados (`SUPERVISED-…`) de 5 min.
- **Revogação imediata** via `t3 auth session revoke` / Settings; "revoke all others" derruba também tokens de bot.
- **Sem aprovação pelo bot:** nada de elicitation/pending-request; o membro aprova no T3.
- **Prompt injection do canal** não escala além do teto Supervised: qualquer ação que peça aprovação para no app do membro.
- **Escopo v1:** não há refresh token no OAuth MCP; token expirado/revogado → 401 → bot pede novo `/link` (texto já pronto em `bot.mjs`).

Limitações: gateway Discord simulado; sem stream parcial (`/mcp` só expõe marcos e leitura por `t3_thread_read`); turnos > 45 s são aguardados em loop até 10 min; o ambiente precisa ser alcançável pelo bot via HTTPS (T3 Connect) — o bot pode rodar em qualquer lugar com saída para a internet.

Licença MIT — veja [LICENSE](LICENSE).
