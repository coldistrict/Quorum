import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import pins from '../../../pin-manifest.json' with { type: 'json' };
export const codexBinary = pins.codex.binary;
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
const runFile = promisify(execFile);
// npm can install a second SDK inside the adapters workspace. Check the
// package resolved here, beside claude-adapter.ts, even when it isn't hoisted.
export async function readClaudeSdkManifest() {
  const entry = import.meta.resolve(pins.claude.sdkPackage);
  return JSON.parse(await readFile(new URL('./package.json', entry), 'utf8'));
}
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
// Provider programs are hundreds of megabytes. Read them in pieces, so checking
// one does not hold it all in memory.
export async function fileHash(path: string): Promise<string> {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest('hex');
}
function canonical(x: any): any { return Array.isArray(x) ? x.map(canonical) : x && typeof x === 'object' ? Object.fromEntries(Object.keys(x).sort().map(k => [k, canonical(x[k])])) : x; }
const releaseOf = (version: string) => version.match(/^codex-cli (\d+)\.(\d+)\.(\d+)(?:-[a-z]+(?:\.\d+)*)?$/)?.slice(1).map(Number);
/**
 * Whether a Codex newer than the tested one may be used. ChatGPT updates it by
 * itself, often without changing how it is driven. Only an update that speaks
 * exactly the tested interface counts, stable and experimental alike, and only
 * if it turns nothing on that reviews do not know to turn off. Sign-in, billing,
 * models and settings are still checked before every call.
 */
