/**
 * Legacy cross-post fixtures for the Local Migration War-Game
 * (docs/plans/primary-share-model.md §4.5). Raw SQL only, so it runs against a
 * database at migration 0017 (before posts.kind exists).
 *
 *   DATABASE_URL=... npx tsx src/db/seed-legacy-shares.ts
 *
 * Creates users, tribes, memberships, sources and one copy per legacy edge
 * case. Exports EXPECTED so the war-game can assert the classification.
 */
import * as dotenv from 'dotenv';
dotenv.config({ path: '.env.local' });
import { Pool } from 'pg';

const OLD = new Date('2026-01-01T00:00:00Z');
const t = (ms: number) => new Date(OLD.getTime() + ms);

export const WG = {
  users: { alice: 'wg-alice', bob: 'wg-bob', carol: 'wg-carol' },
  tribes: { pubA: 'wg-pub-a', pubB: 'wg-pub-b', privC: 'wg-priv-c', privD: 'wg-priv-d', nsfwE: 'wg-nsfw-e' },
};

/** What the backfill must do with each copy id. */
export const EXPECTED: Record<string, 'convert' | 'merge' | 'garbage' | 'orphan' | 'skip' | 'untouched'> = {
  'wg-copy-plain':        'convert',   // plaintext public → public
  'wg-copy-plain-dup':    'merge',     // second copy to the same tribe (later): merged into wg-copy-plain
  'wg-copy-enc':          'garbage',   // placeholder copy of an encrypted source
  'wg-copy-pub-to-priv':  'garbage',   // public plaintext copied into a private tribe
  'wg-copy-nsfw':         'garbage',   // NSFW source copied into a non-NSFW tribe
  'wg-copy-orphan':       'orphan',    // source deleted
  'wg-copy-with-thread':  'convert',   // carries comments + vibes (one viber also vibed the source) + mood tag
  'wg-repost':            'untouched', // "Repost: ..." row in the same tribe
  'wg-wall-clone':        'untouched', // journal/wall clone (pinned_to_wall)
};

