import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { ClaudeAgentAdapter, CodexAppServerClient } from '@collab/adapters';
import type { ProviderRole } from '@collab/contracts';
import { EventStore } from '@collab/kernel';
import { Coordinator } from '../src/coordinator.ts';
import { realPlanningPort } from '../src/planning-runner.ts';
import { simulatedPort } from '../src/simulate.ts';

afterEach(() => vi.restoreAllMocks());
const usage = { input: 5, cachedInput: 0, output: 5, reasoning: 0 };
const models = { codex: { model: 'gpt-x', effort: 'high' }, claude: { model: 'claude-x', effort: 'high' } } as const;
const settle = (ms = 5) => new Promise(done => setTimeout(done, ms));

/** The real port over stubbed adapters. Nothing is started and nothing leaves this machine. */
function port() {
  const log: string[] = [];
  let checks: Array<() => void> | null = null;
  const blocked = new Set<ProviderRole>();
  const ends: Partial<Record<ProviderRole, (error?: Error) => void>> = {};
  let codexClient: any;
  let claudeAdapter: any;
  const check = (role: ProviderRole) => async function (this: any) {
    if (role === 'codex') codexClient = this; else claudeAdapter = this;
    log.push(`check ${role}`);
    if (checks) await new Promise<void>(done => checks!.push(done));
    return { ok: !blocked.has(role), predicate: blocked.has(role) ? `${role}.limit` : undefined, billing: { route: 'subscription_allowance' } } as any;
  };
  vi.spyOn(CodexAppServerClient.prototype, 'metadataPreflight').mockImplementation(check('codex'));
  vi.spyOn(ClaudeAgentAdapter.prototype, 'metadataPreflight').mockImplementation(check('claude'));
  vi.spyOn(CodexAppServerClient.prototype, 'listModels').mockResolvedValue([{ model: 'gpt-x', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }]);
  vi.spyOn(ClaudeAgentAdapter.prototype, 'listModels').mockResolvedValue([{ value: 'claude-x', resolvedModel: 'claude-x', supportedEffortLevels: ['high'] }]);
  const running = (role: ProviderRole, result: unknown) => new Promise<any>((resolve, reject) => {
    log.push(`send ${role}`);
    ends[role] = error => error ? reject(error) : resolve(result);
  });
  vi.spyOn(CodexAppServerClient.prototype, 'runBurst').mockImplementation(() => running('codex', { threadId: 't', text: '{}', usage }));
  vi.spyOn(ClaudeAgentAdapter.prototype, 'startBurst').mockImplementation((input: any) => {
    input.abortController.signal.addEventListener('abort', () => ends.claude!(new Error('aborted by the port')));
    return running('claude', { sessionId: 's', text: '{}', usage });
  });
  vi.spyOn(CodexAppServerClient.prototype, 'interruptActiveTurn').mockImplementation(async () => { ends.codex?.(new Error('CODEX_TURN_INTERRUPTED')); });
  const close = vi.spyOn(CodexAppServerClient.prototype, 'close').mockResolvedValue();
  const p = realPlanningPort({ codexBinary: '/unused', environment: {}, models, subscriptionOnly: true }, tmpdir(), 'deep');
  const stop = new AbortController();
  const call = (role: ProviderRole, signal = stop.signal) => {
    const result = p.call({ role, runId: 'run', phase: 'proposal', key: role, prompt: 'x', schema: {}, authorization: { kind: 'user_goal' } as any, signal });
    result.catch(() => {});
    return result;
  };
  return {
    p, log, ends, blocked, stop, call, close,
    codexNotice: (params: unknown) => codexClient.options.onNotification({ method: 'account/rateLimits/updated', params }),
    claudeNotice: (info: unknown) => claudeAdapter.options.onMessage({ type: 'rate_limit_event', rate_limit_info: info }),
    holdChecks: () => { checks = []; },
    releaseChecks: () => { const waiting = checks!; checks = null; waiting.forEach(done => done()); },
  };
}

it('checks both subscriptions once for a pair, immediately before either is sent', async () => {
  const f = port();
  f.holdChecks();
  const pair = [f.call('codex'), f.call('claude')];
  await settle();
  // Nothing leaves while the check is still running.
  expect(f.log).toEqual(['check codex', 'check claude']);
  f.releaseChecks();
  await settle();
  expect(f.log.slice(2).sort()).toEqual(['send claude', 'send codex']);
  f.ends.codex!();
  await pair[0];
  // A later call checks again, even while the other one is still running.
  const repair = f.call('codex');
  await settle();
  expect(f.log.slice(4)).toEqual(['check codex', 'check claude', 'send codex']);
  f.ends.codex!(); f.ends.claude!();
  await Promise.all([repair, pair[1]]);
  await f.p.close();
});

