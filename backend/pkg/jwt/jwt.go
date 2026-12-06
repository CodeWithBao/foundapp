package jwt

import (
	"errors"
	"os"
	"strings"
	"time"

	"unifind-dntu/internal/models"

	"github.com/gin-gonic/gin"
	"github.com/golang-jwt/jwt/v5"
)

type Claims struct {
	UserID         uint        `json:"user_id"`
	Email          string      `json:"email"`
	Role           models.Role `json:"role"` // Informational only; authorization always uses the current database role.
	SessionVersion uint        `json:"session_version"`
	jwt.RegisteredClaims
}

var ErrSecretNotConfigured = errors.New("JWT signing secret not configured")

func getSecretKey() ([]byte, error) {
	secret := os.Getenv("JWT_SECRET")
	ha := strings.EqualFold(os.Getenv("HA_MODE"), "true")
	if ha && len(secret) < 32 {
		return nil, ErrSecretNotConfigured
	}
	if secret == "" {
		// Never silently share a development key in release, test, or HA deployments.
		if gin.Mode() != gin.DebugMode || ha {
			return nil, ErrSecretNotConfigured
		}
		secret = "unifind-local-debug-only-signing-key"
	}
	return []byte(secret), nil
}

func GenerateToken(user *models.User) (string, error) {
	key, err := getSecretKey()
	if err != nil {
		return "", err
	}
	if user == nil {
		return "", errors.New("missing token subject")
	}
	now := time.Now()
	claims := Claims{
		UserID: user.ID, Email: user.Email, Role: user.Role, SessionVersion: user.SessionVersion,
		RegisteredClaims: jwt.RegisteredClaims{
			ExpiresAt: jwt.NewNumericDate(now.Add(7 * 24 * time.Hour)), IssuedAt: jwt.NewNumericDate(now),
		},
	}
	return jwt.NewWithClaims(jwt.SigningMethodHS256, claims).SignedString(key)
}

func ValidateToken(tokenStr string) (*Claims, error) {
	key, err := getSecretKey()
	if err != nil {
		return nil, err
	}
	token, err := jwt.ParseWithClaims(tokenStr, &Claims{}, func(t *jwt.Token) (interface{}, error) {
		if t.Method != jwt.SigningMethodHS256 {
			return nil, errors.New("unexpected signing method")
		}
		return key, nil
	}, jwt.WithValidMethods([]string{"HS256"}), jwt.WithExpirationRequired())
	if err != nil {
		return nil, err
	}
	claims, ok := token.Claims.(*Claims)
	if !ok || !token.Valid {
		return nil, errors.New("invalid token")
	}
	return claims, nil
}
