package partner

import (
	"testing"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"

	"partner/internal/model"
)

func TestPartnerLifetimeConsumptionUsesMerchantUsers(t *testing.T) {
	db, err := gorm.Open(sqlite.Open("file:partner_lifetime?mode=memory&cache=private"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	for _, statement := range []string{
		`CREATE TABLE users (id integer primary key, merchant_id integer, role integer, used_quota integer, deleted_at datetime)`,
		`INSERT INTO users (id, merchant_id, role, used_quota) VALUES (1, 2, 1, 1000000), (2, 2, 0, 2000000), (3, 3, 1, 4000000), (4, 2, 10, 9000000)`,
		`UPDATE users SET deleted_at = '2026-11-01' WHERE id = 2`,
	} {
		if err := db.Exec(statement).Error; err != nil {
			t.Fatal(err)
		}
	}
	previous := model.DB
	model.DB = db
	t.Cleanup(func() { model.DB = previous })
	result, err := QueryPartnerLifetimeConsumption(2)
	if err != nil || result.TotalQuota != 3000000 || result.TotalAmountCNY != 6 {
		t.Fatalf("lifetime consumption: %+v, %v", result, err)
	}
}
