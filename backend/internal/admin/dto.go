package admin

import (
	"time"
	"unifind-dntu/internal/models"
)

// AdminUserDTO is an explicit allowlist, never a serialized authentication model.
type AdminUserDTO struct {
	ID                uint        `json:"id"`
	Name              string      `json:"name"`
	Email             string      `json:"email"`
	Role              models.Role `json:"role"`
	Phone             string      `json:"phone"`
	StudentID         string      `json:"student_id"`
	Avatar            string      `json:"avatar"`
	AvatarURL         string      `json:"avatar_url"`
	AuthProvider      string      `json:"auth_provider"`
	Status            string      `json:"status"`
	CreatedAt         time.Time   `json:"created_at"`
	UpdatedAt         time.Time   `json:"updated_at"`
	LastLoginAt       *time.Time  `json:"last_login_at"`
	LastActiveAt      *time.Time  `json:"last_active_at"`
	TrackingStartedAt *time.Time  `json:"tracking_started_at"`
	LoginState        string      `json:"login_state"`
	DeletedAt         *time.Time  `json:"deleted_at"`
	DeletedBy         *uint       `json:"deleted_by"`
	DeleteReason      string      `json:"delete_reason"`
}

func userDTO(u models.User) AdminUserDTO {
	state := "unknown"
	if u.TrackingStartedAt != nil {
		state = "never"
		if u.LastLoginAt != nil {
			state = "logged_in"
		}
	}
	d := AdminUserDTO{ID: u.ID, Name: u.Name, Email: u.Email, Role: u.Role, Phone: u.Phone, StudentID: u.StudentID, Avatar: u.Avatar, AvatarURL: u.AvatarURL, AuthProvider: u.AuthProvider, Status: u.Status, CreatedAt: u.CreatedAt, UpdatedAt: u.UpdatedAt, LastLoginAt: u.LastLoginAt, LastActiveAt: u.LastActiveAt, TrackingStartedAt: u.TrackingStartedAt, LoginState: state, DeletedBy: u.DeletedBy, DeleteReason: u.DeleteReason}
	if u.DeletedAt.Valid {
		d.DeletedAt = &u.DeletedAt.Time
		d.Status = "DELETED"
	}
	return d
}

type UserFilters struct {
	Page             int
	Limit            int
	Search           string
	Role             string
	Status           string
	InactivityDays   int
	ActiveWithinDays int
	LoginState       string
	CreatedFrom      *time.Time
	CreatedTo        *time.Time
	ActiveFrom       *time.Time
	ActiveTo         *time.Time
	Sort             string
}

type UserDetailDTO struct {
	User                    AdminUserDTO     `json:"user"`
	Dependencies            map[string]int64 `json:"dependencies"`
	CanPermanentlyDelete    bool             `json:"can_permanently_delete"`
	PermanentDeleteBlockers []string         `json:"permanent_delete_blockers"`
}

type UpdateUserStatusDTO struct {
	Status string `json:"status" binding:"required"`
	Role   string `json:"role,omitempty"`
	Reason string `json:"reason"`
}
type UpdateUserRoleDTO struct {
	Role   string `json:"role" binding:"required"`
	Reason string `json:"reason"`
}
type ReasonDTO struct {
	Reason string `json:"reason" binding:"required"`
}
type BulkArchiveDTO struct {
	IDs    []uint `json:"ids" binding:"required"`
	Reason string `json:"reason" binding:"required"`
}
type PermanentDeleteDTO struct {
	Confirmation string `json:"confirmation" binding:"required"`
	Reason       string `json:"reason" binding:"required"`
}

type AdminStatsDTO struct {
	TotalUsers         int64 `json:"total_users"`
	TotalLostItems     int64 `json:"total_lost_items"`
	TotalFoundItems    int64 `json:"total_found_items"`
	TotalReturnedItems int64 `json:"total_returned_items"`
	TotalClaims        int64 `json:"total_claims"`
	TotalPendingClaims int64 `json:"total_pending_claims"`
}
