const routes = {
  correct: ['MATCH', 0, 'The web service and API both handled this request from the feature worktree.'],
  misrouted: ['DIFFERENT', 20, 'The main API returned the right price. The test expected the API from feature.'],
  missing: ['UNKNOWN', 22, 'The price came back, but the API observer was off. We can’t tell which API answered.'],
};
const panel = document.querySelector('#map');
const command = document.querySelector('#command');
const copy = document.querySelector('#copy');
const signal = document.querySelector('#signal');
let reset;

const reduced = matchMedia('(prefers-reduced-motion: reduce)');
function select(route, animate = true, first = false) {
  const [status, exit, reason] = routes[route];
  panel.dataset.route = route;
  document.querySelector('#status').textContent = status;
  document.querySelector('#reason').textContent = reason;
  document.querySelector('#exit').textContent = exit;
  command.textContent = `node dist/cli.js demo ${route}`;
  copy.textContent = 'Copy';
  signal.setAttribute('d', panel.querySelector(`.route.${route}`).getAttribute('d'));
  for (const animation of signal.getAnimations()) animation.cancel();
  for (const end of panel.querySelectorAll('.endpoint')) end.classList.toggle('active', end.classList.contains(route));
  if (animate && !reduced.matches) {
    signal.animate([{strokeDashoffset: 1}, {strokeDashoffset: 0}], {
      duration:first ? 1350 : 450, delay:first ? 780 : 0, fill:'backwards', easing:'cubic-bezier(.45,0,.27,1)'
    });
  }
}
reduced.addEventListener('change', () => { if (reduced.matches) for (const animation of signal.getAnimations()) animation.cancel(); });
panel.addEventListener('change', event => select(event.target.value, !event.target.matches(':focus-visible')));
select(panel.querySelector(':checked').value, true, true);
copy.addEventListener('click', async () => {
  const text = command.textContent;
  try {
    await navigator.clipboard.writeText(text);
    if (text !== command.textContent) return;
    copy.textContent = 'Copied';
  } catch {
    if (text !== command.textContent) return;
    const range = document.createRange();
    range.selectNodeContents(command);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    copy.textContent = 'Copy manually';
  }
  clearTimeout(reset);
  reset = setTimeout(() => {copy.textContent = 'Copy';}, 2500);
});
