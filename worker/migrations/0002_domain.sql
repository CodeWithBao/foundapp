-- Keep GORM's physical table/column names; association/preload fields are joins,
-- not columns. Time values are TEXT; normalize imported timestamps to UTC ISO 8601.
CREATE TABLE categories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    slug TEXT NOT NULL,
    description TEXT,
    icon TEXT,
    is_active INTEGER DEFAULT 1 CHECK (is_active IN (0, 1))
);
CREATE UNIQUE INDEX idx_categories_slug ON categories(slug);

CREATE TABLE locations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    code TEXT NOT NULL,
    description TEXT,
    building TEXT,
    map_key TEXT,
    image_url TEXT,
    photos TEXT,
    is_active INTEGER DEFAULT 1 CHECK (is_active IN (0, 1))
);
CREATE UNIQUE INDEX idx_locations_code ON locations(code);
CREATE INDEX idx_locations_map_key ON locations(map_key);

CREATE TABLE items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    client_request_id TEXT,
    title TEXT NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('LOST', 'FOUND')),
    category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE RESTRICT,
    location_id INTEGER NOT NULL REFERENCES locations(id) ON DELETE RESTRICT,
    date TEXT,
    time TEXT,
    description TEXT,
    color TEXT,
    brand TEXT,
    distinct_features TEXT,
    image_fingerprint TEXT,
    current_storage_location TEXT,
    custody_status TEXT,
    status TEXT DEFAULT 'LOST' CHECK (status IN ('LOST', 'FOUND', 'RETURNED', 'CLOSED')),
    views INTEGER DEFAULT 0,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    is_locked INTEGER DEFAULT 0 CHECK (is_locked IN (0, 1)),
    is_hidden INTEGER DEFAULT 0 CHECK (is_hidden IN (0, 1)),
    created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    deleted_at TEXT
);
CREATE UNIQUE INDEX idx_items_user_client_request ON items(client_request_id, user_id);
CREATE INDEX idx_items_category_id ON items(category_id);
CREATE INDEX idx_items_location_id ON items(location_id);
CREATE INDEX idx_items_image_fingerprint ON items(image_fingerprint);
CREATE INDEX idx_items_user_id ON items(user_id);
CREATE INDEX idx_items_deleted_at ON items(deleted_at);

CREATE TABLE item_images (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE RESTRICT,
    image_url TEXT NOT NULL,
    is_primary INTEGER DEFAULT 0 CHECK (is_primary IN (0, 1)),
    sort_order INTEGER DEFAULT 0
);
CREATE INDEX idx_item_images_item_id ON item_images(item_id);
CREATE INDEX idx_item_images_sort_order ON item_images(sort_order);
CREATE INDEX idx_item_images_image_url ON item_images(image_url);

CREATE TABLE saved_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    -- The legacy admin workflow blocked account removal while bookmarks exist.
    user_uid INTEGER NOT NULL REFERENCES users(id) ON UPDATE CASCADE ON DELETE RESTRICT,
    item_id INTEGER NOT NULL REFERENCES items(id) ON UPDATE CASCADE ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE UNIQUE INDEX idx_saved_user_item ON saved_items(user_uid, item_id);
CREATE INDEX idx_saved_user_created ON saved_items(user_uid, created_at);
CREATE INDEX idx_saved_items_item_id ON saved_items(item_id);

CREATE TABLE claims (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    client_request_id TEXT,
    request_digest TEXT,
    item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE RESTRICT,
    claimant_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    reason TEXT NOT NULL,
    secret_details TEXT,
    status TEXT DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'UNDER_REVIEW', 'APPROVED', 'REJECTED', 'READY_FOR_HANDOVER', 'COMPLETED')),
    review_note TEXT,
    reviewed_by INTEGER REFERENCES users(id) ON DELETE RESTRICT,
    created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    deleted_at TEXT
);
CREATE UNIQUE INDEX ux_claim_actor_request ON claims(claimant_id, client_request_id);
-- Legacy predicate includes archived claims and completed handovers.
CREATE UNIQUE INDEX ux_claim_item_winner ON claims(item_id)
    WHERE status = 'APPROVED' OR status = 'READY_FOR_HANDOVER' OR status = 'COMPLETED';
