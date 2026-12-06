package buildinfo

import "testing"

func TestRevisionPrecedenceAndValidation(t *testing.T) {
	old := Revision
	defer func() { Revision = old }()
	Revision = "1234567"
	t.Setenv("BUILD_ID", "")
	t.Setenv("RENDER_GIT_COMMIT", "abcdef0")
	if Build() != "1234567" {
		t.Fatal("ldflag ignored")
	}
	t.Setenv("BUILD_ID", "abcdef1234567")
	if Build() != "abcdef1234567" {
		t.Fatal("env ignored")
	}
	t.Setenv("BUILD_ID", "not-a-revision")
	if Build() != "" {
		t.Fatal("invalid explicit revision silently fell back")
	}
	t.Setenv("BUILD_ID", "")
	Revision = ""
	if Build() != "abcdef0" {
		t.Fatal("Render fallback missing")
	}
}
