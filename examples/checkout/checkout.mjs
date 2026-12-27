import assert from 'node:assert/strict';

const response = await fetch('http://127.0.0.1:18472/checkout');
assert.equal(await response.text(), 'Total: 80');