CREATE INDEX idx_claims_item_id ON claims(item_id);
CREATE INDEX idx_claims_claimant_id ON claims(claimant_id);
CREATE INDEX idx_claims_reviewed_by ON claims(reviewed_by);
CREATE INDEX idx_claims_deleted_at ON claims(deleted_at);

CREATE TABLE claim_evidences (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    claim_id INTEGER NOT NULL REFERENCES claims(id) ON DELETE RESTRICT,
    image_url TEXT NOT NULL,
    description TEXT
);
CREATE INDEX idx_claim_evidences_claim_id ON claim_evidences(claim_id);
CREATE INDEX idx_claim_evidences_image_url ON claim_evidences(image_url);

CREATE TABLE handover_records (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    client_request_id TEXT,
    request_digest TEXT,
    claim_id INTEGER NOT NULL REFERENCES claims(id) ON DELETE RESTRICT,
    item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE RESTRICT,
    recipient_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    recipient_name TEXT NOT NULL,
    recipient_student_id TEXT,
    staff_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    handover_date TEXT,
    handover_location TEXT,
    notes TEXT,
    created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    evidence_image TEXT,
    evidence_images TEXT CHECK (
        CASE WHEN evidence_images IS NULL THEN 1
             WHEN json_valid(evidence_images) THEN json_type(evidence_images) IN ('array', 'null')
             ELSE 0 END
    )
);
CREATE UNIQUE INDEX ux_handover_claim ON handover_records(claim_id);
CREATE UNIQUE INDEX ux_handover_item ON handover_records(item_id);
CREATE UNIQUE INDEX ux_handover_actor_request ON handover_records(staff_id, client_request_id);
CREATE INDEX idx_handover_records_recipient_id ON handover_records(recipient_id);
CREATE INDEX idx_handover_records_staff_id ON handover_records(staff_id);
CREATE INDEX idx_handover_records_evidence_image ON handover_records(evidence_image);

CREATE TABLE matches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    lost_item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE RESTRICT,
    found_item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE RESTRICT,
    score REAL NOT NULL,
    matched_at TEXT
);
CREATE INDEX idx_lost_found_match ON matches(lost_item_id, found_item_id);
CREATE INDEX idx_matches_found_item_id ON matches(found_item_id);

CREATE TABLE reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    post_id INTEGER NOT NULL REFERENCES items(id) ON DELETE RESTRICT,
    reporter_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    reason TEXT NOT NULL,
    description TEXT,
    status TEXT DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'REVIEWING', 'RESOLVED', 'REJECTED')),
    admin_note TEXT,
    handled_by INTEGER REFERENCES users(id) ON DELETE RESTRICT,
    handled_at TEXT,
    created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    deleted_at TEXT
);
CREATE UNIQUE INDEX idx_post_reporter ON reports(post_id, reporter_id);
CREATE INDEX idx_reports_reporter_id ON reports(reporter_id);
CREATE INDEX idx_reports_handled_by ON reports(handled_by);
CREATE INDEX idx_reports_deleted_at ON reports(deleted_at);

CREATE TABLE notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    title TEXT NOT NULL,
    message TEXT NOT NULL,
    type TEXT,
    related_id INTEGER DEFAULT 0, -- polymorphic, not a foreign key
    is_read INTEGER DEFAULT 0 CHECK (is_read IN (0, 1)),
    created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX idx_notifications_user_id ON notifications(user_id);

CREATE TABLE audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER REFERENCES users(id) ON DELETE RESTRICT,
    user_name TEXT,
    action TEXT NOT NULL,
    entity TEXT NOT NULL,
    entity_id INTEGER, -- polymorphic, not a foreign key
    description TEXT,
    ip_address TEXT,
    created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX idx_audit_logs_user_id ON audit_logs(user_id);
CREATE INDEX idx_audit_logs_entity_id ON audit_logs(entity_id);

