# Primary Post + Shares (replace duplicate cross-posts)

Status: IMPLEMENTED 2026-12-09 on branch feat/primary-share-model (Q1-Q8 decided; Q-A..Q-F resolved to their defaults). Awaiting manual test by Dustin, then staging rehearsal.

War-game passed on 2026-12-09 at commit 6ec4415 (plus the 0020 follow-up in the next commit; the gate was re-run green with 21 migrations). Playwright share specs green locally: cross-post-share, private-share, share-tombstone, encrypted-post-title, compose-box-stability, comment-keyboard-submit, comment-reactions-visibility.

## Context

Posting to N tribes creates N `posts` rows: a primary via `createTribePost`, then N-1 copies via
`sharePostToTribe` (`src/lib/services/post-service.ts:656-712`). Copies have their own id, slug,
counters, thread and vibes, carry `originalPostId` but are never rendered as shares, and are titled
"Shared: ...". Goal: ONE source post plus SHARE rows that reference it, with attribution, dedupe,
one canonical thread, private-to-private sharing that actually decrypts, and tombstones instead of
vanishing content.

Decisions locked (from Dustin):
- Q1 share = `posts` row, `kind='share'` + `sourcePostId`.
- Q2 private sources may be shared ONLY into other private tribes the sharer has joined; never
  private -> public. Mechanism designed in section 2.3.
- Q3 comments and reactions canonical on the source.
- Q4/Q8 wire `share-post-dialog.tsx` as a real "share to tribe" feature; retraction by sharer,
  target-tribe speakers, and the source author.
- Q5 push/email `notifyTribePost` to every share tribe, deduped per user.
- Q6 deleting a source leaves a clean tombstone on each share (reuse `isRemoved`/`removalReason`).
- Q7 hard-delete legacy garbage in backfill, gated by a Local Migration War-Game.

---

## 1. Current-state audit (unchanged from rev 1, condensed)

- `createRingPost` (`content-actions.ts:799-906`): primary in `tribeIds[0]`, copies via
  `sharePostToTribe`; only `tribeIds[0]` is privacy-checked; compose encrypts with
  `selectedTribeIds[0]`'s key only. Encrypted copies are plaintext `'🔒 Encrypted post'` rows;
  public primary + private target writes plaintext into the private tribe; no NSFW check on copies.
- `originalPostId` (text, no FK) is shared by three features: cross-post copies, `repost()` of a
  removed post, encrypted-post wall clones (`pinEncryptedPostToWall`, `pinnedToWall=true`).
- Feeds: `getPostsForTribe`, `getUnifiedFeed` (dedupe by row id only), `getMoodStreamPosts`,
  `getPostById/BySlug`, activity feed. All counts denormalized per row. No post search.
- Encryption (verified this revision):
  - Private tribe posts: `encryptWithTribeKey(content, tribeKey)` directly, `keyGrants: []`
    (`compose-box.tsx:262-299`). Title same key. Images encrypted with the same tribe key
    (`uploadFile(..., {encryptionKey})`), rendered by `src/components/ui/encrypted-image.tsx`
    which picks the key by `(ring==='tribes', tribeId)`.
  - Comments in private tribes: encrypted with the post row's tribe key
    (`src/components/content/comment-card.tsx:119-128, 265`; `tribe-detail-context.tsx:581-588`).
    Server rejects unencrypted comments on private-tribe posts (`content-actions.ts:1303-1315`).
  - Decrypt (`src/hooks/use-post-decryption.ts:97-186`): tribe key by `item.tribeId`, else fall
    back to `getPostKeyGrants` (per-recipient wrapped post key, self-grant via journal key, bond
    grants via `resolvePostKeyForGrant`).
  - `post_key_grants` (`schema.ts:481-488`): per-recipient wrapped post key; `bondId` nullable.
    Used only by inner_circle / my_people rings today.
  - `tribe_keys` / `tribe_key_grants`: one active key per private tribe, rotated on member removal
    (`tribe-key-service.ts:58-75`). Rotation does NOT re-encrypt old posts; posts carry no key
    version; client cache holds one key per `(userId, tribeId)`.
  - `/api/media/[fileId]` authorizes owner, bond partner, or "any tribe shared with the file
    OWNER" (`route.ts:46-80`). A viewer of a share who shares no tribe with the author gets 403.
