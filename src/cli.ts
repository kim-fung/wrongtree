#!/usr/bin/env node
import { receiptCommands, scenarios, type Scenario } from './commands.js';
import { readFileSync } from 'node:fs';
import { terminal } from './terminal.js';
import type { startReceipt, ReceiptResult } from './receipts.js';

const ui = terminal();
const help = `${ui.title('Your tests passed. Did they test the right code?')}

Start here
  wrongtree demo [correct|misrouted|missing]  Try a disposable checkout
  wrongtree init --dry-run [--project PATH]  Preview a starter without writing it
  wrongtree doctor [check]                   Inspect setup or discover if unconfigured
  wrongtree run [check] [-- command ...]     Run a trusted check (default: default)

Setup and verification
  wrongtree discover                         Inspect projects and stacks (read-only)
  wrongtree containers [--project PATH]      Inspect local Compose metadata without Docker
  wrongtree init                             Create a starter wrongtree.json
  wrongtree init --interactive               Set up one or more services step by step
  wrongtree init --service NAME=FILE:PORT ... --dry-run -- TEST COMMAND
                                             Set up services without prompts
  wrongtree init --goal help --interactive   Choose what you want to verify
  wrongtree init --goal GOAL --dry-run       Preview service, tests, browser or pair
  wrongtree init --template TYPE --dry-run   Preview node, python, existing or browser
  wrongtree init --template TYPE --interactive  Review settings and confirm creation
  wrongtree list                             List configured checks
  wrongtree doctor --all                     Validate configured checks without binding ports
  wrongtree check [check] [--request ID]     Compare existing local build markers
  wrongtree browser [check]                  Exercise a local page with Playwright
  wrongtree watch [check]                    Observe inputs; existing services receive HTTP GETs
  wrongtree watch NAME --rerun               Allow repeated execution of a trusted check
  wrongtree watch [check] --once             Observe once, or run once with NAME --rerun
  wrongtree watch [check] --interval MS --debounce MS  Set polling and quiet times

Evidence and agents
  wrongtree completion [check]               Read-only review; always exits nonzero (2, 21 or 22)
  wrongtree evidence-plan [kind]             Explain supported checks and evidence gaps
  wrongtree history                          List local receipts, newest first
  wrongtree inspect ID                       Read one historical result
  wrongtree compare ID ID                    Compare recorded outcomes
  wrongtree recheck ID                       Compare saved source with disk (no run)
  wrongtree export ID                        Print a redacted JSON receipt
  wrongtree agent CLIENT [--write]           Preview or install project instructions
  wrongtree mcp                              Read local evidence over stdio

Use wrongtree COMMAND --help or -h for prerequisites, options and examples.
Add --save to run, check or browser to keep a local receipt.
Add --agent for JSON with a limited claim on an approved named check.
For explicit init templates, supply --set key=value once per setting.
Python example: --set framework=fastapi --set entry=app/api.py --set app=app
Use --json before -- for scripts, or --version to see the installed version.
Requires Git 2.28+ and Node.js 22.14+. Start with wrongtree demo.`;

const configured = 'A Git worktree with wrongtree.json. Omit the name to use the default check.';
const verification = `--save keeps a local receipt. --agent requires an approved named check and emits JSON.`;
const saved = 'A Git worktree with saved receipts. Use wrongtree history to find IDs.';

