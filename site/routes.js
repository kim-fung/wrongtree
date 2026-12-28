const routes = {
  correct: ['MATCH', 0, 'The feature web service reached the feature API. Both handled the same request in the intended worktree.'],
  misrouted: ['DIFFERENT', 20, 'The web service expected the feature API. The main worktree answered with the same price.'],
  missing: ['UNKNOWN', 22, 'The price came back, but the API observer was off. The web service alone cannot tell you which API answered.'],
};
const panel = document.querySelector('#map');
const command = document.querySelector('#command');
const copy = document.querySelector('#copy');
const signal = document.querySelector('#signal');
let reset;

function select(route, animate = true) {
  const [status, exit, reason] = routes[route];
  panel.dataset.route = route;
  document.querySelector('#status').textContent = status;
  document.querySelector('#reason').textContent = reason;
  document.querySelector('#exit').textContent = exit;
  command.textContent = `node dist/cli.js demo ${route}`;
  copy.textContent = 'Copy';
  signal.setAttribute('d', panel.querySelector(`.route.${route}`).getAttribute('d'));
  for (const animation of signal.getAnimations()) animation.cancel();
  if (animate && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    signal.animate([{strokeDashoffset: 1}, {strokeDashoffset: 0}], {duration: 580, easing:'cubic-bezier(.2,.7,.2,1)'});
  }
}
panel.addEventListener('change', event => select(event.target.value, !event.target.matches(':focus-visible')));
select(panel.querySelector(':checked').value);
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
