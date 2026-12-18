import React, { useEffect, useMemo, useState } from 'react';
import { Alert, Button, Checkbox, Flex, Form, Input, Radio, Spin, Tag, Tooltip, Typography } from 'antd';
import { CheckCircleOutlined, CopyOutlined, ExclamationCircleOutlined, InfoCircleOutlined, SafetyCertificateOutlined } from '@ant-design/icons';
import { useTranslation } from 'react-i18next';
import { getMyModelAuthorizations } from '../../api';
import type { MyAuthorizedModel, MyModelAuthorizations } from '../../api';
import { copyToClipboard } from '../../utils';
import { notifyApiError, notifyApiSuccess } from '../../lib/notifyApi';
import { selectVisibleModels } from './tokenCreation';

type ModelEntry = MyAuthorizedModel & { source: 'default' | 'limited' };
const MODEL_TYPE_COLORS: Record<string, string> = {
  llm: 'blue', audio: 'cyan', image: 'purple', video: 'magenta', embedding: 'geekblue',
};
interface SelectorProps {
  value?: string[];
  onChange?: (value: string[]) => void;
  entries: ModelEntry[];
  loading: boolean;
  ready: boolean;
  disabled: boolean;
}
function ModelCards({ value = [], onChange, entries, loading, ready, disabled }: SelectorProps) {
  const { t } = useTranslation();
  const [search, setSearch] = useState('');
  const categoryLabel = (category: string) => ['llm', 'audio', 'image', 'video', 'embedding'].includes(category)
    ? t(`myModels.category.${category}`) : t('myModels.category.other');
  const visible = entries.filter((item) => [item.model_name, item.category, categoryLabel(item.category),
    t(item.source === 'default' ? 'myModels.default' : 'myModels.limited')].join(' ').toLowerCase().includes(search.trim().toLowerCase()));
  const known = new Set(entries.map((item) => item.model_name));
  const savedUnavailable = ready ? value.filter((name) => !known.has(name)) : [];
  const change = (name: string, checked: boolean) => {
    onChange?.(checked ? selectVisibleModels(value, [name]) : value.filter((item) => item !== name));
  };
  const copyName = async (name: string) => {
    if (await copyToClipboard(name)) notifyApiSuccess(t('copied'));
    else notifyApiError(t('apiKeyCreate.copyFailed'));
  };
  return (
    <div className="token-model-catalog">
      <div className="token-create-info">
        <InfoCircleOutlined aria-hidden />
        <span>{t('apiKeyCreate.modelHint')}</span>
      </div>
      <div className="token-model-toolbar">
        <Input.Search value={search} allowClear placeholder={t('apiKeyCreate.modelSearch')}
          onChange={(event) => setSearch(event.target.value)} disabled={disabled} />
        <div className="token-model-toolbar-actions">
          <Button type="link" size="small" disabled={disabled || !visible.length || loading}
            onClick={() => onChange?.(selectVisibleModels(value, visible.map((item) => item.model_name)))}>{t('apiKeyCreate.selectVisible')}</Button>
          <span aria-hidden>·</span>
          <Button type="link" size="small" disabled={disabled || !value.length} onClick={() => onChange?.([])}>{t('apiKeyCreate.clear')}</Button>
        </div>
      </div>
      <Spin spinning={loading}>
        <div className="token-model-grid">
          {visible.map((item) => <div key={item.model_name} className={`token-model-card${value.includes(item.model_name) ? ' is-selected' : ''}`}>
            <Checkbox checked={value.includes(item.model_name)} disabled={disabled}
              onChange={(event) => change(item.model_name, event.target.checked)}>
              <span className="token-model-card-content">
                <span className="token-model-card-name">{item.model_name}</span>
                <span className="token-model-card-meta">
                  <Tag color={MODEL_TYPE_COLORS[item.category]} className="token-model-type">{categoryLabel(item.category)}</Tag>
                  <Tag className="token-model-source" color={item.source === 'default' ? 'green' : 'gold'}
                    icon={item.source === 'default' ? <CheckCircleOutlined /> : <SafetyCertificateOutlined />}>
                    {t(item.source === 'default' ? 'myModels.default' : 'myModels.limited')}
                  </Tag>
                  {!item.available && <Tooltip title={t(`myModels.status.${item.status}`)}>
                    <Tag color="warning" icon={<ExclamationCircleOutlined />}>{t('myModels.unavailable')}</Tag>
                  </Tooltip>}
                </span>
              </span>
            </Checkbox>
            <Tooltip title={t('apiKeyCreate.copyModel')}>
              <Button type="text" size="small" icon={<CopyOutlined />} disabled={disabled}
                aria-label={t('apiKeyCreate.copyModelName', { name: item.model_name })}
                onClick={(event) => { event.stopPropagation(); void copyName(item.model_name); }} />
            </Tooltip>
          </div>)}
          {!loading && ready && !visible.length && <Typography.Text type="secondary" className="token-model-empty">{t('myModels.noMatches')}</Typography.Text>}
        </div>
      </Spin>
      {savedUnavailable.length > 0 && <div className="token-model-saved-unavailable">
        <Typography.Text type="secondary">{t('tokenModels.unlisted')}</Typography.Text>
        {savedUnavailable.map((name) => <Checkbox key={name} checked disabled={disabled} onChange={() => change(name, false)}>{name}</Checkbox>)}
      </div>}
    </div>
  );
}

