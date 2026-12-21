import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Checkbox, Form, Input, InputNumber, Radio, Select, Switch, theme } from 'antd';
import { useTranslation } from 'react-i18next';
import { FormDrawer } from '../../ui/FormDrawer';
import { addToken, getTokenKey, getTokens, updateToken } from '../../api';
import { notifyApiError, notifyApiSuccess, notifyApiErrorFromErr } from '../../lib/notifyApi';
import { fromQuota, getCurrencySymbol, toQuota } from '../../utils';
import { useQuotaPerUnit } from '../../contexts/StatusContext';
import type { Token } from '../../types';
import { parseTokenIpWhitelist } from './tokenIpWhitelist';
import { TokenModelLimitsFields } from './TokenModelLimitsFields';
import { parseTokenModelLimits, serializeTokenModelLimits } from './tokenModelLimits';
import { createDefaultTokenName, resolveTokenExpiry } from './tokenCreation';
import './tokenCreation.css';

const MAX_CREDIT_LIMIT = 1_000_000_000;
const EXPIRATION_OPTIONS = [
  { labelKey: 'expire1Day', value: 1 },
  { labelKey: 'expire7Days', value: 7 },
  { labelKey: 'expire30Days', value: 30 },
  { labelKey: 'expire90Days', value: 90 },
  { labelKey: 'expire180Days', value: 180 },
  { labelKey: 'expire365Days', value: 365 },
] as const;

function resolveExpirationDays(token: Token): number {
  if (token.expired_time <= 0) return 30;
  const remainDays = Math.max(1, Math.ceil((token.expired_time - Date.now() / 1000) / 86400));
  return EXPIRATION_OPTIONS.reduce((prev, curr) =>
    Math.abs(curr.value - remainDays) < Math.abs(prev.value - remainDays) ? curr : prev,
  ).value;
}

type TokenFormValues = {
  name: string;
  ipMode: 'all' | 'whitelist';
  allowIps?: string;
  creditLimit?: number;
  quotaLimited: boolean;
  expirationMode: 'never' | 'custom';
  expirationDays: number;
  isDefault: boolean;
  generateAKSK?: boolean;
  restrictModels: boolean;
  allowedModels: string[];
};

export interface TokenFormDrawerProps {
  open: boolean;
  editingToken: Token | null;
  onClose: () => void;
  onSuccess: () => void;
  onCreated: (fullKey: string) => void;
  akskAvailable?: boolean;
  onAKSKCreated?: (accessKey: string, secretKey: string, tokenKey: string) => void;
}

