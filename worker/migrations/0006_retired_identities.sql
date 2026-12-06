-- A hard-deleted account cannot be recreated with its stable ID, normalized
-- email, or Firebase UID. Unlinked legacy accounts still retire their email.
-- This table deliberately has no FK to users and stores no profile/history.
CREATE TABLE retired_identities (
    user_id INTEGER PRIMARY KEY,
    email TEXT NOT NULL COLLATE NOCASE UNIQUE,
    firebase_uid TEXT UNIQUE CHECK (firebase_uid IS NULL OR length(firebase_uid) BETWEEN 1 AND 128),
    retired_at TEXT NOT NULL
);

-- Check the assigned ID as well as the login identity, including direct imports.
CREATE TRIGGER users_reject_retired_identity_insert
AFTER INSERT ON users
WHEN EXISTS (SELECT 1 FROM retired_identities
    WHERE user_id = NEW.id OR email = NEW.email OR firebase_uid = NEW.firebase_uid)
BEGIN
    SELECT RAISE(ABORT, 'retired account identity');
END;

CREATE TRIGGER users_reject_retired_identity_update
BEFORE UPDATE OF id, email, firebase_uid ON users
WHEN EXISTS (SELECT 1 FROM retired_identities
    WHERE user_id = NEW.id OR email = NEW.email OR firebase_uid = NEW.firebase_uid)
BEGIN
    SELECT RAISE(ABORT, 'retired account identity');
END;

-- D1 batches roll back on a statement error, not on a short/ignored write.
-- This view stores no data and lets a repository assert SQL invariants in the
-- transaction, including when a statement silently affects too few rows.
CREATE VIEW admin_account_mutation_guard AS SELECT '' AS failure WHERE 0;

CREATE TRIGGER admin_account_mutation_abort
INSTEAD OF INSERT ON admin_account_mutation_guard
BEGIN
    SELECT CASE NEW.failure
        WHEN 'actor_inactive' THEN RAISE(ABORT, 'admin_account:actor_inactive')
        WHEN 'actor_forbidden' THEN RAISE(ABORT, 'admin_account:actor_forbidden')
        WHEN 'target_missing' THEN RAISE(ABORT, 'admin_account:target_missing')
        WHEN 'self_target' THEN RAISE(ABORT, 'admin_account:self_target')
        WHEN 'target_archived' THEN RAISE(ABORT, 'admin_account:target_archived')
        WHEN 'target_not_archived' THEN RAISE(ABORT, 'admin_account:target_not_archived')
        WHEN 'last_admin' THEN RAISE(ABORT, 'admin_account:last_admin')
        WHEN 'retained_dependencies' THEN RAISE(ABORT, 'admin_account:retained_dependencies')
        WHEN 'target_changed' THEN RAISE(ABORT, 'admin_account:target_changed')
        ELSE RAISE(ABORT, 'admin_account:incomplete_write')
    END;
END;
