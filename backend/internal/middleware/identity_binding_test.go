package middleware_test

import (
	"testing"
	"time"

	"unifind-dntu/internal/middleware"
	"unifind-dntu/internal/models"
	"unifind-dntu/pkg/jwt"
)

func TestTokenCannotResolveAnotherEmailAtSameNumericID(t *testing.T) {
	db := sessionDB(t)
	user, _ := sessionAccount(t, db)
	other := user
	other.Email = "another-account@test.invalid"
	token, err := jwt.GenerateToken(&other)
	if err != nil {
		t.Fatal(err)
	}
	for _, auth := range []bool{false, true} {
		handler := middleware.AuthRequired(db)
		if auth {
			handler = middleware.OptionalAuth(db)
		}
		if w := sessionRequest(sessionRouter(handler), "/session", token); w.Code != 401 {
			t.Fatalf("wrong account identity accepted: %d", w.Code)
		}
	}
	if err := db.First(&user, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	if user.LastActiveAt != nil {
		t.Fatal("rejected identity updated activity")
	}
}

func TestActivityPreservesKnownTrackingStart(t *testing.T) {
	db := sessionDB(t)
	user, token := sessionAccount(t, db)
	started := time.Now().UTC().Add(-24 * time.Hour)
	if err := db.Model(&user).UpdateColumn("tracking_started_at", started).Error; err != nil {
		t.Fatal(err)
	}
	if w := sessionRequest(sessionRouter(middleware.AuthRequired(db)), "/session", token); w.Code != 200 {
		t.Fatal(w.Code)
	}
	var observed models.User
	if err := db.First(&observed, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	if observed.TrackingStartedAt == nil || !observed.TrackingStartedAt.Equal(started) || observed.LastLoginAt != nil {
		t.Fatal("activity fabricated login or tracking history")
	}
}