- Tombstone system (verified): `removePost` sets `isRemoved`, `removalReason`,
  `canBeReposted=!preventRepost` (`moderation-service.ts:106-116`). `getPostsForTribe` returns
  removed rows; `tribe-post-card.tsx:299-324` renders a scrubbed "POST REMOVED" card with reason,
  optional Repost (author, `canBeReposted!==false`), and admin "Delete Permanently".
  `getPostById` returns null for removed posts. `deleteOwnPost` (1497-1506) HARD deletes;
  `adminDeletePost` (1513-1566) hard deletes with manual vibes/media cleanup. All FKs to posts are
  `ON DELETE CASCADE`.
- `share-post-dialog.tsx` is never mounted; keyed by tribe NAME; persona select (main profile or
  alias); calls `onConfirmShare(postId, {tribeName: persona})`. `sharePost()` action
  (`content-actions.ts:1596-1611`) has no callers.

---

## 2. Data model

### 2.1 `posts` columns (migration 0018)
```
kind              text NOT NULL DEFAULT 'post'      -- 'post' | 'share'
source_post_id    text NULL REFERENCES posts(id) ON DELETE SET NULL
share_caption     text NULL                         -- optional sharer note (plaintext only when source is public)
encryption_mode   text NULL                         -- NULL (plaintext) | 'tribe_key' (legacy direct) | 'post_dek'
deleted_at        timestamptz NULL                  -- set on author soft-delete of a source that has shares
INDEX  idx_posts_source ON posts(source_post_id) WHERE kind='share'
UNIQUE idx_posts_share_unique ON posts(source_post_id, tribe_id) WHERE kind='share' AND source_post_id IS NOT NULL
CHECK  posts_share_shape:
       (kind='post'  AND source_post_id IS NULL)
    OR (kind='share' AND tribe_id IS NOT NULL AND (source_post_id IS NOT NULL OR is_removed = true))
```
- `ON DELETE SET NULL` (not CASCADE): a hard-deleted source leaves the share row, which must
  already be tombstoned (`is_removed=true`) by the helper in 3.4; the CHECK enforces that a
  share with no source is a tombstone.
- `originalPostId` untouched (reposts, wall clones). Shares set `originalPostId=NULL`.
- Share row owns: `id`, target `tribeId`, `authorId` = sharer, `authorName/avatar` resolved per
  target tribe (`resolveDisplayIdentity` or chosen alias persona), tribe-scoped `slug` (from
  source title when plaintext; `shared-post-<short id>` when encrypted), `createdAt`, `ring='tribes'`,
  `moodTag` copied, `isRemoved/removalReason/canBeReposted=false`. `content=''`, no media, no
  ciphertext, `vibeCount=commentCount=0` (ignored).

### 2.2 New table `post_dek_grants` (migration 0018)
```
id             text PK                        -- `pdg-${postId}-${tribeId}`
post_id        text NOT NULL REFERENCES posts(id) ON DELETE CASCADE   -- always the SOURCE id
tribe_id       text NOT NULL REFERENCES tribes(id) ON DELETE CASCADE
tribe_key_id   text NOT NULL REFERENCES tribe_keys(id)                -- key version the DEK is wrapped under
wrapped_key    text NOT NULL                  -- base64 AES-GCM(tribeKey, rawDEK)
wrap_iv        text NOT NULL
granted_by     text NOT NULL REFERENCES users(id)
created_at     timestamptz DEFAULT NOW()
UNIQUE (post_id, tribe_id); INDEX (post_id)
```
Reuses the exact wrap primitive already in `post-encryption.ts` (`encryptPostForRecipients` step 4
/ `unwrapPostKey`): AES-GCM-wrap a raw 256-bit post key under another AES-GCM key. Here the
wrapping key is the tribe group key instead of a bond shared secret.

