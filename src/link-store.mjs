// Guarda os vinculos por membro do Discord: discord_user_id -> { mcpUrl, token, ... }.
// Em memoria por padrao; com filePath, cifra o arquivo inteiro (AES-256-GCM) usando
// uma chave derivada de encryptionKey (scrypt com salt aleatorio por escrita).
// Nunca grava token em texto plano. Escrita atomica (temp no mesmo dir + rename).

import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const AAD = Buffer.from("discord-agent-bridge/link-store/v1", "utf8");

function corruptedError(filePath, cause) {
  const detail = cause?.message ?? String(cause);
  const error = new Error(`Link store corrompido ou ilegivel (${filePath}): ${detail}`, { cause });
  error.code = "link_store_corrupted";
  return error;
}

function deriveKey(encryptionKey, salt) {
  return scryptSync(encryptionKey, salt, 32);
}

export function createLinkStore({ filePath, encryptionKey } = {}) {
  if (filePath && (!encryptionKey || encryptionKey.length < 16)) {
    throw new Error("filePath exige encryptionKey com pelo menos 16 caracteres (não gravar segredo em claro).");
  }
  const links = new Map();

  if (filePath && existsSync(filePath)) {
    let sealed;
    try {
      sealed = JSON.parse(readFileSync(filePath, "utf8"));
    } catch (error) {
      throw corruptedError(filePath, error);
    }
    if (sealed === null || typeof sealed !== "object" || Array.isArray(sealed)) {
      throw corruptedError(filePath, new Error("conteudo selado nao e um objeto"));
    }
    if (sealed.v !== 1 && sealed.v !== 2) {
      throw corruptedError(filePath, new Error(`versao de link store nao suportada: ${sealed.v}`));
    }
    for (const field of ["iv", "tag", "ciphertext"]) {
      if (typeof sealed[field] !== "string" || sealed[field].length === 0) {
        throw corruptedError(filePath, new Error(`campo ${field} ausente/invalido no arquivo selado`));
      }
    }
    if (sealed.v === 2 && (typeof sealed.salt !== "string" || sealed.salt.length === 0)) {
      throw corruptedError(filePath, new Error("salt ausente no arquivo selado"));
    }
    try {
      // v1 usava o AAD como salt fixo; v2 usa salt aleatorio por escrita (gravado no arquivo).
      const salt = sealed.v === 2 ? Buffer.from(sealed.salt, "base64") : AAD;
      if (salt.length === 0) throw new Error("salt ausente no arquivo selado");
      const key = deriveKey(encryptionKey, salt);
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(sealed.iv, "base64"));
      decipher.setAAD(AAD);
      decipher.setAuthTag(Buffer.from(sealed.tag, "base64"));
      const plain = Buffer.concat([
        decipher.update(Buffer.from(sealed.ciphertext, "base64")),
        decipher.final(),
      ]).toString("utf8");
      const parsed = JSON.parse(plain);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        const kind = parsed === null ? "null" : Array.isArray(parsed) ? "array" : typeof parsed;
        throw new Error(`conteudo selado nao e um mapa de vinculos (veio ${kind})`);
      }
      for (const [userId, link] of Object.entries(parsed)) {
        if (link === null || typeof link !== "object" || Array.isArray(link)) {
          throw new Error(`vinculo invalido para ${userId} (esperado objeto)`);
        }
        links.set(userId, link);
      }
    } catch (error) {
      throw corruptedError(filePath, error);
    }
  }

  function flush() {
    if (!filePath) return;
    const salt = randomBytes(16);
    const key = deriveKey(encryptionKey, salt);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(AAD);
    const ciphertext = Buffer.concat([
      cipher.update(Buffer.from(JSON.stringify(Object.fromEntries(links)), "utf8")),
      cipher.final(),
    ]);
    const payload = JSON.stringify({
      v: 2,
      salt: salt.toString("base64"),
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      ciphertext: ciphertext.toString("base64"),
    });
    const dir = dirname(filePath);
    mkdirSync(dir, { recursive: true });
    const tmpPath = `${filePath}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
    try {
      writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
      renameSync(tmpPath, filePath);
    } catch (error) {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // limpeza best-effort do temp
      }
      throw error;
    }
  }

  return {
    get(userId) {
      return links.get(String(userId));
    },
    set(userId, link) {
      const id = String(userId);
      const previous = links.get(id);
      links.set(id, link);
      try {
        flush();
      } catch (error) {
        // Disco falhou: desfaz a memoria para nao "ter" um vinculo que nao existe.
        if (previous === undefined) links.delete(id);
        else links.set(id, previous);
        throw error;
      }
    },
    remove(userId) {
      const id = String(userId);
      if (!links.has(id)) return false;
      const previous = links.get(id);
      links.delete(id);
      try {
        flush();
      } catch (error) {
        links.set(id, previous);
        throw error;
      }
      return true;
    },
    delete(userId) {
      return this.remove(userId);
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
