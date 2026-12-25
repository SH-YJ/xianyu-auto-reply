// ============ base64 图片导出：保存到本地 / 复制到剪贴板 ============
// 网页版走浏览器能力（与 Web 端 utils/clipboard.ts 同一套回落策略）；
// 原生端走 expo-file-system + expo-sharing（保存）与 expo-clipboard（复制）。

import { Platform } from 'react-native';
import * as Clipboard from 'expo-clipboard';

/** base64 图片数据转 Blob（后端返回的 image_base64 直接传入） */
function base64ToBlob(base64: string, mimeType = 'image/png'): Blob {
  const byteStr = atob(base64);
  const bytes = new Uint8Array(byteStr.length);
  for (let i = 0; i < byteStr.length; i++) bytes[i] = byteStr.charCodeAt(i);
  return new Blob([bytes], { type: mimeType });
}

/**
 * 保存图片：网页版触发浏览器下载；原生端写入缓存后调系统分享面板（存相册/文件或转发）
 * @throws 环境不支持（如旧安装包未带上原生模块）或保存失败时抛错
 */
export async function saveBase64Image(base64: string, fileName: string): Promise<void> {
  if (Platform.OS === 'web') {
    const link = document.createElement('a');
    link.href = `data:image/png;base64,${base64}`;
    link.download = fileName;
    link.click();
    return;
  }
  // 原生模块按需引入：只在这一步调用，缺失时在调用内报错，不影响页面加载
  const { File, Paths } = require('expo-file-system') as typeof import('expo-file-system');
  const { shareAsync } = require('expo-sharing') as typeof import('expo-sharing');
  const file = new File(Paths.cache, fileName);
  file.create();
  file.write(base64, { encoding: 'base64' });
  await shareAsync(file.uri, { mimeType: 'image/png', dialogTitle: fileName, UTI: 'public.png' });
}

/**
 * 复制图片到剪贴板
 * @returns false=当前环境不支持复制图片（应提示改用保存）
 */
export async function copyBase64Image(base64: string): Promise<boolean> {
  if (Platform.OS === 'web') {
    // 网页版图片只能走原生 Clipboard API（仅 secure context 的 HTTPS / localhost 可用）；
    // execCommand 选中 <img> 在 Chrome/Edge 只会写入 HTML（blob URL），不会写入位图，
    // 粘贴和系统剪贴板历史都拿不到图片，因此 HTTP 环境直接返回 false 由调用方提示改用保存
    try {
      if (navigator.clipboard && window.isSecureContext && typeof ClipboardItem !== 'undefined') {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': base64ToBlob(base64) })]);
        return true;
      }
    } catch {
      return false;
    }
    return false;
  }
  await Clipboard.setImageAsync(base64);
  return true;
}