export async function seedLegacyShares(pool: Pool) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    // Clean previous run
    await c.query(`DELETE FROM vibes WHERE target_id LIKE 'wg-%' OR user_id LIKE 'wg-%'`);
    await c.query(`DELETE FROM comments WHERE post_id LIKE 'wg-%'`);
    await c.query(`DELETE FROM post_mood_tags WHERE post_id LIKE 'wg-%'`);
    await c.query(`DELETE FROM reports WHERE post_id LIKE 'wg-%'`);
    await c.query(`DELETE FROM posts WHERE id LIKE 'wg-%'`);
    await c.query(`DELETE FROM tribe_members WHERE tribe_id LIKE 'wg-%'`);
    await c.query(`DELETE FROM tribe_mood_tags WHERE tribe_id LIKE 'wg-%'`);
    await c.query(`DELETE FROM tribes WHERE id LIKE 'wg-%'`);
    await c.query(`DELETE FROM users WHERE id LIKE 'wg-%'`);

    for (const [k, id] of Object.entries(WG.users)) {
      await c.query(
        `INSERT INTO users (id, name, email, role, slug) VALUES ($1,$2,$3,'Human_Free',$4)`,
        [id, `WG ${k}`, `${id}@example.test`, id],
      );
    }
    const tribes: Array<[string, string, boolean, boolean]> = [
      [WG.tribes.pubA, 'WG Public A', true, false],
      [WG.tribes.pubB, 'WG Public B', true, false],
      [WG.tribes.privC, 'WG Private C', false, false],
      [WG.tribes.privD, 'WG Private D', false, false],
      [WG.tribes.nsfwE, 'WG Adult E', true, true],
    ];
    for (const [id, name, isPublic, isNsfw] of tribes) {
      await c.query(
        `INSERT INTO tribes (id, name, slug, description, is_public, is_nsfw, join_mechanism, created_by, created_at)
         VALUES ($1,$2,$1,'war-game fixture',$3,$4,'instant',$5,$6)`,
        [id, name, isPublic, isNsfw, WG.users.alice, OLD],
      );
      await c.query(`INSERT INTO tribe_mood_tags (tribe_id, mood_slug) VALUES ($1,'learn')`, [id]);
      for (const u of Object.values(WG.users)) {
        await c.query(
          `INSERT INTO tribe_members (id, tribe_id, user_id, role, joined_at) VALUES ($1,$2,$3,$4,$5)`,
          [`tm-${u}-${id}`, id, u, u === WG.users.alice ? 'founder' : 'member', OLD],
        );
      }
    }

    const post = async (p: {
      id: string; tribe: string; author?: string; title?: string | null; content?: string;
      original?: string | null; encrypted?: boolean; pinned?: boolean; at?: Date; ring?: string | null;
    }) => {
      await c.query(
        `INSERT INTO posts (id, tribe_id, author_id, author_name, author_avatar_fallback, title, slug, content,
                            is_encrypted, ciphertext, encryption_iv, original_post_id, pinned_to_wall, ring,
                            vibe_count, comment_count, is_removed, can_be_reposted, created_at)
         VALUES ($1,$2,$3,$4,'WG',$5,$6,$7,$8,$9,$10,$11,$12,$13,0,0,false,true,$14)`,
        [
          p.id, p.tribe, p.author ?? WG.users.alice, 'WG alice', p.title ?? null,
          p.title ? p.title.toLowerCase().replace(/[^a-z0-9]+/g, '-') + '-' + p.id : null,
          p.content ?? `Body of ${p.id}`,
          p.encrypted ?? false,
          p.encrypted ? Buffer.from('ciphertext') : null,
          p.encrypted ? 'aXY=' : null,
          p.original ?? null, p.pinned ?? false, p.ring === undefined ? 'tribes' : p.ring,
          p.at ?? OLD,
        ],
      );
    };

    // Sources
    await post({ id: 'wg-src-plain', tribe: WG.tribes.pubA, title: 'Plain source' });
    await post({ id: 'wg-src-enc', tribe: WG.tribes.privC, title: null, content: '🔒 Encrypted post', encrypted: true });
    await post({ id: 'wg-src-nsfw', tribe: WG.tribes.nsfwE, title: 'Adult source' });
    await post({ id: 'wg-src-thread', tribe: WG.tribes.pubA, title: 'Threaded source' });
    await post({ id: 'wg-src-removed', tribe: WG.tribes.pubA, title: 'Removed source' });
    await c.query(`UPDATE posts SET is_removed=true, removal_reason='mod test', can_be_reposted=true WHERE id='wg-src-removed'`);

    // Legacy copies (what sharePostToTribe used to write)
    await post({ id: 'wg-copy-plain', tribe: WG.tribes.pubB, title: 'Shared: Plain source', content: 'Body of wg-src-plain', original: 'wg-src-plain', at: t(1000) });
    await post({ id: 'wg-copy-plain-dup', tribe: WG.tribes.pubB, title: 'Shared: Plain source', content: 'Body of wg-src-plain', original: 'wg-src-plain', at: t(2000) });
    await post({ id: 'wg-copy-enc', tribe: WG.tribes.privD, title: 'Shared Post', content: '🔒 Encrypted post', original: 'wg-src-enc', at: t(1000) });
    await post({ id: 'wg-copy-pub-to-priv', tribe: WG.tribes.privC, title: 'Shared: Plain source', content: 'Body of wg-src-plain', original: 'wg-src-plain', at: t(3000) });
    await post({ id: 'wg-copy-nsfw', tribe: WG.tribes.pubB, title: 'Shared: Adult source', content: 'Body of wg-src-nsfw', original: 'wg-src-nsfw', at: t(1000) });
    await post({ id: 'wg-copy-orphan', tribe: WG.tribes.pubB, title: 'Shared: Gone', content: 'gone', original: 'wg-src-deleted-long-ago', at: t(1000) });
    await post({ id: 'wg-copy-with-thread', tribe: WG.tribes.pubB, title: 'Shared: Threaded source', content: 'Body of wg-src-thread', original: 'wg-src-thread', at: t(1000) });
    // Non-candidates that share the original_post_id column
    await post({ id: 'wg-repost', tribe: WG.tribes.pubA, title: 'Repost: Removed source', content: 'edited', original: 'wg-src-removed', at: t(5000) });
    await post({ id: 'wg-wall-clone', tribe: WG.tribes.privC, title: 'Shared: wall', content: 'clone', original: 'wg-src-enc', pinned: true, at: t(5000) });
    await c.query(`UPDATE posts SET tribe_id=NULL WHERE id='wg-wall-clone'`);

    // Thread + reactions on the threaded copy, and on its source
    await c.query(
      `INSERT INTO comments (id, post_id, author_id, author_name, author_avatar_fallback, content, created_at)
       VALUES ('wg-cm-1','wg-copy-with-thread',$1,'WG bob','WB','comment on the copy',$2),
              ('wg-cm-2','wg-copy-with-thread',$3,'WG carol','WC','another on the copy',$2),
              ('wg-cm-3','wg-src-thread',$1,'WG bob','WB','comment on the source',$2)`,
      [WG.users.bob, t(1500), WG.users.carol],
    );
    await c.query(
      `INSERT INTO vibes (id, user_id, target_id, target_type, emoji, created_at)
       VALUES ('wg-v-1',$1,'wg-copy-with-thread','post','🔥',$3),
              ('wg-v-2',$2,'wg-copy-with-thread','post','❤️',$3),
              ('wg-v-3',$1,'wg-src-thread','post','👏',$3)`,
      [WG.users.bob, WG.users.carol, t(1500)],
    );
    await c.query(`UPDATE posts SET comment_count=2, vibe_count=2 WHERE id='wg-copy-with-thread'`);
    await c.query(`UPDATE posts SET comment_count=1, vibe_count=1 WHERE id='wg-src-thread'`);
    await c.query(
      `INSERT INTO post_mood_tags (post_id, mood_slug, promoted_by, promoted_at)
       VALUES ('wg-copy-with-thread','learn',$1,$2), ('wg-src-thread','learn',$1,$2)`,
      [WG.users.alice, t(1500)],
    );
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
}

const invokedDirectly = process.argv[1]?.endsWith('seed-legacy-shares.ts');
if (invokedDirectly) {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  seedLegacyShares(pool)
    .then(() => { console.log('[seed-legacy-shares] fixtures seeded'); return pool.end(); })
    .catch(err => { console.error('[seed-legacy-shares] FAILED:', err); process.exit(1); });
}
