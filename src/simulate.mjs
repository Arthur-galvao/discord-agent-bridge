// Simulador do gateway do Discord para a prova local.
// Uso:
//   node src/simulate.mjs --real   (chama o T3 Code real via `t3 thread`)
//   node src/simulate.mjs --fake   (adaptador determinista, sem custo de modelo)
// A "superficie Discord" e simulada (eventos no formato MESSAGE_CREATE + interaction).
// O T3 Code, o servidor rodando e o modelo sao REAIS no modo --real.

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createBot } from "./bot.mjs";
import { createFakeAdapter, createT3CliAdapter } from "./t3-adapter.mjs";
import { chunkDiscordMessage, DISCORD_MESSAGE_LIMIT } from "./discord.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const proofDir = join(root, "proof");
const mode = process.argv.includes("--real") ? "real" : "fake";

const BOT = { id: "900000000000000001", username: "t3helper" };
const GUILD = "guild-comunidade";
const CHANNEL = "canal-geral";

const adapter =
  mode === "real"
    ? createT3CliAdapter({
        provider: process.env.PROOF_PROVIDER ?? "opencode",
        model: process.env.PROOF_MODEL ?? "opencode/muse-ember-1.1-free",
      })
    : createFakeAdapter({
        replies: [
          "PONG",
          "BEMVINDO",
          "PONG2",
          "x".repeat(4500),
        ],
        delayMs: 25,
      });

const bot = createBot({
  adapter,
  botUser: BOT,
  project: process.env.PROOF_PROJECT ?? root,
  ephemeral: true,
});

let receivedAt = 0;
const message = (id, author, content, extra = {}) => ({
  id,
  guildId: GUILD,
  channelId: CHANNEL,
  author,
  content,
  __receivedAt: receivedAt,
  ...extra,
});

const ALICE = { id: "100000000000000001", username: "alice", bot: false };
const BOB = { id: "100000000000000002", username: "bob", bot: false };

const scenario = [
  { label: "1. Alice marca o bot pela primeira vez (deve criar thread e responder)", msg: message("m1", ALICE, `<@${BOT.id}> Responda exatamente com a palavra PONG e nada mais.`) },
  { label: "2. Bot fala com ele mesmo (deve ser ignorado: filtro author.bot)", msg: message("m2", { id: BOT.id, username: "t3helper", bot: true }, `<@${BOT.id}> PONG`) },
  { label: "3. Bob marca o bot (deve criar thread propria do Bob)", msg: message("m3", BOB, `<@${BOT.id}> Responda exatamente com a palavra BEMVINDO e nada mais.`) },
  { label: "4. Alice manda follow-up no mesmo canal (deve continuar a MESMA thread dela)", msg: message("m4", ALICE, `<@${BOT.id}> Agora responda exatamente com a palavra PONG2 e nada mais.`) },
  { label: "5. Mensagem sem mencionar o bot (deve ser ignorada)", msg: message("m5", ALICE, "conversa normal no canal, sem mencao") },
];

// Prova de chunking com o mesmo nucleo do bot (adaptador falso, entrada controlada).
const longText = Array.from({ length: 60 }, (_, i) => `linha ${String(i + 1).padStart(2, "0")}: ${"conteudo ".repeat(8)}`).join("\n");
const chunks = chunkDiscordMessage(longText, DISCORD_MESSAGE_LIMIT);

const transcript = [];
const lines = [];
lines.push(`# Prova local do bot de Discord -> agentes T3 Code`);
lines.push(`modo: ${mode}`);
lines.push(`projeto: ${process.env.PROOF_PROJECT ?? root}`);
lines.push(`adaptador: ${mode === "real" ? "CLI t3 thread (T3 Code real)" : "fake (deterministico)"}`);
lines.push(`ephemeral: true (resposta privada do autor)`);
lines.push("");

function box(title, rows) {
  lines.push(`--- ${title} ---`);
  for (const row of rows) lines.push(row);
  lines.push("");
}

for (const step of scenario) {
  receivedAt = performance.now();
  step.msg.__receivedAt = receivedAt;
  const events = [];
  const started = performance.now();
  const outcome = await bot.handleMessage(step.msg, (ev) => events.push(ev));
  const wallMs = performance.now() - started;

  transcript.push({ step: step.label, message: { author: step.msg.author.username, content: step.msg.content }, ignored: outcome.ignored, events });

  if (outcome.ignored) {
    box(step.label, [`  (ignorada: ${outcome.ignored}) — nenhuma resposta enviada`]);
    continue;
  }
  const rows = [];
  for (const ev of events) {
    if (ev.type === "deferReply") {
      rows.push(`  [deferReply] ephemeral=${ev.ephemeral}  ack em ${Math.round(ev.atMs)} ms (orcamento ${3000} ms: ${ev.withinBudget ? "ok" : "ESTOUROU"})`);
    } else if (ev.type === "editReply") {
      const preview = ev.content.length > 160 ? `${ev.content.slice(0, 160)}…` : ev.content;
      rows.push(`  [editReply ${ev.chunk}/${ev.totalChunks}] ephemeral=${ev.ephemeral} thread=${ev.threadId ?? "?"} agentMs=${Math.round(ev.agentMs ?? 0)} status=${ev.status}`);
      rows.push(`    | ${preview.replace(/\n/g, "\n    | ")}`);
    }
  }
  rows.push(`  (parede total: ${Math.round(wallMs)} ms)`);
  box(step.label, rows);
}

lines.push(`--- 6. Chunking de mensagem longa (regra de 2000 chars do Discord) ---`);
lines.push(`  original: ${longText.length} chars -> ${chunks.length} chunks: [${chunks.map((c) => c.length).join(", ")}]`);
lines.push(`  todos <= ${DISCORD_MESSAGE_LIMIT}: ${chunks.every((c) => c.length <= DISCORD_MESSAGE_LIMIT)}`);
lines.push("");

await mkdir(proofDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const textOut = join(proofDir, `local-proof-${mode}-${stamp}.txt`);
const jsonOut = join(proofDir, `local-proof-${mode}-${stamp}.json`);
await writeFile(textOut, lines.join("\n"), "utf8");
await writeFile(jsonOut, JSON.stringify({ mode, stamp, transcript, chunking: { original: longText.length, sizes: chunks.map((c) => c.length) } }, null, 2), "utf8");

console.log(lines.join("\n"));
console.log(`artefatos: ${textOut}`);
console.log(`artefatos: ${jsonOut}`);
