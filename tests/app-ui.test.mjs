import fs from 'node:fs';
import assert from 'node:assert/strict';
import { JSDOM, VirtualConsole } from 'jsdom';
import { createBackend } from '../supabase-backend.js';

const html = fs.readFileSync(new URL('../Index.html', import.meta.url), 'utf8');
const moduleBlock = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
  .find(match => match[1].includes('type="module"') && match[2].includes('createBackend'));
assert.ok(moduleBlock, 'main application module must exist');
const source = moduleBlock[2]
  .replace('import { createBackend } from "./supabase-backend.js";', 'const createBackend = window.__createBackend;');
const uid = '11111111-1111-4111-8111-111111111111';
const authUser = { id: uid, email: 'student@example.com', email_confirmed_at: '2026-12-26T00:00:00Z', user_metadata: { full_name: 'Test Student' } };
const authPayload = { access_token: 'user-jwt', refresh_token: 'refresh-token', expires_in: 3600, user: authUser };
const rows = {
  books: [{ id: 'book-1', data: { title: 'Python', author: 'A', category: 'Programming', language: 'English', likesCount: 0, commentsCount: 0, sharesCount: 0, createdAt: 1 }, created_at: '2026-01-01' }],
  announcements: [], media_items: [], book_comments: [], announcement_comments: [], media_comments: [], students: [], student_phones: [], orders: []
};
const calls = [];
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const parse = options => options?.body ? JSON.parse(options.body) : {};
const findRow = (table, id) => rows[table].find(row => row.id === id);
function profile() { return findRow('students', uid); }
function toggleArray(row, key, value) {
  const array = Array.isArray(row.data[key]) ? row.data[key] : [];
  row.data[key] = array.includes(value) ? array.filter(x => x !== value) : [...array, value];
  return row.data[key].includes(value);
}
async function mockFetch(url, options = {}) {
  const u = new URL(url);
  calls.push({ url, options });
  if (u.pathname === '/auth/v1/signup' || u.pathname === '/auth/v1/token') return json(authPayload);
  if (u.pathname === '/auth/v1/user') return json(authUser);
  if (u.pathname === '/auth/v1/logout') return json({});
  if (u.pathname.startsWith('/rest/v1/rpc/')) {
    const name = u.pathname.split('/').at(-1);
    const body = parse(options);
    if (name === 'gtb_save_profile') {
      const existing = findRow('students', uid) || { id: uid, data: {}, created_at: new Date().toISOString() };
      const next = { ...existing, data: { ...existing.data, ...body.p_profile, uid } };
      const index = rows.students.findIndex(row => row.id === uid);
      if (index >= 0) rows.students[index] = next; else rows.students.push(next);
      return json({ id: uid, data: next.data });
    }
    if (name === 'gtb_clear_saved') {
      const row = profile();
      row.data.savedBooks = [];
      row.data.savedAnnouncements = [];
      row.data.savedMedia = [];
      return json({ id: uid, data: row.data });
    }
    if (name === 'gtb_record_order') {
      const row = { id: `order-${rows.orders.length + 1}`, data: { ...body, buyerUid: uid, createdAt: Date.now() }, created_at: new Date().toISOString() };
      rows.orders.push(row);
      return json(row);
    }
    if (name === 'gtb_delete_comment') {
      const comment = rows.book_comments.find(row => row.id === body.p_comment_id);
      if (!comment || comment.data.authorUid !== uid) return json({ message: 'Not allowed' }, 403);
      rows.book_comments = rows.book_comments.filter(row => row.id !== body.p_comment_id);
      return json({ deleted: true, commentsCount: rows.book_comments.length });
    }
    if (name === 'gtb_toggle_like') {
      const item = findRow('books', body.p_id);
      const liked = toggleArray(profile(), 'likedBooks', body.p_id);
      item.data.likesCount = Math.max(0, Number(item.data.likesCount || 0) + (liked ? 1 : -1));
      return json({ liked, likesCount: item.data.likesCount });
    }
    if (name === 'gtb_toggle_save') {
      const saved = toggleArray(profile(), 'savedBooks', body.p_id);
      return json({ saved });
    }
    if (name === 'gtb_add_comment') {
      const item = findRow('books', body.p_item_id);
      const comment = { id: `comment-${rows.book_comments.length + 1}`, data: { bookId: body.p_item_id, authorUid: uid, authorName: 'Test Student', text: body.p_text, parentId: body.p_parent_id || '', likesCount: 0, createdAt: Date.now() }, created_at: new Date().toISOString() };
      rows.book_comments.push(comment);
      item.data.commentsCount = rows.book_comments.length;
      return json(comment);
    }
    if (name === 'gtb_toggle_comment_like') {
      const comment = rows.book_comments.find(row => row.id === body.p_comment_id);
      const liked = toggleArray(profile(), 'likedComments', body.p_comment_id);
      comment.data.likesCount = Math.max(0, Number(comment.data.likesCount || 0) + (liked ? 1 : -1));
      return json({ liked, likesCount: comment.data.likesCount });
    }
    if (name === 'gtb_record_share') {
      const item = findRow('books', body.p_id);
      item.data.sharesCount = Number(item.data.sharesCount || 0) + 1;
      return json({ shared: true, sharesCount: item.data.sharesCount });
    }
  }
  const table = u.pathname.split('/').at(-1);
  if (!rows[table]) throw new Error(`Unexpected request: ${url}`);
  if (options.method === 'POST') {
    const row = parse(options);
    const index = rows[table].findIndex(existing => existing.id === row.id);
    if (index >= 0) rows[table][index] = row; else rows[table].push(row);
    return json([row]);
  }
  if (options.method === 'PATCH') {
    const row = parse(options);
    const existing = findRow(table, row.id);
    existing.data = row.data;
    return json([existing]);
  }
  if (options.method === 'DELETE') {
    rows[table] = rows[table].filter(row => row.id !== u.searchParams.get('id')?.replace(/^eq\./, ''));
    return json(null);
  }
  let result = [...rows[table]];
  for (const [key, value] of u.searchParams) {
    if (key === 'id') result = result.filter(row => row.id === value.replace(/^eq\./, ''));
    if (key.startsWith('data->>')) {
      const field = key.slice(7);
      result = result.filter(row => String(row.data[field]) === value.replace(/^eq\./, ''));
    }
  }
  return json(result);
}

