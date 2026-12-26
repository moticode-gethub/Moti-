/* Additional Afaan Oromoo study tools.  This module is intentionally
 * independent of the account backend so the tools also work offline. */

const byId = id => document.getElementById(id);
const todayKey = () => {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

function readStored(key, fallback) {
  try {
    const value = JSON.parse(localStorage.getItem(key) || 'null');
    return value === null ? fallback : value;
  } catch (_error) {
    return fallback;
  }
}

function writeStored(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch (_error) {
    return false;
  }
}

function escapeToolHtml(value) {
  return String(value ?? '').replace(/[&<>'"]/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;'
  })[character]);
}

let statusTimer = null;
function toolStatus(message) {
  const element = byId('educationalToolsStatus');
  if (!element) return;
  element.textContent = message;
  clearTimeout(statusTimer);
  statusTimer = setTimeout(() => { element.textContent = ''; }, 3200);
}

function on(id, event, handler) {
  const element = byId(id);
  if (element) element.addEventListener(event, handler);
}

// ---------------------------------------------------------------------------
// Daily goal and focus history
// ---------------------------------------------------------------------------
const GOAL_KEY = 'gtb_daily_goal_v1';
const defaultGoal = () => ({
  date: todayKey(), target: 60, focusMinutes: 0, sessions: 0, history: []
});
let goal = readStored(GOAL_KEY, defaultGoal());
if (!goal || typeof goal !== 'object') goal = defaultGoal();
if (goal.date !== todayKey()) {
  goal.date = todayKey();
  goal.focusMinutes = 0;
  goal.sessions = 0;
}
goal.target = Math.min(600, Math.max(5, Number(goal.target) || 60));
goal.focusMinutes = Math.max(0, Number(goal.focusMinutes) || 0);
goal.sessions = Math.max(0, Number(goal.sessions) || 0);
if (!Array.isArray(goal.history)) goal.history = [];

function saveGoal() {
  writeStored(GOAL_KEY, goal);
}

function renderGoal() {
  const input = byId('dailyGoalInput');
  if (input && document.activeElement !== input) input.value = String(goal.target);
  const percentage = goal.target > 0 ? Math.min(100, Math.round((goal.focusMinutes / goal.target) * 100)) : 0;
  const progress = byId('dailyGoalProgress');
  if (progress) progress.style.width = `${percentage}%`;
  const text = byId('dailyGoalText');
  if (text) text.textContent = `${goal.focusMinutes} / ${goal.target} minutes • ${goal.sessions} focus session${goal.sessions === 1 ? '' : 's'} • ${percentage}%`;
  renderFocusHistory();
}

function recordFocus(minutes) {
  const amount = Math.min(600, Math.max(1, Number(minutes) || 25));
  if (goal.date !== todayKey()) {
    goal.date = todayKey();
    goal.focusMinutes = 0;
    goal.sessions = 0;
  }
  goal.focusMinutes += amount;
  goal.sessions += 1;
  goal.history.push({ date: todayKey(), at: new Date().toISOString(), minutes: amount });
  goal.history = goal.history.slice(-100);
  saveGoal();
  renderGoal();
  toolStatus(`Focus session saved: +${amount} minutes.`);
}

window.addEventListener('gtb:focus-complete', event => {
  recordFocus(event.detail?.minutes || 25);
});

on('dailyGoalSaveBtn', 'click', () => {
  const input = byId('dailyGoalInput');
  const target = Math.min(600, Math.max(5, Number(input?.value) || 60));
  goal.target = Math.round(target / 5) * 5;
  saveGoal();
  renderGoal();
  toolStatus(`Daily goal saved: ${goal.target} minutes.`);
});
on('dailyGoalLogBtn', 'click', () => recordFocus(25));
on('dailyGoalResetBtn', 'click', () => {
  goal.focusMinutes = 0;
  goal.sessions = 0;
  goal.history = goal.history.filter(item => item.date !== todayKey());
  saveGoal();
  renderGoal();
  toolStatus("Today's focus progress has been reset.");
});
on('focusHistoryClearBtn', 'click', () => {
  goal.history = [];
  goal.focusMinutes = 0;
  goal.sessions = 0;
  saveGoal();
  renderGoal();
  toolStatus('Focus history cleared.');
});

function renderFocusHistory() {
  const list = byId('focusHistoryList');
  const total = byId('focusHistoryTotal');
  if (!list || !total) return;
  const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const recent = goal.history.filter(item => new Date(item.at || `${item.date}T00:00:00`).getTime() >= weekAgo);
  const minutes = recent.reduce((sum, item) => sum + (Number(item.minutes) || 0), 0);
  total.textContent = `${minutes} minutes in the last 7 days`;
  if (!recent.length) {
    list.innerHTML = '<p class="tool-note">No focus sessions yet. Finish a Pomodoro or use +25 min.</p>';
    return;
  }
  list.innerHTML = recent.slice(-6).reverse().map(item => {
    const date = new Date(item.at || `${item.date}T00:00:00`);
    const label = Number.isNaN(date.getTime()) ? item.date : date.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    return `<div class="history-item"><span>${escapeToolHtml(label)}</span><strong>+${escapeToolHtml(item.minutes)} min</strong></div>`;
  }).join('');
}

