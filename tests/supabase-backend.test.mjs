import test from 'node:test';
import assert from 'node:assert/strict';
import { createBackend } from '../supabase-backend.js';

class MemoryStorage {
  constructor() { this.values = new Map(); }
  getItem(key) { return this.values.has(key) ? this.values.get(key) : null; }
  setItem(key, value) { this.values.set(key, String(value)); }
  removeItem(key) { this.values.delete(key); }
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

function harness(handler, extra = {}) {
  const calls = [];
  const storage = new MemoryStorage();
  const backend = createBackend({
    url: 'https://example.supabase.co',
    publishableKey: 'sb_publishable_test_key',
    storage,
    pollInterval: 0,
    fetch: async (url, options) => {
      calls.push({ url, options });
      return handler(url, options, calls.length);
    },
    ...extra
  });
  return { backend, calls, storage };
}

const authPayload = {
  access_token: 'user-jwt',
  refresh_token: 'refresh-token',
  expires_in: 3600,
  user: {
    id: '11111111-1111-4111-8111-111111111111',
    email: 'student@example.com',
    email_confirmed_at: '2026-12-26T00:00:00Z',
    user_metadata: { full_name: 'Test Student' }
  }
};

async function signIn(backend) {
  return backend.auth.signIn('student@example.com', 'password123');
}

test('publishable key is sent only as apikey for anonymous requests', async () => {
  const { backend, calls } = harness(async () => json([]));
  await backend.getDocs(backend.collection(backend.db, 'books'));
  const { options } = calls[0];
  assert.equal(options.headers.apikey, 'sb_publishable_test_key');
  assert.equal(options.headers.Authorization, undefined);
  assert.match(calls[0].url, /\/rest\/v1\/books\?/);
});

test('REST JSON filters use the document data field', async () => {
  const { backend, calls } = harness(async () => json([
    { id: 'book-1', data: { title: 'Python', category: 'Programming' }, created_at: '2026-01-01' }
  ]));
  const reference = backend.query(
    backend.collection(backend.db, 'books'),
    backend.where('category', '==', 'Programming')
  );
  const snapshot = await backend.getDocs(reference);
  assert.equal(snapshot.empty, false);
  assert.equal(snapshot.docs[0].data().title, 'Python');
  assert.match(decodeURIComponent(calls[0].url), /data->>category=eq\.Programming/);
});

test('password sign-in persists a session and uses the user JWT afterwards', async () => {
  const { backend, calls, storage } = harness(async (url) => {
    if (url.includes('/auth/v1/token')) return json(authPayload);
    if (url.includes('/rest/v1/students')) {
      return json([{ id: authPayload.user.id, data: { name: 'Test Student' }, created_at: '2026-01-01' }]);
    }
    throw new Error(`Unexpected URL: ${url}`);
  });
  const result = await signIn(backend);
  assert.equal(result.user.uid, authPayload.user.id);
  assert.equal(result.user.displayName, 'Test Student');
  assert.equal(result.user.emailVerified, true);
  assert.ok(storage.getItem('gtb_supabase_session_v1'));
  await backend.getDoc(backend.doc(backend.db, 'students', authPayload.user.id));
  const authenticatedCall = calls.at(-1);
  assert.equal(authenticatedCall.options.headers.Authorization, 'Bearer user-jwt');
  assert.equal(authenticatedCall.options.headers.apikey, 'sb_publishable_test_key');
});

test('signup forwards profile metadata and an explicit Auth redirect', async () => {
  const { backend, calls } = harness(async () => json(authPayload), {
    redirectTo: 'https://school.example.test/Index.html'
  });
  await backend.auth.signUp('student@example.com', 'password123', { full_name: 'Test Student' });
  const request = calls[0];
  const url = new URL(request.url);
  assert.equal(url.pathname, '/auth/v1/signup');
  assert.equal(url.searchParams.get('redirect_to'), 'https://school.example.test/Index.html');
  const body = JSON.parse(request.options.body);
  assert.equal(body.data.full_name, 'Test Student');
  assert.equal(body.phone, undefined);
  assert.equal(request.options.headers.Authorization, undefined);
});

test('profile setDoc uses the atomic owner-checked RPC', async () => {
  const { backend, calls } = harness(async () => json({ id: 'u1', data: { name: 'A' } }));
  const reference = backend.doc(backend.db, 'students', 'u1');
  await backend.setDoc(reference, { name: 'A', savedBooks: ['book-1'] }, { merge: true });
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/rest\/v1\/rpc\/gtb_save_profile$/);
  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.p_profile.name, 'A');
  assert.deepEqual(body.p_profile.savedBooks, ['book-1']);
});

