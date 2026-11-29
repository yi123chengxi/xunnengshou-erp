import React from 'react';

const PageLoading: React.FC<{ label?: string }> = ({ label = '页面加载中...' }) => (
  <div style={{ minHeight: 240, display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#999' }}>
    {label}
  </div>
);

export default PageLoading;
