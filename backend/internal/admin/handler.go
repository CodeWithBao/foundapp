package admin

import (
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"unifind-dntu/internal/middleware"
	"unifind-dntu/internal/models"
	"unifind-dntu/pkg/response"
)

type AdminHandler struct{ adminService AdminService }

func NewAdminHandler(s AdminService) *AdminHandler { return &AdminHandler{adminService: s} }
func fail(c *gin.Context, err error) {
	var e *APIError
	if errors.As(safeError(err), &e) {
		response.Error(c, e.Status, e.Message)
		return
	}
	response.Error(c, 503, "Account service temporarily unavailable; retry later")
}
func pageParams(c *gin.Context) (int, int, error) {
	if _, err := url.ParseQuery(c.Request.URL.RawQuery); err != nil {
		return 0, 0, apiError(400, "Invalid query parameters")
	}
	page, e := strconv.Atoi(c.DefaultQuery("page", "1"))
	if e != nil || page < 1 || page > 1000000 {
		return 0, 0, apiError(400, "Page must be between 1 and 1000000")
	}
	limit, e := strconv.Atoi(c.DefaultQuery("limit", "20"))
	if e != nil || limit < 1 || limit > 100 {
		return 0, 0, apiError(400, "Limit must be between 1 and 100")
	}
	return page, limit, nil
}
func targetID(c *gin.Context) (uint, error) {
	v, e := strconv.ParseUint(c.Param("id"), 10, 32)
	if e != nil || v == 0 {
		return 0, apiError(400, "Invalid user ID")
	}
	return uint(v), nil
}
func actorID(c *gin.Context) (uint, error) {
	v, ok := c.Get("user_id")
	id, typed := v.(uint)
	if !ok || !typed || id == 0 {
		return 0, apiError(401, "Authentication required")
	}
	return id, nil
}
func bind(c *gin.Context, d interface{}) error {
	// Lifecycle payloads contain at most 100 IDs and a 1000-character reason.
	// Bound parsing before validation to avoid unbounded request allocations.
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 64<<10)
	if c.ShouldBindJSON(d) != nil {
		return apiError(400, "Invalid JSON request body")
	}
	return nil
}
func dateFilter(value string, end bool) (*time.Time, error) {
	if value == "" {
		return nil, nil
	}
	v, e := time.Parse(time.RFC3339, value)
	if e != nil {
		v, e = time.Parse("2006-01-02", value)
		if e == nil && end {
			v = v.AddDate(0, 0, 1)
		}
	}
	if e != nil {
		return nil, apiError(400, "Dates must be RFC3339 timestamps or YYYY-MM-DD")
	}
	v = v.UTC()
	return &v, nil
}
func filterParams(c *gin.Context) (UserFilters, error) {
	p, l, e := pageParams(c)
	if e != nil {
		return UserFilters{}, e
	}
	f := UserFilters{Page: p, Limit: l, Search: strings.TrimSpace(c.Query("search")), Role: c.Query("role"), Status: c.Query("status"), LoginState: c.Query("login_state"), Sort: c.DefaultQuery("sort", "created_desc")}
	if len(f.Search) > 300 {
		return f, apiError(400, "Search must contain at most 300 bytes")
	}
	if f.Role != "" && !validRole(f.Role) {
		return f, apiError(400, "Invalid role filter")
	}
	if f.Status != "" && f.Status != "ACTIVE" && f.Status != "BANNED" && f.Status != "INACTIVE" && f.Status != "DELETED" {
		return f, apiError(400, "Invalid status filter")
	}
	if f.LoginState != "" && f.LoginState != "never" && f.LoginState != "unknown" && f.LoginState != "logged_in" {
		return f, apiError(400, "Invalid login state filter")
	}
	if f.Sort != "created_desc" && f.Sort != "created_asc" && f.Sort != "last_active_desc" && f.Sort != "last_active_asc" {
		return f, apiError(400, "Invalid sort")
	}
	for _, x := range []struct {
		name string
		dst  *int
	}{{"inactivity_days", &f.InactivityDays}, {"active_within_days", &f.ActiveWithinDays}} {
		if raw, ok := c.GetQuery(x.name); ok {
			n, e := strconv.Atoi(raw)
			if e != nil || (n != 30 && n != 60 && n != 90 && n != 180) {
				return f, apiError(400, "Activity day filters must be 30, 60, 90 or 180")
			}
			*x.dst = n
		}
	}
	if f.InactivityDays > 0 && f.ActiveWithinDays > 0 {
		return f, apiError(400, "Use only one activity day filter")
	}
	for _, x := range []struct {
		name string
		dst  **time.Time
		end  bool
	}{{"created_from", &f.CreatedFrom, false}, {"created_to", &f.CreatedTo, true}, {"active_from", &f.ActiveFrom, false}, {"active_to", &f.ActiveTo, true}} {
		v, e := dateFilter(c.Query(x.name), x.end)
		if e != nil {
			return f, e
		}
		*x.dst = v
	}
	if (f.CreatedFrom != nil && f.CreatedTo != nil && !f.CreatedFrom.Before(*f.CreatedTo)) || (f.ActiveFrom != nil && f.ActiveTo != nil && !f.ActiveFrom.Before(*f.ActiveTo)) {
		return f, apiError(400, "Date range start must precede end")
	}
	return f, nil
}
func (h *AdminHandler) GetStats(c *gin.Context) {
	v, e := h.adminService.GetStats()
	if e != nil {
		fail(c, e)
		return
	}
	response.Success(c, 200, "Admin stats retrieved", v)
}
func (h *AdminHandler) GetUsers(c *gin.Context) {
	f, e := filterParams(c)
	if e != nil {
		fail(c, e)
		return
	}
	users, n, e := h.adminService.GetUsers(f)
	if e != nil {
		fail(c, e)
		return
	}
	response.Success(c, 200, "Users retrieved", gin.H{"users": users, "total": n, "page": f.Page, "limit": f.Limit})
}
func (h *AdminHandler) GetUser(c *gin.Context) {
	id, e := targetID(c)
	if e != nil {
		fail(c, e)
		return
	}
	v, e := h.adminService.GetUser(id)
	if e != nil {
		fail(c, e)
		return
	}
	response.Success(c, 200, "User retrieved", v)
}
func (h *AdminHandler) updateStatus(c *gin.Context, legacy bool) {
	actor, e := actorID(c)
	if e != nil {
		fail(c, e)
		return
	}
	id, e := targetID(c)
	if e != nil {
		fail(c, e)
		return
	}
	var dto UpdateUserStatusDTO
	if e = bind(c, &dto); e != nil {
		fail(c, e)
		return
	}
	if dto.Role != "" && !legacy {
		fail(c, apiError(400, "Use the separate role endpoint to change roles"))
		return
	}
	// Legacy combined requests must pass BOTH capabilities, not only users.ban.
	if dto.Role != "" {
		v, ok := c.Get("role")
		role, typed := v.(models.Role)
		if !ok || !typed || !models.HasPermission(role, models.PermissionRolesManage) {
			fail(c, apiError(403, "Role management permission required"))
			return
		}
	}
	u, e := h.adminService.UpdateUserStatus(actor, id, dto.Status, dto.Role, dto.Reason, c.ClientIP())
	if e != nil {
		fail(c, e)
		return
	}
	response.Success(c, 200, "User status updated", gin.H{"user": u})
}
func (h *AdminHandler) UpdateUserStatus(c *gin.Context) { h.updateStatus(c, true) }
func (h *AdminHandler) PatchUserStatus(c *gin.Context)  { h.updateStatus(c, false) }
func (h *AdminHandler) UpdateUserRole(c *gin.Context) {
	actor, e := actorID(c)
	if e != nil {
		fail(c, e)
		return
	}
	id, e := targetID(c)
	if e != nil {
		fail(c, e)
		return
	}
	var dto UpdateUserRoleDTO
	if e = bind(c, &dto); e != nil {
		fail(c, e)
		return
	}
	u, e := h.adminService.UpdateUserRole(actor, id, dto.Role, dto.Reason, c.ClientIP())
	if e != nil {
		fail(c, e)
		return
	}
	response.Success(c, 200, "User role updated", gin.H{"user": u})
}
func (h *AdminHandler) ArchiveUser(c *gin.Context) {
	actor, e := actorID(c)
	if e != nil {
		fail(c, e)
		return
	}
	id, e := targetID(c)
	if e != nil {
		fail(c, e)
		return
	}
	var dto ReasonDTO
	if e = bind(c, &dto); e != nil {
		fail(c, e)
		return
	}
	users, e := h.adminService.ArchiveUsers(actor, []uint{id}, dto.Reason, c.ClientIP())
	if e != nil {
		fail(c, e)
		return
	}
	response.Success(c, 200, "User archived", gin.H{"user": users[0]})
}
func (h *AdminHandler) BulkArchive(c *gin.Context) {
	actor, e := actorID(c)
	if e != nil {
		fail(c, e)
		return
	}
	var dto BulkArchiveDTO
	if e = bind(c, &dto); e != nil {
		fail(c, e)
		return
	}
	users, e := h.adminService.ArchiveUsers(actor, dto.IDs, dto.Reason, c.ClientIP())
	if e != nil {
		fail(c, e)
		return
	}
	response.Success(c, 200, "Users archived", gin.H{"users": users, "count": len(users)})
}
func (h *AdminHandler) RestoreUser(c *gin.Context) {
	actor, e := actorID(c)
	if e != nil {
		fail(c, e)
		return
	}
	id, e := targetID(c)
	if e != nil {
		fail(c, e)
		return
	}
	var dto ReasonDTO
	if e = bind(c, &dto); e != nil {
		fail(c, e)
		return
	}
	u, e := h.adminService.RestoreUser(actor, id, dto.Reason, c.ClientIP())
	if e != nil {
		fail(c, e)
		return
	}
	response.Success(c, 200, "User restored as INACTIVE; explicit activation required", gin.H{"user": u})
}
func (h *AdminHandler) PermanentlyDeleteUser(c *gin.Context) {
	actor, e := actorID(c)
	if e != nil {
		fail(c, e)
		return
	}
	id, e := targetID(c)
	if e != nil {
		fail(c, e)
		return
	}
	var dto PermanentDeleteDTO
	if e = bind(c, &dto); e != nil {
		fail(c, e)
		return
	}
	if e = h.adminService.PermanentlyDeleteUser(actor, id, dto.Confirmation, dto.Reason, c.ClientIP()); e != nil {
		fail(c, e)
		return
	}
	response.Success(c, 200, "User permanently deleted", gin.H{"id": id, "permanently_deleted": true})
}
func (h *AdminHandler) ResetUserPassword(c *gin.Context) {
	response.Error(c, http.StatusGone, "Default-password reset is retired. Use the secure, expiring password-reset workflow.")
}
func (h *AdminHandler) GetAuditLogs(c *gin.Context) { h.auditLogs(c, nil) }
func (h *AdminHandler) GetUserAuditLogs(c *gin.Context) {
	id, e := targetID(c)
	if e != nil {
		fail(c, e)
		return
	}
	h.auditLogs(c, &id)
}
func (h *AdminHandler) auditLogs(c *gin.Context, id *uint) {
	page, limit, e := pageParams(c)
	if e != nil {
		fail(c, e)
		return
	}
	logs, n, e := h.adminService.GetAuditLogs(page, limit, id)
	if e != nil {
		fail(c, e)
		return
	}
	response.Success(c, 200, "Audit logs retrieved", gin.H{"logs": logs, "total": n, "page": page, "limit": limit})
}
func (h *AdminHandler) RegisterRoutes(r *gin.RouterGroup, authMiddleware, requireAdmin gin.HandlerFunc) {
	g := r.Group("/admin")
	g.Use(authMiddleware, requireAdmin)
	g.GET("/stats", middleware.RequirePermission(models.PermissionStatisticsRead), h.GetStats)
	g.GET("/stats/monthly", middleware.RequirePermission(models.PermissionStatisticsRead), h.GetMonthlyStats)
	g.GET("/users", middleware.RequirePermission(models.PermissionUsersRead), h.GetUsers)
	g.GET("/users/:id", middleware.RequirePermission(models.PermissionUsersRead), h.GetUser)
	g.PATCH("/users/:id/status", middleware.RequirePermission(models.PermissionUsersBan), h.PatchUserStatus)
	g.PUT("/users/:id/status", middleware.RequirePermission(models.PermissionUsersBan), h.UpdateUserStatus)
	g.PATCH("/users/:id/role", middleware.RequirePermission(models.PermissionRolesManage), h.UpdateUserRole)
	g.DELETE("/users/:id", middleware.RequirePermission(models.PermissionUsersDelete), h.ArchiveUser)
	g.POST("/users/bulk-archive", middleware.RequirePermission(models.PermissionUsersDelete), h.BulkArchive)
	g.POST("/users/:id/restore", middleware.RequirePermission(models.PermissionUsersRestore), h.RestoreUser)
	g.DELETE("/users/:id/permanent", middleware.RequirePermission(models.PermissionUsersDelete), h.PermanentlyDeleteUser)
	g.PUT("/users/:id/reset-password", middleware.RequirePermission(models.PermissionUsersBan), h.ResetUserPassword)
	g.GET("/users/:id/audit-logs", middleware.RequirePermission(models.PermissionAuditRead), h.GetUserAuditLogs)
	g.GET("/audit-logs", middleware.RequirePermission(models.PermissionAuditRead), h.GetAuditLogs)
}
