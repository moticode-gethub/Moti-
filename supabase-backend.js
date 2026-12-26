/*
 * Small, dependency-free Supabase Auth + Postgres client for the school app.
 *
 * The original single-file app used Firestore-shaped helpers.  Keeping the
 * same small surface area here lets the existing rendering and study-tool
 * code stay intact while all account and social data moves to Supabase.
 * No service-role key is accepted or stored by this module.
 */

const TABLE_NAMES = Object.freeze({
  books: 'books',
  announcements: 'announcements',
  mediaItems: 'media_items',
  media: 'media_items',
  students: 'students',
  student_phones: 'student_phones',
  bookComments: 'book_comments',
  announcementComments: 'announcement_comments',
  mediaComments: 'media_comments',
  orders: 'orders'
});

const OPERATION = '__gtb_supabase_operation__';
const DEFAULT_POLL_INTERVAL = 4000;

function browserStorage() {
  try {
    return globalThis.localStorage || null;
  } catch (_error) {
    return null;
  }
}

function makeId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  const bytes = new Uint8Array(16);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes);
  else for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function errorFrom(status, payload, fallback) {
  const body = payload && typeof payload === 'object' ? payload : {};
  const message = body.message || body.error_description || body.msg || fallback || `Supabase request failed (${status})`;
  const error = new Error(message);
  error.status = status;
  error.code = body.error_code || body.error || (typeof body.code === 'string' ? body.code : null)
    || (status === 401 ? 'unauthorized' : status === 403 ? 'permission-denied' : 'supabase-request-failed');
  error.details = body.details || body.hint || null;
  return error;
}

function normalizeUser(user, reloadUser = null) {
  if (!user?.id) return null;
  const metadata = user.user_metadata || {};
  const displayName = metadata.full_name || metadata.name || user.name || user.email?.split('@')[0] || 'Student';
  const identities = Array.isArray(user.identities) ? user.identities : [];
  return {
    ...user,
    uid: user.id,
    displayName,
    emailVerified: Boolean(user.email_confirmed_at || user.confirmed_at),
    phoneNumber: user.phone || null,
    providerData: identities.length
      ? identities.map(identity => ({ providerId: identity.provider || 'email' }))
      : [{ providerId: user.phone ? 'phone' : 'password' }],
    reload: async () => {
      if (!reloadUser) throw new Error('User refresh is not available');
      return reloadUser();
    }
  };
}

function operation(name, value) {
  return { [OPERATION]: name, value };
}

function isOperation(value, name) {
  return Boolean(value && typeof value === 'object' && value[OPERATION] === name);
}

function browserAuthRedirect(location = globalThis.location) {
  try {
    if (!location?.origin || location.origin === 'null') return '';
    return `${location.origin}${location.pathname || '/'}`;
  } catch (_error) {
    return '';
  }
}

function withRedirect(path, redirectTo) {
  if (!redirectTo) return path;
  const separator = path.includes('?') ? '&' : '?';
  return `${path}${separator}redirect_to=${encodeURIComponent(redirectTo)}`;
}

function applyChanges(current, changes) {
  const next = current && typeof current === 'object' && !Array.isArray(current) ? { ...current } : {};
  Object.entries(changes || {}).forEach(([key, value]) => {
    if (isOperation(value, 'increment')) {
      next[key] = Math.max(0, Number(next[key]) || 0) + Number(value.value || 0);
      return;
    }
    if (isOperation(value, 'arrayUnion') || isOperation(value, 'arrayRemove')) {
      const union = isOperation(value, 'arrayUnion');
      const incoming = Array.isArray(value.value) ? value.value : [value.value];
      const existing = Array.isArray(next[key]) ? next[key] : [];
      next[key] = union
        ? [...new Set([...existing, ...incoming])]
        : existing.filter(item => !incoming.includes(item));
      return;
    }
    next[key] = value;
  });
  return next;
}

function tableFor(name) {
  const table = TABLE_NAMES[name] || name;
  if (!Object.values(TABLE_NAMES).includes(table)) {
    throw new Error(`Unsupported Supabase table: ${name}`);
  }
  return table;
}

function collectionReference(_db, name) {
  const tableName = name === undefined ? _db : name;
  return { kind: 'collection', name: tableName, table: tableFor(tableName), filters: [] };
}

