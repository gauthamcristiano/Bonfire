'use strict';
// Runs firestore.rules in the Firebase Emulator. Start with: npm run test:rules
const {test, before, after, beforeEach} = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {initializeTestEnvironment, assertFails, assertSucceeds} = require('@firebase/rules-unit-testing');
const fx = require('firebase/firestore');
const {doc, getDoc, setDoc, updateDoc, deleteDoc, getDocs, addDoc, collection, query, where, limit, writeBatch, arrayUnion} = fx;

const root = path.join(__dirname, '..');
let env;

/* ---------- the app's real backend (src/backend.js), one copy per signed-in person ---------- */
function loadBackend(uid, name, db) {
  const src = fs.readFileSync(path.join(root, 'src/backend.js'), 'utf8')
    .replace(/^import \{([^}]*)\} from '([^']+)';$/gm, "const {$1}=deps['$2'];");
  const user = {uid, displayName: name};
  const window = {BONFIRE_FIREBASE: {apiKey: 'test'}};
  const deps = {
    'firebase/app': {initializeApp: () => ({})},
    'firebase/auth': {
      getAuth: () => ({currentUser: user}), GoogleAuthProvider: class {},
      signInWithPopup: async () => {}, signInWithRedirect: async () => {}, signOut: async () => {},
      onAuthStateChanged: (a, cb) => { cb(user); return () => {}; },
      reauthenticateWithPopup: async () => {}, deleteUser: async () => {}
    },
    'firebase/firestore': {...fx, getFirestore: () => db}
  };
  new Function('window', 'deps', src)(window, deps);
  window.BF.onAuth(() => {});
  return window.BF;
}
async function person(uid, name) {
  const db = env.authenticatedContext(uid).firestore();
  const BF = loadBackend(uid, name, db);
  const profile = await BF.loadProfile();
  return {uid, name, db, BF, profile, id: profile.bondId};
}
const first = (subscribe) => new Promise((res) => { let off; off = subscribe((v) => { res(v); if (off) off(); }); });
const msg = (from, extra = {}) => ({from, text: 'hi', kind: 'text', at: Date.now(), ...extra});
const cid = (a, b) => [a, b].sort().join('_');
async function connect(a, b) {
  await a.BF.sendPigeon(b.id, 'hello');
  await b.BF.acceptRequest(a.uid);
}
async function seen(fn) { let out; await env.withSecurityRulesDisabled(async (c) => { out = await fn(c.firestore()); }); return out; }
const exists = (p) => seen(async (db) => (await getDoc(doc(db, p))).exists());

let A, B, C;
before(async () => {
  env = await initializeTestEnvironment({projectId: 'demo-bonfire', firestore: {rules: fs.readFileSync(path.join(root, 'firestore.rules'), 'utf8')}});
});
after(async () => { await env.cleanup(); });
beforeEach(async () => {
  await env.clearFirestore();
  A = await person('alice', 'Alice');
  B = await person('bob', 'Bob');
  C = await person('carol', 'Carol');
});

/* ================= the required attacks ================= */
test('A: a stranger cannot read a Nobody profile', async () => {
  await assertFails(getDoc(doc(B.db, 'profiles', 'alice')));
  await assertFails(getDoc(doc(B.db, 'users', 'alice')));
  await assertFails(getDocs(collection(B.db, 'profiles')));
  await assertFails(getDoc(doc(env.unauthenticatedContext().firestore(), 'profiles', 'alice')));
});

test('B: a private username does not reveal the account', async () => {
  await A.BF.setUsername('alice.a');
  await assertFails(getDoc(doc(B.db, 'usernames', 'alice.a')));
  assert.strictEqual(await B.BF.lookup('@alice.a'), null);
  await assertFails(getDocs(collection(B.db, 'usernames')));
  await assert.rejects(B.BF.sendPigeon('alice.a', ''), {code: 'notfound'});
  // Still unique.
  await assert.rejects(B.BF.setUsername('alice.a'));
});

