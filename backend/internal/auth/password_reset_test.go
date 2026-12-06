package auth

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"golang.org/x/crypto/bcrypt"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
	"unifind-dntu/internal/models"
)

type captureResetSender struct {
	to, token string
	err       error
	calls     int
}

func (s *captureResetSender) SendPasswordReset(ctx context.Context, to, token string) error {
	s.calls++
	s.to = to
	s.token = token
	return s.err
}
func resetRouter(service AuthService) *gin.Engine {
	gin.SetMode(gin.TestMode)
	r := gin.New()
	NewAuthHandler(service).RegisterRoutes(r.Group("/api/v1"), func(c *gin.Context) { c.Next() }, nil)
	return r
}
func resetPost(t *testing.T, r http.Handler, endpoint string, body interface{}) *httptest.ResponseRecorder {
	t.Helper()
	payload, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, "/api/v1/auth/password-reset/"+endpoint, bytes.NewReader(payload))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)
	return w
}
func TestResetRequestGenericResponseAndHashOnlyStorageNoLogLeak(t *testing.T) {
	db := testAuthDB(t)
	user := localAccount(t, db)
	sub := "google-sub"
	for _, account := range []models.User{
		{Name: "Google", Email: "google@example.test", GoogleSub: &sub, AuthProvider: "GOOGLE", Status: "ACTIVE"},
		{Name: "Banned", Email: "banned@example.test", PasswordHash: user.PasswordHash, AuthProvider: "LOCAL", Status: "BANNED"},
	} {
		if err := db.Create(&account).Error; err != nil {
			t.Fatal(err)
		}
	}
	var logs bytes.Buffer
	db.Logger = logger.New(log.New(&logs, "", 0), logger.Config{LogLevel: logger.Info})
	sender := &captureResetSender{}
	r := resetRouter(NewAuthServiceWithResetSender(NewUserRepository(db), sender))
	var expected string
	for _, email := range []string{user.Email, "missing@example.test", "google@example.test", "banned@example.test"} {
		w := resetPost(t, r, "request", PasswordResetRequestDTO{Email: email})
		if w.Code != 200 {
			t.Fatalf("request %s: %d %s", email, w.Code, w.Body)
		}
		if expected == "" {
			expected = w.Body.String()
		} else if expected != w.Body.String() {
			t.Fatal("account enumeration via response")
		}
	}
	if sender.calls != 1 || sender.to != user.Email || len(sender.token) != 43 {
		t.Fatalf("delivery mismatch: calls=%d token length=%d", sender.calls, len(sender.token))
	}
	if strings.Contains(expected, sender.token) || strings.Contains(logs.String(), sender.token) {
		t.Fatal("plaintext reset token leaked")
	}
	var tokens []models.PasswordResetToken
	if err := db.Find(&tokens).Error; err != nil {
		t.Fatal(err)
	}
	if len(tokens) != 1 || tokens[0].TokenHash != resetDigest(sender.token) || tokens[0].TokenHash == sender.token || len(tokens[0].TokenHash) != 64 || tokens[0].ConsumedAt != nil {
		t.Fatalf("unsafe token storage: %+v", tokens)
	}
	if tokens[0].ExpiresAt.Sub(tokens[0].CreatedAt) != 30*time.Minute {
		t.Fatal("incorrect expiry")
	}
}
func TestResetDisabledAndDeliveryFailureDoNotLeakAccountsOrTokens(t *testing.T) {
	db := testAuthDB(t)
	user := localAccount(t, db)
	r := resetRouter(NewAuthServiceWithResetSender(NewUserRepository(db), nil))
	for _, email := range []string{user.Email, "missing@example.test"} {
		w := resetPost(t, r, "request", PasswordResetRequestDTO{Email: email})
		if w.Code != 503 {
			t.Fatalf("disabled delivery returned %d", w.Code)
		}
	}
	sender := &captureResetSender{err: errors.New("private transport details")}
	r = resetRouter(NewAuthServiceWithResetSender(NewUserRepository(db), sender))
	w := resetPost(t, r, "request", PasswordResetRequestDTO{Email: user.Email})
	if w.Code != 200 || strings.Contains(w.Body.String(), "private") || strings.Contains(w.Body.String(), sender.token) {
		t.Fatalf("delivery error leaked: %d %s", w.Code, w.Body)
	}
	var count int64
	if err := db.Model(&models.PasswordResetToken{}).Count(&count).Error; err != nil || count != 0 {
		t.Fatalf("undelivered token retained: %d %v", count, err)
	}
}
func TestResetConfirmationAcrossOriginsSingleUseRevokesAllSessionsAndAudits(t *testing.T) {
	db := testAuthDB(t)
	user := localAccount(t, db)
	sender := &captureResetSender{}
	a := NewAuthServiceWithResetSender(NewUserRepository(db), sender)
	b := NewAuthServiceWithResetSender(NewUserRepository(db.Session(&gorm.Session{NewDB: true})), nil)
	if err := a.RequestPasswordReset(t.Context(), PasswordResetRequestDTO{Email: user.Email}); err != nil {
		t.Fatal(err)
	}
	first := sender.token
	if err := a.RequestPasswordReset(t.Context(), PasswordResetRequestDTO{Email: user.Email}); err != nil {
		t.Fatal(err)
	}
	second := sender.token
	if first == second {
		t.Fatal("reset tokens are predictable/reused")
	}
	if err := b.ConfirmPasswordReset(t.Context(), PasswordResetConfirmDTO{Token: first, NewPassword: "updated-password-safe"}); err != nil {
		t.Fatal(err)
	}
	fresh, err := NewUserRepository(db).FindByID(user.ID)
	if err != nil {
		t.Fatal(err)
	}
	if fresh.SessionVersion != user.SessionVersion+1 || bcrypt.CompareHashAndPassword([]byte(fresh.PasswordHash), []byte("updated-password-safe")) != nil {
		t.Fatal("password or generation not changed")
	}
	for _, token := range []string{first, second} {
		if err := a.ConfirmPasswordReset(t.Context(), PasswordResetConfirmDTO{Token: token, NewPassword: "attacker-overwrite-safe"}); !errors.Is(err, ErrInvalidResetToken) {
			t.Fatalf("reused/old-generation token accepted: %v", err)
		}
	}
	var record models.PasswordResetToken
	if err := db.Where("token_hash = ?", resetDigest(first)).First(&record).Error; err != nil {
		t.Fatal(err)
	}
	if record.ConsumedAt == nil {
		t.Fatal("token was not consumed")
	}
	var audits []models.AuditLog
	if err := db.Find(&audits).Error; err != nil {
		t.Fatal(err)
	}
	if len(audits) != 1 || audits[0].Action != "PASSWORD_RESET" || strings.Contains(audits[0].Description, first) {
		t.Fatal("incorrect reset audit")
	}
}
func TestResetExpiredUnknownWrongAndGoogleTokensRejected(t *testing.T) {
	for _, scenario := range []string{"expired", "unknown", "altered", "google", "banned", "archived", "version"} {
		t.Run(scenario, func(t *testing.T) {
			db := testAuthDB(t)
			user := localAccount(t, db)
			sender := &captureResetSender{}
			repo := NewUserRepository(db)
			svc := NewAuthServiceWithResetSender(repo, sender)
			if err := svc.RequestPasswordReset(t.Context(), PasswordResetRequestDTO{Email: user.Email}); err != nil {
				t.Fatal(err)
			}
			token := sender.token
			var err error
			switch scenario {
			case "expired":
				err = db.Model(&models.PasswordResetToken{}).Where("user_id = ?", user.ID).Update("expires_at", time.Now().UTC().Add(-time.Minute)).Error
			case "unknown":
				token = strings.Repeat("A", 43)
			case "altered":
				token = "!" + token[1:]
			case "google":
				err = db.Model(&user).Updates(map[string]interface{}{"auth_provider": "GOOGLE", "password_hash": ""}).Error
			case "banned":
				err = db.Model(&user).Update("status", "BANNED").Error
			case "archived":
				err = db.Delete(&user).Error
			case "version":
				err = db.Model(&user).Update("session_version", 1).Error
			}
			if err != nil {
				t.Fatal(err)
			}
			if err := svc.ConfirmPasswordReset(t.Context(), PasswordResetConfirmDTO{Token: token, NewPassword: "new-password-safe"}); !errors.Is(err, ErrInvalidResetToken) {
				t.Fatalf("invalid reset accepted: %v", err)
			}
			var fresh models.User
			if err := db.Unscoped().First(&fresh, user.ID).Error; err != nil {
				t.Fatal(err)
			}
			if fresh.PasswordHash != user.PasswordHash && scenario != "google" {
				t.Fatal("invalid reset changed password")
			}
			if scenario == "google" && fresh.PasswordHash != "" {
				t.Fatal("Google-only user acquired local password")
			}
		})
	}
}
func TestResetAtomicityRollsBackConsumptionAndPasswordWhenAuditFails(t *testing.T) {
	db := testAuthDB(t)
	user := localAccount(t, db)
	sender := &captureResetSender{}
	svc := NewAuthServiceWithResetSender(NewUserRepository(db), sender)
	if err := svc.RequestPasswordReset(t.Context(), PasswordResetRequestDTO{Email: user.Email}); err != nil {
		t.Fatal(err)
	}
	if err := db.Migrator().DropTable(&models.AuditLog{}); err != nil {
		t.Fatal(err)
	}
	w := resetPost(t, resetRouter(svc), "confirm", PasswordResetConfirmDTO{Token: sender.token, NewPassword: "new-password-safe"})
	if w.Code != 503 || strings.Contains(w.Body.String(), sender.token) {
		t.Fatal(w.Code, w.Body)
	}
	var fresh models.User
	if err := db.First(&fresh, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	var record models.PasswordResetToken
	if err := db.First(&record).Error; err != nil {
		t.Fatal(err)
	}
	if fresh.PasswordHash != user.PasswordHash || fresh.SessionVersion != user.SessionVersion || record.ConsumedAt != nil {
		t.Fatal("non-atomic reset committed")
	}
}
func TestConcurrentResetOnlyOneCanConsume(t *testing.T) {
	db := testAuthDB(t)
	user := localAccount(t, db)
	sender := &captureResetSender{}
	svc := NewAuthServiceWithResetSender(NewUserRepository(db), sender)
	if err := svc.RequestPasswordReset(t.Context(), PasswordResetRequestDTO{Email: user.Email}); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	results := make(chan error, 2)
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			results <- svc.ConfirmPasswordReset(context.Background(), PasswordResetConfirmDTO{Token: sender.token, NewPassword: "new-password-safe"})
		}()
	}
	wg.Wait()
	close(results)
	success := 0
	invalid := 0
	for err := range results {
		if err == nil {
			success++
		} else if errors.Is(err, ErrInvalidResetToken) {
			invalid++
		} else {
			t.Fatal(err)
		}
	}
	if success != 1 || invalid != 1 {
		t.Fatalf("success=%d invalid=%d", success, invalid)
	}
}
func TestResetConfiguredAdapterRejectsUnsafeOrIncompleteConfig(t *testing.T) {
	for _, key := range []string{"RESET_SMTP_HOST", "RESET_SMTP_PORT", "RESET_SMTP_USER", "RESET_SMTP_PASSWORD", "RESET_SMTP_FROM", "RESET_PUBLIC_URL"} {
		t.Setenv(key, "")
	}
	if resetMailSenderFromEnv() != nil {
		t.Fatal("missing reset config enabled delivery")
	}
	t.Setenv("RESET_SMTP_HOST", "smtp.example.test")
	t.Setenv("RESET_SMTP_PORT", "465")
	t.Setenv("RESET_SMTP_USER", "sender")
	t.Setenv("RESET_SMTP_PASSWORD", "test-only-password")
	t.Setenv("RESET_SMTP_FROM", "noreply@example.test")
	t.Setenv("RESET_PUBLIC_URL", "https://example.test/reset-password")
	if resetMailSenderFromEnv() == nil {
		t.Fatal("valid explicit config rejected")
	}
	for _, url := range []string{"http://example.test/reset-password", "https://user:pass@example.test/reset", "https://example.test/reset?next=evil", "https://example.test/reset#secret", "//example.test/reset"} {
		t.Setenv("RESET_PUBLIC_URL", url)
		if resetMailSenderFromEnv() != nil {
			t.Fatal("unsafe reset URL accepted")
		}
	}
}
func TestResetRequestDatabaseErrorReturns503AndNoToken(t *testing.T) {
	db := testAuthDB(t)
	user := localAccount(t, db)
	sender := &captureResetSender{}
	if err := db.Migrator().DropTable(&models.PasswordResetToken{}); err != nil {
		t.Fatal(err)
	}
	w := resetPost(t, resetRouter(NewAuthServiceWithResetSender(NewUserRepository(db), sender)), "request", PasswordResetRequestDTO{Email: user.Email})
	if w.Code != 503 || sender.calls != 0 || strings.Contains(w.Body.String(), "password_reset_tokens") {
		t.Fatalf("unsafe error: %d %s", w.Code, w.Body)
	}
}
