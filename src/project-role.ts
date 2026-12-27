type Role = 'service'|'frontend'|'library'|'cli'|'workspace'|'mixed'|'unknown';
const text = (value:unknown):value is string => typeof value==='string' && !!value.trim();
const fields = (value:unknown) => value && typeof value==='object' && !Array.isArray(value)
  ? value as Record<string,unknown> : {};
const list = (value:unknown) => Array.isArray(value) && value.some(text);

export function projectRole(manifest:Record<string,unknown>, entries:string[], frameworks:string[], path:string):
  {role:Role; suppressManaged:boolean; buildReview:boolean; notes:string[]} {
  const notes:string[]=[];
  const scripts=Object.entries(fields(manifest.scripts)).filter((pair):pair is [string,string]=>text(pair[1]));
  // Script names alone also cover bundlers, docs and type watchers.
  const launch=scripts.some(([key,command])=>/^(start|serve|dev)(:|$)/.test(key) &&
    /^(?:(?:node|tsx|ts-node|nodemon)\s+(?:\.\/)?[\w./-]+\.[cm]?[jt]s|nest\s+start)(?:\s|$)/.test(command.trim()));
  const buildReview=frameworks.includes('NestJS') || scripts.some(([key,command])=>
    /^(prestart|start|serve|dev|build|prepare)(:|$)/.test(key) &&
    /(?:^|[\s/&|;])(?:(?:tsc|tsx|ts-node(?:-dev)?|nx|nest)(?:\s|$)|(?:dist|build)\/)/.test(command));
  if (buildReview) notes.push('Review the build and launcher before running. The service may need compiled JavaScript or a framework runner.');

  const web=frameworks.some(f=>['Next.js','React','Vite','Vue','Nuxt','Angular','SvelteKit','TanStack Start'].includes(f));
  const runtime=fields(manifest.dependencies);
  const serverFramework=frameworks.some(f=>['NestJS','Django','FastAPI','Flask'].includes(f));
  const backend=['express','fastify','@nestjs/core'].some(name=>text(runtime[name])) || serverFramework ||
    (!web && frameworks.some(f=>f==='Express' || f==='Fastify'));
  const direct=entries.some(file=>/(^|\/)(server|api|http)\.[cm]?[jt]s$/.test(file));
  const app=entries.some(file=>/^(src\/)?app\.[cm]?[jt]s$/.test(file));
  const cli=text(manifest.bin) || Object.values(fields(manifest.bin)).some(text);
  const workspace=path==='.' && (list(manifest.workspaces) || list(fields(manifest.workspaces).packages));

  // A default index or a main field can also be an app bootstrap. Require
  // separate distribution evidence before treating it as a package API.
  const exports=text(manifest.exports) || list(manifest.exports) || Object.keys(fields(manifest.exports)).length>0;
  const types=text(manifest.types) || text(manifest.typings);
  const files=list(manifest.files);
  const declared=text(manifest.main) || text(manifest.module);
  const index=entries.some(file=>/^index\.[cm]?[jt]s$/.test(file));
  const publicEntry=declared || index;
  const published=text(manifest.version) && text(manifest.license) && manifest.private!==true;
  const library=(exports && (types || files || publicEntry)) || (types && (files || publicEntry)) ||
    (files && !app && published && publicEntry);

  let role:Role='unknown';
  if (direct || (library && (launch || app)) || (cli && (launch || (app && backend)))) {
    role=library || cli || web ? 'mixed' : 'service';
  } else if (cli) role='cli';
  else if (library) role='library';
  else if (web) role=serverFramework || backend && (app || launch) ? 'mixed' : 'frontend';
  else if (workspace && !entries.length) role='workspace';
  else if (backend || app || (launch && entries.length)) role='service';

  if (role==='library') notes.push('Package metadata suggests a library. Confirm a separate HTTP launcher before configuring a service.');
  if (role==='cli') notes.push('Package metadata declares a command-line tool. No HTTP launcher was identified.');
  if (role==='mixed') notes.push('Multiple project roles are possible. Confirm which entry starts the HTTP service.');
  return {role,suppressManaged:role==='library' || role==='cli' || role==='workspace' || role==='frontend',buildReview,notes};
}
