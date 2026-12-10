#!/usr/bin/env bash
# ============================================================
# Local Migration War-Game: primary post + shares
# docs/plans/primary-share-model.md §4.5
#
# Proves, on a throwaway local Postgres database, that:
#   1. a database at migration 0017 seeded with every legacy cross-post edge
#      case accepts migrations 0018 + 0019 (CHECK + partial unique index);
#   2. the backfill classifies each fixture exactly as expected (dry run),
#      applies cleanly, reconciles counts, and is idempotent (re-run = 0 writes);
#   3. the whole procedure is repeatable from a pg_dump taken before 0018
#      (rollback drill);
#   4. the unit suite passes.
#
# Requires: docker (postgres-dev container from docker-compose.dev.yml), node.
# Never touches the dev database: uses a separate DB named tribes_wargame.
#
#   scripts/war-game-post-shares.sh
# ============================================================
set -euo pipefail

cd "$(dirname "$0")/.."

CONTAINER="${WG_CONTAINER:-tribes-app-2026-postgres-dev-1}"
DB="${WG_DB:-tribes_wargame}"
PGUSER="${WG_PGUSER:-tribes}"
PGPASS="${WG_PGPASS:-tribes_dev}"
PGHOST="${WG_PGHOST:-127.0.0.1}"
PGPORT="${WG_PGPORT:-5432}"
export DATABASE_URL="postgresql://${PGUSER}:${PGPASS}@${PGHOST}:${PGPORT}/${DB}"
SCRATCH="$(mktemp -d)"
SNAPSHOT="$SCRATCH/pre-0018.sql"

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; BLUE='\033[0;34m'; NC='\033[0m'
log()  { echo -e "${BLUE}[war-game]${NC} $*"; }
ok()   { echo -e "${GREEN}[ok]${NC} $*"; }
fail() { echo -e "${RED}[FAIL]${NC} $*"; exit 1; }

psqlq() { docker exec -i "$CONTAINER" psql -U "$PGUSER" -d "$DB" -Atc "$1"; }
assert_eq() { # actual expected message
  if [ "$1" != "$2" ]; then fail "$3 (expected '$2', got '$1')"; else ok "$3"; fi
}

docker ps --format '{{.Names}}' | grep -qx "$CONTAINER" || fail "Postgres container '$CONTAINER' is not running (docker compose -f docker-compose.dev.yml up -d)"

# ── Step 0: fresh database ───────────────────────────────────
log "Step 0: fresh database $DB"
docker exec -i "$CONTAINER" psql -U "$PGUSER" -d postgres -Atc "DROP DATABASE IF EXISTS ${DB} WITH (FORCE);" >/dev/null
docker exec -i "$CONTAINER" psql -U "$PGUSER" -d postgres -Atc "CREATE DATABASE ${DB};" >/dev/null

# ── Step 1: migrate to 0017 only (journal trimmed in a scratch copy) ──
log "Step 1: migrate to 0017 (pre-share schema)"
mkdir -p "$SCRATCH/drizzle0017/meta"
cp drizzle/00*.sql "$SCRATCH/drizzle0017/" 2>/dev/null || true
rm -f "$SCRATCH/drizzle0017/0018_"*.sql "$SCRATCH/drizzle0017/0019_"*.sql
node -e '
  const fs=require("fs");
  const j=JSON.parse(fs.readFileSync("drizzle/meta/_journal.json","utf8"));
  j.entries=j.entries.filter(e=>e.idx<=17);
  fs.writeFileSync(process.argv[1]+"/drizzle0017/meta/_journal.json", JSON.stringify(j,null,2));
' "$SCRATCH"
cat > "$SCRATCH/drizzle0017.config.ts" <<CFG
import type { Config } from 'drizzle-kit';
export default { schema: './src/db/schema.ts', out: '$SCRATCH/drizzle0017', dialect: 'postgresql', dbCredentials: { url: process.env.DATABASE_URL! } } satisfies Config;
CFG
npx drizzle-kit migrate --config "$SCRATCH/drizzle0017.config.ts" >/dev/null
assert_eq "$(psqlq "select count(*) from drizzle.__drizzle_migrations")" "18" "18 migrations applied (0000..0017)"
assert_eq "$(psqlq "select count(*) from information_schema.columns where table_name='posts' and column_name='source_post_id'")" "0" "posts.source_post_id does not exist yet"

