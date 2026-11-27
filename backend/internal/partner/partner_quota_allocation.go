package partner

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/go-redis/redis/v8"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"partner/internal/common"
	"partner/internal/model"
)

var (
	errAllocationInvalid           = errors.New("划拨参数无效")
	errAllocationPoolNotFound      = errors.New("商户总池不存在")
	errAllocationUserNotEligible   = errors.New("用户不属于当前商户、已停用或不是个人用户")
	errAllocationInsufficientPool  = errors.New("商户总池余额不足")
	errAllocationOverflow          = errors.New("额度超出范围")
	errAllocationOperationConflict = errors.New("交易号已用于其他请求")
	errAllocationCacheUnavailable  = errors.New("用户额度缓存不可用，请稍后重试")
)

var operationIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

type allocationCache interface {
	Ping(context.Context) error
	Invalidate(context.Context, int64) error
}

type redisAllocationCache struct{ client *redis.Client }

func (r redisAllocationCache) Ping(ctx context.Context) error { return r.client.Ping(ctx).Err() }
func (r redisAllocationCache) Invalidate(ctx context.Context, userID int64) error {
	return r.client.Del(ctx, fmt.Sprintf("user:%d", userID)).Err()
}

var quotaAllocationCache allocationCache

// ConfigureQuotaCache uses the same Redis URL and DB index as the user backend.
// An unset URL leaves read-only partner features working, but allocation returns 503.
func ConfigureQuotaCache(rawURL string) error {
	if rawURL == "" {
		quotaAllocationCache = nil
		return nil
	}
	options, err := redis.ParseURL(rawURL)
	if err != nil {
		return err
	}
	quotaAllocationCache = redisAllocationCache{client: redis.NewClient(options)}
	return nil
}

type partnerAllocationRequest struct {
	MerchantID      int64
	UserID          int64
	OperationID     string
	AmountQuota     int64
	Remark          string
	ClientIP        string
	ClientUserAgent string
}

type partnerAllocationTransaction struct {
	ID                    int64     `json:"id" gorm:"primaryKey;column:id"`
	OperationID           string    `json:"operation_id" gorm:"column:operation_id"`
	RequestFingerprint    []byte    `json:"-" gorm:"column:request_fingerprint"`
	MerchantID            int64     `json:"merchant_id" gorm:"column:merchant_id"`
	UserID                *int64    `json:"user_id" gorm:"column:user_id"`
	Kind                  string    `json:"kind" gorm:"column:kind"`
	AmountQuota           int64     `json:"amount_quota" gorm:"column:amount_quota"`
	MerchantDelta         int64     `json:"merchant_delta" gorm:"column:merchant_delta"`
	MerchantBalanceBefore int64     `json:"merchant_balance_before" gorm:"column:merchant_balance_before"`
	MerchantBalanceAfter  int64     `json:"merchant_balance_after" gorm:"column:merchant_balance_after"`
	UserBalanceBefore     *int64    `json:"user_balance_before" gorm:"column:user_balance_before"`
	UserBalanceAfter      *int64    `json:"user_balance_after" gorm:"column:user_balance_after"`
	OperatorType          string    `json:"operator_type" gorm:"column:operator_type"`
	OperatorID            int64     `json:"operator_id" gorm:"column:operator_id"`
	Remark                string    `json:"remark" gorm:"column:remark"`
	CreatedAt             time.Time `json:"created_at" gorm:"column:created_at"`
}

func (partnerAllocationTransaction) TableName() string {
	return "lc_distribution_merchant_quota_transactions"
}