export function TokenFormDrawer({
  open, editingToken, onClose, onSuccess, onCreated, akskAvailable = false, onAKSKCreated,
}: TokenFormDrawerProps) {
  const { t } = useTranslation();
  const { token: themeToken } = theme.useToken();
  const qpu = useQuotaPerUnit();
  const [form] = Form.useForm<TokenFormValues>();
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const modelLimitsEditedRef = useRef(false);
  const expiryEditedRef = useRef(false);
  const name = Form.useWatch('name', form) ?? '';
  const quotaLimited = Form.useWatch('quotaLimited', form) ?? false;
  const expirationMode = Form.useWatch('expirationMode', form) ?? 'never';
  const expirationDays = Form.useWatch('expirationDays', form) ?? 30;
  const ipMode = Form.useWatch('ipMode', form) ?? 'all';
  const restrictModels = Form.useWatch('restrictModels', form) ?? false;
  const allowedModels: string[] = Form.useWatch('allowedModels', form) ?? [];
  const expirationSelectOptions = useMemo(
    () => EXPIRATION_OPTIONS.map((opt) => ({ label: t(opt.labelKey), value: opt.value })), [t],
  );
  const expiryTimestamp = resolveTokenExpiry(expirationMode, expirationDays, editingToken?.expired_time, expiryEditedRef.current);

  useEffect(() => {
    if (!open) return;
    modelLimitsEditedRef.current = false;
    expiryEditedRef.current = false;
    form.resetFields();
    form.setFieldsValue(editingToken ? {
      name: editingToken.name,
      ipMode: editingToken.allow_ips?.trim() ? 'whitelist' : 'all',
      allowIps: editingToken.allow_ips ?? '',
      restrictModels: editingToken.model_limits_enabled ?? false,
      allowedModels: parseTokenModelLimits(editingToken.model_limits),
      quotaLimited: !editingToken.unlimited_quota,
      creditLimit: editingToken.unlimited_quota ? undefined : fromQuota(editingToken.remain_quota, qpu),
      expirationMode: editingToken.expired_time === -1 ? 'never' : 'custom',
      expirationDays: resolveExpirationDays(editingToken),
      isDefault: editingToken.default ?? false,
      generateAKSK: false,
    } : {
      name: createDefaultTokenName(),
      ipMode: 'all', allowIps: '', quotaLimited: false,
      expirationMode: 'never', expirationDays: 30,
      isDefault: false, generateAKSK: false, restrictModels: false, allowedModels: [],
    });
  }, [open, editingToken, form, qpu]);

  const handleFinish = async (values: TokenFormValues) => {
    if (submittingRef.current) return;
    const keyName = values.name.trim();
    if (!keyName) { notifyApiError(t('fieldRequired')); return; }
    const whitelist = parseTokenIpWhitelist(values.ipMode === 'whitelist' ? values.allowIps : '', editingToken?.allow_ips);
    if (!whitelist.valid) {
      form.setFields([{ name: 'allowIps', errors: [t('tokenIpWhitelistInvalidLine', { line: whitelist.line })] }]);
      return;
    }
    if (values.ipMode === 'whitelist' && !whitelist.value.trim()) {
      form.setFields([{ name: 'allowIps', errors: [t('apiKeyCreate.ipRequired')] }]); return;
    }
    if (values.quotaLimited) {
      const limit = Number(values.creditLimit);
      if (!Number.isFinite(limit) || limit < 0 || limit > MAX_CREDIT_LIMIT) {
        form.setFields([{ name: 'creditLimit', errors: [t('apiKeyCreate.quotaInvalid')] }]); return;
      }
    }
    submittingRef.current = true;
    setSubmitting(true);
    try {
      const payload: Record<string, unknown> = {
        name: keyName,
        allow_ips: whitelist.value,
        unlimited_quota: !values.quotaLimited,
        expired_time: resolveTokenExpiry(values.expirationMode, values.expirationDays, editingToken?.expired_time, expiryEditedRef.current),
        self_selectable: true,
        model_limits_enabled: values.restrictModels,
        model_limits: serializeTokenModelLimits(values.restrictModels, values.allowedModels ?? [],
          editingToken?.model_limits_enabled && !modelLimitsEditedRef.current ? editingToken.model_limits : undefined),
        default: values.isDefault,
      };
      if (values.quotaLimited) payload.remain_quota = toQuota(Number(values.creditLimit), qpu);
      if (!editingToken && akskAvailable && values.generateAKSK) payload.generate_aksk = true;
      if (editingToken) {
        payload.id = editingToken.id;
        const res = await updateToken(payload);
        if (!res.data.success) { notifyApiError(res.data.message); return; }
        notifyApiSuccess(t('operationSuccess'));
        onClose(); onSuccess();
      } else {
        const res = await addToken(payload);
        if (!res.data.success) { notifyApiError(res.data.message); return; }
        onClose();
        if (res.data.data?.access_key && res.data.data?.secret_key) {
          onAKSKCreated?.(res.data.data.access_key, res.data.data.secret_key, res.data.data.token_key);
        } else {
          const listRes = await getTokens({ p: 1, page_size: 1 });
          const items = listRes.data.success ? listRes.data.data?.items ?? [] : [];
          if (items.length) {
            const keyRes = await getTokenKey(items[0].id);
            if (keyRes.data.success) {
              const rawKey = keyRes.data.data?.key || '';
              onCreated(rawKey.startsWith('sk-') ? rawKey : `sk-${rawKey}`);
            }
          }
        }
        onSuccess();
      }
    } catch (err) { notifyApiErrorFromErr(err, { fallbackKey: 'operationFailed' }); }
    finally { submittingRef.current = false; setSubmitting(false); }
  };

  const formStyle = {
    '--token-create-primary': themeToken.colorPrimary,
    '--token-create-primary-soft': themeToken.colorPrimaryBg,
    '--token-create-primary-border': themeToken.colorPrimaryBorder,
  } as React.CSSProperties;
  return (
    <FormDrawer open={open} title={editingToken ? t('apiKeyCreate.editTitle') : t('apiKeyCreate.title')}
      width="min(1040px, 100vw)" onClose={() => { if (!submittingRef.current) onClose(); }}
      onSubmit={() => void form.submit()} loading={submitting} destroyOnClose
      submitText={editingToken ? t('saveChanges') : t('create')}
      submitDisabled={!name.trim() || (restrictModels && !allowedModels.length)}>
      <Form form={form} className="token-create-form" style={formStyle} disabled={submitting}
        layout="vertical" colon={false} labelAlign="left" validateTrigger={[]}
        onValuesChange={(changed) => {
          if ('allowedModels' in changed || 'restrictModels' in changed) modelLimitsEditedRef.current = true;
          if ('expirationMode' in changed || 'expirationDays' in changed) expiryEditedRef.current = true;
        }} onFinish={(values) => void handleFinish(values)}>
        <Form.Item name="name" label={<span className="token-create-name-label"><span>{t('name')}</span><span>{t('apiKeyCreate.nameLimit')}</span></span>}
          rules={[{ required: true, whitespace: true, message: t('fieldRequired') }, { max: 50, message: t('apiKeyCreate.nameLimit') }]}>
          <Input maxLength={50} allowClear placeholder={t('apiKeyCreate.namePlaceholder')} />
        </Form.Item>

        <div className={`token-create-layout${restrictModels ? '' : ' token-create-layout--all'}`}>
          <TokenModelLimitsFields open={open} disabled={submitting} />
          <section className="token-create-security" aria-label={t('apiKeyCreate.security')}>
            <div className="token-create-section-heading">{t('apiKeyCreate.security')}</div>

            <div className="token-create-setting-group">
              <Form.Item name="expirationMode" label={t('apiKeyCreate.validity')} rules={[{ required: true }]}>
                <Radio.Group options={[
                  { value: 'never', label: t('apiKeyCreate.never') },
                  { value: 'custom', label: t('apiKeyCreate.customExpiry') },
                ]} />
              </Form.Item>
              {expirationMode === 'custom' && <Form.Item name="expirationDays" className="token-create-dependent"
                rules={[{ required: true, message: t('fieldRequired') }]}
                extra={<span className="token-create-hint">{t('apiKeyCreate.expiresAt', { time: new Date(expiryTimestamp * 1000).toLocaleString() })}</span>}>
                <Select aria-label={t('apiKeyCreate.customExpiry')} options={expirationSelectOptions} />
              </Form.Item>}
            </div>

            <div className="token-create-setting-group">
              <Form.Item name="ipMode" label={t('apiKeyCreate.ipAccess')}>
                <Radio.Group options={[
                  { value: 'all', label: t('apiKeyCreate.allIPs') },
                  { value: 'whitelist', label: t('apiKeyCreate.selectedIPs') },
                ]} />
              </Form.Item>
              {ipMode === 'whitelist' && <Form.Item name="allowIps" className="token-create-dependent"
                extra={t('tokenIpWhitelistHint')} validateTrigger="onBlur" rules={[{
                  validator: async (_, value: string | undefined) => {
                    if (!value?.trim()) throw new Error(t('apiKeyCreate.ipRequired'));
                    const result = parseTokenIpWhitelist(value, editingToken?.allow_ips);
                    if (!result.valid) throw new Error(t('tokenIpWhitelistInvalidLine', { line: result.line }));
                  },
                }]}>
                <Input.TextArea aria-label={t('apiKeyCreate.selectedIPs')} allowClear autoSize={{ minRows: 3, maxRows: 6 }}
                  placeholder={'203.0.113.10\n198.51.100.0/24'} />
              </Form.Item>}
            </div>

            <div className="token-create-switch-card">
              <div className="token-create-switch-row">
                <div><label className="token-create-switch-title" htmlFor="quotaLimited">{t('apiKeyCreate.quotaControl')}</label>
                  <span className="token-create-switch-description">{t('apiKeyCreate.quotaHint')}</span></div>
                <Form.Item name="quotaLimited" valuePropName="checked" noStyle><Switch id="quotaLimited" aria-label={t('apiKeyCreate.quotaControl')} /></Form.Item>
              </div>
              {quotaLimited && <Form.Item name="creditLimit" className="token-create-quota-input"
                rules={[{ required: true, message: t('fieldRequired') }]}>
                <InputNumber aria-label={t('apiKeyCreate.quotaControl')} min={0} max={MAX_CREDIT_LIMIT} precision={4} step={0.01}
                  prefix={getCurrencySymbol()} placeholder={t('apiKeyCreate.quotaPlaceholder')} />
              </Form.Item>}
            </div>
            <div className="token-create-switch-card token-create-switch-row">
              <div><label className="token-create-switch-title" htmlFor="isDefault">{t('apiKeyCreate.defaultKey')}</label>
                <span className="token-create-switch-description">{t('tokenDefaultUseHint')}</span></div>
              <Form.Item name="isDefault" valuePropName="checked" noStyle><Switch id="isDefault" aria-label={t('apiKeyCreate.defaultKey')} /></Form.Item>
            </div>
            {!editingToken && akskAvailable && <Form.Item name="generateAKSK" valuePropName="checked" className="token-create-aksk">
              <Checkbox>{t('apiKeyCreate.generateAKSK')}</Checkbox>
            </Form.Item>}
          </section>
        </div>
      </Form>
    </FormDrawer>
  );
}
