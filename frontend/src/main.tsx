import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import './styles/globals.css'
import './styles/theme.css'

// 开发环境关闭 StrictMode：React 18 的 StrictMode 会在挂载时把每个组件
// 卸载再重挂一次，导致所有 useEffect 里的数据请求连发两遍（Network 面板成对出现），
// 干扰接口排查。生产构建本来就不受 StrictMode 双挂载影响，因此仅开发态跳过。
const enableStrictMode = false

const app = enableStrictMode
  ? <React.StrictMode><App /></React.StrictMode>
  : <App />

ReactDOM.createRoot(document.getElementById('root')!).render(app)
