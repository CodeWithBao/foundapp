package claim

type SubmitClaimDTO struct {
	ClientRequestID string   `json:"client_request_id"`
	ItemID          uint     `json:"item_id" binding:"required"`
	Reason          string   `json:"reason" binding:"required"`
	SecretDetails   string   `json:"secret_details"`
	Evidences       []string `json:"evidences"`
}

type ReviewClaimDTO struct {
	Note string `json:"note"`
}

type HandoverClaimDTO struct {
	ClientRequestID    string   `json:"client_request_id"`
	RecipientName      string   `json:"recipient_name"`
	RecipientStudentID string   `json:"recipient_student_id"`
	Location           string   `json:"location"`
	Notes              string   `json:"notes"`
	EvidenceImage      string   `json:"evidence_image"`
	EvidenceImages     []string `json:"evidence_images"`
}
