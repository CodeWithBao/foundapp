package upload

import (
	"bytes"
	"encoding/json"
	"github.com/gin-gonic/gin"
	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
	"mime/multipart"
	"net/http/httptest"
	"path/filepath"
	"sync"
	"testing"
	"unifind-dntu/internal/models"
)

func TestUploadBytesReplayAcrossMultipartBoundaries(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(filepath.Join(t.TempDir(), "upload.db")), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, _ := db.DB()
	sqlDB.SetMaxOpenConns(1)
	t.Cleanup(func() { sqlDB.Close() })
	if err := db.AutoMigrate(&models.User{}, &models.UploadedImage{}); err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.User{ID: 1, Name: "Fixture", Email: "fixture@test", Status: "ACTIVE", Role: models.RoleUser}).Error; err != nil {
		t.Fatal(err)
	}
	router := gin.New()
	router.POST("/uploads", func(c *gin.Context) { c.Set("user_id", uint(1)); NewHandler(db).Upload(c) })
	image := append([]byte{137, 80, 78, 71, 13, 10, 26, 10}, bytes.Repeat([]byte{0}, 80)...)
	request := func(data []byte, key, filename string) *httptest.ResponseRecorder {
		var b bytes.Buffer
		w := multipart.NewWriter(&b)
		part, _ := w.CreateFormFile("image", filename)
		part.Write(data)
		w.WriteField("client_request_id", key)
		w.Close()
		req := httptest.NewRequest("POST", "/uploads", &b)
		req.Header.Set("Content-Type", w.FormDataContentType())
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		return rec
	}
	first := request(image, "upload-1", "one.png")
	if first.Code != 201 {
		t.Fatal(first.Body.String())
	}
	var initial struct {
		Data struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	json.Unmarshal(first.Body.Bytes(), &initial)
	// Ignore committed first response; filename and random boundary are not content.
	var wg sync.WaitGroup
	responses := make(chan *httptest.ResponseRecorder, 8)
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() { defer wg.Done(); responses <- request(image, "upload-1", "renamed.png") }()
	}
	wg.Wait()
	close(responses)
	for response := range responses {
		var replay struct {
			Data struct {
				ID string `json:"id"`
			} `json:"data"`
		}
		json.Unmarshal(response.Body.Bytes(), &replay)
		if response.Code != 201 || replay.Data.ID != initial.Data.ID {
			t.Fatalf("replay %d: %s", response.Code, response.Body.String())
		}
	}
	changed := append(append([]byte{}, image...), 1)
	if got := request(changed, "upload-1", "one.png"); got.Code != 409 {
		t.Fatalf("digest conflict %d", got.Code)
	}
	if got := request(image, "unsafe key", "one.png"); got.Code != 400 {
		t.Fatalf("unsafe key %d", got.Code)
	}
	var count int64
	db.Model(&models.UploadedImage{}).Count(&count)
	if count != 1 {
		t.Fatalf("upload rows: %d", count)
	}
}