func allocatePartnerUser(req partnerAllocationRequest) (*partnerAllocationTransaction, error) {
	if req.MerchantID <= 1 || req.UserID <= 0 || req.AmountQuota <= 0 || len(req.OperationID) == 0 || len(req.OperationID) > 64 || !operationIDPattern.MatchString(req.OperationID) {
		return nil, errAllocationInvalid
	}
	req.Remark = strings.TrimSpace(req.Remark)
	if req.Remark == "" || len([]rune(req.Remark)) > 500 {
		return nil, errAllocationInvalid
	}
	cache := quotaAllocationCache
	if cache == nil {
		return nil, errAllocationCacheUnavailable
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if err := cache.Ping(ctx); err != nil {
		return nil, errAllocationCacheUnavailable
	}
	fingerprint := sha256.Sum256([]byte(fmt.Sprintf("%d\x00%d\x00%d\x00%s", req.MerchantID, req.UserID, req.AmountQuota, req.Remark)))
	lookup := func(db *gorm.DB) (*partnerAllocationTransaction, error) {
		var previous partnerAllocationTransaction
		err := db.Where("operation_id = ?", req.OperationID).First(&previous).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, nil
		}
		if err != nil {
			return nil, err
		}
		if !bytes.Equal(previous.RequestFingerprint, fingerprint[:]) || previous.Kind != "allocation" {
			return nil, errAllocationOperationConflict
		}
		return &previous, nil
	}
	var result *partnerAllocationTransaction
	err := model.DB.Transaction(func(tx *gorm.DB) error {
		if old, err := lookup(tx); err != nil {
			return err
		} else if old != nil {
			result = old
			return nil
		}
		var account partnerQuotaAccount
		if err := tx.Table("lc_distribution_merchant_quota_accounts").Clauses(clause.Locking{Strength: "UPDATE"}).Where("merchant_id = ?", req.MerchantID).Take(&account).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return errAllocationPoolNotFound
			}
			return err
		}
		if old, err := lookup(tx); err != nil {
			return err
		} else if old != nil {
			result = old
			return nil
		}
		var merchant struct {
			MerchantCode        string
			PartnerLoginEnabled bool
		}
		if err := tx.Table("lc_distribution_merchants").Select("merchant_code, partner_login_enabled").Where("id = ?", req.MerchantID).Take(&merchant).Error; err != nil {
			return err
		}
		if !merchant.PartnerLoginEnabled {
			return errAllocationPoolNotFound
		}
		var user struct {
			ID         int64
			Username   string
			MerchantID *int64
			Role       int
			Status     int
			Quota      int64
		}
		if err := tx.Table("users").Clauses(clause.Locking{Strength: "UPDATE"}).Select("id, username, merchant_id, role, status, quota").Where("id = ? AND deleted_at IS NULL", req.UserID).Take(&user).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return errAllocationUserNotEligible
			}
			return err
		}
		if user.MerchantID == nil || *user.MerchantID != req.MerchantID || user.Status != partnerUserStatusEnabled || (user.Role != common.RoleGuestUser && user.Role != common.RoleCommonUser) {
			return errAllocationUserNotEligible
		}
		var enterpriseCount int64
		if err := tx.Table("lc_user_ext").Where("user_id = ? AND (account_type = ? OR org_id > 0)", req.UserID, "enterprise").Count(&enterpriseCount).Error; err != nil {
			return err
		}
		if enterpriseCount > 0 {
			return errAllocationUserNotEligible
		}
		if err := tx.Table("lc_org_members").Where("user_id = ? AND status = 1", req.UserID).Count(&enterpriseCount).Error; err != nil {
			return err
		}
		if enterpriseCount > 0 {
			return errAllocationUserNotEligible
		}
		if account.AvailableQuota < req.AmountQuota {
			return errAllocationInsufficientPool
		}
		if user.Quota > math.MaxInt64-req.AmountQuota {
			return errAllocationOverflow
		}
		poolAfter := account.AvailableQuota - req.AmountQuota
		userBefore, userAfter := user.Quota, user.Quota+req.AmountQuota
		if err := tx.Table("lc_distribution_merchant_quota_accounts").Where("merchant_id = ?", req.MerchantID).Updates(map[string]any{"available_quota": poolAfter, "updated_at": time.Now()}).Error; err != nil {
			return err
		}
		if err := tx.Table("users").Where("id = ?", req.UserID).Update("quota", gorm.Expr("quota + ?", req.AmountQuota)).Error; err != nil {
			return err
		}
		record := &partnerAllocationTransaction{OperationID: req.OperationID, RequestFingerprint: fingerprint[:], MerchantID: req.MerchantID, UserID: &req.UserID, Kind: "allocation", AmountQuota: req.AmountQuota, MerchantDelta: -req.AmountQuota, MerchantBalanceBefore: account.AvailableQuota, MerchantBalanceAfter: poolAfter, UserBalanceBefore: &userBefore, UserBalanceAfter: &userAfter, OperatorType: "partner", OperatorID: req.MerchantID, Remark: req.Remark}
		if err := tx.Create(record).Error; err != nil {
			return err
		}
		// The user-facing manage log shares the allocation transaction and operation ID.
		// All extra allocation context stays in content; the logs schema is unchanged.
		content := fmt.Sprintf("分销商户额度划拨到账；交易号：%s；商户：%s (#%d)；原因：%s", req.OperationID, merchant.MerchantCode, req.MerchantID, req.Remark)
		if err := tx.Table("logs").Create(map[string]any{
			"user_id": req.UserID, "username": user.Username, "created_at": time.Now().Unix(),
			"type": 3, "content": content, "quota": req.AmountQuota,
			"balance": userAfter, "balance_valid": true,
		}).Error; err != nil {
			return err
		}
		detail, err := json.Marshal(map[string]any{"operation_id": req.OperationID, "merchant_id": req.MerchantID, "user_id": req.UserID, "amount_quota": req.AmountQuota, "merchant_balance_before": account.AvailableQuota, "merchant_balance_after": poolAfter, "user_balance_before": userBefore, "user_balance_after": userAfter, "remark": req.Remark, "source": "partner"})
		if err != nil {
			return err
		}
		ua := req.ClientUserAgent
		if len(ua) > 500 {
			ua = ua[:500]
		}
		if err := tx.Table("lc_audit_logs").Create(map[string]any{"user_id": nil, "username": merchant.MerchantCode, "action": "merchant_user_allocate", "resource": "merchant_quota", "resource_id": fmt.Sprint(record.ID), "detail": string(detail), "ip": req.ClientIP, "user_agent": ua, "created_at": time.Now().Unix()}).Error; err != nil {
			return err
		}
		result = record
		return nil
	})
	if err != nil {
		if old, lookupErr := lookup(model.DB); lookupErr != nil {
			return nil, lookupErr
		} else if old != nil {
			result = old
		} else {
			return nil, err
		}
	}
	// On an ambiguous response, the same operation ID retries only cache invalidation.
	ctx, cancel = context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if err := cache.Invalidate(ctx, req.UserID); err != nil {
		return nil, fmt.Errorf("额度已入账，缓存清理失败；请用相同交易号重试: %w", err)
	}
	return result, nil
}