function documentReference(dbOrCollection, name, id) {
  if (dbOrCollection?.kind === 'collection') {
    return { kind: 'document', table: dbOrCollection.table, name: dbOrCollection.name, id: makeId() };
  }
  if (id === undefined || id === null || id === '') throw new Error('A document id is required');
  return { kind: 'document', table: tableFor(name), name, id: String(id) };
}

function whereClause(field, operator, value) {
  return { field, operator, value };
}

function queryReference(reference, ...filters) {
  return {
    ...reference,
    kind: 'query',
    filters: [...(reference.filters || []), ...filters.flat()]
  };
}

function postgresOperator(operator) {
  return ({ '==': 'eq', '=': 'eq', '!=': 'neq', '<>': 'neq', '>': 'gt', '>=': 'gte', '<': 'lt', '<=': 'lte', in: 'in' })[operator] || 'eq';
}

function rowDocument(row) {
  return {
    id: row.id,
    exists: () => true,
    data: () => ({ ...(row.data || {}) })
  };
}

function emptyDocument(id) {
  return { id, exists: () => false, data: () => undefined };
}

function snapshotFromRows(rows, previousRows = new Map()) {
  const documents = rows.map(rowDocument);
  const nextRows = new Map(rows.map(row => [row.id, row]));
  const changes = [];
  rows.forEach(row => {
    const previous = previousRows.get(row.id);
    if (!previous) changes.push({ type: 'added', doc: rowDocument(row) });
    else if (JSON.stringify(previous.data || {}) !== JSON.stringify(row.data || {})) {
      changes.push({ type: 'modified', doc: rowDocument(row) });
    }
  });
  previousRows.forEach((row, id) => {
    if (!nextRows.has(id)) changes.push({ type: 'removed', doc: rowDocument(row) });
  });
  return {
    docs: documents,
    empty: documents.length === 0,
    metadata: { fromCache: false },
    docChanges: () => changes
  };
}

/**
 * Create an isolated client.  `fetch`, `storage`, and `pollInterval` can be
 * injected by tests; normal browser use only needs url and publishableKey.
 */
