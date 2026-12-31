import ts from 'typescript';
/** Parse invocation sites and exact string tokens. Notifications such as turn/started are data. */
export function modelCallStructure(source: string) {
  const tree=ts.createSourceFile('source.ts',source,ts.ScriptTarget.Latest,true);
  let turnStarts=0, turnLiterals=0, modelQueries=0, metadataQueries=0;
  function walk(node: ts.Node) {
    if (ts.isStringLiteralLike(node) && node.text==='turn/start') turnLiterals++;
    if (ts.isCallExpression(node)) {
      if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text==='request' && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0]) && node.arguments[0].text==='turn/start') turnStarts++;
      if (ts.isIdentifier(node.expression) && node.expression.text==='query') {
        const arg=node.arguments[0];
        if (!arg || !ts.isObjectLiteralExpression(arg)) throw new Error('QUERY_ARGUMENT_NOT_LITERAL');
        const prop=arg.properties.find(p=>p.name?.getText(tree)==='prompt');
        if (prop && ts.isPropertyAssignment(prop) && ts.isCallExpression(prop.initializer) && prop.initializer.expression.getText(tree)==='noModelMessages') metadataQueries++;
        else if (prop && ((ts.isShorthandPropertyAssignment(prop) && prop.name.text==='prompt') || (ts.isPropertyAssignment(prop) && prop.initializer.getText(tree)==='input.prompt'))) modelQueries++;
        else throw new Error('UNCLASSIFIED_MODEL_QUERY');
      }
    }
    ts.forEachChild(node,walk);
  }
  walk(tree);return {turnStarts,turnLiterals,modelQueries,metadataQueries};
}

function auditProcessLister(tree: ts.SourceFile, forbid: () => never) {
  const tools = new Set(["/bin/ps", "/usr/sbin/sysctl"]);
  function visit(node: ts.Node) {
    if (ts.isStringLiteralLike(node) && node.text.replace(/^node:/, "") === "child_process") {
      const parent = node.parent;
      if (ts.isImportDeclaration(parent)) {
        const bindings = parent.importClause?.namedBindings;
        if (!bindings || !ts.isNamedImports(bindings) || bindings.elements.some((x) => !x.isTypeOnly &&
          (x.propertyName || !["execFile", "execFileSync"].includes(x.name.text)))) forbid();
      } else if (!ts.isCallExpression(parent) || !/^dc\.(?:un)?subscribe$/.test(parent.expression.getText(tree))) forbid();
    }
    if (ts.isIdentifier(node) && ["execFile", "execFileSync"].includes(node.text) && !ts.isImportSpecifier(node.parent)) {
      // Without waiting: `promisify(execFile)`, called on the spot.
      let runner: ts.Node = node;
      if (node.text === "execFile") {
        runner = node.parent;
        if (!ts.isCallExpression(runner) || runner.arguments[0] !== node || runner.expression.getText(tree) !== "promisify") return forbid();
      }
      const call = runner.parent;
      if (!ts.isCallExpression(call) || call.expression !== runner) return forbid();
      const command = call.arguments[0];
      if (!command || !ts.isStringLiteral(command) || !tools.has(command.text)) forbid();
    }
    if (ts.isIdentifier(node) && ["spawn", "spawnSync", "exec", "execSync", "fork"].includes(node.text) &&
        !ts.isPropertyAccessExpression(node.parent)) forbid();
    ts.forEachChild(node, visit);
  }
  visit(tree);
}

/** Pin the supported CLI surface independently of the runtime binary pin.
 * Metadata arguments must be literals. Only the guarded agent may pipe a task. */
