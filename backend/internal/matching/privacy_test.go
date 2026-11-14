package matching

import (
	"encoding/json"
	"strings"
	"testing"

	"unifind-dntu/internal/models"
)

func TestMatchingDoesNotExposeAccountOrCustodyData(t *testing.T) {
	sub := "PRIVATE_GOOGLE_SUB"
	u := models.User{ID: 1, Name: "Public display name", Email: "PRIVATE_EMAIL", Phone: "PRIVATE_PHONE", StudentID: "PRIVATE_STUDENT_ID", GoogleSub: &sub, PasswordHash: "PRIVATE_HASH", Role: models.RoleUser}
	item := models.Item{User: u, Title: "Public title", DistinctFeatures: "PRIVATE_PROOF", CurrentStorageLocation: "PRIVATE_STORAGE", CustodyStatus: "PRIVATE_CUSTODY", ImageFingerprint: "PRIVATE_FINGERPRINT"}
	matches := publicMatches([]MatchItemDTO{{LostItem: item, FoundItem: item}})
	encoded, err := json.Marshal(matches)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(encoded), "PRIVATE_") {
		t.Fatalf("private fields escaped: %s", encoded)
	}
	if !strings.Contains(string(encoded), "Public display name") {
		t.Fatal("display name missing")
	}
	if item.User.Email != "PRIVATE_EMAIL" {
		t.Fatal("sanitizer changed original source")
	}
}
