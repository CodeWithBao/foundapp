package ticket

import (
	"errors"
	"net/http"
	"strings"
	"time"

	"gorm.io/gorm/clause"
	"unifind-dntu/internal/idempotency"
	"unifind-dntu/internal/models"
	"unifind-dntu/pkg/response"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"gorm.io/gorm"
)

type Handler struct{ db *gorm.DB }

func NewHandler(db *gorm.DB) *Handler { return &Handler{db: db} }
func (h *Handler) RegisterRoutes(r *gin.RouterGroup, auth gin.HandlerFunc) {
	g := r.Group("/tickets", auth)
	g.GET("", h.list)
	g.POST("", h.create)
	g.GET("/:id", h.get)
	g.POST("/:id/messages", h.message)
	g.PUT("/:id/status", h.status)
	g.PUT("/:id/read", h.read)
}
func (h *Handler) actor(c *gin.Context) (*models.User, bool) {
	id, ok := c.Get("user_id")
	if !ok {
		response.Error(c, 401, "Unauthorized")
		return nil, false
	}
	var u models.User
	if h.db.First(&u, id).Error != nil || u.Status != "ACTIVE" {
		response.Error(c, 403, "Access denied")
		return nil, false
	}
	return &u, true
}
func privileged(u *models.User) bool {
	return models.HasPermission(u.Role, models.PermissionTicketsRespond)
}
func (h *Handler) load(c *gin.Context, u *models.User) (*models.SupportTicket, bool) {
	var t models.SupportTicket
	err := h.db.Preload("Messages", func(db *gorm.DB) *gorm.DB { return db.Order("id ASC") }).First(&t, "id = ?", c.Param("id")).Error
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			response.Error(c, 404, "Ticket not found")
		} else {
			response.Error(c, 500, "Cannot load ticket")
		}
		return nil, false
	}
	if !privileged(u) && t.UserID != u.ID {
		response.Error(c, 403, "Access denied")
		return nil, false
	}
	return &t, true
}
func (h *Handler) list(c *gin.Context) {
	u, ok := h.actor(c)
	if !ok {
		return
	}
	q := h.db.Model(&models.SupportTicket{}).Preload("Messages", func(db *gorm.DB) *gorm.DB { return db.Order("id ASC") })
	if !privileged(u) {
		q = q.Where("user_id = ?", u.ID)
	}
	if s := c.Query("status"); s != "" && s != "all" {
		q = q.Where("status = ?", s)
	}
	var ts []models.SupportTicket
	if q.Order("updated_at DESC").Find(&ts).Error != nil {
		response.Error(c, 500, "Cannot load tickets")
		return
	}
	response.Success(c, 200, "Tickets retrieved", ts)
}
func (h *Handler) get(c *gin.Context) {
	u, ok := h.actor(c)
	if !ok {
		return
	}
	t, ok := h.load(c, u)
	if ok {
		response.Success(c, 200, "Ticket retrieved", t)
	}
}
func (h *Handler) create(c *gin.Context) {
	u, ok := h.actor(c)
	if !ok {
		return
	}
	var dto struct {
		ClientRequestID string `json:"client_request_id"`
		Topic           string `json:"topic"`
		InitialMessage  string `json:"initialMessage"`
	}
	if c.ShouldBindJSON(&dto) != nil || len(strings.TrimSpace(dto.Topic)) == 0 || len(dto.Topic) > 200 || len(dto.InitialMessage) > 5000 {
		response.Error(c, 400, "Invalid ticket content")
		return
	}
	key, err := idempotency.Key(c.GetHeader("Idempotency-Key"), dto.ClientRequestID)
	if err != nil {
		response.Error(c, 400, err.Error())
		return
	}
	now := time.Now()
	t := models.SupportTicket{ID: "TK-" + uuid.NewString(), UserID: u.ID, UserName: u.Name, UserEmail: u.Email, UserRole: strings.ToLower(string(u.Role)), Topic: strings.TrimSpace(dto.Topic), Status: "OPEN", UnreadByStaff: true, UnreadByAdmin: true, CreatedAt: now, UpdatedAt: now, Messages: []models.SupportTicketMessage{}}
	if text := strings.TrimSpace(dto.InitialMessage); text != "" {
		t.Messages = append(t.Messages, models.SupportTicketMessage{SenderID: &u.ID, Sender: "user", SenderName: u.Name, Text: text, Time: now})
	}
	t.ClientRequestID = idempotency.Pointer(key)
	t.RequestDigest = idempotency.Digest([]string{strings.TrimSpace(dto.Topic), strings.TrimSpace(dto.InitialMessage)})
	err = h.db.Transaction(func(tx *gorm.DB) error {
		if key != "" {
			if err := idempotency.Actor(tx, u.ID); err != nil {
				return err
			}
			var old models.SupportTicket
			err := tx.Preload("Messages").Where("user_id = ? AND client_request_id = ?", u.ID, key).First(&old).Error
			if err == nil {
				if old.RequestDigest != t.RequestDigest {
					return idempotency.ErrConflict
				}
				t = old
				return nil
			}
			if !errors.Is(err, gorm.ErrRecordNotFound) {
				return err
			}
		}
		return tx.Create(&t).Error
	})
	if err != nil {
		response.Error(c, idempotency.Status(err, 500), "Cannot create ticket")
		return
	}
	response.Success(c, http.StatusCreated, "Ticket created", t)
}
func (h *Handler) message(c *gin.Context) {
	u, ok := h.actor(c)
	if !ok {
		return
	}
	t, ok := h.load(c, u)
	if !ok {
		return
	}
	var dto struct {
		ClientRequestID string `json:"client_request_id"`
		Text            string `json:"text"`
	}
	if c.ShouldBindJSON(&dto) != nil || strings.TrimSpace(dto.Text) == "" || len(dto.Text) > 5000 {
		response.Error(c, 400, "Invalid message")
		return
	}
	key, err := idempotency.Key(c.GetHeader("Idempotency-Key"), dto.ClientRequestID)
	if err != nil {
		response.Error(c, 400, err.Error())
		return
	}
	sender := "user"
	if privileged(u) && u.ID != t.UserID {
		sender = "staff"
	}
	m := models.SupportTicketMessage{SenderID: &u.ID, ClientRequestID: idempotency.Pointer(key), RequestDigest: idempotency.Digest([]string{t.ID, strings.TrimSpace(dto.Text)}), TicketID: t.ID, Sender: sender, SenderName: u.Name, Text: strings.TrimSpace(dto.Text), Time: time.Now()}
	changes := map[string]interface{}{"updated_at": m.Time}
	if privileged(u) && u.ID != t.UserID {
		changes["unread_by_user"] = true
	} else {
		changes["unread_by_staff"] = true
		changes["unread_by_admin"] = true
	}
	err = h.db.Transaction(func(tx *gorm.DB) error {
		if key != "" {
			if err := idempotency.Actor(tx, u.ID); err != nil {
				return err
			}
			var old models.SupportTicketMessage
			err := tx.Where("sender_id = ? AND client_request_id = ?", u.ID, key).First(&old).Error
			if err == nil {
				if old.RequestDigest != m.RequestDigest {
					return idempotency.ErrConflict
				}
				return nil
			}
			if !errors.Is(err, gorm.ErrRecordNotFound) {
				return err
			}
		}
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(t, "id = ?", t.ID).Error; err != nil {
			return err
		}
		if t.Status == "CLOSED" || t.Status == "RESOLVED" {
			return idempotency.ErrConflict
		}
		if err := tx.Create(&m).Error; err != nil {
			return err
		}
		return tx.Model(t).Updates(changes).Error
	})
	if err != nil {
		response.Error(c, idempotency.Status(err, 500), "Cannot save message")
		return
	}
	h.get(c)
}
func (h *Handler) status(c *gin.Context) {
	u, ok := h.actor(c)
	if !ok {
		return
	}
	t, ok := h.load(c, u)
	if !ok {
		return
	}
	var dto struct {
		Status string `json:"status"`
	}
	if c.ShouldBindJSON(&dto) != nil {
		response.Error(c, 400, "Invalid status")
		return
	}
	if !privileged(u) && dto.Status != "RESOLVED" && dto.Status != "CLOSED" {
		response.Error(c, 403, "Access denied")
		return
	}
	switch dto.Status {
	case "OPEN", "IN_PROGRESS", "RESOLVED", "CLOSED":
	default:
		response.Error(c, 400, "Invalid status")
		return
	}
	changes := map[string]interface{}{"status": dto.Status, "updated_at": time.Now()}
	if privileged(u) && u.ID != t.UserID {
		changes["unread_by_user"] = true
	} else {
		changes["unread_by_staff"] = true
		changes["unread_by_admin"] = true
	}
	if h.db.Model(t).Updates(changes).Error != nil {
		response.Error(c, 500, "Cannot update ticket")
		return
	}
	h.get(c)
}
func (h *Handler) read(c *gin.Context) {
	u, ok := h.actor(c)
	if !ok {
		return
	}
	t, ok := h.load(c, u)
	if !ok {
		return
	}
	column := "unread_by_user"
	if privileged(u) && u.ID != t.UserID {
		column = "unread_by_staff"
	}
	if h.db.Model(t).UpdateColumn(column, false).Error != nil {
		response.Error(c, 500, "Cannot mark ticket read")
		return
	}
	response.Success(c, 200, "Ticket read", nil)
}
