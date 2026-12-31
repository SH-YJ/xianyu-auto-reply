import { create } from 'zustand'

interface Toast {
  id: string
  message: string
  type: 'success' | 'error' | 'warning' | 'info'
  duration?: number
}

interface UIState {
  sidebarCollapsed: boolean
  sidebarMobileOpen: boolean
  loading: boolean
  toasts: Toast[]
  toggleSidebar: () => void
  setSidebarCollapsed: (collapsed: boolean) => void
  setSidebarMobileOpen: (open: boolean) => void
  setLoading: (loading: boolean) => void
  addToast: (toast: Omit<Toast, 'id'>) => void
  removeToast: (id: string) => void
}

// 页面上允许同时完整展示的 toast 数量上限
const TOAST_MAX_VISIBLE = 2
// 超出上限时新 toast 的展示时长：够走完淡入动画后立即淡出
const TOAST_OVERFLOW_DURATION = 300

export const useUIStore = create<UIState>((set, get) => ({
  sidebarCollapsed: false,
  sidebarMobileOpen: false,
  loading: false,
  toasts: [],

  toggleSidebar: () => {
    set((state) => ({ sidebarCollapsed: !state.sidebarCollapsed }))
  },

  setSidebarCollapsed: (collapsed) => {
    set({ sidebarCollapsed: collapsed })
  },

  setSidebarMobileOpen: (open) => {
    set({ sidebarMobileOpen: open })
  },

  setLoading: (loading) => {
    set({ loading })
  },

  addToast: (toast) => {
    const id = Math.random().toString(36).substr(2, 9)
    // 已有 2 条完整 toast 时，新 toast 立即淡出，避免死循环刷屏堆积
    const overflow = get().toasts.length >= TOAST_MAX_VISIBLE
    const duration = overflow ? TOAST_OVERFLOW_DURATION : (toast.duration ?? 3000)
    set((state) => ({
      toasts: [...state.toasts, { ...toast, id, duration }],
    }))

    // 自动移除 toast
    setTimeout(() => {
      set((state) => ({
        toasts: state.toasts.filter((t) => t.id !== id),
      }))
    }, duration)
  },

  removeToast: (id) => {
    set((state) => ({
      toasts: state.toasts.filter((t) => t.id !== id),
    }))
  },
}))
