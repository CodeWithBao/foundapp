package ticket

import (
	"encoding/json"
	"fmt"
	"github.com/gin-gonic/gin"
	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"unifind-dntu/internal/models"
)

func TestTicketCommittedReplayAndConcurrency(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(filepath.Join(t.TempDir(), "tickets.db")), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, _ := db.DB()
	sqlDB.SetMaxOpenConns(1)
	t.Cleanup(func() { sqlDB.Close() })
	if err := db.AutoMigrate(&models.User{}, &models.SupportTicket{}, &models.SupportTicketMessage{}); err != nil {
		t.Fatal(err)
	}
	for i := 1; i <= 2; i++ {
		if err := db.Create(&models.User{ID: uint(i), Name: "Fixture", Email: fmt.Sprintf("%d@test", i), Status: "ACTIVE", Role: models.RoleUser}).Error; err != nil {
			t.Fatal(err)
		}
	}
	router := gin.New()
	NewHandler(db).RegisterRoutes(router.Group(""), func(c *gin.Context) {
		id := uint(1)
		if c.GetHeader("X-Test-Actor") == "2" {
			id = 2
		}
		c.Set("user_id", id)
	})
	request := func(path, body string, actor int) *httptest.ResponseRecorder {
		req := httptest.NewRequest("POST", path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Test-Actor", fmt.Sprint(actor))
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)
		return w
	}
	body := `{"topic":"Help","initialMessage":"first","client_request_id":"create-1"}`
	first := request("/tickets", body, 1)
	if first.Code != 201 {
		t.Fatal(first.Body.String())
	}
	var envelope struct {
		Data models.SupportTicket `json:"data"`
	}
	if err := json.Unmarshal(first.Body.Bytes(), &envelope); err != nil {
		t.Fatal(err)
	}
	id := envelope.Data.ID
	// Deliberately discard first response and manually retry after commit.
	second := request("/tickets", body, 1)
	if second.Code != 201 {
		t.Fatal(second.Body.String())
	}
	var replay struct {
		Data models.SupportTicket `json:"data"`
	}
	json.Unmarshal(second.Body.Bytes(), &replay)
	if replay.Data.ID != id {
		t.Fatal("replay created a new ticket")
	}
	if got := request("/tickets", strings.Replace(body, "Help", "Changed", 1), 1); got.Code != 409 {
		t.Fatalf("conflicting reuse %d", got.Code)
	}
	if got := request("/tickets", body, 2); got.Code != 201 {
		t.Fatalf("actor isolation %d", got.Code)
	}
	var wg sync.WaitGroup
	codes := make(chan int, 12)
	for i := 0; i < 12; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			codes <- request("/tickets/"+id+"/messages", `{"text":"reply","client_request_id":"reply-1"}`, 1).Code
		}()
	}
	wg.Wait()
	close(codes)
	for code := range codes {
		if code != 200 {
			t.Fatalf("concurrent reply %d", code)
		}
	}
	if got := request("/tickets/"+id+"/messages", `{"text":"different","client_request_id":"reply-1"}`, 1); got.Code != 409 {
		t.Fatalf("message conflict %d", got.Code)
	}
	var count int64
	db.Model(&models.SupportTicketMessage{}).Where("ticket_id = ?", id).Count(&count)
	if count != 2 {
		t.Fatalf("duplicate messages: %d", count)
	}
	var message models.SupportTicketMessage
	db.Where("client_request_id = ?", "reply-1").First(&message)
	if message.SenderID == nil || *message.SenderID != 1 {
		t.Fatal("new message lacks real sender")
	}
	// Current permissions still apply to replay attempts after ownership changes.
	if got := request("/tickets/"+id+"/messages", `{"text":"reply","client_request_id":"reply-1"}`, 2); got.Code != 403 {
		t.Fatalf("privacy replay %d", got.Code)
	}
}
