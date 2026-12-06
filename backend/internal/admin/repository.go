package admin

import (
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"unifind-dntu/internal/models"
)

type AdminRepository interface {
	GetStats() (*AdminStatsDTO, error)
	GetMonthlyStats() ([]MonthlyStatsDTO, error)
	GetAllUsers(UserFilters) ([]AdminUserDTO, int64, error)
	GetUser(uint) (*UserDetailDTO, error)
	Mutate(mutation) ([]AdminUserDTO, error)
	GetAuditLogs(int, int, *uint) ([]models.AuditLog, int64, error)
}
type adminRepository struct{ db *gorm.DB }

func NewAdminRepository(db *gorm.DB) AdminRepository { return &adminRepository{db: db} }

func (r *adminRepository) GetStats() (*AdminStatsDTO, error) {
	s := &AdminStatsDTO{}
	queries := []struct {
		q *gorm.DB
		n *int64
	}{
		{r.db.Model(&models.User{}), &s.TotalUsers},
		{r.db.Model(&models.Item{}).Where("type = ?", models.ItemTypeLost), &s.TotalLostItems},
		{r.db.Model(&models.Item{}).Where("type = ?", models.ItemTypeFound), &s.TotalFoundItems},
		{r.db.Model(&models.Item{}).Where("status = ?", models.ItemStatusReturned), &s.TotalReturnedItems},
		{r.db.Model(&models.Claim{}), &s.TotalClaims},
		{r.db.Model(&models.Claim{}).Where("status = ?", models.ClaimStatusPending), &s.TotalPendingClaims},
	}
	for _, q := range queries {
		if e := q.q.Count(q.n).Error; e != nil {
			return nil, e
		}
	}
	return s, nil
}
func (r *adminRepository) GetAllUsers(f UserFilters) ([]AdminUserDTO, int64, error) {
	q := r.db.Model(&models.User{})
	if f.Status == "DELETED" {
		q = q.Unscoped().Where("deleted_at IS NOT NULL")
	} else if f.Status != "" {
		q = q.Where("status = ?", f.Status)
	}
	if f.Role != "" {
		q = q.Where("role = ?", f.Role)
	}
	if f.Search != "" {
		// Literal, case-insensitive search; SQL wildcard characters are not operators.
		term := "%" + strings.NewReplacer("!", "!!", "%", "!%", "_", "!_").Replace(strings.ToLower(f.Search)) + "%"
		q = q.Where("(LOWER(name) LIKE ? ESCAPE '!' OR LOWER(email) LIKE ? ESCAPE '!' OR LOWER(student_id) LIKE ? ESCAPE '!')", term, term, term)
	}
	switch f.LoginState {
	case "unknown":
		q = q.Where("tracking_started_at IS NULL")
	case "never":
		q = q.Where("tracking_started_at IS NOT NULL AND last_login_at IS NULL")
	case "logged_in":
		q = q.Where("tracking_started_at IS NOT NULL AND last_login_at IS NOT NULL")
	}
	now := time.Now().UTC()
	if f.InactivityDays > 0 {
		q = q.Where("tracking_started_at IS NOT NULL AND last_active_at IS NOT NULL AND last_active_at < ?", now.AddDate(0, 0, -f.InactivityDays))
	}
	if f.ActiveWithinDays > 0 {
		q = q.Where("tracking_started_at IS NOT NULL AND last_active_at IS NOT NULL AND last_active_at >= ?", now.AddDate(0, 0, -f.ActiveWithinDays))
	}
	if f.CreatedFrom != nil {
		q = q.Where("created_at >= ?", *f.CreatedFrom)
	}
	if f.CreatedTo != nil {
		q = q.Where("created_at < ?", *f.CreatedTo)
	}
	if f.ActiveFrom != nil {
		q = q.Where("tracking_started_at IS NOT NULL AND last_active_at >= ?", *f.ActiveFrom)
	}
	if f.ActiveTo != nil {
		q = q.Where("tracking_started_at IS NOT NULL AND last_active_at < ?", *f.ActiveTo)
	}
	var total int64
	if err := q.Count(&total).Error; err != nil {
		return nil, 0, err
	}
	order := "created_at DESC, id DESC"
	switch f.Sort {
	case "created_asc":
		order = "created_at ASC, id ASC"
	case "last_active_desc":
		order = "CASE WHEN tracking_started_at IS NULL OR last_active_at IS NULL THEN 1 ELSE 0 END ASC, last_active_at DESC, id DESC"
	case "last_active_asc":
		order = "CASE WHEN tracking_started_at IS NULL OR last_active_at IS NULL THEN 1 ELSE 0 END ASC, last_active_at ASC, id ASC"
	}
	var users []models.User
	if err := q.Order(order).Offset((f.Page - 1) * f.Limit).Limit(f.Limit).Find(&users).Error; err != nil {
		return nil, 0, err
	}
	result := make([]AdminUserDTO, 0, len(users))
	for _, u := range users {
		result = append(result, userDTO(u))
	}
	return result, total, nil
}

