package models

import "time"

// SupportTicket is private to its owner and the support team.
type SupportTicket struct {
	ClientRequestID *string                `gorm:"size:64;uniqueIndex:ux_ticket_actor_request,priority:2" json:"client_request_id,omitempty"`
	RequestDigest   string                 `gorm:"size:64" json:"-"`
	ID              string                 `gorm:"primaryKey;size:40" json:"id"`
	UserID          uint                   `gorm:"uniqueIndex:ux_ticket_actor_request,priority:1;index;not null" json:"userId"`
	UserName        string                 `json:"userName"`
	UserEmail       string                 `json:"userEmail"`
	UserRole        string                 `json:"userRole"`
	Topic           string                 `json:"topic"`
	Status          string                 `gorm:"index;not null" json:"status"`
	UnreadByStaff   bool                   `json:"unreadByStaff"`
	UnreadByAdmin   bool                   `json:"unreadByAdmin"`
	UnreadByUser    bool                   `json:"unreadByUser"`
	CreatedAt       time.Time              `json:"createdAt"`
	UpdatedAt       time.Time              `json:"updatedAt"`
	Messages        []SupportTicketMessage `gorm:"foreignKey:TicketID" json:"messages"`
}

type SupportTicketMessage struct {
	SenderID        *uint     `gorm:"index;uniqueIndex:ux_ticket_message_actor_request,priority:1" json:"sender_id,omitempty"`
	ClientRequestID *string   `gorm:"size:64;uniqueIndex:ux_ticket_message_actor_request,priority:2" json:"client_request_id,omitempty"`
	RequestDigest   string    `gorm:"size:64" json:"-"`
	ID              uint      `gorm:"primaryKey" json:"id"`
	TicketID        string    `gorm:"index;not null" json:"-"`
	Sender          string    `json:"sender"`
	SenderName      string    `json:"senderName"`
	Text            string    `gorm:"type:text;not null" json:"text"`
	Time            time.Time `json:"time"`
}
