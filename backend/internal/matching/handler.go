package matching

import (
	"errors"
	"net/http"
	"strconv"

	"unifind-dntu/internal/models"
	"unifind-dntu/pkg/response"

	"gorm.io/gorm"

	"github.com/gin-gonic/gin"
)

type MatchingHandler struct {
	matchingService MatchingService
}

func NewMatchingHandler(matchingService MatchingService) *MatchingHandler {
	return &MatchingHandler{matchingService: matchingService}
}

func (h *MatchingHandler) GetUserMatches(c *gin.Context) {
	userIDVal, exists := c.Get("user_id")
	if !exists {
		response.Error(c, http.StatusUnauthorized, "Unauthorized")
		return
	}

	matches, err := h.matchingService.GetMatchesForUser(userIDVal.(uint))
	if err != nil {
		response.Error(c, http.StatusInternalServerError, err.Error())
		return
	}

	response.Success(c, http.StatusOK, "Matches retrieved successfully", publicMatches(matches))
}

func (h *MatchingHandler) GetItemMatches(c *gin.Context) {
	idStr := c.Param("id")
	id, err := strconv.ParseUint(idStr, 10, 32)
	if err != nil {
		response.Error(c, http.StatusBadRequest, "Invalid item ID")
		return
	}

	viewer, _ := c.Get("user_id")
	viewerID, _ := viewer.(uint)
	matches, err := h.matchingService.GetMatchesForItem(uint(id), viewerID)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			response.Error(c, http.StatusNotFound, "Item not available for matching")
		} else {
			response.Error(c, http.StatusServiceUnavailable, "Cannot load matches")
		}
		return
	}

	response.Success(c, http.StatusOK, "Item matches retrieved successfully", publicMatches(matches))
}

// Matching must not be an alternate account-directory or evidence endpoint.
func publicMatches(matches []MatchItemDTO) []MatchItemDTO {
	for i := range matches {
		for _, item := range []*models.Item{&matches[i].LostItem, &matches[i].FoundItem} {
			u := item.User
			item.User = models.User{ID: u.ID, Name: u.Name, Role: u.Role, Avatar: u.Avatar, AvatarURL: u.AvatarURL}
			item.DistinctFeatures = ""
			item.ImageFingerprint = ""
			item.CurrentStorageLocation = ""
			item.CustodyStatus = ""
		}
	}
	return matches
}

func (h *MatchingHandler) RegisterRoutes(r *gin.RouterGroup, authMiddleware gin.HandlerFunc) {
	matchesGroup := r.Group("/matches")
	{
		matchesGroup.GET("/user", authMiddleware, h.GetUserMatches)
		matchesGroup.GET("/item/:id", authMiddleware, h.GetItemMatches)
	}
}