// All retention reads use Table, not model scopes: archived domain records count.
// Keep this inventory in step with new user-bearing domain tables. Optional auth
// reset tokens are discovered only when installed by the auth migration.
type dependencySpec struct {
	table, where string
	args         int
}

var retentionSpecs = []dependencySpec{
	{"items", "user_id = ?", 1},
	{"claims", "claimant_id = ? OR reviewed_by = ?", 2},
	{"claim_evidences", "claim_id IN (SELECT id FROM claims WHERE claimant_id = ? OR reviewed_by = ?)", 2},
	{"item_images", "item_id IN (SELECT id FROM items WHERE user_id = ?)", 1},
	{"handover_records", "recipient_id = ? OR staff_id = ?", 2},
	{"chat_conversations", "participant_a = ? OR participant_b = ?", 2},
	{"chat_messages", "sender_id = ? OR conversation_id IN (SELECT id FROM chat_conversations WHERE participant_a = ? OR participant_b = ?)", 3},
	{"chat_reports", "reporter_id = ? OR conversation_id IN (SELECT id FROM chat_conversations WHERE participant_a = ? OR participant_b = ?)", 3},
	{"support_tickets", "user_id = ?", 1},
	{"support_ticket_messages", "sender_id = ? OR ticket_id IN (SELECT id FROM support_tickets WHERE user_id = ?)", 2},
	{"reports", "reporter_id = ? OR handled_by = ?", 2},
	{"uploaded_images", "user_id = ?", 1},
	{"notifications", "user_id = ?", 1},
	{"saved_items", "user_uid = ?", 1},
	{"audit_logs", "user_id = ?", 1},
	{"users", "deleted_by = ?", 1},
}

