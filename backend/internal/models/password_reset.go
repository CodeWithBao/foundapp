package models

import "time"

// PasswordResetToken stores only a SHA-256 digest of a 256-bit random secret.
// SessionVersion binds delivery to the exact account generation at request time.
// Keep consumed rows for audit/expiry cleanup; they can never be reused.
type PasswordResetToken struct {
	ID             uint       `gorm:"primaryKey" json:"-"`
	UserID         uint       `gorm:"not null;index" json:"-"`
	TokenHash      string     `gorm:"type:char(64);not null;uniqueIndex" json:"-"`
	SessionVersion uint       `gorm:"not null" json:"-"`
	CreatedAt      time.Time  `json:"-"`
	ExpiresAt      time.Time  `gorm:"not null;index" json:"-"`
	ConsumedAt     *time.Time `json:"-"`
}