### 2.3 Private -> private sharing: per-post DEK wrapped per tribe (Q2)
Why not "independent ciphertext per share": images would need download/decrypt/re-encrypt/
re-upload per target, edits would have to fan out N ciphertexts, and canonical comments could not
be readable in both tribes. A DEK wrapped once per tribe fixes all three.

**Write path (compose, N private tribes selected, `encryption_mode='post_dek'`):**
1. Client must hold the cached tribe key for EVERY selected private tribe (`getTribeKey(userId,
   tribeId)` for each); if any is missing, block with the existing "Encryption Keys Syncing" toast
   and `triggerSync()` (today's behaviour for the first tribe, extended to all).
2. Client generates a per-post DEK (`crypto.subtle.generateKey AES-GCM 256, extractable`), encrypts
   body and title with the DEK (`reEncryptPost` already does exactly this), encrypts images with
   the DEK (`uploadFile(..., {encryptionKey: dek})`), and wraps the raw DEK under each selected
   tribe's key producing `dekGrants: [{tribeId, tribeKeyVersion, wrappedKey, wrapIv}]`.
3. Server (`createRingPost`): validates every tribe (membership, isPublic, isNsfw), creates the
   source in `tribeIds[0]` with `encryption_mode='post_dek'`, inserts one `post_dek_grants` row per
   tribe (resolving `tribeKeyId` from the active key + version the client reported; reject if it is
   not the active version), creates a share row per extra tribe (`createShare`).
4. Comments on a `post_dek` post are encrypted client-side with the DEK (not the tribe key) so
   members of A and B can both read them. Server guard stays: "private tribe post => comment must
   be encrypted". New `comments.keyScope` is not needed: a comment inherits the post's mode.

**Read path:**
- Hydration attaches `encryptionMode`, `sourceTribeId`, and (for the viewer) the list of tribes
  that both have a DEK grant for the post and that the viewer is a member of
  (`decryptVia: [{tribeId, wrappedKey, wrapIv, tribeKeyVersion}]`). Server filters grants by the
  viewer's memberships, so a non-member never receives B's wrapped DEK.
- `use-post-decryption.ts`: for `encryptionMode==='post_dek'` iterate `decryptVia`, try
  `getTribeKey(userId, tribeId)`, `unwrapPostKey(wrapped, iv, tribeKey)`, then
  `decryptWithPostKey`. Cache DEK per source id so `EncryptedImage` and `comment-card` use it
  (pass `dek` down instead of re-deriving by `tribeId`). Legacy `tribe_key` posts keep today's path.
- `/api/media/[fileId]`: extend authorization with "viewer is a member of a tribe that holds a
  `post_dek_grants` row for a post referencing this fileId" (new `media_files.post_id` nullable
  column set at post creation, or a join via `posts.image_urls @> fileId`; prefer the column).

