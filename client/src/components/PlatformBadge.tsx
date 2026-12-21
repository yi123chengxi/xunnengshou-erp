import React from 'react';

/**
 * 电商平台图标徽标：店铺列表与手机号使用平台等位置共用，
 * 保证同一个平台在不同页面使用完全一致的图标、配色和名称。
 */
export const PLATFORM_COLORS = [
  '#FF5000', '#E4393C', '#C91623', '#E02E24', '#000000', '#FF4906', '#FE2C55',
  '#1BA784', '#F4A100', '#0099FF', '#FF6A00', '#FF6B35', '#1FB96E', '#3370FF', '#FF9900',
  '#EE4D2D', '#0F146D', '#FF4747', '#E53238', '#2FB7EC', '#F66B0E', '#07C160', '#306CF4', '#00A1D6',
  '#8B5CF6', '#EC4899', '#06B6D4', '#84CC16', '#F59E0B', '#EF4444', '#3B82F6', '#10B981',
];

export interface PlatformOption {
  name: string;
  color: string;
  abbr: string;
}

export const PLATFORMS: PlatformOption[] = [
  { name: '淘宝', color: '#FF5000', abbr: '淘' },
  { name: '天猫', color: '#E4393C', abbr: '天' },
  { name: '京东', color: '#C91623', abbr: '京' },
  { name: '拼多多', color: '#E02E24', abbr: '拼' },
  { name: '抖音', color: '#000000', abbr: '抖' },
  { name: '抖音电商', color: '#000000', abbr: '抖' },
  { name: '快手', color: '#FF4906', abbr: '快' },
  { name: '快手电商', color: '#FF4906', abbr: '快' },
  { name: '小红书', color: '#FE2C55', abbr: '红' },
  { name: '唯品会', color: '#E4393C', abbr: '唯' },
  { name: '得物', color: '#1BA784', abbr: '得' },
  { name: '苏宁易购', color: '#F4A100', abbr: '苏' },
  { name: '美团', color: '#FFD100', abbr: '美' },
  { name: '饿了么', color: '#0099FF', abbr: '饿' },
  { name: '1688', color: '#FF6A00', abbr: '阿' },
  { name: '闲鱼', color: '#FFE033', abbr: '闲' },
  { name: '微店', color: '#FF6B35', abbr: '微' },
  { name: '有赞', color: '#1FB96E', abbr: '赞' },
  { name: '微盟', color: '#3370FF', abbr: '盟' },
  { name: '亚马逊', color: '#FF9900', abbr: '亚' },
  { name: 'Shopee', color: '#EE4D2D', abbr: 'S' },
  { name: 'Lazada', color: '#0F146D', abbr: 'L' },
  { name: '速卖通', color: '#FF4747', abbr: '速' },
  { name: 'eBay', color: '#E53238', abbr: 'e' },
  { name: 'Wish', color: '#2FB7EC', abbr: 'W' },
  { name: 'Temu', color: '#F66B0E', abbr: 'T' },
  { name: 'TikTok Shop', color: '#000000', abbr: 'T' },
  { name: '微信视频号', color: '#07C160', abbr: '视' },
  { name: '百度电商', color: '#306CF4', abbr: '百' },
  { name: '哔哩哔哩', color: '#00A1D6', abbr: 'B' },
];

export const PlatformBadge: React.FC<{
  name: string;
  extraPlatforms?: PlatformOption[];
}> = ({ name, extraPlatforms }) => {
  const platformName = String(name || '').trim();
  const all = extraPlatforms ? [...PLATFORMS, ...extraPlatforms] : PLATFORMS;
  const p = all.find(pl => pl.name === platformName);
  if (!p) {
    const abbr = platformName.charAt(0) || '—';
    const colorIdx = platformName.split('').reduce((s, c) => s + c.charCodeAt(0), 0) % PLATFORM_COLORS.length;
    return (
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
        <span style={{
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
          width: 22, height: 22, borderRadius: 4, background: PLATFORM_COLORS[colorIdx], color: '#fff',
          fontSize: 12, fontWeight: 700, flexShrink: 0,
        }}>{abbr}</span>
        <span>{platformName}</span>
      </span>
    );
  }
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
      <span style={{
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        width: 22, height: 22, borderRadius: 4, background: p.color, color: '#fff',
        fontSize: 12, fontWeight: 700, flexShrink: 0,
      }}>{p.abbr}</span>
      <span>{p.name}</span>
    </span>
  );
};
