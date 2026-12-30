import { describe,it,expect,vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acceptsCodexUpdate, checkCodexContract, checkProjectContract, observeRuntime, fileHash, unknownFeatures } from '../src/runtime.ts';
import { modelCallStructure } from '../../../tools/model-call-structure.ts';
import { evaluateCodexPreflight, evaluateClaudePreflight } from '../src/policy.ts';
import { ClaudeAgentAdapter, parseClaudeBillingUsage } from '../src/claude-adapter.ts';

describe('measured runtime compatibility and billing diagnostics',()=>{
  it('checks the generated Codex contract and detects removed request fields',()=>{
    const schema=JSON.parse(readFileSync(new URL('./fixtures/codex-planning-contract.json',import.meta.url),'utf8'));
    expect(checkProjectContract(schema.experimental)).toBe(true);
    delete schema.experimental.definitions.ThreadStartParams.properties.projectId;
    expect(checkProjectContract(schema.experimental)).toBe(false);
    expect(checkCodexContract(schema)).toEqual([]);delete schema.definitions.TurnStartParams.properties.outputSchema;expect(checkCodexContract(schema)).toContain('turn/start structured output and input');
  });
  it('does not report a missing runtime as a successful pin check',async()=>{const r=await observeRuntime('codex','/missing/runtime');expect(r.versionMatches).toBe(false);expect(r.schemaMatches).toBe(false);expect(r.trace.join()).toContain('runtime probe');});
  it('accepts only a newer, signed Codex with the tested interface and no new features',()=>{
    const tested='codex-cli 0.180.0-alpha.5.1';
    const same={interfaceUnchanged:true,signed:true,newFeatures:[] as string[]};
    for(const version of ['codex-cli 0.180.0-alpha.6','codex-cli 0.180.0','codex-cli 0.181.2','codex-cli 1.0.0-beta.1'])expect(acceptsCodexUpdate(version,tested,same),version).toBe(true);
    for(const version of ['codex-cli 0.179.9','codex-cli 0.99.0','codex 0.181.0','codex-cli 0.181.0 (fork)','unavailable',''])expect(acceptsCodexUpdate(version,tested,same),version).toBe(false);
    expect(acceptsCodexUpdate('codex-cli 0.181.0',tested,{...same,interfaceUnchanged:false})).toBe(false);
    expect(acceptsCodexUpdate('codex-cli 0.181.0',tested,{...same,signed:false})).toBe(false);
    expect(acceptsCodexUpdate('codex-cli 0.181.0',tested,{...same,newFeatures:['web_agent']})).toBe(false);
  });
  it('finds features an update turned on, and trusts no list it cannot read',()=>{
    const row=(name:string,stage:string,on:boolean)=>name.padEnd(41)+stage.padEnd(19)+on;
    const listing=[row('apps','stable',true),row('web_agent','stable',true),row('old','removed',true),row('soon','under development',false)].join('\n');
    expect(unknownFeatures(listing,['apps'])).toEqual(['web_agent']);
    expect(unknownFeatures(listing,['apps','web_agent'])).toEqual([]);
    for(const text of ['','no such command'])expect(unknownFeatures(text,[])).toHaveLength(1);
  });
  it('hashes every byte of a program read in pieces',async()=>{
    const folder=mkdtempSync(join(tmpdir(),'runtime-hash-'));
    try {
      const program=join(folder,'program');
      const bytes=Buffer.alloc(500_003,'x');bytes.write('end',500_000);
      writeFileSync(program,bytes);
      expect(await fileHash(program)).toBe(createHash('sha256').update(bytes).digest('hex'));
      await expect(fileHash(join(folder,'missing'))).rejects.toThrow('ENOENT');
    } finally { rmSync(folder,{recursive:true,force:true}); }
  });
  it('recognizes actual invocations and ignores turn/started notification data',()=>{
    expect(modelCallStructure('if (method === "turn/started") notify();')).toMatchObject({turnStarts:0,turnLiterals:0});
    expect(modelCallStructure('return this.request("turn/start", {});')).toMatchObject({turnStarts:1,turnLiterals:1});
    expect(modelCallStructure('const method = "turn/start";')).toMatchObject({turnStarts:0,turnLiterals:1});
    expect(modelCallStructure('query({prompt}); query({prompt:noModelMessages()});')).toMatchObject({modelQueries:1,metadataQueries:1});
  });
  const codex={versionMatches:true,schemaMatches:true,forbiddenEnvironment:[],spawnArgs:[],effectiveProviderOverride:false,subscriptionsRegistered:true,account:{type:'chatgpt',planType:'prolite',requiresOpenaiAuth:true},rateLimits:{structurallyTrusted:true,planType:'prolite',primary:{usedPercent:19},credits:{hasCredits:false,unlimited:false}}};
  it('distinguishes signed-in unknown plans from absent authentication',()=>{
    expect(evaluateCodexPreflight(codex).ok).toBe(true);
    expect(evaluateCodexPreflight({...codex,account:{...codex.account,planType:'unseen'}}).predicate).toBe('codex.unknown_subscription_plan');
    expect(evaluateCodexPreflight({...codex,account:null}).predicate).toBe('codex.subscription_auth_unproven');
    expect(evaluateCodexPreflight({...codex,rateLimits:{...codex.rateLimits,planType:'plus'}}).predicate).toBe('codex.billing_metadata_changed');
  });
  it('treats missing or changed usage metadata as unknown, and exhausted windows as limits',()=>{
    expect(parseClaudeBillingUsage({rate_limits_available:true,rate_limits:{five_hour:{utilization:100}}})).toMatchObject({includedUsageRemaining:false,currentRoute:null});
    expect(parseClaudeBillingUsage({rate_limits_available:true,rate_limits:{unknown:{changed_percent:5}}})).toMatchObject({includedUsageRemaining:null,currentRoute:null});
  });
});

describe('prepaid credit proof',()=>{
 it('does not confuse a monthly spending cap with a funded balance',()=>{
  const parsed=parseClaudeBillingUsage({rate_limits_available:true,rate_limits:{five_hour:{utilization:100},extra_usage:{is_enabled:true,monthly_limit:10000,used_credits:0,utilization:0}}});
  expect(parsed.existingCreditsRemaining).toBeNull();expect(parsed.currentRoute).toBeNull();
 });
});


describe('diagnostic causes survive failed metadata probes',()=>{
 it('does not turn a failed auth-status command into a fabricated logged-out result',async()=>{
  const adapter=new ClaudeAgentAdapter({cwd:'/tmp'});
  vi.spyOn(adapter,'authStatus').mockRejectedValue(new Error('METADATA_NETWORK_TIMEOUT'));
  const result=await adapter.metadataPreflight({versionMatches:false,sdkMatches:false,forbiddenEnvironment:[],spawnArgs:[],apiKeyHelperPresent:false,effectiveProviderOverride:false,subscriptionsRegistered:true});
  expect(result.ok).toBe(false);expect(result.predicate).toBe('claude.auth_metadata_unavailable');expect(result.trace.join()).toContain('METADATA_NETWORK_TIMEOUT');
 });
});
