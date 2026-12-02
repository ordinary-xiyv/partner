package partner

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/glebarez/sqlite"
	"gorm.io/gorm"

	"partner/internal/common"
	"partner/internal/model"
)

func TestPartnerPersonalDiscountRequiresGrantedCatalogModel(t *testing.T) {
	must := func(err error) {
		if err != nil {
			t.Fatal(err)
		}
	}
	equal := func(want, got any) {
		if !reflect.DeepEqual(want, got) {
			t.Fatalf("want %v, got %v", want, got)
		}
	}
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	must(err)
	previous := model.DB
	model.DB = db
	t.Cleanup(func() { model.DB = previous })
	for _, sql := range []string{
		`CREATE TABLE lc_distribution_merchants (id integer primary key, merchant_code text)`,
		`CREATE TABLE users (id integer primary key, merchant_id integer, role integer, deleted_at datetime)`,
		`CREATE TABLE lc_user_ext (user_id integer, account_type text, org_id integer)`,
		`CREATE TABLE lc_model_catalog (id integer primary key, display_name text, deleted_at datetime, enabled boolean, callable boolean, listed boolean)`,
		`CREATE TABLE lc_distribution_merchant_model_discount_grants (merchant_id integer, catalog_model_id integer, model_name text, min_rate numeric)`,
		`CREATE TABLE lc_distribution_user_model_discount_rules (id integer primary key autoincrement, merchant_id integer, user_id integer, model_name text, rate numeric, note text, effective_from datetime, effective_to datetime, created_by_merchant_id integer NOT NULL, created_at datetime, updated_at datetime default CURRENT_TIMESTAMP)`,
		`CREATE TABLE lc_audit_logs (id integer primary key autoincrement, user_id integer, username text, action text, resource text, resource_id text, detail text, ip text, user_agent text, created_at integer)`,
		`INSERT INTO lc_distribution_merchants (id, merchant_code) VALUES (2, 'partner-2')`,
		`INSERT INTO lc_model_catalog (id, display_name, enabled, callable, listed) VALUES (7, 'model-a', 1, 1, 1)`,
		`INSERT INTO lc_distribution_merchant_model_discount_grants (merchant_id, catalog_model_id, model_name, min_rate) VALUES (2, 7, 'model-a', 0.8)`,
	} {
		must(db.Exec(sql).Error)
	}
	must(db.Exec(`INSERT INTO users (id, merchant_id, role) VALUES (?, 2, ?)`, 10, common.RoleCommonUser).Error)
	must(db.Exec(`INSERT INTO lc_user_ext (user_id, account_type, org_id) VALUES (10, 'individual', 0)`).Error)
	request := func(body string) int {
		t.Helper()
		w := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(w)
		c.Params = gin.Params{{Key: "id", Value: "10"}}
		c.Set("partner_merchant_id", int64(2))
		c.Request = httptest.NewRequest(http.MethodPut, "/api/partner/users/10/model-discounts", strings.NewReader(body))
		c.Request.Header.Set("Content-Type", "application/json")
		PartnerSetPersonalDiscountAPI(c)
		return w.Code
	}
	equal(http.StatusForbidden, request(`{"model_name":"not-granted","rate":"0.9"}`))
	equal(http.StatusConflict, request(`{"model_name":"model-a","rate":"0.7"}`))
	equal(http.StatusOK, request(`{"model_name":"model-a","rate":"0.9"}`))
	var creator int64
	must(db.Table("lc_distribution_user_model_discount_rules").Select("created_by_merchant_id").Where("user_id = 10").Scan(&creator).Error)
	equal(int64(2), creator)
	w := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(w)
	c.Params = gin.Params{{Key: "id", Value: "10"}}
	c.Set("partner_merchant_id", int64(2))
	c.Request = httptest.NewRequest(http.MethodGet, "/api/partner/users/10/model-discounts", nil)
	PartnerPersonalDiscountsAPI(c)
	equal(http.StatusOK, w.Code)
	var response struct {
		Data struct {
			AvailableModels []availableDiscountModel `json:"available_models"`
			Items           []personalDiscountRule   `json:"items"`
		} `json:"data"`
	}
	must(json.Unmarshal(w.Body.Bytes(), &response))
	equal(1, len(response.Data.AvailableModels))
	equal("model-a", response.Data.AvailableModels[0].ModelName)
	equal(1, len(response.Data.Items))
}
