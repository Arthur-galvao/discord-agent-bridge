import test from "node:test";
import assert from "node:assert/strict";
import { createBot } from "../src/bot.mjs";
import { createFakeAdapter } from "../src/t3-adapter.mjs";
import {
  DISCORD_MESSAGE_LIMIT,
  chunkDiscordMessage,
  parseMentionEvent,
  sessionKey,
} from "../src/discord.mjs";

const BOT = { id: "900000000000000001", username: "t3helper" };
const ALICE = { id: "111", username: "alice", bot: false };
const BOB = { id: "222", username: "bob", bot: false };
const msg = (author, content, extra = {}) => ({
  guildId: "g1",
  channelId: "c1",
  author,
  content,
  __receivedAt: 0,
  ...extra,
});

test("mencao: aceita e limpa mencao; ignora bot e sem mencao", () => {
  assert.deepEqual(parseMentionEvent(msg(ALICE, `<@${BOT.id}>  oi  tudo bem `), BOT.id), {
    accepted: true,
    prompt: "oi tudo bem",
  });
  assert.deepEqual(parseMentionEvent(msg(ALICE, `<@!${BOT.id}> oi`), BOT.id), {
    accepted: true,
    prompt: "oi",
  });
  assert.equal(parseMentionEvent(msg({ ...BOT, bot: true }, `<@${BOT.id}> oi`), BOT.id).reason, "author_is_bot");
  assert.equal(parseMentionEvent(msg(ALICE, "sem mencao"), BOT.id).reason, "not_mentioned");
  assert.equal(parseMentionEvent(msg(ALICE, `<@${BOT.id}>   `), BOT.id).reason, "empty_prompt");
});

test("chunking: nenhum chunk passa de 2000 e o texto e preservado", () => {
  const text = Array.from({ length: 120 }, (_, i) => `linha ${i}: ${"a".repeat(40)}`).join("\n");
  const chunks = chunkDiscordMessage(text, DISCORD_MESSAGE_LIMIT);
  assert.ok(chunks.length > 1);
  for (const c of chunks) assert.ok(c.length <= DISCORD_MESSAGE_LIMIT, `chunk de ${c.length}`);
  const normalized = (s) => s.replace(/\s+/g, " ").trim();
  assert.equal(normalized(chunks.join("\n")), normalized(text));
});

test("bot: defer imediato, roteamento por author.id e thread reaproveitada", async () => {
  const adapter = createFakeAdapter({ replies: ["r1", "r2", "r3"] });
  const bot = createBot({ adapter, botUser: BOT, project: "P" });

  const a1 = await bot.handleMessage(msg(ALICE, `<@${BOT.id}> um`));
  assert.equal(a1.events[0].type, "deferReply");
  assert.equal(a1.events[0].withinBudget, true);
  assert.equal(a1.events[0].ephemeral, true);
  assert.equal(a1.events.at(-1).content, "r1");

  const b1 = await bot.handleMessage(msg(BOB, `<@${BOT.id}> dois`));
  assert.equal(b1.events.at(-1).content, "r2");
  assert.match(adapter.calls[1].kind, /^start$/);

  const a2 = await bot.handleMessage(msg(ALICE, `<@${BOT.id}> tres`));
  assert.equal(a2.events.at(-1).content, "r3");
  assert.equal(adapter.calls[2].kind, "send");
  assert.equal(adapter.calls[2].threadId, a1.events.at(-1).threadId);
  assert.ok(a1.events.at(-1).threadId);
});

test("bot: ignora mensagens de outros bots sem chamar o adapter", async () => {
  const adapter = createFakeAdapter();
  const bot = createBot({ adapter, botUser: BOT, project: "P" });
  const r = await bot.handleMessage(msg({ id: "9", username: "outro", bot: true }, `<@${BOT.id}> oi`));
  assert.equal(r.ignored, "author_is_bot");
  assert.equal(adapter.calls.length, 0);
});

test("chave de sessao separa servidor/canal/usuario", () => {
  assert.equal(sessionKey(msg(ALICE, "x")), "g1:c1:111");
  assert.notEqual(sessionKey(msg(ALICE, "x")), sessionKey(msg(BOB, "x")));
});