func retentionInventory(tx *gorm.DB) ([]dependencySpec, error) {
	specs := append([]dependencySpec(nil), retentionSpecs...)
	// This table is optional until the auth reset-token migration is deployed.
	// Unlike Migrator.HasTable, retain metadata-query errors and fail closed.
	var exists bool
	switch tx.Dialector.Name() {
	case "postgres":
		if err := tx.Raw("SELECT to_regclass('password_reset_tokens') IS NOT NULL").Row().Scan(&exists); err != nil {
			return nil, err
		}
	case "sqlite":
		if err := tx.Raw("SELECT COUNT(*) > 0 FROM sqlite_master WHERE type = 'table' AND name = 'password_reset_tokens'").Row().Scan(&exists); err != nil {
			return nil, err
		}
	default:
		return nil, fmt.Errorf("unsupported retention database")
	}
	if exists {
		specs = append(specs, dependencySpec{"password_reset_tokens", "user_id = ?", 1})
	}
	return specs, nil
}
func dependencies(tx *gorm.DB, id uint) (map[string]int64, error) {
	specs, err := retentionInventory(tx)
	if err != nil {
		return nil, err
	}
	out := map[string]int64{}
	for _, s := range specs {
		args := make([]interface{}, s.args)
		for i := range args {
			args[i] = id
		}
		var count int64
		if err := tx.Table(s.table).Where(s.where, args...).Count(&count).Error; err != nil {
			return nil, err
		}
		key := s.table
		if key == "audit_logs" {
			key = "audit_actor_references"
		}
		if key == "users" {
			key = "account_archive_actor_references"
		}
		out[key] = count
	}
	return out, nil
}
func blockers(u models.User, deps map[string]int64) []string {
	b := []string{}
	if !u.DeletedAt.Valid {
		b = append(b, "account_not_archived")
	}
	keys := make([]string, 0, len(deps))
	for k, n := range deps {
		if n > 0 {
			keys = append(keys, k)
		}
	}
	sort.Strings(keys)
	return append(b, keys...)
}
func (r *adminRepository) GetUser(id uint) (*UserDetailDTO, error) {
	var u models.User
	if err := r.db.Unscoped().First(&u, id).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, apiError(404, "User not found")
		}
		return nil, err
	}
	deps, err := dependencies(r.db, id)
	if err != nil {
		return nil, err
	}
	b := blockers(u, deps)
	return &UserDetailDTO{User: userDTO(u), Dependencies: deps, CanPermanentlyDelete: len(b) == 0, PermanentDeleteBlockers: b}, nil
}
func lockRetentionTables(tx *gorm.DB) error {
	if tx.Dialector.Name() != "postgres" {
		return nil
	}
	specs, err := retentionInventory(tx)
	if err != nil {
		return err
	}
	names := []string{}
	for _, s := range specs {
		names = append(names, `"`+s.table+`"`)
	}
	sort.Strings(names)
	// SHARE conflicts with INSERT/UPDATE/DELETE ROW EXCLUSIVE locks, including
	// tables without FK constraints. Never allow a dependency insertion between
	// the final retention count and deleting the user (e.g. cascading bookmarks).
	return tx.Exec("LOCK TABLE " + strings.Join(names, ", ") + " IN SHARE MODE").Error
}
func lockAccounts(tx *gorm.DB, actor uint, ids []uint) (models.User, []models.User, error) {
	if tx.Dialector.Name() == "sqlite" {
		// Obtain SQLite's database write reservation BEFORE reads. This coordinates
		// connections/processes, unlike a Go mutex; busy snapshots fail closed.
		if err := tx.Exec("UPDATE users SET session_version = session_version WHERE id = ?", actor).Error; err != nil {
			return models.User{}, nil, err
		}
	}
	var admins []models.User
	// All lifecycle operations acquire the same ordered live-admin row set first.
	// Recount after locking: PostgreSQL READ COMMITTED can recheck rows changed
	// while waiting. Target/actor checks below never rely on token role claims.
	if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("role = ? AND status = ?", models.RoleAdmin, "ACTIVE").Order("id ASC").Find(&admins).Error; err != nil {
		return models.User{}, nil, err
	}
	lockIDs := append([]uint{actor}, ids...)
	sort.Slice(lockIDs, func(i, j int) bool { return lockIDs[i] < lockIDs[j] })
	var locked []models.User
	if err := tx.Unscoped().Clauses(clause.Locking{Strength: "UPDATE"}).Where("id IN ?", lockIDs).Order("id ASC").Find(&locked).Error; err != nil {
		return models.User{}, nil, err
	}
	byID := map[uint]models.User{}
	for _, u := range locked {
		byID[u.ID] = u
	}
	a, ok := byID[actor]
	if !ok || a.DeletedAt.Valid || a.Status != "ACTIVE" {
		return a, nil, apiError(401, "Acting account is no longer active")
	}
	if a.Role != models.RoleAdmin {
		return a, nil, apiError(403, "Administrator permission required")
	}
	targets := make([]models.User, 0, len(ids))
	for _, id := range ids {
		u, ok := byID[id]
		if !ok {
			return a, nil, apiError(404, "User not found")
		}
		targets = append(targets, u)
	}
	return a, targets, nil
}
func (r *adminRepository) Mutate(m mutation) ([]AdminUserDTO, error) {
	var result []AdminUserDTO
	err := r.db.Transaction(func(tx *gorm.DB) error {
		if tx.Dialector.Name() == "postgres" {
			if err := tx.Exec("SET LOCAL lock_timeout = '5s'").Error; err != nil {
				return err
			}
		}
		actor, targets, err := lockAccounts(tx, m.Actor, m.IDs)
		if err != nil {
			return err
		}
		if m.Kind == "permanent" {
			if err := lockRetentionTables(tx); err != nil {
				return err
			}
		}
		// Validate the complete batch before writing anything.
		removing := int64(0)
		for _, u := range targets {
			if u.ID == actor.ID && (m.Kind == "archive" || m.Kind == "permanent" || (m.Status != "" && m.Status != "ACTIVE") || (m.Role != "" && m.Role != string(models.RoleAdmin))) {
				return apiError(403, "Cannot disable, delete or demote your own account")
			}
			switch m.Kind {
			case "restore":
				if !u.DeletedAt.Valid {
					return apiError(409, "Account is not archived")
				}
			case "permanent":
				if !u.DeletedAt.Valid {
					return apiError(409, "Archive the account before permanent deletion")
				}
				deps, e := dependencies(tx, u.ID)
				if e != nil {
					return e
				}
				if len(blockers(u, deps)) > 0 {
					return apiError(409, "Account has retained dependencies and cannot be permanently deleted")
				}
			default:
				if u.DeletedAt.Valid {
					return apiError(409, "Restore the archived account before changing it")
				}
			}
			if !u.DeletedAt.Valid && u.Role == models.RoleAdmin && u.Status == "ACTIVE" && (m.Kind == "archive" || (m.Status != "" && m.Status != "ACTIVE") || (m.Role != "" && m.Role != string(models.RoleAdmin))) {
				removing++
			}
		}
		if removing > 0 {
			var count int64
			if e := tx.Model(&models.User{}).Where("role = ? AND status = ?", models.RoleAdmin, "ACTIVE").Count(&count).Error; e != nil {
				return e
			}
			if count-removing < 1 {
				return apiError(409, "Cannot remove the last active administrator")
			}
		}
		result = make([]AdminUserDTO, 0, len(targets))
		for _, u := range targets {
			oldStatus, oldRole := u.Status, u.Role
			now := time.Now().UTC()
			updates := map[string]interface{}{"session_version": gorm.Expr("session_version + 1"), "updated_at": now}
			action := "UPDATE_USER_STATUS"
			switch m.Kind {
			case "status":
				updates["status"] = m.Status
				u.Status = m.Status
				if m.Role != "" {
					updates["role"] = m.Role
					u.Role = models.Role(m.Role)
				}
			case "role":
				action = "UPDATE_USER_ROLE"
				updates["role"] = m.Role
				u.Role = models.Role(m.Role)
			case "archive":
				action = "ARCHIVE_USER"
				updates["deleted_at"] = now
				updates["deleted_by"] = actor.ID
				updates["delete_reason"] = m.Reason
				u.DeletedAt = gorm.DeletedAt{Time: now, Valid: true}
				u.DeletedBy = &actor.ID
				u.DeleteReason = m.Reason
			case "restore":
				action = "RESTORE_USER"
				updates["deleted_at"] = nil
				updates["deleted_by"] = nil
				updates["delete_reason"] = ""
				updates["status"] = "INACTIVE"
				u.DeletedAt = gorm.DeletedAt{}
				u.DeletedBy = nil
				u.DeleteReason = ""
				u.Status = "INACTIVE"
			case "permanent":
				action = "PERMANENT_DELETE_USER"
			default:
				return apiError(400, "Unsupported account operation")
			}
			change := tx.Unscoped().Model(&models.User{}).Where("id = ?", u.ID).Updates(updates)
			if change.Error != nil {
				return change.Error
			}
			if change.RowsAffected != 1 {
				return apiError(409, "Account changed; retry")
			}
			desc := fmt.Sprintf("%s user #%d; status %s -> %s; role %s -> %s", action, u.ID, oldStatus, u.Status, oldRole, u.Role)
			if m.Reason != "" {
				desc += "; reason: " + m.Reason
			}
			audit := models.AuditLog{UserID: actor.ID, UserName: actor.Name, Action: action, Entity: "USER", EntityID: u.ID, Description: desc, IPAddress: m.IP, CreatedAt: now}
			if err := tx.Create(&audit).Error; err != nil {
				return err
			}
			if m.Kind == "permanent" {
				// No associations selected. Retention was checked under write-blocking
				// locks; entity-target audit rows deliberately survive this deletion.
				deleted := tx.Unscoped().Where("id = ?", u.ID).Delete(&models.User{})
				if deleted.Error != nil {
					return deleted.Error
				}
				if deleted.RowsAffected != 1 {
					return apiError(409, "Account changed; retry")
				}
			} else {
				u.UpdatedAt = now
				result = append(result, userDTO(u))
			}
		}
		return nil
	})
	return result, err
}
func (r *adminRepository) GetAuditLogs(page, limit int, id *uint) ([]models.AuditLog, int64, error) {
	q := r.db.Model(&models.AuditLog{})
	if id != nil {
		q = q.Where("entity = ? AND entity_id = ?", "USER", *id)
	}
	var total int64
	if e := q.Count(&total).Error; e != nil {
		return nil, 0, e
	}
	logs := []models.AuditLog{}
	e := q.Order("created_at DESC, id DESC").Offset((page - 1) * limit).Limit(limit).Find(&logs).Error
	return logs, total, e
}
