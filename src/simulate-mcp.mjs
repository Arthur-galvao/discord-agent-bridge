// Prova real ponta a ponta via MCP (`/mcp` publico do T3 Code em execucao):
//   /link em DM (URL + token mcp-client de 1 dia) -> @bot em canal -> t3_thread_launch
//   -> t3_thread_wait -> t3_thread_read -> resposta efemera no "Discord" -> follow-up.
// Nenhum token e gravado em transcript/artefato; a sessao e revogada no fim.
//
// Uso: PROOF_PROJECT_ID=<projectId> node src/simulate-mcp.mjs

import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createBot } from "./bot.mjs";
import { handleLinkCommand } from "./link-command.mjs";
import { createLinkStore } from "./link-store.mjs";
import { createMcpBridgeAdapter } from "./mcp-adapter.mjs";
import { createMcpClient, McpHttpError } from "./mcp-client.mjs";

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const proofDir = join(root, "proof");

const EXE = process.env.T3CODE_CLI_EXE ?? "C:\\Users\\Arthur\\AppData\\Local\\Programs\\t3code\\T3 Code (Nightly).exe";
const BIN = process.env.T3CODE_CLI_BIN ?? "C:\\Users\\Arthur\\AppData\\Local\\Programs\\t3code\\resources\\server.asar\\apps\\server\\dist\\bin.mjs";

async function t3(args) {
  const { stdout } = await execFileAsync(EXE, [BIN, ...args], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    maxBuffer: 16 * 1024 * 1024,
    timeout: 240_000,
    windowsHide: true,
  });
  return stdout.trim();
}

const PROOF_PROJECT_ID = process.env.PROOF_PROJECT_ID;
if (!PROOF_PROJECT_ID) {
  console.error("Defina PROOF_PROJECT_ID (id do projeto T3 Code onde as threads serao criadas).");
  process.exit(1);
}
const PROVIDER = process.env.PROOF_PROVIDER ?? "opencode";
const MODEL = process.env.PROOF_MODEL ?? "opencode/muse-ember-1.1-free";

const BOT = { id: "900000000000000001", username: "t3helper" };
const GUILD = "guild-comunidade";
const CHANNEL = "canal-geral";
const ALICE = { id: "100000000000000001", username: "alice", bot: false };
const BOB = { id: "100000000000000002", username: "bob", bot: false };

const urlInfo = JSON.parse(await t3(["mcp", "url", "--json"]));
if (!urlInfo.url) throw new Error("t3 mcp url --json nao retornou url");
const MCP_URL = urlInfo.url;
if (!urlInfo.connect && !MCP_URL.startsWith("https://")) {
  console.error("A URL MCP nao e publica (sem T3 Connect); o bot remoto nao alcanca.", MCP_URL);
  process.exit(1);
}

// Token mcp-client de 1 dia emitido no proprio ambiente (o que cada membro faria na maquina dele).
const issued = JSON.parse(
  await t3([
    "auth", "session", "issue",
    "--subject", "mcp-client",
    "--scope", "orchestration:read",
    "--scope", "orchestration:operate",
    "--ttl", "1d",
    "--label", "discord-bot-proof",
    "--json",
  ]),
);

const lines = [];
const transcript = [];
let exitCode = 0;
let threadIds = {};

function log(line = "") {
  lines.push(line);
  console.log(line);
}

function renderEvents(events) {
  return events.map((ev) => {
    if (ev.type === "reply") {
      return `  [reply] ephemeral=${ev.ephemeral} code=${ev.code ?? "-"} :: ${ev.content}`;
    }
    if (ev.type === "deferReply") {
      return `  [deferReply] ephemeral=${ev.ephemeral} ack em ${Math.round(ev.atMs)} ms (orcamento 3000 ms: ${ev.withinBudget ? "ok" : "ESTOUROU"})`;
    }
    if (ev.type === "editReply") {
      return `  [editReply ${ev.chunk}/${ev.totalChunks}] ephemeral=${ev.ephemeral} thread=${ev.threadId ?? "?"} agentMs=${Math.round(ev.agentMs ?? 0)} status=${ev.status}\n    | ${ev.content}`;
    }
    return `  [${ev.type}]`;
  });
}

