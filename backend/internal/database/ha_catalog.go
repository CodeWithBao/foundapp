package database

import (
	"context"

	"gorm.io/gorm"
)

// One catalog round trip keeps readiness bounded over the Supabase session
// pooler. Values are a fixed schema contract, never caller-supplied identifiers.
// No account rows or credentials are read, and no DDL is performed.
func postgresHASchemaReady(ctx context.Context, db *gorm.DB) bool {
	const query = `
WITH required_columns(table_name, column_name) AS (VALUES
 ('users','id'), ('users','session_version'), ('users','last_login_at'),
 ('users','last_active_at'), ('users','tracking_started_at'),
 ('users','deleted_at'), ('users','deleted_by'), ('users','delete_reason'),
 ('uploaded_images','id'), ('uploaded_images','client_request_id'), ('uploaded_images','request_digest'),
 ('support_tickets','id'), ('support_tickets','client_request_id'), ('support_tickets','request_digest'),
 ('support_ticket_messages','id'), ('support_ticket_messages','sender_id'),
 ('support_ticket_messages','client_request_id'), ('support_ticket_messages','request_digest'),
 ('claims','id'), ('claims','client_request_id'), ('claims','request_digest'),
 ('handover_records','id'), ('handover_records','client_request_id'), ('handover_records','request_digest'),
 ('service_identities','key'), ('service_identities','value')
), required_refs(table_name, column_name, constraint_name) AS (VALUES
 ('uploaded_images','user_id','fk_account_uploaded_images'),
 ('support_tickets','user_id','fk_account_support_tickets'),
 ('support_ticket_messages','sender_id','fk_account_support_ticket_messages'),
 ('chat_reports','reporter_id','fk_account_chat_reports'),
 ('password_reset_tokens','user_id','fk_account_password_reset_tokens'),
 ('audit_logs','user_id','fk_account_audit_logs'),
 ('users','deleted_by','fk_account_archive_actor')
), required_indexes(table_name, index_name) AS (VALUES
 ('uploaded_images','ux_upload_actor_request'),
 ('support_tickets','ux_ticket_actor_request'),
 ('support_ticket_messages','ux_ticket_message_actor_request'),
 ('claims','ux_claim_actor_request'), ('claims','ux_claim_item_winner'),
 ('handover_records','ux_handover_actor_request'),
 ('handover_records','ux_handover_claim'), ('handover_records','ux_handover_item')
)
SELECT
 NOT EXISTS (
  SELECT 1 FROM required_columns r
  WHERE NOT EXISTS (
   SELECT 1 FROM pg_attribute a WHERE a.attrelid=to_regclass(r.table_name)
    AND a.attname=r.column_name AND a.attnum>0 AND NOT a.attisdropped
  )
 ) AND NOT EXISTS (
  SELECT 1 FROM required_refs r
  WHERE NOT EXISTS (
   SELECT 1 FROM pg_constraint c
   JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=c.conkey[1]
   JOIN pg_attribute target ON target.attrelid=c.confrelid AND target.attnum=c.confkey[1]
   WHERE c.conname=r.constraint_name AND c.conrelid=to_regclass(r.table_name)
    AND c.contype='f' AND c.confdeltype='r' AND array_length(c.conkey,1)=1
    AND c.confrelid=to_regclass('users') AND a.attname=r.column_name AND target.attname='id'
  )
 ) AND NOT EXISTS (
  SELECT 1 FROM required_indexes r
  WHERE NOT EXISTS (
   SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid
   WHERE c.relname=r.index_name AND i.indrelid=to_regclass(r.table_name)
    AND i.indisunique AND i.indisvalid AND i.indisready
  )
 )`
	var ready bool
	return db.WithContext(ctx).Raw(query).Row().Scan(&ready) == nil && ready
}
