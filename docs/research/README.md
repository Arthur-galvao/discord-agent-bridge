# Research memos

Pesquisa no fork `t3code` (caminhos de código relativos à raiz do repo T3 Code) que embasou o desenho. Cada memo tem achados verificados, incertezas, direções com trade-offs e perguntas em aberto.

- [01-token-e-relink.md](01-token-e-relink.md) — OAuth MCP só `authorization_code`; token 30 d fixo sem refresh; 401 uniforme; revogação imediata; DCR stateless reaproveita `client_id`.
- [02-alcance-e-vinculo.md](02-alcance-e-vinculo.md) — callback HTTPS do bot aceito; exigência de https/localhost; aprovação hospedada (T3 Connect) vs `/connect-agent`; pairing/approval codes.
- [03-escopos-e-seguranca.md](03-escopos-e-seguranca.md) — níveis e escopos; `linkOrigin` só cerca peer links; ferramentas ocultas a clientes externos; riscos de prompt injection/custódia.
- [04-discord-e-eventos.md](04-discord-e-eventos.md) — `t3_thread_wait` 30/45 s; `t3_thread_read` 30 kB; MCP Events (marcos, sem texto); webhook leases ≤ 1 h; limites do Discord.
- [05-conexao-permanente.md](05-conexao-permanente.md) — por que OAuth expira em 30 d; `t3 auth session issue --subject mcp-client --ttl` como atalho já existente (testado neste repo); opções refresh token / TTL configurável.
- [06-como-membro-informa-conexao.md](06-como-membro-informa-conexao.md) — `t3 mcp url` não é segredo; approval codes prefixados por nível (TTL 5 min, uso único); alerta sobre pairing code plano; recomendação URL + link de authorize / approval code por DM.