test('profile batch commits once and never writes phone rows separately', async () => {
  const { backend, calls } = harness(async () => json({ id: 'u1', data: {} }));
  const batch = backend.writeBatch();
  batch.set(backend.doc(backend.db, 'students', 'u1'), { name: 'A', phone: '+251911234567' }, { merge: true });
  batch.set(backend.doc(backend.db, 'student_phones', '251911234567'), { uid: 'u1', phone: '+251911234567' });
  batch.delete(backend.doc(backend.db, 'student_phones', '251900000000'));
  await batch.commit();
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/rest\/v1\/rpc\/gtb_save_profile$/);
  assert.equal(JSON.parse(calls[0].options.body).p_profile.phone, '+251911234567');
});

test('unsupported batches fail before any network write', async () => {
  const { backend, calls } = harness(async () => json([]));
  const batch = backend.writeBatch();
  batch.delete(backend.doc(backend.db, 'books', 'book-1'));
  await assert.rejects(batch.commit(), /Unsupported batch/);
  assert.equal(calls.length, 0);
});

test('order records use the server-derived owner RPC', async () => {
  const { backend, calls } = harness(async () => json({ id: 'order-1', data: {} }));
  await backend.recordOrder({
    bookId: 'book-1', buyerName: 'Test Student', buyerPhone: '+251911234567',
    txId: 'FREE-ACCESS', buyerUid: 'some-other-user'
  });
  assert.match(calls[0].url, /\/rest\/v1\/rpc\/gtb_record_order$/);
  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.p_book_id, 'book-1');
  assert.equal(body.buyerUid, undefined);
  assert.equal(body.p_buyer_phone, '+251911234567');
});

test('recovery and resend requests include redirect_to query parameters', async () => {
  const { backend, calls } = harness(async () => json({}), {
    redirectTo: 'https://school.example.test/Index.html'
  });
  await backend.auth.resetPassword('student@example.com');
  await backend.sendEmailVerification({ email: 'student@example.com' }, {
    redirectTo: 'https://school.example.test/Index.html'
  });
  assert.deepEqual(calls.map(call => new URL(call.url).pathname), [
    '/auth/v1/recover', '/auth/v1/resend'
  ]);
  for (const call of calls) {
    assert.equal(new URL(call.url).searchParams.get('redirect_to'), 'https://school.example.test/Index.html');
    assert.equal(JSON.parse(call.options.body).email, 'student@example.com');
  }
});

test('Firebase-compatible email wrappers accept url redirects', async () => {
  const { backend, calls } = harness(async () => json({}));
  await backend.sendPasswordResetEmail({}, 'student@example.com', {
    url: 'https://school.example.test/Index.html'
  });
  await backend.sendEmailVerification({ email: 'student@example.com' }, {
    url: 'https://school.example.test/Index.html'
  });
  assert.deepEqual(calls.map(call => new URL(call.url).pathname), [
    '/auth/v1/recover', '/auth/v1/resend'
  ]);
  for (const call of calls) {
    assert.equal(new URL(call.url).searchParams.get('redirect_to'), 'https://school.example.test/Index.html');
  }
});

test('recovery hash restores a session, removes tokens from the URL, and opens recovery mode', async () => {
  const location = {
    origin: 'https://school.example.test', pathname: '/Index.html', search: '',
    hash: '#access_token=recovery-jwt&refresh_token=recovery-refresh&expires_in=3600&type=recovery'
  };
  const historyCalls = [];
  const { backend } = harness(async url => {
    if (new URL(url).pathname === '/auth/v1/user') return json(authPayload.user);
    throw new Error(`Unexpected URL: ${url}`);
  }, {
    location,
    history: { replaceState: (...args) => historyCalls.push(args) }
  });
  await backend.auth.ready;
  assert.equal(backend.auth.recoveryMode, true);
  assert.equal(backend.auth.currentUser.uid, authPayload.user.id);
  assert.equal(backend.auth.session.access_token, 'recovery-jwt');
  assert.equal(historyCalls.length, 1);
  assert.equal(historyCalls[0][2], '/Index.html');
});