test('C: directory and search list only people visible to everyone', async () => {
  await B.BF.setVisibility('everyone', [], []);
  const all = await getDocs(query(collection(C.db, 'directory'), limit(20)));
  assert.deepStrictEqual(all.docs.map((d) => d.id), ['bob']);
  assert.deepStrictEqual((await C.BF.search('al')).map((x) => x.uid), []);
  await assertFails(getDocs(collection(C.db, 'directory')));           // unbounded scrape
  await assertFails(getDocs(collection(C.db, 'bondIds')));
  await assertFails(getDocs(collection(C.db, 'visibleTo', 'alice', 'by')));
});

test('C2: nobody can put themselves in the directory while hidden, or fake an entry', async () => {
  const fake = {name: 'Alice', nameLower: 'alice', bondId: A.id, username: '', userLower: ''};
  await assertFails(setDoc(doc(B.db, 'directory', 'bob'), {...fake, name: 'Bob', nameLower: 'bob', bondId: B.id}));
  await B.BF.setVisibility('everyone', [], []);
  await assertFails(setDoc(doc(B.db, 'directory', 'bob'), fake));      // someone else's ID and name
  await assertFails(updateDoc(doc(B.db, 'users', 'bob'), {vis: 'nobody'})); // would leave a stale entry
});

test('D: privacy settings cannot be changed by someone else', async () => {
  await assertFails(updateDoc(doc(B.db, 'users', 'alice'), {vis: 'everyone'}));
  await assertFails(updateDoc(doc(B.db, 'profiles', 'alice'), {name: 'Hacked'}));
  await assertFails(setDoc(doc(B.db, 'directory', 'alice'), {name: 'Alice', nameLower: 'alice', bondId: A.id, username: '', userLower: ''}));
  await assertFails(setDoc(doc(B.db, 'visibleTo', 'bob', 'by', 'alice'), {name: 'Alice', bondId: A.id, username: ''}));
  await assertFails(updateDoc(doc(A.db, 'users', 'alice'), {bondId: B.id}));
});

test('E: a non-member cannot read a conversation', async () => {
  await connect(A, B);
  const id = cid('alice', 'bob');
  await A.BF.sendMessage(id, {text: 'secret'});
  await assertFails(getDoc(doc(C.db, 'chats', id)));
  await assertFails(getDocs(collection(C.db, 'chats', id, 'messages')));
  await assertFails(getDocs(query(collection(C.db, 'chats'), where('members', 'array-contains', 'alice'))));
});

test('F: nobody can send a message as someone else, or edit one', async () => {
  await connect(A, B);
  const id = cid('alice', 'bob');
  await assertFails(addDoc(collection(B.db, 'chats', id, 'messages'), msg('alice')));
  await assertFails(addDoc(collection(C.db, 'chats', id, 'messages'), msg('alice')));
  await assertFails(addDoc(collection(C.db, 'chats', id, 'messages'), msg('carol')));
  const m = await addDoc(collection(A.db, 'chats', id, 'messages'), msg('alice'));
  await assertFails(updateDoc(doc(B.db, m.path), {text: 'changed'}));
  await assertFails(deleteDoc(doc(B.db, m.path)));
  await assertFails(updateDoc(doc(B.db, 'chats', id), {last: {text: 'fake', at: Date.now(), from: 'alice'}}));
  await assertFails(updateDoc(doc(B.db, 'chats', id), {'names.alice': 'Loser'}));
  await assertFails(updateDoc(doc(B.db, 'chats', id), {opening: {from: 'alice', text: 'fake'}}));
  await assertFails(addDoc(collection(B.db, 'chats', id, 'messages'), msg('bob', {at: 1})));
  await assertFails(addDoc(collection(B.db, 'chats', id, 'messages'), msg('bob', {admin: true})));
});