const errors = [];
const virtualConsole = new VirtualConsole();
virtualConsole.on('jsdomError', error => { if (!error.message.includes('scrollTo')) errors.push(error.message); });
virtualConsole.on('error', (...args) => errors.push(args.join(' ')));
const dom = new JSDOM(html, { url: 'https://school.example.test/', runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole });
const { window } = dom;
window.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
window.scrollTo = () => {};
window.HTMLCanvasElement.prototype.getContext = () => ({ fillRect() {}, clearRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, fill() {}, drawImage() {}, save() {}, restore() {}, scale() {}, translate() {}, rotate() {}, arc() {}, closePath() {}, fillText() {}, measureText() { return { width: 10 }; } });
window.__createBackend = options => {
  const backend = createBackend({ ...options, storage: window.localStorage, pollInterval: 0, fetch: mockFetch });
  window.__backend = backend;
  return backend;
};
const wait = (ms = 30) => new Promise(resolve => setTimeout(resolve, ms));
const click = element => element.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
try {
  window.eval(source);
  await wait(60);
  assert.equal(typeof window.handleMemberSignup, 'function');
  assert.equal(window.document.querySelectorAll('#booksGrid .book-card').length, 1);
  const value = (id, text) => { window.document.getElementById(id).value = text; };
  value('memberSignupName', 'Test Student');
  value('memberSignupEmail', 'student@example.com');
  value('memberSignupPass', 'password123');
  value('memberSignupGrade', 'Grade 12 - Natural Science');
  await window.handleMemberSignup({ preventDefault() {} });
  await wait(60);
  assert.equal(window.__backend.auth.currentUser.uid, uid);
  assert.ok(rows.students.some(row => row.id === uid));
  assert.equal(window.document.getElementById('memberAuthContainer').style.display, 'none');

  const like = window.document.querySelector('#booksGrid [data-soc="like"][data-type="book"]');
  assert.ok(like);
  click(like);
  await wait(40);
  assert.equal(findRow('books', 'book-1').data.likesCount, 1);
  assert.deepEqual(profile().data.likedBooks, ['book-1']);

  const save = window.document.querySelector('#booksGrid [data-soc="save"][data-type="book"]');
  click(save);
  await wait(40);
  assert.deepEqual(profile().data.savedBooks, ['book-1']);

  click(window.document.querySelector('#booksGrid [data-soc="comment"][data-type="book"]'));
  await wait(40);
  assert.ok(window.document.getElementById('tkCommentForm'));
  value('tkCommentInput', 'A useful lesson');
  window.document.getElementById('tkCommentForm').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  await wait(50);
  assert.equal(rows.book_comments.length, 1);
  assert.equal(rows.book_comments[0].data.text, 'A useful lesson');
  assert.ok(window.document.getElementById('tkCommentList').textContent.includes('A useful lesson'));

  click(window.document.querySelector('#tkCommentList [data-soc="likecomment"]'));
  await wait(40);
  assert.equal(rows.book_comments[0].data.likesCount, 1);
  assert.deepEqual(profile().data.likedComments, [rows.book_comments[0].id]);

  window.navigator.share = async () => {};
  click(window.document.querySelector('#booksGrid [data-soc="share"][data-type="book"]'));
  await wait(20);
  const native = window.document.querySelector('#tkSheetBody [data-soc="nativeshare"]');
  assert.ok(native);
  click(native);
  await wait(50);
  assert.equal(findRow('books', 'book-1').data.sharesCount, 1);

  assert.equal(window.escapeHtml('<b>'), '&lt;b&gt;');
  value('aiInput', '');
  window.askAiAboutTopic('Photosynthesis');
  assert.equal(window.document.getElementById('aiInput').value, 'Explain this school topic for me, step by step: Photosynthesis');
  assert.ok(window.document.getElementById('aiSection').classList.contains('active'));
  assert.deepEqual(errors, []);
  console.log('UI integration passed: signup, like, favorite, comment, comment-like, share, AI topic handler');
} catch (error) {
  console.error(error.stack);
  console.error('captured errors:', errors);
  console.error('calls:', calls.map(call => `${call.options.method || 'GET'} ${call.url}`).join('\n'));
  process.exitCode = 1;
} finally {
  window.close();
}