# ── Step 1b: legacy fixtures ────────────────────────────────
log "Step 1b: seed legacy cross-post fixtures"
npx tsx src/db/seed-legacy-shares.ts >/dev/null
assert_eq "$(psqlq "select count(*) from posts where id like 'wg-%'")" "14" "fixture posts seeded"

# ── Snapshot for the rollback drill ──────────────────────────
log "Snapshot (pg_dump) before 0018"
docker exec -i "$CONTAINER" pg_dump -U "$PGUSER" -d "$DB" --no-owner > "$SNAPSHOT"
ok "snapshot written ($(wc -c < "$SNAPSHOT") bytes)"

run_migration_and_backfill() {
  local pass="$1"
  # ── Step 2: 0018 + 0019 ─────────────────────────────────────
  log "[$pass] Step 2: apply 0018 + 0019"
  npx drizzle-kit migrate >/dev/null
  assert_eq "$(psqlq "select count(*) from drizzle.__drizzle_migrations")" "21" "[$pass] 21 migrations applied (through 0020)"
  assert_eq "$(psqlq "select count(*) from posts where kind <> 'post'")" "0" "[$pass] every legacy row passes CHECK as kind='post'"
  assert_eq "$(psqlq "select count(*) from pg_indexes where indexname='idx_posts_share_unique'")" "1" "[$pass] idx_posts_share_unique created"

  # ── Step 3: dry run ────────────────────────────────────────
  log "[$pass] Step 3: backfill --dry-run"
  npx tsx src/db/backfill-post-shares.ts --dry-run --quiet > "$SCRATCH/dry.json"
  node -e '
    const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));
    const want={candidates:7, converted:2, merged:1, garbage:3, orphans:1};
    for (const [k,v] of Object.entries(want)) if (s[k]!==v) { console.error(`dry-run ${k}: expected ${v}, got ${s[k]}`); process.exit(1); }
    const g=new Set(s.garbageIds); for (const id of ["wg-copy-enc","wg-copy-pub-to-priv","wg-copy-nsfw"]) if(!g.has(id)) { console.error("missing garbage "+id); process.exit(1); }
    if (!s.orphanIds.includes("wg-copy-orphan")) { console.error("missing orphan"); process.exit(1); }
  ' "$SCRATCH/dry.json" || fail "[$pass] dry-run classification mismatch: $(cat "$SCRATCH/dry.json")"
  ok "[$pass] dry run classified every fixture as expected"
  assert_eq "$(psqlq "select count(*) from posts where kind='share'")" "0" "[$pass] dry run wrote nothing"

  # ── Step 4: apply ──────────────────────────────────────────
  log "[$pass] Step 4: backfill apply"
  npx tsx src/db/backfill-post-shares.ts --quiet > "$SCRATCH/apply.json"
  assert_eq "$(psqlq "select count(*) from posts where (title like 'Shared: %' or title='Shared Post') and coalesce(pinned_to_wall,false)=false")" "0" "[$pass] no legacy 'Shared:' rows remain"
  assert_eq "$(psqlq "select count(*) from posts where kind='share'")" "2" "[$pass] two share rows"
  assert_eq "$(psqlq "select source_post_id||'|'||tribe_id||'|'||coalesce(content,'')||'|'||coalesce(title,'') from posts where id='wg-copy-plain'")" "wg-src-plain|wg-pub-b||" "[$pass] wg-copy-plain converted and scrubbed"
  assert_eq "$(psqlq "select count(*) from posts where id in ('wg-copy-plain-dup','wg-copy-enc','wg-copy-pub-to-priv','wg-copy-nsfw','wg-copy-orphan')")" "0" "[$pass] garbage, orphan and duplicate rows hard-deleted"
  assert_eq "$(psqlq "select count(*) from comments where post_id='wg-src-thread'")" "3" "[$pass] comments moved onto the source"
  assert_eq "$(psqlq "select count(*) from vibes where target_id='wg-src-thread'")" "2" "[$pass] vibes moved (bob's duplicate dropped, carol's kept)"
  assert_eq "$(psqlq "select comment_count||'/'||vibe_count from posts where id='wg-src-thread'")" "3/2" "[$pass] source counts reconciled"
  assert_eq "$(psqlq "select count(*) from post_mood_tags where post_id='wg-src-thread'")" "1" "[$pass] mood tag deduped on the source"
  assert_eq "$(psqlq "select count(*) from posts where id in ('wg-repost','wg-wall-clone') and kind='post' and original_post_id is not null")" "2" "[$pass] reposts and wall clones untouched"
  assert_eq "$(psqlq "select count(*) from posts where is_removed=true and kind='share'")" "0" "[$pass] no accidental tombstones"

  # ── Step 5: idempotency ────────────────────────────────────
  log "[$pass] Step 5: backfill re-run"
  npx tsx src/db/backfill-post-shares.ts --quiet > "$SCRATCH/rerun.json"
  assert_eq "$(node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); console.log(s.candidates)' "$SCRATCH/rerun.json")" "0" "[$pass] re-run finds 0 candidates"

  # ── Step 6: constraints hold ───────────────────────────────
  log "[$pass] Step 6: constraint drills"
  if psqlq "insert into posts (id,kind,tribe_id,source_post_id,author_id,author_name,author_avatar_fallback,content) values ('wg-dup','share','wg-pub-b','wg-src-plain','wg-alice','x','x','')" 2>/dev/null; then
    fail "[$pass] unique index should reject a second share of the same source in the same tribe"
  else ok "[$pass] unique index rejects duplicate (source, tribe)"; fi
  if psqlq "insert into posts (id,kind,tribe_id,source_post_id,author_id,author_name,author_avatar_fallback,content) values ('wg-bad','share','wg-pub-b',NULL,'wg-alice','x','x','')" 2>/dev/null; then
    fail "[$pass] CHECK should reject a live share without a source"
  else ok "[$pass] CHECK rejects a live share without a source"; fi
  # Hard-deleting a source without tombstoning first must be refused by the CHECK (FK SET NULL)
  if psqlq "delete from posts where id='wg-src-plain'" 2>/dev/null; then
    fail "[$pass] deleting a shared source without tombstoning its shares should be refused"
  else ok "[$pass] deleting a shared source without tombstoning is refused (FK SET NULL + CHECK)"; fi
  psqlq "update posts set is_removed=true, removal_reason='drill' where kind='share' and source_post_id='wg-src-plain'" >/dev/null
  psqlq "delete from posts where id='wg-src-plain'" >/dev/null
  assert_eq "$(psqlq "select count(*) from posts where id='wg-copy-plain' and is_removed=true and source_post_id is null")" "1" "[$pass] tombstoned share survives source hard-delete"
}