CREATE TABLE support_tickets (
    id TEXT PRIMARY KEY NOT NULL,
    client_request_id TEXT,
    request_digest TEXT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    user_name TEXT,
    user_email TEXT,
    user_role TEXT,
    topic TEXT,
    status TEXT NOT NULL CHECK (status IN ('OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED')),
    unread_by_staff INTEGER DEFAULT 0 CHECK (unread_by_staff IN (0, 1)),
    unread_by_admin INTEGER DEFAULT 0 CHECK (unread_by_admin IN (0, 1)),
    unread_by_user INTEGER DEFAULT 0 CHECK (unread_by_user IN (0, 1)),
    created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE UNIQUE INDEX ux_ticket_actor_request ON support_tickets(user_id, client_request_id);
CREATE INDEX idx_support_tickets_user_id ON support_tickets(user_id);
CREATE INDEX idx_support_tickets_status ON support_tickets(status);

CREATE TABLE support_ticket_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sender_id INTEGER REFERENCES users(id) ON DELETE RESTRICT,
    client_request_id TEXT,
    request_digest TEXT,
    ticket_id TEXT NOT NULL REFERENCES support_tickets(id) ON DELETE RESTRICT,
    sender TEXT,
    sender_name TEXT,
    text TEXT NOT NULL,
    time TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE UNIQUE INDEX ux_ticket_message_actor_request ON support_ticket_messages(sender_id, client_request_id);
CREATE INDEX idx_support_ticket_messages_sender_id ON support_ticket_messages(sender_id);
CREATE INDEX idx_support_ticket_messages_ticket_id ON support_ticket_messages(ticket_id);

CREATE TABLE chat_conversations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE RESTRICT,
    participant_a INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    participant_b INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    blocked_by_a INTEGER DEFAULT 0 CHECK (blocked_by_a IN (0, 1)),
    blocked_by_b INTEGER DEFAULT 0 CHECK (blocked_by_b IN (0, 1)),
    archived_by_a INTEGER DEFAULT 0 CHECK (archived_by_a IN (0, 1)),
    archived_by_b INTEGER DEFAULT 0 CHECK (archived_by_b IN (0, 1)),
    deleted_by_a_at TEXT,
    deleted_by_b_at TEXT,
    pinned_by_a INTEGER DEFAULT 0 CHECK (pinned_by_a IN (0, 1)),
    pinned_by_b INTEGER DEFAULT 0 CHECK (pinned_by_b IN (0, 1)),
    manual_unread_by_a INTEGER DEFAULT 0 CHECK (manual_unread_by_a IN (0, 1)),
    manual_unread_by_b INTEGER DEFAULT 0 CHECK (manual_unread_by_b IN (0, 1)),
    last_message_at TEXT,
    created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
-- The application writes participants in numeric ID order as in Go.
CREATE UNIQUE INDEX idx_chat_item_participants ON chat_conversations(item_id, participant_a, participant_b);
CREATE INDEX idx_chat_conversations_item_id ON chat_conversations(item_id);
CREATE INDEX idx_chat_conversations_participant_a ON chat_conversations(participant_a);
CREATE INDEX idx_chat_conversations_participant_b ON chat_conversations(participant_b);
CREATE INDEX idx_chat_conversations_last_message_at ON chat_conversations(last_message_at);

CREATE TABLE chat_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id INTEGER NOT NULL REFERENCES chat_conversations(id) ON DELETE RESTRICT,
    sender_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    client_message_id TEXT,
    reply_to_id INTEGER REFERENCES chat_messages(id) ON DELETE RESTRICT,
    forward_source_id INTEGER REFERENCES chat_messages(id) ON DELETE RESTRICT,
    recalled_at TEXT,
    text TEXT,
    image_url TEXT,
    read_at TEXT,
    created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE UNIQUE INDEX idx_chat_message_client ON chat_messages(conversation_id, sender_id, client_message_id);
CREATE INDEX idx_chat_messages_conversation_id ON chat_messages(conversation_id);
CREATE INDEX idx_chat_messages_sender_id ON chat_messages(sender_id);
CREATE INDEX idx_chat_messages_reply_to_id ON chat_messages(reply_to_id);
CREATE INDEX idx_chat_messages_forward_source_id ON chat_messages(forward_source_id);
CREATE INDEX idx_chat_messages_read_at ON chat_messages(read_at);
CREATE INDEX idx_chat_messages_created_at ON chat_messages(created_at);

CREATE TABLE chat_reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id INTEGER NOT NULL REFERENCES chat_conversations(id) ON DELETE RESTRICT,
    reporter_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    reason TEXT NOT NULL,
    created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX idx_chat_reports_conversation_id ON chat_reports(conversation_id);
CREATE INDEX idx_chat_reports_reporter_id ON chat_reports(reporter_id);
