package upload

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"io"
	"mime/multipart"
	"net/http"
	"path/filepath"
	"strings"

	"unifind-dntu/internal/idempotency"
	"unifind-dntu/internal/middleware"
	"unifind-dntu/internal/models"
	"unifind-dntu/pkg/response"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

const maxImageSize int64 = 10 << 20

var allowedImageTypes = map[string]bool{
	"image/jpeg": true,
	"image/png":  true,
	"image/webp": true,
}

type Handler struct {
	db *gorm.DB
}

func NewHandler(db *gorm.DB) *Handler {
	return &Handler{db: db}
}

func randomID() (string, error) {
	buf := make([]byte, 16)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return hex.EncodeToString(buf), nil
}

func safeFileName(header *multipart.FileHeader) string {
	name := filepath.Base(strings.TrimSpace(header.Filename))
	if name == "." || name == "" {
		return "item-image"
	}
	if len(name) > 255 {
		return name[len(name)-255:]
	}
	return name
}

func detectSupportedImage(data []byte) (string, bool) {
	contentType := http.DetectContentType(data)
	return contentType, allowedImageTypes[contentType]
}

func (h *Handler) Upload(c *gin.Context) {
	userIDValue, exists := c.Get("user_id")
	if !exists {
		response.Error(c, http.StatusUnauthorized, "Unauthorized")
		return
	}

	header, err := c.FormFile("image")
	if err != nil {
		response.Error(c, http.StatusBadRequest, "Vui lòng chọn một tệp ảnh")
		return
	}
	if header.Size <= 0 || header.Size > maxImageSize {
		response.Error(c, http.StatusRequestEntityTooLarge, "Ảnh phải có dung lượng không quá 10 MB")
		return
	}

	file, err := header.Open()
	if err != nil {
		response.Error(c, http.StatusBadRequest, "Không thể đọc tệp ảnh")
		return
	}
	defer file.Close()

	data, err := io.ReadAll(io.LimitReader(file, maxImageSize+1))
	if err != nil || int64(len(data)) > maxImageSize {
		response.Error(c, http.StatusRequestEntityTooLarge, "Ảnh phải có dung lượng không quá 10 MB")
		return
	}
	contentType, supported := detectSupportedImage(data)
	if !supported {
		response.Error(c, http.StatusUnsupportedMediaType, "Định dạng ảnh không được hỗ trợ. Vui lòng dùng JPG, PNG hoặc WebP")
		return
	}

	id, err := randomID()
	if err != nil {
		response.Error(c, http.StatusInternalServerError, "Không thể tạo mã ảnh")
		return
	}
	uploaded := models.UploadedImage{
		ID:          id,
		UserID:      userIDValue.(uint),
		ContentType: contentType,
		FileName:    safeFileName(header),
		Size:        int64(len(data)),
		Data:        data,
	}
	key, err := idempotency.Key(c.GetHeader("Idempotency-Key"), c.PostForm("client_request_id"))
	if err != nil {
		response.Error(c, 400, err.Error())
		return
	}
	uploaded.ClientRequestID = idempotency.Pointer(key)
	uploaded.RequestDigest = idempotency.Digest(struct {
		MIME  string
		Bytes []byte
	}{contentType, data})
	err = h.db.Transaction(func(tx *gorm.DB) error {
		if key != "" {
			if err := idempotency.Actor(tx, uploaded.UserID); err != nil {
				return err
			}
			var existing models.UploadedImage
			err := tx.Where("user_id = ? AND client_request_id = ?", uploaded.UserID, key).First(&existing).Error
			if err == nil {
				if existing.RequestDigest != uploaded.RequestDigest {
					return idempotency.ErrConflict
				}
				uploaded = existing
				return nil
			}
			if !errors.Is(err, gorm.ErrRecordNotFound) {
				return err
			}
		}
		return tx.Create(&uploaded).Error
	})
	if err != nil {
		response.Error(c, idempotency.Status(err, http.StatusInternalServerError), "Không thể lưu ảnh: "+err.Error())
		return
	}

	response.Success(c, http.StatusCreated, "Image uploaded successfully", gin.H{
		"id":           uploaded.ID,
		"url":          "/api/v1/uploads/" + uploaded.ID,
		"content_type": uploaded.ContentType,
		"size":         uploaded.Size,
	})
}