test('G: only the intended person can accept an invitation', async () => {
  await A.BF.sendPigeon(C.id, 'for carol');
  await assertFails(getDoc(doc(B.db, 'inbox', 'carol', 'requests', 'alice')));
  await assertFails(deleteDoc(doc(B.db, 'inbox', 'carol', 'requests', 'alice')));
  const forged = {members: ['alice', 'carol'], names: {alice: 'Alice', carol: 'Carol'}, at: Date.now(), last: null, opening: {from: 'alice', text: 'for carol'}};
  await assertFails(setDoc(doc(B.db, 'chats', 'alice_carol'), forged));
  await assertFails(setDoc(doc(A.db, 'chats', 'alice_carol'), forged));  // the sender cannot accept it either
  await assert.rejects(B.BF.acceptRequest('alice'));
  await assertSucceeds(C.BF.acceptRequest('alice'));
});

test('H: nobody can add themselves to a conversation', async () => {
  await connect(A, B);
  const id = cid('alice', 'bob');
  await assertFails(updateDoc(doc(C.db, 'chats', id), {members: ['alice', 'bob', 'carol']}));
  await assertFails(updateDoc(doc(B.db, 'chats', id), {members: ['bob', 'carol']}));
  // An invitation from Alice must not let Carol claim the Alice-Bob chat id.
  await A.BF.sendPigeon(C.id, '');
  const b = writeBatch(C.db);
  b.set(doc(C.db, 'chats', 'alice_dave'), {members: ['alice', 'carol'], names: {alice: 'Alice', carol: 'Carol'}, at: Date.now(), last: null, opening: {from: 'alice', text: ''}});
  b.delete(doc(C.db, 'inbox', 'carol', 'requests', 'alice'));
  await assertFails(b.commit());
});

test('I: usernames cannot be taken over, hoarded or faked', async () => {
  await A.BF.setUsername('alice.a');
  await assertFails(updateDoc(doc(B.db, 'usernames', 'alice.a'), {uid: 'bob'}));
  await assertFails(deleteDoc(doc(B.db, 'usernames', 'alice.a')));
  await assertFails(setDoc(doc(B.db, 'usernames', 'alice.a'), {uid: 'bob', open: false}));
  await assertFails(setDoc(doc(B.db, 'usernames', 'spare.name'), {uid: 'bob', open: false}));
  await assertFails(updateDoc(doc(B.db, 'profiles', 'bob'), {username: 'alice.a'}));
  await assert.rejects(B.BF.setUsername('Admin'));
  await assert.rejects(B.BF.setUsername('a b'));
  for (const name of ['admin', 'ab', 'bad name']) {                      // the rules themselves, without the app
    const raw = writeBatch(B.db);
    raw.set(doc(B.db, 'usernames', name), {uid: 'bob', open: false});
    raw.update(doc(B.db, 'profiles', 'bob'), {username: name});
    await assertFails(raw.commit());
  }
  await B.BF.setUsername('bob.one');
  const extra = writeBatch(B.db);                                       // second name, keeping the first
  extra.set(doc(B.db, 'usernames', 'bob.two'), {uid: 'bob', open: false});
  extra.update(doc(B.db, 'profiles', 'bob'), {username: 'bob.two'});
  await assertFails(extra.commit());
  await assertSucceeds(B.BF.setUsername('bob.two'));                    // renaming frees the old one
  assert.strictEqual(await exists('usernames/bob.one'), false);
});

