import React from 'react';
import { Button, Result } from 'antd';

interface Props {
  routeKey: string;
  children: React.ReactNode;
}

interface State {
  failed: boolean;
}

/** React.Suspense 没有错误界面与超时；页面 chunk 重试仍失败时在此停止无限等待。 */
export default class RouteLoadBoundary extends React.Component<Props, State> {
  state: State = { failed: false };

  static getDerivedStateFromError(): State {
    return { failed: true };
  }

  componentDidCatch(error: Error): void {
    console.error('[route] 页面代码加载失败:', error);
  }

  componentDidUpdate(prevProps: Props): void {
    if (prevProps.routeKey !== this.props.routeKey && this.state.failed) {
      this.setState({ failed: false });
    }
  }

  render(): React.ReactNode {
    if (!this.state.failed) return this.props.children;
    return (
      <Result
        status="warning"
        title="页面加载失败"
        subTitle="网络或新版本缓存导致页面代码没有加载完成。点击重新加载即可；服务器数据不会因此丢失。"
        extra={<Button type="primary" onClick={() => window.location.reload()}>重新加载</Button>}
      />
    );
  }
}
