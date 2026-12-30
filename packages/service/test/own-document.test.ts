import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { answerMarkdown, DECIDED_FOR_YOU, handledObjections, type RunProjection } from '@collab/contracts';
import { applyEdits, documentDigest, EventStore, replay, suppliedDocument, unanchoredFindings } from '@collab/kernel';
import { Coordinator, type CreateRunInput } from '../src/coordinator.ts';
import { MORE_TIME_ACTION, planningSchema, type PlanningCall, type PlanningOptions } from '../src/planning-runner.ts';
import { fixturePort } from './planning-fixture.ts';

const TEXT = '# Garden plan\r\n\r\nDig the beds in *March*.\r\n\r\nPlant everything in one weekend.\r\n';
type Fixture = Parameters<typeof fixturePort>[0];

async function review(input: Partial<CreateRunInput>, fixture: Fixture = {}, planning: Partial<PlanningOptions> = {}, change?: (call: PlanningCall, output: any) => any, close?: () => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), 'own-document-'));
  const store = new EventStore(join(root, 'test.sqlite'));
  const calls: PlanningCall[] = [];
  const coordinator = new Coordinator(store, {
    codexBinary: '/unused',
    planning: { codexBinary: '/unused', retryDelayMs: 1, ...planning, portFactory: () => {
      const port = fixturePort({ ...fixture, calls });
      return { ...port, ...(close ? { close } : {}), async call(call) {
        const response = await port.call(call);
        return change ? { ...response, output: await change(call, response.output) ?? response.output } : response;
      } };
    } },
  });
  onTestFinished(async () => { await coordinator.shutdown(); store.close(); rmSync(root, { recursive: true, force: true }); });
  const id = coordinator.createRun({ goal: 'Will this work?', mode: 'real', workflow: 'planning', ...input });
  const run = () => store.projection(id);
  const settled = async () => {
    await vi.waitFor(() => expect(run().completedAt || run().actions.length).toBeTruthy(), { timeout: 5_000 });
    return run();
  };
  return { root, store, coordinator, id, run, settled, calls };
}
const stages = (calls: PlanningCall[]) => calls.map(call => `${call.phase}:${call.role}`);
const packet = (call: PlanningCall) => JSON.parse(call.prompt.slice(call.prompt.lastIndexOf('\n\n') + 2));
const documentInput = { document: { name: 'garden.md', text: TEXT } };

it('reviews a document as written in two calls when nobody objects', async () => {
  const r = await review(documentInput);
  const run = await r.settled();
  expect(stages(r.calls).sort()).toEqual(['review:claude', 'review:codex']);
  expect(run).toMatchObject({ state: 'completed_consensus', goal: { planningProfile: 'quick' } });
  expect(run.planning!.documents).toHaveLength(1);
  const [doc] = run.planning!.documents;
  expect(doc).toMatchObject({ author: 'owner', title: 'Garden plan', body: TEXT.replaceAll('\r\n', '\n') });
  expect(r.calls[0]!.schema).toEqual(planningSchema('review', true));
  expect(answerMarkdown(run)).toBe(doc!.body + '\n');
  expect(replay(r.id, r.store.events(r.id))).toEqual(r.store.projection(r.id));
});

it('changes only the passages that were objected to, and says what became of each objection', async () => {
  const r = await review(documentInput, { reject: true });
  const run = await r.settled();
  expect(stages(r.calls).slice(2)).toEqual(['revision:codex', expect.any(String), expect.any(String)]);
  expect(run.state).toBe('completed_consensus');
  const [first, second] = run.planning!.documents;
  expect(second!.author).toBe('codex');
  expect(second!.body).toBe(first!.body.replace('one weekend.', 'one weekend. Two short sessions per week are enough.'));
  expect(second!.body.startsWith('# Garden plan\n\nDig the beds in *March*.')).toBe(true);
  expect(handledObjections(run.planning!)).toEqual([{
    id: '1:claude:time', raisedBy: 'claude', issue: 'The schedule exceeds the available time.', disposition: 'addressed', reason: 'The last sentence now sets a smaller schedule.',
  }]);
  // Both checkers see what was objected to before.
  for (const call of r.calls.slice(3)) expect(packet(call).task.priorReviews.flatMap((v: any) => v.objections)).toHaveLength(1);
  const saved = readFileSync(join(r.root, 'documents', r.id, 'current.md'), 'utf8');
  expect(saved.startsWith('# Garden plan\n\nDig')).toBe(true);
  expect(saved).toContain('claude: The schedule exceeds the available time. — Fixed: The last sentence now sets a smaller schedule.');
});

