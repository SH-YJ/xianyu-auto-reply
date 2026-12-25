/**
 * 公共表单组件（API 参照 Ant Design Form）
 *
 * 用法（Ant 风格校验）：
 *   const [form] = Form.useForm()
 *   <Form form={form} layout="vertical" onFinish={handleSave}>
 *     <Form.Item
 *       label="用户名"
 *       name="username"
 *       required
 *       rules={[{ required: true, message: '请输入用户名' }]}
 *     >
 *       <Input />
 *     </Form.Item>
 *   </Form>
 *   <Button onClick={() => form.submit()}>保存</Button>
 *
 * 说明：
 * 1. 表单值仍由调用方以受控方式保存（`value` / `onChange`），Form.Item 从子元素的
 *    `value` 读取当前值做校验，不需要把表单改造成 name + store 模式；
 * 2. 校验默认只在提交时触发（`form.validate()` / `form.submit()`），修改字段后自动清除该项错误；
 * 3. 错误样式与 Ant 一致：控件红框 + 控件下方红色文字；
 * 4. 也兼容旧的 `error` 手动传值方式，此时 `error` 优先级最高。
 *
 * 三种布局（与 Ant 对齐）：
 * - vertical：标签在上、控件在下（默认，等同原来的 .input-group）
 * - horizontal：标签在左、固定宽度，控件占满剩余
 * - inline：标签与控件同一行、整体横向排列（筛选栏用）
 */
