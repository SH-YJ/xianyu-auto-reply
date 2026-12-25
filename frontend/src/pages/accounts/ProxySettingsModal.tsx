/**
 * 代理设置弹窗组件
 *
 * 功能：
 * 1. 配置账号的代理类型（不使用/HTTP/HTTPS/SOCKS5）、地址、端口
 * 2. 可选配置代理认证的用户名与密码，代理用于 WebSocket 连接和 API 请求
 */
import { useEffect, useState } from 'react'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Form } from '@/components/common/form/Form'
import { Modal } from '@/components/common/feedback/Modal'
import { Loader2 } from 'lucide-react'
import { getProxyConfig, updateProxyConfig, type ProxyConfig } from '@/api/accounts/accounts'
import { Select } from '@/components/common/form/Select'
import { useUIStore } from '@/store/uiStore'

interface Props {
  accountId: string
  accountDisplayId: string
  onClose: () => void
  onSaved: () => void | Promise<void>
}

export function ProxySettingsModal({ accountId, onClose, onSaved }: Props) {
  const addToast = useUIStore((s) => s.addToast)
  const [form] = Form.useForm()
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [proxyType, setProxyType] = useState<'none' | 'http' | 'https' | 'socks5'>('none')
  const [proxyHost, setProxyHost] = useState('')
  const [proxyPort, setProxyPort] = useState<number | ''>('')
  const [proxyUser, setProxyUser] = useState('')
  const [proxyPass, setProxyPass] = useState('')

  useEffect(() => {
    loadConfig()
  }, [accountId])

  const loadConfig = async () => {
    setLoading(true)
    try {
      const result = await getProxyConfig(accountId)
      if (result.success && result.data) {
        setProxyType(result.data.proxy_type || 'none')
        setProxyHost(result.data.proxy_host || '')
        setProxyPort(result.data.proxy_port || '')
        setProxyUser(result.data.proxy_user || '')
        setProxyPass(result.data.proxy_pass || '')
      }
    } catch {
      addToast({ type: 'error', message: '加载代理配置失败' })
    } finally {
      setLoading(false)
    }
  }

  const handleSave = async () => {
    // Ant 风格：提交时统一校验，错误直接显示在对应控件下方
    if (!form.validate()) return

    try {
      setSaving(true)
      const config: ProxyConfig = {
        proxy_type: proxyType,
        proxy_host: proxyType !== 'none' ? proxyHost.trim() : undefined,
        proxy_port: proxyType !== 'none' ? Number(proxyPort) : undefined,
        proxy_user: proxyType !== 'none' && proxyUser.trim() ? proxyUser.trim() : undefined,
        proxy_pass: proxyType !== 'none' && proxyPass ? proxyPass : undefined,
      }
      const result = await updateProxyConfig(accountId, config)
      if (result.success) {
        addToast({ type: 'success', message: '代理配置已保存' })
        await onSaved()
        onClose()
      } else {
        addToast({ type: 'error', message: result.message || '保存失败' })
      }
    } catch {
      addToast({ type: 'error', message: '保存代理配置失败' })
    } finally {
      setSaving(false)
    }
  }

  return (
        <Modal
      open
      title={<>代理设置</>}
      onCancel={onClose}
      className="max-w-md"
      bodyClassName="space-y-4"
      footer={
        <>
          <Button type="default" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button type="primary"
            onClick={handleSave}
            disabled={saving || loading}
          >
            {saving ? (
              <span className="flex items-center gap-2">
                <Loader2 className="w-4 h-4 animate-spin" />
                保存中...
              </span>
            ) : (
              '保存'
            )}
          </Button>
        </>
      }
    >
      {loading ? (
        <div className="flex items-center justify-center py-8">
          <Loader2 className="w-6 h-6 animate-spin text-blue-500" />
        </div>
      ) : (
        <Form form={form}>
                    <Form.Item
            label="账号"
          >
            <Input
              type="text"
              value={accountId}
              disabled
              className="bg-slate-100 dark:bg-slate-700"
            />
          </Form.Item>

                    <Form.Item
            label="代理类型"
          >
            <Select
              value={proxyType}
              onChange={(value) => setProxyType(value as 'none' | 'http' | 'https' | 'socks5')}
              options={[
                { value: 'none', label: '不使用代理' },
                { value: 'http', label: 'HTTP' },
                { value: 'https', label: 'HTTPS' },
                { value: 'socks5', label: 'SOCKS5' },
              ]}
            />
          </Form.Item>

          {proxyType !== 'none' && (
            <>
              <div className="grid grid-cols-3 gap-3">
                                <Form.Item
                  label="代理地址"
                  className="col-span-2"
                  name="proxyHost"
                  required
                  rules={[{ required: true, message: '请输入代理地址' }]}
                >
                  <Input
                    type="text"
                    value={proxyHost}
                    onChange={(e) => setProxyHost(e.target.value)}
                    placeholder="127.0.0.1"
                  />
                </Form.Item>
                                <Form.Item
                  label="端口"
                  name="proxyPort"
                  required
                  rules={[
                    { required: true, message: '请输入有效的代理端口' },
                    {
                      validator: (value) => {
                        const port = Number(value)
                        return Number.isInteger(port) && port >= 1 && port <= 65535
                          ? undefined
                          : '请输入 1-65535 之间的有效端口'
                      },
                    },
                  ]}
                >
                  <Input
                    type="number"
                    value={proxyPort}
                    onChange={(e) => setProxyPort(e.target.value ? Number(e.target.value) : '')}
                    placeholder="7890"
                    min="1"
                    max="65535"
                  />
                </Form.Item>
              </div>

              <div className="border-t border-slate-100 dark:border-slate-700 pt-4">
                <p className="text-xs text-slate-500 dark:text-slate-400 mb-3">
                  代理认证（可选）
                </p>
                <div className="grid grid-cols-2 gap-3">
                                    <Form.Item
                    label="用户名"
                  >
                    <Input
                      type="text"
                      value={proxyUser}
                      onChange={(e) => setProxyUser(e.target.value)}
                      placeholder="可选"
                    />
                  </Form.Item>
                                    <Form.Item
                    label="密码"
                  >
                    <Input.Password
                      value={proxyPass}
                      onChange={(e) => setProxyPass(e.target.value)}
                      placeholder="可选"
                    />
                  </Form.Item>
                </div>
              </div>
            </>
          )}

          <div className="bg-slate-50 dark:bg-slate-800/50 rounded-lg p-3 text-xs text-slate-500 dark:text-slate-400">
            <p className="font-medium mb-1">说明：</p>
            <ul className="space-y-0.5 list-disc list-inside">
              <li>代理用于WebSocket连接和API请求</li>
              <li>SOCKS5代理支持更好，推荐使用</li>
              <li>修改代理后需要重启账号监听才能生效</li>
            </ul>
          </div>
        </Form>
      )}
    </Modal>
  )
}