func PartnerAllocateAPI(c *gin.Context) {
	merchantID, ok := partnerPoolID(c)
	if !ok {
		return
	}
	userID, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil || userID <= 0 {
		partnerError(c, http.StatusBadRequest, "用户 ID 无效")
		return
	}
	var input struct {
		OperationID string `json:"operation_id"`
		AmountQuota int64  `json:"amount_quota"`
		Remark      string `json:"remark"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		partnerError(c, http.StatusBadRequest, "划拨参数无效")
		return
	}
	record, err := allocatePartnerUser(partnerAllocationRequest{MerchantID: merchantID, UserID: userID, OperationID: input.OperationID, AmountQuota: input.AmountQuota, Remark: input.Remark, ClientIP: c.ClientIP(), ClientUserAgent: c.Request.UserAgent()})
	if err != nil {
		status := http.StatusInternalServerError
		switch {
		case errors.Is(err, errAllocationInvalid):
			status = http.StatusBadRequest
		case errors.Is(err, errAllocationPoolNotFound):
			status = http.StatusNotFound
		case errors.Is(err, errAllocationUserNotEligible), errors.Is(err, errAllocationInsufficientPool), errors.Is(err, errAllocationOverflow), errors.Is(err, errAllocationOperationConflict):
			status = http.StatusConflict
		case errors.Is(err, errAllocationCacheUnavailable):
			status = http.StatusServiceUnavailable
		}
		message := err.Error()
		if status == http.StatusInternalServerError {
			message = "划拨状态待确认，请用相同交易号重试"
		}
		partnerError(c, status, message)
		return
	}
	c.JSON(http.StatusOK, gin.H{"success": true, "data": record})
}
