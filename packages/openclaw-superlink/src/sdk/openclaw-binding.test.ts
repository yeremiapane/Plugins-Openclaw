
import { test } from "node:test";
import assert from "node:assert/strict";
import { createOpenClawHost } from "./openclaw-binding.js";
import type {
  OpenClawPluginApi,
  OpenClawToolContext,
  OpenClawToolFactory,
  OpenClawRegisterToolOptions,
  OpenClawCliCommand,
  OpenClawCliRegistrar,
  OpenClawRegisterCliOptions,
  OpenClawPluginService,
} from "./openclaw-host-types.js";
import type { ToolDefinition } from "./adapter.js";

interface RegisterToolCall {
  factory: OpenClawToolFactory;
  opts: OpenClawRegisterToolOptions | undefined;
}

class FakeApi implements OpenClawPluginApi {
  readonly registerToolCalls: RegisterToolCall[] = [];
  registerTool(factory: OpenClawToolFactory, opts?: OpenClawRegisterToolOptions): void {
    this.registerToolCalls.push({ factory, opts });
  }
}

function makeCtx(senderIsOwner: boolean, assertInvocationCurrent?: () => void): OpenClawToolContext {
  return {
    senderIsOwner,
    assertInvocationCurrent: assertInvocationCurrent ?? (() => undefined),
  };
}

function noopSignal(): AbortSignal {
  return new AbortController().signal;
}

function hostResult(value: unknown): unknown {
  return { content: [{ type: "text", text: JSON.stringify(value) }], details: { status: "completed" } };
}

test("registerTool forwards a FUNCTION to api.registerTool, never a plain object (H-1)", () => {
  const api = new FakeApi();
  const host = createOpenClawHost(api);
  const def: ToolDefinition = {
    name: "fake_tool",
    description: "fake",
    handler: async (_input, owner) => ({ isOwner: owner.senderIsOwner() }),
  };

  host.tools.registerTool(def);

  assert.equal(api.registerToolCalls.length, 1);
  const captured: unknown = api.registerToolCalls[0]!.factory;
  assert.equal(typeof captured, "function");
});

test("the SAME registered tool reflects each invocation's OWN ctx independently — owner is built fresh per call, never cached/hoisted", async () => {
  const api = new FakeApi();
  const host = createOpenClawHost(api);
  const def: ToolDefinition = {
    name: "fake_tool",
    description: "fake",
    handler: async (_input, owner) => ({ isOwner: owner.senderIsOwner() }),
  };
  host.tools.registerTool(def);
  const factory = api.registerToolCalls[0]!.factory;

  const ownerCtx = makeCtx(true);
  const notOwnerCtx = makeCtx(false);

  const toolFromOwnerCtx = factory(ownerCtx);
  const toolFromNotOwnerCtx = factory(notOwnerCtx);

  const resultOwner = await toolFromOwnerCtx.execute("call-1", {}, noopSignal(), () => undefined);
  const resultNotOwner = await toolFromNotOwnerCtx.execute("call-2", {}, noopSignal(), () => undefined);

  assert.deepEqual(resultOwner, hostResult({ isOwner: true }));
  assert.deepEqual(resultNotOwner, hostResult({ isOwner: false }));

  const resultOwnerAgain = await toolFromOwnerCtx.execute("call-3", {}, noopSignal(), () => undefined);
  assert.deepEqual(resultOwnerAgain, hostResult({ isOwner: true }));
});

test("execute re-checks assertInvocationCurrent both BEFORE and AFTER the handler body runs", async () => {
  const api = new FakeApi();
  const host = createOpenClawHost(api);
  let handlerCalls = 0;
  const def: ToolDefinition = {
    name: "fake_tool",
    description: "fake",
    handler: async () => {
      handlerCalls += 1;
      return { ok: true };
    },
  };
  host.tools.registerTool(def);
  const factory = api.registerToolCalls[0]!.factory;

  let assertCalls = 0;
  const ctx = makeCtx(true, () => {
    assertCalls += 1;
  });
  const tool = factory(ctx);
  await tool.execute("call-1", {}, noopSignal(), () => undefined);

  assert.equal(handlerCalls, 1);
  assert.equal(assertCalls, 2, "assertInvocationCurrent must be checked once before and once after the handler body");
});

test("execute refuses BEFORE the handler runs if the invocation is already stale", async () => {
  const api = new FakeApi();
  const host = createOpenClawHost(api);
  let handlerCalls = 0;
  const def: ToolDefinition = {
    name: "fake_tool",
    description: "fake",
    handler: async () => {
      handlerCalls += 1;
      return { ok: true };
    },
  };
  host.tools.registerTool(def);
  const factory = api.registerToolCalls[0]!.factory;

  const ctx = makeCtx(true, () => {
    throw new Error("invocation is no longer current");
  });
  const tool = factory(ctx);

  await assert.rejects(
    () => tool.execute("call-1", {}, noopSignal(), () => undefined),
    /no longer current/,
  );
  assert.equal(handlerCalls, 0, "handler must never run once the invocation is already stale");
});

