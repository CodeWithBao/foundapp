package auth

import (
	"context"
	"crypto/tls"
	"fmt"
	"net"
	"net/mail"
	"net/smtp"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
)

// smtpResetSender only supports authenticated implicit TLS with verified certificates.
// No plaintext fallback, caller-controlled public URL, or credential/token logging.
type smtpResetSender struct{ host, port, username, password, from, publicURL string }

func resetMailSenderFromEnv() ResetMailSender {
	s := &smtpResetSender{host: os.Getenv("RESET_SMTP_HOST"), port: os.Getenv("RESET_SMTP_PORT"), username: os.Getenv("RESET_SMTP_USER"), password: os.Getenv("RESET_SMTP_PASSWORD"), from: os.Getenv("RESET_SMTP_FROM"), publicURL: os.Getenv("RESET_PUBLIC_URL")}
	if s.host == "" || s.port == "" || s.username == "" || s.password == "" || s.from == "" || s.publicURL == "" {
		return nil
	}
	if strings.ContainsAny(s.host+s.username+s.from, "\r\n") || strings.ContainsAny(s.host, "/\\ ") {
		return nil
	}
	port, err := strconv.Atoi(s.port)
	if err != nil || port < 1 || port > 65535 {
		return nil
	}
	from, err := mail.ParseAddress(s.from)
	if err != nil || from.Address != s.from {
		return nil
	}
	public, err := url.Parse(s.publicURL)
	if err != nil || public.Scheme != "https" || public.Hostname() == "" || public.User != nil || public.RawQuery != "" || public.Fragment != "" || strings.ContainsAny(s.publicURL, "\r\n") {
		return nil
	}
	return s
}
func (s *smtpResetSender) SendPasswordReset(ctx context.Context, to, token string) error {
	recipient, err := mail.ParseAddress(to)
	if err != nil || recipient.Address != to || strings.ContainsAny(to, "\r\n") {
		return ErrResetDeliveryUnavailable
	}
	deadline := time.Now().Add(10 * time.Second)
	if d, ok := ctx.Deadline(); ok && d.Before(deadline) {
		deadline = d
	}
	dialer := &tls.Dialer{NetDialer: &net.Dialer{Timeout: 10 * time.Second}, Config: &tls.Config{ServerName: s.host, MinVersion: tls.VersionTLS12}}
	conn, err := dialer.DialContext(ctx, "tcp", net.JoinHostPort(s.host, s.port))
	if err != nil {
		return ErrResetDeliveryUnavailable
	}
	defer conn.Close()
	if err := conn.SetDeadline(deadline); err != nil {
		return ErrResetDeliveryUnavailable
	}
	client, err := smtp.NewClient(conn, s.host)
	if err != nil {
		return ErrResetDeliveryUnavailable
	}
	defer client.Close()
	if err := client.Auth(smtp.PlainAuth("", s.username, s.password, s.host)); err != nil {
		return ErrResetDeliveryUnavailable
	}
	if err := client.Mail(s.from); err != nil {
		return ErrResetDeliveryUnavailable
	}
	if err := client.Rcpt(to); err != nil {
		return ErrResetDeliveryUnavailable
	}
	writer, err := client.Data()
	if err != nil {
		return ErrResetDeliveryUnavailable
	}
	// Fragment keeps the reset secret out of ordinary reverse-proxy access logs.
	link := s.publicURL + "#token=" + url.QueryEscape(token)
	message := fmt.Sprintf("From: %s\r\nTo: %s\r\nSubject: Reset your UniFind password\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\nUse this link to reset your password within 30 minutes:\r\n%s\r\n\r\nIf you did not request this, ignore this email.\r\n", s.from, to, link)
	if _, err := writer.Write([]byte(message)); err != nil {
		return ErrResetDeliveryUnavailable
	}
	if err := writer.Close(); err != nil {
		return ErrResetDeliveryUnavailable
	}
	if err := client.Quit(); err != nil {
		return ErrResetDeliveryUnavailable
	}
	return nil
}
