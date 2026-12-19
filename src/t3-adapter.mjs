// Adapter local: chama o CLI `t3 thread` do T3 Code ja instalado, sem OAuth e sem tunel.
// Usa o Electron empacotado como Node (mesmo caminho do t3.cmd) para evitar quoting de shell.

import { spawn } from "node:child_process";

const DEFAULT_EXE = "C:\\Users\\Arthur\\AppData\\Local\\Programs\\t3code\\T3 Code (Nightly).exe";
const DEFAULT_BIN = "C:\\Users\\Arthur\\AppData\\Local\\Programs\\t3code\\resources\\server.asar\\apps\\server\\dist\\bin.mjs";

export function createT3CliAdapter(options = {}) {
  const exe = options.exe ?? process.env.T3CODE_CLI_EXE ?? DEFAULT_EXE;
  const bin = options.bin ?? process.env.T3CODE_CLI_BIN ?? DEFAULT_BIN;
  const home = options.home ?? process.env.T3CODE_HOME ?? undefined;
  const spawnImpl = options.spawnImpl ?? spawn;

  function runCli(args, timeoutMs = 10 * 60 * 1000) {
    return new Promise((resolve) => {
      const started = performance.now();
      const child = spawnImpl(exe, [bin, ...args], {
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: "1",
          ...(home === undefined ? {} : { T3CODE_HOME: home }),
        },
        windowsHide: true,
      });
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (d) => (stdout += d));
      child.stderr?.on("data", (d) => (stderr += d));
      const timer = setTimeout(() => child.kill(), timeoutMs);
      child.on("error", (error) => {
        clearTimeout(timer);
        resolve({ code: -1, stdout, stderr: `${stderr}\n${error.message}`, ms: performance.now() - started });
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code: code ?? -1, stdout, stderr, ms: performance.now() - started });
      });
    });
  }

  function parseJson(stdout) {
    const line = stdout.trim().split(/\r?\n/).filter(Boolean).pop();
    try {
      return JSON.parse(line);
    } catch {
      return undefined;
    }
  }

  const base = options.provider
    ? ["--provider", options.provider, "--model", options.model]
    : [];

  return {
    async startThread({ project, prompt, title }) {
      const args = [
        "thread",
        "start",
        project,
        prompt,
        ...(title ? ["--title", title] : []),
        ...base,
        "--wait",
        "--json",
      ];
      const r = await runCli(args);
      const parsed = parseJson(r.stdout);
      return { ...r, parsed, threadId: parsed?.threadId, reply: parsed?.reply, status: parsed?.status };
    },
    async sendToThread({ threadId, prompt }) {
      const args = ["thread", "send", threadId, prompt, "--wait", "--json"];
      const r = await runCli(args);
      const parsed = parseJson(r.stdout);
      return { ...r, parsed, reply: parsed?.reply, status: parsed?.status };
    },
  };
}

/** Adapter falso para testes unitarios/demos deterministas. */
export function createFakeAdapter({ replies = [], delayMs = 10 } = {}) {
  let index = 0;
  const calls = [];
  const rawReply = (fallback) => {
    const next = replies[index] ?? fallback;
    index += 1;
    return next;
  };
  return {
    calls,
    async startThread({ prompt, title }) {
      const started = performance.now();
      await new Promise((r) => setTimeout(r, delayMs));
      const reply = rawReply(`echo(start): ${prompt}`);
      calls.push({ kind: "start", prompt, title });
      return { code: 0, stdout: "", stderr: "", ms: performance.now() - started, threadId: `fake-thread-${index}`, reply, status: "completed" };
    },
    async sendToThread({ threadId, prompt }) {
      const started = performance.now();
      await new Promise((r) => setTimeout(r, delayMs));
      const reply = rawReply(`echo(send ${threadId}): ${prompt}`);
      calls.push({ kind: "send", threadId, prompt });
      return { code: 0, stdout: "", stderr: "", ms: performance.now() - started, reply, status: "completed" };
    },
  };
}