it('leaves the document alone when the writer disagrees with every objection', async () => {
  const r = await review(documentInput, { reject: true, unchanged: true });
  const run = await r.settled();
  expect(r.calls).toHaveLength(3);
  expect(run.planning!.documents).toHaveLength(1);
  expect(run).toMatchObject({ state: 'completed_disagreement', planning: { revisionStop: expect.stringContaining('no change to your document') } });
  expect(handledObjections(run.planning!)).toMatchObject([{ disposition: 'retained', reason: 'The person chose this schedule.' }]);
  expect(answerMarkdown(run)).toContain('Not approved by both reviewers');
});

it('asks once for the passage a finding means, then keeps it with a note', async () => {
  const r = await review(documentInput, { reject: true, unchanged: true }, {}, (call, output) => {
    if (call.phase !== 'review' || !output.result.objections.length) return;
    output.result.objections[0].quote = 'Words the document never uses.';
  });
  const run = await r.settled();
  expect(stages(r.calls).filter(s => s === 'review:claude')).toHaveLength(2);
  const claude = r.calls.filter(call => call.role === 'claude');
  expect(claude[1]!.prompt).toContain('REVIEW_QUOTE_NOT_FOUND');
  expect(run.planning!.reviews.find(v => v.reviewer === 'claude')!.objections[0]).toMatchObject({ quote: '', missing: expect.stringContaining('could not be found') });
});

it('refuses text it cannot review', async () => {
  const create = (document: unknown, more: Partial<CreateRunInput> = {}) => () => {
    const store = new EventStore(':memory:');
    try { return new Coordinator(store, { codexBinary: '/unused' }).createRun({ goal: 'Check', document: document as any, ...more }, true); } finally { store.close(); }
  };
  expect(create({ name: 'a', text: ' \n' })).toThrow('DOCUMENT_EMPTY');
  expect(create({ name: 'a', text: 'a\0b' })).toThrow('DOCUMENT_NOT_TEXT');
  expect(create({ name: 'a', text: 'a'.repeat(100_001) })).toThrow('DOCUMENT_TOO_LONG');
  expect(create('text')).toThrow('INVALID_DOCUMENT');
  expect(create({ name: 'a', text: 'fine' }, { planningProfile: 'deep' })).toThrow('INVALID_DOCUMENT_REVIEW');
});

it('replaces a passage only where it can be found once', () => {
  const edit = (find: string, replace = 'x') => ({ find, replace, reason: 'why' });
  expect(applyEdits('one two three', [edit('three', '3'), edit('one', '1')])).toBe('1 two 3');
  expect(applyEdits('one two', [edit(' two', '')])).toBe('one');
  expect(() => applyEdits('one one', [edit('one')])).toThrow('DOCUMENT_EDIT_AMBIGUOUS');
  expect(() => applyEdits('one', [edit('two')])).toThrow('DOCUMENT_EDIT_NOT_FOUND');
  expect(() => applyEdits('one two', [edit('one two'), edit('two')])).toThrow('DOCUMENT_EDIT_OVERLAP');
  expect(() => applyEdits('one', [edit('one', 'one')])).toThrow('DOCUMENT_EDIT_INVALID');
  const finding = (quote: string, missing = '') => ({ id: 'a', severity: 'material' as const, issue: 'i', correction: 'c', evidenceIds: [], quote, missing });
  expect(unanchoredFindings([finding('dig the “beds”'), finding('', 'A budget'), finding('nowhere'), finding('')], 'Dig the\n**"beds"**')).toHaveLength(2);
});

it('will not store a version that differs outside its listed changes', async () => {
  const r = await review(documentInput, { reject: true, unchanged: true });
  await r.settled();
  const store = new EventStore(':memory:');
  onTestFinished(() => store.close());
  const events = r.store.events(r.id);
  for (const event of events.slice(0, events.findIndex(e => e.type === 'planning_finished'))) store.append(event as any);
  const previous = store.projection(r.id).planning!.documents[0]!;
  const content = { ...previous, body: previous.body + 'Sneaked in.', edits: [{ find: 'March', replace: 'April', reason: 'Later.' }], changes: ['Later.'], dispositions: [{ objectionId: '1:claude:time', disposition: 'addressed' as const, reason: 'Later.' }] };
  expect(() => store.append({
    runId: r.id, actor: 'codex', type: 'document_posted', idempotencyKey: 'sneak',
    payload: { document: { ...content, number: 2, author: 'codex', revision: documentDigest(content) } },
  } as any)).toThrow('DOCUMENT_CHANGED_OUTSIDE_EDITS');
});

