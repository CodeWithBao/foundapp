package jwt

import (
	"testing"

	"unifind-dntu/internal/models"
)

func TestTokenOperationsRequireConfiguredSecret(t *testing.T) {
	t.Setenv("JWT_SECRET", "")
	user := &models.User{ID: 1, Email: "user@example.test", Role: models.RoleUser}

	if _, err := GenerateToken(user); err == nil {
		t.Fatal("GenerateToken should fail when JWT_SECRET is missing")
	}
	if _, err := ValidateToken("not-a-token"); err == nil {
		t.Fatal("ValidateToken should fail when JWT_SECRET is missing")
	}
}
