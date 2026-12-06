package auth

import (
	"errors"
	"testing"
	"time"

	"golang.org/x/crypto/bcrypt"
	"gorm.io/gorm"
	"unifind-dntu/internal/models"
	"unifind-dntu/pkg/jwt"
)

func localAccount(t *testing.T, db *gorm.DB) models.User {
	t.Helper()
	hash, err := bcrypt.GenerateFromPassword([]byte("original-password-safe"), bcrypt.MinCost)
	if err != nil {
		t.Fatal(err)
	}
	user := models.User{Name: "Local user", Email: "local@example.test", PasswordHash: string(hash), Role: models.RoleUser, Status: "ACTIVE", AuthProvider: "LOCAL"}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	return user
}
func TestLoginObservesLegacyHistoryAndPreservesTrackingStart(t *testing.T) {
	db := testAuthDB(t)
	user := localAccount(t, db)
	svc := NewAuthService(NewUserRepository(db))
	if user.LastLoginAt != nil || user.LastActiveAt != nil || user.TrackingStartedAt != nil {
		t.Fatal("invented legacy history")
	}
	res, err := svc.Login(LoginDTO{Email: user.Email, Password: "original-password-safe"})
	if err != nil {
		t.Fatal(err)
	}
	if res.User.LastLoginAt == nil || res.User.LastActiveAt == nil || res.User.TrackingStartedAt == nil {
		t.Fatal("login not tracked")
	}
	start := *res.User.TrackingStartedAt
	res, err = svc.Login(LoginDTO{Email: user.Email, Password: "original-password-safe"})
	if err != nil {
		t.Fatal(err)
	}
	if !res.User.TrackingStartedAt.Equal(start) {
		t.Fatal("tracking origin overwritten")
	}
	created, err := svc.Register(RegisterDTO{Name: "New user", Email: "new@example.test", Password: "new-account-password"})
	if err != nil {
		t.Fatal(err)
	}
	if created.User.LastLoginAt == nil || created.User.LastActiveAt == nil || created.User.TrackingStartedAt == nil {
		t.Fatal("registration missing tracking")
	}
}
func TestPasswordChangeRevokesSessionsAndDoesNotRevertRole(t *testing.T) {
	db := testAuthDB(t)
	user := localAccount(t, db)
	repo := NewUserRepository(db)
	svc := NewAuthService(repo)
	oldToken, err := jwt.GenerateToken(&user)
	if err != nil {
		t.Fatal(err)
	}
	stale, err := repo.FindByID(user.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&user).Update("role", models.RoleStaff).Error; err != nil {
		t.Fatal(err)
	}
	if err := svc.ChangePassword(user.ID, ChangePasswordDTO{OldPassword: "original-password-safe", NewPassword: "updated-password-safe"}); err != nil {
		t.Fatal(err)
	}
	got, err := repo.FindByID(user.ID)
	if err != nil {
		t.Fatal(err)
	}
	claims, err := jwt.ValidateToken(oldToken)
	if err != nil {
		t.Fatal(err)
	}
	if got.SessionVersion != 1 || got.SessionVersion == claims.SessionVersion || got.Role != models.RoleStaff {
		t.Fatalf("unsafe change: %+v", got)
	}
	if bcrypt.CompareHashAndPassword([]byte(got.PasswordHash), []byte("updated-password-safe")) != nil {
		t.Fatal("new password invalid")
	}
	if err := repo.ChangePassword(stale, "bad-hash"); !errors.Is(err, ErrSessionRevoked) {
		t.Fatalf("stale password write accepted: %v", err)
	}
	var count int64
	if err := db.Model(&models.AuditLog{}).Where("action = ?", "CHANGE_PASSWORD").Count(&count).Error; err != nil || count != 1 {
		t.Fatalf("audit missing: %d %v", count, err)
	}
}
func TestLoginRechecksCurrentAccountAfterTimestampUpdate(t *testing.T) {
	for _, race := range []string{"ban", "revoke", "delete"} {
		t.Run(race, func(t *testing.T) {
			db := testAuthDB(t)
			user := localAccount(t, db)
			if err := db.Callback().Update().After("gorm:update").Register("test:race-login", func(tx *gorm.DB) {
				if tx.Statement.Table != "users" {
					return
				}
				switch race {
				case "ban":
					tx.Exec("UPDATE users SET status = 'BANNED' WHERE id = ?", user.ID)
				case "revoke":
					tx.Exec("UPDATE users SET session_version = session_version + 1 WHERE id = ?", user.ID)
				case "delete":
					tx.Exec("UPDATE users SET deleted_at = ? WHERE id = ?", time.Now(), user.ID)
				}
			}); err != nil {
				t.Fatal(err)
			}
			res, err := NewAuthService(NewUserRepository(db)).Login(LoginDTO{Email: user.Email, Password: "original-password-safe"})
			if err == nil || res != nil {
				t.Fatalf("issued token across %s race", race)
			}
		})
	}
}
func TestScopedAvatarUpdateCannotRestoreStaleAccountState(t *testing.T) {
	db := testAuthDB(t)
	user := localAccount(t, db)
	repo := NewUserRepository(db)
	stale, err := repo.FindByID(user.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&user).Update("role", models.RoleStaff).Error; err != nil {
		t.Fatal(err)
	}
	stale.AvatarURL = "https://example.test/avatar"
	if err := repo.Update(stale); err != nil {
		t.Fatal(err)
	}
	got, err := repo.FindByID(user.ID)
	if err != nil {
		t.Fatal(err)
	}
	if got.Role != models.RoleStaff || got.AvatarURL != stale.AvatarURL {
		t.Fatalf("avatar reverted account: %+v", got)
	}
	if err := db.Model(&user).Updates(map[string]interface{}{"status": "BANNED", "session_version": 2}).Error; err != nil {
		t.Fatal(err)
	}
	if err := repo.Update(stale); !errors.Is(err, ErrSessionRevoked) {
		t.Fatal("stale avatar write allowed")
	}
	if _, err := repo.RecordLogin(stale, time.Now()); !errors.Is(err, ErrSessionRevoked) {
		t.Fatal("stale login allowed")
	}
	if err := repo.ChangePassword(stale, "bad-hash"); !errors.Is(err, ErrSessionRevoked) {
		t.Fatal("banned password update allowed")
	}
}
func TestDefaultGoogleVerifierDisabledWithoutAudience(t *testing.T) {
	db := testAuthDB(t)
	t.Setenv("GOOGLE_CLIENT_ID", "")
	if _, err := NewAuthService(NewUserRepository(db)).GoogleLogin(t.Context(), "not-sent-to-google"); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("missing Google audience did not fail closed: %v", err)
	}
}
