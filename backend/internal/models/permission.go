package models

// Roles are independent sets of capabilities, never a privilege hierarchy.
type Permission string

const (
	PermissionUsersRead         Permission = "users.read"
	PermissionUsersBan          Permission = "users.ban"
	PermissionUsersDelete       Permission = "users.delete"
	PermissionUsersRestore      Permission = "users.restore"
	PermissionRolesManage       Permission = "roles.manage"
	PermissionInventoryManage   Permission = "inventory.manage"
	PermissionClaimsReview      Permission = "claims.review"
	PermissionHandoversComplete Permission = "handovers.complete"
	PermissionTicketsRespond    Permission = "tickets.respond"
	PermissionSystemConfigure   Permission = "system.configure"
	PermissionAuditRead         Permission = "audit.read"
	PermissionStatisticsRead    Permission = "statistics.read"
	PermissionContentModerate   Permission = "content.moderate"
)

func HasPermission(role Role, permission Permission) bool {
	switch role {
	case RoleAdmin:
		switch permission {
		case PermissionUsersRead, PermissionUsersBan, PermissionUsersDelete, PermissionUsersRestore,
			PermissionRolesManage, PermissionSystemConfigure, PermissionAuditRead,
			PermissionStatisticsRead, PermissionContentModerate:
			return true
		}
	case RoleStaff:
		switch permission {
		case PermissionInventoryManage, PermissionClaimsReview, PermissionHandoversComplete, PermissionTicketsRespond:
			return true
		}
	}
	return false
}