it('decides for an absent person after one reminder, and still asks if the model insists', async () => {
  const goal = { goal: 'Plan a learning schedule.', planningProfile: 'quick' as const, unattended: true };
  const asked: string[] = [];
  const once = await review(goal, {}, {}, (call, output) => {
    if (call.role !== 'codex' || call.phase !== 'proposal') return;
    asked.push(call.prompt);
    if (asked.length === 1) return { question: 'How many hours?', result: null };
    output.result.assumptions = [`${DECIDED_FOR_YOU} five hours a week.`];
  });
  expect((await once.settled()).state).toBe('completed_consensus');
  expect(asked).toHaveLength(2);
  expect(asked[0]).toContain('Do not ask any');
  expect(asked[1]).toContain('Nobody is available to answer');
  // Reviewers do not add to the list; the writer makes one list of what the plan really does.
  for (const call of once.calls) {
    expect(call.prompt, call.key).toContain('Do not ask any');
    expect(call.prompt.includes('record it as an assumption'), call.key).toBe(['proposal', 'synthesis', 'revision'].includes(call.phase));
    expect(call.prompt.includes('Give each decision once'), call.key).toBe(['synthesis', 'revision'].includes(call.phase));
  }

  const insists = await review(goal, {}, {}, call => call.role === 'codex' && call.phase === 'proposal' ? { question: 'How many hours?', result: null } : undefined);
  expect((await insists.settled()).actions).toMatchObject([{ body: 'How many hours?', actions: ['Answer', 'Use your best judgement', 'Cancel'] }]);
});

it('repeats a failed call once when unattended, but never one about money or sign-in', async () => {
  const goal = { goal: 'Plan a learning schedule.', planningProfile: 'quick' as const, unattended: true };
  const failing = (message: string, times: number) => {
    let left = times;
    return (call: PlanningCall) => { if (call.role === 'claude' && call.phase === 'cross_review' && left-- > 0) throw new Error(message); };
  };
  const once = await review(goal, {}, {}, failing('NETWORK_DOWN', 1));
  expect((await once.settled()).state).toBe('completed_consensus');
  expect(once.calls).toHaveLength(8);

  const twice = await review(goal, {}, {}, failing('NETWORK_DOWN', 2));
  expect((await twice.settled()).actions[0]!.actions).toContain('Retry collaboration');
  expect(stages(twice.calls).filter(s => s === 'cross_review:claude')).toHaveLength(2);

  for (const message of ['CLAUDE_SUBSCRIPTION_LIMIT_OR_OVERAGE', 'You have hit your usage limit',
    'CODEX_RPC:-32600:codex account authentication required', 'OAuth token has expired', 'Please run /login']) {
    const money = await review(goal, {}, {}, failing(message, 1));
    expect((await money.settled()).actions).toHaveLength(1);
    expect(stages(money.calls).filter(s => s === 'cross_review:claude')).toHaveLength(1);
  }
  const attended = await review({ ...goal, unattended: false }, {}, {}, failing('NETWORK_DOWN', 1));
  expect((await attended.settled()).actions).toHaveLength(1);
});

it('gives more time in fixed steps, and longer plans more of it', async () => {
  const r = await review({ goal: 'Plan it.', planningProfile: 'quick', planningLength: 'full' });
  const run = await r.settled();
  expect(run.goal).toMatchObject({ planningLength: 'full', stopConditions: { maxDurationMinutes: 25 } });
  expect(r.calls[0]!.prompt).toContain('at most 4000 words');
  const brief: RunProjection = await (await review({ goal: 'Plan it.', planningProfile: 'quick', planningLength: 'brief' })).settled();
  expect(brief.goal).not.toHaveProperty('planningLength');

  const slow = await review({ goal: 'Plan it.', planningProfile: 'quick', stopConditions: { maxDurationMinutes: 0.001 } }, {}, {},
    () => new Promise(resolve => setTimeout(resolve, 80)));
  const stopped = await slow.settled();
  expect(stopped.actions[0]!.actions).toContain(MORE_TIME_ACTION);
  slow.coordinator.decideAction(slow.id, stopped.actions[0]!.id, MORE_TIME_ACTION);
  expect(slow.run().planning!.extraMinutes).toBe(10);
  await vi.waitFor(() => expect(slow.run().state).toBe('completed_consensus'), { timeout: 5_000 });
});

it('ends when a requirement is not met but nobody says what to change', async () => {
  for (const unattended of [false, true]) {
    const r = await review({ ...documentInput, unattended, completionEvidence: ['Names a budget'] }, { conditions: ['Names a budget'], unmet: true }, {}, (call, output) => {
      if (call.phase === 'review') output.result.verdict = 'disagreement';
    });
    const run = await r.settled();
    expect(stages(r.calls).sort()).toEqual(['review:claude', 'review:codex']);
    expect(run).toMatchObject({ state: 'completed_disagreement', actions: [], planning: { fulfillment: 'unmet' } });
    expect(run.planning!.issues).toContain('Required condition is unmet or unconfirmed: Names a budget');
  }
});