// ---------------------------------------------------------------------------
// Afaan Oromoo vocabulary flashcards
// ---------------------------------------------------------------------------
const VOCAB_KEY = 'gtb_vocabulary_v1';
const starterVocabulary = [
  { word: 'abba', meaning: 'father', known: false },
  { word: 'barnoota', meaning: 'education / learning', known: false },
  { word: 'hordofuu', meaning: 'to follow', known: false }
];
let vocabulary = readStored(VOCAB_KEY, null);
if (!Array.isArray(vocabulary)) vocabulary = starterVocabulary.map(item => ({ ...item }));
let vocabularyIndex = 0;
let vocabularyFlipped = false;

function saveVocabulary() {
  writeStored(VOCAB_KEY, vocabulary);
}

function currentVocabulary() {
  return vocabulary[vocabularyIndex] || null;
}

function renderVocabulary() {
  if (vocabularyIndex >= vocabulary.length) vocabularyIndex = Math.max(0, vocabulary.length - 1);
  if (vocabularyIndex < 0) vocabularyIndex = 0;
  const item = currentVocabulary();
  const word = byId('vocabWordDisplay');
  const meaning = byId('vocabMeaningDisplay');
  const position = byId('vocabPosition');
  const card = byId('vocabCard');
  if (word) word.textContent = item ? item.word : 'No words yet';
  if (meaning) meaning.textContent = item ? (vocabularyFlipped ? item.meaning : 'Tap to reveal meaning') : 'Add your first word above';
  if (position) position.textContent = item ? `${vocabularyIndex + 1} / ${vocabulary.length}${item.known ? ' • known' : ''}` : '0 / 0';
  if (card) {
    card.classList.toggle('known', Boolean(item?.known));
    card.setAttribute('aria-label', item ? `Vocabulary card for ${item.word}. Activate to flip.` : 'No vocabulary cards');
  }
  const knownButton = byId('vocabKnownBtn');
  if (knownButton) {
    knownButton.textContent = item?.known ? 'Review' : 'Known';
    knownButton.disabled = !item;
  }
  ['vocabPrevBtn', 'vocabNextBtn', 'vocabFlipBtn', 'vocabDeleteBtn'].forEach(id => {
    const button = byId(id);
    if (button) button.disabled = !item;
  });
}

function flipVocabulary() {
  if (!currentVocabulary()) return;
  vocabularyFlipped = !vocabularyFlipped;
  renderVocabulary();
}

function moveVocabulary(direction) {
  if (!vocabulary.length) return;
  vocabularyIndex = (vocabularyIndex + direction + vocabulary.length) % vocabulary.length;
  vocabularyFlipped = false;
  renderVocabulary();
}

on('vocabAddBtn', 'click', () => {
  const wordInput = byId('vocabWord');
  const meaningInput = byId('vocabMeaning');
  const word = wordInput?.value.trim() || '';
  const meaning = meaningInput?.value.trim() || '';
  if (!word || !meaning) {
    toolStatus('Word fi meaning-nim galchi.');
    return;
  }
  if (vocabulary.some(item => item.word.toLowerCase() === word.toLowerCase())) {
    toolStatus('Kanarrattis vocabulary jira.');
    return;
  }
  vocabulary.push({ word: word.slice(0, 80), meaning: meaning.slice(0, 120), known: false });
  vocabularyIndex = vocabulary.length - 1;
  vocabularyFlipped = false;
  saveVocabulary();
  if (wordInput) wordInput.value = '';
  if (meaningInput) meaningInput.value = '';
  renderVocabulary();
  toolStatus('Vocabulary word added.');
});
on('vocabFlipBtn', 'click', flipVocabulary);
on('vocabPrevBtn', 'click', () => moveVocabulary(-1));
on('vocabNextBtn', 'click', () => moveVocabulary(1));
on('vocabCard', 'click', flipVocabulary);
on('vocabCard', 'keydown', event => {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    flipVocabulary();
  }
});
on('vocabKnownBtn', 'click', () => {
  const item = currentVocabulary();
  if (!item) return;
  item.known = !item.known;
  saveVocabulary();
  renderVocabulary();
  toolStatus(item.known ? 'Marked as known.' : 'Moved back to review.');
  if (item.known && vocabulary.length > 1) moveVocabulary(1);
});
on('vocabDeleteBtn', 'click', () => {
  if (!currentVocabulary()) return;
  vocabulary.splice(vocabularyIndex, 1);
  vocabularyIndex = Math.max(0, Math.min(vocabularyIndex, vocabulary.length - 1));
  vocabularyFlipped = false;
  saveVocabulary();
  renderVocabulary();
  toolStatus('Vocabulary word deleted.');
});

// ---------------------------------------------------------------------------
// Random revision prompts
// ---------------------------------------------------------------------------
const revisionPrompts = [
  'Today one topic-nim choosee, limtaa duubatti deebi’ee ibsaa.',
  'Five vocabulary words-nim sirrii sirriitti barreessi.',
  'A simple problem-nim choosee, steps-nim number godhii furmaataa.',
  'Teach a friend one concept in your own words.',
  'Review yesterday’s notes and mark three important ideas.',
  'Write one question about a topic you find difficult.',
  'Read a short passage and summarise it in two sentences.',
  'Practice a formula without looking at the answer first.'
];
let lastPrompt = -1;
on('revisionPromptBtn', 'click', () => {
  let index = Math.floor(Math.random() * revisionPrompts.length);
  if (revisionPrompts.length > 1 && index === lastPrompt) index = (index + 1) % revisionPrompts.length;
  lastPrompt = index;
  const output = byId('revisionPromptOutput');
  if (output) output.textContent = revisionPrompts[index];
});

// Initial paint.  The module is deferred, so the HTML is already available.
saveGoal();
saveVocabulary();
renderGoal();
renderVocabulary();
