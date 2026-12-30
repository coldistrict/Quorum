import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { RunProjection } from '@collab/contracts';
import { chosenFolder, fileTitle, PreferenceStore, writeAnswer } from '../src/answers.ts';
import { buildLink } from '../src/desktop.ts';
import { createCollabServer, type CollabServerOptions } from '../src/server.ts';
import { fixturePort } from './planning-fixture.ts';

function folder() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'answers-')));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
async function service(root: string, options: Partial<CollabServerOptions> = {}, fixture: Parameters<typeof fixturePort>[0] = {}) {
  const app = createCollabServer({
    memoryPressure: async () => 'green', stateFile: join(root, 'events.sqlite'),
    planning: { codexBinary: '/unused', portFactory: () => fixturePort(fixture) }, ...options,
  });
  const { url } = await app.listen();
  let open = true;
  const close = async () => { if (open) { open = false; await app.close(); } };
  onTestFinished(close);
  const entered = await fetch(url + '/bootstrap', {
    method: 'POST', headers: { Origin: url, 'Content-Type': 'application/json' }, body: JSON.stringify({ capability: app.sessions.capability }),
  });
  const cookie = entered.headers.get('set-cookie')!.split(';')[0]!;
  const { csrf } = await entered.json() as { csrf: string };
  const headers = { Origin: url, Cookie: cookie, 'X-Collab-CSRF': csrf, 'Content-Type': 'application/json' };
  const post = async (path: string, body: unknown = {}) => {
    const response = await fetch(url + path, { method: 'POST', headers, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as any };
  };
  const get = async (path: string) => (await fetch(url + path, { headers })).json() as Promise<any>;
  const finish = async (goal = 'Plan a learning schedule.') => {
    const { body } = await post('/api/runs', { goal, workflow: 'planning', planningProfile: 'quick', mode: 'real' });
    await vi.waitFor(() => expect(app.store.projection(body.runId).completedAt).toBeTruthy(), { timeout: 5_000 });
    return body.runId as string;
  };
  return { app, url, post, get, finish, close };
}

it('saves each finished answer once the person has chosen a folder, and never replaces a file of theirs', async () => {
  const root = folder();
  const library = join(root, 'My answers');
  mkdirSync(library);
  const r = await service(root);
  const before = await r.finish('Before the folder was chosen.');
  expect(await r.get('/api/preferences')).toEqual({});
  expect((await r.post('/api/preferences', { saveFolder: library })).body).toEqual({ saveFolder: library });
  const first = await r.finish();
  await vi.waitFor(async () => expect((await r.get(`/api/runs/${first}`)).savedAnswer).toBeTruthy());
  const { path } = (await r.get(`/api/runs/${first}`)).savedAnswer;
  expect(path).toMatch(/\/My answers\/\d{4}-\d\d-\d\d A practical starting plan\.md$/);
  expect(readFileSync(path, 'utf8')).toMatch(/^# A practical starting plan\n\nChoose a small goal[^]*## Next steps/);
  expect((await r.get(`/api/runs/${before}`)).savedAnswer).toBeUndefined();

  writeFileSync(path, 'My own notes');
  const second = await r.finish('Another question.');
  await vi.waitFor(async () => expect((await r.get(`/api/runs/${second}`)).savedAnswer?.path).toMatch(/plan \(2\)\.md$/));
  expect(readFileSync(path, 'utf8')).toBe('My own notes');

  // What was saved is remembered, and opening the history again saves nothing.
  await r.close();
  const again = await service(root);
  expect((await again.get(`/api/runs/${second}`)).savedAnswer.path).toMatch(/plan \(2\)\.md$/);
  expect(readdirSync(library)).toHaveLength(2);
  expect((await again.post('/api/preferences', { saveFolder: null })).body).toEqual({});
  await again.finish('After saving was turned off.');
  expect(readdirSync(library)).toHaveLength(2);
});

it('says so when a finished answer could not be saved', async () => {
  const root = folder();
  const library = join(root, 'library');
  mkdirSync(library);
  const r = await service(root);
  await r.post('/api/preferences', { saveFolder: library });
  rmSync(library, { recursive: true });
  const id = await r.finish();
  await vi.waitFor(async () => expect((await r.get(`/api/runs/${id}`)).savedAnswer).toEqual({ error: 'FOLDER_UNAVAILABLE' }));
  mkdirSync(library, { mode: 0o500 });
  const blocked = await r.finish('Locked folder.');
  await vi.waitFor(async () => expect((await r.get(`/api/runs/${blocked}`)).savedAnswer).toEqual({ error: 'EACCES' }));
  chmodSync(library, 0o700);
});

it('gives the answer of a Gemini review the file of the review it checked, unless that was edited', () => {
  const root = folder();
  const store = new PreferenceStore(join(root, 'preferences.json'));
  store.change({ saveFolder: root });
  const run = (runId: string, body: string, source?: string) => ({
    runId, completedAt: '2026-12-29T12:00:00.000Z', goal: { completionEvidence: [], ...(source ? { council: { runId: source } } : {}) },
    planning: { status: 'ready', reviews: [], steps: [], answers: [], issues: [], documents: [{ number: 1, title: 'Plan: A/B?', body, nextSteps: [], assumptions: [], unresolved: [], conditions: [], dispositions: [] }] },
  }) as unknown as RunProjection;
  const path = store.saveAnswer(run('run_a', 'First'))!;
  expect(path).toBe(join(root, '2026-12-29 Plan A B.md'));
  expect(store.saveAnswer(run('run_b', 'Better', 'run_a'))).toBe(path);
  expect(readFileSync(path, 'utf8')).toContain('Better');
  writeFileSync(path, 'Edited by hand');
  expect(store.saveAnswer(run('run_c', 'Best', 'run_b'))).toBe(join(root, '2026-12-29 Plan A B (2).md'));
  expect(new PreferenceStore(join(root, 'preferences.json')).savedPath('run_c')).toMatch(/\(2\)\.md$/);
});

it('remembers ordinary choices, but never a Deep review or one nobody watches', async () => {
  const r = await service(folder());
  const { body } = await r.post('/api/preferences', { choices: { planningProfile: 'deep', planningLength: 'full', claudeModel: 'claude-opus-5-6', unattended: true, goal: 'secret' } });
  expect(body).toEqual({ choices: { planningLength: 'full', claudeModel: 'claude-opus-5-6' } });
  expect((await r.post('/api/preferences', { choices: 'x' })).body.error).toBe('INVALID_PREFERENCES');
  expect((await fetch(r.url + '/api/preferences')).status).toBe(403);
});

it('hands a finished plan to a coding app without sending anything', async () => {
  const root = folder();
  const project = join(root, 'Größe & co');
  mkdirSync(project);
  const opened: string[] = [];
  const r = await service(root, { openLink: async url => { opened.push(url); } }, { disagree: true });
  const id = await r.finish();
  const { body } = await r.post(`/api/runs/${id}/build`, { app: 'claude-code', folder: project });
  expect(body).toMatchObject({ opened: true, path: join(project, 'Plan - A practical starting plan.md') });
  expect(readFileSync(body.path, 'utf8')).toContain('Not approved by both reviewers');
  expect(body.prompt).toContain('not approved by both of its reviewers');
  const link = new URL(opened[0]!);
  expect(link.protocol).toBe('claude-cli:');
  expect(link.searchParams.get('cwd')).toBe(project);
  expect(link.searchParams.get('q')).toBe(body.prompt);
  // The same plan again finds its file instead of piling up copies.
  await r.post(`/api/runs/${id}/build`, { app: 'codex', folder: project });
  expect(readdirSync(project)).toHaveLength(1);
  expect(new URL(opened[1]!).searchParams.get('path')).toBe(project);
  for (const [app, where, error] of [['zsh', project, 'INVALID_BUILD_APP'], ['codex', 'relative', 'FOLDER_MUST_BE_ABSOLUTE'], ['codex', join(root, 'none'), 'FOLDER_UNAVAILABLE'], ['toString', project, 'INVALID_BUILD_APP']]) {
    expect((await r.post(`/api/runs/${id}/build`, { app, folder: where })).body.error).toBe(error);
  }
  expect(opened).toHaveLength(2);
});

it('still gives the instruction when the app cannot be opened', async () => {
  const root = folder();
  const r = await service(root, { openLink: async () => { throw new Error('no such app'); } });
  const id = await r.finish();
  expect((await r.post(`/api/runs/${id}/build`, { app: 'claude-desktop', folder: root })).body).toMatchObject({ opened: false, prompt: expect.stringContaining('Read the plan in') });
});

it('shows only files it wrote itself', async () => {
  const root = folder();
  const shown: string[] = [];
  const r = await service(root, { reveal: async path => { shown.push(path); } });
  const id = await r.finish();
  expect((await r.post(`/api/runs/${id}/reveal`, { what: 'export' })).body.error).toBe('FILE_MOVED');
  await r.post(`/api/runs/${id}/export`);
  expect((await r.post(`/api/runs/${id}/reveal`, { what: 'export', path: '/etc' })).body).toEqual({ shown: true });
  expect(shown).toEqual([join(root, 'exports', id)]);
  expect((await r.post(`/api/runs/${id}/reveal`, { what: 'saved' })).body.error).toBe('FILE_MOVED');
});

it('names files and folders safely', () => {
  const root = folder();
  expect(fileTitle('../../etc: "a|b" *?')).toBe('etc a b');
  expect(fileTitle('...')).toBe('Answer');
  expect([...fileTitle('😀'.repeat(200))]).toHaveLength(80);
  symlinkSync(root, join(root, 'link'));
  expect(chosenFolder(join(root, 'link'))).toBe(root);
  expect(() => chosenFolder(root + '\n')).toThrow('FOLDER_NAME_UNSUPPORTED');
  expect(() => chosenFolder(root + '\u202e')).toThrow('FOLDER_NAME_UNSUPPORTED');
  const path = writeAnswer(root, 'Same', 'text');
  expect(writeAnswer(root, 'Same', 'text')).toBe(path);
  expect(existsSync(join(root, 'Same (2).md'))).toBe(false);
  expect(buildLink('claude-desktop', '/a b', 'x&y\nz')).toBe('claude://code/new?q=x%26y%0Az&folder=%2Fa%20b');
});