test("execute wraps a successful handler resolution into the host's {content,details} ToolResult shape, not the bare domain object", async () => {
  const api = new FakeApi();
  const host = createOpenClawHost(api);
  const def: ToolDefinition = {
    name: "fake_tool",
    description: "fake",
    handler: async () => ({ conversationId: "conv-1", peerId: "peer-1" }),
  };
  host.tools.registerTool(def);
  const factory = api.registerToolCalls[0]!.factory;
  const tool = factory(makeCtx(true));

  const result = await tool.execute("call-1", {}, noopSignal(), () => undefined);

  assert.deepEqual(result, hostResult({ conversationId: "conv-1", peerId: "peer-1" }));
});


test("registerCommand throws (fail-closed) when the host api has no registerCli, instead of silently no-opping", () => {
  const api = new FakeApi();
  const host = createOpenClawHost(api);
  assert.throws(
    () => host.commands.registerCommand({ name: "cmd", description: "d", handler: () => undefined }),
    /registerCli/,
  );
});

test("registerService throws (fail-closed) when the host api has no registerService, instead of silently no-opping", () => {
  const api = new FakeApi();
  const host = createOpenClawHost(api);
  assert.throws(
    () =>
      host.services.registerService({
        name: "svc",
        start: async () => undefined,
        stop: async () => undefined,
      }),
    /registerService/,
  );
});

interface FakeCliCommand {
  name: string;
  desc?: string;
  argSpec?: string;
  allowUnknown?: boolean;
  actionFn?: (...args: unknown[]) => void | Promise<void>;
}

function fakeProgram(): { program: OpenClawCliCommand; commands: FakeCliCommand[] } {
  const commands: FakeCliCommand[] = [];
  const make = (rec: FakeCliCommand): OpenClawCliCommand => {
    const cmd: OpenClawCliCommand = {
      command(name) {
        const child: FakeCliCommand = { name };
        commands.push(child);
        return make(child);
      },
      description(text) {
        rec.desc = text;
        return cmd;
      },
      argument(name) {
        rec.argSpec = name;
        return cmd;
      },
      allowUnknownOption(allow) {
        rec.allowUnknown = allow ?? true;
        return cmd;
      },
      action(fn) {
        rec.actionFn = fn;
        return cmd;
      },
    };
    return cmd;
  };
  return { program: make({ name: "openclaw" }), commands };
}

class FakeFullApi extends FakeApi {
  readonly cliCalls: { registrar: OpenClawCliRegistrar; opts: OpenClawRegisterCliOptions }[] = [];
  readonly services: OpenClawPluginService[] = [];
  registerCli = (registrar: OpenClawCliRegistrar, opts: OpenClawRegisterCliOptions): void => {
    this.cliCalls.push({ registrar, opts });
  };
  registerService = (service: OpenClawPluginService): void => {
    this.services.push(service);
  };
}

test("registerCommand calls api.registerCli(registrar, opts) with an explicit root descriptor (host drops registrations without one)", () => {
  const api = new FakeFullApi();
  createOpenClawHost(api).commands.registerCommand({ name: "superlink", description: "desc", handler: () => undefined });
  assert.equal(api.cliCalls.length, 1);
  const call = api.cliCalls[0]!;
  assert.equal(typeof call.registrar, "function");
  assert.deepEqual(call.opts.descriptors, [{ name: "superlink", description: "desc", hasSubcommands: true }]);
});

test("the CLI registrar wires a passthrough command and the action hands argv to the handler verbatim", async () => {
  const api = new FakeFullApi();
  const seen: string[][] = [];
  createOpenClawHost(api).commands.registerCommand({
    name: "superlink",
    description: "desc",
    handler: (argv) => {
      seen.push(argv);
    },
  });
  const { program, commands } = fakeProgram();
  await api.cliCalls[0]!.registrar({ program });
  assert.equal(commands.length, 1);
  const c = commands[0]!;
  assert.equal(c.name, "superlink");
  assert.equal(c.desc, "desc");
  assert.equal(c.argSpec, "[args...]");
  assert.equal(c.allowUnknown, true);
  await c.actionFn!(["join", "--token", "t", "--hub=https://h"], {}, {});
  await c.actionFn!(undefined, {}, {});
  await c.actionFn!(["status", 42], {}, {});
  assert.deepEqual(seen, [["join", "--token", "t", "--hub=https://h"], [], ["status"]]);
});

test("registerService registers {id, start, stop} delegating to the BackgroundService, dropping the host ctx", async () => {
  const api = new FakeFullApi();
  const calls: string[] = [];
  createOpenClawHost(api).services.registerService({
    name: "svc",
    start: async (...args: unknown[]) => {
      calls.push(`start:${args.length}`);
    },
    stop: async (...args: unknown[]) => {
      calls.push(`stop:${args.length}`);
    },
  });
  assert.equal(api.services.length, 1);
  const svc = api.services[0]!;
  assert.equal(svc.id, "svc");
  await svc.start({ logger: {} });
  await svc.stop!({ logger: {} });
  assert.deepEqual(calls, ["start:0", "stop:0"]);
});
