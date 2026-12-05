package models

// ServiceIdentity is provisioned by an explicit operator migration, never startup.
type ServiceIdentity struct {
	Key   string `gorm:"primaryKey;size:64"`
	Value string `gorm:"not null;size:256"`
}