test('J: deleting an account removes its records', async () => {
  await A.BF.setUsername('alice.a');
  await A.BF.setVisibility('everyone', [], []);
  await connect(A, B);
  const id = cid('alice', 'bob');
  await A.BF.sendMessage(id, {text: 'mine'});
  await B.BF.sendMessage(id, {text: 'yours'});
  await A.BF.sendPigeon(C.id, 'pending');
  await C.BF.sendPigeon(A.id, 'pending too');
  const mine = await A.BF.createSpark({title: 'Mine', members: ['bob']});
  const theirs = await B.BF.createSpark({title: 'Theirs', members: ['alice']});
  await A.BF.addContrib(theirs, {type: 'note', text: 'from alice'});
  await A.BF.saveFeedback({name: '', rating: 5, liked: '', confusing: '', wish: '', creative: []});
  await A.BF.clearChat(id, Date.now());
  await A.BF.deleteAccount();
  for (const p of ['users/alice', 'profiles/alice', 'directory/alice', 'usernames/alice.a', 'bondIds/' + A.id,
    'inbox/carol/requests/alice', 'inbox/alice/requests/carol', 'sparks/' + mine, 'feedback/alice', 'users/alice/cleared/' + id]) {
    assert.strictEqual(await exists(p), false, p + ' should be gone');
  }
  await seen(async (db) => {
    const ms = await getDocs(collection(db, 'chats', id, 'messages'));
    assert.deepStrictEqual(ms.docs.map((d) => d.data().from), ['bob']);
    const chat = (await getDoc(doc(db, 'chats', id))).data();
    assert.strictEqual(chat.names.alice, 'Deleted user');
    assert.strictEqual(chat.opening, null);
    assert.deepStrictEqual((await getDoc(doc(db, 'sparks', theirs))).data().members, ['bob']);
    assert.strictEqual((await getDocs(collection(db, 'sparks', theirs, 'contribs'))).size, 0);
  });
});

/* ================= invitations, blocking, Sparks ================= */
test('invitations need the ID or a visible recipient, and cannot be forged', async () => {
  const invite = (extra) => ({fromName: 'Bob', fromBondId: B.id, note: '', at: Date.now(), ...extra});
  const ref = doc(B.db, 'inbox', 'alice', 'requests', 'bob');
  await assertFails(setDoc(ref, invite({})));                                    // only knows the uid
  await assertFails(setDoc(ref, invite({toBondId: C.id})));                      // wrong ID
  await assertFails(setDoc(ref, invite({toBondId: A.id, fromName: 'Carol'})));   // pretending
  await assertFails(setDoc(ref, invite({toBondId: A.id, fromBondId: C.id})));
  await assertFails(setDoc(ref, invite({toBondId: A.id, at: 1})));
  await assertFails(setDoc(doc(B.db, 'inbox', 'alice', 'requests', 'carol'), invite({toBondId: A.id})));
  await assertSucceeds(setDoc(ref, invite({toBondId: A.id})));
  await assertSucceeds(deleteDoc(ref));                                          // sender cancels
});

test('an invitation older than 30 days cannot be accepted', async () => {
  await seen((db) => setDoc(doc(db, 'inbox', 'alice', 'requests', 'bob'), {fromName: 'Bob', fromBondId: B.id, note: '', at: Date.now() - 31 * 86400000}));
  await assert.rejects(A.BF.acceptRequest('bob'));
  assert.deepStrictEqual(await first((cb) => A.BF.onInbox(cb)), []);
});

test('both people inviting each other still ends in one chat', async () => {
  await A.BF.sendPigeon(B.id, 'one');
  await B.BF.sendPigeon(A.id, 'two');
  await B.BF.acceptRequest('alice');
  await assertSucceeds(A.BF.acceptRequest('bob'));
  assert.strictEqual(await exists('inbox/alice/requests/bob'), false);
});

test('a blocked person cannot message, invite or look', async () => {
  await connect(A, B);
  const id = cid('alice', 'bob');
  await A.BF.block('bob', 'Bob');
  await assertFails(addDoc(collection(B.db, 'chats', id, 'messages'), msg('bob')));
  await assertFails(addDoc(collection(A.db, 'chats', id, 'messages'), msg('alice')));
  await assertFails(updateDoc(doc(B.db, 'chats', id), {last: {text: 'still here', at: Date.now(), from: 'bob'}}));
  await assertFails(getDoc(doc(B.db, 'profiles', 'alice')));
  await assertFails(setDoc(doc(B.db, 'inbox', 'alice', 'requests', 'bob'), {fromName: 'Bob', fromBondId: B.id, note: '', at: Date.now(), toBondId: A.id}));
  await A.BF.unblock('bob');
  await assertSucceeds(B.BF.sendMessage(id, {text: 'back'}));
});