import {
  cloneElement,
  createContext,
  isValidElement,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react'
import type { CSSProperties, FormHTMLAttributes, ReactNode } from 'react'
import { cn } from '@/utils/cn'
import FieldHint from './FieldHint'

export type FormLayout = 'vertical' | 'horizontal' | 'inline'

/** 单条校验规则（API 参照 Ant Design Rule） */
export interface FormRule {
  /** 必填 */
  required?: boolean
  /** 错误文案；不传时按规则生成默认文案 */
  message?: string
  /** 字符串最小长度 */
  min?: number
  /** 字符串最大长度 */
  max?: number
  /** 正则校验 */
  pattern?: RegExp
  /** 自定义校验：返回字符串表示错误，返回空表示通过 */
  validator?: (value: unknown, values: Record<string, unknown>) => string | void
}

type RegisteredField = {
  get: () => {
    named: boolean
    label?: ReactNode
    required?: boolean
    rules?: FormRule[]
    hasValue: boolean
    value: () => unknown
  }
}

interface FormContextValue {
  layout: FormLayout
  labelWidth: number | string
  colon: boolean
  errors: Record<string, string>
  register: (key: string, field: RegisteredField) => void
  unregister: (key: string) => void
  clearError: (key: string) => void
}

const noop = () => undefined

const FormContext = createContext<FormContextValue>({
  layout: 'vertical',
  labelWidth: 96,
  colon: false,
  errors: {},
  register: noop,
  unregister: noop,
  clearError: noop,
})

/** 表单实例：`Form.useForm()` 获取后传给 `<Form form={form}>` */
export interface FormInstance {
  /** 同步校验（只支持同步规则），返回是否通过 */
  validate: () => boolean
  /** 异步校验，返回是否通过 */
  validateFields: () => Promise<boolean>
  /** 校验通过后调用 Form 的 onFinish */
  submit: () => boolean
  /** 读取全部字段值 */
  getFieldsValue: () => Record<string, unknown>
  /** 手动设置某个字段的错误 */
  setFieldError: (name: string, message?: string) => void
  /** 清空全部错误 */
  clearErrors: () => void
}

const createFormInstance = (): FormInstance => ({
  validate: () => true,
  validateFields: async () => true,
  submit: () => false,
  getFieldsValue: () => ({}),
  setFieldError: noop,
  clearErrors: noop,
})

function isEmptyValue(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return true
  if (Array.isArray(value)) return value.length === 0
  return false
}

function labelTextOf(label: ReactNode): string {
  if (typeof label === 'string') return label
  if (typeof label === 'number') return String(label)
  return ''
}

function readValueFromChildren(children: ReactNode): { hasValue: boolean; value: unknown } {
  if (Array.isArray(children)) {
    for (const child of children) {
      const result = readValueFromChildren(child)
      if (result.hasValue) return result
    }
    return { hasValue: false, value: undefined }
  }
  if (isValidElement(children)) {
    const props = children.props as Record<string, unknown> | null
    if (props && 'value' in props) return { hasValue: true, value: props.value }
    // 控件可能被一层 div（relative 定位等）包住，继续向下找
    if (props && props.children !== undefined) {
      return readValueFromChildren(props.children as ReactNode)
    }
  }
  return { hasValue: false, value: undefined }
}

/** 给受控控件注入红框与「修改即清除错误」，支持控件被 div 包裹的情况 */
function cloneWithError(children: ReactNode, onValueChange: () => void): ReactNode {
  if (Array.isArray(children)) {
    return children.map((child) =>
      isValidElement(child) ? cloneWithError(child, onValueChange) : child,
    )
  }
  if (!isValidElement(children)) return children
  const props = children.props as Record<string, unknown>
  const isControl = 'value' in props || typeof props.onChange === 'function'
  if (isControl) {
    const originalOnChange = props.onChange as ((...args: unknown[]) => void) | undefined
    return cloneElement(children as React.ReactElement, {
      status: 'error',
      'aria-invalid': true,
      onChange: (...args: unknown[]) => {
        onValueChange()
        originalOnChange?.(...args)
      },
    })
  }
  if (props.children !== undefined) {
    return cloneElement(children as React.ReactElement, {
      children: cloneWithError(props.children as ReactNode, onValueChange),
    })
  }
  return children
}

export interface FormProps extends Omit<FormHTMLAttributes<HTMLFormElement>, 'children' | 'onSubmit'> {
  /** 布局：vertical（默认）/ horizontal / inline */
  layout?: FormLayout
  /** horizontal 布局下的标签宽度，默认 96px */
  labelWidth?: number | string
  /** 标签后是否加冒号（Ant 的 colon） */
  colon?: boolean
  /** 表单实例（`Form.useForm()`） */
  form?: FormInstance
  /** 校验通过后的提交回调 */
  onFinish?: (values: Record<string, unknown>) => void
  children?: ReactNode
  className?: string
}

function FormRoot({
  layout = 'vertical',
  labelWidth = 96,
  colon = false,
  form,
  onFinish,
  children,
  className,
  ...rest
}: FormProps) {
  const [errors, setErrors] = useState<Record<string, string>>({})
  const fieldsRef = useRef<Map<string, RegisteredField>>(new Map())

  const register: FormContextValue['register'] = (key, field) => {
    fieldsRef.current.set(key, field)
  }
  const unregister = (key: string) => {
    fieldsRef.current.delete(key)
  }
  const clearError = (key: string) => {
    setErrors((current) => {
      if (!(key in current)) return current
      const next = { ...current }
      delete next[key]
      return next
    })
  }

  const collectValues = (): Record<string, unknown> => {
    const values: Record<string, unknown> = {}
    fieldsRef.current.forEach((field, key) => {
      const meta = field.get()
      if (meta.hasValue && meta.named) values[key] = meta.value()
    })
    return values
  }

  const rulesOf = (meta: ReturnType<RegisteredField['get']>): FormRule[] => {
    // 只有显式传了 name 的字段参与校验；旧的 required 仅用于渲染星号
    if (!meta.named) return []
    const rules = [...(meta.rules || [])]
    if (meta.required && !rules.some((rule) => rule.required)) {
      const label = labelTextOf(meta.label)
      rules.unshift({ required: true, message: label ? `请输入${label}` : '此项为必填项' })
    }
    return rules
  }

  const runRule = (
    rule: FormRule,
    value: unknown,
    values: Record<string, unknown>,
  ): string | undefined => {
    if (rule.required && isEmptyValue(value)) {
      return rule.message || '此项为必填项'
    }
    if (isEmptyValue(value)) return undefined
    if (typeof value === 'string') {
      if (rule.min !== undefined && value.length < rule.min) {
        return rule.message || `不能少于 ${rule.min} 个字符`
      }
      if (rule.max !== undefined && value.length > rule.max) {
        return rule.message || `不能超过 ${rule.max} 个字符`
      }
    }
    if (rule.pattern && !rule.pattern.test(String(value))) {
      return rule.message || '格式不正确'
    }
    if (rule.validator) {
      return rule.validator(value, values) || undefined
    }
    return undefined
  }

  const validate = (): boolean => {
    const values = collectValues()
    const next: Record<string, string> = {}
    fieldsRef.current.forEach((field, key) => {
      const meta = field.get()
      if (!meta.hasValue) return
      const value = meta.value()
      for (const rule of rulesOf(meta)) {
        const message = runRule(rule, value, values)
        if (message) {
          next[key] = message
          break
        }
      }
    })
    setErrors(next)
    return Object.keys(next).length === 0
  }

  const validateFields = async (): Promise<boolean> => {
    return validate()
  }

  if (form) {
    form.validate = validate
    form.validateFields = validateFields
    form.getFieldsValue = collectValues
    form.setFieldError = (name, message) => {
      setErrors((current) => {
        const next = { ...current }
        if (message) next[name] = message
        else delete next[name]
        return next
      })
    }
    form.clearErrors = () => setErrors({})
    form.submit = () => {
      if (!validate()) return false
      onFinish?.(collectValues())
      return true
    }
  }

  // className 自带 flex/grid 时由调用方控制排布（筛选栏：vertical 标签 + 横向换行）
  const containerClass =
    className && (className.includes('flex') || className.includes('grid'))
      ? undefined
      : layout === 'inline'
        ? 'flex flex-wrap items-center gap-x-4 gap-y-3'
        : 'space-y-4'

  return (
    <FormContext.Provider value={{ layout, labelWidth, colon, errors, register, unregister, clearError }}>
      <form
        className={cn(containerClass, className)}
        noValidate
        onSubmit={(event) => {
          // 总是阻止原生提交（避免回车刷新/误提交），校验由保存按钮触发
          event.preventDefault()
        }}
        {...rest}
      >
        {children}
      </form>
    </FormContext.Provider>
  )
}

export interface FormItemProps {
  /** 字段名（校验用；不传时使用内部 key，仅支持 error 手动传值） */
  name?: string
  /** 标签；不传则不渲染 label */
  label?: ReactNode
  /** 必填星号；同时作为默认 required 规则（未显式给 rules 时） */
  required?: boolean
  /** 校验规则（Ant Rule） */
  rules?: FormRule[]
  /** 关联的控件 id */
  htmlFor?: string
  /** 手动指定的错误（优先级高于校验结果） */
  error?: ReactNode
  /** 控件下方的补充说明 */
  help?: ReactNode
  /** 控件右侧/下方的额外内容（如「清除」「测试」按钮） */
  extra?: ReactNode
  children?: ReactNode
  className?: string
  labelClassName?: string
  controlClassName?: string
  /** 覆盖 Form 的布局 */
  layout?: FormLayout
  /** 覆盖 Form 的标签宽度（horizontal） */
  labelWidth?: number | string
  /** 控件区样式 */
  style?: CSSProperties
}

export function FormItem({
  name,
  label,
  required,
  rules,
  htmlFor,
  error,
  help,
  extra,
  children,
  className,
  labelClassName,
  controlClassName,
  layout,
  labelWidth,
  style,
}: FormItemProps) {
  const context = useContext(FormContext)
  const autoId = useId()
  const fieldKey = name ?? autoId

  // 每次渲染刷新元数据，注册表里只存读取器，保证拿到最新值
  const metaRef = useRef({
    named: Boolean(name),
    label,
    required,
    rules,
    hasValue: false,
    value: () => undefined as unknown,
  })
  const snapshot = readValueFromChildren(children)
  metaRef.current = {
    named: Boolean(name),
    label,
    required,
    rules,
    hasValue: snapshot.hasValue,
    value: () => readValueFromChildren(children).value,
  }

  useEffect(() => {
    context.register(fieldKey, { get: () => metaRef.current })
    return () => context.unregister(fieldKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fieldKey])

  const currentLayout = layout ?? context.layout
  const width = labelWidth ?? context.labelWidth
  const colon = context.colon
  const fieldError = context.errors[fieldKey]
  const displayError = error ?? fieldError
  const hasError = Boolean(displayError)

  const labelNode = label !== undefined && label !== null && label !== '' ? (
    <label
      htmlFor={htmlFor}
      className={cn(
        'input-label',
        required && "after:ml-0.5 after:text-red-500 after:content-['*']",
        currentLayout === 'horizontal' && 'shrink-0 pt-2',
        currentLayout === 'inline' && 'whitespace-nowrap',
        labelClassName,
      )}
      style={
        currentLayout === 'horizontal'
          ? { width: typeof width === 'number' ? width : width, textAlign: 'right' }
          : undefined
      }
    >
      {label}
      {colon && '：'}
    </label>
  ) : null

  const controlNode = hasError
    ? cloneWithError(children, () => context.clearError(fieldKey))
    : children

  // 参与校验的字段：错误文案绝对定位在控件下方原有的行距里（不占文档流）
  // 因此校验前后表单高度、行间距完全不变，只有文案自身短暂淡入
  const floatingExplain = Boolean(name) && !help
  const hintNode = displayError ? (
    <div
      role="alert"
      className={cn(
        'form-error-explain text-xs leading-[0.875rem] text-red-500 dark:text-red-400',
        floatingExplain && 'pointer-events-none absolute inset-x-0 top-full z-10 !mt-0 pt-0.5',
      )}
    >
      {displayError}
    </div>
  ) : help ? (
    <FieldHint>{help}</FieldHint>
  ) : null

  const control = (
    <div
      className={cn(
        'min-w-0',
        currentLayout === 'inline' ? 'flex items-center gap-2' : currentLayout === 'horizontal' && 'flex-1',
        controlClassName,
      )}
      style={style}
    >
      {controlNode}
      {extra}
    </div>
  )

  if (currentLayout === 'horizontal') {
    return (
      <div className={cn('flex items-start gap-3', floatingExplain && 'relative', className)}>
        {labelNode}
        <div className="min-w-0 flex-1">
          {control}
          {hintNode}
        </div>
      </div>
    )
  }

  if (currentLayout === 'inline') {
    return (
      <div className={cn('relative flex items-center gap-2', className)}>
        {labelNode}
        <div className="min-w-0">
          {control}
          {hintNode}
        </div>
      </div>
    )
  }

  return (
    <div className={cn('space-y-1.5', floatingExplain && 'relative', className)}>
      {labelNode}
      {control}
      {hintNode}
    </div>
  )
}

function useForm(): [FormInstance] {
  const ref = useRef<FormInstance | null>(null)
  if (!ref.current) ref.current = createFormInstance()
  return [ref.current]
}

export const Form = Object.assign(FormRoot, { Item: FormItem, useForm })