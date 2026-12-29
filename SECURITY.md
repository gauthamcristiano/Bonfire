# Bonfire privacy and security audit (28 December 2026)

Audited commit: `1cc3b07` of `main`.

## Status

**The fixes are written but NOT yet verified.** The Firebase Emulator could not be downloaded in the
environment used for this work, so `firestore.rules` and the 24 tests have never been executed.
They run automatically on GitHub (Actions) as soon as these files are pushed. Do not publish the new
rules until that run is green.

## Findings and fixes

All fixes are in `firestore.rules` unless another file is named.

| # | Severity | Vulnerability | How it could be exploited | Fix |
|---|---|---|---|---|
| 1 | Critical | Any signed-in person could read any profile | Read `profiles/{uid}` of a "Nobody" user: name, photo, Bonfire ID | Only yourself, friends, people you invited, or people your visibility allows |
| 2 | Critical | Private usernames resolved to an account | `get usernames/alice` returned the UID, then the profile | Resolves only for people visible to everyone |
| 3 | High | Directory entries were not checked | Publish a fake name, or someone else's Bonfire ID, so their searchers reach you; stay listed while "Nobody" | Entry must match your own profile and exists only while visibility is Everyone; queries capped at 20 |
| 4 | High | Chat ID was not tied to its members | With an invitation from a second account, create a chat under two other people's ID | ID must be the two member UIDs; friendship also checks the member list, so old bad chats give no access |
| 5 | High | Any member could rewrite the chat record | Fake the other person's last message or opening note | You can change only your name and your own message preview |
| 6 | High | Invitations were not checked | Invite anyone whose UID you know, under any name | Recipient must be visible to you, or you must hold their Bonfire ID; sender name must be real (`src/backend.js`) |
| 7 | High | Sparks could include anyone | Push titles and pictures to a stranger's screen | Friends only, added one at a time and checked (`src/backend.js`) |
| 8 | Medium | Unlimited usernames | Squat many names | One per account, released on rename |
| 9 | Medium | Sender name, time and extra fields were trusted | Back-dated or decorated messages and Spark items | Field lists, sizes, types, and time within one day of the server |
| 10 | Medium | Blocking was incomplete | Blocked people stayed in your Sparks and could be re-published your details | Block now covers profile, chat, invitations, Sparks, Selected list (`src/backend.js`) |
| 11 | Medium | Invitations never expired | An old invitation could be accepted years later | 30 days (rules and `src/backend.js`) |
| 12 | Medium | Account deletion left you in other people's Sparks, and erased the other person's chat text | Orphaned UID; lost data | Leaves Sparks; erases only your own words (`src/backend.js`) |
| 13 | Low | Bonfire IDs used `Math.random` | Weaker than it should be | New IDs use the secure random generator; existing IDs unchanged |
| 14 | Low | Reports and feedback accepted any fields | Fill the database with junk | Field lists and size limits |
| 15 | Low (bug) | Firefox voice notes were refused | Feature broken when media storage is off | Pattern accepts `codecs=` with a space (rules and `index.html`) |

Your three earlier findings (directory, profiles, usernames) were confirmed: 1, 2 and 3.

## Privacy model now

| | Everyone | Selected | Nobody |
|---|---|---|---|
| In the directory | yes | no | no |
| Username resolves | yes | no | no |
| Profile readable | signed-in people you haven't blocked | chosen friends, friends | friends |
| Can be invited | by anyone signed in | chosen, or holder of your ID | holder of your ID or QR |

Friends (accepted invitations) keep seeing your name and photo under every setting, unless you block them.

## Changes

- Modified: `firestore.rules`, `src/backend.js`, `backend.bundle.js` (rebuilt), `index.html` (one line), `sw.js` (v15), `package.json`
- New: `firebase.json`, `tests/security.test.js`, `.github/workflows/security-tests.yml`, this file
- New backend functions (Cloud Functions): none. Rules are enough, and Functions need the paid Blaze plan.
- No redesign, no removed features, no data migration, no data deleted.

## Tests

| Test | Result |
|---|---|
| App rebuild (`npm run build`), bundle loads with all methods | passed |
| Screens with a stand-in backend: chat, send, block, photo, delete chat, demo mode | passed, no page errors |
| Emulator: attacks A to J from the brief | **written, not yet run** |
| Emulator: invitations, blocking, Sparks, usernames, everyday use, old accounts | **written, not yet run** |

The emulator tests drive the real `src/backend.js`. They replace Google sign-in with a test identity,
so sign-in itself still needs one manual check. A second, independent reading of the rules found further
holes (parts of rows 3, 4, 5, 8, 10, 12 and 15); they were fixed afterwards and have not been re-reviewed.

## Messages are not end-to-end encrypted

Messages, photos and Sparks are stored readable in Firestore. They are encrypted in transit and at rest
by Google, and the rules limit who can read them, but you (as project owner), Google, or anyone who takes
over your Firebase account can read them.

End-to-end encryption is feasible with the browser's Web Crypto (a key pair per person, a key per chat).
It is a separate project: keys must survive a lost or second phone or history is lost, search, reports
and Sparks need rethinking, and a web app still trusts whoever serves the code. It should apply only to
new messages, so old chats keep working. Until then, do not describe Bonfire as end-to-end encrypted.

## Remaining risks

- Anyone who ever had your Bonfire ID can still invite you; the ID cannot be changed. Blocking stops them.
- No rate limits: invitation spam, checking whether a username is taken, and paging through the public directory are possible.
- People you blocked still see your directory entry if you are visible to Everyone.
- There is no "remove friend", only block.
- A blocked person still sees Sparks that neither of you can remove them from (ones started by someone else).
- After deletion, the other person's messages, chat records, block lists and reports held by others remain.
- A device clock more than a day wrong cannot send messages.
- The media storage worker is not in the repository, so it was **not audited**. Do not turn it on before it is.
- `legal.html` and `delete-account.html` still contain `REPLACE:` placeholders.
- `npm audit` reports issues in parts of the Firebase package the app does not ship (for example storage). Upgrading Firebase is a sensible separate step.
- Consider turning on Firebase App Check (free) and protecting your Google account with two-step verification.

## Deploying

1. On GitHub, upload the files to a **new branch** named `security` (the live site stays on `main`).
2. Add `.github/workflows/security-tests.yml` to that branch. Open the **Actions** tab and wait for the run.
3. Only if it is green, do these two together:
   - Firebase console, Firestore Database, Rules: paste `firestore.rules`, Publish.
   - GitHub: open a pull request from `security` into `main` and merge it.
4. Reload the app on your phone twice. With two Google accounts check: sign in, invite by QR, accept,
   message, photo, start a Spark, set Nobody and confirm the other account cannot find you, block, unblock.
5. If something breaks, restore the previous rules from the history in the Rules tab and revert the merge.