test('recovery callback replaces a previously stored user and refresh token', async () => {
  const storage = new MemoryStorage();
  storage.setItem('gtb_supabase_session_v1', JSON.stringify({
    access_token: 'old-jwt', refresh_token: 'old-refresh',
    user: { id: 'old-user', email: 'old@example.com' }
  }));
  const location = {
    origin: 'https://school.example.test', pathname: '/Index.html', search: '',
    hash: '#access_token=recovery-jwt&refresh_token=recovery-refresh&type=recovery'
  };
  const { backend } = harness(async url => {
    if (new URL(url).pathname === '/auth/v1/user') return json(authPayload.user);
    throw new Error(`Unexpected URL: ${url}`);
  }, { storage, location, history: { replaceState() {} } });
  await backend.auth.ready;
  assert.equal(backend.auth.session.access_token, 'recovery-jwt');
  assert.equal(backend.auth.session.refresh_token, 'recovery-refresh');
  assert.equal(backend.auth.currentUser.uid, authPayload.user.id);
  assert.notEqual(backend.auth.currentUser.uid, 'old-user');
  const stored = JSON.parse(storage.getItem('gtb_supabase_session_v1'));
  assert.equal(stored.refresh_token, 'recovery-refresh');
  assert.equal(stored.user.id, authPayload.user.id);
});

test('signup email callback restores a session without recovery mode', async () => {
  const location = {
    origin: 'https://school.example.test', pathname: '/', search: '',
    hash: '#access_token=signup-jwt&refresh_token=signup-refresh&type=signup'
  };
  const { backend } = harness(async url => {
    if (new URL(url).pathname === '/auth/v1/user') return json(authPayload.user);
    throw new Error(`Unexpected URL: ${url}`);
  }, { location, history: { replaceState() {} } });
  await backend.auth.ready;
  assert.equal(backend.auth.recoveryMode, false);
  assert.equal(backend.auth.currentUser.uid, authPayload.user.id);
  assert.equal(backend.auth.session.access_token, 'signup-jwt');
});

test('Auth profile updates preserve existing user metadata', async () => {
  const { backend, calls } = harness(async url => {
    if (url.includes('/auth/v1/token')) return json({
      ...authPayload,
      user: { ...authPayload.user, user_metadata: { full_name: 'Old', locale: 'om' } }
    });
    if (url.includes('/auth/v1/user')) return json({
      ...authPayload.user,
      user_metadata: { full_name: 'New', locale: 'om' }
    });
    throw new Error(`Unexpected URL: ${url}`);
  });
  await signIn(backend);
  await backend.updateProfile(null, { displayName: 'New' });
  const update = calls.find(call => call.options.method === 'PUT');
  assert.deepEqual(JSON.parse(update.options.body).data, { full_name: 'New', locale: 'om' });
});

test('social methods invoke owner-checked Postgres functions', async () => {
  const { backend, calls } = harness(async (url) => {
    if (url.includes('/auth/v1/token')) return json(authPayload);
    return json({ liked: true, likesCount: 1 });
  });
  await signIn(backend);
  await backend.toggleLike('book', 'book-1');
  await backend.toggleSave('book', 'book-1');
  await backend.addComment('book', 'book-1', 'Nice lesson', 'parent-1');
  await backend.recordShare('book', 'book-1');
  const rpcCalls = calls.filter(call => call.url.includes('/rest/v1/rpc/'));
  assert.deepEqual(rpcCalls.map(call => call.url.split('/').at(-1)), [
    'gtb_toggle_like', 'gtb_toggle_save', 'gtb_add_comment', 'gtb_record_share'
  ]);
  const commentBody = JSON.parse(rpcCalls[2].options.body);
  assert.equal(commentBody.p_text, 'Nice lesson');
  assert.equal(commentBody.p_parent_id, 'parent-1');
});

test('GoTrue error_code is preserved for friendly UI messages', async () => {
  const { backend } = harness(async () => json({ code: 422, error_code: 'user_already_exists', msg: 'User already registered' }, 422));
  await assert.rejects(
    backend.auth.signUp('student@example.com', 'password123'),
    error => error.code === 'user_already_exists' && error.status === 422
  );
});

test('network failures have a stable error code for the UI', async () => {
  const { backend } = harness(async () => { throw new TypeError('offline'); });
  await assert.rejects(
    backend.getDocs(backend.collection(backend.db, 'books')),
    error => error.code === 'network-request-failed'
  );
});

