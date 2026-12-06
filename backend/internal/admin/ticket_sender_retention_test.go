package admin

import (
	"fmt"
	"testing"
	"time"

	"unifind-dntu/internal/models"
)

func TestTicketMessageSenderIsRetainedAfterArchive(t *testing.T) {
	db := testDB(t)
	admin := seedUser(t, db, "sender-retention-admin", models.RoleAdmin)
	staff := seedUser(t, db, "sender-retention-staff", models.RoleStaff)
	owner := seedUser(t, db, "sender-retention-owner", models.RoleUser)
	ticket := models.SupportTicket{ID: "TK-sender-retention", UserID: owner.ID, Topic: "Test retention", Status: "OPEN"}
	if err := db.Create(&ticket).Error; err != nil {
		t.Fatal(err)
	}
	message := models.SupportTicketMessage{TicketID: ticket.ID, SenderID: &staff.ID, Sender: "staff", SenderName: staff.Name, Text: "Retained staff response", Time: time.Now().UTC()}
	if err := db.Create(&message).Error; err != nil {
		t.Fatal(err)
	}
	router := testRouter(db)
	request(t, router, admin.ID, "DELETE", pathUser(staff.ID, ""), `{"reason":"Reviewed staff archive"}`, 200)
	detail := data(t, request(t, router, admin.ID, "GET", pathUser(staff.ID, ""), "", 200))
	dependencies := detail["dependencies"].(map[string]interface{})
	if dependencies["support_ticket_messages"] != float64(1) || detail["can_permanently_delete"] != false {
		t.Fatalf("staff message attribution missing from retention: %v", detail)
	}
	request(t, router, admin.ID, "DELETE", pathUser(staff.ID, "/permanent"), fmt.Sprintf(`{"reason":"Must retain message attribution","confirmation":"DELETE %d"}`, staff.ID), 409)
	var saved models.SupportTicketMessage
	if err := db.First(&saved, message.ID).Error; err != nil {
		t.Fatal(err)
	}
	if saved.SenderID == nil || *saved.SenderID != staff.ID || saved.Text != message.Text {
		t.Fatal("retained message was changed")
	}
}
