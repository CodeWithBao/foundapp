package auth

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"time"

	"golang.org/x/crypto/bcrypt"
	"gorm.io/gorm"
	"unifind-dntu/internal/models"
)

var ErrResetDeliveryUnavailable = errors.New("password reset delivery unavailable")

// ResetMailSender is trusted infrastructure, never a caller-supplied URL or transport.
// Implementations must not log tokens. Only delivery receives the plaintext token.
type ResetMailSender interface {
	SendPasswordReset(ctx context.Context, to, token string) error
}

func resetDigest(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}
func (s *authService) RequestPasswordReset(ctx context.Context, dto PasswordResetRequestDTO) error {
	// Return the same disabled response for every address, including nonexistent users.
	if s.resetSender == nil {
		return ErrResetDeliveryUnavailable
	}
	user, err := s.userRepo.FindByEmail(dto.Email)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil
	}
	if err != nil {
		return storageError(err)
	}
	if user.Status != "ACTIVE" || user.PasswordHash == "" || user.AuthProvider != "LOCAL" {
		return nil
	}
	secret := make([]byte, 32)
	if _, err := rand.Read(secret); err != nil {
		return ErrUnavailable
	}
	token := base64.RawURLEncoding.EncodeToString(secret)
	now := time.Now().UTC()
	record := models.PasswordResetToken{UserID: user.ID, TokenHash: resetDigest(token), SessionVersion: user.SessionVersion, CreatedAt: now, ExpiresAt: now.Add(30 * time.Minute)}
	if err := s.userRepo.CreatePasswordReset(&record); err != nil {
		return storageError(err)
	}
	if err := s.resetSender.SendPasswordReset(ctx, user.Email, token); err != nil {
		// Do not expose address existence via delivery errors or leave an undelivered token usable.
		if err := s.userRepo.DeletePasswordReset(record.ID); err != nil {
			return ErrUnavailable
		}
	}
	return nil
}
func (s *authService) ConfirmPasswordReset(ctx context.Context, dto PasswordResetConfirmDTO) error {
	if err := ctx.Err(); err != nil {
		return ErrUnavailable
	}
	decoded, err := base64.RawURLEncoding.DecodeString(dto.Token)
	if err != nil || len(decoded) != 32 || len(dto.Token) != 43 {
		return ErrInvalidResetToken
	}
	if len(dto.NewPassword) < 12 || len(dto.NewPassword) > 72 {
		return errors.New("new password must be between 12 and 72 bytes")
	}
	hash, err := bcrypt.GenerateFromPassword([]byte(dto.NewPassword), bcrypt.DefaultCost)
	if err != nil {
		return ErrUnavailable
	}
	return storageError(s.userRepo.ConsumePasswordReset(resetDigest(dto.Token), string(hash), time.Now().UTC()))
}
