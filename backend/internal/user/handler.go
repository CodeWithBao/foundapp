package user

import (
	"net/http"

	"unifind-dntu/internal/middleware"
	"unifind-dntu/internal/models"
	"unifind-dntu/pkg/response"

	"github.com/gin-gonic/gin"
)

type UserHandler struct {
	userService UserService
}

func NewUserHandler(userService UserService) *UserHandler {
	return &UserHandler{userService: userService}
}

func (h *UserHandler) GetAllUsers(c *gin.Context) {
	users, err := h.userService.GetAllUsers()
	if err != nil {
		response.Error(c, http.StatusInternalServerError, err.Error())
		return
	}
	response.Success(c, http.StatusOK, "Users retrieved", users)
}

func (h *UserHandler) UpdateProfile(c *gin.Context) {
	userIDVal, exists := c.Get("user_id")
	if !exists {
		response.Error(c, http.StatusUnauthorized, "Unauthorized")
		return
	}

	var dto UpdateProfileDTO
	if err := c.ShouldBindJSON(&dto); err != nil {
		response.Error(c, http.StatusBadRequest, err.Error())
		return
	}

	userID := userIDVal.(uint)
	updatedUser, err := h.userService.UpdateProfile(userID, dto)
	if err != nil {
		response.Error(c, http.StatusBadRequest, err.Error())
		return
	}

	response.Success(c, http.StatusOK, "Profile updated successfully", updatedUser)
}

func (h *UserHandler) RegisterRoutes(r *gin.RouterGroup, authMiddleware gin.HandlerFunc, requireStaffOrAdmin gin.HandlerFunc) {
	usersGroup := r.Group("/users")
	{
		if requireStaffOrAdmin != nil {
			usersGroup.GET("", authMiddleware, middleware.RequirePermission(models.PermissionInventoryManage), requireStaffOrAdmin, h.GetAllUsers)
		} else {
			usersGroup.GET("", authMiddleware, middleware.RequirePermission(models.PermissionInventoryManage), h.GetAllUsers)
		}
		usersGroup.PUT("/profile", authMiddleware, h.UpdateProfile)
	}
}
