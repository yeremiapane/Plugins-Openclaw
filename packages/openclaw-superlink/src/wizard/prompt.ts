// Questions the installer asks in the user's own terminal. Secret answers are not echoed.
//
// One implementation reads lines from any stream, so the same code runs with a person typing (TTY) and with
// answers piped in (tests, CI, the Docker end-to-end test).

import { createInterface } from "node:readline";
import { Writable } from "node:stream";

export interface AskOptions {
  default?: string;
  /** Do not echo what is typed. */
  secret?: boolean;
  /** Return a message to reject the answer and ask again; undefined accepts it. */
  validate?: (value: string) => string | undefined;
}

export interface Prompter {
  say(line: string): void;
  ask(question: string, opts?: AskOptions): Promise<string>;
  /** Pick one of the options by number. Returns the chosen key. */
  choose(question: string, options: readonly { key: string; label: string }[], defaultKey?: string): Promise<string>;
  confirm(question: string, defaultYes?: boolean): Promise<boolean>;
  close(): void;
}

const MAX_ATTEMPTS = 5;

export class InputEnded extends Error {
  constructor() {
    super("input ended before the installer got all its answers");
  }
}

/** Wrap a prompter around a line source. `readLine` resolves undefined at end of input. */
export function createPrompter(
  readLine: (muted: boolean) => Promise<string | undefined>,
  write: (text: string) => void,
  close: () => void = () => undefined,
): Prompter {
  const line = async (muted: boolean): Promise<string> => {
    const v = await readLine(muted);
    if (v === undefined) throw new InputEnded();
    return v.replace(/\r$/, "");
  };

  const ask: Prompter["ask"] = async (question, opts = {}) => {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      write(`${question}${opts.default !== undefined && !opts.secret ? ` [${opts.default}]` : ""}: `);
      let v = (await line(opts.secret === true)).trim();
      if (opts.secret) write("\n");
      if (v === "" && opts.default !== undefined) v = opts.default;
      const problem = opts.validate?.(v);
      if (problem === undefined) return v;
      write(`  ${problem}\n`);
    }
    throw new Error("too many invalid answers");
  };

  return {
    say: (l) => write(`${l}\n`),
    ask,
    choose: async (question, options, defaultKey) => {
      write(`${question}\n`);
      options.forEach((o, i) => write(`  ${i + 1}) ${o.label}\n`));
      const defIndex = defaultKey === undefined ? undefined : options.findIndex((o) => o.key === defaultKey) + 1;
      const answer = await ask("Choose a number", {
        ...(defIndex ? { default: String(defIndex) } : {}),
        validate: (v) => (/^\d+$/.test(v) && Number(v) >= 1 && Number(v) <= options.length ? undefined : `enter a number from 1 to ${options.length}`),
      });
      return options[Number(answer) - 1]!.key;
    },
    confirm: async (question, defaultYes = true) => {
      const a = await ask(`${question} (${defaultYes ? "Y/n" : "y/N"})`, {
        default: defaultYes ? "y" : "n",
        validate: (v) => (/^(y|yes|n|no)$/i.test(v) ? undefined : "answer y or n"),
      });
      return /^y/i.test(a);
    },
    close,
  };
}

/** The real thing: stdin/stdout, with the echo switched off for secret answers. */
export function createTerminalPrompter(input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout): Prompter {
  let muted = false;
  const gate = new Writable({
    write(chunk, _enc, cb) {
      if (!muted) output.write(chunk);
      cb();
    },
  });
  const rl = createInterface({ input, output: gate, terminal: (input as { isTTY?: boolean }).isTTY === true });
  const it = rl[Symbol.asyncIterator]();
  return createPrompter(
    async (secret) => {
      muted = secret;
      try {
        const r = await it.next();
        return r.done ? undefined : r.value;
      } finally {
        muted = false;
      }
    },
    (t) => void output.write(t),
    () => rl.close(),
  );
}

/** Answers from a list, for tests. Records what was shown. */
export function createScriptedPrompter(answers: readonly string[]): Prompter & { shown: string[]; asked: { secret: boolean }[] } {
  const queue = [...answers];
  const shown: string[] = [];
  const asked: { secret: boolean }[] = [];
  const p = createPrompter(
    async (secret) => {
      asked.push({ secret });
      return queue.shift();
    },
    (t) => void shown.push(t),
  );
  return Object.assign(p, { shown, asked });
}