test('email confirmation response does not create a local authenticated session', async () => {
  const { backend, storage } = harness(async () => json({
    id: authPayload.user.id,
    email: authPayload.user.email,
    email_confirmed_at: null
  }));
  await assert.rejects(
    backend.auth.signUp('student@example.com', 'password123'),
    error => error.code === 'email-confirmation-required'
  );
  assert.equal(backend.auth.currentUser, null);
  assert.equal(storage.getItem('gtb_supabase_session_v1'), null);
});

test('expired access token is refreshed before retrying a REST request', async () => {
  const { backend, calls } = harness(async (url, options) => {
    if (url.includes('grant_type=password')) return json(authPayload);
    if (url.includes('grant_type=refresh_token')) {
      return json({ ...authPayload, access_token: 'new-user-jwt', refresh_token: 'new-refresh-token' });
    }
    if (url.includes('/rest/v1/books')) {
      const authorized = options.headers.Authorization === 'Bearer new-user-jwt';
      return authorized ? json([]) : json({ message: 'expired' }, 401);
    }
    throw new Error(`Unexpected URL: ${url}`);
  });
  await signIn(backend);
  // Make the saved access token look expired while retaining a refresh token.
  backend.auth.session.access_token = 'expired-jwt';
  await backend.getDocs(backend.collection(backend.db, 'books'));
  const bookCalls = calls.filter(call => call.url.includes('/rest/v1/books'));
  assert.equal(bookCalls.length, 2);
  assert.equal(bookCalls[0].options.headers.Authorization, 'Bearer expired-jwt');
  assert.equal(bookCalls[1].options.headers.Authorization, 'Bearer new-user-jwt');
  assert.equal(backend.auth.session.refresh_token, 'new-refresh-token');
});

test('invalid refresh token clears the stale local session', async () => {
  const { backend, storage } = harness(async url => {
    if (url.includes('grant_type=password')) return json(authPayload);
    if (url.includes('grant_type=refresh_token')) return json({ error_code: 'invalid_refresh_token', msg: 'Invalid refresh token' }, 400);
    if (url.includes('/rest/v1/books')) return json({ msg: 'expired' }, 401);
    throw new Error(`Unexpected URL: ${url}`);
  });
  await signIn(backend);
  await assert.rejects(backend.getDocs(backend.collection(backend.db, 'books')));
  assert.equal(backend.auth.currentUser, null);
  assert.equal(storage.getItem('gtb_supabase_session_v1'), null);
});

test('user reload fetches fresh email verification state', async () => {
  let verified = false;
  const { backend } = harness(async url => {
    if (url.includes('/auth/v1/token')) return json({
      ...authPayload,
      user: { ...authPayload.user, email_confirmed_at: null }
    });
    if (url.includes('/auth/v1/user')) {
      return json({ ...authPayload.user, email_confirmed_at: verified ? '2026-12-26T00:00:00Z' : null });
    }
    throw new Error(`Unexpected URL: ${url}`);
  });
  const { user } = await signIn(backend);
  assert.equal(user.emailVerified, false);
  verified = true;
  const reloaded = await user.reload();
  assert.equal(reloaded.emailVerified, true);
  assert.equal(backend.auth.currentUser.emailVerified, true);
});

test('failed snapshot listeners stop polling instead of duplicating requests', async () => {
  let requests = 0;
  let errors = 0;
  const { backend } = harness(async () => {
    requests += 1;
    throw new TypeError('offline');
  }, { pollInterval: 5 });
  backend.onSnapshot(backend.collection(backend.db, 'books'), () => {}, () => { errors += 1; });
  await new Promise(resolve => setTimeout(resolve, 35));
  assert.equal(requests, 1);
  assert.equal(errors, 1);
});

test('snapshot listeners can be unsubscribed without leaving a timer', async () => {
  const { backend } = harness(async () => json([
    { id: 'book-1', data: { title: 'Python' }, created_at: '2026-01-01' }
  ]));
  let received = 0;
  const unsubscribe = backend.onSnapshot(backend.collection(backend.db, 'books'), snapshot => {
    received = snapshot.docs.length;
  });
  await new Promise(resolve => setTimeout(resolve, 10));
  unsubscribe();
  assert.equal(received, 1);
});