it('uses the start-up check for the first calls only if they follow at once', async () => {
  const f = port();
  await f.p.preflight();
  const pair = [f.call('codex'), f.call('claude')];
  await settle();
  expect(f.log).toEqual(['check codex', 'check claude', 'send codex', 'send claude']);
  f.ends.codex!(); f.ends.claude!();
  await Promise.all(pair);
  await f.p.preflight();
  await new Promise(done => setImmediate(done));
  void f.call('codex');
  await settle();
  expect(f.log.slice(4)).toEqual(['check codex', 'check claude', 'check codex', 'check claude', 'send codex']);
  await f.p.close();
});

it.each([
  ['Codex', (f: ReturnType<typeof port>) => f.codexNotice({ rateLimits: { primary: { usedPercent: 100 } } }), 'CODEX_SUBSCRIPTION_LIMIT_OR_SPEND_CONTROL'],
  ['Claude', (f: ReturnType<typeof port>) => f.claudeNotice({ isUsingOverage: true }), 'CLAUDE_SUBSCRIPTION_LIMIT_OR_OVERAGE'],
] as const)('ends both calls when %s reports its limit, and sends nothing more', async (_name, notice, reason) => {
  const f = port();
  const pair = [f.call('codex'), f.call('claude')];
  await settle();
  notice(f);
  for (const call of pair) await expect(call).rejects.toThrow(reason);
  const sent = f.log.length;
  for (const role of ['codex', 'claude'] as const) await expect(f.call(role)).rejects.toThrow(reason);
  expect(f.log).toHaveLength(sent);
});

it('ends the running call when the check before a repair finds the other subscription blocked', async () => {
  const f = port();
  const [codex, claude] = [f.call('codex'), f.call('claude')];
  await settle();
  f.ends.codex!();
  await codex;
  f.blocked.add('claude');
  await expect(f.call('codex')).rejects.toThrow('PLANNING_BILLING_STOP:subscription_allowance,claude.limit');
  await expect(claude).rejects.toThrow('PLANNING_BILLING_STOP');
  expect(f.log.filter(l => l.startsWith('send'))).toHaveLength(2);
});

it('sends nothing when it is cancelled or closed during the check', async () => {
  for (const end of ['cancel', 'close']) {
    vi.restoreAllMocks();
    const f = port();
    f.holdChecks();
    const pair = [f.call('codex'), f.call('claude')];
    await settle();
    if (end === 'cancel') f.stop.abort(); else await f.p.close();
    f.releaseChecks();
    for (const call of pair) await expect(call).rejects.toThrow('PLANNING_CANCELLED');
    expect(f.log.filter(l => l.startsWith('send'))).toEqual([]);
  }
});

it('stops one call without touching the other when only its signal ends', async () => {
  const f = port();
  const own = new AbortController();
  const claude = f.call('claude', own.signal);
  const codex = f.call('codex');
  await settle();
  own.abort();
  await expect(claude).rejects.toThrow('aborted by the port');
  f.ends.codex!();
  expect((await codex).session).toMatchObject({ id: 't' });
});

it('refuses a second call to a provider that is still answering', async () => {
  const f = port();
  const first = f.call('codex');
  await settle();
  await expect(f.call('codex')).rejects.toThrow('PLANNING_PROVIDER_BUSY');
  f.ends.codex!();
  await first;
});

it('ends the Codex process if a turn ignores its interruption after a billing stop', async () => {
  const f = port();
  vi.spyOn(CodexAppServerClient.prototype, 'interruptActiveTurn').mockResolvedValue();
  vi.spyOn(CodexAppServerClient.prototype, 'turnActive', 'get').mockReturnValue(true);
  const codex = f.call('codex');
  await settle();
  f.close.mockImplementation(async () => { f.ends.codex!(new Error('CODEX_APP_SERVER_EXIT')); });
  f.codexNotice({ rateLimits: { spendControlReached: true } });
  await expect(codex).rejects.toThrow('CODEX_SUBSCRIPTION_LIMIT_OR_SPEND_CONTROL');
  expect(f.close).toHaveBeenCalled();
});

it('lets a simulated review prove which calls overlapped, still with one line per dispatch', async () => {
  for (const overlap of [true, false]) {
    const root = mkdtempSync(join(tmpdir(), 'overlap-log-'));
    const store = new EventStore(join(root, 'test.sqlite'));
    onTestFinished(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
    const log = join(root, 'dispatches.jsonl');
    const coordinator = new Coordinator(store, { codexBinary: '/unused', planning: { overlap: () => overlap, portFactory: () => simulatedPort({ log, delayMs: 5 }) } });
    const id = coordinator.createRun({ goal: 'Measure', planningProfile: 'deep' }, true);
    await (coordinator as any).runReal(id, true);
    const lines = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(lines).toHaveLength(7);
    expect(lines.map(l => l.during)).toEqual(overlap
      ? [[], ['0|proposal:codex'], [], ['0|cross:codex'], [], [], ['0|review:1:codex']]
      : Array(7).fill([]));
  }
});
