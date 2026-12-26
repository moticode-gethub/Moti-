import fs from 'node:fs';
import assert from 'node:assert/strict';
import { JSDOM, VirtualConsole } from 'jsdom';
const html = fs.readFileSync(new URL('../Index.html', import.meta.url), 'utf8');
const source = fs.readFileSync(new URL('../educational-tools.js', import.meta.url), 'utf8');
const errors = [];
const virtualConsole = new VirtualConsole();
virtualConsole.on('jsdomError', error => errors.push(error.message));
virtualConsole.on('error', (...args) => errors.push(args.join(' ')));
const dom = new JSDOM(html, { url: 'https://school.example.test/', runScripts: 'outside-only', virtualConsole });
const { window } = dom;
try {
  window.eval(source);
  const click = id => window.document.getElementById(id).dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  assert.match(window.document.getElementById('dailyGoalText').textContent, /0 \/ 60/);
  click('dailyGoalLogBtn');
  assert.match(window.document.getElementById('dailyGoalText').textContent, /25 \/ 60/);
  window.dispatchEvent(new window.CustomEvent('gtb:focus-complete', { detail: { minutes: 10 } }));
  assert.match(window.document.getElementById('dailyGoalText').textContent, /35 \/ 60/);
  const goal = JSON.parse(window.localStorage.getItem('gtb_daily_goal_v1'));
  assert.equal(goal.focusMinutes, 35);
  assert.equal(goal.history.length, 2);
  window.document.getElementById('vocabWord').value = 'barumaa';
  window.document.getElementById('vocabMeaning').value = 'development';
  click('vocabAddBtn');
  assert.equal(window.document.getElementById('vocabWordDisplay').textContent, 'barumaa');
  click('vocabFlipBtn');
  assert.equal(window.document.getElementById('vocabMeaningDisplay').textContent, 'development');
  assert.equal(JSON.parse(window.localStorage.getItem('gtb_vocabulary_v1')).length, 4);
  click('revisionPromptBtn');
  assert.ok(window.document.getElementById('revisionPromptOutput').textContent.length > 10);
  click('focusHistoryClearBtn');
  assert.match(window.document.getElementById('dailyGoalText').textContent, /0 \/ 60/);
  assert.deepEqual(errors, []);
  console.log('Educational tools passed: goal, focus history, vocabulary, revision prompt');
} catch (error) {
  console.error(error.stack);
  console.error(errors);
  process.exitCode = 1;
} finally {
  window.close();
}