**User in private B but not in private A:** sees the share in B's feed with "Shared from
{A's name if A.isListed or viewer is a member, else 'a private tribe'}"; decrypts via B's wrapped
DEK; can vibe and comment (canonical on the source, encrypted with the DEK, readable in A and B);
the source permalink `/t/A/...` still 403s for them, so the attribution link only renders when they
can open it. Images load via the extended media auth.

**Manual share of an existing private post (share dialog):**
- Source already `post_dek`: sharer (any member of A who holds A's key) unwraps the DEK with A's
  key, wraps it under B's key, posts `{targets:[{tribeId:B, persona, wrappedKey, wrapIv,
  tribeKeyVersion}]}`. No change to the source ciphertext, so no integrity risk.
- Source is legacy `tribe_key`: ciphertext is bound to A's key with no DEK. Upgrade = decrypt with
  A's key, generate DEK, re-encrypt body/title (+ re-encrypt and re-upload images), write DEK grant
  for A and B, set `encryption_mode='post_dek'`. This rewrites the source row's ciphertext, so it
  is **author-only** (a non-author could substitute content). Non-authors see "Only the author can
  share this older post". New private posts always use `post_dek` from now on so this becomes rare.
- Rotation: grants record `tribe_key_id`. After B rotates, members holding the DEK (anyone in A or
  B who already decrypted it, or the sharer) can re-wrap under the new key via the key-sync
  provider's existing "key admin comes online" hook; same limitation class as today's old posts.

**Rules enforced server-side in `createShare` (and mirrored in dialog filtering):**
| Source | Allowed targets |
|---|---|
| public tribe, plaintext | public tribes the sharer belongs to; private tribes the sharer belongs to only with Q-A below |
| private tribe (`post_dek` or legacy by author) | private tribes the sharer belongs to, not the source tribe, DEK grant required |
| NSFW tribe | NSFW tribes only (never NSFW -> non-NSFW) |
| journal / bond rings, wall clones, reposts, removed posts | not shareable |
| a share | resolves to its source first |

### 2.4 Migration order
- 0018: columns, `post_dek_grants`, `idx_posts_source`, CHECK. No unique index yet.
- backfill script (section 4.5 gate) merges duplicates.
- 0019: `idx_posts_share_unique`. Note: drizzle applies 0018 and 0019 in the same migrate batch, before the backfill runs. This is safe because no `kind='share'` rows exist until the backfill creates them, and the backfill merges duplicate (source, tribe) copies before converting the survivor, so the index is never violated.
- 0020: `post_dek_grants.tribe_key_id` FK becomes ON DELETE CASCADE. A DEK wrapped under a deleted tribe key is unusable, and without the cascade any teardown that deletes `tribe_keys` (tests, tribe deletion) fails on the FK.

### 2.5 Backfill `src/db/backfill-post-shares.ts` (sentinel `.backfill-post-shares-done`,
`--dry-run`, per-source transaction, summary of every class)
1. Legacy copy = `originalPostId IS NOT NULL AND pinnedToWall=false AND tribeId IS NOT NULL AND
   ring='tribes' AND (title LIKE 'Shared: %' OR title='Shared Post')`, source exists, source.tribeId
   <> copy.tribeId. Exclude `title LIKE 'Repost: %'` and journal clones.
2. Garbage (hard-delete copy + its comments/vibes/reports/moodTags, log ids): copy content is
   `'🔒 Encrypted post'` with `isEncrypted=false`; source is encrypted; target tribe is private
   while source is public; target non-NSFW while source NSFW.
3. Convertible (plaintext public source, public target): `kind='share'`, `sourcePostId`, clear
   `originalPostId/content/media/link`; move comments (`UPDATE comments SET post_id=source`), move
   vibes (`UPDATE vibes SET target_id=source` skipping users who already vibed the source), move
   mood tags (dedupe on PK), keep reports on the share (tribe context). Duplicates `(source,
   tribe)`: keep earliest, merge the rest.
4. Recount `commentCount`/`vibeCount` on each touched source (extend `reconcileVibeCounts` with
   comments).
5. Idempotent: re-running finds zero legacy copies and exits 0.

---

## 3. Feed rendering and semantics

### 3.1 Hydration (`src/lib/services/post-hydration.ts`, used by every post reader)
`hydrateShares(rows, viewerId)`: batch-load sources, source tribes, viewer memberships, DEK grants
for the viewer's tribes. A share's `TribePost` takes content/title/media/link/ciphertext/`editedAt`/
author from the source and `id/slug/tribeId/createdAt/sharedBy` from the share row; counts, vibes,
`hasVibed`, comments are loaded against the SOURCE id. Attaches `sourceTribe {id,name,slug,
isListed,isPublic, viewerIsMember}`, `sharedToTribes[]` (only tribes the viewer belongs to) and
`decryptVia[]`.

### 3.2 Tombstone rules at hydration (Q6)
A share renders the existing scrubbed tombstone card (`tribe-post-card.tsx:299-324` pattern,
`canBeReposted=false` so no Repost button) when any of:
- share `isRemoved` (set by target-tribe mod, by sharer/author retraction-as-tombstone per Q-C, or
  by the delete helper in 3.4), with its `removalReason`;
- source missing (`sourcePostId IS NULL`) -> reason already stored on the share;
- source `isRemoved` -> "The original post was removed by moderators" (not written, derived);
- source tribe no longer `isPublic` for a plaintext share, or viewer blocked by source author ->
  "This shared post is no longer available".

### 3.3 Attribution and dedupe
- Share card: "Shared from {tribe or 'a private tribe'} by {sharer} · {time}", source author as the
  author block, optional caption. Source card: "Also in B, C" chip for the viewer's tribes; source
  author additionally sees "Shared by X to B" with a retract action.
- Unified feed and activity: dedupe by `sourcePostId ?? id`, prefer the source when the viewer is a
  member of the source tribe, else the earliest share.
- Mood promotion, pin-to-wall, repost operate on the canonical source.

### 3.4 Edit / delete / retraction
- Edit source: automatic. `editPost` refreshes share slugs (+ redirects) for plaintext sources.
- **Author deletes a source that has shares** (`deleteOwnPost`): soft path. Set `isRemoved=true,
  removalReason='Deleted by the author', deletedAt=now, canBeReposted=false`, scrub `content`,
  `title`, `ciphertext*`, `image*`, `link*`, delete `post_dek_grants`, `postKeyGrants`,
  `postMoodTags`, soft-delete `mediaFiles` (reuse the loop from `adminDeletePost`), delete comments
  and vibes (so the thread is gone everywhere). Shares then hydrate as tombstones. Source with no
  shares keeps today's hard delete.
- **Admin hard delete / tribe deletion / account deletion**: call `tombstoneSharesOf(sourceId,
  reason)` first (`UPDATE posts SET is_removed=true, removal_reason=$r, can_be_reposted=false WHERE
  source_post_id=$id`), then the hard delete; FK SET NULL keeps the share tombstones.
- **Moderator removes the source**: `removePost` on the source only; shares derive the tombstone.
  **Moderator removes a share**: `removePost` on the share row (target tribe only).
- **Retraction** (`deleteShare(shareId)`): allowed for sharer, `requireTribeSpeaker(targetTribe)`,
  and source author. Default: sharer/author retraction hard-deletes the share row (it is their own
  action, nothing of value is lost); mod removal tombstones (Q-C to confirm).
- NCII: resolve URLs to the canonical source; remove source + tombstone shares with `preventRepost`.

### 3.5 Notifications (Q5)
`createShare` fires `notifyTribePost` for the target tribe; `createRingPost` collects the member
sets of all tribes, dedupes by userId (author excluded), sends one push/email per user with the
deep link of the row in a tribe they belong to (source if member, else their share). Comment and
vibe notifications continue to key on the source; comment `feed-update` nudges also go to share
tribes' members.

### 3.6 Manual share (Q4): wire `share-post-dialog.tsx`
- Entry points: post card menu ("Share to another tribe") and post-detail, for any member of the
  source tribe (not only the author). Mobile uses the same `ResponsiveDialog`.
- Rework: key by `tribe.id`; load `getMyTribesList()` and filter per the 2.3 rules table; show
  why a tribe is disabled ("private posts can only be shared to private tribes"); keep the persona
  select; show already-shared targets as checked with "Remove" for the retraction rules above.
- Client flow for `post_dek` sources: unwrap DEK with the source tribe key, wrap for each target,
  call `sharePost({postId, targets:[{tribeId, persona, dekGrant?}]})`.
- Server `sharePost` replaces the dead one: validates rules, inserts share rows + DEK grants,
  notifies, returns the shares; idempotent on `(source, tribe)`.

---

## 4. Execution

### 4.1 Files to change
Schema / migrations / backfill
- `src/db/schema.ts` (posts columns, `postDekGrants`, `mediaFiles.postId`), `drizzle/0018_*.sql`,
  `drizzle/0019_*.sql`, `src/db/backfill-post-shares.ts` (new), `src/db/seed.ts` (legacy fixtures),
  `scripts/remote_deploy.sh` (sentinel step), `scripts/war-game-post-shares.sh` (new, 4.5).
Services
- `src/lib/services/post-service.ts`: `createShare`, `deleteShare`, `resolveCanonicalPostId`,
  `tombstoneSharesOf`, route `toggleVibe`/`createComment`/`getCommentsForPost`/`promotePostToMoods`
  through canonical id; hydration in `getPostsForTribe`, `getMoodStreamPosts`; delete legacy
  `sharePostToTribe`.
- `src/lib/services/post-hydration.ts` (new).
- `src/lib/services/post-dek-service.ts` (new): insert/list DEK grants filtered by viewer tribes,
  resolve `tribeKeyId` from version, re-wrap support.
- `src/lib/actions/content-actions.ts`: `createRingPost` (validate all tribes, DEK grants, shares,
  deduped notify), `sharePost` (rewrite), `deleteShare` (new), `deleteOwnPost` (soft path),
  `adminDeletePost` (+tombstone helper), `getPostById/BySlug` (share-aware access + hydrate),
  `editPost`/`editEncryptedPost` (share slug refresh; DEK re-encrypt), `removePost` wrapper,
  `getPostKeyGrants` (unchanged), `repost` (add ownership check), `createComment` (DEK posts).
- `src/lib/services/feed-service.ts`, `notification-service.ts`, `realtime-dispatch.ts`
  (deduped fan-out), `moderation-service.ts`, `ncii-service.ts`, `tribe-service.ts`
  (deletion + privacy toggle tombstones outbound plaintext shares), `account-deletion-service.ts`.
- `src/app/api/media/[fileId]/route.ts`: DEK-grant based authorization.
- `src/lib/mappers/post-mapper.ts`, `src/lib/types.ts` (`TribePost`, `CommunicationItem`).
Client crypto
- `src/lib/crypto/post-encryption.ts`: `wrapKeyUnder(tribeKey, rawDek)` / reuse `unwrapPostKey`;
  `src/hooks/use-post-decryption.ts` (`post_dek` branch, DEK cache keyed by source id);
  `src/components/ui/encrypted-image.tsx` and `src/components/content/comment-card.tsx` +
  `src/app/(app)/tribes/[tribeId]/comment-card.tsx` (accept a DEK); `tribe-detail-context.tsx`
  and `post-detail-client.tsx` comment encryption (DEK for `post_dek` posts);
  `edit-post-dialog.tsx` (re-encrypt with DEK).
UI
- `src/components/compose/ring-selector.tsx` (privacy/NSFW badges, mixing rules, copy),
  `compose-box.tsx` (DEK flow, key check for all tribes, toast "Posted to A, shared to B").
- `src/components/dialogs/share-post-dialog.tsx` (rewire), `tribe-post-card.tsx`,
  `intercom-feed-item.tsx`, `post-detail-client.tsx` (attribution, chip, retract, tombstones,
  hide edit on shares), both mod-queue pages, `my-wall`/`profile` badge condition.
Tests
- `src/lib/__tests__/post-shares.test.ts`, `post-share-rules.test.ts` (rules table),
  `post-tombstones.test.ts`, `backfill-post-shares.test.ts`; crypto unit test for DEK wrap/unwrap
  round-trip (`src/lib/crypto/__tests__/`); Playwright `tests/cross-post-share.spec.ts`,
  `tests/private-share.spec.ts`, `tests/share-tombstone.spec.ts`.

### 4.2 Risks and mitigations
- Backfill data loss -> war-game gate (4.5), dry run, per-source tx, backup, sentinel.
- Missed hydration site -> single helper + grep-guard test over `select().from(posts)` consumers.
- Stale native bundles vibing/commenting a share id -> server canonical resolution.
- DEK grant leakage -> server returns grants only for the viewer's tribes; media auth by grant.
- Non-author rewriting ciphertext -> legacy upgrade is author-only; `post_dek` shares never touch
  the source row.
- Rotation makes DEK grants stale -> grants store `tribe_key_id`; re-wrap hook; same class as
  existing old-post behaviour, documented.
- Unique index vs legacy duplicates -> 0019 after backfill.
- CHECK constraint vs legacy rows -> 0018 CHECK is written so all existing rows (`kind='post'`,
  `source_post_id NULL`) pass before the backfill runs; verified in the war-game.
- Count drift -> reconcile step + comment reconcile.

### 4.3 Test plan
- Unit: rules table (every source/target combination), canonical resolution, tombstone derivation
  matrix, dedupe ordering, backfill classifier on fixture rows, DEK wrap/unwrap, deduped notify
  recipient set.
- Integration (local Postgres): 0018 -> backfill (dry, apply, re-run) -> 0019 against seeded
  legacy data; constraint checks.
- E2E (Playwright, port 9002): public->public compose share; private->private compose share with
  user in B only (decrypts, comments, image loads); manual share dialog incl. disabled targets;
  retraction by sharer / target speaker / source author; author delete leaves tombstones in B;
  mod remove of share vs source; unified feed shows one item with "Also in".
- Staging rehearsal of migrations + backfill after the war-game passes.

### 4.4 Small-slice order (local commits on a feature branch, no push)
1. Schema + types + mapper + 0018 (no behaviour change).
2. `createShare`/`resolveCanonicalPostId`/`tombstoneSharesOf`; `createRingPost` public-only path;
   canonical vibes/comments; `repost` auth fix; unit tests.
3. Hydration + tribe card attribution + tombstones + `deleteOwnPost` soft path. E2E.
4. Unified feed + activity dedupe, intercom attribution, deduped notifications.
5. DEK model: `post_dek_grants`, compose multi-private flow, decrypt hook, comment/image DEK,
   media auth. E2E private share.
6. Manual share dialog + `sharePost` rewrite + `deleteShare` (sharer/speaker/author).
7. Edit/moderation/NCII/tribe-deletion propagation.
8. Backfill script + seed fixtures + war-game script; 0019.
Slices 1-3 are buildable today.

### 4.5 Local Migration War-Game gate (Q7) — required before any staging/prod deploy
Script `scripts/war-game-post-shares.sh` (local only, `docker-compose.dev.yml` Postgres):
1. Fresh DB -> `drizzle-kit migrate` to 0017 -> `seed.ts --legacy-shares` fixture covering:
   plaintext public->public copy; duplicate copy to the same tribe; encrypted-source garbage copy;
   public->private plaintext copy; NSFW->non-NSFW copy; `Repost:` row; journal wall clone;
   copy whose source was deleted (orphan `originalPostId`); copy with comments and with vibes by a
   user who also vibed the source; copy already promoted to a mood the source also has.
2. Apply 0018; assert CHECK passes on all legacy rows.
3. `backfill --dry-run`: assert printed classification matches the fixture's expected classes.
4. `backfill` apply; assert: no `title LIKE 'Shared: %'` legacy rows remain, counts reconciled,
   comments/vibes moved, garbage ids gone, vibes unique index intact.
5. Re-run `backfill`: asserts "0 candidates", no writes (idempotency).
6. Apply 0019; assert unique index created.
7. Rollback drill: `pg_dump` snapshot taken before step 2 is restored and steps 2-6 repeated once
   more to prove the procedure is repeatable from backup.
8. Run vitest + the share Playwright specs against the migrated DB.
Exit non-zero on any assertion; the deploy doc gains a "war-game passed on <date> at commit <sha>"
line before `scripts/deploy.sh` is run for this change.

---

## 5. Remaining open questions for Dustin (decision-ready)

Q-A. **Public source -> private tribe share**: allow (content is already public, but canonical
     comments from private-tribe members land on a public post, so show a "comments are public"
     warning) or disallow in v1? Default: disallow in v1, add later with the warning.
Q-B. **"Listed or joined"**: I read it as targets = private tribes the sharer has joined, and the
     source tribe's NAME shown in attribution only when it is `isListed` or the viewer is a member
     (else "a private tribe"). Confirm.
Q-C. **Retraction semantics**: sharer/author retraction hard-deletes the share; target-tribe
     speaker removal tombstones it (reason shown). OK?
Q-D. **All new private-tribe posts use `post_dek` from now on** (one extra wrap + one grant row per
     post, enables any member to share later without touching the ciphertext), vs only when
     cross-posted at compose. Default: always.
Q-E. **Legacy `tribe_key` posts**: manual share is author-only (upgrade rewrites ciphertext). OK,
     or should non-authors get a "ask the author to share" nudge?
Q-F. **Author soft-delete of a source with shares** keeps a scrubbed row forever (tombstone in A as
     well as B). Should A's feed show "Deleted by the author" too, or hide it there and only
     tombstone the shares? Default: show in both (consistent with "users like knowing something
     existed").
