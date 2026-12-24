import { PropsWithChildren, useEffect } from 'react'
import { restoreSession } from './services/auth'
import { getToken, setGuestMode } from './services/session'
import './app.scss'

// 小程序入口：无令牌时统一置游客态，保证任何入口页（非仅首页）都不会打未鉴权的 /wx/menus 吃 401；
// 有令牌则向服务端复核会话（令牌失效由 request 层处理）
const App = ({ children }: PropsWithChildren<any>) => {
  useEffect(() => {
    if (!getToken()) setGuestMode()
    restoreSession()
  }, [])
  return children
}

export default App