export function auditAntigravity(name:string,source:string) {
  const tree = ts.createSourceFile(name,source,ts.ScriptTarget.Latest,true);
  const native = name === "antigravity.ts";
  const allowed = new Set(["codex-client.ts","runtime.ts","claude-adapter.ts","cli.ts","desktop.ts","directory-picker.ts","resources.ts","antigravity.ts"]);
  let start=0,dispatch=0,stdin=0,guard=0,sessionGuard=0;
  const methods:string[]=[];
  const sessions:string[]=[];
  const probes:string[] = [];
  const forbid = () => {throw new Error("ANTIGRAVITY_CALL_SITE_REJECTED:"+name);};
  // The desktop service's clean-up lists processes. It may run these two system
  // tools and listen for the processes others start; it may start nothing else.
  if (name === "processes.ts") return auditProcessLister(tree, forbid);
  function visit(node:ts.Node, owner:string) {
    if (ts.isFunctionDeclaration(node)) owner = node.name?.text ?? "";
    if (native && ts.isVariableDeclaration(node) && node.initializer) {
      const value=node.initializer.getText(tree).replace(/\s/g,"").replace(/,\]$/,"]");
      if (node.name.getText(tree)==="controls" && value!=='["--stdio","--disable-telemetry","--include-default-customizations=false","--sandbox","--log-file","/dev/null"]') forbid();
      if (node.name.getText(tree)==="flags" && value!=='["--no-server","--log-file","/dev/null","--disable-slash-commands","--settings",JSON.stringify(settings)]') forbid();
    }
    if (ts.isStringLiteralLike(node)) {
      if (node.text==="session/prompt" && (!native || !ts.isCallExpression(node.parent) || node.parent.expression.getText(tree)!=="rpc")) forbid();
      if (node.text.replace(/^node:/,"") === "child_process") {
        const stmt=node.parent;
        if (!allowed.has(name) || !ts.isImportDeclaration(stmt)) return forbid();
        const bindings=stmt.importClause?.namedBindings;
        if (!bindings || !ts.isNamedImports(bindings) || bindings.elements.some(x=>!x.isTypeOnly &&
           (x.propertyName || !["spawn","execFile"].includes(x.name.text)))) forbid();
      }
      if (!native && (/^(?:--print|--prompt|stream-json|--input-format|--no-server)$/.test(node.text) || /(?:^|\/)agy$/.test(node.text))) forbid();
    }
    if (ts.isElementAccessExpression(node) && /["'](?:spawn|execFile|agent|invokeMetadata)["']/.test(node.argumentExpression.getText(tree))) forbid();
    if (ts.isIdentifier(node) && ["spawn","execFile","invokeMetadata","officialAgent",...(native?["nativeSession","rpc"]:[])].includes(node.text)) {
      const p=node.parent;
      if (!(ts.isImportSpecifier(p) || ts.isFunctionDeclaration(p) || ts.isVariableDeclaration(p) && p.name === node ||
        ts.isCallExpression(p) && (p.expression === node || p.expression.getText(tree) === "promisify" && node.text === "execFile") ||
        native && ts.isPropertyAssignment(p) && p.name.getText(tree) === "agent" && node.text === "officialAgent")) forbid();
    }
    if (ts.isCallExpression(node)) {
      const callee=node.expression.getText(tree);
      const args=node.arguments.map(x=>x.getText(tree).replace(/\s/g,"").replaceAll("'",'"').replace(/,]$/,"]"));
      if (callee === "invokeMetadata") {
        if (!native || args.length!==3 || args[2]!=="options") forbid();
        probes.push(args[0]+":"+args[1]);
      }
      if (callee === "spawn" && native) {
        if (owner !== "nativeSession" || args[0] !== "binary" ||
            args[1] !== '[...flags,"acp",...controls,"--gemini-dir",basename(root)]' ||
            args[2]!=='{cwd,env:environment(),stdio:"pipe",signal,killSignal:"SIGKILL"}') forbid();
        start++;
      }
      if (callee === "officialAgent" || /(?:^|\.)agent$/.test(callee) && (!native || owner !== "dispatch" || callee !== "runtime.agent")) forbid();
      if (native && callee === "runtime.agent") {
        if (!guard || args.join() !== "task,effort,signal,current.binding,expires,watch") forbid();
        dispatch++;
      }
      if (native && owner === "dispatch" && callee==="assertSafe" && args[0]?.includes("!current.blockers.length&&current.fingerprint===fingerprint") && args[0]?.includes("current.synthetic?.passed")) guard++;
      if (native && callee==="nativeSession") sessions.push(owner+":"+args.join());
      if (native && owner==="nativeSession" && callee==="assertSafe" && args[0]?.includes("!googleBlockers(proof).length&&send.binding===proof.binding")) sessionGuard++;
      if (native && callee==="rpc"){
        if(owner!=="nativeSession" || args.length!==2)forbid();
        if(args[0]==='"session/prompt"' && (!sessionGuard || args[1]!=='{sessionId:session.sessionId,prompt:[{type:"text",text:send.task}]}'))forbid();
        methods.push(args[0]!);
      }
      if (native && callee.endsWith(".stdin.end") && (owner!=="nativeSession" || args.length))forbid();
      if (native && callee.endsWith(".stdin.write")) {
        const block = node.parent.parent;
        if (owner!=="rpc" || args.join()!=="input" || !ts.isBlock(block) ||
            block.statements[block.statements.indexOf(node.parent as ts.Statement)-1]?.getText(tree).replace(/\s/g,"") !==
              "if(send){if(send.expires!==null)assertSafe(Date.now()<send.expires);elsesend.watch!.check();}") forbid();
        stdin++;
      }
    }
    ts.forEachChild(node,child=>visit(child,owner));
  }
  visit(tree,"");
  if (native && (start!==1 || stdin!==1 || dispatch!==1 || guard!==1 || sessionGuard!==1 ||
    methods.join("|")!=='"initialize"|"session/new"|"session/set_config_option"|"session/prompt"|"session/close"' ||
    sessions.join("|")!=='officialEvidence:effort,probeDeadline(signal)|officialAgent:effort,signal,{task,binding,expires,watch}' ||
    probes.join("|") !== '"/usr/bin/codesign":["--verify","--strict","-R=anchorapplegenericandcertificateleaf[subject.OU]=EQHXZ8M8AV",binary]|binary:["--version"]|binary:[...flags,"login","--status"]|binary:[...flags,"models"]|binary:[...flags,"usage","--json"]' ||
    !/useG1Credits\s*:\s*false/.test(source) || /--dangerously-skip-permissions|useG1Credits\s*:\s*true/.test(source))) forbid();
}