run_migration_and_backfill "pass 1"

# ── Step 7: rollback drill ───────────────────────────────────
log "Step 7: rollback drill — restore pre-0018 snapshot and repeat"
docker exec -i "$CONTAINER" psql -U "$PGUSER" -d postgres -Atc "DROP DATABASE ${DB} WITH (FORCE);" >/dev/null
docker exec -i "$CONTAINER" psql -U "$PGUSER" -d postgres -Atc "CREATE DATABASE ${DB};" >/dev/null
docker exec -i "$CONTAINER" psql -U "$PGUSER" -d "$DB" -q < "$SNAPSHOT" >/dev/null
assert_eq "$(psqlq "select count(*) from drizzle.__drizzle_migrations")" "18" "snapshot restored at 0017"
run_migration_and_backfill "pass 2"

# ── Step 8: unit suite ───────────────────────────────────────
log "Step 8: vitest"
npx vitest run --reporter=dot >/dev/null && ok "vitest green" || fail "vitest failed"

docker exec -i "$CONTAINER" psql -U "$PGUSER" -d postgres -Atc "DROP DATABASE ${DB} WITH (FORCE);" >/dev/null
rm -rf "$SCRATCH"
echo
ok "WAR-GAME PASSED at commit $(git rev-parse --short HEAD) on $(date -u '+%Y-%m-%dT%H:%M:%SZ')"
