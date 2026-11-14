package admin

import (
	"errors"
	"fmt"
	"net/http"
	"strings"
	"unicode/utf8"

	"unifind-dntu/internal/models"
)

// APIError contains only safe, stable client-facing messages. DB errors never escape.
type APIError struct {
	Status  int
	Message string
}

func (e *APIError) Error() string               { return e.Message }
func apiError(status int, message string) error { return &APIError{status, message} }
func safeError(err error) error {
	if err == nil {
		return nil
	}
	var e *APIError
	if errors.As(err, &e) {
		return e
	}
	return apiError(http.StatusServiceUnavailable, "Account service temporarily unavailable; retry later")
}

type mutation struct {
	Actor  uint
	IDs    []uint
	Kind   string
	Status string
	Role   string
	Reason string
	IP     string
}

type AdminService interface {
	GetStats() (*AdminStatsDTO, error)
	GetMonthlyStats() ([]MonthlyStatsDTO, error)
	GetUsers(UserFilters) ([]AdminUserDTO, int64, error)
	GetUser(uint) (*UserDetailDTO, error)
	UpdateUserStatus(uint, uint, string, string, string, string) (*AdminUserDTO, error)
	UpdateUserRole(uint, uint, string, string, string) (*AdminUserDTO, error)
	ArchiveUsers(uint, []uint, string, string) ([]AdminUserDTO, error)
	RestoreUser(uint, uint, string, string) (*AdminUserDTO, error)
	PermanentlyDeleteUser(uint, uint, string, string, string) error
	GetAuditLogs(int, int, *uint) ([]models.AuditLog, int64, error)
}

type adminService struct{ repo AdminRepository }

func NewAdminService(repo AdminRepository) AdminService { return &adminService{repo: repo} }
func (s *adminService) GetStats() (*AdminStatsDTO, error) {
	v, e := s.repo.GetStats()
	return v, safeError(e)
}
func (s *adminService) GetUsers(f UserFilters) ([]AdminUserDTO, int64, error) {
	v, n, e := s.repo.GetAllUsers(f)
	return v, n, safeError(e)
}
func (s *adminService) GetUser(id uint) (*UserDetailDTO, error) {
	v, e := s.repo.GetUser(id)
	return v, safeError(e)
}
func validRole(role string) bool {
	return role == string(models.RoleUser) || role == string(models.RoleStaff) || role == string(models.RoleAdmin)
}
func validateReason(reason string, required bool) (string, error) {
	reason = strings.TrimSpace(reason)
	if (required && reason == "") || utf8.RuneCountInString(reason) > 1000 {
		return "", apiError(400, "Reason is required and must contain at most 1000 characters")
	}
	return reason, nil
}
func (s *adminService) execute(m mutation) ([]AdminUserDTO, error) {
	if m.Actor == 0 {
		return nil, apiError(401, "Authentication required")
	}
	reason, err := validateReason(m.Reason, m.Kind == "archive" || m.Kind == "restore" || m.Kind == "permanent")
	if err != nil {
		return nil, err
	}
	m.Reason = reason
	if len(m.IDs) == 0 || len(m.IDs) > 100 {
		return nil, apiError(400, "Provide between 1 and 100 unique user IDs")
	}
	seen := map[uint]bool{}
	for _, id := range m.IDs {
		if id == 0 || seen[id] {
			return nil, apiError(400, "Provide between 1 and 100 unique user IDs")
		}
		seen[id] = true
	}
	v, e := s.repo.Mutate(m)
	return v, safeError(e)
}
func (s *adminService) UpdateUserStatus(actor, id uint, status, role, reason, ip string) (*AdminUserDTO, error) {
	if status != "ACTIVE" && status != "BANNED" && status != "INACTIVE" {
		return nil, apiError(400, "Status must be ACTIVE, BANNED or INACTIVE")
	}
	if role != "" && !validRole(role) {
		return nil, apiError(400, "Invalid role")
	}
	v, e := s.execute(mutation{Actor: actor, IDs: []uint{id}, Kind: "status", Status: status, Role: role, Reason: reason, IP: ip})
	if e != nil {
		return nil, e
	}
	return &v[0], nil
}
func (s *adminService) UpdateUserRole(actor, id uint, role, reason, ip string) (*AdminUserDTO, error) {
	if !validRole(role) {
		return nil, apiError(400, "Invalid role")
	}
	v, e := s.execute(mutation{Actor: actor, IDs: []uint{id}, Kind: "role", Role: role, Reason: reason, IP: ip})
	if e != nil {
		return nil, e
	}
	return &v[0], nil
}
func (s *adminService) ArchiveUsers(actor uint, ids []uint, reason, ip string) ([]AdminUserDTO, error) {
	return s.execute(mutation{Actor: actor, IDs: ids, Kind: "archive", Reason: reason, IP: ip})
}
func (s *adminService) RestoreUser(actor, id uint, reason, ip string) (*AdminUserDTO, error) {
	v, e := s.execute(mutation{Actor: actor, IDs: []uint{id}, Kind: "restore", Reason: reason, IP: ip})
	if e != nil {
		return nil, e
	}
	return &v[0], nil
}
func (s *adminService) PermanentlyDeleteUser(actor, id uint, confirmation, reason, ip string) error {
	if confirmation != fmt.Sprintf("DELETE %d", id) {
		return apiError(400, "Confirmation must be DELETE followed by the user ID")
	}
	_, e := s.execute(mutation{Actor: actor, IDs: []uint{id}, Kind: "permanent", Reason: reason, IP: ip})
	return e
}
func (s *adminService) GetAuditLogs(page, limit int, id *uint) ([]models.AuditLog, int64, error) {
	v, n, e := s.repo.GetAuditLogs(page, limit, id)
	return v, n, safeError(e)
}
