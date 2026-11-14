package auth

import (
	"context"
	"errors"
	"os"
	"time"

	"unifind-dntu/internal/models"
	"unifind-dntu/pkg/googleauth"
	"unifind-dntu/pkg/jwt"

	"golang.org/x/crypto/bcrypt"
	"gorm.io/gorm"
)

var ErrAccountAlreadyExists = errors.New("ACCOUNT_ALREADY_EXISTS")

type AuthService interface {
	Login(dto LoginDTO) (*AuthResponseDTO, error)
	Register(dto RegisterDTO) (*AuthResponseDTO, error)
	GoogleLogin(ctx context.Context, idToken string) (*AuthResponseDTO, error)
	GetProfile(userID uint) (*models.User, error)
	ChangePassword(userID uint, dto ChangePasswordDTO) error
	RequestPasswordReset(ctx context.Context, dto PasswordResetRequestDTO) error
	ConfirmPasswordReset(ctx context.Context, dto PasswordResetConfirmDTO) error
}
type authService struct {
	userRepo       UserRepository
	googleVerifier googleauth.TokenVerifier
	resetSender    ResetMailSender
}

func NewAuthService(repo UserRepository) AuthService {
	return &authService{userRepo: repo, googleVerifier: googleauth.NewVerifier(), resetSender: resetMailSenderFromEnv()}
}
func NewAuthServiceWithVerifier(repo UserRepository, verifier googleauth.TokenVerifier) AuthService {
	return &authService{userRepo: repo, googleVerifier: verifier, resetSender: resetMailSenderFromEnv()}
}

// NewAuthServiceWithResetSender allows a trusted delivery implementation in tests/deployments.
// A nil sender disables reset requests rather than returning a token to callers.
func NewAuthServiceWithResetSender(repo UserRepository, sender ResetMailSender) AuthService {
	return &authService{userRepo: repo, googleVerifier: googleauth.NewVerifier(), resetSender: sender}
}
func storageError(err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, ErrSessionRevoked) || errors.Is(err, ErrInvalidResetToken) || errors.Is(err, gorm.ErrRecordNotFound) {
		return err
	}
	return ErrUnavailable
}
func (s *authService) issueLogin(user *models.User) (*AuthResponseDTO, error) {
	if user.Status != "ACTIVE" || user.DeletedAt.Valid {
		return nil, ErrSessionRevoked
	}
	fresh, err := s.userRepo.RecordLogin(user, time.Now().UTC())
	if err != nil {
		return nil, storageError(err)
	}
	token, err := jwt.GenerateToken(fresh)
	if err != nil {
		return nil, ErrUnavailable
	}
	return &AuthResponseDTO{Token: token, User: *fresh}, nil
}
func (s *authService) Login(dto LoginDTO) (*AuthResponseDTO, error) {
	user, err := s.userRepo.FindByEmail(dto.Email)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, errors.New("Invalid email or password")
	}
	if err != nil {
		return nil, storageError(err)
	}
	if user.PasswordHash == "" {
		return nil, errors.New("This account is registered via Google sign-in. Please log in with Google.")
	}
	if bcrypt.CompareHashAndPassword([]byte(user.PasswordHash), []byte(dto.Password)) != nil {
		return nil, errors.New("Invalid email or password")
	}
	return s.issueLogin(user)
}
func (s *authService) Register(dto RegisterDTO) (*AuthResponseDTO, error) {
	existing, err := s.userRepo.FindByEmail(dto.Email)
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, storageError(err)
	}
	if existing != nil {
		return nil, errors.New("Email already registered")
	}
	hashed, err := bcrypt.GenerateFromPassword([]byte(dto.Password), bcrypt.DefaultCost)
	if err != nil {
		return nil, err
	}
	now := time.Now().UTC()
	user := models.User{Name: dto.Name, Email: dto.Email, PasswordHash: string(hashed), Role: models.RoleUser, Phone: dto.Phone, StudentID: dto.StudentID, AuthProvider: "LOCAL", Status: "ACTIVE", TrackingStartedAt: &now}
	if err := s.userRepo.Create(&user); err != nil {
		return nil, storageError(err)
	}
	return s.issueLogin(&user)
}
func (s *authService) GoogleLogin(ctx context.Context, idToken string) (*AuthResponseDTO, error) {
	clientID := os.Getenv("GOOGLE_CLIENT_ID")
	if s.googleVerifier == nil {
		return nil, ErrUnavailable
	}
	if _, defaultVerifier := s.googleVerifier.(*googleauth.DefaultVerifier); defaultVerifier && clientID == "" {
		return nil, ErrUnavailable
	}
	payload, err := s.googleVerifier.VerifyToken(ctx, idToken, clientID)
	if err != nil {
		switch err.Error() {
		case "invalid or expired Google token", "empty token", "email not verified", "invalid audience":
			return nil, err
		default:
			return nil, ErrUnavailable
		}
	}
	if payload == nil || payload.Email == "" || payload.Sub == "" || !payload.EmailVerified {
		return nil, errors.New("invalid or expired Google token")
	}
	user, err := s.userRepo.FindByGoogleSub(payload.Sub)
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, storageError(err)
	}
	if user != nil {
		if user.Status != "ACTIVE" {
			return nil, ErrSessionRevoked
		}
		if payload.Picture != "" && user.AvatarURL == "" {
			user.AvatarURL = payload.Picture
			if err := s.userRepo.Update(user); err != nil {
				return nil, storageError(err)
			}
		}
		return s.issueLogin(user)
	}
	existing, err := s.userRepo.FindByEmail(payload.Email)
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, storageError(err)
	}
	if existing != nil {
		return nil, ErrAccountAlreadyExists
	}
	sub := payload.Sub
	name := payload.Name
	if name == "" {
		name = payload.Email
	}
	now := time.Now().UTC()
	user = &models.User{Name: name, Email: payload.Email, GoogleSub: &sub, AuthProvider: "GOOGLE", AvatarURL: payload.Picture, Avatar: payload.Picture, Role: models.RoleUser, Status: "ACTIVE", TrackingStartedAt: &now}
	if err := s.userRepo.Create(user); err != nil {
		return nil, storageError(err)
	}
	return s.issueLogin(user)
}
func (s *authService) GetProfile(userID uint) (*models.User, error) {
	user, err := s.userRepo.FindByID(userID)
	if err != nil {
		return nil, storageError(err)
	}
	if user.Status != "ACTIVE" {
		return nil, ErrSessionRevoked
	}
	return user, nil
}
func (s *authService) ChangePassword(userID uint, dto ChangePasswordDTO) error {
	user, err := s.userRepo.FindByID(userID)
	if err != nil {
		return storageError(err)
	}
	if user.Status != "ACTIVE" {
		return ErrSessionRevoked
	}
	if user.PasswordHash == "" {
		return errors.New("Google-linked accounts cannot change password directly")
	}
	if bcrypt.CompareHashAndPassword([]byte(user.PasswordHash), []byte(dto.OldPassword)) != nil {
		return errors.New("Current password incorrect")
	}
	hashed, err := bcrypt.GenerateFromPassword([]byte(dto.NewPassword), bcrypt.DefaultCost)
	if err != nil {
		return err
	}
	return storageError(s.userRepo.ChangePassword(user, string(hashed)))
}