func (h *Handler) Get(c *gin.Context) {
	var image models.UploadedImage
	if err := h.db.First(&image, "id = ?", c.Param("id")).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			c.Status(http.StatusNotFound)
			return
		}
		c.Status(http.StatusInternalServerError)
		return
	}
	// Only images attached to visible posts are public; unlinked uploads may be claim proof.
	var publicCount int64
	url := "/api/v1/uploads/" + image.ID
	if err := h.db.Model(&models.ItemImage{}).Joins("JOIN items ON items.id = item_images.item_id").
		Where("item_images.image_url = ? AND items.is_hidden = ? AND items.deleted_at IS NULL", url, false).
		Count(&publicCount).Error; err != nil {
		c.Status(http.StatusInternalServerError)
		return
	}
	id, _ := c.Get("user_id")
	viewerID, _ := id.(uint)
	roleValue, _ := c.Get("role")
	role, _ := roleValue.(models.Role)
	// Claim and handover proof stay private even when attached to a public post.
	retained, isRecipient, err := evidenceReferences(h.db, url, viewerID)
	if err != nil {
		c.Status(http.StatusInternalServerError)
		return
	}
	if publicCount == 0 || retained {
		canReview := models.HasPermission(role, models.PermissionClaimsReview) || models.HasPermission(role, models.PermissionHandoversComplete)
		if viewerID == 0 || (viewerID != image.UserID && !canReview && !isRecipient) {
			c.Status(http.StatusForbidden)
			return
		}
	}
	c.Header("Cache-Control", "private, no-store")
	c.Header("Content-Disposition", "inline")
	c.Data(http.StatusOK, image.ContentType, image.Data)
}

// evidenceReferences also backs deletion retention, including finalized/rejected claims.
func evidenceReferences(db *gorm.DB, url string, viewerID uint) (retained, recipient bool, err error) {
	if db.Migrator().HasTable(&models.ClaimEvidence{}) {
		var count int64
		if err = db.Model(&models.ClaimEvidence{}).Where("image_url = ?", url).Count(&count).Error; err != nil {
			return
		}
		retained = count > 0
		if retained && viewerID > 0 {
			err = db.Model(&models.ClaimEvidence{}).Joins("JOIN claims ON claims.id = claim_evidences.claim_id").
				Where("claim_evidences.image_url = ? AND claims.claimant_id = ?", url, viewerID).Count(&count).Error
			if err != nil {
				return
			}
			recipient = count > 0
		}
	}
	if db.Migrator().HasTable(&models.HandoverRecord{}) {
		var records []models.HandoverRecord
		err = db.Select("recipient_id", "evidence_image", "evidence_images").
			Where("evidence_image = ? OR evidence_images LIKE ?", url, "%\""+url+"\"%").Find(&records).Error
		if err != nil {
			return
		}
		for _, record := range records {
			linked := record.EvidenceImage == url
			for _, evidence := range record.EvidenceImages {
				linked = linked || evidence == url
			}
			if linked {
				retained = true
				recipient = recipient || (viewerID > 0 && viewerID == record.RecipientID)
			}
		}
	}
	return
}

func (h *Handler) Delete(c *gin.Context) {
	userIDValue, exists := c.Get("user_id")
	if !exists {
		response.Error(c, http.StatusUnauthorized, "Unauthorized")
		return
	}
	var image models.UploadedImage
	if err := h.db.Select("id", "user_id").Where("id = ? AND user_id = ?", c.Param("id"), userIDValue.(uint)).First(&image).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			response.Error(c, http.StatusNotFound, "Không tìm thấy ảnh")
		} else {
			response.Error(c, http.StatusInternalServerError, "Không thể xóa ảnh")
		}
		return
	}
	retained, _, err := evidenceReferences(h.db, "/api/v1/uploads/"+image.ID, 0)
	if err != nil {
		response.Error(c, http.StatusInternalServerError, "Không thể kiểm tra ảnh minh chứng")
		return
	}
	if retained {
		response.Error(c, http.StatusConflict, "Ảnh minh chứng nhận đồ hoặc bàn giao phải được lưu giữ")
		return
	}
    // Explicit successful deletion ends this resource's idempotency lifetime.
    // A later POST reusing its former key may create a new image; ordinary
    // uncertain POST retries before deletion still resolve to the original row.
	if err := h.db.Delete(&image).Error; err != nil {
		response.Error(c, http.StatusInternalServerError, "Không thể xóa ảnh")
		return
	}
	response.Success(c, http.StatusOK, "Image deleted successfully", nil)
}

func (h *Handler) RegisterRoutes(r *gin.RouterGroup, authMiddleware gin.HandlerFunc, uploadRateLimit gin.HandlerFunc) {
	uploads := r.Group("/uploads")
	uploads.GET("/:id", middleware.OptionalAuth(h.db), h.Get)
	if uploadRateLimit != nil {
		uploads.POST("", authMiddleware, uploadRateLimit, h.Upload)
	} else {
		uploads.POST("", authMiddleware, h.Upload)
	}
	uploads.DELETE("/:id", authMiddleware, h.Delete)
}
