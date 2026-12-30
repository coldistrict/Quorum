import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { planningElapsedMs, PROVIDER_ROLES, type PlanningProfile, type ProviderRole, type RunProjection } from '@collab/contracts';
import { EventStore, replay } from '@collab/kernel';
import { Coordinator, type CoordinatorOptions, type CreateRunInput } from '../src/coordinator.ts';
import { MemoryHold } from '../src/memory-hold.ts';
import type { PlanningCall, PlanningResponse } from '../src/planning-runner.ts';
import { fixturePort } from './planning-fixture.ts';

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

/** A call in flight. The test decides how and when it ends. */
interface Held {
  input: PlanningCall;
  /** Ends it with a normal reply, changed first if asked to. */
  reply(change?: (response: PlanningResponse & { output: any }) => void): void;
  fail(message: string): void;
  settled: boolean;
}

function rig(options: {
  profile?: PlanningProfile; run?: Partial<CreateRunInput>; coordinator?: Partial<CoordinatorOptions>;
  onPublish?: (rig: Rig) => void; onCall?: (call: Held) => void; planning?: CoordinatorOptions['planning'];
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'pairs-'));
  const store = new EventStore(join(root, 'test.sqlite'));
  const calls: Held[] = [];
  let resources = { admitHeavyWork: true, degraded: false, serializeAgents: false, reason: null as string | null };
  const memory = new MemoryHold({ settleMs: 0, maxMs: 0 });
  const fixture = fixturePort();
  const coordinator = new Coordinator(store, {
    codexBinary: '/unused', memory, resourceState: () => resources, publish: () => options.onPublish?.(self),
    ...options.coordinator,
    planning: { ...options.planning, portFactory: () => ({
      ...fixture,
      call: input => new Promise((resolve, reject) => {
        const call: Held = {
          input, settled: false,
          reply(change) {
            call.settled = true;
            void fixture.call(input).then(response => {
              change?.(response as PlanningResponse & { output: any });
              resolve(response);
            });
          },
          fail(message) { call.settled = true; reject(new Error(message)); },
        };
        calls.push(call);
        options.onCall?.(call);
        // Like both adapters, an abort ends the call a little later.
        input.signal.addEventListener('abort', () => setTimeout(() => { if (!call.settled) call.fail('aborted'); }, 3), { once: true });
      }),
    }) },
  });
  const id = coordinator.createRun({ goal: 'Plan a learning schedule.', planningProfile: options.profile ?? 'deep', ...options.run }, true);
  onTestFinished(async () => {
    await coordinator.shutdown();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const self = {
    id, store, coordinator, memory, calls,
    file: join(root, 'test.sqlite'),
    get run(): RunProjection { return store.projection(id); },
    get cards() { return store.projection(id).actions; },
    keys: () => calls.map(c => c.input.key),
    open: () => calls.filter(c => !c.settled),
    start: () => { void (coordinator as any).runReal(id, true); },
    resources: (next: Partial<typeof resources>) => { resources = { ...resources, ...next }; },
    answer: (text = 'Two hours.') => coordinator.decideAction(id, store.projection(id).actions[0]!.id, 'Answer', text),
    retry: () => coordinator.decideAction(id, store.projection(id).actions[0]!.id, 'Retry collaboration'),
    /** The next call this provider has open. */
    async held(role: ProviderRole): Promise<Held> {
      await vi.waitFor(() => { if (!self.open().some(c => c.input.role === role)) throw new Error(`no open ${role} call`); }, { interval: 1 });
      return self.open().find(c => c.input.role === role)!;
    },
    async pair() { return { codex: await self.held('codex'), claude: await self.held('claude') }; },
    async card() {
      await vi.waitFor(() => { if (!self.cards.length) throw new Error('no card'); }, { interval: 1 });
      return self.cards[0]!;
    },
    /** Answers everything normally until the review ends. */
    async finish() {
      await vi.waitFor(() => {
        for (const call of self.open()) call.reply();
        if (!self.run.completedAt) throw new Error('not finished: ' + JSON.stringify(self.cards));
      }, { interval: 1, timeout: 5_000 });
    },
  };
  return self;
}
type Rig = ReturnType<typeof rig>;
const pause = (ms = 15) => new Promise(done => setTimeout(done, ms));
const ask = (question: string) => (r: { output: any }) => { r.output = { question, result: null }; };
const reject = (r: { output: any }) => { r.output.result = null; };
const counted = (r: Rig) => PROVIDER_ROLES.map(role => r.run.budgets.provider[role].consumed);
const records = (r: Rig, role: ProviderRole) => r.run.planning!.steps.filter(s => s.role === role && !/^(usage|identity|response|rejected):/.test(s.key)).map(s => s.key);

describe('a pair of independent calls', () => {
  it('runs at once, with both providers shown as working', async () => {
    const r = rig();
    r.start();
    const { codex, claude } = await r.pair();
    expect(r.keys()).toEqual(['0|proposal:codex', '0|proposal:claude']);
    for (const role of PROVIDER_ROLES) {
      expect(r.run.workers[role]).toMatchObject({ state: 'working', activity: 'proposal', startedAt: expect.any(String) });
    }
    expect(r.run.state).toBe('investigating');
    claude.reply();
    await vi.waitFor(() => expect(r.run.workers.claude.state).toBe('waiting_handoff'));
    expect(r.run.workers.codex.state).toBe('working');
    // Neither is committed, and nobody sees the other, until both have ended.
    expect(r.run.openings).toEqual({ codex: null, claude: null });
    codex.reply();
    await r.finish();
    expect(r.run.state).toBe('completed_consensus');
    expect(r.keys()).toHaveLength(7);
    expect(r.run.planning!.reviews.map(x => x.reviewer)).toEqual(['codex', 'claude']);
  });

  it('never shows either provider anything from the same or a later round, whichever ends first', async () => {
    for (const first of PROVIDER_ROLES) {
      const r = rig();
      r.start();
      const peer = first === 'codex' ? 'claude' : 'codex';
      const mark = (call: Held) => `mark-${call.input.key.split('|')[1]}-`;
      for (let stage = 0; stage < 4; stage++) {
        const pair = await r.pair();
        // Everything written so far, by the stage that wrote it.
        for (const call of [pair.codex, pair.claude]) {
          const seen = [...call.input.prompt.matchAll(/mark-[a-z]+:[a-z]+(?::\d+)?-/g)].map(m => m[0]);
          const rounds = seen.filter(m => m.startsWith('mark-cross')).map(m => Number(m.match(/:(\d+)-/)?.[1] ?? 1));
          expect(seen.some(m => m.startsWith('mark-proposal'))).toBe(stage > 0);
          expect(Math.max(0, ...rounds)).toBe(Math.max(0, stage - 1));
        }
        for (const role of [first, peer] as const) {
          const call = pair[role];
          call.reply(({ output }) => {
            if (stage === 0) output.result.body = mark(call) + ' ' + output.result.body;
            else Object.assign(output.result, { verdict: 'revision_requested', rationale: mark(call), objections: [{ id: 'x', severity: 'material', issue: mark(call), correction: `Fix ${stage}`, evidenceIds: ['E1'] }] });
          });
          await vi.waitFor(() => expect(records(r, role)).toHaveLength(stage + 1));
        }
      }
      await r.coordinator.cancelRun(r.id);
    }
  });

  it('keeps the records of each call together and in one order for the next prompt', async () => {
    const r = rig();
    r.start();
    for (const _ of ['proposal', 'round 1']) {
      const { codex, claude } = await r.pair();
      // Both end in the same tick, Claude first.
      claude.reply(x => { x.identity = { model: 'm', effort: 'high' }; });
      codex.reply(x => { x.identity = { model: 'm', effort: 'high' }; });
      await vi.waitFor(() => expect(codex.settled && claude.settled).toBe(true));
    }
    const synthesis = await r.held('codex');
    const steps = r.run.planning!.steps;
    const groups = steps.filter((s, i) => s.attemptId !== steps[i - 1]?.attemptId);
    expect(groups).toHaveLength(4);
    expect(steps.map(s => s.phase).join()).toContain('model_identity,usage,provider_response,proposal,model_identity');
    const { task } = JSON.parse(synthesis.input.prompt.split('\n\n').at(-1)!);
    expect(task.crossReviews.map((s: any) => s.role)).toEqual(['codex', 'claude']);
    await r.finish();
  });
});

describe('when one side of a pair stops', () => {
  it('shows a question only after the other call ends, and an instant answer continues the review', async () => {
    let answered = false;
    // The most eager person possible: answers in the tick the card appears.
    const r = rig({ onPublish: rig => {
      if (answered || !rig.cards.some(c => c.actions.includes('Answer'))) return;
      answered = true;
      expect(rig.open()).toEqual([]);
      void rig.answer();
    } });
    r.start();
    const { codex, claude } = await r.pair();
    codex.reply(ask('How many hours a week?'));
    await pause();
    expect(r.cards).toEqual([]);
    expect(answered).toBe(false);
    claude.reply();
    await vi.waitFor(() => expect(answered).toBe(true));
    // Claude's paid work was saved before the card.
    expect(records(r, 'claude')).toEqual(['0|proposal:claude']);
    await r.finish();
    expect(r.run.state).toBe('completed_consensus');
    expect(r.run.planning!.answers).toMatchObject([{ question: 'How many hours a week?', answer: 'Two hours.' }]);
    expect(r.keys().filter(k => k.startsWith('1|proposal'))).toHaveLength(2);
  });

  it.each(PROVIDER_ROLES)('saves the healthy call when %s fails, and repeats only the failed one on retry', async role => {
    const r = rig();
    r.start();
    const pair = await r.pair();
    const peer = role === 'codex' ? 'claude' : 'codex';
    pair[role].fail('NETWORK_DOWN');
    await pause();
    expect(r.cards).toEqual([]);
    pair[peer].reply();
    const card = await r.card();
    expect(card).toMatchObject({ agent: role, actions: ['Retry collaboration', 'Cancel'] });
    expect(card.body).toContain('NETWORK_DOWN');
    expect(r.run.openings[peer]).toBe(`proposal:${peer}`);
    await r.retry();
    await r.finish();
    expect(r.keys().filter(k => k.includes('proposal'))).toEqual(['0|proposal:codex', '0|proposal:claude', `0|proposal:${role}`]);
  });

  it('posts the finished review when the other final review fails', async () => {
    const r = rig({ profile: 'standard' });
    r.start();
    for (let i = 0; i < 2; i++) { const p = await r.pair(); p.codex.reply(); p.claude.reply(); }
    (await r.held('codex')).reply();
    const { codex, claude } = await r.pair();
    codex.fail('NETWORK_DOWN');
    claude.reply();
    await r.card();
    expect(r.run.planning!.reviews.map(x => x.reviewer)).toEqual(['claude']);
    await r.retry();
    await r.finish();
    expect(r.run.state).toBe('completed_consensus');
  });

  it('repairs a rejected answer while the other call runs, once, and then stops', async () => {
    const r = rig();
    r.start();
    const { codex, claude } = await r.pair();
    codex.reply(reject);
    await vi.waitFor(() => expect(r.keys()).toHaveLength(3));
    const repair = r.calls[2]!;
    expect(repair.input.prompt).toContain('PLANNING_EMPTY_RESULT');
    expect(r.run.planning!.attempts![2]).toMatchObject({ role: 'codex', repairOf: r.run.planning!.attempts![0]!.id });
    expect(claude.settled).toBe(false);
    repair.reply(reject);
    await pause();
    expect(r.cards).toEqual([]);
    claude.reply();
    expect((await r.card()).body).toContain('a corrected attempt did not fix it');
    expect(records(r, 'claude')).toEqual(['0|proposal:claude']);
    expect(r.keys()).toHaveLength(3);
  });

  it('starts no repair once the other side has stopped the review', async () => {
    for (const stop of [ask('Which language?'), null]) {
      const r = rig();
      r.start();
      const { codex, claude } = await r.pair();
      if (stop) codex.reply(stop); else codex.fail('NETWORK_DOWN');
      await pause(3);
      claude.reply(reject);
      await r.card();
      await pause();
      expect(r.keys()).toHaveLength(2);
      expect(r.cards).toHaveLength(1);
    }
  });

  it('puts both questions on one card', async () => {
    const r = rig();
    r.start();
    const { codex, claude } = await r.pair();
    claude.reply(ask('Which city?'));
    codex.reply(ask('Which language?'));
    const card = await r.card();
    expect(card.body).toBe('Codex asks: Which language?\n\nClaude asks: Which city?');
    expect(card.agent).toBeUndefined();
    await r.answer('Rust, in Oslo.');
    const next = await r.pair();
    for (const call of [next.codex, next.claude]) expect(call.input.prompt).toContain('Rust, in Oslo.');
    await r.finish();
  });

  it.each([['codex', 'claude'], ['claude', 'codex']] as const)('shows the question, not the failure, when %s asks and %s fails', async (asks, fails) => {
    for (const askFirst of [true, false]) {
      const r = rig();
      r.start();
      const pair = await r.pair();
      const steps = [() => pair[asks].reply(ask('Which language?')), () => pair[fails].fail('NETWORK_DOWN')];
      if (!askFirst) steps.reverse();
      steps[0]!();
      await pause(3);
      steps[1]!();
      const card = await r.card();
      expect(card).toMatchObject({ agent: asks, actions: ['Answer', 'Use your best judgement', 'Cancel'] });
      expect(card.body).toMatch(/^Which language\?/);
      expect(card.body).toContain('NETWORK_DOWN');
      expect(r.cards).toHaveLength(1);
    }
  });

  it('names both providers when both fail for different reasons, and neither when the reason is shared', async () => {
    for (const shared of [false, true]) {
      const r = rig();
      r.start();
      const { codex, claude } = await r.pair();
      claude.fail(shared ? 'SAME' : 'CLAUDE_RESULT_MISSING');
      codex.fail(shared ? 'SAME' : 'CODEX_TURN_TIMEOUT:t');
      const card = await r.card();
      expect(r.cards).toHaveLength(1);
      expect(card.agent).toBe(shared ? undefined : 'codex');
      if (!shared) expect(card.body).toMatch(/Codex did not finish.*Claude closed the connection/s);
    }
  });
});

describe('a question Codex asks during its call', () => {
  const native = (r: Rig) => (r.coordinator as any).handleCodexServerRequest(r.id, {
    method: 'item/tool/requestUserInput', params: { questions: [{ id: 'hours', question: 'Hours available?' }] },
  }) as Promise<unknown>;

  it('makes both answers out of date once it is answered', async () => {
    const r = rig();
    r.start();
    const { codex, claude } = await r.pair();
    claude.reply();
    await vi.waitFor(() => expect(records(r, 'claude')).toHaveLength(1));
    const asked = native(r);
    expect(r.run.state).toBe('waiting_user');
    await r.answer('Two hours.');
    expect(await asked).toEqual({ answers: { hours: { answers: ['Two hours.'] } } });
    codex.reply();
    const next = await r.pair();
    expect([next.codex, next.claude].map(c => c.input.key)).toEqual(['1|proposal:codex', '1|proposal:claude']);
    expect(r.cards).toEqual([]);
    // Codex's late reply is not saved as a result, and Claude's earlier one is
    // not committed as if it had been written with the answer.
    expect(records(r, 'codex')).toEqual([]);
    expect(r.run.openings).toEqual({ codex: null, claude: null });
    await r.finish();
  });

  it('does not spend a repair on work the answer will replace', async () => {
    const r = rig();
    r.start();
    const { codex, claude } = await r.pair();
    void native(r);
    claude.reply(reject);
    await pause();
    expect(r.keys()).toHaveLength(2);
    // The question is still what the person sees.
    expect(r.run.state).toBe('waiting_user');
    await r.answer();
    codex.reply();
    await r.finish();
    expect(r.keys().filter(k => k === '0|proposal:claude')).toHaveLength(1);
  });

  it('waits for the answer, sending nothing, if Codex finishes without it', async () => {
    const r = rig();
    r.start();
    const { codex, claude } = await r.pair();
    void native(r);
    claude.reply(reject);
    await pause(3);
    codex.reply();
    // Answer every call, so that a review that keeps going would be noticed.
    for (let i = 0; i < 20; i++) { for (const call of r.open()) call.reply(reject); await pause(1); }
    expect(r.keys()).toHaveLength(2);
    expect(r.cards).toMatchObject([{ title: 'Codex needs your input' }]);
    expect(r.run.state).toBe('waiting_user');
    await r.answer();
    await r.finish();
    expect(r.run.planning!.answers).toHaveLength(1);
  });

  it('is all that is left to do when the service restarts while both were running', async () => {
    const r = rig();
    r.start();
    await r.pair();
    void native(r);
    expect(r.run.workers.claude.state).toBe('working');
    // Another service on the same history, as after a crash.
    const store = new EventStore(r.file);
    const next = new Coordinator(store, { codexBinary: '/unused', planning: { portFactory: () => fixturePort() } });
    onTestFinished(async () => { await next.shutdown(); store.close(); });
    const run = store.projection(r.id);
    expect(run.actions).toMatchObject([{ title: 'Codex needs your input' }]);
    expect(Object.values(run.workers).map(w => w.state)).not.toContain('working');
    await next.decideAction(r.id, run.actions[0]!.id, 'Answer', 'Two hours.');
    await vi.waitFor(() => expect(store.projection(r.id).state).toBe('completed_consensus'), { timeout: 5_000 });
  });

  it('drops a question Claude asked before that answer', async () => {
    const r = rig();
    r.start();
    const { codex, claude } = await r.pair();
    void native(r);
    claude.reply(ask('How many hours?'));
    await pause(3);
    await r.answer();
    codex.reply();
    await r.pair();
    expect(r.cards).toEqual([]);
    await r.finish();
  });

  it.each([['before Claude ends', false], ['after the review has stopped', true]])('is still answerable when its call ends first, %s', async (_name, late) => {
    const r = rig();
    r.start();
    const { codex, claude } = await r.pair();
    const asked = native(r);
    codex.fail('CODEX_TURN_TIMEOUT:t');
    await pause(3);
    if (!late) {
      // Claude is still working, so nothing may start yet.
      await r.answer();
      await pause();
      expect(r.keys()).toHaveLength(2);
      claude.reply();
      // The failed call is repeated only when the person says so.
      expect((await r.card()).actions).toEqual(['Retry collaboration', 'Cancel']);
      await r.retry();
    } else {
      claude.reply();
      await asked;
      await vi.waitFor(() => expect(r.cards[0]?.title).toBe('Codex stopped, but still needs your input'));
      expect(r.cards).toHaveLength(1);
      expect(r.cards[0]!.body).toMatch(/^Codex did not finish.*hours: Hours available\?/s);
      await r.answer();
    }
    await r.finish();
    expect(r.run.state).toBe('completed_consensus');
    expect(r.run.planning!.answers).toMatchObject([{ answer: 'Two hours.' }]);
    expect(r.run.planning!.answers[0]!.question).toMatch(/^hours: Hours available\?/);
  });
});

describe('a stop that applies to both providers', () => {
  it('cancels and waits for both calls', async () => {
    const r = rig();
    r.start();
    const { codex, claude } = await r.pair();
    await r.coordinator.cancelRun(r.id);
    expect(codex.settled && claude.settled).toBe(true);
    expect(r.run).toMatchObject({ state: 'cancelled', actions: [] });
    await pause();
    expect(r.keys()).toHaveLength(2);
  });

  it('ends both calls at the time limit with one card', async () => {
    const r = rig({ run: { stopConditions: { maxDurationMinutes: 0.002 } } });
    r.start();
    const { codex, claude } = await r.pair();
    const card = await r.card();
    expect(card.title).toBe('Planning time limit reached');
    expect(codex.settled && claude.settled).toBe(true);
    expect(r.cards).toHaveLength(1);
    expect(r.run.planning!.steps.filter(s => s.phase === 'usage')).toHaveLength(2);
    expect(r.keys()).toHaveLength(2);
  });

  it.each([
    ['codex', 'CODEX_SUBSCRIPTION_LIMIT_OR_SPEND_CONTROL'], ['claude', 'CLAUDE_SUBSCRIPTION_LIMIT_OR_OVERAGE'], ['claude', 'PLANNING_BILLING_STOP:unknown'],
  ] as const)('interrupts the other call on a billing stop from %s (%s)', async (role, reason) => {
    const r = rig();
    r.start();
    const pair = await r.pair();
    const peer = pair[role === 'codex' ? 'claude' : 'codex'];
    pair[role].fail(reason);
    await pause(1);
    expect(peer.input.signal.aborted).toBe(true);
    const card = await r.card();
    expect(peer.settled).toBe(true);
    expect(card.body).toContain(reason);
    expect(card.body).not.toContain('aborted');
    expect(r.cards).toHaveLength(1);
    expect(r.keys()).toHaveLength(2);
  });

  it('shows a billing stop before a question, because an answer would send more work', async () => {
    const r = rig();
    r.start();
    const { codex, claude } = await r.pair();
    codex.reply(ask('Which language?'));
    await pause(3);
    claude.fail('CLAUDE_SUBSCRIPTION_LIMIT_OR_OVERAGE');
    expect((await r.card()).actions).toEqual(['Retry collaboration', 'Cancel']);
    expect(r.cards).toHaveLength(1);
  });

  it('starts nothing while memory is short, lets the running call finish, and continues by itself', async () => {
    const r = rig();
    r.start();
    const { codex, claude } = await r.pair();
    r.resources({ admitHeavyWork: false, degraded: true, serializeAgents: true });
    codex.reply(reject);
    await pause();
    expect(r.cards).toEqual([]);
    expect(r.memory.has(r.id)).toBe(false);
    claude.reply();
    const card = await r.card();
    expect(card.title).toBe('Planning paused for system resources');
    expect(r.keys()).toHaveLength(2);
    await vi.waitFor(() => expect(r.memory.has(r.id)).toBe(true));
    r.resources({ admitHeavyWork: true, degraded: false, serializeAgents: false });
    r.memory.check(true);
    await r.finish();
    expect(r.keys().filter(k => k.includes('proposal'))).toEqual(['0|proposal:codex', '0|proposal:claude', '0|proposal:codex']);
  });
});

describe('the call budget of a pair', () => {
  it('admits both calls or neither', async () => {
    // Quick needs seven calls. With six, nothing may be sent at all.
    const r = rig({ profile: 'quick', planning: { maxCalls: 6 } });
    r.start();
    expect((await r.card()).kind).toBe('budget_exhausted');
    expect(r.keys()).toEqual([]);
  });

  it('spends the last spare call on one repair only, never on both', async () => {
    for (const order of [['codex', 'claude'], ['claude', 'codex']] as const) {
      // Seven calls for a Standard review and one spare.
      const r = rig({ profile: 'standard', run: { budgets: { perProvider: 5, combined: 8 } } });
      r.start();
      const pair = await r.pair();
      // Both are rejected in the same tick.
      for (const role of order) pair[role].reply(reject);
      await vi.waitFor(() => expect(r.keys()).toHaveLength(3));
      await pause();
      expect(r.keys()).toHaveLength(3);
      expect(r.cards).toEqual([]);
      r.open()[0]!.reply();
      const card = await r.card();
      expect(card.kind).toBe('budget_exhausted');
      expect(r.cards).toHaveLength(1);
      expect(counted(r).reduce((a, b) => a + b)).toBe(3);
    }
  });
});

describe('a Mac that is short of memory', () => {
  it('runs a pair in turn, with the choice made again for each pair', async () => {
    const r = rig();
    r.resources({ degraded: true, serializeAgents: true });
    r.start();
    const first = await r.held('codex');
    await pause();
    expect(r.keys()).toEqual(['0|proposal:codex']);
    r.resources({ degraded: false, serializeAgents: false });
    // Recovering halfway does not start the second call early.
    await pause();
    expect(r.keys()).toHaveLength(1);
    first.reply();
    (await r.held('claude')).reply();
    await r.pair();
    expect(r.keys()).toEqual(['0|proposal:codex', '0|proposal:claude', '0|cross:codex', '0|cross:claude']);
    await r.finish();
  });

  it('runs a pair in turn when the review asks for it', async () => {
    const r = rig({ run: { resourceMode: 'serialized' } });
    r.start();
    await r.held('codex');
    await pause();
    expect(r.keys()).toHaveLength(1);
    await r.finish();
  });

  it('goes on one call at a time after a shortage has held the review', async () => {
    const r = rig();
    r.start();
    const pair = await r.pair();
    r.resources({ admitHeavyWork: false, degraded: true, serializeAgents: true });
    for (const call of Object.values(pair)) call.reply();
    // Both drafts are saved, and nothing new starts.
    await vi.waitFor(() => expect(r.memory.has(r.id)).toBe(true));
    expect(r.keys()).toHaveLength(2);
    r.resources({ admitHeavyWork: true, degraded: false, serializeAgents: false });
    r.memory.check(true);
    const first = await r.held('codex');
    await pause();
    expect(r.keys().slice(2)).toEqual(['0|cross:codex']);
    first.reply();
    (await r.held('claude')).reply();
    await r.finish();
  });

  it('does not start the second call after the first stops the review', async () => {
    const r = rig({ planning: { overlap: () => false } });
    r.start();
    (await r.held('codex')).reply(ask('Which language?'));
    await r.card();
    expect(r.keys()).toEqual(['0|proposal:codex']);
  });
});

describe('the time limit', () => {
  const minutes = 60_000;
  it('counts time in which both providers work once, and carries that over a pause', async () => {
    vi.useFakeTimers();
    const r = rig({ profile: 'standard', run: { stopConditions: { maxDurationMinutes: 12 } } });
    const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
    r.start();
    await tick(0);
    const [codex, claude] = r.calls;
    await tick(4 * minutes);
    codex!.reply();
    await tick(2 * minutes);
    claude!.reply(ask('How long?'));
    await tick(0);
    const usage = r.run.planning!.steps.filter(s => s.phase === 'usage');
    expect(usage.map(s => [s.role, s.durationMs / minutes, (s.elapsedMs ?? s.durationMs) / minutes])).toEqual([['codex', 4, 4], ['claude', 6, 2]]);
    expect(planningElapsedMs(r.run.planning!) / minutes).toBe(6);
    // A day of thinking about the question is not provider work.
    await tick(24 * 60 * minutes);
    await r.answer();
    await tick(0);
    // Six of twelve minutes are left, not two.
    await tick(5.9 * minutes);
    expect(r.cards).toEqual([]);
    await tick(0.2 * minutes);
    expect(r.cards[0]?.title).toBe('Planning time limit reached');
  });

  it('leaves out the time the Mac was asleep, whatever is noticed first after waking', async () => {
    for (const first of ['the reply', 'the timer']) {
      vi.useFakeTimers();
      const r = rig({ profile: 'standard', run: { stopConditions: { maxDurationMinutes: 12 } } });
      const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
      r.start();
      await tick(0);
      const [codex, claude] = r.calls;
      await tick(3 * minutes);
      vi.setSystemTime(Date.now() + 8 * 60 * minutes);
      if (first === 'the timer') await tick(20_000);
      // Sleep usually costs the connection. The person can still continue.
      codex!.fail('NETWORK_DOWN'); claude!.fail('NETWORK_DOWN');
      await tick(0);
      expect(r.cards[0]?.actions).toEqual(['Retry collaboration', 'Cancel']);
      expect(planningElapsedMs(r.run.planning!) / minutes).toBeCloseTo(3, 0);
      await r.retry();
      await tick(0);
      expect(r.keys()).toHaveLength(4);
      // The rest of the limit still applies.
      await tick(8 * minutes);
      expect(r.cards).toEqual([]);
      await tick(1.5 * minutes);
      expect(r.cards[0]?.title).toBe('Planning time limit reached');
      vi.useRealTimers();
    }
  });

  it('adds up the calls of a history recorded one call at a time', () => {
    const step = (durationMs: number, elapsedMs?: number) => ({ key: 'k', role: 'codex' as const, phase: 'usage', output: null, durationMs, ...(elapsedMs === undefined ? {} : { elapsedMs }), usage: { input: 0, cachedInput: 0, output: 0, reasoning: 0 }, usageComplete: true });
    expect(planningElapsedMs({ steps: [step(5), step(7), { ...step(100), phase: 'proposal' }] })).toBe(12);
    expect(planningElapsedMs({ steps: [step(5), step(7, 2)] })).toBe(7);
  });
});

// Random replies, delays, questions, failures and shortages. The invariants are
// checked from outside, on every dispatch and every saved event. Set PAIR_SEEDS
// to run many more.
describe('any order of events', () => {
  function random(seed: number) {
    return () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const seeds = Array.from({ length: Number(process.env.PAIR_SEEDS ?? 40) }, (_, i) => i + Number(process.env.PAIR_FROM ?? 1));

  it.each(seeds)('keeps every rule (seed %i)', async seed => {
    const next = random(seed);
    const chance = (p: number) => next() < p;
    const violations: string[] = [];
    let stopped: string | null = null;
    const sent = new Map<string, number>();
    const r = rig({
      profile: chance(0.5) ? 'deep' : 'standard',
      run: { budgets: { perProvider: 6 + Math.floor(next() * 12), combined: 10 + Math.floor(next() * 20) } },
      // Checked in the tick it is sent, not when the loop below notices it.
      onCall: call => {
        if (stopped) violations.push(`${call.input.key} started after ${stopped}`);
        // One try and one repair. More needs the person, or memory to return.
        const times = (sent.get(call.input.key) ?? 0) + 1;
        sent.set(call.input.key, times);
        if (times > 2) violations.push(`${call.input.key} sent ${times} times`);
      },
      onPublish: rig => {
        const decisions = rig.cards.filter(c => !c.id.startsWith('native_input_'));
        if (rig.cards.length > 1) violations.push('two cards at once');
        if (decisions.length && rig.open().length) violations.push('a card while a call is running');
        const { codex, claude } = rig.run.budgets.provider;
        if (codex.consumed > codex.limit || claude.consumed > claude.limit) violations.push('provider budget');
        if (codex.consumed + claude.consumed > rig.run.goal!.usefulWorkBudget.combined!) violations.push('combined budget');
      },
    });
    let seen = 0;
    const answerCalls = () => {
      for (const call of r.calls.slice(seen)) {
        seen++;
        if (r.open().filter(c => c.input.role === call.input.role).length > 1) violations.push('one provider twice at once');
        const outcome = next();
        const delay = Math.floor(next() * 6);
        setTimeout(() => {
          if (call.settled) return;
          if (outcome < 0.05) call.fail('NETWORK_DOWN');
          else if (outcome < 0.07) { stopped = 'a billing stop'; call.fail('PLANNING_BILLING_STOP:unknown'); }
          else if (outcome < 0.11) call.reply(ask(`Question from ${call.input.key}?`));
          else if (outcome < 0.21) call.reply(reject);
          else if (outcome < 0.28 && call.input.role === 'codex' && !r.cards.length) {
            const asked = (r.coordinator as any).handleCodexServerRequest(r.id, { method: 'item/tool/requestUserInput', params: { questions: [{ id: 'q', question: 'Native?' }] } });
            void asked.then(() => call.settled || (chance(0.2) ? call.fail('CODEX_TURN_TIMEOUT:t') : call.reply()));
            // Some calls end, one way or the other, before the person gets to the question.
            if (chance(0.5)) setTimeout(() => call.settled || (chance(0.5) ? call.reply() : call.fail('CODEX_TURN_TIMEOUT:t')), 4);
          } else call.reply();
        }, delay);
      }
    };
    r.start();
    for (let decisions = 0, turns = 0; !r.run.completedAt && turns < 4_000; turns++) {
      answerCalls();
      if (chance(0.03)) { const short = chance(0.5); r.resources({ degraded: short, serializeAgents: short, admitHeavyWork: !short || chance(0.5) }); }
      const card = r.cards[0];
      if (card && chance(0.4)) {
        if (++decisions > 25) { await r.coordinator.cancelRun(r.id); break; }
        stopped = null;
        sent.clear();
        if (card.title === 'Planning paused for system resources' && chance(0.7)) {
          r.resources({ degraded: false, serializeAgents: false, admitHeavyWork: true });
          r.memory.check(true);
          if (r.memory.has(r.id)) violations.push('memory hold did not continue');
        } else {
          const label = ['Answer', 'Retry collaboration', 'Extend budget', 'Keep partial result', 'Cancel'].find(l => card.actions.includes(l))!;
          await r.coordinator.decideAction(r.id, card.id, label, 'Two hours.');
        }
      }
      await pause(chance(0.5) ? 0 : 1);
    }
    expect(violations).toEqual([]);
    // It always ends by itself or by a decision, never by standing still.
    expect(r.run.completedAt, JSON.stringify({ cards: r.cards, open: r.open().map(c => c.input.key), state: r.run.state })).toBeTruthy();
    expect(r.open()).toEqual([]);
    const events = r.store.events(r.id);
    expect(r.store.verifyHashChain(r.id).ok).toBe(true);
    expect(replay(r.id, events)).toEqual(r.run);
    // Each attempt is charged once, and every one that ended is accounted for.
    const p = r.run.planning!;
    expect(p.attempts ?? []).toHaveLength(counted(r).reduce((a, b) => a + b));
    const usage = p.steps.filter(s => s.phase === 'usage');
    expect(new Set(usage.map(s => s.attemptId)).size).toBe(usage.length);
    // The records of one attempt are never split by another's.
    const order = p.steps.map(s => s.attemptId);
    expect(order.filter((a, i) => a !== order[i - 1])).toHaveLength(new Set(order).size);
  }, 20_000);
});
