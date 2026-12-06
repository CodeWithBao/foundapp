package user

import "unifind-dntu/internal/models"

// OperationalUserDTO is the staff directory, not the administrative account API.
type OperationalUserDTO struct {
	ID        uint        `json:"id"`
	Name      string      `json:"name"`
	StudentID string      `json:"student_id"`
	Role      models.Role `json:"role"`
}

type UpdateProfileDTO struct {
	Name      string `json:"name"`
	Phone     string `json:"phone"`
	StudentID string `json:"student_id"`
	Avatar    string `json:"avatar"`
}
