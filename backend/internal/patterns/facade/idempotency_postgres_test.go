package facade

import (
 "bytes"
 "encoding/json"
 "errors"
 "fmt"
 "mime/multipart"
 "net/http/httptest"
 "net/url"
 "os"
 "regexp"
 "strings"
 "sync"
 "testing"
 "time"

 "unifind-dntu/internal/idempotency"
 "unifind-dntu/internal/models"
 "unifind-dntu/internal/ticket"
 "unifind-dntu/internal/upload"
 "github.com/gin-gonic/gin"
 "gorm.io/driver/postgres"
 "gorm.io/gorm"
 "gorm.io/gorm/logger"
)

// Opt-in only. No DATABASE_URL, application defaults, or public-schema migration.
// Every test gets its own schema inside a verified disposable rbac_test database.
func isolatedDomainPostgres(t *testing.T) *gorm.DB {
 t.Helper()
 dsn:=os.Getenv("RBAC_TEST_POSTGRES_DSN")
 if dsn=="" {t.Skip("RBAC_TEST_POSTGRES_DSN not set; requires disposable rbac_test database")}
 u,err:=url.Parse(dsn)
 if err!=nil || (u.Scheme!="postgres" && u.Scheme!="postgresql") {t.Fatal("refusing PostgreSQL test: explicit postgres URL required")}
 name:=strings.TrimPrefix(u.Path,"/")
 if !regexp.MustCompile(`^rbac_test[a-zA-Z0-9_]*$`).MatchString(name) {t.Fatal("refusing PostgreSQL test: database must have rbac_test prefix")}
 config:=&gorm.Config{Logger:logger.Default.LogMode(logger.Silent),DisableForeignKeyConstraintWhenMigrating:true}
 root,err:=gorm.Open(postgres.Open(dsn),config);if err!=nil{t.Fatal("cannot open isolated PostgreSQL test database")}
 rootSQL,err:=root.DB();if err!=nil{t.Fatal(err)}
 var actual string
 if err:=root.Raw("SELECT current_database()").Scan(&actual).Error;err!=nil || actual!=name {rootSQL.Close();t.Fatal("refusing PostgreSQL test: actual database differs from explicitly validated test database")}
 schema:=fmt.Sprintf("domain_test_%d",time.Now().UnixNano())
 if err:=root.Exec(`CREATE SCHEMA "`+schema+`"`).Error;err!=nil{rootSQL.Close();t.Fatal(err)}
 t.Cleanup(func(){if err:=root.Exec(`DROP SCHEMA "`+schema+`" CASCADE`).Error;err!=nil{t.Error(err)};rootSQL.Close()})
 query:=u.Query();query.Set("search_path",schema);query.Set("lock_timeout","10000");query.Set("statement_timeout","20000");u.RawQuery=query.Encode()
 db,err:=gorm.Open(postgres.Open(u.String()),config);if err!=nil{t.Fatal("cannot open isolated PostgreSQL test schema")}
 sqlDB,err:=db.DB();if err!=nil{t.Fatal(err)};sqlDB.SetMaxOpenConns(16);t.Cleanup(func(){sqlDB.Close()})
 var path string
 if err:=db.Raw("SELECT current_schema()").Scan(&path).Error;err!=nil || path!=schema {t.Fatal("refusing migration: isolated search_path not active")}
 if err:=db.AutoMigrate(&models.User{},&models.Item{},&models.ItemImage{},&models.Claim{},&models.ClaimEvidence{},&models.HandoverRecord{},&models.UploadedImage{},&models.AuditLog{},&models.SupportTicket{},&models.SupportTicketMessage{});err!=nil{t.Fatal(err)}
 return db
}

func raceDomain(n int, attempt func(int) error) []error {
 start:=make(chan struct{});results:=make([]error,n);var wg sync.WaitGroup
 for i:=0;i<n;i++{wg.Add(1);go func(i int){defer wg.Done();<-start;results[i]=attempt(i)}(i)}
 close(start);wg.Wait();return results
}

