package models

import (
	"time"
)

type HandoverRecord struct {
	ClientRequestID    *string   `gorm:"size:64;uniqueIndex:ux_handover_actor_request,priority:2" json:"client_request_id,omitempty"`
	RequestDigest      string    `gorm:"size:64" json:"-"`
	ID                 uint      `gorm:"primaryKey" json:"id"`
	ClaimID            uint      `gorm:"not null;index;uniqueIndex:ux_handover_claim" json:"claim_id"`
	ItemID             uint      `gorm:"not null;index;uniqueIndex:ux_handover_item" json:"item_id"`
	RecipientID        uint      `gorm:"not null;index" json:"recipient_id"`
	RecipientName      string    `gorm:"type:varchar(100);not null" json:"recipient_name"`
	RecipientStudentID string    `gorm:"type:varchar(50)" json:"recipient_student_id"`
	StaffID            uint      `gorm:"uniqueIndex:ux_handover_actor_request,priority:1;not null;index" json:"staff_id"`
	HandoverDate       time.Time `json:"handover_date"`
	HandoverLocation   string    `gorm:"type:varchar(255)" json:"handover_location"`
	Notes              string    `gorm:"type:text" json:"notes"`
	CreatedAt          time.Time `json:"created_at"`
	EvidenceImage      string    `gorm:"type:text" json:"evidence_image"`
	EvidenceImages     []string  `gorm:"serializer:json;type:text" json:"evidence_images"`

	Claim     Claim `gorm:"foreignKey:ClaimID" json:"claim,omitempty"`
	Item      Item  `gorm:"foreignKey:ItemID" json:"item,omitempty"`
	Recipient User  `gorm:"foreignKey:RecipientID" json:"recipient,omitempty"`
	Staff     User  `gorm:"foreignKey:StaffID" json:"staff,omitempty"`
}