test('Sparks take only friends', async () => {
  await connect(A, B);
  const id = await A.BF.createSpark({title: 'Trip', members: ['bob', 'carol']});
  assert.deepStrictEqual((await getDoc(doc(A.db, 'sparks', id))).data().members, ['alice', 'bob']);
  await assertFails(updateDoc(doc(A.db, 'sparks', id), {members: arrayUnion('carol')}));
  await assertFails(updateDoc(doc(C.db, 'sparks', id), {members: arrayUnion('carol')}));
  await assertFails(updateDoc(doc(B.db, 'sparks', id), {members: arrayUnion('carol')}));
  await assertFails(getDoc(doc(C.db, 'sparks', id)));
  await assertFails(addDoc(collection(C.db, 'sparks'), {owner: 'carol', ownerName: 'Carol', title: 'spam', text: '', photo: '', members: ['carol', 'alice'], at: Date.now(), closed: false}));
  await assertFails(addDoc(collection(B.db, 'sparks', id, 'contribs'), {by: 'alice', byName: 'Alice', type: 'note', text: 'x', media: '', at: Date.now()}));
});

test('a username cannot be faked or piled up', async () => {
  await B.BF.setUsername('bob.one');
  await B.BF.setVisibility('everyone', [], []);
  const rename = writeBatch(B.db);                                       // directory left showing the old name
  rename.set(doc(B.db, 'usernames', 'bob.two'), {uid: 'bob', open: true});
  rename.delete(doc(B.db, 'usernames', 'bob.one'));
  rename.update(doc(B.db, 'profiles', 'bob'), {username: 'bob.two'});
  await assertFails(rename.commit());
  await assertFails(deleteDoc(doc(B.db, 'usernames', 'bob.one')));       // released but still displayed
  await assertFails(deleteDoc(doc(B.db, 'profiles', 'bob')));            // profile reset to claim another
  await assertFails(updateDoc(doc(B.db, 'directory', 'bob'), {nameLower: 'alice'}));
});

test('nobody can erase the other person\'s words, and old forged chats give no access', async () => {
  await connect(A, B);
  const id = cid('alice', 'bob');
  await A.BF.sendMessage(id, {text: 'from alice'});
  await assertFails(updateDoc(doc(B.db, 'chats', id), {'names.bob': 'Deleted user', last: null}));
  await assertFails(updateDoc(doc(B.db, 'chats', id), {'names.bob': 'Deleted user', opening: null}));
  await seen((db) => setDoc(doc(db, 'chats', cid('alice', 'carol')), {members: ['carol', 'mallory'], names: {}, at: 1, last: null, opening: null}));
  await assertFails(getDoc(doc(C.db, 'profiles', 'alice')));
});

test('blocking also covers Sparks and Selected', async () => {
  await connect(A, B);
  const mine = await A.BF.createSpark({title: 'Mine', members: ['bob']});
  await A.BF.block('bob', 'Bob');
  assert.deepStrictEqual((await getDoc(doc(A.db, 'sparks', mine))).data().members, ['alice']);
  await assertFails(getDoc(doc(B.db, 'sparks', mine)));
  await A.BF.setVisibility('selected', ['bob'], ['bob']);
  assert.strictEqual(await exists('visibleTo/bob/by/alice'), false);
});

test('voice notes with a spaced codec label are accepted', async () => {
  await connect(A, B);
  const id = await A.BF.createSpark({title: 'Song', members: ['bob']});
  await assertSucceeds(B.BF.addContrib(id, {type: 'voice', media: 'data:audio/ogg; codecs=opus;base64,AAAA'}));
  await assert.rejects(B.BF.addContrib(id, {type: 'voice', mkey: '../secret'}));
});

