import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Button, Flex, Input, Space, Tabs, Tag, Tooltip, Typography } from 'antd';
import { ReloadOutlined } from '@ant-design/icons';
import { useTranslation } from 'react-i18next';
import { getMyModelAuthorizations } from '../api';
import type { MyAuthorizedModel, MyModelAuthorizations } from '../api';
import { useUser } from '../contexts/UserContext';
import { AsyncTableCard } from '../components/AsyncTableCard';
import { AppPageHeader } from '../ui/appLayout';
import { LayoutMainOutletSection } from '../ui/layoutMainContent';
import { localListPagination } from '../utils/tablePagination';

export default function MyModels() {
  const { t } = useTranslation();
  const { user } = useUser();
  const [data, setData] = useState<MyModelAuthorizations | null>(null);
  const [tab, setTab] = useState<'default' | 'limited'>('default');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const requestVersion = useRef(0);
  const load = useCallback(async () => {
    const version = ++requestVersion.current;
    setData(null); setFailed(false); setLoading(true);
    if (!user?.id) { setLoading(false); return; }
    try {
      const res = await getMyModelAuthorizations();
      if (version !== requestVersion.current) return;
      if (!res.data.success) { setFailed(true); return; }
      setData(res.data.data);
    } catch {
      if (version === requestVersion.current) setFailed(true);
    } finally {
      if (version === requestVersion.current) setLoading(false);
    }
  }, [user?.id]);
  useEffect(() => {
    setPage(1); void load();
    return () => { requestVersion.current++; };
  }, [load]);

  const rows = useMemo(() => {
    const models = tab === 'default' ? data?.default_models : data?.limited_models;
    const keyword = search.trim().toLowerCase();
    return (models ?? []).filter((item) => item.model_name.toLowerCase().includes(keyword));
  }, [data, tab, search]);
  const categoryLabel = (category: string) => {
    const known = ['llm', 'audio', 'image', 'video', 'embedding'];
    return known.includes(category) ? t(`myModels.category.${category}`) : t('myModels.category.other');
  };
  return (
    <LayoutMainOutletSection>
      <AppPageHeader title={t('myModels.title')} subtitle={t('myModels.subtitle')} />
      <AsyncTableCard<MyAuthorizedModel>
        toolbar={(
          <Flex vertical gap={12}>
            <Tabs activeKey={tab} onChange={(key) => { setTab(key as 'default' | 'limited'); setPage(1); }} items={[
              { key: 'default', label: `${t('myModels.default')} (${data?.default_models.length ?? 0})` },
              { key: 'limited', label: `${t('myModels.limited')} (${data?.limited_models.length ?? 0})` },
            ]} />
            <Typography.Text type="secondary">{t(tab === 'default' ? 'myModels.defaultHint' : 'myModels.limitedHint')}</Typography.Text>
            <Space wrap>
              <Input.Search value={search} allowClear placeholder={t('myModels.search')} style={{ width: 260 }}
                onChange={(event) => { setSearch(event.target.value); setPage(1); }} />
              <Button icon={<ReloadOutlined />} loading={loading} onClick={() => { setPage(1); void load(); }}>{t('refresh')}</Button>
            </Space>
            {failed && <Alert type="error" showIcon message={t('myModels.loadFailed')} />}
          </Flex>
        )}
        tableProps={{
          rowKey: 'model_name', dataSource: rows, loading, scroll: { x: 620 },
          locale: { emptyText: failed ? t('myModels.loadFailed') : search.trim() ? t('myModels.noMatches') : t('myModels.empty') },
          pagination: { ...localListPagination(), current: page, onChange: (nextPage) => setPage(nextPage) },
          columns: [
            { title: t('model'), dataIndex: 'model_name', render: (name: string) => <Typography.Text copyable>{name}</Typography.Text> },
            { title: t('myModels.category'), dataIndex: 'category', width: 150, render: categoryLabel },
            { title: t('status'), width: 160, render: (_, item) => (
              <Tooltip title={item.available ? undefined : t(`myModels.status.${item.status}`)}>
                <Tag color={item.available ? 'success' : 'default'}>{t(item.available ? 'myModels.available' : 'myModels.unavailable')}</Tag>
              </Tooltip>
            ) },
          ],
        }}
      />
    </LayoutMainOutletSection>
  );
}