export function acceptsCodexUpdate(version: string, tested: string, found: { interfaceUnchanged: boolean; signed: boolean; newFeatures: string[] }): boolean {
  const [next, known] = [releaseOf(version), releaseOf(tested)];
  if (!next || !known || !found.interfaceUnchanged || !found.signed || found.newFeatures.length) return false;
  const at = next.findIndex((part, i) => part !== known[i]);
  return at < 0 || next[at]! > known[at]!;
}
/** Features `codex features list` shows as on that the tested version did not have on. */
export function unknownFeatures(listing: string, known: readonly string[]): string[] {
  const rows = listing.split('\n').map(line => line.trim().split(/\s{2,}/)).filter(row => row.length === 3);
  // An unreadable list is no proof that nothing is new.
  if (!rows.length) return ['unreadable feature list'];
  return rows.filter(([name, stage, on]) => on === 'true' && stage !== 'removed' && !known.includes(name!)).map(([name]) => name!);
}
/** Only asked about a version that is not the tested one. */
async function inspectCodexUpdate(binary: string) {
  const signer = `-R=anchor apple generic and certificate leaf[subject.OU] = "${pins.codex.teamIdentifier}"`;
  const [signed, listing] = await Promise.all([
    runFile('/usr/bin/codesign', ['--verify', '--strict', signer, binary], { timeout: 30000 }).then(() => true, () => false),
    runFile(binary, ['features', 'list'], { timeout: 10000 }).then(result => result.stdout, () => ''),
  ]);
  return { signed, newFeatures: unknownFeatures(listing, pins.codex.enabledFeatures) };
}
export interface RuntimeObservation { /** A newer version than the tested one, accepted because its interface is identical. */ untested?: string; versionMatches: boolean; schemaMatches: boolean; sdkMatches: boolean; version: string; schemaHash?: string; sdkVersion?: string; trace: string[] }
const cache = new Map<string, RuntimeObservation>();
export function checkCodexContract(schema: any): string[] {
  const d = schema.definitions;
  const checks: Record<string, boolean> = {
    'thread/start cwd+sandbox+approvalPolicy': ['cwd','sandbox','approvalPolicy','config','developerInstructions'].every(k => d?.ThreadStartParams?.properties?.[k]),
    'turn/start structured output and input': ['threadId','input','outputSchema','serviceTier'].every(k => d?.TurnStartParams?.properties?.[k]),
    'rate limits structured windows': ['primary','secondary','credits','planType'].every(k => d?.RateLimitSnapshot?.properties?.[k]),
    'plan enum includes observed prolite': d?.PlanType?.enum?.includes('prolite'),
  };
  return Object.entries(checks).filter(([, ok]) => !ok).map(([k]) => k);
}
export function checkProjectContract(schema: any): boolean {
  const d = schema?.definitions;
  return Boolean(d?.ProjectListParams?.properties?.cursor && d.ProjectRoot?.properties?.path &&
    ['roots', 'name', 'idempotencyKey'].every(k => d.ProjectCreateParams?.properties?.[k]) &&
    d.ThreadStartParams?.properties?.projectId && d.Thread?.properties?.projectId);
}
export async function observeRuntime(provider: 'codex' | 'claude', binary: string): Promise<RuntimeObservation> {
  try {

    const info = await stat(binary);
    const key = `${provider}:${binary}:${info.size}:${info.mtimeMs}:${JSON.stringify(pins[provider])}`;
    if (cache.has(key)) return cache.get(key)!;
    const { stdout } = await runFile(binary, ['--version'], { timeout: 10000 });
    const version = stdout.trim();
    let result: RuntimeObservation;
    if (provider === 'codex') {
      const dir = await mkdtemp(join(tmpdir(), 'collab-schema-'));
      try {
        await runFile(binary, ['app-server','generate-json-schema','--out',dir], { timeout: 30000 });
        const schema = JSON.parse(await readFile(join(dir,'codex_app_server_protocol.v2.schemas.json'),'utf8'));
        const schemaHash = hash(JSON.stringify(canonical(schema)));
        const missing = checkCodexContract(schema);
        const experimental = join(dir, 'experimental');
        await runFile(binary, ['app-server','generate-json-schema','--experimental','--out',experimental], { timeout: 30000 });
        const projects = JSON.parse(await readFile(join(experimental,'codex_app_server_protocol.v2.schemas.json'),'utf8'));
        if (!checkProjectContract(projects) || hash(JSON.stringify(canonical(projects))) !== pins.codex.experimentalSchemaCanonicalSha256) {
          missing.push('experimental project API');
        }
        const schemaMatches = !missing.length && schemaHash === pins.codex.combinedSchemaCanonicalSha256;
        const tested = version === pins.codex.version;
        const update = !tested && schemaMatches ? await inspectCodexUpdate(binary) : null;
        const accepted = Boolean(update && acceptsCodexUpdate(version, pins.codex.version, { interfaceUnchanged: schemaMatches, ...update }));
        result = { version, schemaHash, ...(accepted ? { untested: version } : {}), versionMatches: tested || accepted, schemaMatches, sdkMatches: true, trace: [`installed ${version}`, ...(accepted ? [`differs from the tested ${pins.codex.version}; signed by OpenAI, with the same interface and no new features`] : update ? [`not accepted as an update: ${update.signed ? '' : 'signature not confirmed; '}new features: ${update.newFeatures.join(', ') || 'none'}`] : []), `schema SHA-256 ${schemaHash}`, ...missing.map(m => `missing contract: ${m}`)] };
      } finally { await rm(dir, { recursive: true, force: true }); }
    } else {
      const sdk = await readClaudeSdkManifest();
      const cliHash = await fileHash(binary);
      result = { version, sdkVersion: sdk.version, versionMatches: version.split(' ')[0] === pins.claude.bundledCliVersion && cliHash === pins.claude.bundledCliSha256, sdkMatches: sdk.version === pins.claude.sdkVersion, schemaMatches: true, trace: [`installed ${version}`, `SDK ${sdk.version}`, `CLI SHA-256 ${cliHash}`] };
    }
    cache.set(key, result); return result;
  } catch (error) { return { version: 'unavailable', versionMatches: false, schemaMatches: false, sdkMatches: false, trace: [`runtime probe: ${error instanceof Error ? error.message.split('\n')[0] : 'failed'}`] }; }
}