/* ================= everyday use must keep working ================= */
test('profile, username, search and invitation by username', async () => {
  await A.BF.acceptTerms();
  await A.BF.setUsername('alice.a');
  await A.BF.updateProfile({name: 'Alice K', photo: 'data:image/png;base64,AAAA'});
  await A.BF.setVisibility('everyone', [], []);
  await A.BF.updateProfile({name: 'Alice L'});
  await A.BF.setUsername('alice.b');
  assert.deepStrictEqual((await B.BF.search('alice')).map((x) => x.username), ['alice.b']);
  assert.strictEqual((await B.BF.lookup('alice.b')).name, 'Alice L');
  await assertSucceeds(getDoc(doc(B.db, 'profiles', 'alice')));
  await B.BF.sendPigeon('alice.b', 'hi');
  assert.strictEqual((await first((cb) => A.BF.onInbox(cb))).length, 1);
  await A.BF.setVisibility('nobody', [], []);
  assert.strictEqual(await C.BF.lookup('alice.b'), null);
  await assertFails(getDoc(doc(C.db, 'profiles', 'alice')));
});

test('QR invitation, chat, letters, photos, delete chat, Selected people', async () => {
  await connect(A, B);
  const id = cid('alice', 'bob');
  await assertSucceeds(getDoc(doc(B.db, 'profiles', 'alice')));
  await assert.rejects(B.BF.sendPigeon(A.id, ''), {code: 'already'});
  await A.BF.sendMessage(id, {text: 'hello'});
  await B.BF.sendMessage(id, {kind: 'letter', text: 'Dear Alice'});
  await B.BF.sendMessage(id, {kind: 'photo', photo: 'data:image/jpeg;base64,AAAA'});
  assert.strictEqual((await first((cb) => A.BF.onMessages(id, cb))).length, 3);
  await assertSucceeds(A.BF.clearChat(id, Date.now()));
  await A.BF.setUsername('alice.a');
  await A.BF.setVisibility('selected', ['bob'], ['bob']);
  assert.deepStrictEqual((await B.BF.search('alice')).map((x) => x.uid), ['alice']);
  await A.BF.setVisibility('nobody', [], ['bob']);
  assert.deepStrictEqual(await B.BF.search('alice'), []);
});

test('Sparks with a friend', async () => {
  await connect(A, B);
  const id = await A.BF.createSpark({title: 'Trip', text: 'hills', members: ['bob', 'alice']});
  assert.strictEqual((await first((cb) => B.BF.onSparks(cb))).length, 1);
  await B.BF.addContrib(id, {type: 'note', text: 'yes'});
  await A.BF.addContrib(id, {type: 'photo', media: 'data:image/png;base64,AAAA'});
  await A.BF.setSparkCover(id, 'key');
  await A.BF.closeSpark(id);
  await assert.rejects(B.BF.addContrib(id, {type: 'note', text: 'late'}));
});

test('accounts made by an older version still work', async () => {
  await seen(async (db) => {
    await setDoc(doc(db, 'users', 'dan'), {name: 'Dan', nameLower: 'dan', bondId: 'BNF-DDDD-2222', vis: 'everyone', allowed: []});
    await setDoc(doc(db, 'bondIds', 'BNF-DDDD-2222'), {uid: 'dan', name: 'Dan'});
    await setDoc(doc(db, 'directory', 'dan'), {name: 'Dan', nameLower: 'dan', bondId: 'BNF-DDDD-2222'});
  });
  const D = await person('dan', 'Dan');
  await assertSucceeds(D.BF.updateProfile({name: 'Danny'}));
  await assertSucceeds(D.BF.setUsername('danny'));
  await assertSucceeds(D.BF.setVisibility('nobody', [], []));
});
