// Treat cache hints as negative evidence only. Their absence does not prove
// that a response was produced from the current source.
export const unreliableHeaders: [string,(value:string)=>boolean][] = [
  ['age', value=>!/^0+$/.test(value.trim())],
  ['warning', value=>/(?:^|,)\s*11[0-3](?:\s|$)/.test(value)],
  ['cache-status', value=>/;\s*hit\b/i.test(value)],
  ['x-cache', value=>/(?:^|[^a-z0-9])hit(?:$|[^a-z0-9])/i.test(value)],
  ['content-range', ()=>true],
];