// Keep help independent of project discovery, optional runtimes and command handlers.
const guides: Record<string, [usage:string, requires:string, details:string, example:string]> = {
  demo: ['[correct|misrouted|missing]', 'Git 2.28+, temporary storage and local HTTP access. No project needed.',
    'Run all scenarios or choose one. Misrouted and missing alone exit 20 and 22 respectively.', 'demo correct'],
  discover: ['', 'A readable project directory. No wrongtree.json needed.',
    'Inspect local projects without running them. Use the reported paths with init --project.', 'discover --json'],
  containers: ['[--project PATH]', 'Local Compose files. No Docker daemon needed.',
    'Inspect metadata without starting containers. --project selects a project path.', 'containers --project .'],
  init: ['[--project PATH] [--dry-run | --interactive] [--goal GOAL | --template TYPE [--set key=value ...] | --service NAME=FILE:PORT ... [--watch FILE ...] -- command ...]',
    'A project directory. Use an exact path from discover for --project.',
    `Create wrongtree.json. --dry-run previews without writing; --interactive prompts without --json.
Goals: service, tests, browser, pair or help. Templates: node, python, existing or browser.
Repeat --set once per template field outside interactive mode.
Repeat --service once per server, starting with the one your test calls. For Python use
NAME=FILE.py:PORT:wsgi:app or :asgi:app, then optionally :VENV. The test command goes after --.`, 'init --goal service --dry-run'],
  list: ['', 'A wrongtree.json with configured checks.', 'List check names without running them.', 'list --json'],
  doctor: ['[check | --all]', 'A configured project, or omit the check to discover an unconfigured project.',
    'Managed preflight briefly binds ports. --all validates configuration without binding ports or running checks.', 'doctor --all'],
  run: ['[check] [--save] [--agent] [-- command ...]', `${configured} Review services, commands and ports first.`,
    `Start managed services and run trusted tests. Arguments after -- replace the test command.
${verification} Overrides cannot be combined with --agent.`, 'run checkout --save'],
  check: ['[check] [--request ID] [--save] [--agent]', `${configured} Start the local services with identity markers first.`,
    `Send HTTP GETs to compare markers. --request checks a non-secret request ID in both samples.
${verification}`, 'check checkout --request test-1'],
  browser: ['[check] [--save] [--agent]', `${configured} A running local page, project Playwright and a compatible browser.`,
    `Load the page and perform the configured browser action.\n${verification}`, 'browser checkout --save'],
  watch: ['[check] [--rerun] [--once] [--interval MS] [--debounce MS]', configured,
    `Observe inputs. Existing-service checks send HTTP GET requests to local identity markers even without --rerun.
--rerun requires a named check and runs trusted code now and after settled changes, without further prompts.
--once stops after one observation (21 changed, 22 unverified) or one result with --rerun.
--interval MS sets polling (100 to 60000, default 1000); --debounce MS sets quiet time (50 to 60000, default 500).
--json prints one object per line.`, 'watch checkout --once --interval 1000 --debounce 500'],
  completion: ['[check]', 'A Git worktree with wrongtree.json. Omit the name to review all checks.',
    `Review setup and historical evidence without running checks. Never grants a verification claim.
Always exits nonzero: 2 invalid setup or arguments, 21 stale evidence, 22 otherwise (even if unchanged).`, 'completion checkout --json'],
  'evidence-plan': ['[kind]', 'No project or running service needed.',
    `Explain evidence gaps offline. Omit kind for all, or choose job-worker, queue, database, websocket,
sse, http-client, service-worker-cache or build-provenance.`, 'evidence-plan queue'],
  history: ['', 'A Git worktree. Add --save to run, check or browser to record results.',
    'List historical receipts newest first. This does not verify current code.', 'history --json'],
  inspect: ['ID', saved, 'Read one historical result without running a check.', 'inspect ID'],
  compare: ['ID ID', saved, 'Compare two historical results without running checks.', 'compare FIRST_ID SECOND_ID'],
  recheck: ['ID', saved, 'Compare saved source with disk without rerunning. Exit 0 unchanged, 21 stale or 22 unknown.', 'recheck ID'],
  export: ['ID', saved, 'Print a redacted historical receipt as JSON.', 'export ID'],
  agent: ['CLIENT [--write]', 'Run from the root of a trusted Git worktree.',
    `Choose claude, codex, opencode, cursor or copilot. Preview first; --write installs project instructions.`, 'agent opencode'],
  mcp: ['', 'A configured WrongTree project and an MCP client using stdio.',
    'Serve local evidence over standard input and output. No additional options.', 'mcp'],
};

function packageVersion(): string {
  const {version} = JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8'));
  if (typeof version !== 'string' || !version) throw new Error('Missing package version');
  return version;
}

// Suggest a known command only. The unknown word itself is never repeated.
function closest(word: string): string | undefined {
  const distance = (a: string, b: string) => {
    const rows = [Array.from({length:b.length+1},(_,i)=>i)];
    for (let i=1;i<=a.length;i++) {
      rows[i]=[i];
      for (let j=1;j<=b.length;j++) {
        const cost=a[i-1]===b[j-1]?0:1;
        let best=Math.min(rows[i-1]![j]!+1,rows[i]![j-1]!+1,rows[i-1]![j-1]!+cost);
        if (i>1 && j>1 && a[i-1]===b[j-2] && a[i-2]===b[j-1]) best=Math.min(best,rows[i-2]![j-2]!+1);
        rows[i]![j]=best;
      }
    }
    return rows[a.length]![b.length]!;
  };
  if (word.length>20) return undefined;
  const [match]=Object.keys(guides).map(name=>({name,off:distance(word,name)}))
    .filter(({name,off})=>off<=(name.length>4?2:1)).sort((a,b)=>a.off-b.off);
  return match?.name;
}

