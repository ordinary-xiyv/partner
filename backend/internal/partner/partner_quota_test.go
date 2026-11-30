package partner

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/glebarez/sqlite"
	"gorm.io/gorm"

	"partner/internal/model"
)

type fakeQuotaCache struct {
	pingErr       error
	invalidateErr error
	deleted       []int64
}

func (f *fakeQuotaCache) Ping(context.Context) error { return f.pingErr }
func (f *fakeQuotaCache) Invalidate(_ context.Context, id int64) error {
	f.deleted = append(f.deleted, id)
	return f.invalidateErr
}

func TestPartnerAllocationAtomicScopedAndIdempotent(t *testing.T) {
	db, err := gorm.Open(sqlite.Open("file:partner_quota_allocation_test?mode=memory&cache=private"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	for _, ddl := range []string{
		`CREATE TABLE lc_distribution_merchant_quota_accounts (merchant_id integer primary key, available_quota integer, updated_at datetime)`,
		`CREATE TABLE lc_distribution_merchants (id integer primary key, merchant_code text, partner_login_enabled boolean)`,
		`CREATE TABLE users (id integer primary key, merchant_id integer, role integer, status integer, quota integer, username text, deleted_at datetime)`,
		`CREATE TABLE lc_user_ext (user_id integer, account_type text, org_id integer)`,
		`CREATE TABLE lc_org_members (user_id integer, org_id integer, status integer)`,
		`CREATE TABLE lc_distribution_merchant_quota_transactions (id integer primary key autoincrement, operation_id text unique, request_fingerprint blob, merchant_id integer, user_id integer, kind text, amount_quota integer, merchant_delta integer, merchant_balance_before integer, merchant_balance_after integer, user_balance_before integer, user_balance_after integer, operator_type text, operator_id integer, remark text, created_at datetime)`,
		`CREATE TABLE lc_audit_logs (id integer primary key autoincrement, user_id integer, username text, action text, resource text, resource_id text, detail text, ip text, user_agent text, created_at integer)`,
		`CREATE TABLE logs (id integer primary key autoincrement, user_id integer, username text, created_at integer, type integer, content text, quota integer, balance integer, balance_valid boolean)`,
	} {
		if err := db.Exec(ddl).Error; err != nil {
			t.Fatal(err)
		}
	}
	oldDB, oldCache := model.DB, quotaAllocationCache
	cache := &fakeQuotaCache{}
	model.DB, quotaAllocationCache = db, cache
	t.Cleanup(func() { model.DB, quotaAllocationCache = oldDB, oldCache })
	for _, sql := range []string{
		`INSERT INTO lc_distribution_merchant_quota_accounts (merchant_id, available_quota) VALUES (2, 5000000), (3, 5000000)`,
		`INSERT INTO lc_distribution_merchants (id, merchant_code, partner_login_enabled) VALUES (2, 'merchant-2', true), (3, 'merchant-3', true)`,
		`INSERT INTO users (id, merchant_id, role, status, quota) VALUES (10, 2, 1, 1, 1000000), (11, 3, 1, 1, 0), (12, 2, 1, 1, 0), (13, 2, 1, 1, 0)`,
		`INSERT INTO lc_user_ext (user_id, account_type, org_id) VALUES (12, 'enterprise', 1)`,
		`INSERT INTO lc_org_members (user_id, org_id, status) VALUES (13, 1, 1)`,
	} {
		if err := db.Exec(sql).Error; err != nil {
			t.Fatal(err)
		}
	}
	req := partnerAllocationRequest{MerchantID: 2, UserID: 10, OperationID: "alloc-1", AmountQuota: 2000000, Remark: "测试划拨"}
	if _, err := allocatePartnerUser(partnerAllocationRequest{MerchantID: 2, UserID: 11, OperationID: "cross", AmountQuota: 1, Remark: "cross"}); !errors.Is(err, errAllocationUserNotEligible) {
		t.Fatalf("cross merchant: %v", err)
	}
	if _, err := allocatePartnerUser(partnerAllocationRequest{MerchantID: 2, UserID: 12, OperationID: "enterprise", AmountQuota: 1, Remark: "enterprise"}); !errors.Is(err, errAllocationUserNotEligible) {
		t.Fatalf("enterprise: %v", err)
	}
	if _, err := allocatePartnerUser(partnerAllocationRequest{MerchantID: 2, UserID: 13, OperationID: "member", AmountQuota: 1, Remark: "member"}); !errors.Is(err, errAllocationUserNotEligible) {
		t.Fatalf("org member: %v", err)
	}
	first, err := allocatePartnerUser(req)
	if err != nil || first.MerchantBalanceAfter != 3000000 || *first.UserBalanceAfter != 3000000 {
		t.Fatalf("allocate: %+v, %v", first, err)
	}
	again, err := allocatePartnerUser(req)
	if err != nil || again.ID != first.ID || len(cache.deleted) != 2 {
		t.Fatalf("retry: %+v, %v, cache=%v", again, err, cache.deleted)
	}
	req.AmountQuota = 1
	if _, err := allocatePartnerUser(req); !errors.Is(err, errAllocationOperationConflict) {
		t.Fatalf("conflicting retry: %v", err)
	}
	if _, err := allocatePartnerUser(partnerAllocationRequest{MerchantID: 2, UserID: 10, OperationID: "over", AmountQuota: 3000001, Remark: "over"}); !errors.Is(err, errAllocationInsufficientPool) {
		t.Fatalf("overdraw: %v", err)
	}
	var count int64
	if err := db.Table("lc_distribution_merchant_quota_transactions").Count(&count).Error; err != nil || count != 1 {
		t.Fatalf("transactions=%d: %v", count, err)
	}
	if err := db.Table("lc_audit_logs").Count(&count).Error; err != nil || count != 1 {
		t.Fatalf("audit=%d: %v", count, err)
	}
	var userLog struct {
		UserID       int64
		Type         int
		Content      string
		Quota        int64
		Balance      int64
		BalanceValid bool
	}
	if err := db.Table("logs").Take(&userLog).Error; err != nil {
		t.Fatalf("user log: %v", err)
	}
	if userLog.UserID != 10 || userLog.Type != 3 || userLog.Quota != 2000000 || userLog.Balance != 3000000 || !userLog.BalanceValid || !strings.Contains(userLog.Content, "alloc-1") || !strings.Contains(userLog.Content, "测试划拨") {
		t.Fatalf("unexpected user log: %+v", userLog)
	}
	if err := db.Table("logs").Count(&count).Error; err != nil || count != 1 {
		t.Fatalf("user logs=%d: %v", count, err)
	}
	cache.invalidateErr = errors.New("redis down")
	if _, err := allocatePartnerUser(partnerAllocationRequest{MerchantID: 2, UserID: 10, OperationID: "cache-fail", AmountQuota: 1000000, Remark: "cache"}); err == nil {
		t.Fatal("expected cache invalidation failure")
	}
	cache.invalidateErr = nil
	if _, err := allocatePartnerUser(partnerAllocationRequest{MerchantID: 2, UserID: 10, OperationID: "cache-fail", AmountQuota: 1000000, Remark: "cache"}); err != nil {
		t.Fatalf("cache retry: %v", err)
	}
	if err := db.Exec(`DROP TABLE lc_audit_logs`).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := allocatePartnerUser(partnerAllocationRequest{MerchantID: 2, UserID: 10, OperationID: "rollback", AmountQuota: 1000000, Remark: "rollback"}); err == nil {
		t.Fatal("expected audit failure")
	}
	var balance, userQuota int64
	if err := db.Table("lc_distribution_merchant_quota_accounts").Select("available_quota").Where("merchant_id=2").Scan(&balance).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Table("users").Select("quota").Where("id=10").Scan(&userQuota).Error; err != nil {
		t.Fatal(err)
	}
	if balance != 2000000 || userQuota != 4000000 {
		t.Fatalf("rollback pool=%d user=%d", balance, userQuota)
	}
	if err := db.Table("logs").Count(&count).Error; err != nil || count != 2 {
		t.Fatalf("rollback left user logs=%d: %v", count, err)
	}
}

func TestPartnerQuotaHTTPUsesSessionMerchant(t *testing.T) {
	db, err := gorm.Open(sqlite.Open("file:partner_quota_http_test?mode=memory&cache=private"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	for _, sql := range []string{
		`CREATE TABLE lc_distribution_merchant_quota_accounts (merchant_id integer, available_quota integer)`,
		`CREATE TABLE lc_distribution_merchant_quota_transactions (id integer, merchant_id integer, user_id integer, operation_id text, kind text, amount_quota integer, merchant_balance_before integer, merchant_balance_after integer, user_balance_before integer, user_balance_after integer, remark text, created_at datetime)`,
		`CREATE TABLE users (id integer, merchant_id integer, quota integer, username text, deleted_at datetime, role integer)`,
		`INSERT INTO lc_distribution_merchant_quota_accounts VALUES (2, 5000000), (3, 9000000)`,
		`INSERT INTO lc_distribution_merchant_quota_transactions (id, merchant_id, user_id, operation_id, kind, amount_quota, merchant_balance_before, merchant_balance_after, user_balance_before, user_balance_after, remark) VALUES (1, 2, 10, 'alloc-test', 'allocation', 500000, 5000000, 4500000, 1000000, 1500000, 'test')`,
		`INSERT INTO users (id, merchant_id, quota, role) VALUES (10, 2, 1000000, 1), (11, 3, 9000000, 1)`,
	} {
		if err := db.Exec(sql).Error; err != nil {
			t.Fatal(err)
		}
	}
	previous := model.DB
	model.DB = db
	t.Cleanup(func() { model.DB = previous })
	gin.SetMode(gin.TestMode)
	r := gin.New()
	r.Use(func(c *gin.Context) { c.Set("partner_merchant_id", int64(2)); c.Next() })
	r.GET("/quota", PartnerQuotaAPI)
	r.GET("/quota/transactions", PartnerQuotaTransactionsAPI)
	r.GET("/users/:id/quota", PartnerUserQuotaAPI)
	for path, want := range map[string]struct {
		status int
		body   string
	}{
		"/quota":              {200, `"available_quota":5000000`},
		"/quota/transactions": {200, `"user_balance_before":1000000`},
		"/users/10/quota":     {200, `"quota":1000000`},
		"/users/11/quota":     {404, `"success":false`},
	} {
		w := httptest.NewRecorder()
		r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, path, nil))
		if w.Code != want.status || !strings.Contains(w.Body.String(), want.body) {
			t.Fatalf("%s: %d %s", path, w.Code, w.Body.String())
		}
	}
}

/*
 * 流水列表的两个「看着能用、其实会出事」的点，各一条断言。
 *
 * 1. 平台入池 / 调减 的 user_id 是 NULL。如果用了 INNER JOIN，这两类行会
 *    整行消失 —— 而它们恰恰是「谁把钱打进池子」的记录，最不能丢。
 *    LEFT JOIN 必须保留，且 username 落到空串。
 * 2. 条件没写全限定列名时，JOIN 上 users（同样有 merchant_id）会让 SQL
 *    直接报 ambiguous column —— 接口从 200 变 500。
 */
func TestPartnerQuotaTransactionsJoinKeepsPoolOnlyRows(t *testing.T) {
	db, err := gorm.Open(sqlite.Open("file:partner_quota_tx_join_test?mode=memory&cache=private"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	for _, sql := range []string{
		`CREATE TABLE lc_distribution_merchant_quota_transactions (id integer, merchant_id integer, user_id integer, operation_id text, kind text, amount_quota integer, merchant_balance_before integer, merchant_balance_after integer, user_balance_before integer, user_balance_after integer, remark text, created_at datetime)`,
		`CREATE TABLE users (id integer, merchant_id integer, quota integer, username text, deleted_at datetime, role integer)`,
		// 三条流水：一条点名用户，一条平台入池（user_id NULL），一条用户已不存在（悬空 user_id）
		`INSERT INTO lc_distribution_merchant_quota_transactions VALUES
			(1, 2, 10, 'alloc-a', 'allocation', 500000, 5000000, 4500000, 1000000, 1500000, '划拨', '2026-11-30 10:00:00'),
			(2, 2, NULL, 'fund-b', 'funding_add', 9000000, 0, 9000000, NULL, NULL, '平台入池', '2026-11-30 09:00:00'),
			(3, 2, 99, 'alloc-c', 'allocation', 100000, 4500000, 4400000, 0, 100000, '用户已删', '2026-11-30 08:00:00')`,
		`INSERT INTO users (id, merchant_id, quota, username, role) VALUES (10, 2, 1500000, 'alice', 1)`,
	} {
		if err := db.Exec(sql).Error; err != nil {
			t.Fatal(err)
		}
	}
	previous := model.DB
	model.DB = db
	t.Cleanup(func() { model.DB = previous })

	gin.SetMode(gin.TestMode)
	r := gin.New()
	r.Use(func(c *gin.Context) { c.Set("partner_merchant_id", int64(2)); c.Next() })
	r.GET("/quota/transactions", PartnerQuotaTransactionsAPI)

	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/quota/transactions", nil))
	if w.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", w.Code, w.Body.String())
	}

	var body struct {
		Data struct {
			Total int64                    `json:"total"`
			Items []map[string]interface{} `json:"items"`
		} `json:"data"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatalf("unmarshal: %v (%s)", err, w.Body.String())
	}
	// 三行都在：LEFT JOIN 不能把 user_id 为 NULL / 悬空的两行吃掉
	if body.Data.Total != 3 || len(body.Data.Items) != 3 {
		t.Fatalf("total=%d items=%d, 期望 3/3：%s", body.Data.Total, len(body.Data.Items), w.Body.String())
	}
	// 时间倒序：alloc-a → fund-b → alloc-c
	if body.Data.Items[0]["operation_id"] != "alloc-a" || body.Data.Items[2]["operation_id"] != "alloc-c" {
		t.Fatalf("排序不对：%s", w.Body.String())
	}
	// 有用户的行要带出 username；无用户的行是空串而不是 null
	if body.Data.Items[0]["username"] != "alice" {
		t.Fatalf("期望 username=alice，实际 %v", body.Data.Items[0]["username"])
	}
	if got, exists := body.Data.Items[1]["username"]; !exists || got != "" {
		t.Fatalf("平台入池行 username 应为空串，实际 %v (存在=%v)", got, exists)
	}
	if body.Data.Items[1]["user_id"] != nil {
		t.Fatalf("平台入池行 user_id 应为 null，实际 %v", body.Data.Items[1]["user_id"])
	}
}
