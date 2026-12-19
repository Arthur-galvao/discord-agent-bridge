// Guarda os vinculos por membro do Discord: discord_user_id -> { mcpUrl, token, ... }.
// Em memoria por padrao; com filePath, cifra o arquivo inteiro (AES-256-GCM) usando
// uma chave derivada de encryptionKey (scrypt). Nunca grava token em texto plano.

import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const AAD = Buffer.from("discord-agent-bridge/link-store/v1", "utf8");

export function createLinkStore({ filePath, encryptionKey } = {}) {
  if (filePath && (!encryptionKey || encryptionKey.length < 16)) {
    throw new Error("filePath exige encryptionKey com pelo menos 16 caracteres (não gravar segredo em claro).");
  }
  const key = filePath ? scryptSync(encryptionKey, AAD, 32) : undefined;
  const links = new Map();

  if (filePath && existsSync(filePath)) {
    const sealed = JSON.parse(readFileSync(filePath, "utf8"));
    if (sealed.v !== 1) throw new Error(`Versão de link store não suportada: ${sealed.v}`);
    const decipher = createDecipheriv(
      "aes-256-gcm",
      key,
      Buffer.from(sealed.iv, "base64"),
    );
    decipher.setAAD(AAD);
    decipher.setAuthTag(Buffer.from(sealed.tag, "base64"));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(sealed.ciphertext, "base64")),
      decipher.final(),
    ]).toString("utf8");
    for (const [userId, link] of Object.entries(JSON.parse(plain))) links.set(userId, link);
  }

  function flush() {
    if (!filePath) return;
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(AAD);
    const ciphertext = Buffer.concat([
      cipher.update(Buffer.from(JSON.stringify(Object.fromEntries(links)), "utf8")),
      cipher.final(),
    ]);
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(
      filePath,
      JSON.stringify({
        v: 1,
        iv: iv.toString("base64"),
        tag: cipher.getAuthTag().toString("base64"),
        ciphertext: ciphertext.toString("base64"),
      }),
      { encoding: "utf8", mode: 0o600 },
    );
  }

  return {
    get(userId) {
      return links.get(String(userId));
    },
    set(userId, link) {
      links.set(String(userId), link);
      flush();
    },
    remove(userId) {
      const existed = links.delete(String(userId));
      if (existed) flush();
      return existed;
    },
    /**
     * Lista sem expor tokens (para logs/status).
     */
    summary() {
      return [...links.entries()].map(([userId, link]) => ({
        userId,
        mcpUrl: link.mcpUrl,
        label: link.label,
        level: link.level,
        linkedAt: link.linkedAt,
        expiresAt: link.expiresAt,
      }));
    },
  };
}
