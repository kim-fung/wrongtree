export type Starter='node'|'python'|'existing'|'browser';
type Signals={path:string;configured:boolean;frameworks:string[];testRunners:string[];entries:string[];
  externalStack?:{languages:string[];frameworks:string[]};
  classification?:ReturnType<typeof import('./project-role.js').projectRole>;
  pythonStatus?:string|null;python?:{candidates:{entry:string}[]}|null};

const frontends=['Next.js','React','Vite','Vue','Nuxt','Angular','SvelteKit','TanStack Start'];
const backends=['Express','Fastify','NestJS','FastAPI','Flask','Django'];
const frontend=(p:Signals)=>(!p.classification?.suppressManaged || p.classification.role==='frontend') && p.frameworks.some(f=>frontends.includes(f));
const applicable=(p:Signals,f:string)=>p.pythonStatus!=='package'||!['FastAPI','Flask','Django'].includes(f);
const backend=(p:Signals)=>!p.classification?.suppressManaged &&
  (Boolean(p.externalStack?.frameworks.length)||p.frameworks.some(f=>backends.includes(f)&&applicable(p,f)));
const directServer=(p:Signals)=>p.entries.some(file=>/(^|\/)(server|api|http)\.[cm]?[jt]s$/.test(file));
const eligibleNode=(p:Signals)=>!p.classification?.suppressManaged && p.entries.length>0 &&
  (!p.externalStack || directServer(p) || p.frameworks.some(f=>['Express','Fastify','NestJS'].includes(f)));

export function recommend(p:Signals) {
  const choices:{mode:'run'|'check'|'browser';template:Starter;reason:string;needs:string[];preview:string[]}[]=[];
  const add=(template:Starter,reason:string,needs:string[])=>{
    const mode=template==='existing'?'check':template==='browser'?'browser':'run';
    choices.push({mode,template,reason,needs,preview:['wrongtree','init','--project',p.path,'--template',template,'--dry-run','--json']});
  };
  if (!p.configured) {
    const web=frontend(p), api=backend(p);
    const direct=directServer(p);
    const playwright=p.testRunners.includes('Playwright');
    const nodeEntry=eligibleNode(p);
    if (nodeEntry && (!web || direct)) {
      add('node',direct?'A conventional Node service entry exists.':'Check that the candidate starts a Node HTTP server.',
        [...(p.classification?.buildReview?['Confirm the build and launcher']:[]),'A free port read from PORT','A reviewed test using Node fetch']);
    }
    if (p.python?.candidates.length) add('python','Python web application candidates found.',
      ['Confirm the callable and environment','Use wrongtree.get or a Node fetch test']);
    if (web && playwright) add('browser','Frontend and Playwright metadata found.',
      ['Running web and API servers','Labeled responses and API request history','An approved click and visible result']);
    if (web || api || nodeEntry || p.python?.candidates.length) {
      const adapter=p.frameworks.find(f=>applicable(p,f)&&['Vite','Next.js','Express','Fastify','NestJS','Django','Flask','FastAPI'].includes(f));
      add('existing','Inspect a service you already started.',
        [adapter?`A read-only ${adapter} identity marker`:'A read-only identity endpoint','An expected build ID and local Git revision']);
    }
    if (web && !playwright) add('browser','A browser check is possible after instrumentation.',
      ['Project Playwright installation','Labeled page, script and API responses','A marker with request history']);
  }
  return choices;
}

export function relationships(projects:Signals[]) {
  const pairs=[];
  const services=projects.filter(p=>backend(p)||p.python?.candidates.length||(!frontend(p)&&eligibleNode(p)));
  for (const web of projects.filter(frontend)) for (const api of services) {
    if (web.path===api.path) continue;
    if (pairs.length===16) return {pairs,truncated:true};
    pairs.push({web:web.path,api:api.path,confidence:'possible' as const});
  }
  return {pairs,truncated:false};
}