try {
  const store = createLinkStore();
  const adapter = createMcpBridgeAdapter({
    store,
    projectId: PROOF_PROJECT_ID,
    modelSelection: { instanceId: PROVIDER, model: MODEL },
    runtimeMode: "approval-required",
  });
  const bot = createBot({ adapter, botUser: BOT, project: PROOF_PROJECT_ID, ephemeral: true });

  log("# Prova real: bot de Discord -> /link por DM -> MCP publico do T3 Code");
  log(`mcp_url: ${MCP_URL}`);
  log(`t3_connect: ${urlInfo.connect}`);
  log(`project_id: ${PROOF_PROJECT_ID}`);
  log(`modelo: ${MODEL} (provider ${PROVIDER})`);
  log(`token emitido: <redacted ${issued.token.length} chars> sessao=${issued.sessionId} expira=${issued.expiresAt}`);
  log("");

  async function runStep(label, fn) {
    const started = performance.now();
    const events = [];
    const outcome = await fn((ev) => events.push(ev));
    transcript.push({ step: label, events, outcome });
    log(`--- ${label} ---`);
    for (const row of renderEvents(events)) log(row);
    log(`  (parede: ${Math.round(performance.now() - started)} ms)`);
    log("");
    return outcome;
  }

  // 0. /link em canal publico deve ser recusado
  await runStep("0. Alice tenta /link em canal publico (deve recusar: token e senha)", (emit) =>
    handleLinkCommand({
      message: {
        id: "link-pub",
        guildId: GUILD,
        channelId: CHANNEL,
        author: ALICE,
        content: `/link ${MCP_URL} ${issued.token}`,
      },
      adapter,
      emit,
    }),
  );

  // 1. /link em DM
  const dmContent = `/link ${MCP_URL} ${issued.token}`;
  await runStep("1. Alice manda /link no DM (URL MCP + token emitido na maquina dela)", (emit) =>
    handleLinkCommand({
      message: { id: "link-dm", guildId: null, channelId: "dm-alice", author: ALICE, content: dmContent },
      adapter,
      emit,
    }),
  );
  transcript.at(-1).contentRedacted = `/link ${MCP_URL} <token:${issued.token.length} chars>`;

  // 2. Alice marca o bot: cria thread via MCP publico
  let receivedAt = performance.now();
  await runStep('2. Alice marca o bot: "Responda exatamente com MCPOK e nada mais."', (emit) =>
    bot.handleMessage(
      {
        id: "m1",
        guildId: GUILD,
        channelId: CHANNEL,
        author: ALICE,
        content: `<@${BOT.id}> Responda exatamente com a palavra MCPOK e nada mais.`,
        __receivedAt: receivedAt,
      },
      emit,
    ),
  );
  threadIds.alice = transcript.at(-1).events.find((ev) => ev.type === "editReply")?.threadId;

  // 3. Bob (sem link) marca o bot: nao pode ir para o ambiente da Alice
  receivedAt = performance.now();
  await runStep("3. Bob marca o bot sem ter feito /link (deve pedir /link, sem tocar no ambiente da Alice)", (emit) =>
    bot.handleMessage(
      {
        id: "m2",
        guildId: GUILD,
        channelId: CHANNEL,
        author: BOB,
        content: `<@${BOT.id}> Responda com OLA`,
        __receivedAt: receivedAt,
      },
      emit,
    ),
  );

  // 4. Follow-up da Alice: mesma thread via t3_thread_send
  receivedAt = performance.now();
  await runStep('4. Follow-up da Alice no mesmo canal: "Agora responda exatamente com MCPOK2 e nada mais."', (emit) =>
    bot.handleMessage(
      {
        id: "m3",
        guildId: GUILD,
        channelId: CHANNEL,
        author: ALICE,
        content: `<@${BOT.id}> Agora responda exatamente com a palavra MCPOK2 e nada mais.`,
        __receivedAt: receivedAt,
      },
      emit,
    ),
  );
  threadIds.aliceFollowUp = transcript.at(-1).events.find((ev) => ev.type === "editReply")?.threadId;
  threadIds.sameThread = threadIds.alice === threadIds.aliceFollowUp;

  // 5. Revoga a sessao emitida e confirma 401 num cliente novo
  await t3(["auth", "session", "revoke", issued.sessionId]);
  let revokedStatus;
  try {
    const fresh = createMcpClient({ url: MCP_URL, token: issued.token });
    await fresh.initialize();
    revokedStatus = 200;
  } catch (error) {
    revokedStatus = error instanceof McpHttpError ? error.status : `erro:${error?.message}`;
  }
  log("--- 5. Revogacao do token ---");
  log(`  t3 auth session revoke ${issued.sessionId} -> cliente novo recebeu: ${revokedStatus} (esperado 401)`);
  log("");

  log("--- Resumo ---");
  log(`  link salvo: ${store.summary().map((s) => `${s.userId}@${s.mcpUrl}`).join(", ")}`);
  log(`  thread da Alice: ${threadIds.alice}`);
  log(`  follow-up usou a mesma thread: ${threadIds.sameThread}`);
  const bobEvents = transcript.find((t) => t.step.startsWith("3."))?.events ?? [];
  log(`  Bob sem link: ${bobEvents.at(-1)?.content ?? "sem resposta"}`);
  log(`  token revogado -> status: ${revokedStatus}`);

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  await mkdir(proofDir, { recursive: true });
  const textOut = join(proofDir, `local-proof-mcp-real-${stamp}.txt`);
  const jsonOut = join(proofDir, `local-proof-mcp-real-${stamp}.json`);
  const serializedTranscript = JSON.parse(
    JSON.stringify({ ...{ transcript }, token: "<redacted>" }).replaceAll(issued.token, "<redacted>"),
  );
  await writeFile(textOut, lines.join("\n"), "utf8");
  await writeFile(
    jsonOut,
    JSON.stringify(
      {
        mode: "real-mcp",
        stamp,
        mcpUrl: MCP_URL,
        t3Connect: urlInfo.connect,
        projectId: PROOF_PROJECT_ID,
        model: `${PROVIDER}/${MODEL}`,
        runtimeMode: "approval-required",
        issuedSessionId: issued.sessionId,
        expiresAt: issued.expiresAt,
        threadIds,
        revokedTokenStatus: revokedStatus,
        transcript: serializedTranscript.transcript,
      },
      null,
      2,
    ),
    "utf8",
  );
  console.log(`\nartefatos: ${textOut}`);
  console.log(`artefatos: ${jsonOut}`);
} catch (error) {
  exitCode = 1;
  log(`ERRO: ${error?.stack ?? error}`);
  await t3(["auth", "session", "revoke", issued.sessionId]).catch(() => {});
} finally {
  await t3(["auth", "session", "revoke", issued.sessionId]).catch(() => {});
}
process.exit(exitCode);