export function TokenModelLimitsFields({ open, disabled = false }: { open: boolean; disabled?: boolean }) {
  const { t } = useTranslation();
  const form = Form.useFormInstance();
  const enabled = Form.useWatch('restrictModels', form) ?? false;
  const selected: string[] = Form.useWatch('allowedModels', form) ?? [];
  const [data, setData] = useState<MyModelAuthorizations | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setData(null); setLoading(true); setFailed(false);
    getMyModelAuthorizations().then((res) => {
      if (cancelled) return;
      if (!res.data.success) { setFailed(true); return; }
      setData(res.data.data);
    }).catch(() => { if (!cancelled) setFailed(true); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [open, reload]);
  const entries = useMemo<ModelEntry[]>(() => [
    ...(data?.default_models ?? []).map((item) => ({ ...item, source: 'default' as const })),
    ...(data?.limited_models ?? []).map((item) => ({ ...item, source: 'limited' as const })),
  ], [data]);
  return (
    <section className="token-create-model-access" aria-label={t('apiKeyCreate.modelAccess')}>
      <div className="token-create-section-heading">{t('apiKeyCreate.modelAccess')}</div>
      <div className="token-create-permission-mode">
        <Form.Item name="restrictModels" noStyle>
          <Radio.Group optionType="button" disabled={disabled} options={[
            { value: false, label: t('apiKeyCreate.allModels') },
            { value: true, label: t('apiKeyCreate.customModels') },
          ]} />
        </Form.Item>
        <Tag className="token-create-count">{loading ? t('loading') : enabled
          ? t('apiKeyCreate.selectedCount', { count: selected.length })
          : t('apiKeyCreate.catalogCount', { count: entries.length })}</Tag>
      </div>
      {!enabled && <Typography.Paragraph type="secondary" className="token-create-all-hint">{t('apiKeyCreate.allModelsHint')}</Typography.Paragraph>}
      {failed && <Alert type="error" showIcon message={t('myModels.loadFailed')}
        action={<Button size="small" disabled={disabled} onClick={() => setReload((n) => n + 1)}>{t('refresh')}</Button>} />}
      {enabled && <Form.Item name="allowedModels" className="token-create-model-field" rules={[{
        validator: async (_, names: string[] | undefined) => { if (!names?.length) throw new Error(t('apiKeyCreate.modelsRequired')); },
      }]}>
        <ModelCards entries={entries} loading={loading} ready={data != null} disabled={disabled} />
      </Form.Item>}
    </section>
  );
}
