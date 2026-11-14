package models

import (
	"time"

	"gorm.io/gorm"
)

type Role string

const (
	RoleUser  Role = "USER"
	RoleStaff Role = "STAFF"
	RoleAdmin Role = "ADMIN"
)

type User struct {
	ID           uint           `gorm:"primaryKey" json:"id"`
	Name         string         `gorm:"type:varchar(100);not null" json:"name"`
	Email        string         `gorm:"type:varchar(100);uniqueIndex;not null" json:"email"`
	PasswordHash string         `gorm:"type:varchar(255)" json:"-"`
	Role         Role           `gorm:"type:varchar(20);default:'USER'" json:"role"`
	Phone        string         `gorm:"type:varchar(20)" json:"phone"`
	StudentID    string         `gorm:"type:varchar(50)" json:"student_id"`
	Avatar       string         `gorm:"type:text" json:"avatar"`
	AvatarURL    string         `gorm:"type:text" json:"avatar_url"`
	GoogleSub    *string        `gorm:"type:varchar(255);uniqueIndex" json:"google_sub,omitempty"`
	AuthProvider string         `gorm:"type:varchar(50);default:'LOCAL'" json:"auth_provider"`
	Status       string         `gorm:"type:varchar(20);default:'ACTIVE'" json:"status"`
	CreatedAt    time.Time      `json:"created_at"`
	UpdatedAt    time.Time      `json:"updated_at"`
	DeletedAt    gorm.DeletedAt `gorm:"index" json:"-"`
	DeletedBy    *uint          `json:"-"`
	DeleteReason string         `gorm:"type:text" json:"-"`
	LastLoginAt  *time.Time     `gorm:"index" json:"-"`
	LastActiveAt *time.Time     `gorm:"index" json:"-"`
	// Null for legacy accounts: missing history is not evidence of inactivity.
	TrackingStartedAt *time.Time `json:"-"`
	SessionVersion    uint       `gorm:"not null;default:0" json:"-"`
}