it('does not end a document review that nobody finished, even when unattended', async () => {
  const slow = () => new Promise(resolve => setTimeout(resolve, 80));
  const r = await review({ ...documentInput, unattended: true, stopConditions: { maxDurationMinutes: 0.001 } }, {}, {}, slow);
  const run = await r.settled();
  expect(run.completedAt).toBeFalsy();
  expect(run.actions[0]!.actions).toEqual([MORE_TIME_ACTION, 'Cancel']);
  expect(run.actions[0]!.body).toContain('there is no answer yet');
});

it('goes on after more time was allowed while the providers were still closing', async () => {
  const slow = () => new Promise(resolve => setTimeout(resolve, 80));
  const r = await review({ goal: 'Plan it.', planningProfile: 'quick', stopConditions: { maxDurationMinutes: 0.001 } }, {}, {}, slow,
    () => new Promise(resolve => setTimeout(resolve, 300)));
  const stopped = await r.settled();
  r.coordinator.decideAction(r.id, stopped.actions[0]!.id, MORE_TIME_ACTION);
  await vi.waitFor(() => expect(r.run().state).toBe('completed_consensus'), { timeout: 5_000 });
});

it('does not start again after a cancel while the providers were still closing', async () => {
  const slow = () => new Promise(resolve => setTimeout(resolve, 80));
  const r = await review({ goal: 'Plan it.', planningProfile: 'quick', stopConditions: { maxDurationMinutes: 0.001 } }, {}, {}, slow,
    () => new Promise(resolve => setTimeout(resolve, 300)));
  const stopped = await r.settled();
  const before = r.calls.length;
  r.coordinator.decideAction(r.id, stopped.actions[0]!.id, 'Cancel');
  await new Promise(resolve => setTimeout(resolve, 500));
  expect(r.calls).toHaveLength(before);
  expect(r.run().state).toBe('cancelled');
});

it('needs a reason for every objection, also from a writer who changes nothing', async () => {
  const r = await review(documentInput, { reject: true, unchanged: true }, {}, (call, output) => {
    if (call.phase === 'revision') output.result.dispositions = [{ objectionId: 'nobody:said:this', disposition: 'retained', reason: 'Fine as it is.' }];
  });
  const run = await r.settled();
  expect(run.completedAt).toBeFalsy();
  expect(run.actions[0]!.actions).toContain('Retry collaboration');
});

it('keeps a document at the size limit reviewable, changeable and usable afterwards', async () => {
  const text = `# Long plan\n\n${'Dig the beds again. '.repeat(4_990)}\n\nPlant everything in one weekend.\n`;
  expect(text.length).toBeGreaterThan(99_000);
  const r = await review({ document: { name: 'long.md', text } }, { reject: true }, {}, (call, output) => {
    if (output.result.edits) output.result.edits[0].replace += ' And water them.'.repeat(100);
  });
  const run = await r.settled();
  expect(run).toMatchObject({ state: 'completed_consensus', goal: { stopConditions: { maxDurationMinutes: 25 } } });
  expect(run.planning!.documents.at(-1)!.body.length).toBeGreaterThan(100_000);
  const next = r.coordinator.createRun({ goal: 'Now plan the second year.', mode: 'real', workflow: 'planning', planningProfile: 'quick', projectRunId: r.id, includeAnswer: true } as CreateRunInput);
  await vi.waitFor(() => expect(r.store.projection(next).state).toBe('completed_consensus'), { timeout: 5_000 });
  expect(r.store.projection(next).planning!.context[1]!.content).toContain('And water them.');
});

it('repeats a rejected answer even if the passage it quotes is about signing in', async () => {
  const text = '# Office plan\n\nPeople log in with a badge.\n';
  let wrong = 2;
  const r = await review({ document: { name: 'office.md', text }, unattended: true }, { reject: true }, {}, (call, output) => {
    if (call.phase === 'revision' && wrong-- > 0) output.result.edits = [{ find: 'People log in with a card.', replace: 'x', reason: 'y' }];
  });
  expect((await r.settled()).state).toBe('completed_consensus');
});

it('titles a document quickly and exactly, whatever its heading looks like', () => {
  const title = (text: string) => suppliedDocument({ name: 'notes.md', text }, '').title;
  expect(title('# Garden plan ##\n\nDig.')).toBe('Garden plan');
  expect(title('# Learning C#\n\nStart.')).toBe('Learning C#');
  expect(title('Just text.')).toBe('notes');
  const started = performance.now();
  expect(title(`# Budget${' '.repeat(50_000)}2027\n`)).toMatch(/^Budget/);
  expect(performance.now() - started).toBeLessThan(200);
});