func TestPostgresDomainConcurrentReplay(t *testing.T) {
 db:=isolatedDomainPostgres(t)
 must:=func(err error){t.Helper();if err!=nil{t.Fatal(err)}}
 for i:=1;i<=6;i++{role:=models.RoleUser;if i>=4{role=models.RoleStaff};must(db.Create(&models.User{ID:uint(i),Name:"Fixture",Email:fmt.Sprintf("domain-%d@example.test",i),Role:role,Status:"ACTIVE"}).Error)}
 cf:=NewClaimFacade(db,nil)
 t.Run("claim_and_handover",func(t *testing.T){
  item:=models.Item{UserID:1,Title:"Concurrent found item",Status:models.ItemStatusFound};must(db.Create(&item).Error)
  ids:=make([]uint,10)
  for _,err:=range raceDomain(10,func(i int)error{claim,err:=cf.SubmitClaimWithKey(2,item.ID,"mine","private",nil,"claim-request");if err==nil{ids[i]=claim.ID};return err}){must(err)}
  for _,id:=range ids{if id!=ids[0]{t.Fatal("concurrent claim replay created duplicates")}}
  if _,err:=cf.SubmitClaimWithKey(2,item.ID,"changed","private",nil,"claim-request");!errors.Is(err,idempotency.ErrConflict){t.Fatalf("claim payload conflict: %v",err)}
  competing,err:=cf.SubmitClaimWithKey(3,item.ID,"also mine","private",nil,"claim-request");must(err)
  candidates:=[]uint{ids[0],competing.ID}
  approved:=raceDomain(2,func(i int)error{return cf.ApproveClaim(candidates[i],uint(4+i),"verified")})
  winner:=uint(0);successes:=0
  for i,err:=range approved{if err==nil{winner=candidates[i];successes++}}
  if successes!=1{t.Fatalf("concurrent approval had %d winners: %v",successes,approved)}
  records:=make([]uint,10)
  for _,err:=range raceDomain(10,func(i int)error{record,err:=cf.HandoverWithKey(winner,4,"Recipient","Student","Desk","notes","handover-request");if err==nil{records[i]=record.ID};return err}){must(err)}
  for _,id:=range records{if id!=records[0]{t.Fatal("concurrent handover replay created duplicates")}}
  // Discard committed result and reconcile manually using the same key.
  replay,err:=cf.HandoverWithKey(winner,4,"Recipient","Student","Desk","notes","handover-request");must(err)
  if replay.ID!=records[0]{t.Fatal("lost-response reconciliation created another handover")}
  if _,err:=cf.HandoverWithKey(winner,4,"Recipient","Student","Desk","changed","handover-request");!errors.Is(err,idempotency.ErrConflict){t.Fatalf("handover payload conflict: %v",err)}
  var count int64;must(db.Model(&models.HandoverRecord{}).Where("item_id = ?",item.ID).Count(&count).Error);if count!=1{t.Fatalf("handover rows %d",count)}
  must(db.Model(&models.AuditLog{}).Where("action = ? AND entity_id = ?","HANDOVER_COMPLETED",records[0]).Count(&count).Error);if count!=1{t.Fatalf("duplicate handover audits: %d",count)}
 })
 t.Run("different_legacy_actors",func(t *testing.T){
  item:=models.Item{UserID:1,Title:"Legacy handover race",Status:models.ItemStatusFound};must(db.Create(&item).Error)
  claim:=models.Claim{ItemID:item.ID,ClaimantID:2,Status:models.ClaimStatusApproved};must(db.Create(&claim).Error)
  results:=raceDomain(2,func(i int)error{_,err:=cf.Handover(claim.ID,uint(4+i),"Recipient","","Desk","");return err})
  successes:=0;for _,err:=range results{if err==nil{successes++}};if successes!=1{t.Fatalf("legacy handover race had %d winners: %v",successes,results)}
 })
 t.Run("upload_disconnect",func(t *testing.T){
  router:=gin.New();router.POST("/uploads",func(c *gin.Context){c.Set("user_id",uint(2));upload.NewHandler(db).Upload(c)})
  image:=append([]byte{137,80,78,71,13,10,26,10},bytes.Repeat([]byte{0},80)...)
  send:=func(data []byte)*httptest.ResponseRecorder{var body bytes.Buffer;writer:=multipart.NewWriter(&body);part,_:=writer.CreateFormFile("image","fixture.png");part.Write(data);writer.WriteField("client_request_id","upload-request");writer.Close();req:=httptest.NewRequest("POST","/uploads",&body);req.Header.Set("Content-Type",writer.FormDataContentType());rec:=httptest.NewRecorder();router.ServeHTTP(rec,req);return rec}
  first:=send(image);if first.Code!=201{t.Fatalf("upload %d: %s",first.Code,first.Body.String())}
  var original struct{Data struct{ID string `json:"id"`} `json:"data"`};must(json.Unmarshal(first.Body.Bytes(),&original))
  for _,err:=range raceDomain(10,func(_ int)error{response:=send(image);var replay struct{Data struct{ID string `json:"id"`} `json:"data"`};if err:=json.Unmarshal(response.Body.Bytes(),&replay);err!=nil{return err};if response.Code!=201 || replay.Data.ID!=original.Data.ID{return fmt.Errorf("upload replay %d",response.Code)};return nil}){must(err)}
  if got:=send(append(image,1));got.Code!=409{t.Fatalf("upload conflict %d",got.Code)}
  var count int64;must(db.Model(&models.UploadedImage{}).Where("user_id = ? AND client_request_id = ?",2,"upload-request").Count(&count).Error);if count!=1{t.Fatalf("duplicate upload rows %d",count)}
 })
 t.Run("ticket_and_messages",func(t *testing.T){
  router:=gin.New();ticket.NewHandler(db).RegisterRoutes(router.Group(""),func(c *gin.Context){c.Set("user_id",uint(2))})
  send:=func(path,body string)*httptest.ResponseRecorder{req:=httptest.NewRequest("POST",path,strings.NewReader(body));req.Header.Set("Content-Type","application/json");rec:=httptest.NewRecorder();router.ServeHTTP(rec,req);return rec}
  tickets:=make([]string,10)
  for _,err:=range raceDomain(10,func(i int)error{response:=send("/tickets",`{"topic":"help","initialMessage":"first","client_request_id":"ticket-request"}`);var data struct{Data models.SupportTicket `json:"data"`};if err:=json.Unmarshal(response.Body.Bytes(),&data);err!=nil{return err};if response.Code!=201{return fmt.Errorf("ticket creation %d",response.Code)};tickets[i]=data.Data.ID;return nil}){must(err)}
  for _,id:=range tickets{if id!=tickets[0]{t.Fatal("concurrent ticket replay created duplicate")}}
  path:="/tickets/"+tickets[0]+"/messages"
  for _,err:=range raceDomain(10,func(_ int)error{response:=send(path,`{"text":"reply","client_request_id":"message-request"}`);if response.Code!=200{return fmt.Errorf("ticket message %d",response.Code)};return nil}){must(err)}
  if got:=send(path,`{"text":"changed","client_request_id":"message-request"}`);got.Code!=409{t.Fatalf("ticket message conflict %d",got.Code)}
  var count int64;must(db.Model(&models.SupportTicketMessage{}).Where("ticket_id = ?",tickets[0]).Count(&count).Error);if count!=2{t.Fatalf("duplicate ticket messages %d",count)}
 })
}