export function createBackend(options = {}) {
  const baseUrl = String(options.url || '').replace(/\/+$/, '');
  const publishableKey = String(options.publishableKey || '');
  if (!baseUrl || !publishableKey) throw new Error('Supabase url and publishableKey are required');

  const storage = options.storage === undefined ? browserStorage() : options.storage;
  const storageKey = options.storageKey || 'gtb_supabase_session_v1';
  const fetchImpl = options.fetch || (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
  const pollInterval = options.pollInterval === undefined ? DEFAULT_POLL_INTERVAL : Number(options.pollInterval);
  const authLocation = options.location || globalThis.location;
  const authHistory = options.history || globalThis.history;
  const configuredRedirectTo = options.redirectTo || browserAuthRedirect(authLocation);
  const authListeners = new Set();
  let session = readSession();
  let currentUser = normalizeUser(session?.user, apiGetCurrentUser);
  let refreshPromise = null;
  let recoveryMode = false;
  let authUrlReady = Promise.resolve();

  function readSession() {
    if (!storage) return null;
    try {
      const value = JSON.parse(storage.getItem(storageKey) || 'null');
      return value && typeof value === 'object' ? value : null;
    } catch (_error) {
      return null;
    }
  }

  function writeSession(value) {
    session = value;
    currentUser = normalizeUser(value?.user, apiGetCurrentUser);
    if (!storage) return;
    try {
      if (value) storage.setItem(storageKey, JSON.stringify(value));
      else storage.removeItem(storageKey);
    } catch (_error) {
      // The in-memory session still works when storage is blocked.
    }
  }

  function notify() {
    authListeners.forEach(listener => {
      try {
        Promise.resolve(listener(currentUser)).catch(error => console.warn('Auth listener failed:', error));
      } catch (error) {
        console.warn('Auth listener failed:', error);
      }
    });
  }

  function saveAuthPayload(payload) {
    if (!payload || typeof payload !== 'object') return;
    const user = payload.user || (payload.id ? payload : session?.user);
    if (payload.access_token) {
      writeSession({
        access_token: payload.access_token,
        refresh_token: payload.refresh_token || session?.refresh_token || null,
        expires_at: payload.expires_at || (payload.expires_in ? Math.floor(Date.now() / 1000) + Number(payload.expires_in) : session?.expires_at),
        token_type: payload.token_type || 'bearer',
        user: normalizeUser(user, apiGetCurrentUser) || user
      });
    } else if (user) {
      writeSession({ ...(session || {}), user: normalizeUser(user, apiGetCurrentUser) || user });
    }
    notify();
  }

  function clearSession() {
    writeSession(null);
    notify();
  }

  async function rawRequest(path, { method = 'GET', body, auth = true, headers = {} } = {}) {
    if (!fetchImpl) throw new Error('Fetch is not available in this environment');
    const requestHeaders = {
      apikey: publishableKey,
      Accept: 'application/json',
      ...headers
    };
    // New sb_publishable keys are opaque, not JWTs.  Send them only in the
    // apikey header; sending one as a Bearer token can be rejected as an
    // invalid JWT.  A signed-in user's own JWT belongs in Authorization.
    if (auth && session?.access_token) requestHeaders.Authorization = `Bearer ${session.access_token}`;
    else if (!publishableKey.startsWith('sb_')) requestHeaders.Authorization = `Bearer ${publishableKey}`;
    if (body !== undefined) requestHeaders['Content-Type'] = 'application/json';
    let response;
    try {
      response = await fetchImpl(`${baseUrl}${path}`, {
        method,
        headers: requestHeaders,
        body: body === undefined ? undefined : JSON.stringify(body)
      });
    } catch (error) {
      const networkError = new Error('Network request failed. Check your internet connection.');
      networkError.code = 'network-request-failed';
      networkError.cause = error;
      throw networkError;
    }
    return response;
  }

  async function parseResponse(response) {
    const text = await response.text();
    let payload = null;
    if (text) {
      try { payload = JSON.parse(text); } catch (_error) { payload = text; }
    }
    if (!response.ok) throw errorFrom(response.status, payload, 'Supabase request failed');
    return payload;
  }

  async function request(path, options = {}, canRefresh = true) {
    const response = await rawRequest(path, options);
    if (response.status === 401 && canRefresh && options.auth !== false && session?.refresh_token && !path.startsWith('/auth/v1/token')) {
      try {
        await refreshSession();
        if (session?.access_token) return request(path, options, false);
      } catch (refreshError) {
        // A rejected refresh token means the saved session is no longer
        // usable.  Keep the session after a transient network failure so the
        // next retry can succeed.
        if (refreshError.status === 400 || refreshError.status === 401) clearSession();
        // The original response below provides a useful error to the UI.
      }
    }
    return parseResponse(response);
  }

  async function refreshSession() {
    if (refreshPromise) return refreshPromise;
    if (!session?.refresh_token) throw new Error('No refresh token is available');
    refreshPromise = (async () => {
      const payload = await request('/auth/v1/token?grant_type=refresh_token', {
        method: 'POST',
        auth: false,
        body: { refresh_token: session.refresh_token }
      }, false);
      saveAuthPayload(payload);
      return payload;
    })();
    try {
      return await refreshPromise;
    } finally {
      refreshPromise = null;
    }
  }

  async function signUp(email, password, metadata = {}) {
    const payload = await request(withRedirect('/auth/v1/signup', configuredRedirectTo), {
      method: 'POST',
      auth: false,
      body: { email, password, data: metadata }
    });
    const authPayload = payload?.session ? { ...payload.session, user: payload.user || payload.session.user } : payload;
    if (authPayload?.access_token) {
      saveAuthPayload(authPayload);
      if (!currentUser) throw new Error('The authentication response did not contain a user');
      return { user: currentUser, session };
    }
    // A user object without a session means that GoTrue is waiting for email
    // confirmation.  Never turn that response into a local authenticated user.
    if (payload?.user || payload?.id) {
      const error = new Error('Please confirm your email address, then sign in.');
      error.code = 'email-confirmation-required';
      throw error;
    }
    throw new Error('The signup response did not contain a user or session');
  }

  async function signIn(email, password) {
    const payload = await request(`/auth/v1/token?grant_type=password`, {
      method: 'POST',
      auth: false,
      body: { email, password }
    });
    const authPayload = payload?.session ? { ...payload.session, user: payload.user || payload.session.user } : payload;
    if (!authPayload?.access_token) {
      const error = new Error('The authentication response did not contain a session');
      error.code = 'invalid-auth-response';
      throw error;
    }
    saveAuthPayload(authPayload);
    if (!currentUser) throw new Error('The authentication response did not contain a user');
    return { user: currentUser, session };
  }

  async function signOut() {
    try {
      if (session?.access_token) {
        await request('/auth/v1/logout', { method: 'POST', body: {} }, false);
      }
    } catch (error) {
      console.warn('Supabase logout request failed; clearing the local session:', error.message);
    } finally {
      recoveryMode = false;
      clearSession();
    }
  }

  async function apiGetCurrentUser() {
    const payload = await request('/auth/v1/user');
    if (payload?.id) {
      writeSession({ ...(session || {}), user: normalizeUser(payload, apiGetCurrentUser) });
      currentUser = normalizeUser(payload, apiGetCurrentUser);
      notify();
    }
    return currentUser;
  }

  function cleanAuthUrl() {
    try {
      if (!authLocation?.hash || !authHistory?.replaceState) return;
      authHistory.replaceState(null, '', `${authLocation.pathname || '/'}${authLocation.search || ''}`);
    } catch (_error) {
      // Some embedded browsers restrict history updates. The in-memory session
      // is still safe; only the URL cleanup is skipped.
    }
  }

  async function initializeAuthFromUrl() {
    let params;
    try {
      params = new URLSearchParams(authLocation?.hash?.replace(/^#/, '') || '');
    } catch (_error) {
      return;
    }
    const type = params.get('type');
    const isAuthCallback = ['recovery', 'signup', 'magiclink', 'email', 'invite'].includes(type);
    if (isAuthCallback) recoveryMode = type === 'recovery';
    const accessToken = params.get('access_token');
    if (isAuthCallback && accessToken) {
      const expiresIn = Number(params.get('expires_in')) || 3600;
      writeSession({
        access_token: accessToken,
        refresh_token: params.get('refresh_token') || null,
        expires_at: Math.floor(Date.now() / 1000) + expiresIn,
        token_type: params.get('token_type') || 'bearer',
        user: null
      });
      // Remove credentials from the address bar before making the user request.
      cleanAuthUrl();
      try {
        const user = await apiGetCurrentUser();
        if (!user) clearSession();
      } catch (error) {
        clearSession();
        console.warn('Could not restore the password-recovery session:', error.message);
      }
      return;
    }
    if (params.get('error') || (isAuthCallback && !accessToken)) cleanAuthUrl();
  }

  async function resetPassword(email, options = {}) {
    const redirectTo = typeof options === 'string' ? options : options?.redirectTo || options?.url || configuredRedirectTo;
    return request(withRedirect('/auth/v1/recover', redirectTo), {
      method: 'POST',
      auth: false,
      body: { email }
    });
  }

  async function resendVerification(email, options = {}) {
    const redirectTo = typeof options === 'string' ? options : options?.redirectTo || options?.url || configuredRedirectTo;
    return request(withRedirect('/auth/v1/resend', redirectTo), {
      method: 'POST',
      auth: false,
      body: { type: 'signup', email }
    });
  }

  function emailAuthArguments(args) {
    if (typeof args[0] === 'string') {
      return { email: args[0], options: args[1] };
    }
    if (typeof args[1] === 'string') {
      return { email: args[1], options: args[2] };
    }
    return { email: args[0]?.email, options: args[1] };
  }

  async function updatePassword(nextPassword) {
    const payload = await request('/auth/v1/user', { method: 'PUT', body: { password: nextPassword } });
    if (payload?.id) {
      saveAuthPayload({ ...payload, access_token: session?.access_token, refresh_token: session?.refresh_token });
      recoveryMode = false;
    }
    return payload;
  }

  async function updateProfile(_user, { displayName }) {
    const payload = await request('/auth/v1/user', {
      method: 'PUT',
      body: { data: { ...(session?.user?.user_metadata || {}), full_name: displayName } }
    });
    if (payload?.id) saveAuthPayload({ ...payload, access_token: session?.access_token, refresh_token: session?.refresh_token });
    return { user: currentUser };
  }

  async function reauthenticateWithCredential(user, credential) {
    if (!user?.email || !credential?.password) throw new Error('Email and current password are required');
    const result = await signIn(user.email, credential.password);
    return { user: result.user };
  }

  function onAuthStateChanged(_auth, callback) {
    if (typeof callback !== 'function') return () => {};
    authListeners.add(callback);
    queueMicrotask(() => {
      try { Promise.resolve(callback(currentUser)).catch(error => console.warn('Auth observer failed:', error)); }
      catch (error) { console.warn('Auth observer failed:', error); }
    });
    return () => authListeners.delete(callback);
  }

  const auth = {
    get currentUser() { return currentUser; },
    get session() { return session; },
    get recoveryMode() { return recoveryMode; },
    get ready() { return authUrlReady; },
    signUp,
    signIn,
    signOut,
    resetPassword,
    resendVerification,
    updatePassword,
    refresh: refreshSession,
    getUser: apiGetCurrentUser
  };

  const db = { kind: 'supabase-postgres', backend: null };

  async function fetchRows(reference) {
    const params = new URLSearchParams();
    params.set('select', 'id,data,created_at');
    if (reference.id !== undefined) {
      params.set('id', `eq.${reference.id}`);
      params.set('limit', '1');
    }
    (reference.filters || []).forEach(filter => {
      const field = filter.field === 'id' ? 'id' : `data->>${filter.field}`;
      let value = filter.value;
      if (postgresOperator(filter.operator) === 'in') value = `(${String(value).split(',').map(item => `"${item}"`).join(',')})`;
      else value = String(value);
      params.append(field, `${postgresOperator(filter.operator)}.${value}`);
    });
    params.set('order', 'created_at.desc');
    const rows = await request(`/rest/v1/${reference.table}?${params.toString()}`);
    return Array.isArray(rows) ? rows : [];
  }

  async function getDoc(reference) {
    const rows = await fetchRows(reference);
    return rows.length ? rowDocument(rows[0]) : emptyDocument(reference.id);
  }

  async function getDocs(reference) {
    return snapshotFromRows(await fetchRows(reference));
  }

  async function insertRow(reference, data) {
    const row = { id: reference.id || makeId(), data: data || {} };
    // Never use merge-duplicates for a blind insert: an existing row must not
    // be overwritten because a client reused an id.
    await request(`/rest/v1/${reference.table}`, {
      method: 'POST',
      body: row,
      headers: { Prefer: 'return=representation' }
    });
    return { ...reference, id: row.id };
  }

  async function saveStudentProfile(profile) {
    return rpc('gtb_save_profile', { p_profile: profile || {} });
  }

  async function clearSaved() {
    return rpc('gtb_clear_saved', {});
  }

  async function recordOrder(bookId, buyerName, buyerPhone, txId) {
    const order = bookId && typeof bookId === 'object'
      ? bookId
      : { bookId, buyerName, buyerPhone, txId };
    return rpc('gtb_record_order', {
      p_book_id: order.bookId,
      p_buyer_name: order.buyerName,
      p_buyer_phone: order.buyerPhone,
      p_tx_id: order.txId || 'FREE-ACCESS'
    });
  }

  async function setDoc(reference, data, options = {}) {
    // Sensitive JSONB documents are changed only by owner-checked RPCs.
    if (reference.table === 'students') return saveStudentProfile(data);
    if (reference.table === 'student_phones') {
      if (data && typeof data.phone === 'string') return saveStudentProfile({ phone: data.phone });
      throw new Error('Phone mappings must be saved through saveStudentProfile');
    }
    if (reference.table === 'orders') {
      throw new Error('Orders must be recorded through recordOrder');
    }
    const merge = options.merge === true;
    let existing = {};
    let exists = false;
    if (merge) {
      const snapshot = await getDoc(reference);
      exists = snapshot.exists();
      if (exists) existing = snapshot.data();
    }
    const nextData = merge ? applyChanges(existing, data) : (data || {});
    if (!exists && !merge) return insertRow(reference, nextData);
    const row = { id: reference.id, data: nextData };
    if (exists) {
      await request(`/rest/v1/${reference.table}?id=eq.${encodeURIComponent(reference.id)}`, {
        method: 'PATCH',
        body: row,
        headers: { Prefer: 'return=representation' }
      });
    } else {
      await insertRow(reference, nextData);
    }
    return reference;
  }

  async function updateDoc(reference, changes) {
    if (reference.table === 'students') return saveStudentProfile(changes);
    if (reference.table === 'student_phones' || reference.table === 'orders') {
      throw new Error('Use the owner-checked profile or order RPC for this table');
    }
    const snapshot = await getDoc(reference);
    if (!snapshot.exists()) throw new Error(`Document ${reference.id} does not exist`);
    const row = { id: reference.id, data: applyChanges(snapshot.data(), changes) };
    await request(`/rest/v1/${reference.table}?id=eq.${encodeURIComponent(reference.id)}`, {
      method: 'PATCH',
      body: row,
      headers: { Prefer: 'return=representation' }
    });
    return reference;
  }

  async function addDoc(reference, data) {
    if (reference.table === 'orders') return recordOrder(data);
    if (reference.table === 'students' || reference.table === 'student_phones') {
      throw new Error('Use saveStudentProfile for profile and phone writes');
    }
    return insertRow(reference, data);
  }

  function writeBatch() {
    const operations = [];
    const batch = {
      set(reference, data, options) { operations.push({ type: 'set', reference, data, options }); return batch; },
      update(reference, data) { operations.push({ type: 'update', reference, data }); return batch; },
      delete(reference) { operations.push({ type: 'delete', reference }); return batch; },
      async commit() {
        if (!operations.length) return [];
        const profileWrites = operations.filter(item => item.type === 'set' && item.reference.table === 'students');
        const supported = profileWrites.length === 1 && operations.every(item =>
          item === profileWrites[0] ||
          (item.type === 'set' && item.reference.table === 'student_phones') ||
          (item.type === 'delete' && item.reference.table === 'student_phones')
        );
        if (!supported) {
          throw new Error('Unsupported batch: use an owner-checked RPC for atomic writes');
        }
        // The profile RPC also reconciles phone mappings in the same database
        // transaction, so the queued phone operations must not run separately.
        return [await saveStudentProfile(profileWrites[0].data)];
      }
    };
    return batch;
  }

  function onSnapshot(reference, callback, onError = () => {}) {
    let stopped = false;
    let running = false;
    let timer = null;
    let previousRows = new Map();
    const run = async () => {
      if (stopped || running) return;
      running = true;
      try {
        const rows = await fetchRows(reference);
        if (stopped) return;
        const snapshot = snapshotFromRows(rows, previousRows);
        previousRows = new Map(rows.map(row => [row.id, row]));
        callback(snapshot);
      } catch (error) {
        if (!stopped) {
          stopped = true;
          if (timer) clearInterval(timer);
          onError(error);
        }
      } finally {
        running = false;
      }
    };
    run();
    if (pollInterval > 0) timer = setInterval(run, pollInterval);
    return () => {
      stopped = true;
      if (timer) clearInterval(timer);
    };
  }

  async function rpc(name, params = {}) {
    return request(`/rest/v1/rpc/${name}`, { method: 'POST', body: params });
  }

  const backend = {
    ready: true,
    auth,
    db,
    collection: collectionReference,
    doc: documentReference,
    query: queryReference,
    where: whereClause,
    getDoc,
    getDocs,
    setDoc,
    updateDoc,
    addDoc,
    writeBatch,
    onSnapshot,
    saveStudentProfile,
    clearSaved,
    recordOrder,
    increment: value => operation('increment', value),
    arrayUnion: value => operation('arrayUnion', value),
    arrayRemove: value => operation('arrayRemove', value),
    createUserWithEmailAndPassword: async (_auth, email, password, metadata = {}) => signUp(email, password, metadata),
    signInWithEmailAndPassword: async (_auth, email, password) => signIn(email, password),
    sendEmailVerification: async (...args) => {
      const { email, options } = emailAuthArguments(args);
      return resendVerification(email, options);
    },
    sendPasswordResetEmail: async (...args) => {
      const { email, options } = emailAuthArguments(args);
      return resetPassword(email, options);
    },
    updateProfile,
    updatePassword: async (_user, password) => updatePassword(password),
    reauthenticateWithCredential,
    signOut: async () => signOut(),
    onAuthStateChanged,
    EmailAuthProvider: { credential: (email, password) => ({ email, password }) },
    rpc,
    toggleLike: (type, id) => rpc('gtb_toggle_like', { p_type: type, p_id: id }),
    toggleSave: (type, id) => rpc('gtb_toggle_save', { p_type: type, p_id: id }),
    addComment: (type, itemId, text, parentId = '') => rpc('gtb_add_comment', {
      p_type: type, p_item_id: itemId, p_text: text, p_parent_id: parentId || null
    }),
    deleteComment: (type, commentId) => rpc('gtb_delete_comment', { p_type: type, p_comment_id: commentId }),
    toggleCommentLike: (type, commentId) => rpc('gtb_toggle_comment_like', { p_type: type, p_comment_id: commentId }),
    recordShare: (type, id) => rpc('gtb_record_share', { p_type: type, p_id: id })
  };
  db.backend = backend;
  authUrlReady = initializeAuthFromUrl().catch(error => {
    console.warn('Could not initialize Auth from the URL:', error.message);
  });
  return backend;
}