async function main(args: string[]) {
  const split = args.indexOf('--');
  const raw = split < 0 ? args : args.slice(0, split);
  if (!args.length || raw.some(arg=>arg==='--help' || arg==='-h')) {
    const name = raw.find((arg,i)=>!arg.startsWith('-') &&
      !['--project','--request','--template','--set','--goal','--service','--watch'].includes(raw[i-1]??''));
    if (!name) { console.log(help); return 0; }
    if (!Object.hasOwn(guides,name)) { console.error(help); return 2; }
    const [usage,requires,details,example] = guides[name]!;
    const json = name==='mcp' ? '' : ' [--json]';
    console.log(`Usage: wrongtree ${name}${usage?' '+usage:''}${json}

Prerequisites: ${requires}

Options and behavior:
${details}

Example: wrongtree ${example}`);
    return 0;
  }
  // These commands own their argument grammar. Never forward their flags as
  // overrides to a managed run, or infer approval from a historical report.
  const action=args[0];
  if (action==='watch'||action==='containers'||action==='completion'||action==='evidence-plan') {
    const options=args.slice(1);
    const stop=new AbortController();
    const interrupt=()=>stop.abort(130);
    const terminate=()=>stop.abort(143);
    process.on('SIGINT',interrupt);
    process.on('SIGTERM',terminate);
    try {
      switch(action) {
        case 'watch': return await (await import('./watch.js')).watchCommand(options,stop);
        case 'containers': return await (await import('./containers.js')).containerCommand(options);
        case 'completion': return await (await import('./agent.js')).completionCommand(options);
        case 'evidence-plan': return (await import('./evidence-plan.js')).evidencePlanCommand(options);
      }
    } catch {
      if (stop.signal.aborted) return stop.signal.reason as number;
      const error=`Could not complete ${action}. Check the selected project, configuration and permissions.`;
      console.error(options.includes('--json')?JSON.stringify({schemaVersion:1,error,verified:false,exitCode:2,
        ...(action==='completion'?{mode:action,executed:false,claim:'NONE'}:{})}):error);
      return 2;
    } finally {
      process.off('SIGINT',interrupt);
      process.off('SIGTERM',terminate);
    }
  }
  if (args[0]==='mcp') {
    if (args.length!==1) {console.error('Usage: wrongtree mcp');return 2;}
    try {
      const [{serveMcp},{evidenceTools}]=await Promise.all([import('./mcp.js'),import('./agent.js')]);
      await serveMcp(evidenceTools(), packageVersion()); return 0;
    }
    catch { console.error('Cannot serve evidence. Start MCP inside a configured WrongTree project.');return 2; }
  }
  const flags:string[]=[];
  const settings:string[]=[];
  const services:string[]=[];
  const watched:string[]=[];
  let requested:string|undefined;
  let goal:string|undefined;
  let badOption=false;
  for (let i=0;i<raw.length;i++) {
    const option=raw[i]!;
    if (option==='--project'||option==='--request') {
      flags.push(option);
      const value=raw[i+1];
      if (!value || value.startsWith('-')) badOption=true;
      else {flags.push(value);i++;}
      continue;
    }
    if (option==='--service'||option==='--watch') {
      const value=raw[i+1];
      if (!value || value.startsWith('-')) badOption=true;
      else {(option==='--service'?services:watched).push(value);i++;}
      continue;
    }
    if (option!=='--template' && option!=='--set' && option!=='--goal') {flags.push(option);continue;}
    const value=raw[i+1];
    if (!value || value.startsWith('-') || (option==='--template' && requested!==undefined)) {badOption=true;continue;}
    if (option==='--template') requested=value;
    else if (option==='--goal') {
      if (goal!==undefined || !['service','tests','browser','pair','help'].includes(value)) badOption=true;
      goal=value;
    } else settings.push(value);
    i++;
  }
  const all=flags.includes('--all');
  const override = split < 0 ? undefined : args.slice(split + 1);
  const agent=flags.includes('--agent');
  const write=flags.includes('--write');
  const json = flags.includes('--json') || agent;
  const save = flags.includes('--save');
  const dryRun = flags.includes('--dry-run');
  const interactive = flags.includes('--interactive');
  const index = flags.indexOf('--project');
  const projectPath = index < 0 ? undefined : flags[index+1];
  const requestIndex = flags.indexOf('--request');
  const request = requestIndex < 0 ? undefined : flags[requestIndex+1];
  const [command, selected, extra] = flags.filter((arg,i) =>
    arg !== '--json' && arg !== '--all' && arg !== '--save' && arg !== '--agent' && arg !== '--write' && arg !== '--dry-run' && arg !== '--interactive' &&
    (index < 0 || (i !== index && i !== index+1)) &&
    (requestIndex < 0 || (i !== requestIndex && i !== requestIndex+1)));
  const historical=command!==undefined && receiptCommands.includes(command);
  if (!command || (!historical && (!['agent','init','doctor','discover','run','check','browser','demo','list','--version','-v'].includes(command) || extra !== undefined)) ||
    badOption || (requested!==undefined && command!=='init') || (settings.length && (!requested || interactive)) ||
    (services.length>0 && (command!=='init' || interactive || requested!==undefined || goal!==undefined || settings.length>0)) || (watched.length>0 && !services.length) ||
    (goal!==undefined && (command!=='init' || requested!==undefined || settings.length>0)) ||
    (all && (command!=='doctor'||selected!==undefined||flags.lastIndexOf('--all')!==flags.indexOf('--all'))) ||
    (write && (command!=='agent'||flags.indexOf('--write')!==flags.lastIndexOf('--write'))) || (command==='agent' && !selected) ||
    (agent && (!['run','check','browser'].includes(command) || !selected || override || flags.indexOf('--agent')!==flags.lastIndexOf('--agent'))) ||
    (save && (!['run','check','browser'].includes(command) || flags.indexOf('--save')!==flags.lastIndexOf('--save'))) ||
    (requestIndex >= 0 && (command !== 'check' || !request || request.startsWith('-') || flags.lastIndexOf('--request') !== requestIndex)) ||
    (index >= 0 && (!projectPath || projectPath.startsWith('-') || flags.lastIndexOf('--project')!==index)) || (interactive && (json || dryRun || (index>=0&&!requested&&!goal))) ||
    (command !== 'run' && !services.length && override) || (command !== 'init' && (dryRun || interactive || index >= 0)) ||
    (['init','list','discover','--version','-v'].includes(command) && selected !== undefined) ||
    (command === 'demo' && selected !== undefined && !scenarios.includes(selected as Scenario))) {
    // Never echo arbitrary command, path or argument values into diagnostics.
    const near = command && !Object.hasOwn(guides,command) ? closest(command) : undefined;
    const hint = agent && command && ['run','check','browser'].includes(command) && !selected
      ? `--agent requires a check name. Use wrongtree list, then wrongtree ${command} NAME --agent.`
      : agent && override ? '--agent cannot be combined with a command override.'
      : split<0 && !badOption && ((command==='init' && services.length && selected!==undefined) || (command==='run' && extra!==undefined))
        ? `Put the test command after --. In PowerShell, quote the separator as '--'. See wrongtree ${command} --help.`
      : command && Object.hasOwn(guides,command) ? `Invalid arguments for ${command}. See wrongtree ${command} --help.`
      : near ? `Unknown command. Did you mean wrongtree ${near}? Run wrongtree --help for available commands.`
      : 'Unknown or missing command. Run wrongtree --help for available commands.';
    console.error(json ? JSON.stringify({schemaVersion: 1, error: 'Invalid arguments', hint}) : hint);
    return 2;
  }
  if (command === '--version' || command === '-v') {
    try {
      const version = packageVersion();
      console.log(json ? JSON.stringify({schemaVersion:1, version}) : `wrongtree ${version}${version.includes('-dev.')?' (built from source)':''}`);
      return 0;
    } catch {
      const error='Could not read the WrongTree package version.';
      console.error(json?JSON.stringify({schemaVersion:1,error}):error);
      return 2;
    }
  }
  const [config,managed,receipts,agentApi]=await Promise.all([
    import('./config.js'),command==='run'?import('./project.js'):undefined,
    save||historical?import('./receipts.js'):undefined,agent?import('./agent.js'):undefined,
  ]);
  const controller = new AbortController();
  function publish(result:ReceiptResult,human:()=>string,record:ReturnType<typeof startReceipt>|undefined,services:string[]) {
    controller.signal.throwIfAborted();
    const output=(failed=false)=>agentApi?{...result,agent:agentApi.agentEvidence(command as 'run'|'check'|'browser',selected!,services,result,failed)}:result;
    if (!record) {
      console.log(json?JSON.stringify(output()):human());
      return result.exitCode;
    }
    let receipt;
    try { receipt=record.save(result); }
    catch {
      const exitCode=result.exitCode||2;
      const error='Could not save receipt. Check Git metadata, local permissions and receipt integrity.';
      console.log(json?JSON.stringify({...output(true),verificationExitCode:result.exitCode,exitCode,receipt:{saved:false,error}}):`${human()}\n${error}`);
      return exitCode;
    }
    console.log(json?JSON.stringify({...output(),receipt}):`${human()}\nReceipt: ${receipt.id}`);
    return result.exitCode;
  }
  const interrupt = () => controller.abort(130);
  const terminate = () => controller.abort(143);
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  try {
    if (command==='agent') {
      const {agentSetup}=await import('./agent-setup.js');
      const result=agentSetup(selected!,write);
      const note=result.status==='preview'?'Nothing written. Review the template, then add --write to create it.':
        result.status==='conflict'?'Existing files conflict. Review the listed paths, including any newly created files.':
        result.status==='installed'?'Project instructions installed. Host discovery is unverified.':'Project instructions already match.';
      console.log(json?JSON.stringify(result):[ui.title(result.client),...result.files,note].join('\n'));
      return result.exitCode;
    }
    if (historical) return receipts!.receiptCommand(command,flags.filter(arg=>arg!=='--json').slice(1),json);
    if (command === 'discover' || (command === 'doctor' && !selected && !all && !config.findConfig())) {
      const {inventory,describeInventory}=await import('./inventory.js');
      const data = inventory();
      console.log(json ? JSON.stringify(data.report) : describeInventory(data));
      return 0;
    }
    if (command === 'list') {
      const checks = config.listChecks();
      console.log(json ? JSON.stringify({schemaVersion:1, checks}) :
        [ui.title('Available checks'), ...checks.map(name => `  ${name}`), '', `Inspect: wrongtree doctor ${checks[0]}`].join('\n'));
      return 0;
    }
    if (command === 'init') {
      const {onboarding}=await import('./onboarding.js');
      return await onboarding({requested,goal,path:projectPath,settings,services,watch:watched,testCommand:override,interactive,dryRun,json},controller);
    }
    if (command === 'browser') {
      const {runBrowser}=await import('./browser.js');
      const project=config.loadBrowser(selected ?? 'default');
      const record=receipts?.startReceipt(project);
      const result = await runBrowser(project,controller.signal);
      return publish(result,()=>ui.browser(result),record,[project.service]);
    }
    if (command === 'check') {
      const {checkExisting}=await import('./existing.js');
      const project=config.loadExisting(selected ?? 'default');
      const record=receipts?.startReceipt(project);
      const result = await checkExisting(project,controller.signal,request);
      return publish(result,()=>ui.existing(result),record,project.definitions.map(s=>s.service));
    }
    if (command === 'doctor' || command === 'run') {
      if (command==='doctor' && (all || config.doctorMode(selected??'default')!=='run')) {
        const result=config.validateSetup(all?undefined:selected??'default');
        const lines=[ui.title('Configuration review'),'Static validation only. No ports opened, services contacted or tests run.'];
        for (const c of result.checks) {
          lines.push('',`${c.name} · ${c.mode} · ${c.valid?'configuration valid':'needs attention'}`,`  ${c.note}`);
          if (c.repair) lines.push(`  ${c.repair}`);
          if (c.next) lines.push(`  After review: ${c.next.join(' ')}`);
        }
        console.log(json?JSON.stringify(result):lines.join('\n'));
        return result.exitCode;
      }
      const project = config.loadProject(selected ?? 'default', override);
      if (command === 'doctor') {
        const [{trackSources},{commandAdvice}]=await Promise.all([import('./source.js'),import('./test-command.js')]);
        await config.checkPorts(project);
        const tracker = trackSources(project.inputs);
        const source = await tracker.finish();
        const advice = tracker.diagnostics();
        const problems = commandAdvice(project.directory,project.command);
        advice.push(...problems);
        if (source.status === 'CHANGED') advice.push('Review recent edits and wait for file activity to stop before running doctor again.');
        if (source.status === 'UNKNOWN' || source.incomplete) advice.push('Check that all declared inputs exist and are readable, watchable files.');
        project.assertCurrent();
        const services = project.selected.map(({service, port, root, actual,python}) => ({service, port, expectedTree:root === actual,
          ...(python?{python:{interface:python.kind,selection:python.prefix?'venv':python.command==='python'||python.command==='python3'?'PATH':'executable'}}:{})}));
        const exitCode = services.some(s => !s.expectedTree) ? 20 : source.status === 'STABLE' ? 0 : 22;
        if (json) console.log(JSON.stringify({schemaVersion:1, check:project.name, services, source, ...(advice.length ? {advice} : {}), ...(problems.length ? {problems} : {}), exitCode}));
        else {
          console.log(ui.title(`${project.name} setup (no services started)`));
          for (const s of services) console.log(`  ${s.service} :${s.port}  ${s.expectedTree ? 'expected tree' : 'different tree — check entry and root'}`+
            (s.python?` · Python ${s.python.interface.toUpperCase()} (${s.python.selection}, not started)` : ''));
          console.log(`  ${source.count} inputs: ${ui.status(source.status)}`);
          for (const message of advice) console.log(message);
          if (problems.length) console.log(`\nCorrect checks.${project.name}.command in wrongtree.json, then run wrongtree doctor ${project.name} again.`);
          else if (!exitCode) console.log(`\nNext: wrongtree run ${project.name}`);
        }
        return exitCode;
      }
      const record=receipts?.startReceipt(project);
      const report = await managed!.runProject(project,controller.signal,json,record?.observed);
      return publish(report,()=>ui.report(report),record,project.selected.map(s=>s.service));
    }
    const {demo}=await import('./demo.js');
    const results = await demo(selected as Scenario | undefined, controller.signal);
    controller.signal.throwIfAborted();
    const expected = {correct: 0, misrouted: 20, missing: 22};
    const exitCode = selected ? results[0]!.exitCode : results.every(r => r.exitCode === expected[r.scenario]) ? 0 : 1;
    if (json) console.log(JSON.stringify({schemaVersion: 1, results, exitCode}));
    else console.log(ui.examples(results, exitCode));
    return exitCode;
  } catch (cause) {
    if (controller.signal.aborted) {
      const exitCode = controller.signal.reason as number;
      if (command === 'run') {
        const cleanupComplete = !(cause instanceof managed!.CleanupError || (cause instanceof managed!.CheckTimeout && !cause.cleanupComplete));
        const error = cleanupComplete ? 'Check interrupted.' : 'Check interrupted. Cleanup could not be confirmed.';
        console.error(json ? JSON.stringify({schemaVersion:1, error, cleanupComplete, exitCode}) : error);
      }
      return exitCode;
    }
    if (managed && cause instanceof managed.CheckTimeout) {
      const {stage, timeoutMs, cleanupComplete, message} = cause;
      console.error(json ? JSON.stringify({schemaVersion:1, error:message, stage, timeoutMs, cleanupComplete, exitCode:124}) : message);
      return 124;
    }
    if (managed && cause instanceof managed.CleanupError) {
      const {message, evidence} = cause;
      if (json) console.error(JSON.stringify({schemaVersion:1, error:message, cleanupComplete:false, exitCode:2, evidence}));
      else {
        console.error(message);
        if (evidence) console.error(ui.report({...evidence, exitCode:2, rerun:null}));
      }
      return 2;
    }
    const error = cause instanceof config.SetupError || (cause instanceof Error && cause.message.startsWith('Cannot prepare worktrees.'))
      ? cause.message : 'Could not complete verification. Check temporary storage and local HTTP access.';
    console.error(json ? JSON.stringify({schemaVersion: 1, error}) : error);
    return 2;
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  }
}
process.exitCode = await main(process.argv.slice(2));
